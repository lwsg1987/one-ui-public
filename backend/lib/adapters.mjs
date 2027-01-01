import { exchange, rpc } from './backends/index.mjs';
import fs from 'node:fs/promises';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { getTimeZone } from './config.mjs';
import { getDriver } from './backends/index.mjs';
const HERMES_IMAGE_UNSUPPORTED_MESSAGE = '当前 Hermes 接入不支持图片附件，请移除图片后再发送。';
const PI_LOGIN_REQUIRED = 'Pi 尚无可用模型。请使用 Pi CLI 登录模型供应商，然后刷新模型列表。';
import { mapWithConcurrency, setLruCache } from './utils.mjs';
import { rulesForSend } from './redaction_review.mjs';
import { cleanExecutionError, collectSessionRedactionMap, redactTextForSend, stripVaultPromptNote } from './redaction.mjs';
import {
  listStoredSessionSummaries,
  replyTimestamp,
  readStoredSession,
  createStoredSession,
  mutateStoredSession,
  deleteStoredSession,
  isValidSessionId,
  withSessionLock,
  atomicWriteJson,
  sessionFilePath,
} from './store.mjs';
import {
  listNativeHistorySessions,
  readAgyNativeWorkspace,
  readNativeHistoryDetail,
  hideNativeHistorySession,
} from './native_history.mjs';
import {
  BACKENDS,
  RunnerError,
  WORKSPACE_DIR,
  checkBackendHealth,
  checkCodexThreadLock,
  splitCodexModel,
  fetchNativeModels,
  fetchNativeUsage,
  getActiveCliSessionIds,
  getPendingNewRuns,
  isSessionRunning,
  listActiveTasks,
  onRunSettled,
  onDeletedRunCliId,
} from './runners.mjs';
import {
  RUN_MODE,
  refreshDetachedCompletion,
  reconcilePendingReceipt,
  reserveDetachedSlot,
  releaseDetachedSlot,
  launchDetachedRun,
  stopDetachedRun,
  sendDetachedRunCommand,
  getDetachedActiveRun,
  subscribeDetachedSessionEvents,
} from './run_registry.mjs';
import { buildQuestionAnswerRecord, normalizeQuestionAnswer, normalizeQuestionGroups, hasSecretQuestion } from './questions.mjs';
import { APP_VERSION } from './version.mjs';
import {
  AUTO_ARCHIVE_MIN_LIMIT,
  AUTO_ARCHIVE_MAX_LIMIT,
  clearAutoArchived,
  deleteAutoArchived,
  getAutoArchiveEntry,
  getAutoArchiveLimit,
  getAutoArchiveSettings,
  listAutoArchivedForBackend,
  listRestoredForBackend,
  markSessionActive,
  maybeRunAutoArchiveSweep,
  normalizeAutoArchiveLimit,
  setAutoArchived,
  setAutoArchivedBatch,
  setAutoArchiveLimit,
} from './auto_archive.mjs';
import {
  deleteSessionTitle,
  getSessionTitleState,
  setManualSessionTitle,
} from './session_titles.mjs';
import { cancelSessionTitle, scheduleSessionTitle } from './title_generator.mjs';

export { BACKENDS };

export class HttpError extends Error {
  constructor(status, message, details = undefined) {
    super(message);
    this.name = 'HttpError';
    this.status = status;
    this.details = details;
  }
}

const ROOT_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
export const ONE_UI_UPLOAD_DIR = path.join(ROOT_DIR, 'data', 'uploads');
export const MAX_UPLOAD_BYTES = 25 * 1024 * 1024;
const parsedTtl = Number(process.env.ONE_UI_UPLOAD_TTL_DAYS ?? 30);
export const UPLOAD_TTL_DAYS = Number.isFinite(parsedTtl) && parsedTtl >= 1 ? parsedTtl : 30;

const MIME_BY_EXT = {
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
  '.pdf': 'application/pdf',
  '.txt': 'text/plain; charset=utf-8',
  '.md': 'text/markdown; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.csv': 'text/csv; charset=utf-8',
  '.py': 'text/x-python; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.ts': 'text/typescript; charset=utf-8',
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.zip': 'application/zip',
  '.tar': 'application/x-tar',
  '.gz': 'application/gzip',
};

const INLINE_IMAGE_MIMES = new Set(['image/png', 'image/jpeg', 'image/gif', 'image/webp']);

export function backendOf(name) {
  if (typeof name !== 'string' || !Object.hasOwn(BACKENDS, name)) {
    throw new HttpError(404, `未知智能体：${name}`);
  }
  return BACKENDS[name];
}

function sanitizeFilename(rawName) {
  const base = path.basename(String(rawName || 'upload.bin'));
  const cleaned = base.replace(/[^A-Za-z0-9.\u4e00-\u9fa5_-]+/g, '_').replace(/^[._]+|[._]+$/g, '');
  return cleaned || 'upload.bin';
}

function guessMime(filename) {
  const ext = path.extname(filename).toLowerCase();
  return MIME_BY_EXT[ext] || 'application/octet-stream';
}

function validateImageAttachment(backend, isImage) {
  if (backend === 'hermes' && isImage) {
    throw new HttpError(400, HERMES_IMAGE_UNSUPPORTED_MESSAGE);
  }
}

function timestampPrefix() {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: getTimeZone(),
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    hour12: false,
  })
    .formatToParts(new Date())
    .reduce((acc, p) => {
      if (p.type !== 'literal') acc[p.type] = p.value;
      return acc;
    }, {});
  return `${parts.year}${parts.month}${parts.day}_${parts.hour}${parts.minute}${parts.second}`;
}

function normalizeAttachment(a) {
  if (!a || typeof a !== 'object') return null;
  const filePath = String(a.path || '').trim();
  if (!filePath) return null;
  const name = String(a.name || path.basename(filePath));
  const mime = String(a.mime || guessMime(name));
  const baseMime = mime.split(';')[0].trim().toLowerCase();
  return {
    name,
    path: filePath,
    size: Number(a.size || 0),
    mime,
    is_image: Boolean(a.is_image ?? INLINE_IMAGE_MIMES.has(baseMime)),
  };
}

export function normalizeStep(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const looksLikeAttachment =
    typeof raw.path === 'string' &&
    (raw.size != null || raw.mime != null || raw.is_image !== undefined) &&
    !raw.tool &&
    !raw.cmd &&
    !raw.command &&
    !raw.args;
  if (looksLikeAttachment) return null;

  const title = String(
    raw.title || raw.label || raw.tool || raw.name || raw.action || raw.kind || raw.type || ''
  ).trim();
  if (!title) return null;

  let detail = '';
  const src = raw.detail ?? raw.summary ?? raw.args ?? raw.command ?? raw.cmd ?? raw.input ?? '';
  if (typeof src === 'string') {
    detail = src.trim().slice(0, 600);
  } else if (src && typeof src === 'object') {
    try {
      detail = JSON.stringify(src).slice(0, 600);
    } catch {}
  }
  return {
    kind: String(raw.kind || raw.type || 'tool'),
    title: title.slice(0, 120),
    detail,
    status: String(raw.status || 'done'),
    ...(typeof raw.key === 'string' && raw.key ? { key: raw.key } : {}),
    ...(Number.isFinite(raw.durationMs) && raw.durationMs >= 0 ? { durationMs: raw.durationMs } : {}),
  };
}

export function normalizeMessage(m) {
  const attachments = (Array.isArray(m?.attachments) ? m.attachments : [])
    .map(normalizeAttachment)
    .filter(Boolean);
  const steps = (m?.role === 'assistant' && Array.isArray(m?.steps) ? m.steps : [])
    .map(normalizeStep)
    .filter(Boolean);
  const questions = m?.role === 'assistant' ? normalizeQuestionGroups(m?.questions) : [];

  return {
    id: String(m?.id || `msg-${crypto.randomBytes(6).toString('hex')}`),
    nativeId: m?.nativeId ? String(m.nativeId) : undefined,
    clientMessageId: m?.clientMessageId || undefined,
    dispatchStatus: m?.dispatchStatus || undefined,
    role: m?.role || 'assistant',
    content: String(m?.content ?? ''),
    createdAt: m?.createdAt || new Date().toISOString(),
    attachments: attachments.length ? attachments : undefined,
    steps: steps.length ? steps : undefined,
    questions: questions.length ? questions : undefined,
    usage: m?.usage || undefined,
    model: m?.model ? String(m.model) : undefined,
    effort: m?.effort ? String(m.effort) : undefined,
    durationMs: Number.isFinite(Number(m?.durationMs ?? m?.duration_ms))
      ? Number(m.durationMs ?? m.duration_ms)
      : undefined,
    status: m?.status || undefined,
    error: m?.status === 'error' && m.error ? cleanExecutionError(m.error) || undefined : undefined,
    errorCode: /^[A-Z0-9_]{1,60}$/.test(m?.errorCode || '') ? m.errorCode : undefined,
    requestedModel: m?.requestedModel,
    requestedEffort: m?.requestedEffort,
    selectionVerified: m?.selectionVerified === true ? true : undefined,
  };
}

function sessionSummary(backendName, s) {
  return {
    id: String(s.id),
    backend: backendName,
    title: String(s.title || '新对话'),
    model: String(s.model || ''),
    effort: String(s.effort || ''),
    updatedAt: s.updatedAt || s.createdAt || new Date().toISOString(),
    replyAt: s.replyAt ?? replyTimestamp(s),
    contentRevision: s.contentRevision || undefined,
    messageCount: Number.isFinite(Number(s.messageCount))
      ? Number(s.messageCount)
      : Array.isArray(s.messages)
        ? s.messages.length
        : 0,
    running: isSessionRunning(backendName, s.id),
    source: backendName,
  };
}

