import fs from 'node:fs/promises';
import fssync from 'node:fs';
import path from 'node:path';
import readline from 'node:readline';
import { CODEX_HOME, HOME_DIR, dayStartMsInTimeZone, getPricingConfigPath, getTimeZone } from './config.mjs';
import { BACKENDS, getDriver } from './backends/index.mjs';
import { listStoredSessions } from './store.mjs';
import { cleanSessionTitle, openReadOnlyDb, setLruCache, toTimestampMs } from './utils.mjs';

const AGY_DIR = process.env.AGY_DATA_DIR || path.join(HOME_DIR, '.gemini', 'antigravity-cli');
const AGY_DB = path.join(AGY_DIR, 'conversation_summaries.db');
const AGY_BRAIN_DIR = path.join(AGY_DIR, 'brain');
const CODEX_SESSIONS_DIR = path.join(CODEX_HOME, 'sessions');
const CODEX_ARCHIVED_DIR = path.join(CODEX_HOME, 'archived_sessions');
const HERMES_DB = process.env.HERMES_STATE_DB || path.join(HOME_DIR, '.hermes', 'state.db');

const BACKEND_LABELS = Object.fromEntries(Object.values(BACKENDS).map(({ id, label }) => [id, label]));

const MAX_PRICING_RULES = 500;
const MAX_PRICING_PATTERN_LEN = 256;

function isValidPriceNumber(v) {
  return typeof v === 'number' && Number.isFinite(v) && v >= 0;
}

function compilePricingRules(rawRules, sourceLabel = 'pricing.json') {
  const compiled = [];
  const list = Array.isArray(rawRules) ? rawRules.slice(0, MAX_PRICING_RULES) : [];
  for (let idx = 0; idx < list.length; idx++) {
    const item = list[idx];
    if (!item || typeof item !== 'object' || typeof item.pattern !== 'string' || !item.pattern) {
      console.warn(`[one-ui] 定价规则 #${idx} 缺少有效 pattern (${sourceLabel})`);
      continue;
    }
    if (item.pattern.length > MAX_PRICING_PATTERN_LEN) {
      console.warn(`[one-ui] 定价规则 #${idx} 的 pattern 过长已跳过 (${sourceLabel})`);
      continue;
    }
    if (![item.input, item.cacheRead, item.output].every(isValidPriceNumber)) {
      console.warn(`[one-ui] 定价规则 #${idx} 的价格字段非法 (${sourceLabel})`);
      continue;
    }
    const flags = item.flags === undefined ? 'i' : item.flags;
    if (typeof flags !== 'string' || !/^[dimsuv]*$/.test(flags)) {
      console.warn(`[one-ui] 定价规则 #${idx} 包含非法或有状态正则 flags (${sourceLabel})`);
      continue;
    }
    try {
      compiled.push({
        re: new RegExp(item.pattern, flags),
        input: item.input,
        cacheRead: item.cacheRead,
        output: item.output,
        label: String(item.label || item.pattern),
      });
    } catch (err) {
      console.warn(`[one-ui] 定价规则 #${idx} 正则编译失败 (${sourceLabel}): ${err?.message || err}`);
    }
  }
  return compiled;
}

export function loadPricingRules(configPath = getPricingConfigPath()) {
  if (!configPath || !fssync.existsSync(configPath)) {
    console.warn(`[one-ui] 未找到定价配置文件 (${configPath || 'empty'})，将跳过官价估算`);
    return [];
  }
  try {
    const parsed = JSON.parse(fssync.readFileSync(configPath, 'utf8'));
    const rawRules = Array.isArray(parsed) ? parsed : parsed?.rules;
    const compiled = compilePricingRules(rawRules, configPath);
    if (!compiled.length) {
      console.warn(`[one-ui] 定价配置未加载到任何有效规则 (${configPath})`);
    }
    return compiled;
  } catch (err) {
    console.warn(`[one-ui] 读取定价配置失败 (${configPath}): ${err?.message || err}`);
    return [];
  }
}

const OFFICIAL_PRICING_RULES = loadPricingRules();

export function resolveOfficialPricing(modelName, rules = OFFICIAL_PRICING_RULES) {
  const s = String(modelName || '').trim().slice(0, 200);
  for (const rule of rules) {
    if (rule.re.test(s)) {
      return {
        input: rule.input,
        cacheRead: rule.cacheRead,
        output: rule.output,
        label: rule.label,
        matched: true,
      };
    }
  }
  return { input: 0, cacheRead: 0, output: 0, label: '未匹配官价', matched: false };
}

