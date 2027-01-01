import { spawn } from 'node:child_process';
import fs from 'node:fs/promises';
import path from 'node:path';
import { ROOT_DIR, runtimeConfig, expandUserPath } from '../config.mjs';
import { isValidSessionId, readStoredSession, withSessionLock } from '../store.mjs';
import { RUNS_ROOT, TERMINAL_RUN_STATUSES, isValidRunId, readRunState } from '../run_store.mjs';
import { appendAttachmentNotes, buildChildEnv, findBinary, HOME_DIR, RunnerError, sanitizeCliToken } from './common.mjs';
import { formatGenericToolStep } from './tools.mjs';
import {
  resolveSdkEntry,
  disposeSdkRuntime,
  findSessionFileForId,
  fetchModelsSdk,
  compactSessionSdk,
  getSessionStatsSdk,
  exportHtmlSdk,
  getCommandsSdk,
  runTurnSdk,
} from './pi_sdk.mjs';

export function shouldUseSdk() {
  const t = String(process.env.ONE_UI_PI_TRANSPORT || '').trim().toLowerCase();
  if (t === 'rpc') return false;
  if (t === 'sdk') return true;
  return Boolean(!process.env.PI_BIN && !runtimeConfig.pi?.bin && (process.env.ONE_UI_PI_SDK_ENTRY || runtimeConfig.pi?.sdkEntry));
}

export { disposeSdkRuntime };

const metadata = {
  id: 'pi', label: 'Pi', cmdName: 'pi', candidates: [
    expandUserPath(process.env.PI_BIN || runtimeConfig.pi?.bin),
    path.join(HOME_DIR, '.local', 'bin', 'pi'), '/usr/local/bin/pi',
  ],
};

export const PI_LOGIN_REQUIRED = 'Pi 尚无可用模型。请使用 Pi CLI 登录模型供应商，然后刷新模型列表。';
const GATEWAY_BASE_URL = process.env.ONE_UI_PI_GATEWAY_BASE_URL?.replace(/\/+$/, '');
const GATEWAY_PROVIDER = process.env.ONE_UI_PI_GATEWAY_PROVIDER || 'Gateway';
const HEALTH_CACHE_TTL_MS = 60_000;
const HEALTH_PROBE_TIMEOUT_MS = 2_000;
const THINKING_LEVELS = ['off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'];
const TOOL_NAMES = {
  bash: 'run_command', read: 'read_file', edit: 'edit_file', write: 'write_file',
  grep: 'grep_search', find: 'find_by_name', ls: 'list_dir',
};
const PI_TOOLS_LIST = [
  'read', 'bash', 'edit', 'write', 'grep', 'find', 'ls',
  'codemode', 'tool_search',
  'hindsight_recall', 'hindsight_retain', 'hindsight_reflect',
  'mcp__exa__web_search_exa', 'mcp__exa__web_fetch_exa',
  'list_mcp_resources', 'list_mcp_resource_templates', 'read_mcp_resource',
];
const PI_TOOLS = PI_TOOLS_LIST.join(',');
const MAX_RECORD_LENGTH = 16 * 1024 * 1024;
const RPC_TIMEOUT_MS = 15_000;
const ABORT_DEADLINE_MS = 3_000;
const MODEL_CACHE_TTL_MS = 5 * 60_000;
const TOOL_UPDATE_THROTTLE_MS = 350;
const THINKING_STEP_THROTTLE_MS = 1_200;
const THINKING_STEP_KEY = 'thinking-active';
const MAX_INLINE_IMAGE_BYTES = 10 * 1024 * 1024;
const MAX_INLINE_IMAGES = 4;
const DIALOG_METHODS = new Set(['select', 'confirm', 'input', 'editor']);
const IMAGE_MIME_BY_EXT = {
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
};
const KNOWN_EXTENSIONS = new Set(['gateway-models.js', 'hindsight.ts']);

const GATEWAY_SYNC_ENV = 'ONE_UI_PI_GATEWAY_SYNC';
const GATEWAY_SYNC_NOTICE = 'Pi Gateway 模型同步';

let healthCache = { expiresAt: 0, value: null };

function piAgentDirectory(home = HOME_DIR) {
  const dir = process.env.PI_CODING_AGENT_DIR;
  if (!dir) return path.join(home, '.pi', 'agent');
  if (dir === '~') return home;
  return dir.startsWith('~/') ? path.join(home, dir.slice(2)) : path.resolve(dir);
}

function sessionDirectory(sid) {
  if (!isValidSessionId(sid)) throw new Error('非法的 Pi 会话 ID');
  return path.join(ROOT_DIR, 'data', 'pi', 'sessions', sid);
}

function exportDirectory() {
  return path.join(ROOT_DIR, 'data', 'pi', 'exports');
}

async function removeSession(sid) {
  await fs.rm(sessionDirectory(sid), { recursive: true, force: true });
}