export async function getHealth() {
  const rows = await Promise.all(Object.keys(BACKENDS).map((id) => checkBackendHealth(id)));
  return {
    ok: rows.every((x) => x.ok),
    anyOk: rows.some((x) => x.ok),
    mode: 'standalone-native',
    runMode: RUN_MODE,
    backends: rows,
    workspaceDir: WORKSPACE_DIR,
    timeZone: getTimeZone(),
    version: `one-ui-${APP_VERSION}`,
  };
}

export function getActiveTasks() {
  return listActiveTasks();
}

export async function getModels(name, refresh = false) {
  backendOf(name);
  try {
    const data = await fetchNativeModels(name, refresh);
    const defaults = await getDriver(name).readModelDefaults?.(data);
    const { _internalModels, ...pub } = data;
    return { ...pub, ...defaults };
  } catch (err) {
    throw new HttpError(503, err?.message || `读取 ${BACKENDS[name].label} 模型失败`);
  }
}

function parseActivityTime(value) {
  const time = Date.parse(String(value || ''));
  return Number.isFinite(time) ? time : 0;
}

function isHiddenCollabSession(row) {
  if (!row || typeof row !== 'object') return false;
  if (row.hiddenInList === true || Boolean(row.collabTaskId)) return true;
  const title = String(row.title || '').trim();
  if (/^(?:\[协作\s*·|【多智能体协作)/.test(title)) return true;
  const firstUser = String(row.firstUserContent || '').trim();
  if (/^【多智能体协作/.test(firstUser)) return true;
  if (Array.isArray(row.messages)) {
    const firstMsg = row.messages.find((m) => m?.role === 'user' && typeof m.content === 'string' && m.content.trim());
    if (firstMsg && /^【多智能体协作/.test(firstMsg.content.trim())) return true;
  }
  return false;
}

async function collectBackendActiveCandidates(name) {
  const [localRows, nativeRows, archivedEntries, restoredMap] = await Promise.all([
    listStoredSessionSummaries(name),
    listNativeHistorySessions(name, { limit: 100000 }),
    listAutoArchivedForBackend(name),
    listRestoredForBackend(name),
  ]);
  const archivedIds = new Set(archivedEntries.map((e) => String(e.sessionId)));
  const localIds = new Set(localRows.map((s) => String(s.id)));
  const localCliIds = new Set(localRows.flatMap(managedThreadIds));
  const visibleLocalRows = localRows.filter((s) => !isHiddenCollabSession(s));
  const nativeById = new Map();
  for (const n of nativeRows) {
    const nid = String(n.id || '');
    const ncid = String(n.cliSessionId || '');
    if (nid) nativeById.set(nid, n);
    if (ncid) nativeById.set(ncid, n);
  }
  const merged = [
    ...visibleLocalRows.map((s) => {
      const nativeMatch = nativeById.get(String(s.cliSessionId || '')) || nativeById.get(String(s.id));
      const localTs = s.updatedAt || s.createdAt;
      const mergedUpdatedAt = nativeMatch?.updatedAt ? maxIsoTimestamp(localTs, nativeMatch.updatedAt) : localTs;
      return {
        backend: name,
        id: String(s.id),
        updatedAt: mergedUpdatedAt,
        messageCount: Math.max(Number(s.messageCount || 0), Number(nativeMatch?.messageCount || 0)),
        running: Boolean(isSessionRunning(name, s.id) || nativeMatch?.running),
      };
    }),
    ...nativeRows
      .filter((s) => !localIds.has(String(s.id)) && !localCliIds.has(String(s.cliSessionId || s.id)) && !isHiddenCollabSession(s))
      .map((s) => ({
        backend: name,
        id: String(s.id),
        updatedAt: s.updatedAt,
        messageCount: Number(s.messageCount || 0),
        running: Boolean(s.running || isSessionRunning(name, s.id)),
      })),
  ];

  const active = [];
  for (const session of merged) {
    if (!session.id || session.running || session.messageCount <= 0) continue;
    if (archivedIds.has(session.id)) continue;
    const activity = parseActivityTime(session.updatedAt);
    const restoredAt = parseActivityTime(restoredMap.get(session.id));
    active.push({
      ...session,
      activity,
      effectiveActivity: Math.max(activity, restoredAt),
    });
  }
  return active;
}

let hasQueuedMessages = () => false;

export function setQueuedSessionInspector(inspect) {
  hasQueuedMessages = inspect;
}

async function sweepAutoArchiveAll({ maxSessions, isRecentlyActive }) {
  const backendNames = Object.keys(BACKENDS);
  const perBackend = await Promise.all(backendNames.map((b) => collectBackendActiveCandidates(b)));
  const allCandidates = perBackend
    .flat()
    .sort((a, b) => b.effectiveActivity - a.effectiveActivity);

  const overflow = allCandidates.slice(maxSessions);
  const toArchive = [];
  for (const session of overflow) {
    if (isRecentlyActive(session.backend, session.id)) continue;
    toArchive.push({
      backend: session.backend,
      sessionId: session.id,
      lastActivityAt: session.activity ? new Date(session.activity).toISOString() : '',
      reason: `overflow-${maxSessions}`,
    });
  }

  let archived = 0;
  const affectedBackends = new Set();
  if (toArchive.length) {
    const added = await setAutoArchivedBatch(toArchive, {
      shouldSkip: (item) => isSessionRunning(item.backend, item.sessionId) || hasQueuedMessages(item.backend, item.sessionId),
    });
    archived = added.length;
    for (const item of added) affectedBackends.add(item.backend);
    for (const b of affectedBackends) invalidateBackendCaches(b);
  }
  return {
    archived,
    scanned: allCandidates.length,
    maxSessions,
    affectedBackends: [...affectedBackends],
  };
}

export async function runAutoArchiveSweep(name = null, options = {}) {
  if (name) backendOf(name);
  const res = await maybeRunAutoArchiveSweep(
    '__all__',
    (ctx) => sweepAutoArchiveAll(ctx),
    { force: Boolean(options?.force) }
  );
  return [{ backend: name || 'all', ...res }];
}

export async function getAutoArchiveConfig() {
  return getAutoArchiveSettings();
}

export async function updateAutoArchiveConfig(payload = {}) {
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
    throw new HttpError(400, '请求体必须是 JSON 对象');
  }
  const limit = normalizeAutoArchiveLimit(payload.maxSessions, null);
  if (limit === null) {
    throw new HttpError(
      400,
      `自动归档条数上限必须是 ${AUTO_ARCHIVE_MIN_LIMIT}–${AUTO_ARCHIVE_MAX_LIMIT} 之间的整数`
    );
  }
  await setAutoArchiveLimit(limit);
  const results = await runAutoArchiveSweep(null, { force: true });
  for (const b of Object.keys(BACKENDS)) invalidateBackendCaches(b);
  const archived = results.reduce((sum, item) => sum + Number(item.archived || 0), 0);
  return {
    ok: true,
    ...(await getAutoArchiveSettings()),
    archived,
  };
}

function attachAutoArchiveState(backend, session) {
  return Promise.all([
    getAutoArchiveEntry(backend, session.id),
    getSessionTitleState(backend, session.id),
  ]).then(([entry, titleState]) => ({
    ...session,
    title: titleState?.title || session.title,
    titleSource: titleState?.source || '',
    autoArchived: Boolean(entry),
    archivedAt: entry?.archivedAt || '',
    archiveReason: entry?.reason || '',
  }));
}

async function loadTitleSource(name, sid) {
  const stored = await readStoredSession(name, sid);
  if (stored) {
    if (isHiddenCollabSession(stored)) return null;
    return {
      ...stored,
      messages: Array.isArray(stored.messages) ? stored.messages : [],
    };
  }
  const native = await readNativeHistoryDetail(name, sid);
  if (!native || isHiddenCollabSession(native)) return null;
  return {
    ...native,
    messages: Array.isArray(native.messages) ? native.messages : [],
  };
}

function scheduleTitleForSession(name, sid, { newTurn = false } = {}) {
  scheduleSessionTitle({
    backend: name,
    sessionId: sid,
    loadSession: () => loadTitleSource(name, sid),
    newTurn,
  });
}

const SESSIONS_LIST_CACHE_TTL_MS = 2500;
const SESSION_DETAIL_CACHE_TTL_MS = 15000;
const SESSION_DETAIL_CACHE_MAX = 40;
const SESSION_DETAIL_MAX_BYTES = 1_500_000;
const AUTO_ARCHIVE_CONCURRENCY = 12;
const backendEpoch = new Map();
const sessionsListCache = new Map();
const sessionsListInflight = new Map();
const sessionDetailCache = new Map();
const sessionDetailInflight = new Map();
const archiveSweepInflight = new Map();

function getBackendEpoch(name) {
  return backendEpoch.get(name) || 0;
}

function detailCacheKey(name, sid) {
  return `${name}:${sid}`;
}

function estimateDetailBytes(data) {
  if (!data || !Array.isArray(data.messages)) return 0;
  let bytes = 512;
  for (const m of data.messages) {
    bytes += String(m?.content || '').length * 2 + 160;
    if (Array.isArray(m?.steps)) {
      for (const st of m.steps) {
        bytes += (String(st?.title || '').length + String(st?.detail || '').length) * 2 + 64;
      }
    }
  }
  return bytes;
}

function getCachedSessionDetail(name, sid) {
  const key = detailCacheKey(name, sid);
  const entry = sessionDetailCache.get(key);
  if (!entry) return null;
  if (entry.expiresAt <= Date.now()) {
    sessionDetailCache.delete(key);
    return null;
  }
  // Refresh LRU recency
  sessionDetailCache.delete(key);
  sessionDetailCache.set(key, entry);
  return entry.data;
}

function setCachedSessionDetail(name, sid, data, epoch) {
  if (!data || data.session?.running || isSessionRunning(name, sid)) return;
  if (epoch !== getBackendEpoch(name)) return;
  if (estimateDetailBytes(data) > SESSION_DETAIL_MAX_BYTES) return;
  const key = detailCacheKey(name, sid);
  setLruCache(
    sessionDetailCache,
    key,
    {
      data,
      expiresAt: Date.now() + SESSION_DETAIL_CACHE_TTL_MS,
    },
    SESSION_DETAIL_CACHE_MAX
  );
}