function calcCost(freshInput, cacheRead, outputTokens, pricing) {
  const costUsd =
    (freshInput * pricing.input +
      cacheRead * pricing.cacheRead +
      outputTokens * pricing.output) /
    1_000_000;
  const cacheSavedUsd =
    pricing.input > pricing.cacheRead
      ? (cacheRead * (pricing.input - pricing.cacheRead)) / 1_000_000
      : 0;
  return { costUsd, cacheSavedUsd };
}

const agyFileCache = new Map();   // file -> { mtimeMs, size, records }
const codexFileCache = new Map(); // file -> { mtimeMs, size, records }
const FILE_CACHE_MAX = 500;
const STATS_CACHE_TTL_MS = 30_000;
const statsResultCache = new Map();
const statsInflight = new Map();
let statsEpoch = 0;

export function invalidateTokenStatsCache() {
  statsEpoch++;
  statsResultCache.clear();
  statsInflight.clear();
}

function cutoffMsForRange(range, tz = getTimeZone()) {
  if (range === 'today') return dayStartMsInTimeZone(tz, 0);
  if (range === '7d') return dayStartMsInTimeZone(tz, 6);
  if (range === '30d') return dayStartMsInTimeZone(tz, 29);
  return 0;
}

function cleanShortTitle(raw, fallback = '会话') {
  return cleanSessionTitle(raw, { fallback, maxLength: 48 });
}

function safeNum(v) {
  const n = Number(v);
  return Number.isFinite(n) && n > 0 ? n : 0;
}

/* ==================== 1. Antigravity (agy) Token Records ==================== */
function loadAgyTitleMap() {
  const map = new Map();
  const db = openReadOnlyDb(AGY_DB);
  if (!db) return map;
  try {
    for (const r of db.prepare('SELECT conversation_id, title, preview FROM conversation_summaries').all()) {
      const cid = String(r.conversation_id || '');
      if (cid) map.set(cid, cleanShortTitle(r.title || r.preview, 'AGY 会话'));
    }
  } catch {} finally {
    db.close();
  }
  return map;
}

async function parseAgyTranscriptTokens(convId, filePath, fallbackTitle) {
  const st = await fs.stat(filePath);
  const cached = agyFileCache.get(filePath);
  if (cached && cached.mtimeMs === st.mtimeMs && cached.size === st.size) {
    return cached.records;
  }

  let title = fallbackTitle || '';
  const records = [];
  const input = fssync.createReadStream(filePath, { encoding: 'utf8' });
  for await (const line of readline.createInterface({ input, crlfDelay: Infinity })) {
    if (!line.trim()) continue;
    let obj;
    try {
      obj = JSON.parse(line);
    } catch {
      continue;
    }
    if (!obj || typeof obj !== 'object') continue;
    if (!title && obj.type === 'USER_INPUT' && obj.content) {
      title = cleanShortTitle(obj.content, 'AGY 会话');
    }
    if (obj.type !== 'PLANNER_RESPONSE') continue;
    const freshInput = safeNum(obj.input_tokens);
    const cacheRead = safeNum(obj.cache_read_tokens);
    const outputTokens = safeNum(obj.output_tokens);
    if (freshInput === 0 && cacheRead === 0 && outputTokens === 0) continue;

    records.push({
      backend: 'agy',
      sessionId: convId,
      title: title || 'AGY 会话',
      model: String(obj.model || 'agy-unknown'),
      ts: toTimestampMs(obj.created_at) || st.mtimeMs,
      calls: 1,
      freshInput,
      cacheRead,
      outputTokens,
    });
  }

  setLruCache(agyFileCache, filePath, { mtimeMs: st.mtimeMs, size: st.size, records }, FILE_CACHE_MAX);
  return records;
}

async function collectAgyRecords(cutoffMs) {
  const titles = loadAgyTitleMap();
  const out = [];
  let dirs = [];
  try {
    dirs = await fs.readdir(AGY_BRAIN_DIR, { withFileTypes: true });
  } catch {
    return out;
  }

  for (const ent of dirs) {
    if (!ent.isDirectory()) continue;
    const convId = ent.name;
    const tp = path.join(AGY_BRAIN_DIR, convId, '.system_generated', 'logs', 'transcript.jsonl');
    let st;
    try {
      st = await fs.stat(tp);
    } catch {
      continue;
    }
    if (cutoffMs > 0 && st.mtimeMs < cutoffMs) continue;
    try {
      const recs = await parseAgyTranscriptTokens(convId, tp, titles.get(convId) || '');
      for (const r of recs) {
        if (r.ts >= cutoffMs) out.push(r);
      }
    } catch {}
  }
  return out;
}