async function checkHealth() {
  const started = Date.now();
  const useSdk = shouldUseSdk();
  const bin = findBinary(metadata);
  if (!useSdk && !bin) {
    return {
      id: metadata.id, label: metadata.label, stream: 'sse', transport: 'rpc', ok: false,
      error: `本机未检测到 ${metadata.label} CLI（${metadata.cmdName}）`,
      latencyMs: Date.now() - started,
    };
  }
  const sdkEntry = useSdk ? resolveSdkEntry() : '';
  if (useSdk) {
    const readable = await fs.access(sdkEntry).then(() => true, () => false);
    if (!readable) {
      return {
        id: metadata.id, label: metadata.label, stream: 'sse', transport: 'sdk', ok: false,
        error: `未找到 Pi SDK 入口：${sdkEntry}`,
        latencyMs: Date.now() - started,
      };
    }
  }
  const now = Date.now();
  const cacheKey = useSdk ? `sdk:${sdkEntry}` : `rpc:${bin}`;
  if (healthCache.value && healthCache.expiresAt > now && healthCache.cacheKey === cacheKey) {
    return { ...healthCache.value, latencyMs: Date.now() - started };
  }
  const keyFile = process.env.ONE_UI_PI_GATEWAY_KEY_FILE;
  const key = GATEWAY_BASE_URL && keyFile ? await fs.readFile(keyFile, 'utf8').then(s => s.trim(), () => '') : '';
  let result = { id: metadata.id, label: metadata.label, stream: 'sse', transport: useSdk ? 'sdk' : 'rpc', ok: true, ...(bin && { bin }) };
  if (key) {
    try {
      const resp = await fetch(`${GATEWAY_BASE_URL}/models`, {
        headers: { Authorization: `Bearer ${key}`, Accept: 'application/json' },
        redirect: 'error',
        signal: AbortSignal.timeout(HEALTH_PROBE_TIMEOUT_MS),
      });
      await resp.body?.cancel();
      if (!resp.ok) {
        result = {
          id: metadata.id, label: metadata.label, stream: 'sse', transport: useSdk ? 'sdk' : 'rpc', ok: false, ...(bin && { bin }),
          error: resp.status === 401 || resp.status === 403
            ? `Gateway 凭据失效（HTTP ${resp.status}）`
            : `Gateway 网关异常（HTTP ${resp.status}）`,
        };
      }
    } catch (err) {
      result = {
        id: metadata.id, label: metadata.label, stream: 'sse', transport: useSdk ? 'sdk' : 'rpc', ok: false, ...(bin && { bin }),
        error: `Gateway 网关不可达：${err?.name === 'TimeoutError' ? '超时' : (err?.message || '连接失败')}`,
      };
    }
  }
  healthCache = { expiresAt: now + (result.ok ? HEALTH_CACHE_TTL_MS : 10_000), cacheKey, value: result };
  return { ...result, latencyMs: Date.now() - started };
}

function startRpc(bin, { cwd, args, env, detached = true, onEvent = () => {}, onFailure = () => {} }) {
  const childEnv = buildChildEnv(env);
  const proc = spawn(bin, ['--mode', 'rpc', '--no-approve', ...args], {
    cwd, env: childEnv, detached, stdio: ['pipe', 'pipe', 'pipe'],
  });
  const pending = new Map();
  let sequence = 0;
  let buffer = '';
  let stderr = '';
  let spawnError = null;
  let closed = false;
  let failed = false;
  let shutdownTimer;

  function failOnce(error) {
    if (failed) return;
    failed = true;
    buffer = '';
    onFailure(error);
  }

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
    if (failed) return;
    buffer += chunk;
    let newline;
    while ((newline = buffer.indexOf('\n')) !== -1) {
      if (newline > MAX_RECORD_LENGTH) {
        failOnce(new Error('Pi RPC 的单条事件超过 16 MB'));
        return;
      }
      const rawLine = buffer.slice(0, newline);
      buffer = buffer.slice(newline + 1);
      const line = rawLine.endsWith('\r') ? rawLine.slice(0, -1) : rawLine;
      if (!line.trim()) continue;
      try {
        const record = JSON.parse(line);
        if (record?.type === 'response') {
          pending.get(record.id)?.finish(record.success ? null : new Error(record.error || 'Pi RPC 命令失败'), record.data);
        } else if (record?.type) {
          onEvent(record);
        }
      } catch {
        failOnce(new Error('Pi RPC 返回了无效事件'));
        return;
      }
    }
    if (buffer.length > MAX_RECORD_LENGTH) {
      failOnce(new Error('Pi RPC 的单条事件超过 16 MB'));
    }
  });

  function sendRaw(record) {
    if (closed || proc.stdin.destroyed || proc.stdin.writableEnded) return false;
    proc.stdin.write(JSON.stringify(record) + '\n', (err) => { if (err) failOnce(err); });
    return true;
  }

  function call(type, fields = {}, timeout = RPC_TIMEOUT_MS) {
    if (closed || proc.stdin.destroyed || proc.stdin.writableEnded) return Promise.reject(new Error('Pi RPC 进程已退出'));
    const id = String(++sequence);
    return new Promise((resolve, reject) => {
      const finish = (error, data) => {
        if (!pending.delete(id)) return;
        clearTimeout(timer);
        if (error) reject(error);
        else resolve(data);
      };
      const timer = setTimeout(() => finish(new Error(`Pi RPC 命令等待超时（${type}）`)), timeout);
      pending.set(id, { finish });
      proc.stdin.write(JSON.stringify({ id, type, ...fields }) + '\n', (err) => { if (err) finish(err); });
    });
  }

  function close({ forceAfterMs = 2500 } = {}) {
    if (closed || shutdownTimer) return;
    if (!proc.stdin.destroyed && !proc.stdin.writableEnded) proc.stdin.end();
    const signal = sig => {
      if (!proc.pid || proc.exitCode !== null || proc.signalCode !== null) return;
      try { process.kill(detached ? -proc.pid : proc.pid, sig); } catch {}
    };
    shutdownTimer = setTimeout(() => {
      signal('SIGTERM');
      shutdownTimer = setTimeout(() => signal('SIGKILL'), 1000);
      shutdownTimer.unref();
    }, forceAfterMs);
    shutdownTimer.unref();
  }

  return { proc, call, sendRaw, close, exit };
}