function invalidateBackendCaches(name, sid = '') {
  backendEpoch.set(name, getBackendEpoch(name) + 1);
  for (const archived of [0, 1]) {
    const listKey = `${name}:${archived}`;
    sessionsListCache.delete(listKey);
    sessionsListInflight.delete(listKey);
  }
  if (sid) {
    const key = detailCacheKey(name, sid);
    sessionDetailCache.delete(key);
    sessionDetailInflight.delete(key);
  } else {
    const prefix = `${name}:`;
    for (const k of sessionDetailCache.keys()) {
      if (k.startsWith(prefix)) sessionDetailCache.delete(k);
    }
    for (const k of sessionDetailInflight.keys()) {
      if (k.startsWith(prefix)) sessionDetailInflight.delete(k);
    }
  }
}

onRunSettled((backend, sid) => {
  invalidateBackendCaches(backend, sid);
});

onDeletedRunCliId((backend, cid) => {
  void hideNativeHistorySession(backend, cid)
    .then(() => invalidateBackendCaches(backend, cid))
    .catch(() => {});
});

function triggerBackgroundArchiveSweep(name) {
  if (archiveSweepInflight.has(name)) return;
  const p = runAutoArchiveSweep(name)
    .then((results) => {
      const changed = Array.isArray(results) && results.some(
        (r) => (Number(r?.archived || 0) > 0 || Number(r?.restored || 0) > 0 || Number(r?.pruned || 0) > 0)
      );
      if (changed) {
        invalidateBackendCaches(name);
      }
    })
    .catch(() => {})
    .finally(() => {
      if (archiveSweepInflight.get(name) === p) {
        archiveSweepInflight.delete(name);
      }
    });
  archiveSweepInflight.set(name, p);
}

function managedThreadIds(session) {
  const branches = Array.isArray(session?.codexBranchIds) ? session.codexBranchIds : [];
  return [session?.cliSessionId, ...branches].filter(Boolean);
}

export async function getSessions(name, options = {}) {
  backendOf(name);
  const includeArchived = Boolean(options?.includeArchived);
  const cacheKey = `${name}:${includeArchived ? 1 : 0}`;
  const now = Date.now();
  const cached = sessionsListCache.get(cacheKey);
  if (cached && cached.expiresAt > now) {
    return cached.data;
  }

  const inflight = sessionsListInflight.get(cacheKey);
  if (inflight) return inflight;

  const epoch = getBackendEpoch(name);
  const task = (async () => {
    triggerBackgroundArchiveSweep(name);
    const archivedEntries = await listAutoArchivedForBackend(name);
    const archivedIds = includeArchived ? archivedEntries.map((e) => e.sessionId) : [];
    const [localRows, nativeRows] = await Promise.all([
      listStoredSessionSummaries(name),
      listNativeHistorySessions(name, { includeIds: archivedIds }),
    ]);

    // Keep ALL localRows (including hidden collab sessions) in managedIds/managedCliIds so native duplicates are suppressed too
    const visibleLocalRows = localRows.filter((s) => !isHiddenCollabSession(s));
    const localSummaries = await mapWithConcurrency(
      visibleLocalRows,
      AUTO_ARCHIVE_CONCURRENCY,
      (s) => attachAutoArchiveState(name, sessionSummary(name, s))
    );
    const managedIds = new Set(localRows.map((s) => s.id));
    const managedCliIds = new Set([
      ...localRows.flatMap(managedThreadIds),
      ...getActiveCliSessionIds(name),
    ]);

    // Guard against the tiny pre-init window (<= 15s after start) before CLI emits its session_id
    const pendingNewRuns = getPendingNewRuns(name);
    const pendingMatchers = [];
    const nowMs = Date.now();
    if (pendingNewRuns.length) {
      const localById = new Map(localRows.map((s) => [s.id, s]));
      const normTitle = (v) => String(v || '').replace(/\s+/g, ' ').trim().toLowerCase();
      for (const pr of pendingNewRuns) {
        if (nowMs - pr.startedAt > 15_000) continue;
        const row = localById.get(pr.sid);
        if (!row || row.cliSessionId) continue;
        const firstUser = row.firstUserContent || '';
        const candidate = normTitle(firstUser || row.title);
        if (!candidate || candidate === '新对话') continue;
        pendingMatchers.push({
          startedAt: pr.startedAt,
          candidate,
        });
      }
    }

    const isPendingNativeDuplicate = (n) => {
      if (!pendingMatchers.length) return false;
      const nTs = Date.parse(n.updatedAt || '');
      if (!Number.isFinite(nTs)) return false;
      const nTitle = String(n.title || '').replace(/\s+/g, ' ').trim().toLowerCase();
      if (!nTitle) return false;
      const nCount = Number(n.messageCount || 0);
      return pendingMatchers.some(({ startedAt, candidate }) => {
        if (nTs < startedAt - 5000 || nTs > startedAt + 20_000) return false;
        if (nCount > 2) return false;
        const minLen = Math.min(candidate.length, nTitle.length);
        if (minLen < 4) return candidate === nTitle;
        const prefixLen = Math.min(18, minLen);
        return nTitle.startsWith(candidate.slice(0, prefixLen)) || candidate.startsWith(nTitle.slice(0, prefixLen));
      });
    };

    const nativeFiltered = nativeRows.filter(
      (n) =>
        !managedIds.has(n.id) &&
        !managedCliIds.has(n.cliSessionId) &&
        !managedCliIds.has(n.id) &&
        !isPendingNativeDuplicate(n) &&
        !isHiddenCollabSession(n)
    );
    const imported = await mapWithConcurrency(
      nativeFiltered,
      AUTO_ARCHIVE_CONCURRENCY,
      (n) =>
        attachAutoArchiveState(name, {
          id: String(n.id),
          backend: name,
          title: String(n.title || '历史对话'),
          model: String(n.model || ''),
          effort: String(n.effort || ''),
          updatedAt: n.updatedAt || new Date().toISOString(),
          messageCount: Number(n.messageCount || 0),
          running: Boolean(n.running || isSessionRunning(name, n.id)),
          source: n.source || 'cli',
        })
    );

    const allRows = [...localSummaries, ...imported];
    const merged = allRows
      .filter((s) => includeArchived || !s.autoArchived)
      .sort((a, b) => String(b.updatedAt || '').localeCompare(String(a.updatedAt || '')));

    const maxSessions = await getAutoArchiveLimit();
    const payload = {
      backend: name,
      sessions: merged,
      archivedCount: Math.max(allRows.filter((s) => s.autoArchived).length, archivedEntries.length),
      autoArchive: {
        enabled: true,
        mode: 'count',
        maxSessions,
      },
    };
    if (epoch === getBackendEpoch(name)) {
      sessionsListCache.set(cacheKey, {
        data: payload,
        expiresAt: Date.now() + SESSIONS_LIST_CACHE_TTL_MS,
      });
    }
    return payload;
  })().finally(() => {
    if (sessionsListInflight.get(cacheKey) === task) {
      sessionsListInflight.delete(cacheKey);
    }
  });

  sessionsListInflight.set(cacheKey, task);
  return task;
}

function stripAttachmentNotesForSync(text) {
  return String(text || '').replace(/\n\n【用户上传的附件（本地路径，可直接读取分析）】[\s\S]*$/, '');
}

function normalizeSyncCompareText(text) {
  return stripAttachmentNotesForSync(text).replace(/\r\n/g, '\n').trim();
}

function isLocalOnlyMessageForSync(msg) {
  if (!msg || typeof msg !== 'object' || msg.localOnly) return true;
  if (msg.role !== 'user' && msg.role !== 'assistant') return true;
  if (msg.status === 'error' || msg.status === 'cancelled') return true;
  return !normalizeSyncCompareText(msg.content);
}

function maxIsoTimestamp(a, b) {
  const sa = String(a || '');
  const sb = String(b || '');
  const ta = Date.parse(sa);
  const tb = Date.parse(sb);
  if (Number.isFinite(ta) && Number.isFinite(tb)) {
    return tb > ta ? sb : sa;
  }
  return sb > sa ? sb : sa;
}