/* ==================== 2. Codex Token Records ==================== */
async function walkJsonl(dir) {
  const result = [];
  async function walk(cur) {
    let entries = [];
    try {
      entries = await fs.readdir(cur, { withFileTypes: true });
    } catch {
      return;
    }
    for (const ent of entries) {
      const full = path.join(cur, ent.name);
      if (ent.isDirectory()) await walk(full);
      else if (ent.isFile() && ent.name.endsWith('.jsonl')) result.push(full);
    }
  }
  await walk(dir);
  return result;
}

async function parseCodexTokens(filePath) {
  const st = await fs.stat(filePath);
  const cached = codexFileCache.get(filePath);
  if (cached && cached.mtimeMs === st.mtimeMs && cached.size === st.size) {
    return cached.records;
  }

  const fallbackId =
    path.basename(filePath).match(/([0-9a-f]{8}-[0-9a-f-]{27,})\.jsonl$/i)?.[1] ||
    path.basename(filePath, '.jsonl');
  let sessionId = fallbackId;
  let title = '';
  let defaultModel = '';
  const records = [];
  const seenResponseIds = new Set();
  let detailedInTurn = false;
  let previousTotal = null;
  let previousLast = '';
  let fallback = [];

  const formatUsage = (usage = {}) => {
    const input = safeNum(usage.input_tokens);
    return [input, Math.min(input, safeNum(usage.cached_input_tokens ?? usage.cache_read_tokens)),
      safeNum(usage.output_tokens)];
  };
  const toRecord = (usage, item, model) => ({
    backend: 'codex', sessionId, title: title || 'Codex 会话',
    model: String(model || defaultModel || 'codex-unknown'),
    ts: toTimestampMs(item.timestamp) || st.mtimeMs,
    calls: 1, freshInput: usage[0] - usage[1], cacheRead: usage[1], outputTokens: usage[2],
  });
  const flushTurn = () => {
    if (!detailedInTurn) for (const item of fallback) records.push(item);
    fallback = [];
    detailedInTurn = false;
    previousLast = '';
  };

  const input = fssync.createReadStream(filePath, { encoding: 'utf8' });
  for await (const line of readline.createInterface({ input, crlfDelay: Infinity })) {
    if (!line.trim()) continue;
    let item;
    try {
      item = JSON.parse(line);
    } catch {
      continue;
    }
    if (!item || typeof item !== 'object') continue;
    const payload = item.payload || {};

    if (item.type === 'session_meta') {
      if (payload.originator === 'codex-telegram-bot') {
        setLruCache(codexFileCache, filePath, { mtimeMs: st.mtimeMs, size: st.size, records: [] }, FILE_CACHE_MAX);
        return [];
      }
      if (payload.id) sessionId = String(payload.id);
      if (payload.model) defaultModel = String(payload.model);
      continue;
    }

    if (item.type === 'turn_context' || (item.type === 'event_msg' &&
        ['task_started', 'turn_started'].includes(payload.type))) {
      flushTurn();
      if (payload.model) defaultModel = String(payload.model);
      continue;
    }

    if (!title && payload.type === 'item_completed' && payload.item) {
      const kind = String(payload.item.type || '').toLowerCase();
      if (kind.includes('user')) {
        const c = payload.item.content || payload.item.text;
        const txt = typeof c === 'string' ? c : Array.isArray(c) ? c.map((x) => x?.text || '').join('') : '';
        if (txt.trim()) title = cleanShortTitle(txt, 'Codex 会话');
      }
      continue;
    }

    if (item.type === 'token_usage_record' || payload.type === 'token_usage_record') {
      const usage = formatUsage(payload.usage || payload.turn_token_usage);
      if (!usage.some(Boolean)) continue;
      detailedInTurn = true;
      const respId = String(payload.response_id || '');
      if (respId && seenResponseIds.has(respId)) continue;
      if (respId) seenResponseIds.add(respId);
      records.push(toRecord(usage, item, payload.model));
      continue;
    }

    const info = item.type === 'token_count' ? item.info :
      item.type === 'event_msg' && payload.type === 'token_count' ? payload.info : null;
    if (!info) continue;
    const last = info.last_token_usage ? formatUsage(info.last_token_usage) : null;
    const total = info.total_token_usage ? formatUsage(info.total_token_usage) : null;
    let usage;
    if (total) {
      usage = previousTotal && total.every((value, index) => value >= previousTotal[index])
        ? total.map((value, index) => value - previousTotal[index])
        : last || total;
      previousTotal = total;
    } else if (last && last.join(':') !== previousLast) {
      usage = last;
    }
    if (last) previousLast = last.join(':');
    if (usage?.some(Boolean)) {
      usage[1] = Math.min(usage[0], usage[1]);
      fallback.push({ ...toRecord(usage, item, info.model), estimated: true });
    }
  }
  flushTurn();

  // Backfill title on earlier records if title appeared later in file
  if (title) {
    for (const r of records) {
      if (r.title === 'Codex 会话') r.title = title;
    }
  }

  setLruCache(codexFileCache, filePath, { mtimeMs: st.mtimeMs, size: st.size, records }, FILE_CACHE_MAX);
  return records;
}

