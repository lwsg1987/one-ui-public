import { api } from './api.js';
import { state } from './state.js';
import { sessionCacheKey } from './utils.js';

export function isEmptyNewSession(backend, sid, target) {
  if (!target || target.running) return false;
  if (target.source !== backend || target.cliSessionId) return false;
  if (typeof target.messageCount !== 'number' || target.messageCount !== 0) return false;

  if (state.backend === backend && state.current?.id === sid) {
    if (state.running) return false;
    if (Array.isArray(state.current.messages) && state.current.messages.length > 0) return false;
  }

  const cached = state.sessionDetails.get(sessionCacheKey(backend, sid))?.detail;
  if (cached) {
    if (cached.session?.running || cached.session?.cliSessionId) return false;
    if (Array.isArray(cached.messages) && cached.messages.length > 0) return false;
  }
  return true;
}

const SESSION_DETAIL_CACHE_MAX = 60;
const SESSION_DETAIL_MAX_BYTES = 1_500_000;
const SESSION_DETAIL_TOTAL_BUDGET_BYTES = 20_000_000;
const MAX_CONCURRENT_PREFETCH = 4;

export function sessionsListCacheKey(backend, showArchived = state.showArchived) {
  return `${backend}:${showArchived ? 1 : 0}`;
}

export function nextResourceSeq(key) {
  const next = (state.resourceSeq.get(key) || 0) + 1;
  state.resourceSeq.set(key, next);
  return next;
}

export function isLatestResourceSeq(key, seq) {
  return (state.resourceSeq.get(key) || 0) === seq;
}

export function getSessionEpoch(backend, sid) {
  return state.sessionMutationEpochs.get(sessionCacheKey(backend, sid)) || 0;
}

function bumpSessionEpoch(backend, sid) {
  const key = sessionCacheKey(backend, sid);
  const next = (state.sessionMutationEpochs.get(key) || 0) + 1;
  state.sessionMutationEpochs.set(key, next);
  return next;
}

export function sessionList(backend, archived = state.showArchived) {
  return state.sessionsByBackend.get(sessionsListCacheKey(backend, archived)) || [];
}

export function invalidateSessionCaches(backend, sid) {
  const key = sessionCacheKey(backend, sid);
  bumpSessionEpoch(backend, sid);
  state.sessionDetails.delete(key);
  state.sessionDetailRequests.delete(key);
  for (const archived of [false, true]) {
    nextResourceSeq(`sessions:${sessionsListCacheKey(backend, archived)}`);
  }
}

function estimateDetailBytes(detail) {
  if (!detail || !Array.isArray(detail.messages)) return 0;
  let bytes = 512;
  for (const m of detail.messages) {
    bytes += String(m?.content || '').length * 2 + 160;
    if (Array.isArray(m?.steps)) {
      for (const st of m.steps) {
        bytes += (String(st?.title || '').length + String(st?.detail || '').length) * 2 + 64;
      }
    }
  }
  return bytes;
}

export function getSessionDetailCache(backend, sid) {
  const key = sessionCacheKey(backend, sid);
  const entry = state.sessionDetails.get(key);
  if (!entry) return null;
  // Refresh LRU order on read
  state.sessionDetails.delete(key);
  state.sessionDetails.set(key, entry);
  return entry.detail;
}

export function setSessionDetailCache(backend, sid, detail, { prefetch = false } = {}) {
  if (!detail) return;
  const bytes = estimateDetailBytes(detail) +
    (detail.livePreview ? estimateDetailBytes({ messages: [detail.livePreview.message] }) : 0);
  const key = sessionCacheKey(backend, sid);
  state.sessionDetails.delete(key);
  if (bytes > SESSION_DETAIL_MAX_BYTES) return;
  state.sessionDetails.set(key, { detail, bytes, prefetch });
  let totalBytes = 0;
  for (const item of state.sessionDetails.values()) totalBytes += item.bytes;
  while (
    state.sessionDetails.size > SESSION_DETAIL_CACHE_MAX ||
    (totalBytes > SESSION_DETAIL_TOTAL_BUDGET_BYTES && state.sessionDetails.size > 1)
  ) {
    const oldestKey = state.sessionDetails.keys().next().value;
    if (oldestKey === undefined) break;
    const oldest = state.sessionDetails.get(oldestKey);
    totalBytes -= oldest?.bytes || 0;
    state.sessionDetails.delete(oldestKey);
  }
}

