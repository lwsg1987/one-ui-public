import { spawn } from 'node:child_process';
import fs from 'node:fs/promises';
import path from 'node:path';
import { ROOT_DIR, runtimeConfig, expandUserPath } from '../config.mjs';
import { isValidSessionId } from '../store.mjs';
import { appendAttachmentNotes, buildChildEnv, findBinary, HOME_DIR, RunnerError, sanitizeCliToken } from './common.mjs';
import { formatGenericToolStep } from './tools.mjs';

const metadata = {
  id: 'pi', label: 'Pi', cmdName: 'pi', candidates: [
    expandUserPath(process.env.PI_BIN || runtimeConfig.pi?.bin),
    path.join(HOME_DIR, '.local', 'bin', 'pi'), '/usr/local/bin/pi',
  ],
};

export const PI_LOGIN_REQUIRED = 'Pi 尚无可用模型。请使用 Pi CLI 登录模型供应商，然后刷新模型列表。';
const THINKING_LEVELS = ['off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'];
const TOOL_NAMES = { bash: 'run_command', read: 'read_file', edit: 'edit_file', write: 'write_file',
  grep: 'grep_search', find: 'find_by_name', ls: 'list_dir' };
const MAX_RECORD_LENGTH = 16 * 1024 * 1024;
const RPC_TIMEOUT_MS = 15_000;
const DIALOG_METHODS = new Set(['select', 'confirm', 'input', 'editor']);

function sessionDirectory(sid) {
  if (!isValidSessionId(sid)) throw new Error('非法的 Pi 会话 ID');
  return path.join(ROOT_DIR, 'data', 'pi', 'sessions', sid);
}

async function removeSession(sid) {
  await fs.rm(sessionDirectory(sid), { recursive: true, force: true });
}

function startRpc(bin, { cwd, args, detached = true, onEvent = () => {}, onFailure = () => {} }) {
  const proc = spawn(bin, ['--mode', 'rpc', '--offline', '--no-approve', ...args], {
    cwd, env: buildChildEnv(), detached, stdio: ['pipe', 'pipe', 'pipe'],
  });
  const pending = new Map();
  let sequence = 0;
  let buffer = '';
  let stderr = '';
  let spawnError = null;
  let closed = false;
  let shutdownTimer;

  function failPending(error) {
    for (const { finish } of pending.values()) finish(error);
  }

  const exit = new Promise((resolve) => {
    proc.once('error', (err) => { spawnError = err; });
    proc.once('close', (code, signal) => {
      closed = true;
      clearTimeout(shutdownTimer);
      failPending(spawnError || new Error('Pi RPC 进程已退出'));
      resolve({ code, signal, spawnError, stderr: stderr.trim().split('\n').slice(-3) });
    });
  });

  proc.stdin.on('error', failPending);
  proc.stderr.setEncoding('utf8').on('data', (chunk) => { stderr = (stderr + chunk).slice(-1800); });
  proc.stdout.setEncoding('utf8').on('data', (chunk) => {
    buffer += chunk;
    let newline;
    while ((newline = buffer.indexOf('\n')) !== -1 && newline <= MAX_RECORD_LENGTH) {
      const line = buffer.slice(0, newline);
      buffer = buffer.slice(newline + 1);
      if (!line.trim()) continue;
      try {
        const record = JSON.parse(line);
        if (record?.type === 'response') {
          pending.get(record.id)?.finish(record.success ? null : new Error(record.error || 'Pi RPC 命令失败'), record.data);
        } else if (record?.type) {
          if (record.type === 'extension_ui_request' && DIALOG_METHODS.has(record.method) &&
              typeof record.id === 'string' && record.id && !proc.stdin.writableEnded) {
            proc.stdin.write(JSON.stringify({
              type: 'extension_ui_response', id: record.id, cancelled: true,
            }) + '\n', (err) => { if (err) onFailure(err); });
          }
          onEvent(record);
        }
      } catch {
        onFailure(new Error('Pi RPC 返回了无效事件'));
      }
    }
    if (buffer.length > MAX_RECORD_LENGTH) {
      buffer = '';
      onFailure(new Error('Pi RPC 的单条事件超过 16 MB'));
    }
  });

  function call(type, fields = {}) {
    if (closed || proc.stdin.destroyed || proc.stdin.writableEnded) return Promise.reject(new Error('Pi RPC 进程已退出'));
    const id = String(++sequence);
    return new Promise((resolve, reject) => {
      const finish = (error, data) => {
        if (!pending.delete(id)) return;
        clearTimeout(timer);
        if (error) reject(error);
        else resolve(data);
      };
      const timer = setTimeout(() => finish(new Error(`Pi RPC 命令等待超时（${type}）`)), RPC_TIMEOUT_MS);
      pending.set(id, { finish });
      proc.stdin.write(JSON.stringify({ id, type, ...fields }) + '\n', (err) => { if (err) finish(err); });
    });
  }

  function close() {
    if (closed || shutdownTimer) return;
    proc.stdin.end();
    const signal = sig => {
      if (!proc.pid || proc.exitCode !== null || proc.signalCode !== null) return;
      try { process.kill(detached ? -proc.pid : proc.pid, sig); } catch {}
    };
    shutdownTimer = setTimeout(() => {
      signal('SIGTERM');
      shutdownTimer = setTimeout(() => signal('SIGKILL'), 1000);
      shutdownTimer.unref();
    }, 2500);
    shutdownTimer.unref();
  }

  return { proc, call, close, exit };
}

