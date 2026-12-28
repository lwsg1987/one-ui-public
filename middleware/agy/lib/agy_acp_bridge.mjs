import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import fs from 'node:fs/promises';
import net from 'node:net';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { buildChildEnv, isCliToken, WORKSPACE_DIR } from './backends/common.mjs';
import { withFileLock } from './file_lock.mjs';
import { resolveBinary } from './backends/index.mjs';
import { agyAcpSocketPath, readJsonLines, writeJsonLine } from './agy_acp_wire.mjs';

const SETUP_TIMEOUT = 15_000;
// Allow time for both cancel and close before the worker's 4.2s disconnect deadline.
const CANCEL_TIMEOUT = 1_500;
const APPROVAL_KINDS = new Set(['allow_once', 'reject_once']);
const EFFORT_SUFFIX = /-(none|low|medium|high|xhigh|max)$/i;

class AcpConnection {
  constructor(binary, cwd, onMessage, skipPermissions) {
    this.requests = new Map();
    this.nextId = 0;
    this.users = 0;
    this.retiring = false;
    this.closed = false;
    this.stopping = false;
    this.skipPermissions = skipPermissions;
    const args = ['acp', '--stdio'];
    if (skipPermissions) args.push('--dangerously-skip-permissions');
    this.child = spawn(binary, args, {
      cwd,
      env: buildChildEnv({ GEMINI_API_KEY: null, GOOGLE_API_KEY: null }),
      stdio: ['pipe', 'pipe', 'ignore'],
    });
    readJsonLines(this.child.stdout, (message) => {
      if (message.jsonrpc !== '2.0') return this.stop();
      if (message.method) return onMessage(this, message);
      const request = this.requests.get(message.id);
      if (request) request.finish(message.error ? acpError(message.error) : null, message.result);
    }, () => this.stop());
    this.child.stdin.on('error', () => this.stop());
    this.child.stdout.on('error', () => this.stop());
    this.child.once('error', () => this.terminate('无法启动 agy acp'));
    this.child.stdout.once('end', () => this.stop());
    this.exited = new Promise(resolve => {
      let drainTimer;
      const closePipes = () => {
        clearTimeout(drainTimer);
        this.terminate();
        resolve();
      };
      this.child.once('close', closePipes);
      this.child.once('exit', () => {
        drainTimer = setTimeout(() => {
          this.child.stdout.destroy();
          closePipes();
        }, 250);
      });
    });
  }

  send(payload) {
    if (this.closed) return false;
    return writeJsonLine(this.child.stdin, { jsonrpc: '2.0', ...payload });
  }

  request(method, params, timeout = SETUP_TIMEOUT, signal) {
    if (this.closed) return Promise.reject(new Error('AGY ACP 子进程已断开'));
    return new Promise((resolve, reject) => {
      const id = ++this.nextId;
      const finish = (error, value) => {
        if (!this.requests.delete(id)) return;
        clearTimeout(timer);
        signal?.removeEventListener('abort', abort);
        if (error) reject(error);
        else resolve(value);
      };
      const timer = timeout ? setTimeout(() => {
        this.retiring = true;
        finish(new Error(`AGY ACP ${method} 超时`));
      }, timeout) : undefined;
      const abort = () => finish(new Error('AGY ACP 会话已关闭'));
      this.requests.set(id, { finish });
      signal?.addEventListener('abort', abort, { once: true });
      if (!this.send({ id, method, params })) finish(new Error('无法向 AGY ACP 写入请求'));
    });
  }

  terminate(message = 'AGY ACP 子进程已断开，当前任务未确认完成') {
    this.closed = true;
    const failure = new Error(message);
    for (const request of this.requests.values()) request.finish(failure);
  }

  stop() {
    if (this.stopping) return;
    this.stopping = true;
    this.terminate();
    this.child.stdin.destroy();
    if (this.child.exitCode !== null || this.child.signalCode !== null || !this.child.pid) return;
    this.child.kill('SIGTERM');
    const timer = setTimeout(() => this.child.kill('SIGKILL'), 1500);
    timer.unref();
    this.child.once('exit', () => clearTimeout(timer));
  }
}

function acpError(error) {
  if (error.code === -32000) return new Error('AGY ACP 需要登录，请检查桥接进程用户的 Antigravity 登录状态');
  if (error.code === -32002) return new Error('AGY ACP 找不到该会话，无法续聊');
  const message = typeof error.message === 'string' ? error.message.slice(0, 500) : '请求失败';
  return new Error(`AGY ACP：${message}`);
}

function configOption(options, category, ids) {
  return options.find((option) => option.type === 'select' &&
    (option.category === category || ids.includes(option.id)));
}

function configValues(option) {
  return (option.options || []).flatMap((entry) => Array.isArray(entry.options) ? entry.options : [entry])
    .map((entry) => entry.value);
}

