import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { hasSharedModel, readSharedModel } from './model_access.mjs';
import { modelTextPayload, modelResponseText, requestModel } from './model_endpoint.mjs';
import { setAutoSessionTitle, hasGeneratedSessionTitle } from './session_titles.mjs';
import { hideNativeHistorySession } from './native_history.mjs';
import { isSessionRunning, resolveBinary } from './runners.mjs';
import { HOME_DIR, getCodexEnvFiles, getTitleApiConfig, runtimeConfig } from './config.mjs';
import { loadEnvFileMap, readEnvKeyFromFile, splitCodexModel } from './utils.mjs';
import { rpc } from './backends/index.mjs';
const resolveHermesModelEndpoint = model => rpc('hermes','titleEndpoint',model);

const TITLE_AFTER_TURNS = 10;
const TITLE_AFTER_MS = 5 * 60 * 1000;
const TITLE_MAX_SOURCE_CHARS = 900;
const TITLE_MAX_LENGTH = 28;
const TITLE_TIMEOUT_MS = 45 * 1000;
const TITLE_HTTP_TIMEOUT_MS = 25 * 1000;
const RETRY_MS = 15 * 1000;
const COOLDOWN_MS = 10 * 60 * 1000;
const parsedMaxRetries = Number(process.env.ONE_UI_TITLE_MAX_RETRIES ?? 3);
const MAX_TITLE_RETRIES = Number.isFinite(parsedMaxRetries) && parsedMaxRetries >= 1 ? Math.trunc(parsedMaxRetries) : 3;
const MAX_ATTEMPTS_TRACKED = 400;

const timers = new Map();
const modelAttempts = new Map();
const sessionGenerations = new Map();
let activeJob = null;
let activeChild = null;
let cachedApiKey = null;
let cachedApiKeyAt = 0;

function getSessionGeneration(key) {
  return sessionGenerations.get(key) || 0;
}

function bumpSessionGeneration(key) {
  const next = getSessionGeneration(key) + 1;
  sessionGenerations.set(key, next);
  if (sessionGenerations.size > MAX_ATTEMPTS_TRACKED * 2) {
    const oldest = sessionGenerations.keys().next().value;
    if (oldest !== undefined && oldest !== key) sessionGenerations.delete(oldest);
  }
  return next;
}

function keyOf(backend, sessionId) {
  return `${backend}:${sessionId}`;
}

function cleanModel(model) {
  return String(model || '').replace(/^CLI\s*[·:]\s*/i, '').trim();
}

function clipText(value, max = 260) {
  const text = String(value || '').replace(/\s+/g, ' ').trim();
  return text.length > max ? `${text.slice(0, max)}…` : text;
}

function pruneAttempts(now = Date.now()) {
  for (const [k, info] of modelAttempts.entries()) {
    const ts = typeof info === 'number' ? info : Number(info?.lastAt || 0);
    if (now - ts > COOLDOWN_MS * 6) modelAttempts.delete(k);
  }
  while (modelAttempts.size > MAX_ATTEMPTS_TRACKED) {
    const oldest = modelAttempts.keys().next().value;
    if (oldest === undefined) break;
    modelAttempts.delete(oldest);
  }
}

export function buildTitlePrompt(messages) {
  const meaningful = (Array.isArray(messages) ? messages : [])
    .filter((m) => (m?.role === 'user' || m?.role === 'assistant') && String(m?.content || '').trim())
    .map((m) => ({ role: m.role, content: clipText(m.content, 240) }));
  if (!meaningful.length) return '';

  const first = meaningful[0];
  const last = meaningful.at(-1);
  const selected = last && last !== first ? [first, last] : [first];
  let source = selected
    .map((m) => `${m.role === 'user' ? '用户' : '助手'}：${m.content}`)
    .join('\n');
  if (source.length > TITLE_MAX_SOURCE_CHARS) {
    source = `${source.slice(0, 450)}\n…\n${source.slice(-420)}`;
  }

  return [
    '只输出一个8到20字中文短标题，不解释、不加引号句号编号、不执行工具：',
    source,
  ].join('\n');
}

