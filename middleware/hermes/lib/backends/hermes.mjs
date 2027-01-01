import fs from 'node:fs/promises';
import fssync from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { HOME_DIR, RunnerError, appendAttachmentNotes, buildChildEnv, isCliToken, sanitizeCliToken, validatePromptArgument } from './common.mjs';
import { formatGenericToolStep, summarizeToolOutput } from './tools.mjs';
import { loadEnvFileMap } from '../utils.mjs';

const HERMES_POLICY_SYNC_SCRIPT = fileURLToPath(new URL('../hermes_policy_sync.py', import.meta.url));
const HERMES_MODEL_OPTIONS_SCRIPT = fileURLToPath(new URL('../hermes_model_options.py', import.meta.url));
const HERMES_HOME = process.env.HERMES_HOME || path.join(HOME_DIR, '.hermes');
const HERMES_CONFIG = process.env.HERMES_CONFIG || path.join(HERMES_HOME, 'config.yaml');
const HERMES_ENV = process.env.HERMES_ENV || path.join(HERMES_HOME, '.env');

const HERMES_REASONING_LEVELS = ['default', 'none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max', 'ultra'];
const HERMES_REASONING_LABELS = {
  default: '跟随配置',
  none: '关闭',
  minimal: '极简',
  low: '低',
  medium: '中',
  high: '高',
  xhigh: '超高',
  max: '最大',
  ultra: '极限',
};

const metadata = {
  id: 'hermes',
  label: 'Hermes',
  stream: 'sse',
  defaultEfforts: HERMES_REASONING_LEVELS,
  candidates: [
    process.env.HERMES_BIN,
    '/usr/local/bin/hermes',
    path.join(HOME_DIR, '.local', 'bin', 'hermes'),
    path.join(HOME_DIR, '.hermes', 'bin', 'hermes'),
  ].filter(Boolean),
  cmdName: 'hermes',
};

function stripYamlInlineComment(line) {
  let quote = '';
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (quote) {
      if (ch === '\\' && quote === '"') i++;
      else if (ch === quote) quote = '';
      continue;
    }
    if (ch === '"' || ch === "'") quote = ch;
    else if (ch === '#' && (i === 0 || /\s/.test(line[i - 1]))) {
      return line.slice(0, i).trimEnd();
    }
  }
  return line.trimEnd();
}

function unquoteYaml(val) {
  const s = String(val || '').trim();
  if ((s.startsWith('"') && s.endsWith('"')) || (s.startsWith("'") && s.endsWith("'"))) {
    return s.slice(1, -1).trim();
  }
  return s;
}


function providerDisplayLabel(providerId, rawName = '') {
  if (providerId === 'gateway') return 'Gateway';
  const clean = String(rawName || '').trim().replace(/\s*\([^)]*\)\s*$/, '').trim();
  if (clean && clean.length <= 24) return clean;
  return providerId;
}

function modelDisplayLabel(providerId, slug) {
  if (providerId !== 'gateway') return slug;
  const slash = slug.indexOf('/');
  if (slash <= 0) return slug;
  const supplier = slug.slice(0, slash);
  if (supplier === 'group') return slug;
  const model = slug.slice(slash + 1);
  return `${model} · ${supplier}`;
}