async function applySelection(peer, sessionId, configOptions, selection) {
  let options = Array.isArray(configOptions) ? configOptions : [];
  const set = async (option, value) => {
    if (option.currentValue === value) return;
    const result = await peer.request('session/set_config_option', { sessionId, configId: option.id, value });
    if (!Array.isArray(result?.configOptions)) throw new Error('AGY ACP 未确认会话选项');
    options = result.configOptions;
    if (options.find((entry) => entry.id === option.id)?.currentValue !== value) {
      throw new Error('AGY ACP 未应用请求的会话选项');
    }
  };

  const model = configOption(options, 'model', ['model']);
  const effortEncoded = Boolean(selection.effort) &&
    selection.modelArg.match(EFFORT_SUFFIX)?.[1]?.toLowerCase() === selection.effort;
  let modelValue = '';
  if (selection.modelArg) {
    const available = model ? configValues(model) : [];
    const candidates = [selection.modelArg, selection.model];
    if (effortEncoded) candidates.push(selection.modelArg.replace(EFFORT_SUFFIX, ''));
    modelValue = candidates.find((value) => value && available.includes(value));
    if (!modelValue) throw new Error('AGY ACP 未提供所选模型，请换一个模型后重试');
    await set(model, modelValue);
  }

  let effortValue;
  const effort = configOption(options, 'thought_level', ['thought_level', 'thinking_level', 'effort']);
  if (selection.effort && !(effortEncoded && modelValue === selection.modelArg)) {
    effortValue = effort && configValues(effort).find((candidate) =>
      candidate === selection.effort || (selection.effort === 'xhigh' && candidate === 'extra'));
    if (effortValue) await set(effort, effortValue);
    else if (effort || selection.effortArg || effortEncoded) throw new Error('AGY ACP 未提供所选推理档位');
  }

  // Preserve the native permission override on new and resumed ACP sessions.
  const mode = configOption(options, 'mode', ['mode']);
  if (!peer.skipPermissions && mode && mode.currentValue !== 'default') {
    if (!configValues(mode).includes('default')) throw new Error('AGY ACP 无法启用交互审批模式');
    await set(mode, 'default');
  }
  if (modelValue && configOption(options, 'model', ['model'])?.currentValue !== modelValue) {
    throw new Error('AGY ACP 会话设置改变了所选模型');
  }
  if (effortValue && options.find(option => option.id === effort.id)?.currentValue !== effortValue) {
    throw new Error('AGY ACP 会话设置改变了所选推理档位');
  }
}

function validateStart(message) {
  const selection = {};
  for (const key of ['sessionId', 'model', 'modelArg', 'effort', 'effortArg']) {
    const value = message[key] ?? '';
    if (value !== '' && !isCliToken(value)) throw new Error('无效的 AGY ACP 会话或模型参数');
    selection[key] = value;
  }
  if (typeof message.cwd !== 'string' || !path.isAbsolute(message.cwd) ||
      typeof message.text !== 'string' || !message.text.trim()) {
    throw new Error('无效的 AGY ACP 工作目录或提示词');
  }
  return selection;
}

// Serialize stale-socket recovery across concurrent bridge launches. Only remove a
// socket we own after ECONNREFUSED and a second check of its identity.
async function listenPrivate(server, socketPath) {
  await withFileLock(socketPath + '.lock', async () => {
    const file = await fs.lstat(socketPath).catch((error) => {
      if (error.code !== 'ENOENT') throw error;
    });
    if (file) {
      const busy = Object.assign(new Error('AGY ACP socket 地址已被占用'), { code: 'EADDRINUSE' });
      if (!file.isSocket() || file.uid !== process.getuid()) throw busy;
      const probe = net.createConnection(socketPath);
      probe.setTimeout(1000, () => probe.destroy(busy));
      try {
        await once(probe, 'connect');
        throw busy;
      } catch (error) {
        if (error.code !== 'ECONNREFUSED') throw error;
      } finally {
        probe.destroy();
      }
      const current = await fs.lstat(socketPath);
      if (file.dev !== current.dev || file.ino !== current.ino) throw busy;
      await fs.unlink(socketPath);
    }
    server.listen(socketPath);
    await once(server, 'listening');
  });
}

function permissionOptions(raw) {
  if (!Array.isArray(raw) || raw.length > 12) return null;
  const ids = new Set();
  for (const option of raw) {
    const id = option?.optionId;
    if (typeof id !== 'string' || !id.trim() || ids.has(id)) return null;
    ids.add(id);
  }
  const allowed = raw.filter((option) => APPROVAL_KINDS.has(option.kind));
  if (!allowed.some((item) => item.kind === 'allow_once') ||
      !allowed.some((item) => item.kind === 'reject_once')) return null;
  return allowed;
}