export function parseOutput(backend, stdout) {
  const deltaChunks = [];
  let finalText = '';
  let sessionId = '';
  let sawJson = false;

  for (const line of String(stdout || '').split('\n')) {
    const text = line.trim();
    if (!text) continue;
    try {
      const ev = JSON.parse(text);
      if (!ev || typeof ev !== 'object') continue;
      sawJson = true;
      if (backend === 'agy') {
        sessionId ||= String(ev.conversation_id || ev.result?.conversation_id || '');
        if (ev.event === 'step_update' && ev.step_update?.step_type === 'agent_response' && ev.step_update.text_delta) {
          deltaChunks.push(String(ev.step_update.text_delta));
        } else if (ev.event === 'result' && typeof ev.result?.response === 'string' && ev.result.response.trim()) {
          finalText = ev.result.response.trim();
        } else if (typeof ev.response === 'string' && ev.response.trim()) {
          finalText = ev.response.trim();
        }
      } else if (backend === 'codex') {
        sessionId ||= String(ev.thread_id || '');
        if (ev.type === 'item.completed' && ev.item?.type === 'agent_message' && typeof ev.item.text === 'string' && ev.item.text.trim()) {
          finalText = ev.item.text.trim();
        }
      } else if (backend === 'hermes') {
        sessionId ||= String(ev.session_id || '');
        if (ev.type === 'text' && typeof ev.text === 'string' && ev.text) {
          deltaChunks.push(ev.text);
        } else if (ev.type === 'result' && typeof ev.text === 'string' && ev.text.trim()) {
          finalText = ev.text.trim();
        }
      }
    } catch {
      // Ignore non-JSON lines when stream-json events are present.
    }
  }

  const parsed = finalText || deltaChunks.join('').trim();
  // Never fall back to raw stdout when JSON events were emitted (prevents saving JSONL as a title).
  return {
    text: parsed || (sawJson ? '' : String(stdout || '').trim()),
    sessionId,
  };
}