const modelKey = (model) => model?.provider && model?.id ? `${model.provider}/${model.id}` : '';

async function withModelRpc(action, { env, onEvent, args = ['--no-session'] } = {}) {
  const bin = findBinary(metadata);
  if (!bin) throw new RunnerError(503, 'CLI_NOT_FOUND', '本机未安装 Pi CLI');
  const rpc = startRpc(bin, { cwd: ROOT_DIR, args, env, onEvent, detached: false, onFailure: () => rpc.close() });
  try {
    return await action(rpc);
  } finally {
    rpc.close();
    await rpc.exit;
  }
}

function modelDisplayName(model) {
  const name = model.name || model.id;
  if (model.provider !== GATEWAY_PROVIDER) return name;
  const slash = model.id.indexOf('/');
  if (slash <= 0) return name;
  const supplier = model.id.slice(0, slash);
  if (supplier === 'group') return name;
  const prefix = `${model.provider} · `;
  const label = name.startsWith(prefix) ? name.slice(prefix.length) : name;
  const suffix = ` · ${supplier}`;
  return `${prefix}${label}${label.endsWith(suffix) ? '' : suffix}`;
}

function effortsForModel(model) {
  return THINKING_LEVELS.filter((level) => {
    const mapped = model.thinkingLevelMap?.[level];
    if (mapped === null) return false;
    return level === 'off' || (Boolean(model.reasoning) && (mapped !== undefined || !['xhigh', 'max'].includes(level)));
  });
}

async function readFreshGatewayCatalog() {
  const dir = piAgentDirectory();
  const [settingsText, modelsJsonText, authJsonText, extEntries, cacheStat, cacheText] = await Promise.all([
    fs.readFile(path.join(dir, 'settings.json'), 'utf8').catch(() => ''),
    fs.readFile(path.join(dir, 'models.json'), 'utf8').catch(() => '{}'),
    fs.readFile(path.join(dir, 'auth.json'), 'utf8').catch(() => '{}'),
    fs.readdir(path.join(dir, 'extensions')).catch(() => []),
    fs.stat(path.join(dir, 'gateway-model-cache.json')).catch(() => null),
    fs.readFile(path.join(dir, 'gateway-model-cache.json'), 'utf8').catch(() => ''),
  ]);
  if (!settingsText || !cacheStat || !cacheText) return null;
  if (Date.now() - cacheStat.mtimeMs > MODEL_CACHE_TTL_MS) return null;
  if (!extEntries.includes('gateway-models.js')) return null;
  if (extEntries.some((name) => !KNOWN_EXTENSIONS.has(name) && !name.startsWith('.'))) return null;
  const modelsCfg = JSON.parse(modelsJsonText || '{}');
  if (Object.keys(modelsCfg?.providers || {}).length > 0) return null;
  const authCfg = JSON.parse(authJsonText || '{}');
  if (Object.keys(authCfg || {}).length > 0) return null;
  const settings = JSON.parse(settingsText);
  if (settings?.defaultProvider !== GATEWAY_PROVIDER) return null;
  const catalog = JSON.parse(cacheText);
  if (!Array.isArray(catalog?.data) || !catalog.data.length || catalog.has_more === true) return null;

  const seen = new Set();
  const models = [];
  for (const row of catalog.data) {
    const id = row?.id;
    if (typeof id !== 'string' || !/^[!-~]{1,240}$/.test(id) || seen.has(id)) return null;
    seen.add(id);
    const declared = row.supported_reasoning_levels ?? row.reasoning_levels;
    const levels = new Set((Array.isArray(declared) ? declared : [])
      .map(level => typeof level === 'string' ? level : level?.effort));
    const reasoning = row.reasoning === true || THINKING_LEVELS.slice(1).some(level => levels.has(level));
    const thinkingLevelMap = reasoning && levels.size > 0
      ? Object.fromEntries(THINKING_LEVELS.map(level => [
        level, levels.has(level) ? level : level === 'off' && levels.has('none') ? 'none' : null,
      ]))
      : undefined;
    const name = [row.display_name, row.name].find(value => typeof value === 'string' && value.trim());
    const piModel = {
      provider: GATEWAY_PROVIDER,
      id,
      name: name?.trim().slice(0, 240) || id,
      reasoning,
      ...(thinkingLevelMap && { thinkingLevelMap }),
    };
    models.push({
      id: `${GATEWAY_PROVIDER}/${id}`,
      name: modelDisplayName(piModel),
      provider: GATEWAY_PROVIDER,
      efforts: effortsForModel(piModel),
    });
  }
  const preferred = settings.defaultModel ? `${GATEWAY_PROVIDER}/${settings.defaultModel}` : '';
  const defaultModel = models.some((m) => m.id === preferred) ? preferred : (models[0]?.id || '');
  const defaultEffort = THINKING_LEVELS.includes(settings.defaultThinkingLevel) ? settings.defaultThinkingLevel : 'off';
  return { models, defaultModel, defaultEffort, efforts: THINKING_LEVELS };
}