export async function startAgyAcpBridge({
  binary = resolveBinary('agy'), socketPath = agyAcpSocketPath(), cwd = WORKSPACE_DIR,
} = {}) {
  if (!binary) throw new Error('本机未安装 agy CLI');
  if (Buffer.byteLength(socketPath) > 103) throw new Error('AGY ACP socket 路径过长');
  const dir = path.dirname(socketPath);
  await fs.mkdir(dir, { recursive: true, mode: 0o700 });
  const stat = await fs.lstat(dir);
  if (!stat.isDirectory() || (stat.mode & 0o077) || (process.getuid && stat.uid !== process.getuid())) {
    throw new Error('AGY ACP socket 目录须由当前用户所有且权限为 0700');
  }

  // Only the bridge service can opt in. Never accept permission changes over the socket.
  const skipPermissions = process.env.ONE_UI_AGY_SKIP_PERMISSIONS === '1';
  const sessions = new Map();
  const peers = new Set();
  const sockets = new Set();
  let connection = null;

  function onAgentMessage(peer, message) {
    const run = sessions.get(message.params?.sessionId);
    if (run?.peer === peer && run.prompting && !run.cancelled && !run.finished) {
      if (message.method === 'session/update' && message.id === undefined) {
        run.announce();
        const update = message.params.update;
        if (update) run.send({ type: 'update', update });
      } else if (message.method === 'session/request_permission' && (typeof message.id === 'string' || Number.isSafeInteger(message.id))) {
        const options = permissionOptions(message.params.options);
        if (options && run.permissions.size < 12) {
          run.announce();
          const key = randomUUID();
          run.permissions.set(key, { rpcId: message.id, options });
          run.send({ type: 'permission', key, tool: message.params.toolCall, options });
          return;
        }
      }
    }
    if (message.id === undefined) return;
    if (message.method === 'session/request_permission') {
      peer.send({ id: message.id, result: { outcome: { outcome: 'cancelled' } } });
    } else {
      peer.send({ id: message.id, error: { code: -32601, message: 'Client method not supported' } });
    }
  }

  function getConnection() {
    if (!connection || connection.peer.closed || connection.peer.retiring) {
      const peer = new AcpConnection(binary, cwd, onAgentMessage, skipPermissions);
      peers.add(peer);
      void peer.exited.then(() => peers.delete(peer));
      const init = peer.request('initialize', {
        protocolVersion: 1, clientCapabilities: {}, clientInfo: { name: 'oneUI', version: '1' },
      }).then((result) => {
        if (result?.protocolVersion !== 1) throw new Error('AGY ACP 未协商到协议版本 1');
        return result.agentCapabilities || {};
      }).catch((error) => {
        peer.stop();
        throw error;
      });
      connection = { peer, init };
    }
    return connection;
  }

  const server = net.createServer((socket) => {
    sockets.add(socket);
    socket.on('error', () => socket.destroy());
    socket.setTimeout(SETUP_TIMEOUT, () => socket.destroy());
    let run;

    function send(message) {
      if (!writeJsonLine(socket, message)) socket.destroy();
    }

    function settlePermissions() {
      for (const { rpcId } of run.permissions.values()) {
        run.peer.send({ id: rpcId, result: { outcome: { outcome: 'cancelled' } } });
      }
      run.permissions.clear();
    }

    function closeNativeSession() {
      if (!run.canClose || !run.sessionId || run.peer.closed) return Promise.resolve(false);
      run.closing ??= run.peer.request('session/close', { sessionId: run.sessionId }, CANCEL_TIMEOUT)
        .then(() => true, () => false);
      return run.closing;
    }

    function cancel() {
      if (!run || run.finished || run.cancelled) return;
      run.cancelled = true;
      if (!run.prompting) {
        // Setup may still need to release a native session, but prompt() checks
        // cancelled before submitting a model request.
        send({ type: 'done', stopReason: 'cancelled' });
        socket.end();
        return;
      }
      run.peer.send({ method: 'session/cancel', params: { sessionId: run.sessionId } });
      settlePermissions();
      run.cancelTimer = setTimeout(async () => {
        const closed = await closeNativeSession();
        if (run.finished) return;
        if (!closed) {
          // Stop assigning new work to this peer. Other turns may still be streaming.
          run.peer.retiring = true;
          run.cancelUnconfirmed = true;
        }
        run.promptAbort.abort();
      }, CANCEL_TIMEOUT);
      run.cancelTimer.unref();
    }

    async function prompt(message) {
      const selection = validateStart(message);
      const { peer, init } = getConnection();
      run.peer = peer;
      peer.users++;
      const config = await init;
      run.canClose = Boolean(config.sessionCapabilities?.close);
      if (run.cancelled) return;
      const params = { cwd: message.cwd, mcpServers: [] };
      const nativeId = selection.sessionId;
      if (nativeId) {
        if (sessions.has(nativeId)) throw new Error('该 AGY 会话仍有任务在执行');
        sessions.set(nativeId, run);
        run.sessionId = nativeId;
      }
      let setup;
      if (!nativeId) {
        setup = await peer.request('session/new', params);
        const id = setup?.sessionId;
        if (!isCliToken(id) || sessions.has(id)) throw new Error('AGY ACP 返回了无效或重复的会话标识');
        run.sessionId = id;
        sessions.set(id, run);
      } else if (config.sessionCapabilities?.resume) {
        setup = await peer.request('session/resume', { ...params, sessionId: nativeId });
      } else if (config.loadSession) {
        setup = await peer.request('session/load', { ...params, sessionId: nativeId });
      } else {
        throw new Error('当前 AGY ACP 不支持恢复会话');
      }
      run.opened = true;
      if (run.cancelled) return;
      await applySelection(peer, run.sessionId, setup?.configOptions, selection);
      if (run.cancelled || socket.destroyed || socket.readableEnded) return;
      run.announce = () => {
        if (run.announced) return;
        run.announced = true;
        send({ type: 'session', id: run.sessionId });
      };
      run.promptAbort = new AbortController();
      run.prompting = true;
      const result = await peer.request('session/prompt', {
        sessionId: run.sessionId, prompt: [{ type: 'text', text: message.text }],
      }, 0, run.promptAbort.signal);
      if (result?.stopReason && result.stopReason !== 'cancelled') run.announce();
      return result;
    }

    async function perform(message) {
      let result;
      let failure;
      try {
        result = await prompt(message);
      } catch (error) {
        failure = error;
      } finally {
        run.finished = true;
        clearTimeout(run.cancelTimer);
        settlePermissions();
        const peer = run.peer;
        if (run.opened && !(await closeNativeSession())) peer.retiring = true;
        const releaseSession = () => {
          if (run.sessionId && sessions.get(run.sessionId) === run) sessions.delete(run.sessionId);
        };
        if (run.cancelUnconfirmed && !peer.closed) void peer.exited.then(releaseSession);
        else releaseSession();
        if (peer) {
          peer.users--;
          if (peer.retiring && peer.users === 0) {
            peer.stop();
            await peer.exited;
          }
        }
      }
      if (socket.writableEnded || socket.destroyed) return;
      if (run.cancelUnconfirmed || (failure && run.cancelled && run.prompting && run.peer.closed)) {
        send({ type: 'error', message: 'AGY ACP 未确认取消，当前任务可能仍在执行' });
      } else if (failure && !run.cancelled) send({ type: 'error', message: failure.message });
      else if (run.cancelled) send({ type: 'done', stopReason: 'cancelled' });
      else if (typeof result?.stopReason === 'string') {
        send({ type: 'done', stopReason: result.stopReason, usage: result.usage });
      } else send({ type: 'error', message: 'AGY ACP 未返回结束状态' });
      socket.end();
    }

    readJsonLines(socket, (message) => {
      if (!run && message.type === 'health') {
        send({ type: 'ready', skipPermissions });
        socket.end();
      } else if (!run && message.type === 'prompt') {
        socket.setTimeout(0);
        run = { send, permissions: new Map() };
        void perform(message).catch(() => socket.destroy());
      } else if (run && message.type === 'cancel') {
        cancel();
      } else if (run && message.type === 'permission') {
        const pending = run.permissions.get(message.key);
        const valid = pending?.options.some((option) => option.optionId === message.optionId);
        let ok = false;
        if (valid && !run.cancelled && !run.finished) {
          ok = run.peer.send({
            id: pending.rpcId, result: { outcome: { outcome: 'selected', optionId: message.optionId } },
          });
          if (ok) run.permissions.delete(message.key);
        }
        send({ type: 'permission_result', key: message.key, ok });
      } else socket.destroy();
    }, () => socket.destroy());
    socket.once('end', cancel);
    socket.once('close', () => {
      sockets.delete(socket);
      cancel();
    });
  });
  server.maxConnections = 32;
  await listenPrivate(server, socketPath);
  async function close() {
    for (const socket of sockets) socket.destroy();
    for (const peer of peers) peer.stop();
    await Promise.all([
      new Promise((resolve) => server.close(resolve)),
      ...Array.from(peers, peer => peer.exited),
    ]);
  }
  try {
    await fs.chmod(socketPath, 0o600);
  } catch (error) {
    await close();
    throw error;
  }
  return { close };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    const bridge = await startAgyAcpBridge();
    console.log('[oneUI] AGY ACP bridge ready');
    for (const signal of ['SIGINT', 'SIGTERM']) {
      process.once(signal, () => void bridge.close());
    }
  } catch (error) {
    console.error(`[oneUI] AGY ACP bridge: ${error.message}`);
    process.exitCode = 1;
  }
}
