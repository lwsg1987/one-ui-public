import { spawn } from 'node:child_process';
import { buildChildEnv, WORKSPACE_DIR } from './common.mjs';

const MAX_LINE = 4 * 1024 * 1024;

// Exactly one reader and one RPC ID space per CLI. A route lives for one
// turn only. A shared child's PID must never be assigned to an ActiveRun.
export class CodexRpc {
  pending = new Map();
  routes = new Map();
  channels = new Set();
  releasing = new Map();
  nextId = 1;
  stderr = [];
  closed = false;
  draining = false;

  constructor(bin, cwd, envExtras, questions, shared = false) {
    this.shared = shared;
    const args = ['app-server'];
    if (questions) args.push('-c', 'features.default_mode_request_user_input=true');
    args.push('--stdio');
    const proc = this.proc = spawn(bin, args, {
      cwd, env: buildChildEnv(envExtras), detached: !shared, stdio: ['pipe', 'pipe', 'pipe'],
    });
    // Frame bytes before decoding UTF-8. Keep enough headroom to identify
    // an oversized turn event without taking down every sibling.
    const wireLimit = shared ? 16 * 1024 * 1024 : MAX_LINE;
    let parts = [];
    let size = 0;
    const flush = () => {
      const line = parts.length === 1 ? parts[0] : Buffer.concat(parts, size);
      parts = [];
      size = 0;
      if (line.length) this.receive(line.toString('utf8'), line.length);
    };
    let tail = '';
    proc.stdin.on('error', () => this.shutdown());
    proc.stdout.on('error', () => this.shutdown());
    proc.stderr.on('error', () => {});
    proc.stderr.setEncoding('utf8').on('data', chunk => {
      // A shared process's stderr can contain information about other threads.
      if (shared) return;
      const lines = (tail + chunk).split('\n');
      tail = lines.pop().slice(-32768);
      for (const line of lines) if (line.trim() && this.stderr.length < 80) this.stderr.push(line.trim().slice(0, 500));
    });
    proc.stdout.on('data', chunk => {
      let offset = 0;
      while (offset < chunk.length) {
        const delimiter = chunk.indexOf(10, offset);
        const end = delimiter < 0 ? chunk.length : delimiter;
        size += end - offset;
        if (size > wireLimit) {
          parts = [];
          size = 0;
          return this.protocolError(wireLimit);
        }
        parts.push(chunk.subarray(offset, end));
        if (delimiter < 0) break;
        flush();
        offset = end + 1;
      }
    });
    let drainTimer;
    const closePipes = (code, signal) => {
      clearTimeout(drainTimer);
      if (this.closed) return;
      if (!this.killTimer && size) flush();
      if (tail && this.stderr.length < 80) this.stderr.push(tail.slice(0, 500));
      this.end(code, signal);
    };
    proc.once('error', err => this.end(1, null, err));
    proc.once('close', closePipes);
    proc.once('exit', (code, signal) => {
      clearTimeout(this.killTimer);
      drainTimer = setTimeout(() => {
        proc.stdout.destroy();
        proc.stderr.destroy();
        closePipes(code, signal);
      }, 250);
    });
    this.ready = this.request('initialize', {
      clientInfo: { name: 'one-ui', title: 'oneUI', version: '1.0.0' },
      capabilities: { experimentalApi: true },
    }, 20000).then(() => {
      if (!this.write({ method: 'initialized', params: {} })) throw new Error('Codex 初始化失败');
    });
    this.ready.catch(() => this.shutdown());
  }

  write(message, callback) {
    const input = this.proc.stdin;
    if (this.closed || !input.writable || input.destroyed) return false;
    try {
      input.write(JSON.stringify(message) + '\n', callback);
      return true;
    } catch { return false; }
  }