async function fetchModels({ refresh = false } = {}) {
  if (!refresh) {
    try {
      const fast = await readFreshGatewayCatalog();
      if (fast) return fast;
    } catch {
      // Fall back to authoritative discovery below.
    }
  }
  if (shouldUseSdk()) {
    return fetchModelsSdk({
      agentDir: piAgentDirectory(),
      tools: PI_TOOLS_LIST,
      refresh,
      modelKey,
      modelDisplayName,
      effortsForModel,
      thinkingLevels: THINKING_LEVELS,
      loginRequiredMessage: PI_LOGIN_REQUIRED,
    });
  }
  const extensions = path.join(piAgentDirectory(HOME_DIR), 'extensions');
  const refreshGateway = refresh && await fs.lstat(path.join(extensions, 'gateway-models.js')).then(() => true, error => {
    if (error.code === 'ENOENT') return false;
    throw error;
  });
  let gatewayNotice;
  return withModelRpc(async (rpc) => {
    const { models: available } = await rpc.call('get_available_models', {}, RPC_TIMEOUT_MS);
    if (refreshGateway && gatewayNotice?.notifyType !== 'info') {
      throw new RunnerError(503, 'PI_GATEWAY_REFRESH_FAILED', gatewayNotice?.message || 'Pi 未返回 Gateway 模型同步结果');
    }
    const state = await rpc.call('get_state', {}, 5_000);
    const defaultModel = modelKey(state.model);
    const { levels } = defaultModel ? await rpc.call('get_available_thinking_levels', {}, 5_000) : { levels: ['off'] };
    const models = available.filter(modelKey).map((model) => ({
      id: modelKey(model),
      name: modelDisplayName(model),
      provider: model.provider,
      efforts: modelKey(model) === defaultModel ? levels : effortsForModel(model),
    }));
    return {
      models, defaultModel, defaultEffort: state.thinkingLevel || 'off', efforts: THINKING_LEVELS,
      ...(models.length ? {} : { unavailableReason: PI_LOGIN_REQUIRED }),
    };
  }, {
    env: refreshGateway
      ? { [GATEWAY_SYNC_ENV]: 'force', PI_OFFLINE: null }
      : { [GATEWAY_SYNC_ENV]: 'auto' },
    onEvent(event) {
      if (event.type !== 'extension_ui_request' || event.method !== 'notify') return;
      if (event.message?.startsWith(`${GATEWAY_SYNC_NOTICE}：`)) gatewayNotice = event;
    },
  });
}

async function preparePromptInput(text, attachments, { supportsImages = true, signal } = {}) {
  if (!Array.isArray(attachments) || !attachments.length) return { message: text, images: [] };
  const images = [];
  const noteAttachments = [];
  for (const att of attachments) {
    signal?.throwIfAborted();
    if (!att?.path) continue;
    const ext = path.extname(String(att.name || att.path)).toLowerCase();
    const mimeType = IMAGE_MIME_BY_EXT[ext] || (String(att.mime || '').startsWith('image/') ? att.mime : '');
    let inlined = false;
    if (supportsImages && mimeType && Object.values(IMAGE_MIME_BY_EXT).includes(mimeType) && images.length < MAX_INLINE_IMAGES) {
      try {
        const st = await fs.lstat(att.path);
        if (st.isFile() && st.size > 0 && st.size <= MAX_INLINE_IMAGE_BYTES) {
          const data = await fs.readFile(att.path, { encoding: 'base64', signal });
          images.push({ type: 'image', data, mimeType });
          inlined = true;
        }
      } catch {
        signal?.throwIfAborted();
        // Fall through with path note only so the model can see the error explicitly.
      }
    }
    // Always retain local path note so the model can inspect, copy, or reference the original file on disk.
    noteAttachments.push(inlined ? { ...att, name: `${att.name}（已同时作为图片直传）` } : att);
  }
  return { message: appendAttachmentNotes(text, noteAttachments), images };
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
  if (Number.isFinite(usage.cost?.total) && usage.cost.total >= 0) {
    turn.usage.cost_usd = Number(((turn.usage.cost_usd ?? 0) + usage.cost.total).toFixed(8));
  }
}

async function assertResumed(state, directory, expectedId) {
  const file = state.sessionFile;
  if (state.sessionId === expectedId && state.messageCount > 0 && typeof file === 'string' &&
      path.dirname(path.resolve(file)) === directory && (await fs.stat(file).catch(() => null))?.isFile()) return;
  throw new RunnerError(409, 'PI_HISTORY_MISSING',
    'Pi 原生会话缺失或无法恢复。请恢复配套的 Pi 会话文件，或使用「新对话」开启新上下文。');
}