export function parseHermesConfig(text) {
  const lines = String(text || '').split(/\r?\n/);
  let section = '';
  let directIndent = null;
  let defaultModel = '';
  let defaultProvider = '';
  let defaultReasoning = 'default';
  const providers = [];
  let currentProvider = null;
  let providerIndent = -1;
  let inModels = false;
  let modelsIndent = -1;
  let currentModel = null;

  for (const rawLine of lines) {
    const stripped = stripYamlInlineComment(rawLine);
    const trimmed = stripped.trim();
    if (!trimmed) continue;
    const indent = stripped.length - stripped.trimStart().length;

    if (indent === 0) {
      const m = trimmed.match(/^([A-Za-z0-9_-]+):\s*(.*)$/);
      if (m) {
        section = m[1];
        directIndent = null;
        currentProvider = null;
        inModels = false;
        currentModel = null;
      }
      continue;
    }

    directIndent = directIndent === null ? indent : Math.min(directIndent, indent);
    if (section === 'model' && indent === directIndent) {
      const m = trimmed.match(/^(default|model|provider):\s*(.+)$/);
      if (m) {
        const val = unquoteYaml(m[2]);
        if (m[1] === 'provider') defaultProvider = val;
        else if (!defaultModel || m[1] === 'default') defaultModel = val;
      }
    } else if (section === 'agent' && indent === directIndent) {
      const m = trimmed.match(/^reasoning_effort:\s*(.+)$/);
      if (m) {
        const level = unquoteYaml(m[1]).toLowerCase();
        defaultReasoning = level === 'false' ? 'none' : level || 'default';
      }
    } else if (section === 'providers') {
      if (currentProvider && indent <= providerIndent) {
        currentProvider = null;
        inModels = false;
        currentModel = null;
      }
      if (!currentProvider) {
        const pm = trimmed.match(/^([A-Za-z0-9_.-]+|"[^"]+"|'[^']+'):\s*$/);
        if (pm) {
          const id = unquoteYaml(pm[1]);
          currentProvider = { id, name: '', api: '', keyEnv: '', models: [] };
          providerIndent = indent;
          inModels = false;
          currentModel = null;
          providers.push(currentProvider);
        }
        continue;
      }
      if (inModels && indent <= modelsIndent) {
        inModels = false;
        currentModel = null;
      }
      if (inModels) {
        const mm = trimmed.match(/^-\s*id:\s*(.+)$/);
        if (mm) {
          const id = unquoteYaml(mm[1]);
          currentModel = id ? { id, contextLength: null } : null;
          if (currentModel) currentProvider.models.push(currentModel);
          continue;
        }
        if (currentModel) {
          const cm = trimmed.match(/^context_length:\s*(\d+)/);
          if (cm) currentModel.contextLength = Number(cm[1]);
        }
        continue;
      }
      const km = trimmed.match(/^([A-Za-z0-9_-]+):\s*(.*)$/);
      if (!km) continue;
      const [, key, rawVal] = km;
      if (key === 'models') {
        inModels = true;
        modelsIndent = indent;
        currentModel = null;
      } else if (key === 'name') {
        currentProvider.name = unquoteYaml(rawVal);
      } else if (key === 'api') {
        currentProvider.api = unquoteYaml(rawVal);
      } else if (key === 'key_env') {
        currentProvider.keyEnv = unquoteYaml(rawVal);
      }
    }
  }

  return { defaultModel, defaultProvider, defaultReasoning, providers };
}

export function splitHermesModel(rawModel, providers = []) {
  const s = String(rawModel || '').trim();
  if (!s || s === 'default') return { provider: '', model: '' };
  const slash = s.indexOf('/');
  if (slash > 0) {
    const prefix = s.slice(0, slash).trim();
    const rest = s.slice(slash + 1).trim();
    if (providers.some((p) => p.id === prefix)) {
      return { provider: prefix, model: rest };
    }
  }
  for (const p of providers) {
    if ((p.models || []).some((m) => m.id === s)) {
      return { provider: p.id, model: s };
    }
  }
  return { provider: '', model: s };
}

export async function readHermesConfigParsed() {
  let text = '';
  try {
    text = await fs.readFile(HERMES_CONFIG, 'utf8');
  } catch {}
  return parseHermesConfig(text);
}

export async function resolveHermesModelEndpoint(rawModel) {
  const cfg = await readHermesConfigParsed();
  const useRaw = !rawModel || rawModel === 'default'
    ? (cfg.defaultProvider && cfg.defaultModel ? `${cfg.defaultProvider}/${cfg.defaultModel}` : cfg.defaultModel)
    : rawModel;
  const { provider: provId, model } = splitHermesModel(useRaw, cfg.providers);
  const resolvedProvId = provId || cfg.defaultProvider;
  const resolvedModel = model || cfg.defaultModel;
  const prov = cfg.providers.find((p) => p.id === resolvedProvId);
  if (!prov?.api || !resolvedModel) return null;
  const envMap = await loadEnvFileMap(HERMES_ENV);
  const apiKey = (prov.keyEnv ? (process.env[prov.keyEnv] || envMap[prov.keyEnv] || '') : '').trim();
  if (prov.keyEnv && !apiKey) return null;
  return {
    provider: prov.id,
    model: resolvedModel,
    baseUrl: prov.api.replace(/\/+$/, ''),
    apiKey,
  };
}

function buildHermesModelsPayload({ defaultModel, defaultProvider, defaultReasoning, providers }) {
  const defaultProvObj = providers.find((p) => p.id === defaultProvider);
  const defaultProvLabel = defaultProvider
    ? providerDisplayLabel(defaultProvider, defaultProvObj?.name)
    : '';
  const defaultLabel = modelDisplayLabel(defaultProvider, defaultModel);
  const defaultDisplay = [defaultProvLabel, defaultLabel].filter(Boolean).join(' · ') || '默认';

  const found = [];
  const seen = new Set();
  const orderedProviders = defaultProvider
    ? [
        ...providers.filter((p) => p.id === defaultProvider),
        ...providers.filter((p) => p.id !== defaultProvider),
      ]
    : providers;

  for (const prov of orderedProviders) {
    const provLabel = providerDisplayLabel(prov.id, prov.name);
    for (const m of prov.models || []) {
      const slug = typeof m === 'string' ? m.trim() : String(m?.id || '').trim();
      const id = `${prov.id}/${slug}`;
      if (!isCliToken(prov.id) || !isCliToken(slug) || !isCliToken(id) || seen.has(id)) continue;
      seen.add(id);
      found.push({
        id,
        provider: prov.id,
        providerName: provLabel,
        model: slug,
        name: `${provLabel} · ${modelDisplayLabel(prov.id, slug)}`,
        backend: 'hermes',
        efforts: HERMES_REASONING_LEVELS,
      });
    }
  }

  if (defaultModel) {
    const defId = defaultProvider ? `${defaultProvider}/${defaultModel}` : defaultModel;
    if (isCliToken(defaultModel) && isCliToken(defId) && !seen.has(defId)) {
      seen.add(defId);
      const provLabel = defaultProvLabel || '默认';
      found.unshift({
        id: defId,
        provider: defaultProvider || 'default',
        providerName: provLabel,
        model: defaultModel,
        name: `${provLabel} · ${defaultLabel}`,
        backend: 'hermes',
        efforts: HERMES_REASONING_LEVELS,
      });
    }
  }

  const internalModels = [
    {
      id: 'default',
      provider: 'default',
      providerName: '默认',
      model: defaultModel || '',
      name: `跟随配置（${defaultDisplay}）`,
      backend: 'hermes',
      efforts: HERMES_REASONING_LEVELS,
    },
    ...found,
  ];
  // Omit redundant per-model `efforts`/`backend` from the public payload (frontend falls back to top-level `efforts`).
  const publicModels = internalModels.map(({ id, provider, providerName, model, name }) => ({
    id,
    provider,
    providerName,
    model,
    name,
  }));

  return {
    backend: 'hermes',
    models: publicModels,
    _internalModels: internalModels,
    defaultModel: 'default',
    defaultEffort: HERMES_REASONING_LEVELS.includes(defaultReasoning) ? defaultReasoning : 'default',
    efforts: HERMES_REASONING_LEVELS,
    effortLabels: HERMES_REASONING_LABELS,
  };
}

export async function fetchHermesModelsFromGateway({ refresh = false } = {}) {
  const runtime = resolveHermesPolicySyncRuntime(HERMES_MODEL_OPTIONS_SCRIPT);
  if (!runtime) {
    throw new RunnerError(
      503,
      'HERMES_MODEL_SYNC_UNAVAILABLE',
      '无法连接 Hermes 模型目录组件，请确认 Hermes 已正确安装'
    );
  }
  const timeoutMs = refresh ? 45_000 : 15_000;
  const reqJson = JSON.stringify({ refresh: Boolean(refresh) });

  return await new Promise((resolve, reject) => {
    const child = spawn(runtime.pythonBin, ['-I', HERMES_MODEL_OPTIONS_SCRIPT], {
      env: buildChildEnv({ HERMES_AGENT_DIR: runtime.agentDir }),
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = '';
    let settled = false;
    let killTimer = null;
    const clearAllTimers = () => {
      clearTimeout(timer);
      if (killTimer) {
        clearTimeout(killTimer);
        killTimer = null;
      }
    };
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      try {
        child.kill('SIGTERM');
      } catch {}
      killTimer = setTimeout(() => {
        try {
          child.kill('SIGKILL');
        } catch {}
      }, 2000);
      killTimer.unref();
      reject(new RunnerError(504, 'HERMES_MODEL_SYNC_TIMEOUT', '同步 Hermes 模型清单超时'));
    }, timeoutMs);
    timer.unref();

    child.stdin.on('error', (err) => {
      if (settled) return;
      settled = true;
      clearAllTimers();
      try {
        child.kill('SIGTERM');
      } catch {}
      reject(new RunnerError(500, 'HERMES_MODEL_SYNC_FAILED', `写入 Hermes 模型查询请求失败：${err.message}`));
    });
    child.stdout.on('data', (chunk) => {
      if (stdout.length < 8 * 1024 * 1024) stdout += chunk.toString('utf8');
    });
    child.stderr.on('data', (chunk) => {
      if (stderr.length < 16 * 1024) stderr += chunk.toString('utf8');
    });
    child.on('error', (err) => {
      if (settled) return;
      settled = true;
      clearAllTimers();
      reject(new RunnerError(500, 'HERMES_MODEL_SYNC_FAILED', `同步 Hermes 模型清单失败：${err.message}`));
    });
    child.on('close', (code) => {
      if (settled) return;
      settled = true;
      clearAllTimers();
      const lastLine = stdout.trim().split('\n').pop() || '';
      let parsed = null;
      try {
        parsed = lastLine ? JSON.parse(lastLine) : null;
      } catch {}
      if (code === 0 && parsed?.ok) {
        resolve(parsed);
        return;
      }
      const errMsg = parsed?.error || stderr.trim().split('\n').slice(-2).join(' ') || `退出码 ${code}`;
      reject(new RunnerError(503, 'HERMES_MODEL_SYNC_FAILED', `同步 Hermes 模型清单失败：${errMsg}`));
    });
    child.stdin.end(reqJson);
  });
}

export async function fetchHermesModels(options = {}) {
  const configPath = options.configPath || HERMES_CONFIG;
  const refresh = Boolean(options.refresh);
  let text = '';
  try {
    text = await fs.readFile(configPath, 'utf8');
  } catch {}

  const cfg = parseHermesConfig(text);

  if (options.gatewayFetch || !options.configPath) {
    try {
      const rpcFn = options.gatewayFetch || fetchHermesModelsFromGateway;
      const rpcRes = await rpcFn({ refresh });
      if (rpcRes?.ok && Array.isArray(rpcRes.providers)) {
        const rpcProviders = rpcRes.providers.map((p) => ({
          id: String(p.slug || '').trim(),
          name: String(p.name || '').trim(),
          models: Array.isArray(p.models) ? p.models : [],
        })).filter((p) => p.id);
        return buildHermesModelsPayload({
          defaultModel: String(rpcRes.model || cfg.defaultModel || '').trim(),
          defaultProvider: String(rpcRes.provider || cfg.defaultProvider || '').trim(),
          defaultReasoning: cfg.defaultReasoning,
          providers: rpcProviders,
        });
      }
    } catch (err) {
      if (refresh) throw err;
    }
  }

  return buildHermesModelsPayload(cfg);
}

const HERMES_SELF_MODEL_CHECK_RE = /^(?:检测模型|检测当前模型|测一下你是什么模型|测一下当前智能体模型)[？?！!。.]?$/;
export const HERMES_IMAGE_UNSUPPORTED_MESSAGE = '当前 Hermes 接入不支持图片附件，请移除图片后再发送。';

export function buildHermesCmdArgs({ session, model, effort, text, attachments = [], providers = [], selection }) {
  if (attachments.some((attachment) => attachment.is_image)) {
    throw new RunnerError(400, 'HERMES_IMAGE_UNSUPPORTED', HERMES_IMAGE_UNSUPPORTED_MESSAGE);
  }
  const rawPrompt = appendAttachmentNotes(text, attachments);
  const trimmedPrompt = rawPrompt.trim();
  const fullPrompt =
    !attachments.length && HERMES_SELF_MODEL_CHECK_RE.test(trimmedPrompt)
      ? `/self-model-check ${trimmedPrompt}`
      : rawPrompt;
  validatePromptArgument(fullPrompt);
  const cmdArgs = ['chat', '--format', 'stream-json', '--oneshot', '--yolo'];
  const isResume = Boolean(session?.cliSessionId);
  const useModel = model || session?.model ? sanitizeCliToken(model || session.model, '') : '';
  const useEffort = effort || session?.effort ? sanitizeCliToken(effort || session.effort, '') : '';
  const resolved = selection || splitHermesModel(useModel, providers);
  // On resume, Hermes rejects -m/--reasoning when they differ from immutable launch_request.
  // Runtime switches must go through gateway session.mutate before spawning `hermes chat --resume`.
  if (isResume) {
    cmdArgs.push('--resume', sanitizeCliToken(session.cliSessionId));
  } else {
    if (useModel && useModel !== 'default') {
      if (resolved.provider) cmdArgs.push('--provider', resolved.provider);
      if (resolved.model) cmdArgs.push('-m', resolved.model);
    }
    if (useEffort && useEffort !== 'default') cmdArgs.push('--reasoning', useEffort);
  }
  cmdArgs.push('-q', fullPrompt);
  return { cmdArgs, isResume, selection: resolved, useModel, useProvider: resolved.provider, useModelSlug: resolved.model, useEffort };
}

function resolveHermesPolicySyncRuntime(scriptPath = HERMES_POLICY_SYNC_SCRIPT) {
  const agentDir = process.env.HERMES_AGENT_DIR || path.join(HOME_DIR, '.hermes', 'hermes-agent');
  if (!fssync.existsSync(agentDir) || !fssync.existsSync(scriptPath)) {
    return null;
  }
  const candidates = [];
  if (process.env.HERMES_PYTHON) candidates.push(process.env.HERMES_PYTHON);
  const wrapperPath = path.join(agentDir, '.hermes', 'bin', 'hermes');
  try {
    const wrapper = fssync.readFileSync(wrapperPath, 'utf8');
    const m = wrapper.match(/^\s*exec\s+([^\s]+python3(?:\.\d+)?)\b/m);
    if (m) candidates.push(m[1]);
  } catch {}
  const toolsDir = path.join(HOME_DIR, '.hermes', 'tools');
  try {
    for (const entry of fssync.readdirSync(toolsDir).sort().reverse()) {
      if (entry.startsWith('python-')) {
        candidates.push(path.join(toolsDir, entry, 'bin', 'python3'));
      }
    }
  } catch {}
  for (const py of candidates) {
    if (py && fssync.existsSync(py)) {
      return { pythonBin: py, agentDir };
    }
  }
  return null;
}

export async function syncHermesResumePolicy({
  sessionId,
  model = '',
  provider = '',
  effort = '',
  prevModel = '',
  prevEffort = '',
  signal,
}) {
  const normPrevModel = String(prevModel || '').trim().toLowerCase();
  const normPrevEffort = String(prevEffort || '').trim().toLowerCase();
  const normModel = String(model || '').trim();
  const normEffort = String(effort || '').trim().toLowerCase();

  const allowModelReset =
    normModel.toLowerCase() === 'default' && Boolean(normPrevModel) && normPrevModel !== 'default';
  const allowEffortReset =
    normEffort === 'default' && Boolean(normPrevEffort) && normPrevEffort !== 'default';
  const needsCheck =
    (Boolean(normModel) && normModel.toLowerCase() !== 'default') ||
    (Boolean(normEffort) && normEffort !== 'default') ||
    allowModelReset ||
    allowEffortReset;
  if (!needsCheck) return { ok: true, changed: false, skipped: true };

  const runtime = resolveHermesPolicySyncRuntime();
  if (!runtime) {
    throw new RunnerError(
      503,
      'HERMES_POLICY_SYNC_UNAVAILABLE',
      '无法连接 Hermes 模型同步组件，已中止本次续聊以避免使用错误模型或推理强度'
    );
  }

  const defaults = allowModelReset || allowEffortReset ? await readHermesConfigParsed() : null;
  const reqJson = JSON.stringify({
    default_model: defaults?.defaultModel,
    default_provider: defaults?.defaultProvider === 'auto' ? '' : defaults?.defaultProvider,
    default_effort: defaults?.defaultReasoning,
    session_id: sessionId,
    model: normModel,
    provider: String(provider || '').trim(),
    effort: normEffort,
    allow_model_reset: allowModelReset,
    allow_effort_reset: allowEffortReset,
  });

  signal?.throwIfAborted();
  return await new Promise((resolve, reject) => {
    const child = spawn(runtime.pythonBin, ['-I', HERMES_POLICY_SYNC_SCRIPT], {
      env: buildChildEnv({ HERMES_AGENT_DIR: runtime.agentDir }),
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = '';
    let settled = false;
    let killTimer = null;
    const clearAllTimers = () => {
      clearTimeout(timer);
      if (killTimer) {
        clearTimeout(killTimer);
        killTimer = null;
      }
    };
    const terminate = () => {
      try { child.kill('SIGTERM'); } catch {}
      killTimer ??= setTimeout(() => {
        try { child.kill('SIGKILL'); } catch {}
      }, 1000);
      killTimer.unref();
    };
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      terminate();
      reject(new RunnerError(504, 'HERMES_POLICY_SYNC_TIMEOUT', '同步 Hermes 会话模型设置超时'));
    }, 15_000);
    timer.unref();
    signal?.addEventListener('abort', terminate, { once: true });
    child.once('close', () => {
      signal?.removeEventListener('abort', terminate);
      clearAllTimers();
    });

    child.stdin.on('error', (err) => {
      if (settled) return;
      settled = true;
      clearAllTimers();
      try {
        child.kill('SIGTERM');
      } catch {}
      reject(new RunnerError(500, 'HERMES_POLICY_SYNC_FAILED', `写入 Hermes 同步请求失败：${err.message}`));
    });
    child.stdout.setEncoding('utf8').on('data', chunk => {
      stdout = (stdout + chunk).slice(-64 * 1024);
    });
    child.stderr.setEncoding('utf8').on('data', chunk => {
      stderr = (stderr + chunk).slice(-16 * 1024);
    });
    child.on('error', (err) => {
      if (settled) return;
      settled = true;
      clearAllTimers();
      reject(new RunnerError(500, 'HERMES_POLICY_SYNC_FAILED', `同步 Hermes 会话模型失败：${err.message}`));
    });
    child.on('close', (code) => {
      if (settled) return;
      settled = true;
      clearAllTimers();
      const lastLine = stdout.trim().split('\n').pop() || '';
      let parsed = null;
      try {
        parsed = lastLine ? JSON.parse(lastLine) : null;
      } catch {}
      if (code === 0 && parsed?.ok) {
        resolve(parsed);
        return;
      }
      if (parsed?.unavailable) {
        reject(new RunnerError(503, 'HERMES_POLICY_SYNC_UNAVAILABLE',
          parsed.error || '无法连接 Hermes 模型同步组件，未发送续聊消息'));

        return;
      }
      const errMsg = parsed?.error || stderr.trim().split('\n').slice(-2).join(' ') || `退出码 ${code}`;
      reject(new RunnerError(409, parsed?.partial ? 'HERMES_POLICY_SYNC_PARTIAL' : 'HERMES_POLICY_SYNC_FAILED',
        parsed?.partial ? `Hermes 策略可能已部分更新，未发送续聊消息。请刷新后核对：${errMsg}` :
          `切换 Hermes 会话模型/推理强度失败：${errMsg}`));
    });
    child.stdin.end(reqJson);
  });
}

async function buildCommand(context) {
  const raw = sanitizeCliToken(context.model || context.session?.model || '');
  // Resolve once in the parent and carry the exact provider + nested slug into the worker.
  let selection = context.hermesSelection;
  if (!selection) {
    const cfg = await readHermesConfigParsed();
    selection = splitHermesModel(raw, cfg.providers);
    if (raw.includes('/') && !cfg.providers.some(p => raw.startsWith(p.id + '/'))) {
      const catalog = await (context.getModels || fetchHermesModels)();
      const entry = catalog.models?.find((m) => m.id === raw && m.provider && m.model &&
        m.provider + '/' + m.model === raw);
      if (entry) {
        selection = { provider: sanitizeCliToken(entry.provider), model: sanitizeCliToken(entry.model) };
      } else if (!selection.provider) {
        throw new RunnerError(409, 'HERMES_UNKNOWN_ROUTE', '无法确认 Hermes 服务商，请刷新模型列表后重新选择');
      }
    }
  }
  return { ...buildHermesCmdArgs({ ...context, selection }), statusLabel: 'Hermes 正在思考…' };
}

async function prepareRun({ session, run, prevModel, prevEffort }, built) {
  if (!built.isResume) return;
  run?.setStatus('正在同步 Hermes 模型设置…');
  const controller = new AbortController();
  run?.setStopHandler(() => controller.abort());
  let syncRes;
  try {
    syncRes = await syncHermesResumePolicy({
      sessionId: sanitizeCliToken(session.cliSessionId),
      model: built.useModelSlug || built.useModel,
      provider: built.useProvider || '',
      effort: built.useEffort,
      prevModel,
      prevEffort,
      signal: controller.signal,
    });
  } catch (err) {
    if (!controller.signal.aborted) throw err;
    return;
  } finally {
    run?.setStopHandler(null);
  }
  if (syncRes?.changed) {
    const shownModel = syncRes.model || built.useModel || '默认';
    const shownEffort = syncRes.reasoning_effort ? ` (${syncRes.reasoning_effort})` : '';
    run?.setStatus(`已切换 Hermes 为 ${shownModel}${shownEffort}，正在思考…`);
  }
}

function formatToolStep(ev, steps = []) {
  const name = String(ev.name || 'tool');
  const anonymousPrefix = `hermes-anonymous:${JSON.stringify(name)}:`;
  if (ev.type === 'tool_use') {
    const callId = ev.tool_call_id || ev.id;
    const key = callId ? `hermes:${callId}` : `${anonymousPrefix}${steps.length}`;
    const step = formatGenericToolStep(name, ev.input && typeof ev.input === 'object' ? ev.input : {}, { key, state: 'ACTIVE' });
    return { step, statusLabel: step.statusLabel };
  }
  if (ev.type !== 'tool_result') return null;
  const statusLabel = 'Hermes 正在思考…';
  const callId = ev.tool_call_id || ev.tool_use_id;
  // When the protocol omits IDs, match the oldest pending call with the same name.
  const existing = callId
    ? steps.find((step) => step.key === `hermes:${callId}`)
    : steps.find((step) => step.status === 'running' && step.key?.startsWith(anonymousPrefix));
  if (!existing) return { statusLabel };
  const output = ev.output ?? ev.content ?? '';
  const { summary, isError } = summarizeToolOutput(typeof output === 'string' ? output : JSON.stringify(output));
  const detail = summary ? [existing.detail, `→ ${summary}`].filter(Boolean).join('\n').slice(0, 500) : existing.detail;
  const durationMs = Number.isFinite(ev.duration_ms) && ev.duration_ms >= 0 ? ev.duration_ms : existing.durationMs;
  return {
    step: { ...existing, detail, durationMs, status: (ev.is_error ?? isError) ? 'error' : 'done' },
    statusLabel,
  };
}

function parseEvent(ev, { run, bindCliSessionId, turn }) {
  if (ev.type === 'system' && ev.subtype === 'init' && ev.session_id) {
    bindCliSessionId(ev.session_id);
  } else if (ev.type === 'text' && typeof ev.text === 'string') {
    run.appendDelta(ev.text);
  } else if (ev.type === 'tool_use' || ev.type === 'tool_result') {
    return formatToolStep(ev, run.steps);
  } else if (ev.type === 'result') {
    turn.completed = true;
    if (ev.session_id) bindCliSessionId(ev.session_id);
    if (ev.replay_gap) turn.replayGap = true;
    if (typeof ev.text === 'string' && ev.text) turn.finalResponse = ev.text;
    if (ev.tokens && typeof ev.tokens === 'object') turn.usage = ev.tokens;
    if (ev.error) turn.error = String(ev.error);
  }
}

function parseStderr(line, { bindCliSessionId }) {
  const match = line.match(/^session_id:\s*([A-Za-z0-9_-]+)/);
  if (match) bindCliSessionId(match[1]);
}

export default {
  metadata,
  fetchModels: fetchHermesModels,
  buildCommand,
  prepareRun,
  parseEvent,
  parseStderr,
  formatToolStep,
};