export function normalizeTitle(raw) {
  let title = String(raw || '').replace(/```[\s\S]*?```/g, '').trim();
  title = title.split('\n').map((x) => x.trim()).find(Boolean) || '';
  if (!title) return '';
  // Reject JSON objects/arrays or structured event fragments.
  if (
    /^[\[{]/.test(title) ||
    /"(?:event|type|thread_id|session_id|conversation_id|result)"\s*:/.test(title)
  ) {
    return '';
  }
  title = title
    .replace(/^(标题|会话标题)\s*[:：]\s*/i, '')
    .replace(/[。.!！?？]+$/g, '')
    .replace(/^["'“”‘’「」『』\s]+|["'“”‘’「」『』\s]+$/g, '')
    .replace(/[。.!！?？]+$/g, '')
    .replace(/\s+/g, ' ')
    .trim();
  if (!title || /^(无法|抱歉|好的|标题|null|undefined)$/i.test(title)) return '';
  return title.slice(0, TITLE_MAX_LENGTH);
}

async function resolveTitleApiKey() {
  const now = Date.now();
  if (cachedApiKey !== null && now - cachedApiKeyAt < 5 * 60 * 1000) {
    return cachedApiKey;
  }
  const direct = process.env.ONE_UI_TITLE_API_KEY || '';
  if (direct.trim()) {
    cachedApiKey = direct.trim();
    cachedApiKeyAt = now;
    return cachedApiKey;
  }
  const keyNames = ['ONE_UI_TITLE_API_KEY'];
  const { envFiles } = getTitleApiConfig();
  for (const fp of envFiles) {
    const found = await readEnvKeyFromFile(fp, keyNames);
    if (found) {
      cachedApiKey = found;
      cachedApiKeyAt = now;
      return cachedApiKey;
    }
  }
  cachedApiKey = '';
  cachedApiKeyAt = now;
  return '';
}

function extractTextContent(content) {
  if (typeof content === 'string') return content.trim();
  if (Array.isArray(content)) {
    return content
      .map((part) => {
        if (typeof part === 'string') return part;
        if (part && typeof part === 'object' && typeof part.text === 'string') return part.text;
        return '';
      })
      .filter(Boolean)
      .join('')
      .trim();
  }
  return '';
}

function describeTitleApiResponse(body) {
  const choices = Array.isArray(body?.choices) ? body.choices : null;
  const first = choices?.[0];
  const msg = first?.message;
  const content = msg?.content;
  const contentType = content === null
    ? 'null'
    : Array.isArray(content)
      ? `array(${content.length})`
      : typeof content;
  const finishReason = first?.finish_reason ?? 'none';
  const hasToolCalls = Array.isArray(msg?.tool_calls) && msg.tool_calls.length > 0;
  const hasReasoning = Boolean(msg?.reasoning_content || msg?.reasoning);
  return `choices=${choices ? choices.length : typeof body?.choices}, contentType=${contentType}, finishReason=${finishReason}, hasToolCalls=${hasToolCalls}, hasReasoning=${hasReasoning}`;
}

async function runTextTitleApi(prompt, shared = null) {
  const { baseUrl, model } = shared || getTitleApiConfig();
  if (!baseUrl || !model) return null;
  const apiKey = shared ? shared.apiKey : await resolveTitleApiKey();
  if (!apiKey) return null;
  const messages = [
    { role: 'system', content: '你是一个会话标题生成器。只输出一个8到20字的中文短标题，不要解释，不要标点引号，不要JSON。' },
    { role: 'user', content: prompt },
  ];
  if (shared) {
    const body = await requestModel(shared, modelTextPayload(shared, messages, 160));
    const text = modelResponseText(shared, body);
    if (!text) throw new Error('标题接口未返回有效文本');
    return { text, sessionId: '' };
  }
  const res = await fetch(baseUrl + '/chat/completions', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + apiKey },
    body: JSON.stringify({ model, temperature: 0.2, max_tokens: 60, messages }),
    signal: AbortSignal.timeout(TITLE_HTTP_TIMEOUT_MS),
  });
  if (!res.ok) throw new Error('标题接口返回 HTTP ' + res.status);
  const body = await res.json();
  const text = extractTextContent(body?.choices?.[0]?.message?.content);
  if (!text) throw new Error(`标题接口未返回有效文本 (${describeTitleApiResponse(body)})`);
  return { text, sessionId: '' };
}

function signalGroup(pid, sig) {
  if (!pid || !Number.isInteger(pid)) return;
  try {
    process.kill(-pid, sig);
  } catch {
    try {
      process.kill(pid, sig);
    } catch {}
  }
}

function buildSafeCodexCommand(model, prompt) {
  const { provider, model: modelSlug } = splitCodexModel(cleanModel(model));
  const safeToken = (s) => /^[A-Za-z0-9._:/-]{1,100}$/.test(s);
  const args = [
    'exec', '--json', '--ephemeral', '--skip-git-repo-check', '--sandbox', 'read-only',
    '--effort', 'low', '--web-search', 'disabled',
    '-c', 'mcp_servers.hindsight.enabled=false',
    '-c', 'features.hooks=false',
    '-c', 'model_reasoning_summary=none',
  ];
  if (provider && safeToken(provider)) args.push('-c', `model_provider=${provider}`);
  if (modelSlug && safeToken(modelSlug)) args.push('-c', `model=${modelSlug}`, '-m', modelSlug);
  args.push('--', prompt);
  return args;
}

function resolveAgyTitleModel(model) {
  const cleaned = cleanModel(model);
  if (!cleaned) return '';
  if (/-(?:none|low|medium|high|xhigh|max)$/i.test(cleaned)) {
    return cleaned.replace(/-(?:none|low|medium|high|xhigh|max)$/i, '-low');
  }
  return cleaned;
}

function runSafeCliFallback(backend, bin, args, safeEnv, cwd = os.tmpdir()) {
  return new Promise((resolve, reject) => {
    const child = spawn(bin, args, {
      cwd,
      env: safeEnv,
      detached: true,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    activeChild = child;
    let stdout = '';
    let stderr = '';
    let killEscalation = null;
    let settled = false;

    const finishReject = (err, { clearEscalation = true } = {}) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (clearEscalation && killEscalation) {
        clearTimeout(killEscalation);
        killEscalation = null;
      }
      if (clearEscalation && activeChild === child) activeChild = null;
      reject(err);
    };

    const timer = setTimeout(() => {
      signalGroup(child.pid, 'SIGTERM');
      killEscalation = setTimeout(() => signalGroup(child.pid, 'SIGKILL'), 2000);
      killEscalation.unref?.();
      finishReject(new Error('会话标题生成超时'), { clearEscalation: false });
    }, TITLE_TIMEOUT_MS);
    timer.unref?.();

    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');
    child.stdout.on('data', (chunk) => {
      stdout += chunk;
      if (stdout.length > 256 * 1024) stdout = stdout.slice(-256 * 1024);
    });
    child.stderr.on('data', (chunk) => {
      stderr += chunk;
      if (stderr.length > 16 * 1024) stderr = stderr.slice(-16 * 1024);
    });
    child.once('error', (err) => {
      if (killEscalation) {
        clearTimeout(killEscalation);
        killEscalation = null;
      }
      if (activeChild === child) activeChild = null;
      finishReject(err);
    });
    child.once('close', (code, signal) => {
      if (killEscalation) {
        clearTimeout(killEscalation);
        killEscalation = null;
      }
      if (activeChild === child) activeChild = null;
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (code !== 0) {
        reject(new Error(stderr.trim() || `标题模型退出 code=${code} signal=${signal || 'none'}`));
        return;
      }
      resolve(parseOutput(backend, stdout));
    });
  });
}

async function runSafeCodexTitle(model, prompt) {
  const bin = await resolveBinary('codex');
  if (!bin) throw new Error('未找到 Codex CLI');
  const codexEnv = Object.create(null);
  for (const fp of getCodexEnvFiles()) {
    Object.assign(codexEnv, await loadEnvFileMap(fp));
  }
  const safeEnv = {
    HOME: HOME_DIR,
    PATH: process.env.PATH || '/usr/local/bin:/usr/bin:/bin',
    CODEX_HOME: process.env.CODEX_HOME || path.join(HOME_DIR, '.codex'),
    NO_COLOR: '1',
    ...codexEnv,
  };
  return runSafeCliFallback('codex', bin, buildSafeCodexCommand(model, prompt), safeEnv);
}

async function runSafeAgyTitle(model, prompt) {
  const bin = await resolveBinary('agy');
  if (!bin) throw new Error('未找到 AGY CLI');
  const rawCleaned = cleanModel(model);
  if (/^gemini-api[:/]/i.test(rawCleaned)) throw new Error('AGY 仅支持订阅模型');
  const titleModel = resolveAgyTitleModel(rawCleaned);
  const args = [
    '--output-format', 'json', '--disable-slash-commands',
    '--print-timeout', '30s', '--no-server',
  ];
  const safeEnv = {
    HOME: HOME_DIR,
    PATH: process.env.PATH || '/usr/local/bin:/usr/bin:/bin',
    NO_COLOR: '1',
  };
  if (titleModel) args.push('--model', titleModel);
  args.push('-p', prompt);
  return runSafeCliFallback('agy', bin, args, safeEnv);
}

async function runHermesDirectTitle(model, prompt) {
  const endpoint = await resolveHermesModelEndpoint(model);
  if (!endpoint) throw new Error('无法解析当前 Hermes 模型对应的直连接口');
  const headers = { 'Content-Type': 'application/json' };
  if (endpoint.apiKey) headers.Authorization = `Bearer ${endpoint.apiKey}`;
  const send = async (withReasoningNone) => {
    const body = {
      model: endpoint.model,
      temperature: 0.2,
      max_tokens: 60,
      messages: [
        { role: 'system', content: '只输出一个8到20字的中文短标题，不解释，不加引号句号，不输出JSON。' },
        { role: 'user', content: prompt },
      ],
    };
    if (withReasoningNone) body.reasoning_effort = 'none';
    return fetch(`${endpoint.baseUrl}/chat/completions`, {
      method: 'POST',
      headers,
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(TITLE_HTTP_TIMEOUT_MS),
    });
  };
  let res = await send(true);
  if (res.status === 400 || res.status === 422) {
    res = await send(false);
  }
  if (!res.ok) throw new Error(`Hermes 标题请求返回 HTTP ${res.status}`);
  const data = await res.json();
  const text = extractTextContent(data?.choices?.[0]?.message?.content);
  if (!text) throw new Error(`Hermes 标题接口未返回有效文本 (${describeTitleApiResponse(data)})`);
  return { text, sessionId: '' };
}

async function runTitleModel(backend, model, prompt) {
  // A shared endpoint takes precedence and never falls back to another provider.
  const shared = await readSharedModel();
  if (shared) return runTextTitleApi(prompt, shared);
  // Prefer explicitly configured override titleApi when set.
  const cfg = getTitleApiConfig();
  if (cfg.baseUrl && cfg.model) {
    try {
      const apiResult = await runTextTitleApi(prompt);
      if (apiResult) return apiResult;
    } catch (err) {
      console.warn(`[one-ui] text title API fallback (${backend}):`, err?.code || err?.name || "Error");
    }
  }
  // Default: use the session's current model with minimal tokens and no/low reasoning.
  if (backend === 'hermes') {
    return runHermesDirectTitle(model, prompt);
  }
  if (backend === 'codex') {
    return runSafeCodexTitle(model, prompt);
  }
  if (backend === 'agy') {
    return runSafeAgyTitle(model, prompt);
  }
  throw new Error(`不支持的自动标题后端: ${backend}`);
}

async function evaluate(job) {
  const key = keyOf(job.backend, job.sessionId);
  const gen = job.gen ?? getSessionGeneration(key);
  const isCancelled = () => getSessionGeneration(key) !== gen;
  timers.delete(key);
  if (isCancelled()) return;
  if (await hasGeneratedSessionTitle(job.backend, job.sessionId)) {
    modelAttempts.delete(key);
    return;
  }
  if (isCancelled()) return;
  if (isSessionRunning(job.backend, job.sessionId)) {
    schedule(job, RETRY_MS);
    return;
  }

  let data;
  try {
    data = await job.loadSession();
  } catch (err) {
    if (isCancelled()) return;
    console.warn(`[one-ui] title source load failed (${key}):`, err?.code || err?.name || "Error");
    schedule(job, RETRY_MS * 4);
    return;
  }
  if (isCancelled()) return;
  if (!data || !Array.isArray(data.messages)) {
    modelAttempts.delete(key);
    return;
  }

  const users = data.messages.filter((m) => m?.role === 'user');
  const firstAt = Date.parse(String(users[0]?.createdAt || data.createdAt || '')) || 0;
  const age = firstAt ? Date.now() - firstAt : 0;
  if (users.length < TITLE_AFTER_TURNS && age < TITLE_AFTER_MS) {
    schedule(job, Math.max(1000, TITLE_AFTER_MS - age), { waitingForTurns: true });
    return;
  }

  const prompt = buildTitlePrompt(data.messages);
  if (!prompt) return;
  if (activeJob) {
    schedule(job, RETRY_MS);
    return;
  }
  const now = Date.now();
  const prevAttempt = modelAttempts.get(key) || { lastAt: 0, count: 0 };
  if (prevAttempt.count >= MAX_TITLE_RETRIES) {
    return;
  }
  const remainingCooldown = COOLDOWN_MS - (now - prevAttempt.lastAt);
  if (remainingCooldown > 0) {
    schedule(job, remainingCooldown);
    return;
  }
  const nextCount = prevAttempt.count + 1;
  modelAttempts.set(key, { lastAt: now, count: nextCount });
  if (modelAttempts.size > MAX_ATTEMPTS_TRACKED) pruneAttempts(now);
  activeJob = key;
  try {
    const generated = await runTitleModel(job.backend, data.model, prompt);
    if (generated.sessionId && generated.sessionId !== job.sessionId) {
      await hideNativeHistorySession(job.backend, generated.sessionId).catch(() => {});
    }
    if (isCancelled()) return;
    const title = normalizeTitle(generated.text);
    if (title) {
      await setAutoSessionTitle(job.backend, job.sessionId, title);
      modelAttempts.delete(key);
      console.log(`[one-ui] auto title: ${job.backend}/${job.sessionId} -> ${title}`);
    } else if (nextCount < MAX_TITLE_RETRIES) {
      console.warn(`[one-ui] auto title empty after normalization (${key}, attempt ${nextCount}/${MAX_TITLE_RETRIES})`);
      schedule(job, COOLDOWN_MS);
    } else {
      console.warn(`[one-ui] auto title exhausted (${key}, attempt ${nextCount}/${MAX_TITLE_RETRIES})`);
    }
  } catch (err) {
    if (isCancelled()) return;
    const suffix = nextCount >= MAX_TITLE_RETRIES ? '; retry limit reached' : '';
    console.warn(`[one-ui] auto title skipped (${key}, attempt ${nextCount}/${MAX_TITLE_RETRIES}${suffix}):`, err?.code || err?.name || "Error");
    if (nextCount < MAX_TITLE_RETRIES) {
      schedule(job, COOLDOWN_MS);
    }
  } finally {
    if (activeJob === key) activeJob = null;
  }
}

function schedule(job, delayMs, { waitingForTurns = false } = {}) {
  const key = keyOf(job.backend, job.sessionId);
  const gen = job.gen ?? getSessionGeneration(key);
  if (getSessionGeneration(key) !== gen) return;
  if (timers.has(key)) return;
  const scheduledJob = { ...job, gen };
  const timer = setTimeout(() => void evaluate(scheduledJob), Math.max(1000, delayMs));
  timer.unref?.();
  timers.set(key, { timer, waitingForTurns });
}

export function scheduleSessionTitle({ backend, sessionId, loadSession, newTurn = false }) {
  if (runtimeConfig.autoTitleEnabled === false && !hasSharedModel()) return;
  if (!backend || !sessionId || typeof loadSession !== 'function') return;
  const key = keyOf(backend, sessionId);
  if (activeJob === key) return;
  const scheduled = timers.get(key);
  if (scheduled) {
    if (!newTurn || !scheduled.waitingForTurns) return;
    clearTimeout(scheduled.timer);
    timers.delete(key);
  }
  schedule({ backend, sessionId, loadSession, gen: getSessionGeneration(key) }, 1000);
}

export function cancelSessionTitle(backend, sessionId) {
  const key = keyOf(backend, sessionId);
  bumpSessionGeneration(key);
  const scheduled = timers.get(key);
  if (scheduled) {
    clearTimeout(scheduled.timer);
    timers.delete(key);
  }
  modelAttempts.delete(key);
  if (activeJob === key && activeChild?.pid) {
    const pid = activeChild.pid;
    signalGroup(pid, 'SIGTERM');
    setTimeout(() => signalGroup(pid, 'SIGKILL'), 1500).unref?.();
  }
}

export function stopTitleGenerator() {
  for (const { timer } of timers.values()) clearTimeout(timer);
  timers.clear();
  if (activeChild?.pid) {
    signalGroup(activeChild.pid, 'SIGTERM');
    const pid = activeChild.pid;
    setTimeout(() => signalGroup(pid, 'SIGKILL'), 1500).unref?.();
    activeChild = null;
  }
}