async function collectCodexRecords(cutoffMs) {
  const files = [
    ...(await walkJsonl(CODEX_SESSIONS_DIR)),
    ...(await walkJsonl(CODEX_ARCHIVED_DIR)),
  ];
  const fileSet = new Set(files);
  for (const cachedKey of codexFileCache.keys()) {
    if (!fileSet.has(cachedKey)) codexFileCache.delete(cachedKey);
  }
  const out = [];
  for (const f of files) {
    let st;
    try {
      st = await fs.stat(f);
    } catch {
      continue;
    }
    if (cutoffMs > 0 && st.mtimeMs < cutoffMs) continue;
    try {
      const recs = await parseCodexTokens(f);
      for (const r of recs) {
        if (r.ts >= cutoffMs) out.push(r);
      }
    } catch {}
  }
  return out;
}

/* ==================== 3. Hermes Token Records (state.db) ==================== */
function collectHermesRecords(cutoffMs) {
  const db = openReadOnlyDb(HERMES_DB);
  if (!db) return { records: [], crossWindowSessions: 0 };
  const cutoffSec = cutoffMs > 0 ? cutoffMs / 1000 : 0;

  try {
    const rows = db
      .prepare(`
        SELECT
          u.session_id,
          u.model,
          u.api_call_count,
          u.input_tokens,
          u.cache_read_tokens,
          u.cache_write_tokens,
          u.output_tokens,
          COALESCE(u.first_seen, s.started_at, 0) AS first_ts,
          COALESCE(u.last_seen, u.first_seen, s.last_activity_at, s.started_at) AS ts,
          s.title,
          s.source
        FROM session_model_usage u
        LEFT JOIN sessions s ON s.id = u.session_id
        WHERE COALESCE(u.last_seen, u.first_seen, s.last_activity_at, s.started_at, 0) >= ?
      `)
      .all(cutoffSec);

    const out = [];
    const crossWindowSet = new Set();
    for (const r of rows) {
      const freshInput = safeNum(r.input_tokens) + safeNum(r.cache_write_tokens);
      const cacheRead = safeNum(r.cache_read_tokens);
      const outputTokens = safeNum(r.output_tokens);
      if (freshInput === 0 && cacheRead === 0 && outputTokens === 0) continue;

      const firstMs = toTimestampMs(r.first_ts);
      if (cutoffMs > 0 && firstMs > 0 && firstMs < cutoffMs && r.session_id) {
        crossWindowSet.add(String(r.session_id));
      }

      out.push({
        backend: 'hermes',
        sessionId: String(r.session_id || ''),
        title: cleanShortTitle(r.title, `Hermes (${r.source || 'session'})`),
        model: String(r.model || 'hermes-unknown'),
        ts: toTimestampMs(r.ts),
        calls: Math.max(1, safeNum(r.api_call_count)),
        freshInput,
        cacheRead,
        outputTokens,
      });
    }
    return { records: out, crossWindowSessions: crossWindowSet.size };
  } catch (err) {
    console.warn('[one-ui] collectHermesRecords warning:', err?.message || err);
    return { records: [], crossWindowSessions: 0 };
  } finally {
    db.close();
  }
}