function extractPartialToolText(partialResult) {
  if (!partialResult) return '';
  if (typeof partialResult === 'string') return partialResult;
  const content = partialResult.content;
  if (Array.isArray(content)) {
    return content
      .filter((b) => b?.type === 'text' && typeof b.text === 'string')
      .map((b) => b.text)
      .join('');
  }
  return '';
}

function toQuestionGroup(record) {
  const id = String(record.id);
  const title = String(record.title || 'Pi 请求确认');
  const message = String(record.message || record.placeholder || '');
  if (record.method === 'confirm') {
    return {
      id, mode: 'request', status: 'pending',
      questions: [{ id: 'confirm', header: title, title: message || title, options: [{ label: '确认' }, { label: '取消' }], allowFreeText: false }],
    };
  }
  if (record.method === 'select') {
    const options = (Array.isArray(record.options) ? record.options : []).map((opt) => ({ label: String(opt) }));
    return {
      id, mode: 'request', status: 'pending',
      questions: [{ id: 'select', header: title, title: message || title, options, allowFreeText: false }],
    };
  }
  return {
    id, mode: 'request', status: 'pending',
    questions: [{ id: record.method, header: title, title: message || title, options: [], allowFreeText: true }],
  };
}

async function assertSessionIdle(sid) {
  const entries = await fs.readdir(RUNS_ROOT, { withFileTypes: true }).catch((err) => {
    if (err.code === 'ENOENT') return [];
    throw err;
  });
  const ids = entries.filter((entry) => entry.isDirectory() && isValidRunId(entry.name))
    .map((entry) => entry.name).sort().reverse();
  const readConcurrency = 8;
  for (let start = 0; start < ids.length; start += readConcurrency) {
    const states = await Promise.all(ids.slice(start, start + readConcurrency).map(readRunState));
    if (states.some((state) => state?.backend === 'pi' && state.sid === sid && !TERMINAL_RUN_STATUSES.has(state.status))) {
      throw new RunnerError(409, 'PI_SESSION_BUSY', '该 Pi 会话正在执行中，请等待完成或先停止任务');
    }
  }
}

function createEventHandler({ run, turn, onSettled, onDialogRequest, onExtensionError }) {
  const toolArgs = new Map();
  const toolUpdateAt = new Map();
  let thinkingBuffer = '';
  let thinkingLastFlushAt = 0;
  let messageOffset = 0;

  return (event) => {
    if (run.stopping) return;
    const { type, message } = event;
    if (type === 'extension_ui_request' && DIALOG_METHODS.has(event.method)) {
      onDialogRequest?.(event);
    } else if (type === 'extension_error') {
      const msg = String(event.error || '扩展运行异常').slice(0, 180);
      run.setStatus(`Pi 扩展报错：${msg}`);
      onExtensionError?.(event);
    } else if (type === 'message_start' && message?.role === 'assistant') {
      messageOffset = run.text.length;
      turn.error = '';
    } else if (type === 'message_update') {
      const inner = event.assistantMessageEvent;
      if (inner?.type === 'text_delta' && inner.delta) {
        run.appendDelta(run.text.length === messageOffset && messageOffset ? `\n\n${inner.delta}` : inner.delta);
      } else if (inner?.type === 'thinking_delta' && inner.delta) {
        thinkingBuffer = (thinkingBuffer + inner.delta).slice(-4000);
        const now = Date.now();
        if (now - thinkingLastFlushAt >= THINKING_STEP_THROTTLE_MS) {
          thinkingLastFlushAt = now;
          run.addStep({ key: THINKING_STEP_KEY, title: '思考过程', detail: thinkingBuffer.slice(-1200), status: 'running', statusLabel: 'Pi 正在思考…' });
          run.setStatus('Pi 正在思考…');
        }
      } else if (inner?.type === 'thinking_end') {
        const content = String(inner.content || thinkingBuffer || '').trim();
        thinkingBuffer = '';
        thinkingLastFlushAt = 0;
        if (content) {
          run.addStep({ key: THINKING_STEP_KEY, title: '思考过程', detail: content.slice(-1200), status: 'done', statusLabel: '思考完成' });
        }
      }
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
      const durationSeconds = Number.isFinite(event.durationMs) ? event.durationMs / 1000 : undefined;
      const step = formatGenericToolStep(TOOL_NAMES[event.toolName] || event.toolName, toolArgs.get(key), {
        key, state: finished ? 'DONE' : 'RUNNING', durationSeconds,
      });
      if (finished) {
        toolArgs.delete(key);
        toolUpdateAt.delete(key);
      }
      if (event.isError) step.status = 'error';
      run.addStep(step);
      run.setStatus(finished ? 'Pi 正在生成…' : step.statusLabel);
    } else if (type === 'tool_execution_update') {
      const key = event.toolCallId;
      const now = Date.now();
      if (key && now - (toolUpdateAt.get(key) || 0) >= TOOL_UPDATE_THROTTLE_MS) {
        const tail = extractPartialToolText(event.partialResult).trim().slice(-400);
        if (tail) {
          toolUpdateAt.set(key, now);
          const step = formatGenericToolStep(TOOL_NAMES[event.toolName] || event.toolName, toolArgs.get(key), {
            key, state: 'RUNNING',
          });
          step.detail = step.detail ? `${step.detail}\n${tail}` : tail;
          run.addStep(step);
        }
      }
    } else if (type === 'compaction_start') {
      const reason = event.reason === 'overflow' ? '溢出恢复' : event.reason === 'threshold' ? '达到阈值' : '手动';
      run.setStatus(`Pi 正在压缩上下文（${reason}）…`);
    } else if (type === 'compaction_end') {
      if (event.aborted) {
        run.setStatus('Pi 上下文压缩已取消');
      } else if (event.errorMessage) {
        run.setStatus(`Pi 上下文压缩失败：${String(event.errorMessage).slice(0, 120)}`);
      } else if (event.willRetry) {
        run.replaceText(run.text.slice(0, messageOffset));
        turn.error = '';
        run.setStatus('Pi 压缩完成，正在重试…');
      } else {
        run.setStatus('Pi 上下文压缩完成');
      }
    } else if (type === 'summarization_retry_scheduled') {
      run.setStatus(`Pi 摘要压缩重试中（${event.attempt}/${event.maxAttempts}）…`);
    } else if (type === 'summarization_retry_attempt_start') {
      run.setStatus('Pi 正在执行摘要压缩重试…');
    } else if (type === 'summarization_retry_finished') {
      run.setStatus('Pi 正在生成…');
    } else if (type === 'auto_retry_start') {
      run.setStatus(`Pi 正在重试（${event.attempt}/${event.maxAttempts}）…`);
    } else if (type === 'auto_retry_end') {
      if (event.success) {
        turn.error = '';
        run.setStatus('Pi 重试成功，正在继续…');
      } else if (event.finalError) {
        turn.error = event.finalError;
        run.setStatus(`Pi 重试失败：${String(event.finalError).slice(0, 120)}`);
      }
    } else if (type === 'agent_end' && event.willRetry && turn.error) {
      run.replaceText(run.text.slice(0, messageOffset));
      turn.error = '';
    } else if (type === 'agent_settled') {
      turn.completed = true;
      if (event.aborted && !turn.error) turn.error = 'Pi 中止了请求';
      onSettled?.(event);
    }
  };
}