export function mergeNativeCodexSession(stored, nativeDetail) {
  if (
    !stored ||
    !nativeDetail ||
    !Array.isArray(nativeDetail.messages) ||
    nativeDetail.messages.length === 0
  ) {
    return { changed: false, session: stored, appendedCount: 0 };
  }

  const nativeMsgs = nativeDetail.messages.filter(
    (m) => m && (m.role === 'user' || m.role === 'assistant') && normalizeSyncCompareText(m.content)
  );
  if (!nativeMsgs.length) {
    return { changed: false, session: stored, appendedCount: 0 };
  }

  const prevSync = stored.nativeSync && typeof stored.nativeSync === 'object' ? stored.nativeSync : null;
  if (prevSync && Number(prevSync.messageCount || 0) > nativeMsgs.length) {
    // Native history shrank compared to last synced cursor -> likely truncated/rewritten.
    return { changed: false, session: stored, appendedCount: 0, skippedReason: 'truncated' };
  }
  if (prevSync?.lastNativeId) {
    const cursorStillPresent = nativeMsgs.some((m) => m.nativeId && m.nativeId === prevSync.lastNativeId);
    if (!cursorStillPresent) {
      return { changed: false, session: stored, appendedCount: 0, skippedReason: 'cursor-mismatch' };
    }
  }

  const localMsgs = Array.isArray(stored.messages) ? stored.messages.map((m) => ({ ...m })) : [];
  const expectedLocalIndices = [];
  for (let i = 0; i < localMsgs.length; i++) {
    if (!isLocalOnlyMessageForSync(localMsgs[i])) {
      expectedLocalIndices.push(i);
    }
  }

  if (nativeMsgs.length < expectedLocalIndices.length) {
    return { changed: false, session: stored, appendedCount: 0, skippedReason: 'shorter-than-local' };
  }

  const knownNativeIds = new Set(localMsgs.map((m) => m.nativeId).filter(Boolean));
  let idBackfilled = false;

  // A oneUI answer can aggregate multiple adjoining native assistant messages.
  // Consume only a matching prefix, without crossing a user message or an established ID.
  let nativeIndex = 0;
  for (const localIndex of expectedLocalIndices) {
    const lm = localMsgs[localIndex];
    const nm = nativeMsgs[nativeIndex];
    const lText = normalizeSyncCompareText(lm.content);
    let nText = normalizeSyncCompareText(nm?.content);
    let consumed = 1;
    if (nm?.role === 'assistant' && lm.role === 'assistant' && !lm.nativeId) {
      while (lText.startsWith(nText + '\n\n') && nativeMsgs[nativeIndex + consumed]?.role === 'assistant') {
        nText += '\n\n' + normalizeSyncCompareText(nativeMsgs[nativeIndex + consumed].content);
        consumed++;
      }
    }
    const sameMessage = lm.nativeId && nm?.nativeId ? lm.nativeId === nm.nativeId : nText === lText;
    if (nm?.role !== lm.role || !sameMessage) {
      return { changed: false, session: stored, appendedCount: 0, skippedReason: 'unaligned' };
    }
    if (consumed === 1 && !lm.nativeId && nm.nativeId) {
      lm.nativeId = nm.nativeId;
      knownNativeIds.add(nm.nativeId);
      idBackfilled = true;
    }
    for (let index = 0; index < consumed; index++) {
      if (nativeMsgs[nativeIndex + index].nativeId) knownNativeIds.add(nativeMsgs[nativeIndex + index].nativeId);
    }
    nativeIndex += consumed;
  }

  const appended = [];
  for (let ni = nativeIndex; ni < nativeMsgs.length; ni++) {
    const nm = nativeMsgs[ni];
    if (nm.nativeId && knownNativeIds.has(nm.nativeId)) continue;
    const normalized = normalizeMessage(nm);
    if (normalized.nativeId) knownNativeIds.add(normalized.nativeId);
    appended.push(normalized);
  }

  const nextTitle = !stored.title && nativeDetail.title ? String(nativeDetail.title).slice(0, 80) : stored.title;
  const nextModel = !stored.model && nativeDetail.model ? String(nativeDetail.model) : stored.model;
  const nextEffort = !stored.effort && nativeDetail.effort ? String(nativeDetail.effort) : stored.effort;
  const metaChanged = nextTitle !== stored.title || nextModel !== stored.model || nextEffort !== stored.effort;

  const nextNativeUpdatedAt = String(nativeDetail.updatedAt || '');
  const nextLastNativeId = nativeMsgs.at(-1)?.nativeId || '';
  const cursorChanged =
    !prevSync ||
    String(prevSync.updatedAt || '') !== nextNativeUpdatedAt ||
    Number(prevSync.messageCount || 0) !== nativeMsgs.length ||
    String(prevSync.lastNativeId || '') !== nextLastNativeId;

  if (appended.length === 0 && !metaChanged && !idBackfilled && !cursorChanged) {
    return { changed: false, session: stored, appendedCount: 0 };
  }

  const nextSession = {
    ...stored,
    title: nextTitle,
    model: nextModel,
    effort: nextEffort,
    updatedAt: appended.length > 0 ? maxIsoTimestamp(stored.updatedAt, nativeDetail.updatedAt) : stored.updatedAt,
    messages: [...localMsgs, ...appended],
    nativeSync: {
      updatedAt: nextNativeUpdatedAt,
      messageCount: nativeMsgs.length,
      lastNativeId: nextLastNativeId,
      syncedAt: new Date().toISOString(),
    },
  };

  return { changed: true, session: nextSession, appendedCount: appended.length };
}

function shouldAttemptCodexSync(session, nativeDetail) {
  if (!session || !nativeDetail || !nativeDetail.updatedAt) return false;
  if (!Array.isArray(nativeDetail.messages) || nativeDetail.messages.length === 0) return false;
  const nativeMsgs = nativeDetail.messages.filter(
    (m) => m && (m.role === 'user' || m.role === 'assistant') && normalizeSyncCompareText(m.content)
  );
  if (!nativeMsgs.length) return false;
  const prevSync = session.nativeSync && typeof session.nativeSync === 'object' ? session.nativeSync : null;
  const nextLastNativeId = nativeMsgs.at(-1)?.nativeId || '';
  if (
    prevSync &&
    String(prevSync.updatedAt || '') === String(nativeDetail.updatedAt) &&
    Number(prevSync.messageCount || 0) === nativeMsgs.length &&
    String(prevSync.lastNativeId || '') === nextLastNativeId
  ) {
    return false;
  }
  const effectiveLocalCount = (Array.isArray(session.messages) ? session.messages : []).filter(
    (m) => !isLocalOnlyMessageForSync(m)
  ).length;
  return (
    !prevSync ||
    String(nativeDetail.updatedAt) > String(prevSync.updatedAt || '') ||
    nativeMsgs.length > effectiveLocalCount
  );
}

async function syncCodexSessionStandalone(session) {
  if (!session || !session.cliSessionId || isSessionRunning('codex', session.id)) {
    return session;
  }

  const expectedCliId = session.cliSessionId;
  let nativeDetail;
  try {
    nativeDetail = await readNativeHistoryDetail('codex', expectedCliId);
  } catch {
    return session;
  }

  if (!shouldAttemptCodexSync(session, nativeDetail)) {
    return session;
  }

  const preview = mergeNativeCodexSession(session, nativeDetail);
  if (!preview.changed) {
    return session;
  }

  try {
    return await withSessionLock(`codex:${session.id}`, async () => {
      const latest = await readStoredSession('codex', session.id);
      if (
        !latest ||
        !latest.cliSessionId ||
        latest.cliSessionId !== expectedCliId ||
        isSessionRunning('codex', latest.id)
      ) {
        return latest || session;
      }
      if (!shouldAttemptCodexSync(latest, nativeDetail)) {
        return latest;
      }
      const merged = mergeNativeCodexSession(latest, nativeDetail);
      if (!merged.changed) {
        return latest;
      }
      await atomicWriteJson(sessionFilePath('codex', latest.id), merged.session);
      return merged.session;
    });
  } catch {
    return session;
  }
}

async function previewCodexSessionReadOnly(session) {
  if (!session || !session.cliSessionId || isSessionRunning('codex', session.id)) {
    return { session, needsSync: false };
  }
  let nativeDetail;
  try {
    nativeDetail = await readNativeHistoryDetail('codex', session.cliSessionId);
  } catch {
    return { session, needsSync: false };
  }
  if (!shouldAttemptCodexSync(session, nativeDetail)) {
    return { session, needsSync: false };
  }
  const merged = mergeNativeCodexSession(session, nativeDetail);
  return { session: merged.session, needsSync: merged.changed };
}

async function assertCodexThreadAvailable(cliSessionId) {
  const lockInfo = await checkCodexThreadLock(cliSessionId);
  if (lockInfo.locked === true) {
    if (BACKENDS.codex.resident) {
      const owner = await exchange('codex', { action: 'owner', threadId: cliSessionId }).catch(() => 'unknown');
      if (owner === 'idle') return;
      if (owner === 'busy') throw new HttpError(409, '该 Codex 线程已有运行中的任务');
      if (owner !== 'external') throw new HttpError(503, '无法确认 Codex 常驻服务的线程写锁');
    }
    throw new HttpError(
      409,
      '该 Codex 会话当前正被本机其他客户端（如 codex-ui / Telegram Bot / 终端）占用，Codex 不允许同时写入同一会话。请等待对方结束，或点击「新建对话」继续。'
    );
  }
  if (lockInfo.locked === 'unknown') {
    throw new HttpError(
      503,
      lockInfo.reason || '暂时无法确认 Codex 会话写锁状态，请稍后重试'
    );
  }
}