const modelKey = (model) => model?.provider && model?.id ? `${model.provider}/${model.id}` : '';

async function withModelRpc(action) {
  const bin = findBinary(metadata);
  if (!bin) throw new RunnerError(503, 'CLI_NOT_FOUND', '本机未安装 Pi CLI');
  const rpc = startRpc(bin, { cwd: ROOT_DIR, args: ['--no-session'], detached: false, onFailure: () => rpc.close() });
  try {
    return await action(rpc);
  } finally {
    rpc.close();
    await rpc.exit;
  }
}

async function fetchModels() {
  return withModelRpc(async (rpc) => {
    const { models: available } = await rpc.call('get_available_models');
    const state = await rpc.call('get_state');
    const defaultModel = modelKey(state.model);
    const { levels } = defaultModel ? await rpc.call('get_available_thinking_levels') : { levels: ['off'] };
    const models = available.filter(modelKey).map((model) => ({
      id: modelKey(model), name: model.name || model.id, provider: model.provider,
      efforts: modelKey(model) === defaultModel ? levels : THINKING_LEVELS.filter((level) => {
        const mapped = model.thinkingLevelMap?.[level];
        if (mapped === null) return false;
        return level === 'off' || (Boolean(model.reasoning) && (mapped !== undefined || !['xhigh', 'max'].includes(level)));
      }),
    }));
    return {
      models, defaultModel, defaultEffort: state.thinkingLevel || 'off', efforts: THINKING_LEVELS,
      ...(models.length ? {} : { unavailableReason: PI_LOGIN_REQUIRED }),
    };
  });
}

function addUsage(turn, usage) {
  if (!usage) return;
  turn.usage ??= {
    usage_scope: 'turn', input_tokens: 0, output_tokens: 0, cache_read_tokens: 0, cache_write_tokens: 0, modelCalls: 0,
  };
  turn.usage.modelCalls += 1;
  for (const [source, target] of [['input', 'input_tokens'], ['output', 'output_tokens'],
    ['cacheRead', 'cache_read_tokens'], ['cacheWrite', 'cache_write_tokens']]) {
    if (Number.isFinite(usage[source]) && usage[source] >= 0) turn.usage[target] += usage[source];
  }
}

async function assertResumed(state, directory, expectedId) {
  const file = state.sessionFile;
  if (state.sessionId === expectedId && state.messageCount > 0 && typeof file === 'string' &&
      path.dirname(path.resolve(file)) === directory && (await fs.stat(file).catch(() => null))?.isFile()) return;
  throw new RunnerError(409, 'PI_HISTORY_MISSING',
    'Pi 原生会话缺失或无法恢复。请恢复配套的 Pi 会话文件，或使用「新对话」开启新上下文。');
}