async function resolveExistingSessionFile(sid) {
  const directory = sessionDirectory(sid);
  const stored = await readStoredSession('pi', sid);
  const sessionFile = await findSessionFileForId(directory, stored?.cliSessionId || `oneui-${sid}`);
  if (!sessionFile) throw new RunnerError(404, 'PI_SESSION_NOT_FOUND', '未找到与 Pi 会话 ID 匹配的原生会话文件');
  return { directory, sessionFile };
}

async function runWithExistingSession(sid, action, { mutate = false } = {}) {
  const exec = async () => {
    if (mutate) await assertSessionIdle(sid);
    const { sessionFile } = await resolveExistingSessionFile(sid);
    return withModelRpc(action, {
      args: ['--session', sessionFile],
      env: { [GATEWAY_SYNC_ENV]: 'auto' },
    });
  };
  return mutate ? withSessionLock(`pi:${sid}`, exec) : exec();
}

async function compactSession(sid, { customInstructions } = {}) {
  if (shouldUseSdk()) {
    return withSessionLock(`pi:${sid}`, async () => {
      await assertSessionIdle(sid);
      const { directory, sessionFile } = await resolveExistingSessionFile(sid);
      return compactSessionSdk({
        cwd: ROOT_DIR, agentDir: piAgentDirectory(), tools: PI_TOOLS_LIST,
        sessionDir: directory, sessionFile, customInstructions, modelKey,
      });
    });
  }
  return runWithExistingSession(sid, (rpc) =>
    rpc.call('compact', customInstructions ? { customInstructions: String(customInstructions) } : {}, 120_000),
  { mutate: true });
}

async function getSessionStats(sid) {
  if (shouldUseSdk()) {
    const { directory, sessionFile } = await resolveExistingSessionFile(sid);
    return getSessionStatsSdk({
      cwd: ROOT_DIR, agentDir: piAgentDirectory(), tools: PI_TOOLS_LIST,
      sessionDir: directory, sessionFile, modelKey,
    });
  }
  return runWithExistingSession(sid, (rpc) => rpc.call('get_session_stats', {}, RPC_TIMEOUT_MS));
}