export function findSessionSummary(backend, sid) {
  return sessionList(backend, false).find((session) => session.id === sid) ||
    sessionList(backend, true).find((session) => session.id === sid);
}

export function isSessionDetailFresh(backend, sid, { forOpen = false } = {}) {
  const entry = state.sessionDetails.get(sessionCacheKey(backend, sid));
  if (forOpen && entry?.prefetch) return false;
  const cached = entry?.detail;
  const summary = findSessionSummary(backend, sid);
  if (!cached || !summary || summary.running || cached.session?.running) return false;
  const summaryUpdatedAt = String(summary.updatedAt || '');
  const detailUpdatedAt = String(cached.session?.updatedAt || '');
  return Boolean(summaryUpdatedAt && summaryUpdatedAt === detailUpdatedAt &&
    (summary.contentRevision || '') === (cached.session?.contentRevision || ''));
}

export function sessionDetailDigest(detail) {
  if (!detail) return '';
  const msgs = Array.isArray(detail.messages) ? detail.messages : [];
  const last = msgs[msgs.length - 1];
  const lastText = String(last?.content || '');
  const lastSteps = Array.isArray(last?.steps) ? last.steps : [];
  const lastStepTail = lastSteps.length
    ? `${lastSteps[lastSteps.length - 1]?.title || ''}:${String(lastSteps[lastSteps.length - 1]?.detail || '').slice(-40)}`
    : '';
  return [
    detail.session?.id || '',
    detail.session?.title || '',
    detail.session?.model || '',
    detail.session?.effort || '',
    detail.session?.updatedAt || '',
    detail.session?.contentRevision || '',
    detail.session?.running ? 1 : 0,
    detail.session?.autoArchived ? 1 : 0,
    msgs.length,
    last?.id || '',
    lastText.length,
    lastText.slice(0, 32),
    lastText.slice(-32),
    lastSteps.length,
    lastStepTail,
  ].join('|');
}

export async function fetchSessionDetail(backend, sid, options = {}) {
  const isPrefetch = Boolean(options?.prefetch);
  const key = sessionCacheKey(backend, sid);
  const reqEpoch = getSessionEpoch(backend, sid);
  const existing = state.sessionDetailRequests.get(key);
  // A preview cannot replace an explicit open (activity and native sync).
  if (existing && existing.epoch === reqEpoch && (isPrefetch || !existing.prefetch)) {
    return existing.promise;
  }

  const qs = isPrefetch ? '?prefetch=1' : '';
  const entry = { epoch: reqEpoch, prefetch: isPrefetch, promise: null };
  if (isPrefetch) state.prefetchInflight++;
  entry.promise = api(`/api/${backend}/sessions/${encodeURIComponent(sid)}${qs}`, { signal: AbortSignal.timeout(15000) })
    .then((detail) => {
      if (reqEpoch === getSessionEpoch(backend, sid) && state.sessionDetailRequests.get(key) === entry) {
        setSessionDetailCache(backend, sid, detail, { prefetch: isPrefetch });
      }
      return detail;
    })
    .finally(() => {
      if (isPrefetch) state.prefetchInflight = Math.max(0, state.prefetchInflight - 1);
      if (state.sessionDetailRequests.get(key) === entry) {
        state.sessionDetailRequests.delete(key);
      }
    });
  state.sessionDetailRequests.set(key, entry);
  return entry.promise;
}

export function prefetchSession(sid, backend = state.backend) {
  if (!sid || !backend) return;
  if (state.backend === backend && [state.current?.id, state.loadingSessionId].includes(sid)) return;
  const cached = state.sessionDetails.get(sessionCacheKey(backend, sid))?.detail;
  if (cached?.session?.running || isSessionDetailFresh(backend, sid)) return;
  if (state.prefetchInflight >= MAX_CONCURRENT_PREFETCH) return;
  void fetchSessionDetail(backend, sid, { prefetch: true }).catch(() => {});
}

export function prefetchTopSessions(backend, list, count = 3) {
  const candidates = (Array.isArray(list) ? list : [])
    .filter((s) => s && s.id && !s.running && !isSessionDetailFresh(backend, s.id))
    .slice(0, count);
  candidates.forEach((s, idx) => {
    setTimeout(() => {
      if (state.backend !== backend && idx > 0) return;
      prefetchSession(s.id, backend);
    }, 60 + idx * 90);
  });
}