async function collectStoredRecords(backend, cutoffMs) {
  const records = [];
  for (const session of await listStoredSessions(backend)) {
    for (const message of Array.isArray(session.messages) ? session.messages : []) {
      if (message?.role !== 'assistant' || !message.usage) continue;
      const usage = message.usage;
      const ts = toTimestampMs(message.createdAt);
      if (!ts || ts < cutoffMs) continue;
      const freshInput = safeNum(usage.input_tokens);
      const cacheRead = safeNum(usage.cache_read_tokens);
      const cacheWrite = safeNum(usage.cache_write_tokens);
      // OpenCode splits completion tokens into visible output and reasoning.
      const outputTokens = safeNum(usage.output_tokens) + (backend === 'opencode' ? safeNum(usage.reasoning_tokens) : 0);
      const calls = safeNum(usage.modelCalls);
      if (!calls && !(freshInput || cacheRead || cacheWrite || outputTokens)) continue;
      records.push({
        backend,
        sessionId: String(session.id),
        title: cleanShortTitle(session.title, BACKENDS[backend].label + ' 会话'),
        model: message.model || backend + '-unknown',
        ts, calls, freshInput, cacheRead, cacheWrite, outputTokens,
        reportedCostUsd: Number.isFinite(usage.cost_usd) && usage.cost_usd >= 0 ? usage.cost_usd : null,
        callsUnknown: usage.modelCalls == null, tokensUnknown: usage.usageKnown === false,
      });
    }
  }
  return records;
}

/* ==================== Aggregation ==================== */
function calcHitRate(freshInput, cacheRead) {
  const totalInput = freshInput + cacheRead;
  if (totalInput <= 0) return 0;
  return Number(((cacheRead / totalInput) * 100).toFixed(1));
}

export async function getTokenStats({ range = '7d', backend = 'all', refresh = false } = {}) {
  const validRanges = new Set(['today', '7d', '30d', 'all']);
  const safeRange = validRanges.has(range) ? range : '7d';
  if (backend !== 'all') getDriver(backend);
  const safeBackend = backend;
  const timeZone = getTimeZone();
  const epoch = statsEpoch;
  const cacheKey = `${safeRange}:${safeBackend}:${timeZone}`;

  const pending = statsInflight.get(cacheKey);
  if (pending) return pending;

  const now = Date.now();
  if (!refresh) {
    const hit = statsResultCache.get(cacheKey);
    if (hit && hit.expiresAt > now) {
      return hit.data;
    }
  }

  const task = computeTokenStats(safeRange, safeBackend, timeZone)
    .then((data) => {
      if (epoch === statsEpoch && statsInflight.get(cacheKey) === task) {
        statsResultCache.set(cacheKey, { data, expiresAt: Date.now() + STATS_CACHE_TTL_MS });
      }
      return data;
    })
    .finally(() => {
      if (statsInflight.get(cacheKey) === task) statsInflight.delete(cacheKey);
    });
  statsInflight.set(cacheKey, task);
  return task;
}