  request(method, params, timeout = 45000, channel) {
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        if (channel && /^(thread\/(start|resume|fork)|turn\/start)$/.test(method)) this.retire();
        reject(new Error('Codex app-server RPC 超时（' + method + '）'));
      }, timeout);
      timer.unref();
      this.pending.set(id, { resolve, reject, timer, channel });
      if (!this.write({ id, method, params })) this.settle(id, null, new Error('Codex 连接已关闭'));
    });
  }

  settle(id, result, error) {
    const pending = this.pending.get(id);
    if (!pending) return;
    clearTimeout(pending.timer);
    this.pending.delete(id);
    if (error) pending.reject(error);
    else pending.resolve(result);
  }

  receive(line, size) {
    let msg;
    try { msg = JSON.parse(line); } catch { return; }
    if (!msg || typeof msg !== 'object') return;
    if (!msg.method) {
      this.settle(msg.id, msg.result, msg.error && new Error(msg.error.message || 'Codex RPC 错误'));
      return;
    }
    const p = msg.params || {};
    const channel = this.shared ? this.routes.get(p.threadId) : this.channels.values().next().value;
    if (!channel || channel.closed) {
      if (msg.id != null) this.decline(msg);
      return;
    }
    if (this.shared && msg.method === 'thread/closed') {
      if (!channel.subscribed) return;
      // A confirmed thread closure is local to that thread.
      channel.subscribed = false;
      channel.fail('Codex 线程意外关闭', false);
      return;
    }
    const oversized = size > MAX_LINE;
    if (this.shared && !channel.turnId) {
      // Responses and first deltas can arrive in one stdout chunk.
      if (channel.starting) {
        // Retain only the route for an oversized event. A stale or
        // mismatched turn must not be allowed to interrupt its successor.
        channel.bytes += oversized ? 128 : size;
        if (channel.bytes > MAX_LINE || channel.queue.length >= 8192) channel.fail('Codex 启动事件过多');
        else channel.queue.push({
          msg: oversized ? { id: msg.id, method: msg.method, params: { turnId: p.turnId || p.turn?.id } } : msg,
          oversized,
        });
      } else if (msg.id != null) this.decline(msg);
      return;
    }
    this.deliver(channel, msg, oversized);
  }

  decline(msg) {
    this.write({ id: msg.id, error: { code: -32601, message: 'No active turn for request' } });
  }

  deliver(channel, msg, oversized = false) {
    const turnId = msg.params?.turnId || msg.params?.turn?.id;
    if (channel.closed || (this.shared && turnId !== channel.turnId && msg.method !== 'serverRequest/resolved')) {
      if (msg.id != null) this.decline(msg);
      return;
    }
    if (oversized) {
      if (msg.id != null) this.decline(msg);
      // A terminal notification already confirms the turn is over.
      if (msg.method === 'turn/completed') channel.fail('Codex 单条完成事件超过 4MB 限制', false);
      else channel.overflow();
      return;
    }
    channel.receive(msg);
  }

  attach(channel, threadId) {
    if (this.closed || this.draining) throw new Error('Codex 服务正在恢复，请稍后重试');
    this.bind(channel, threadId);
    this.channels.add(channel);
  }

  bind(channel, threadId) {
    if (threadId && this.routes.has(threadId) && this.routes.get(threadId) !== channel) {
      throw new Error('该 Codex 线程已有运行中的任务');
    }
    if (channel.threadId) this.routes.delete(channel.threadId);
    channel.threadId = threadId;
    if (threadId) this.routes.set(threadId, channel);
  }

  release(channel) {
    channel.closed = true;
    this.channels.delete(channel);
    if (this.routes.get(channel.threadId) === channel) this.routes.delete(channel.threadId);
    for (const [id, entry] of this.pending) {
      if (entry.channel === channel) this.settle(id, null, new Error('Codex 本轮已结束'));
    }
    if (this.closed) return;
    if (this.draining && !this.channels.size) this.shutdown();
    else if (this.shared && channel.subscribed) {
      // Requests may finish out of order even on one stdio connection.
      // Only a new owner of this exact thread has to wait for the ack.
      const { threadId } = channel;
      const done = this.request('thread/unsubscribe', { threadId }, 3000)
        .catch(() => this.retire())
        .finally(() => this.releasing.delete(threadId));
      this.releasing.set(threadId, done);
    }
  }

  protocolError(limit) {
    this.proc.stdout.destroy();
    for (const channel of this.channels) channel.fail('Codex 单行输出超过 ' + limit / 1048576 + 'MB 限制，连接已关闭');
    this.shutdown();
  }

  retire() {
    this.draining = true;
    if (!this.channels.size) this.shutdown();
  }

  shutdown() {
    if (this.closed || this.killTimer) return;
    this.draining = true;
    this.proc.stdin.end();
    this.killTimer = setTimeout(() => this.proc.kill('SIGKILL'), 3000);
    this.killTimer.unref();
  }

  end(code, signal, err) {
    if (this.closed) return;
    this.closed = true;
    clearTimeout(this.killTimer);
    for (const id of this.pending.keys()) this.settle(id, null, new Error('Codex app-server 已退出'));
    for (const channel of this.channels) channel.exit(code, signal, err);
  }
}

export async function residentServer(bin, loadEnv, questions) {
  let current;
  let starting;
  let stopped = false;
  async function open() {
    if (stopped) throw new Error('Codex worker 已停止');
    if (starting) return starting;
    if (current && !current.closed) {
      if (current.draining) throw new Error('Codex 服务正在恢复，请稍后重试');
      return current;
    }
    starting = (async () => {
      const env = await loadEnv();
      if (stopped) throw new Error('Codex worker 已停止');
      current = new CodexRpc(bin, WORKSPACE_DIR, env, questions, true);
      await current.ready;
      return current;
    })();
    try { return await starting; } finally { starting = null; }
  }
  await open();
  return {
    open,
    async owner(threadId) {
      const server = await open();
      if (server.routes.has(threadId)) return 'busy';
      const loaded = await server.request('thread/loaded/list', {}, 2500);
      if (server.routes.has(threadId)) return 'busy';
      return Array.isArray(loaded?.data) && loaded.data.includes(threadId) ? 'idle' : 'external';
    },
    shutdown() {
      stopped = true;
      current?.shutdown();
    },
  };
}