export async function getSessionDetail(name, sid, options = {}) {
  backendOf(name);
  if (!isValidSessionId(sid)) {
    throw new HttpError(400, '非法的会话 ID');
  }
  const isPrefetch = Boolean(options?.prefetch);
  if (!isPrefetch) {
    void markSessionActive(name, sid).catch(() => {});
  }

  const runningNow = isSessionRunning(name, sid);
  if (!runningNow) {
    const cached = getCachedSessionDetail(name, sid);
    if (cached) {
      return {
        ...cached,
        redactionMap: collectSessionRedactionMap(cached.session, cached.messages),
      };
    }
  }

  const inflightKey = `${isPrefetch ? 'prefetch:' : ''}${detailCacheKey(name, sid)}`;
  const inflight = !runningNow ? sessionDetailInflight.get(inflightKey) : null;
  if (inflight) return inflight;

  const epoch = getBackendEpoch(name);
  const task = (async () => {
    const session = await readStoredSession(name, sid);
    if (session) {
      let freshSession = session;
      let skipCache = false;
      if (name === 'codex') {
        if (isPrefetch) {
          const preview = await previewCodexSessionReadOnly(session);
          freshSession = preview.session;
          skipCache = preview.needsSync;
        } else {
          freshSession = await syncCodexSessionStandalone(session);
        }
      }
      if (!isPrefetch) {
        scheduleTitleForSession(name, sid);
      }
      const [titleState, autoEntry] = await Promise.all([
        getSessionTitleState(name, sid),
        getAutoArchiveEntry(name, sid),
      ]);
      const normalizedMessages = (freshSession.messages || []).map(normalizeMessage);
      const summary = sessionSummary(name, freshSession);
      const result = {
        backend: name,
        session: {
          ...summary,
          title: titleState?.title || summary.title,
          titleSource: titleState?.source || '',
          autoArchived: Boolean(autoEntry),
          redactionPlaceholders: Array.isArray(freshSession.redactionPlaceholders)
            ? freshSession.redactionPlaceholders
            : undefined,
        },
        messages: normalizedMessages,
      };
      if (!isPrefetch && !skipCache) {
        setCachedSessionDetail(name, sid, result, epoch);
      }
      return {
        ...result,
        redactionMap: collectSessionRedactionMap(freshSession, normalizedMessages),
      };
    }

    const nativeDetail = await readNativeHistoryDetail(name, sid);
    if (!nativeDetail) {
      throw new HttpError(404, '会话不存在');
    }
    if (!isPrefetch) {
      scheduleTitleForSession(name, sid);
    }
    const [titleState, autoEntry] = await Promise.all([
      getSessionTitleState(name, sid),
      getAutoArchiveEntry(name, sid),
    ]);
    const normalizedNativeMessages = (nativeDetail.messages || []).map(normalizeMessage);
    const result = {
      backend: name,
      session: {
        id: String(nativeDetail.id),
        backend: name,
        title: titleState?.title || String(nativeDetail.title || '历史对话'),
        titleSource: titleState?.source || '',
        model: String(nativeDetail.model || ''),
        effort: String(nativeDetail.effort || ''),
        updatedAt: nativeDetail.updatedAt || new Date().toISOString(),
        messageCount: normalizedNativeMessages.length,
        running: isSessionRunning(name, nativeDetail.id),
        source: nativeDetail.source || 'cli',
        autoArchived: Boolean(autoEntry),
      },
      messages: normalizedNativeMessages,
    };
    if (!isPrefetch) {
      setCachedSessionDetail(name, sid, result, epoch);
    }
    return {
      ...result,
      redactionMap: collectSessionRedactionMap(null, normalizedNativeMessages),
    };
  })().finally(() => {
    if (sessionDetailInflight.get(inflightKey) === task) {
      sessionDetailInflight.delete(inflightKey);
    }
  });

  if (!runningNow) {
    sessionDetailInflight.set(inflightKey, task);
  }
  return task;
}

// Caller MUST already hold withSessionLock(`${name}:${sid}`).
// Performs in-memory Codex merge without re-acquiring the session lock or writing to disk.
async function materializeSessionInLock(name, sid) {
  const existing = await readStoredSession(name, sid);
  if (existing) {
    if (name === 'codex' && existing.cliSessionId && !isSessionRunning('codex', existing.id)) {
      try {
        const nativeDetail = await readNativeHistoryDetail('codex', existing.cliSessionId);
        if (shouldAttemptCodexSync(existing, nativeDetail)) {
          const merged = mergeNativeCodexSession(existing, nativeDetail);
          return { session: merged.session, dirty: merged.changed, existedLocally: true, nativeDetail };
        }
        return { session: existing, dirty: false, existedLocally: true, nativeDetail };
      } catch {}
    }
    return { session: existing, dirty: false, existedLocally: true };
  }

  const nativeDetail = await readNativeHistoryDetail(name, sid);
  if (!nativeDetail) return null;

  const now = new Date().toISOString();
  const normalizedMessages = (nativeDetail.messages || []).map(normalizeMessage);
  const materialized = {
    id: String(nativeDetail.id),
    backend: name,
    title: String(nativeDetail.title || '历史对话').slice(0, 80),
    model: String(nativeDetail.model || ''),
    effort: String(nativeDetail.effort || ''),
    cliSessionId: String(nativeDetail.cliSessionId || nativeDetail.id),
    cwd: String(nativeDetail.cwd || WORKSPACE_DIR),
    createdAt: nativeDetail.updatedAt || now,
    updatedAt: nativeDetail.updatedAt || now,
    messages: normalizedMessages,
    nativeSync:
      name === 'codex'
        ? {
            updatedAt: String(nativeDetail.updatedAt || now),
            messageCount: normalizedMessages.length,
            lastNativeId: normalizedMessages.at(-1)?.nativeId || '',
            syncedAt: now,
          }
        : undefined,
  };

  return { session: materialized, dirty: true, existedLocally: false, nativeDetail };
}

function convertKnownBusinessError(err) {
  if (err instanceof HttpError) return err;
  if (err instanceof RunnerError) {
    return new HttpError(err.status, err.message, { code: err.code });
  }
  return err;
}

export async function createSession(name, payload = {}) {
  backendOf(name);
  let defaultModel = '';
  let defaultEffort = '';
  try {
    const m = await getModels(name);
    defaultModel = m.defaultModel || '';
    defaultEffort = m.defaultEffort || '';
  } catch {}

  let sessionCwd = WORKSPACE_DIR;
  if (payload?.cwd !== undefined && payload?.cwd !== null && payload?.cwd !== '') {
    if (typeof payload.cwd !== 'string') {
      throw new HttpError(400, '会话工作目录必须是字符串');
    }
    const rawCwd = payload.cwd.trim();
    if (rawCwd) {
      const wsReal = await fs.realpath(WORKSPACE_DIR).catch(() => path.resolve(WORKSPACE_DIR));
      const expanded = rawCwd.startsWith('~/') || rawCwd === '~'
        ? path.join(process.env.HOME || '/root', rawCwd.slice(1))
        : rawCwd;
      const candidate = path.isAbsolute(expanded) ? path.resolve(expanded) : path.resolve(wsReal, expanded);
      let targetReal;
      let stat;
      try {
        targetReal = await fs.realpath(candidate);
        stat = await fs.stat(targetReal);
      } catch {
        throw new HttpError(400, `会话工作目录不存在或无法访问：${rawCwd}`);
      }
      if (!stat.isDirectory()) {
        throw new HttpError(400, `会话工作路径不是目录：${rawCwd}`);
      }
      sessionCwd = targetReal;
    }
  }

  const created = await createStoredSession(name, {
    title: payload?.title || '新对话',
    model: payload?.model || defaultModel,
    effort: payload?.effort || defaultEffort,
    cwd: sessionCwd,
    hiddenInList: payload?.hiddenInList === true,
    collabTaskId: typeof payload?.collabTaskId === 'string' ? payload.collabTaskId.trim().slice(0, 64) : '',
  });
  invalidateBackendCaches(name, created.id);
  return {
    backend: name,
    session: sessionSummary(name, created),
  };
}

export async function updateSession(name, sid, payload = {}) {
  backendOf(name);
  if (!isValidSessionId(sid)) throw new HttpError(400, '非法的会话 ID');
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
    throw new HttpError(400, '请求体必须是 JSON 对象');
  }

  const hasTitle = typeof payload.title === 'string' && Boolean(payload.title.trim());
  const hasModel = typeof payload.model === 'string' && Boolean(payload.model.trim());
  const hasEffort = typeof payload.effort === 'string' && Boolean(payload.effort.trim());
  const hasFieldUpdate = hasTitle || hasModel || hasEffort;
  const hasArchiveUpdate = typeof payload.archived === 'boolean';

  if (!hasFieldUpdate && !hasArchiveUpdate) {
    throw new HttpError(400, '没有需要更新的字段');
  }

  if (hasArchiveUpdate) {
    const existing = await readStoredSession(name, sid) || await readNativeHistoryDetail(name, sid);
    if (!existing) throw new HttpError(404, '会话不存在');
    if (payload.archived) {
      const activity = existing.updatedAt || existing.last_activity_at || existing.ended_at || existing.started_at || '';
      await setAutoArchived(name, sid, {
        lastActivityAt: activity,
        reason: 'manual',
      });
    } else {
      await clearAutoArchived(name, sid);
    }

    // Fast path: archiving/restoring a native history session must NOT materialize its full transcript to disk.
    if (!hasFieldUpdate) {
      invalidateBackendCaches(name, sid);
      const [titleState, autoEntry] = await Promise.all([
        getSessionTitleState(name, sid),
        getAutoArchiveEntry(name, sid),
      ]);
      const baseSummary = existing.messages && !existing.source
        ? sessionSummary(name, existing)
        : {
            id: String(existing.id),
            backend: name,
            title: String(existing.title || '历史对话'),
            model: String(existing.model || ''),
            effort: String(existing.effort || ''),
            updatedAt: existing.updatedAt || new Date().toISOString(),
            messageCount: Array.isArray(existing.messages) ? existing.messages.length : Number(existing.messageCount || 0),
            running: isSessionRunning(name, existing.id),
            source: existing.source || 'cli',
          };
      return {
        backend: name,
        session: {
          ...baseSummary,
          ...(titleState ? { title: titleState.title, titleSource: titleState.source } : {}),
          autoArchived: Boolean(autoEntry),
        },
      };
    }
  }

  let changed = false;
  const updated = await withSessionLock(`${name}:${sid}`, async () => {
    const materialized = await materializeSessionInLock(name, sid);
    if (!materialized) return null;
    const s = materialized.session;
    if (hasTitle) {
      s.title = payload.title.trim().slice(0, 80);
      changed = true;
    }
    if (hasModel) {
      s.model = payload.model.trim().slice(0, 120);
      changed = true;
    }
    if (hasEffort) {
      s.effort = payload.effort.trim().slice(0, 40);
      changed = true;
    }
    if (changed || materialized.dirty) {
      if (changed) {
        s.updatedAt = new Date().toISOString();
        const revision = crypto.randomUUID();
        s.fieldRevisions = {
          ...s.fieldRevisions,
          ...(hasTitle ? { title: revision } : {}),
          ...(hasModel ? { model: revision } : {}),
          ...(hasEffort ? { effort: revision } : {}),
        };
      }
      await atomicWriteJson(sessionFilePath(name, sid), s);
    }
    return s;
  });

  if (!updated) throw new HttpError(404, '会话不存在');
  if (hasTitle) {
    await setManualSessionTitle(name, sid, payload.title);
  }
  invalidateBackendCaches(name, sid);
  const titleState = await getSessionTitleState(name, sid);
  return {
    backend: name,
    session: {
      ...sessionSummary(name, updated),
      ...(titleState ? { title: titleState.title, titleSource: titleState.source } : {}),
      autoArchived: Boolean(await getAutoArchiveEntry(name, sid)),
    },
  };
}