async function exportHtml(sid, requestedName) {
  const baseDir = exportDirectory();
  await fs.mkdir(baseDir, { recursive: true, mode: 0o700 });
  const rawInput = requestedName == null || requestedName === '' ? `pi-${sid}.html` : String(requestedName);
  if (rawInput.includes('/') || rawInput.includes('\\') || rawInput.includes('..') ||
      !/^[A-Za-z0-9._-]{1,120}\.html$/i.test(rawInput)) {
    throw new RunnerError(400, 'INVALID_EXPORT_PATH', '导出文件名非法，仅允许安全 .html 文件名（禁止路径分隔符或 ..）');
  }
  const target = path.resolve(baseDir, rawInput);
  if (path.dirname(target) !== path.resolve(baseDir)) {
    throw new RunnerError(400, 'INVALID_EXPORT_PATH', '禁止导出到指定目录之外');
  }
  const existing = await fs.lstat(target).catch(() => null);
  if (existing?.isSymbolicLink()) {
    throw new RunnerError(400, 'INVALID_EXPORT_PATH', '禁止覆盖符号链接目标');
  }
  if (shouldUseSdk()) {
    const { directory, sessionFile } = await resolveExistingSessionFile(sid);
    return exportHtmlSdk({
      cwd: ROOT_DIR, agentDir: piAgentDirectory(), tools: PI_TOOLS_LIST,
      sessionDir: directory, sessionFile, outputPath: target, modelKey,
    });
  }
  return runWithExistingSession(sid, (rpc) => rpc.call('export_html', { outputPath: target }, 30_000));
}