async function computeTokenStats(safeRange, safeBackend, timeZone) {
  const cutoffMs = cutoffMsForRange(safeRange, timeZone);

  const [agyRecs, codexRecs, hermesResult, piRecs, opencodeRecs] = await Promise.all([
    safeBackend === 'all' || safeBackend === 'agy' ? collectAgyRecords(cutoffMs) : [],
    safeBackend === 'all' || safeBackend === 'codex' ? collectCodexRecords(cutoffMs) : [],
    safeBackend === 'all' || safeBackend === 'hermes'
      ? collectHermesRecords(cutoffMs)
      : { records: [], crossWindowSessions: 0 },
    safeBackend === 'all' || safeBackend === 'pi' ? collectStoredRecords('pi', cutoffMs) : [],
    safeBackend === 'all' || safeBackend === 'opencode' ? collectStoredRecords('opencode', cutoffMs) : [],
  ]);

  const hermesRecs = hermesResult.records || [];
  const hermesCrossWindowSessions = Number(hermesResult.crossWindowSessions || 0);
  const allRecords = [...agyRecs, ...codexRecs, ...hermesRecs, ...piRecs, ...opencodeRecs];

  // Overall summary
  let freshInput = 0;
  let cacheRead = 0;
  let cacheWrite = 0;
  let outputTokens = 0;
  let calls = 0;
  let totalCostUsd = 0;
  let totalCacheSavedUsd = 0;
  let pricingMatched = true;
  const unmatchedModels = new Set();
  const overallSessions = new Set();

  // Per-backend buckets
  const backendAgg = Object.fromEntries(Object.entries(BACKEND_LABELS).map(([id, label]) => [id, {
    id, label, freshInput: 0, cacheRead: 0, cacheWrite: 0, outputTokens: 0,
    costUsd: 0, cacheSavedUsd: 0, calls: 0, sessions: new Set(), pricingMatched: true,
  }]));

  // Per-model buckets (keyed by backend + model)
  const modelMap = new Map();

  // Per-session+model detail rollups so detail table is readable and informative
  const detailMap = new Map();

  for (const r of allRecords) {
    const write = r.cacheWrite || 0;
    const total = r.freshInput + r.cacheRead + write + r.outputTokens;
    const pricing = resolveOfficialPricing(r.model);
    const computed = calcCost(r.freshInput + write, r.cacheRead, r.outputTokens, pricing);
    const hasReportedCost = r.reportedCostUsd !== null && r.reportedCostUsd !== undefined;
    const costUsd = hasReportedCost ? r.reportedCostUsd : computed.costUsd;
    const cacheSavedUsd = computed.cacheSavedUsd;
    if (!pricing.matched && !hasReportedCost) {
      pricingMatched = false;
      unmatchedModels.add(r.model);
    }

    freshInput += r.freshInput;
    cacheRead += r.cacheRead;
    cacheWrite += write;
    outputTokens += r.outputTokens;
    totalCostUsd += costUsd;
    totalCacheSavedUsd += cacheSavedUsd;
    calls += r.calls;
    if (r.sessionId) overallSessions.add(`${r.backend}:${r.sessionId}`);

    const b = backendAgg[r.backend];
    if (b) {
      b.freshInput += r.freshInput;
      b.cacheRead += r.cacheRead;
      b.cacheWrite += write;
      b.outputTokens += r.outputTokens;
      b.costUsd += costUsd;
      b.cacheSavedUsd += cacheSavedUsd;
      b.pricingMatched = b.pricingMatched && (pricing.matched || hasReportedCost);
      b.calls += r.calls;
      if (r.sessionId) b.sessions.add(r.sessionId);
    }

    const mKey = `${r.backend}::${r.model}`;
    if (!modelMap.has(mKey)) {
      modelMap.set(mKey, {
        backend: r.backend,
        backendLabel: BACKEND_LABELS[r.backend] || r.backend,
        model: r.model,
        freshInput: 0,
        cacheRead: 0,
        cacheWrite: 0,
        outputTokens: 0,
        costUsd: 0,
        cacheSavedUsd: 0,
        pricing,
        calls: 0,
      });
    }
    const mEntry = modelMap.get(mKey);
    mEntry.freshInput += r.freshInput;
    mEntry.cacheRead += r.cacheRead;
    mEntry.cacheWrite += write;
    mEntry.outputTokens += r.outputTokens;
    mEntry.costUsd += costUsd;
    mEntry.cacheSavedUsd += cacheSavedUsd;
    mEntry.calls += r.calls;

    const dKey = `${r.backend}::${r.sessionId}::${r.model}`;
    if (!detailMap.has(dKey)) {
      detailMap.set(dKey, {
        backend: r.backend,
        backendLabel: BACKEND_LABELS[r.backend] || r.backend,
        sessionId: r.sessionId,
        title: r.title,
        model: r.model,
        ts: r.ts,
        calls: 0,
        freshInput: 0,
        cacheRead: 0,
        cacheWrite: 0,
        outputTokens: 0,
        totalTokens: 0,
        costUsd: 0,
        pricingMatched: pricing.matched,
      });
    }
    const dEntry = detailMap.get(dKey);
    if (r.ts > dEntry.ts) dEntry.ts = r.ts;
    dEntry.calls += r.calls;
    dEntry.freshInput += r.freshInput;
    dEntry.cacheRead += r.cacheRead;
    dEntry.cacheWrite += write;
    dEntry.outputTokens += r.outputTokens;
    dEntry.totalTokens += total;
    dEntry.costUsd += costUsd;
  }

  const totalInput = freshInput + cacheRead + cacheWrite;
  const totalTokens = totalInput + outputTokens;

  const byBackend = Object.values(backendAgg).map((b) => {
    const bInput = b.freshInput + b.cacheRead + b.cacheWrite;
    const bTotal = bInput + b.outputTokens;
    return {
      id: b.id,
      label: b.label,
      totalTokens: bTotal,
      totalInput: bInput,
      freshInput: b.freshInput,
      cacheRead: b.cacheRead,
      cacheWrite: b.cacheWrite,
      outputTokens: b.outputTokens,
      costUsd: Number(b.costUsd.toFixed(6)),
      cacheSavedUsd: Number(b.cacheSavedUsd.toFixed(6)),
      pricingMatched: b.pricingMatched,
      costSharePct: totalCostUsd > 0 ? Number(((b.costUsd / totalCostUsd) * 100).toFixed(1)) : 0,
      cacheHitRate: calcHitRate(b.freshInput + b.cacheWrite, b.cacheRead),
      calls: b.calls,
      sessions: b.sessions.size,
      sharePct: totalTokens > 0 ? Number(((bTotal / totalTokens) * 100).toFixed(1)) : 0,
    };
  });

  const byModel = [...modelMap.values()]
    .map((m) => {
      const mTotal = m.freshInput + m.cacheRead + m.cacheWrite + m.outputTokens;
      return {
        ...m,
        totalTokens: mTotal,
        costUsd: Number(m.costUsd.toFixed(6)),
        cacheSavedUsd: Number(m.cacheSavedUsd.toFixed(6)),
        costSharePct: totalCostUsd > 0 ? Number(((m.costUsd / totalCostUsd) * 100).toFixed(1)) : 0,
        cacheHitRate: calcHitRate(m.freshInput + m.cacheWrite, m.cacheRead),
        sharePct: totalTokens > 0 ? Number(((mTotal / totalTokens) * 100).toFixed(1)) : 0,
      };
    })
    .sort((a, b) => b.totalTokens - a.totalTokens)
    .slice(0, 25);

  const details = [...detailMap.values()]
    .sort((a, b) => b.ts - a.ts)
    .slice(0, 60)
    .map((d) => ({
      ...d,
      costUsd: Number(d.costUsd.toFixed(6)),
      time: d.ts ? new Date(d.ts).toISOString() : '',
      cacheHitRate: calcHitRate(d.freshInput + d.cacheWrite, d.cacheRead),
    }));

  const notes = [];
  if (piRecs.some((record) => record.callsUnknown)) {
    notes.push('旧 Pi 回复缺少模型调用计数。其 Token 已计入，调用次数只汇总有记录的部分。');
  }
  if (opencodeRecs.some(r => r.tokensUnknown || r.callsUnknown)) {
    notes.push('部分 OpenCode 请求缺少用量或调用次数，统计仅包含已知值。');
  }
  if (cacheWrite > 0) notes.push('缓存写入单独统计，估算成本使用所匹配的新输入费率。');
  if (codexRecs.some((record) => record.estimated)) {
    notes.push('部分 Codex 历史缺少逐响应明细，用量按 token_count 估算。');
  }
  const sortedUnmatched = [...unmatchedModels].sort();
  if (hermesCrossWindowSessions > 0) {
    notes.push(`Hermes 原生库仅按会话累计记录，有 ${hermesCrossWindowSessions} 个跨周期老会话按整会话计入`);
  }
  if (sortedUnmatched.length > 0) {
    const preview = sortedUnmatched.slice(0, 10).join('、');
    const suffix = sortedUnmatched.length > 10 ? ` 等 ${sortedUnmatched.length} 个` : '';
    notes.push(`未匹配官方标准价的模型（已排除在估算成本外）：${preview}${suffix}`);
  }

  return {
    ok: true,
    range: safeRange,
    backend: safeBackend,
    timeZone,
    generatedAt: new Date().toISOString(),
    notes,
    summary: {
      totalTokens,
      totalInput,
      freshInput,
      cacheRead,
      cacheWrite,
      outputTokens,
      costUsd: Number(totalCostUsd.toFixed(6)),
      cacheSavedUsd: Number(totalCacheSavedUsd.toFixed(6)),
      pricingMatched,
      unmatchedModelCount: sortedUnmatched.length,
      unmatchedModels: sortedUnmatched.slice(0, 50),
      hermesCrossWindowSessions,
      cacheHitRate: calcHitRate(freshInput + cacheWrite, cacheRead),
      calls,
      sessions: overallSessions.size,
    },
    byBackend,
    byModel,
    details,
  };
}