// Automatic cleanup must never stop runs or hide native history.
export async function discardEmptySession(name, sid, updatedAt) {
  backendOf(name);
  if (!isValidSessionId(sid) || !updatedAt) throw new HttpError(400, '缺少会话标识或更新时间');
  const deleted = await deleteStoredSession(name, sid, {
    onlyIf: async (s) => {
      if (s?.backend !== name || s.id !== sid || s.updatedAt !== updatedAt ||
          s.title !== '新对话' || !Array.isArray(s.messages) || s.messages.length ||
          managedThreadIds(s).length || isSessionRunning(name, sid)) return false;
      if (await getAutoArchiveEntry(name, sid)) return false;
      const title = await getSessionTitleState(name, sid);
      return !title?.title && !isSessionRunning(name, sid);
    },
  });
  if (deleted) invalidateBackendCaches(name, sid);
  return { backend: name, id: sid, deleted };
}

export async function deleteSession(name, sid) {
  backendOf(name);
  if (!isValidSessionId(sid)) throw new HttpError(400, '非法的会话 ID');
  cancelSessionTitle(name, sid);
  const activeCliId = getDetachedActiveRun(name,sid)?.state?.cliSessionId || '';
  await stopDetachedRun(name, sid, { deleted: true }).catch(() => {});
  const localRecord = await readStoredSession(name, sid);
  const existed = await deleteStoredSession(name, sid, name === 'pi' ? {
    onlyIf: async () => {
      await refreshDetachedCompletion(name, sid);
      if (isSessionRunning(name, sid)) {
        throw new HttpError(409, 'Pi 正在停止，请在任务结束后重试删除', { code: 'SESSION_STOPPING' });
      }
      await getDriver(name).removeSession(sid);
      return true;
    },
  } : {});
  const cliIdsToHide = new Set([...managedThreadIds(localRecord), activeCliId].filter(Boolean));
  for (const cid of cliIdsToHide) {
    await hideNativeHistorySession(name, cid);
  }
  if (!existed) {
    const nativeDetail = await readNativeHistoryDetail(name, sid);
    if (!nativeDetail) throw new HttpError(404, '会话不存在');
    await hideNativeHistorySession(name, sid);
  }
  await Promise.all([
    deleteAutoArchived(name, sid).catch(() => {}),
    deleteSessionTitle(name, sid).catch(() => {}),
  ]);
  invalidateBackendCaches(name, sid);
  return { backend: name, deleted: true, id: String(sid) };
}

export async function uploadFile(name, rawFilename, buffer) {
  backendOf(name);
  if (!buffer || !buffer.length) throw new HttpError(400, '不能上传空文件');
  if (buffer.length > MAX_UPLOAD_BYTES) throw new HttpError(413, '单文件不能超过 25MB');

  const safeName = sanitizeFilename(rawFilename);
  const mime = guessMime(safeName);
  const isImage = INLINE_IMAGE_MIMES.has(mime.split(';')[0].trim().toLowerCase());
  validateImageAttachment(name, isImage);
  await fs.mkdir(ONE_UI_UPLOAD_DIR, { recursive: true });
  const uid = crypto.randomBytes(3).toString('hex');
  const finalName = `${timestampPrefix()}_${uid}_${safeName}`;
  const dest = path.join(ONE_UI_UPLOAD_DIR, finalName);
  const tmp = path.join(ONE_UI_UPLOAD_DIR, `.tmp_${uid}_${safeName}`);

  try {
    await fs.writeFile(tmp, buffer);
    await fs.rename(tmp, dest);
  } catch (err) {
    await fs.unlink(tmp).catch(() => {});
    throw new HttpError(500, `保存上传文件失败：${err?.message || '写入错误'}`);
  }

  return {
    backend: name,
    name: safeName,
    path: dest,
    size: buffer.length,
    mime,
    is_image: isImage,
  };
}

async function verifyUploadedAttachment(a) {
  if (!a || typeof a !== 'object') return null;
  const rawPath = String(a.path || '').trim();
  if (!rawPath) return null;
  let realUploadRoot;
  let realFile;
  let stat;
  try {
    realUploadRoot = await fs.realpath(ONE_UI_UPLOAD_DIR);
    realFile = await fs.realpath(rawPath);
    stat = await fs.stat(realFile);
  } catch {
    throw new HttpError(400, '附件文件不存在或已失效，请重新上传');
  }
  if (!stat.isFile()) {
    throw new HttpError(400, '附件必须是普通文件');
  }
  if (realFile !== realUploadRoot && !realFile.startsWith(realUploadRoot + path.sep)) {
    throw new HttpError(403, '仅允许发送通过本面板上传的附件');
  }
  const name = sanitizeFilename(a.name || path.basename(realFile));
  const mime = guessMime(realFile);
  const baseMime = mime.split(';')[0].trim().toLowerCase();
  return {
    name,
    path: realFile,
    size: stat.size,
    mime,
    is_image: INLINE_IMAGE_MIMES.has(baseMime),
  };
}

export async function verifyMessageAttachments(name, input) {
  const rawAtts = Array.isArray(input) ? input : [];
  const attachments = [];
  for (const item of rawAtts) {
    const verified = await verifyUploadedAttachment(item);
    if (verified) {
      validateImageAttachment(name, verified.is_image);
      attachments.push(verified);
    }
  }
  return attachments;
}

function planCodexFork(session, nativeDetail, requestedModel, confirmation) {
  const source = nativeDetail?.modelProvider ||
    (session.codexRoute?.threadId === session.cliSessionId ? session.codexRoute.provider : '');
  const destination = splitCodexModel(requestedModel).provider;
  if (!source && destination) {
    throw new HttpError(409, '无法核对原 Codex 线程的服务商。请刷新原生历史，或新建会话后选择模型。', {
      code: 'CODEX_UNKNOWN_SOURCE',
    });
  }
  if (!destination || source === destination) return false;
  const key = `${session.cliSessionId}:${source}:${destination}`;
  if (confirmation !== key) {
    throw new HttpError(409,
      `将从 ${source} 切换到 ${destination}。Codex 会创建新分支，并将当前对话的有效上下文（可能含附件和工具输出）发送给 ${destination}。原线程保留，是否继续？`,
      { codexSwitch: key });
  }
  return true;
}

export function recordedSendReceipt(name, sid, stored, clientMessageId) {
  if (!clientMessageId) return null;
  const previous = stored?.messages.find(message => message.clientMessageId === clientMessageId);
  if (!previous || previous.dispatchStatus === 'not_sent') return null;
  if (previous.dispatchStatus !== 'accepted') {
    throw new HttpError(409, '这条消息的送达状态待确认', { code: 'SEND_PENDING' });
  }
  return { accepted: true, sessionId: sid, backend: name, clientMessageId, replayed: true,
    ...(previous.runId ? { runId: previous.runId } : {}) };
}