async function getCommands() {
  if (shouldUseSdk()) {
    return getCommandsSdk({ cwd: ROOT_DIR, agentDir: piAgentDirectory(), tools: PI_TOOLS_LIST });
  }
  return withModelRpc((rpc) => rpc.call('get_commands', {}, RPC_TIMEOUT_MS), {
    env: { [GATEWAY_SYNC_ENV]: 'auto' },
  });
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
  if (shouldUseSdk()) {
    return runTurnSdk({
      session, text, attachments, model, effort, cwd,
      agentDir: piAgentDirectory(),
      tools: PI_TOOLS_LIST,
      directory, run, turn, expectResume, bindCliSessionId, onFinalize,
      helpers: {
        modelKey, assertResumed, preparePromptInput, toQuestionGroup,
        createEventHandler, removeSession, loginRequiredMessage: PI_LOGIN_REQUIRED,
      },
    });
  }
  const interactiveUi = process.env.ONE_UI_PI_INTERACTIVE_UI === '1';
  const expectedId = session.cliSessionId || `oneui-${session.id}`;
  const args = ['--session-dir', directory, '--session-id', sanitizeCliToken(expectedId), '--tools', PI_TOOLS];
  const pendingDialogs = new Map();
  let activeModel = null;
  let promptAccepted = false;

  const expirePendingDialogs = ({ sendCancel = true } = {}) => {
    for (const [id, entry] of pendingDialogs) {
      pendingDialogs.delete(id);
      if (sendCancel) rpc.sendRaw({ type: 'extension_ui_response', id, cancelled: true });
      run.addQuestion({ ...entry.group, status: 'expired' });
    }
  };

  const handleEvent = createEventHandler({
    run,
    turn,
    onSettled() {
      if (promptAccepted) rpc.close();
    },
    onDialogRequest(event) {
      if (typeof event.id !== 'string' || !event.id) return;
      if (interactiveUi && run.controlHandler) {
        const group = toQuestionGroup(event);
        pendingDialogs.set(event.id, { record: event, group });
        run.addQuestion(group);
        run.setStatus(`等待用户回答：${event.title || event.method}`);
      } else {
        rpc.sendRaw({ type: 'extension_ui_response', id: event.id, cancelled: true });
        turn.extensionError = 'Pi 扩展需要交互，oneUI 已取消该对话框。请在 Pi CLI 中完成此操作。';
        run.setStatus(turn.extensionError);
      }
    },
  });

  const rpc = startRpc(bin, {
    cwd,
    args,
    env: { [GATEWAY_SYNC_ENV]: 'auto' },
    onFailure: (err) => run.stopWithError(err.message),
    onEvent: handleEvent,
  });

  run.proc = rpc.proc;
  run.procPid = rpc.proc.pid || null;
  if (run.procPid) onCliSpawned?.(run.procPid);
  run.setControlHandler(async (cmd) => {
    if (run.stopping || !cmd) return false;
    if (cmd.action === 'steer') {
      const supportsImages = !Array.isArray(activeModel?.input) || activeModel.input.includes('image');
      const { message, images } = await preparePromptInput(String(cmd.text || ''), cmd.attachments || [], { supportsImages });
      if (run.stopping || run.done || (!message && !images.length)) return false;
      const rpcType = cmd.mode === 'followUp' ? 'follow_up' : 'steer';
      await rpc.call(rpcType, { message, ...(images.length && { images }) });
      return true;
    }
    if (cmd.action === 'respond_request' && pendingDialogs.has(cmd.questionId)) {
      const entry = pendingDialogs.get(cmd.questionId);
      pendingDialogs.delete(cmd.questionId);
      const val = String(cmd.text || Object.values(cmd.values || {}).flat()[0] || '').trim();
      let sent = false;
      if (!val) {
        sent = rpc.sendRaw({ type: 'extension_ui_response', id: entry.record.id, cancelled: true });
        run.addQuestion({ ...entry.group, status: 'expired' });
        return sent;
      }
      if (entry.record.method === 'confirm') {
        const confirmed = /^(确认|是|yes|ok|true|允许|继续)$/i.test(val);
        sent = rpc.sendRaw({ type: 'extension_ui_response', id: entry.record.id, confirmed });
      } else {
        sent = rpc.sendRaw({ type: 'extension_ui_response', id: entry.record.id, value: val });
      }
      run.addQuestion({
        ...entry.group,
        status: 'answered',
        answer: { text: val, values: cmd.values || {}, answeredAt: new Date().toISOString() },
      });
      run.setStatus('Pi 正在继续执行…');
      return sent;
    }
    return false;
  });

  let abortDeadline;
  run.setStopHandler(() => {
    if (abortDeadline) return;
    expirePendingDialogs({ sendCancel: true });
    abortDeadline = setTimeout(() => rpc.close({ forceAfterMs: 300 }), ABORT_DEADLINE_MS);
    abortDeadline.unref();
    void rpc.call('abort', {}, ABORT_DEADLINE_MS).then(() => rpc.close(), () => rpc.close({ forceAfterMs: 300 }));
  });
  run.setStatus('正在连接 Pi…');
  void rpc.exit.then(async ({ code, signal, spawnError, stderr }) => {
    clearTimeout(abortDeadline);
    expirePendingDialogs({ sendCancel: false });
    run.setStopHandler(null);
    run.setControlHandler(null);
    if (run.deleted) await removeSession(session.id).catch(() => {});
    await onFinalize(code, signal, spawnError, '', stderr);
  });

  try {
    let state = await rpc.call('get_state');
    if (expectResume) await assertResumed(state, directory, expectedId);
    let requestedModel = model;
    let requestedEffort = effort;
    let fellBackFromOffline = false;
    if (requestedModel && requestedModel !== modelKey(state.model)) {
      const split = requestedModel.indexOf('/');
      if (split <= 0 || split === requestedModel.length - 1) {
        throw new RunnerError(400, 'PI_INVALID_MODEL', 'Pi 模型须使用 provider/model 格式');
      }
      let applied;
      try {
        applied = await rpc.call('set_model', { provider: requestedModel.slice(0, split), modelId: requestedModel.slice(split + 1) });
      } catch (err) {
        // Only auto-fallback when the saved/requested model no longer exists in Pi's catalog (e.g. legacy sessions).
        const catalog = await rpc.call('get_available_models').catch(() => null);
        const stillAvailable = Array.isArray(catalog?.models) && catalog.models.some((m) => modelKey(m) === requestedModel);
        if (!stillAvailable && state.model) {
          const fallbackId = modelKey(state.model);
          run.setStatus(`原模型 ${requestedModel} 已下线，已自动回退到 ${fallbackId}`);
          requestedModel = fallbackId;
          fellBackFromOffline = true;
        } else {
          throw new RunnerError(400, 'PI_MODEL_NOT_FOUND', err.message);
        }
      }
      if (!fellBackFromOffline) {
        if (applied && typeof applied === 'object' && applied.provider && applied.id) {
          state = { ...state, model: applied };
        } else {
          state = await rpc.call('get_state');
        }
      }
    }
    if (!state.model) throw new Error(PI_LOGIN_REQUIRED);
    activeModel = state.model;
    if (requestedEffort && requestedEffort !== state.thinkingLevel) {
      const { levels } = await rpc.call('get_available_thinking_levels');
      if (!levels.includes(requestedEffort)) {
        if (fellBackFromOffline) {
          requestedEffort = state.thinkingLevel || 'off';
        } else {
          throw new RunnerError(400, 'PI_UNSUPPORTED_EFFORT', `Pi 模型不支持所选推理档位 ${requestedEffort}，请刷新模型列表后重选。`);
        }
      }
      if (requestedEffort !== state.thinkingLevel) {
        await rpc.call('set_thinking_level', { level: requestedEffort });
        state = await rpc.call('get_state');
        if (state.thinkingLevel !== requestedEffort) {
          throw new RunnerError(409, 'PI_EFFORT_NOT_APPLIED', 'Pi 未应用所选推理档位，请刷新模型列表后重选。');
        }
      }
    }
    const desiredName = String(session.title || '').trim();
    if (state.sessionFile && desiredName && desiredName !== '新对话' && desiredName !== state.sessionName) {
      void rpc.call('set_session_name', { name: desiredName }, 5_000).catch(() => {});
    }
    if (!run.stopping) {
      if (requestedModel && modelKey(state.model) !== requestedModel) {
        throw new RunnerError(409, 'PI_MODEL_NOT_APPLIED', 'Pi 未应用所选模型，请刷新模型列表后重选。');
      }
      run.effectiveModel = modelKey(state.model);
      run.effectiveEffort = state.thinkingLevel || 'off';
      bindCliSessionId(state.sessionId);
      run.setStatus(fellBackFromOffline ? `已回退到 ${run.effectiveModel}，正在生成…` : 'Pi 正在生成…');
      const supportsImages = !Array.isArray(state.model?.input) || state.model.input.includes('image');
      const { message, images } = await preparePromptInput(text, attachments, { supportsImages });
      if (!run.stopping && !run.done) {
        const result = await rpc.call('prompt', { message, ...(images.length && { images }) });
        promptAccepted = true;
        if (result?.disposition === 'handled') turn.completed = true;
      }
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

export { preparePromptInput, toQuestionGroup, createEventHandler };

export default {
  metadata, checkHealth, fetchModels, runTurn, removeSession,
  compactSession, getSessionStats, getCommands, exportHtml,
};