async function runTurn({ session, text, attachments, model, effort, cwd, run, turn, expectResume, bindCliSessionId },
  { bin, onCliSpawned, onFinalize }) {
  const directory = sessionDirectory(session.id);
  const accepted = { accepted: true, backend: 'pi', sessionId: session.id };
  if (!run.stopping) await fs.mkdir(directory, { recursive: true, mode: 0o700 });
  if (run.stopping) {
    if (run.deleted) await removeSession(session.id);
    await onFinalize(0);
    return accepted;
  }
  const expectedId = session.cliSessionId || `oneui-${session.id}`;
  const args = ['--session-dir', directory, '--session-id', sanitizeCliToken(expectedId),
    '--tools', 'read,bash,edit,write,grep,find,ls,mcp__exa__web_search_exa,mcp__exa__web_fetch_exa'];
  const toolArgs = new Map();
  let messageOffset = 0;
  let promptAccepted = false;

  const rpc = startRpc(bin, { cwd, args, onFailure: (err) => run.stopWithError(err.message), onEvent(event) {
    if (run.stopping) return;
    const { type, message } = event;
    if (type === 'extension_ui_request' && DIALOG_METHODS.has(event.method)) {
      turn.extensionError = 'Pi 扩展需要交互，oneUI 已取消该对话框。请在 Pi CLI 中完成此操作。';
      run.setStatus(turn.extensionError);
    } else if (type === 'message_start' && message?.role === 'assistant') {
      messageOffset = run.text.length;
      turn.error = '';
    } else if (type === 'message_update' && event.assistantMessageEvent?.type === 'text_delta') {
      const delta = event.assistantMessageEvent.delta;
      if (delta) run.appendDelta(run.text.length === messageOffset && messageOffset ? `\n\n${delta}` : delta);
    } else if (type === 'message_end' && message?.role === 'assistant') {
      addUsage(turn, message.usage);
      const fullText = (message.content || []).filter((block) => block.type === 'text').map((block) => block.text).join('');
      const failed = ['error', 'aborted'].includes(message.stopReason);
      if (fullText || !failed) {
        const final = run.text.slice(0, messageOffset) + (fullText && messageOffset ? '\n\n' : '') + fullText;
        if (final !== run.text) run.replaceText(final);
      }
      if (failed) turn.error = message.errorMessage || 'Pi 模型请求未完成';
    } else if (type === 'tool_execution_start' || type === 'tool_execution_end') {
      const key = event.toolCallId;
      const finished = type === 'tool_execution_end';
      if (!finished) toolArgs.set(key, event.args);
      const step = formatGenericToolStep(TOOL_NAMES[event.toolName] || event.toolName, toolArgs.get(key), {
        key, state: finished ? 'DONE' : 'RUNNING', durationSeconds: event.durationMs / 1000,
      });
      if (finished) toolArgs.delete(key);
      if (event.isError) step.status = 'error';
      run.addStep(step);
      run.setStatus(finished ? 'Pi 正在生成…' : step.statusLabel);
    } else if (type === 'auto_retry_start') {
      run.setStatus(`Pi 正在重试（${event.attempt}/${event.maxAttempts}）…`);
    } else if (type === 'agent_end' && event.willRetry && turn.error) {
      run.replaceText(run.text.slice(0, messageOffset));
    } else if (type === 'agent_settled') {
      turn.completed = true;
      if (event.aborted && !turn.error) turn.error = 'Pi 中止了请求';
      if (promptAccepted) rpc.close();
    }
  } });

  run.proc = rpc.proc;
  run.procPid = rpc.proc.pid || null;
  if (run.procPid) onCliSpawned?.(run.procPid);
  let abortDeadline;
  run.setStopHandler(() => {
    if (abortDeadline) return;
    abortDeadline = setTimeout(() => rpc.close(), 1000);
    abortDeadline.unref();
    void rpc.call('abort').catch(() => rpc.close());
  });
  run.setStatus('正在连接 Pi…');
  void rpc.exit.then(async ({ code, signal, spawnError, stderr }) => {
    clearTimeout(abortDeadline);
    run.setStopHandler(null);
    if (run.deleted) await removeSession(session.id).catch(() => {});
    await onFinalize(code, signal, spawnError, '', stderr);
  });

  try {
    let state = await rpc.call('get_state');
    if (expectResume) await assertResumed(state, directory, expectedId);
    if (model && model !== modelKey(state.model)) {
      const split = model.indexOf('/');
      if (split <= 0 || split === model.length - 1) throw new Error('Pi 模型须使用 provider/model 格式');
      await rpc.call('set_model', { provider: model.slice(0, split), modelId: model.slice(split + 1) });
      state = await rpc.call('get_state');
    }
    if (!state.model) throw new Error(PI_LOGIN_REQUIRED);
    if (effort && effort !== state.thinkingLevel) {
      const { levels } = await rpc.call('get_available_thinking_levels');
      if (!levels.includes(effort)) {
        throw new RunnerError(400, 'PI_UNSUPPORTED_EFFORT', `Pi 模型不支持所选推理档位 ${effort}，请刷新模型列表后重选。`);
      }
      await rpc.call('set_thinking_level', { level: effort });
      state = await rpc.call('get_state');
      if (state.thinkingLevel !== effort) {
        throw new RunnerError(409, 'PI_EFFORT_NOT_APPLIED', 'Pi 未应用所选推理档位，请刷新模型列表后重选。');
      }
    }
    if (!run.stopping) {
      if (model && modelKey(state.model) !== model) {
        throw new RunnerError(409, 'PI_MODEL_NOT_APPLIED', 'Pi 未应用所选模型，请刷新模型列表后重选。');
      }
      run.effectiveModel = modelKey(state.model);
      run.effectiveEffort = state.thinkingLevel || 'off';
      bindCliSessionId(state.sessionId);
      run.setStatus('Pi 正在生成…');
      const result = await rpc.call('prompt', { message: appendAttachmentNotes(text, attachments) });
      promptAccepted = true;
      if (result?.disposition === 'handled') turn.completed = true;
    }
    if (turn.completed || run.stopping) rpc.close();
  } catch (error) {
    if (!run.stopping) {
      turn.error = error.message;
      if (error instanceof RunnerError) turn.errorCode = error.code;
    }
    rpc.close();
  }
  return accepted;
}

export default { metadata, fetchModels, runTurn, removeSession };