export async function sendMessage(name, sid, payload = {}, { signal } = {}) {
  backendOf(name);
  if (!isValidSessionId(sid)) throw new HttpError(400, '非法的会话 ID');
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
    throw new HttpError(400, '请求体必须是 JSON 对象');
  }

  const clientMessageId = payload.clientMessageId;
  if (clientMessageId !== undefined &&
      (typeof clientMessageId !== 'string' || !/^[A-Za-z0-9_-]{8,80}$/.test(clientMessageId))) {
    throw new HttpError(400, '非法的消息标识');
  }
  if (clientMessageId) {
    let existing = await readStoredSession(name, sid);
    if (await reconcilePendingReceipt(name, sid, existing?.messages.find(message => message.clientMessageId === clientMessageId))) {
      existing = await readStoredSession(name, sid);
    }
    const receipt = recordedSendReceipt(name, sid, existing, clientMessageId);
    if (receipt) return receipt;
  }
  signal?.throwIfAborted();

  const rawText = String(payload.text || '').trim();
  const attachments = await verifyMessageAttachments(name, payload.attachments);

  if (!rawText && !attachments.length) {
    throw new HttpError(400, '消息和附件不能同时为空');
  }

  const rawInputText = rawText || '请查看我上传的附件。';
  let model = typeof payload.model === 'string' && payload.model.trim() ? payload.model.trim() : '';
  let effort = typeof payload.effort === 'string' && payload.effort.trim() ? payload.effort.trim() : '';

  const userMsg = {
    id: `msg-${crypto.randomBytes(6).toString('hex')}`,
    role: 'user',
    clientMessageId,
    dispatchStatus: clientMessageId ? 'pending' : undefined,
    content: rawInputText,
    attachments: attachments.length ? attachments : undefined,
    createdAt: new Date().toISOString(),
  };

  let reserved = null;
  let prevSnapshot = null;
  let sentSnapshot = null;
  let receipt = null;
  let existedLocallyBefore = true;
  let session = null;
  let agySelection;
  let agyTransport;
  let expectResume = false;
  let cliText = rawInputText;
  let redactionResult = null;

  // Atomically verify/materialize session, reserve run slot, and persist user message in one lock.
  try {
    await withSessionLock(`${name}:${sid}`, async () => {
      const existingLocal = await readStoredSession(name, sid);
      signal?.throwIfAborted();
      receipt = recordedSendReceipt(name, sid, existingLocal, clientMessageId);
      if (receipt) return;
      await refreshDetachedCompletion(name, sid);
      const candidateCliId = existingLocal?.cliSessionId || (name === 'codex' ? sid : '');
      if (name === 'codex' && candidateCliId && !isSessionRunning(name, sid)) {
        await assertCodexThreadAvailable(candidateCliId);
      }

      const materialized = await materializeSessionInLock(name, sid);
      if (!materialized) throw new HttpError(404, '会话不存在');
      const existing = materialized.session;
      existedLocallyBefore = materialized.existedLocally;

      if (name === 'codex' && existing.cliSessionId && existing.cliSessionId !== candidateCliId) {
        await assertCodexThreadAvailable(existing.cliSessionId);
      }

      if (!Array.isArray(existing.messages)) {
        throw new HttpError(500, '会话消息数据结构异常');
      }

      const continuedCodex = name === 'codex' && Boolean(existing.cliSessionId);
      const native = materialized.nativeDetail;
      if (continuedCodex && native?.modelProvider && native.model &&
          splitCodexModel(existing.model).provider !== native.modelProvider) {
        existing.model = native.model;
        existing.effort = native.effort || existing.effort;
      }
      const fork = continuedCodex && planCodexFork(existing, native, model, payload.codexSwitch);
      let resumeWithoutOverride = false;
      if (continuedCodex && !fork) {
        const source = native?.modelProvider ||
          (existing.codexRoute?.threadId === existing.cliSessionId ? existing.codexRoute.provider : '');
        const slug = splitCodexModel(model || existing.model).model;
        if (source && slug) model = source + '/' + slug;
        else if (!source) {
          resumeWithoutOverride = true;
          model = '';
          effort = '';
        }
      }

      if (name === 'agy') {
        const prior = { model:existing.model, effort:existing.effort, agyTransport:existing.agyTransport,
          cliSessionId:existing.cliSessionId };
        agyTransport = await rpc(name,'transport',prior);
        agySelection = await rpc(name,'select',{ session:prior, model, effort, catalog:await fetchNativeModels(name) });
        ({ model, effort } = agySelection);
        // Older native imports used the native ID and saved the default directory.
        if (materialized.existedLocally && existing.cliSessionId === existing.id &&
            (!existing.cwd || existing.cwd === WORKSPACE_DIR)) {
          const nativeCwd = readAgyNativeWorkspace(existing.cliSessionId);
          if (nativeCwd) existing.cwd = nativeCwd;
        }
      }

      const validateSelection = getDriver(name).validateSelection;
      if (validateSelection) {
        ({ model, effort } = await validateSelection({
          session: existing, model, effort, attachments, getModels: () => getModels(name),
        }));
      }

      if (name === 'pi') {
        const catalog = await getModels(name);
        if (!catalog.models.length) throw new HttpError(503, PI_LOGIN_REQUIRED, { code: 'PI_LOGIN_REQUIRED' });
        expectResume = existing.messages.some((message) => message?.role === 'assistant' &&
          (message.status === 'ok' || (!message.status && Boolean(String(message.content || '').trim()))));
      }

      // Review before reserving a worker or writing this turn.
      if (isSessionRunning(name, sid)) {
        throw new HttpError(409, '该会话正在执行中，请等待完成或先点击停止', { code: 'SESSION_BUSY' });
      }
      const sendRules = await rulesForSend(rawInputText, {
        maskAll: payload.maskReviewCandidates === true,
        scope: { backend: name, sid, clientMessageId },
        exceptions: payload.reviewExceptions,
      });
      signal?.throwIfAborted();
      reserved = await reserveDetachedSlot(name, sid, {
            session: existing, model, effort, userMessageId: clientMessageId ? userMsg.id : '',
          });
      try {
        signal?.throwIfAborted();
        prevSnapshot = {
          title: existing.title,
          model: existing.model,
          effort: existing.effort,
          cwd: existingLocal?.cwd,
          agyTransport: existing.agyTransport,
          updatedAt: existing.updatedAt,
          fieldRevisions: existing.fieldRevisions || {},
          redactionPlaceholders: Array.isArray(existing.redactionPlaceholders)
            ? [...existing.redactionPlaceholders]
            : undefined,
        };

        // One-shot immutable input redaction (zero bytes modified when no rules match).
        redactionResult = redactTextForSend(rawInputText, {
          rules: sendRules,
          backend: name,
          sid,
          knownPlaceholders: existing.redactionPlaceholders || [],
        });
        userMsg.content = redactionResult.displayText;
        cliText = redactionResult.cliText;
        if (redactionResult.allPlaceholders.length) {
          existing.redactionPlaceholders = [
            ...new Set([...(existing.redactionPlaceholders || []), ...redactionResult.allPlaceholders]),
          ];
        }

        if (name === 'agy') {
          existing.model = model;
          existing.effort = effort;
          if (agyTransport === 'acp') existing.agyTransport = agyTransport;
        } else if (!continuedCodex) {
          if (model) existing.model = model;
          if (effort) existing.effort = effort;
        }
        if (fork) userMsg.localOnly = true;
        if ((!existing.title || existing.title === '新对话') && userMsg.content) {
          existing.title = stripVaultPromptNote(userMsg.content).replace(/\s+/g, ' ').slice(0, 42);
        }
        if (clientMessageId) {
          existing.messages = existing.messages.filter((message) =>
            message.clientMessageId !== clientMessageId || message.dispatchStatus !== 'not_sent');
          userMsg.runId = reserved.runId;
        }
        existing.messages.push(userMsg);
        existing.updatedAt = new Date().toISOString();
        sentSnapshot = existing;

        await atomicWriteJson(sessionFilePath(name, sid), existing);
        session = fork ? { ...existing, codexForkMessageId: userMsg.id } : existing;
        if (name === 'agy') session = { ...session, agyTransport };
        if (resumeWithoutOverride) session = { ...session, model: '', effort: '', codexInheritRoute: true };
      } catch (err) {
        if (reserved?.detached) {
          await releaseDetachedSlot(reserved).catch(() => {});
        }
        reserved = null;
        throw err;
      }
    });
  } catch (err) {
    throw convertKnownBusinessError(signal?.aborted ? signal.reason : err);
  }

  if (receipt) return receipt;

  let accepted;
  try {
    accepted = await launchDetachedRun({
          reservation: reserved,
          signal,
          bin: reserved.bin,
          backend: name,
          session,
          text: cliText,
          attachments,
          model: model || session.model,
          effort: effort || session.effort,
          prevModel: prevSnapshot.model,
          prevEffort: prevSnapshot.effort,
          agySelection,
          expectResume,
          userMessageId: clientMessageId ? userMsg.id : '',
        });
  } catch (err) {
    if (err?.code === 'SEND_PENDING') {
      invalidateBackendCaches(name, sid);
      throw convertKnownBusinessError(err);
    }
    // Persist non-delivery before rolling back the message so a restart can reconcile it.
    if (reserved?.detached) await releaseDetachedSlot(reserved).catch(() => {});
    try {
      const removed = !existedLocallyBefore && await deleteStoredSession(name, sid, {
        onlyIf: (current) => JSON.stringify(current) === JSON.stringify(sentSnapshot),
      });
      if (!removed) await mutateStoredSession(name, sid, (s) => {
        const ownMessage = s.messages.find((message) => message.id === userMsg.id);
        if (!ownMessage || ownMessage.dispatchStatus === 'accepted') return;
        s.messages = s.messages.filter((message) => message.id !== userMsg.id);
        for (const key of ['title', 'model', 'effort', 'cwd']) {
          if (s[key] === sentSnapshot[key] && s.fieldRevisions?.[key] === prevSnapshot.fieldRevisions[key]) {
            s[key] = prevSnapshot[key];
          }
        }
        if (name === 'agy' && !s.cliSessionId && s.agyTransport === sentSnapshot.agyTransport) {
          if (prevSnapshot.agyTransport) s.agyTransport = prevSnapshot.agyTransport;
          else delete s.agyTransport;
        }
        if (s.updatedAt === sentSnapshot.updatedAt) s.updatedAt = prevSnapshot.updatedAt;
        if (JSON.stringify(s.redactionPlaceholders) === JSON.stringify(sentSnapshot.redactionPlaceholders)) {
          s.redactionPlaceholders = prevSnapshot.redactionPlaceholders;
        }
      }, { touchUpdatedAt: false });
    } catch (rollbackError) {
      console.error('[one-ui] rollback of unsent message failed:', rollbackError?.code || rollbackError?.name);
    } finally {
      invalidateBackendCaches(name, sid);
    }
    throw convertKnownBusinessError(signal?.aborted ? signal.reason : err);
  }

  if (clientMessageId) {
    await mutateStoredSession(name, sid, (s) => {
      const request = s.messages.find((message) => message.id === userMsg.id);
      if (request?.dispatchStatus === 'pending') request.dispatchStatus = 'accepted';
    }, { touchUpdatedAt: false }).catch((err) => {
      console.error('[one-ui] persistence of message acknowledgement failed:', err?.code || err?.name);
    });
  }
  // Only accepted messages restore an archived session.
  await Promise.all([
    clearAutoArchived(name, sid).catch(() => {}),
    markSessionActive(name, sid).catch(() => {}),
  ]);
  invalidateBackendCaches(name, sid);
  scheduleTitleForSession(name, sid, { newTurn: true });
  return {
    ...accepted,
    clientMessageId,
    ...(redactionResult?.changed ? {
      redaction: {
        count: redactionResult.allPlaceholders.length,
        displayText: redactionResult.displayText,
        map: redactionResult.map,
      },
    } : {}),
  };
}

export async function respondToQuestion(name, sid, payload = {}) {
  backendOf(name);
  if (!isValidSessionId(sid)) throw new HttpError(400, '非法的会话 ID');
  const questionId = String(payload?.questionId || '').trim();
  if (!questionId) throw new HttpError(400, '缺少 questionId');
  const messageId = String(payload?.messageId || '').trim();
  const values = payload?.values && typeof payload.values === 'object' && !Array.isArray(payload.values)
    ? payload.values
    : {};
  const text = typeof payload?.text === 'string' ? payload.text.trim() : '';
  if (!text && !Object.keys(values).length) {
    throw new HttpError(400, '回答内容不能为空');
  }

  if (payload.mode === 'history' ? name !== 'codex' : !['codex', 'agy', 'opencode', 'pi'].includes(name)) {
    throw new HttpError(409, '当前后端不支持交互式回答');
  }
  if (payload.mode !== 'history') {
    const cmd = { action: 'respond_request', questionId, values, text };
    const sent = await sendDetachedRunCommand(name, sid, cmd);
    if (!sent) throw new HttpError(409, '未确认回答送达，请刷新会话核对问题状态');
    // Only the worker knows the original isSecret flags. It owns live answer persistence.
    return { ok: true, backend: name, sessionId: sid, questionId, dispatchedLive: true, persisted: false };
  }

  if (!messageId) throw new HttpError(400, '缺少历史消息 ID');
  await withSessionLock(`${name}:${sid}`, async () => {
    const s = await readStoredSession(name, sid);
    const message = s?.messages?.find(m => m.id === messageId && m.role === 'assistant');
    const group = message?.questions?.find(g => g.id === questionId);
    if (!group || group.mode !== 'async' || group.status !== 'pending' || hasSecretQuestion(group)) {
      throw new HttpError(409, '问题已失效或不支持历史回答');
    }
    group.answer = buildQuestionAnswerRecord(group, { values, text });
    group.status = 'answered';
    s.contentRevision = crypto.randomUUID();
    await atomicWriteJson(sessionFilePath(name, sid), s);
  });
  invalidateBackendCaches(name, sid);
  return { ok: true, backend: name, sessionId: sid, questionId, dispatchedLive: false, persisted: true };
}

export async function steerSession(name, sid, payload = {}) {
  backendOf(name);
  if (!isValidSessionId(sid)) throw new HttpError(400, '非法的会话 ID');
  const text = typeof payload?.text === 'string' ? payload.text.trim() : '';
  const attachments = Array.isArray(payload?.attachments) ? payload.attachments : [];
  const questionId = typeof payload?.questionId === 'string' ? payload.questionId.trim() : '';
  const values = payload?.values && typeof payload.values === 'object' && !Array.isArray(payload.values)
    ? payload.values
    : {};
  if (!text && !attachments.length) throw new HttpError(400, '插话内容不能为空');

  if (!['codex', 'pi'].includes(name)) {
    throw new HttpError(409, '当前 ' + BACKENDS[name].label + ' 接入不支持运行中插话，可使用排队执行。');
  }
  const verified = [];
  for (const item of attachments) {
    const attachment = await verifyUploadedAttachment(item);
    if (attachment) verified.push(attachment);
  }
  if (!text && !verified.length) throw new HttpError(400, '插话内容不能为空');
  const active = getDetachedActiveRun(name, sid);
  if (!active) throw new HttpError(409, '该会话当前没有可插话的任务');
  const stored = await readStoredSession(name, sid);
  const placeholders = new Set(stored?.redactionPlaceholders || []);
  const protectedFields = new Map();
  async function redact(field) {
    if (!field) return { cliText: field, displayText: field };
    if (protectedFields.has(field)) return protectedFields.get(field);
    const rules = await rulesForSend(field);
    const result = redactTextForSend(field, {
      rules, backend: name, sid, knownPlaceholders: [...placeholders],
    });
    for (const token of result.allPlaceholders) placeholders.add(token);
    protectedFields.set(field, result);
    return result;
  }

  const safeText = await redact(text);
  const safeValues = {};
  if (questionId) {
    const normalized = normalizeQuestionAnswer({ values })?.values || {};
    for (const [key, choices] of Object.entries(normalized).slice(0, 12)) {
      safeValues[key] = [];
      for (const choice of choices) safeValues[key].push((await redact(choice)).displayText);
    }
  }
  if (placeholders.size > (stored?.redactionPlaceholders?.length || 0)) {
    await mutateStoredSession(name, sid, session => {
      session.redactionPlaceholders = [...new Set([...(session.redactionPlaceholders || []), ...placeholders])];
    }, { touchUpdatedAt: false });
  }
  const cmd = { action: 'steer', text: safeText.cliText, attachments: verified,
    ...(questionId ? { questionId, values: safeValues, answerText: safeText.displayText } : {}) };
  const dispatched = await sendDetachedRunCommand(name, sid, cmd, { expectedRunId: active.runId });
  if (!dispatched) {
    throw new HttpError(409, '未确认插话送达，请刷新当前任务后核对');
  }
  return { ok: true, backend: name, sessionId: sid, steered: true };
}

export async function stopSession(name, sid) {
  backendOf(name);
  if (!isValidSessionId(sid)) throw new HttpError(400, '非法的会话 ID');
  const stopped = await stopDetachedRun(name, sid, { deleted:false });
  invalidateBackendCaches(name, sid);
  return { backend: name, stopped: Boolean(stopped) };
}

export async function getUsage(name, refresh = false) {
  backendOf(name);
  return fetchNativeUsage(name, refresh);
}

export function subscribeSessionEvents(name, sid, onEvent) {
  backendOf(name);
  return subscribeDetachedSessionEvents(name, sid, onEvent);
}

export async function cleanupOldUploads(maxAgeDays = UPLOAD_TTL_DAYS) {
  const daysNum = Number(maxAgeDays);
  const safeDays = Number.isFinite(daysNum) && daysNum >= 1 ? daysNum : 30;
  const cutoffMs = Date.now() - safeDays * 24 * 60 * 60 * 1000;
  const tmpCutoffMs = Date.now() - 60 * 60 * 1000;

  let entries;
  try {
    entries = await fs.readdir(ONE_UI_UPLOAD_DIR, { withFileTypes: true });
  } catch (err) {
    if (err?.code !== 'ENOENT') {
      console.warn('[one-ui] upload cleanup readdir error:', err?.message || err);
    }
    return { scanned: 0, removed: 0 };
  }

  let scanned = 0;
  let removed = 0;
  for (const ent of entries) {
    if (!ent.isFile()) continue;
    scanned++;
    const full = path.join(ONE_UI_UPLOAD_DIR, ent.name);
    try {
      const st = await fs.stat(full);
      const isStaleTmp = ent.name.startsWith('.tmp_') && st.mtimeMs < tmpCutoffMs;
      const isExpired = !ent.name.startsWith('.tmp_') && st.mtimeMs < cutoffMs;
      if (isStaleTmp || isExpired) {
        await fs.unlink(full);
        removed++;
      }
    } catch (err) {
      if (err?.code !== 'ENOENT') {
        console.warn('[one-ui] upload cleanup file error:', ent.name, err?.message || err);
      }
    }
  }
  return { scanned, removed };
}

export async function handoffConversation(payload = {}) {
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
    throw new HttpError(400, '请求体必须是 JSON 对象');
  }
  const fromBackend = String(payload.fromBackend || '');
  const toBackend = String(payload.toBackend || '');
  const fromSessionId = String(payload.fromSessionId || '').trim();
  const parsedCount = Number(payload.recentCount ?? 6);
  const recentCount = Number.isFinite(parsedCount)
    ? Math.max(1, Math.min(20, Math.trunc(parsedCount)))
    : 6;
  const note = String(payload.note || '').trim().slice(0, 4000);
  const autoSend = payload.autoSend === true;

  const fromMeta = backendOf(fromBackend);
  const toMeta = backendOf(toBackend);
  if (fromBackend === toBackend) {
    throw new HttpError(400, '目标智能体不能与当前智能体相同');
  }
  if (!fromSessionId) {
    throw new HttpError(400, '缺少源会话 ID');
  }

  const detail = await getSessionDetail(fromBackend, fromSessionId);
  const sourceTitle = detail.session?.title || '未命名会话';
  const allMsgs = (detail.messages || []).filter(
    (m) => m.role === 'user' || m.role === 'assistant'
  );
  const slice = allMsgs.slice(-recentCount);

  const sections = [];
  sections.push('【跨智能体上下文转交（以下历史记录仅供参考上下文）】');
  sections.push(`来源智能体：${fromMeta.label}（会话：${sourceTitle}）`);
  if (note) {
    sections.push(`\n用户转交说明：\n${note}`);
  }
  if (slice.length) {
    const transcript = slice
      .map((m, idx) => {
        const speaker = m.role === 'user' ? '用户' : fromMeta.label;
        const body = String(m.content || '').trim();
        const clipped = body.length > 2200 ? `${body.slice(0, 2200)}\n...(已截断)` : body;
        const attLines =
          Array.isArray(m.attachments) && m.attachments.length
            ? `\n[附件: ${m.attachments.map((a) => a.name).join(', ')}]`
            : '';
        return `[${idx + 1}] ${speaker}：\n${clipped}${attLines}`;
      })
      .join('\n\n---\n\n');
    sections.push(`\n最近 ${slice.length} 条上下文记录：\n${transcript}`);
  }
  sections.push('\n请基于以上参考上下文继续协助用户处理接下来的任务。');
  const prompt = sections.join('\n');

  const targetTitle = `[接力·${fromMeta.label}] ${sourceTitle}`.slice(0, 60);
  const created = await createSession(toBackend, {
    title: targetTitle,
    model: payload.targetModel || '',
    effort: payload.targetEffort || '',
  });

  const newSid = String(created.session?.id || '').trim();
  if (!newSid) {
    throw new HttpError(502, `目标智能体 ${toMeta.label} 创建会话未返回有效 ID`);
  }

  let sent = false;
  let sendError = '';
  if (autoSend) {
    try {
      await sendMessage(toBackend, newSid, {
        text: prompt,
        model: payload.targetModel || created.session.model || '',
        effort: payload.targetEffort || created.session.effort || '',
      });
      sent = true;
    } catch (err) {
      sendError = err?.message || '自动发送失败';
    }
  }

  return {
    ok: true,
    fromBackend,
    toBackend,
    toLabel: toMeta.label,
    session: created.session,
    autoSend,
    sent,
    sendError: sendError || undefined,
    prompt,
  };
}
