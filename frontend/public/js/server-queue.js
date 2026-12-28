import { api } from './api.js';
import { toast } from './diagnostics.js';
import { renderQueuedBubbles } from './messages.js';
import { state } from './state.js';
import { savePendingSend } from './storage.js';
import { sessionCacheKey } from './utils.js';
import { syncSessionState } from './sse.js';

const revisions = new Map();
const requests = new Map();
const endpoint = (b, id) => `/api/${b}/sessions/${encodeURIComponent(id)}/queue`;
const active = (b, id) => state.backend === b && state.current?.id === id;

function serial(key, fn) {
  const job = (requests.get(key) || Promise.resolve()).catch(() => {}).then(fn);
  requests.set(key, job);
  return job.finally(() => { if (requests.get(key) === job) requests.delete(key); });
}

function applyQueue(backend, sid, snapshot, operation) {
  const key = sessionCacheKey(backend, sid);
  const previous = state.queuedMessagesBySession.get(key) || [];
  const old = new Map(previous.map(item => [item.id, item]));
  const ids = new Set(snapshot.items.map(item => item.id));
  const queued = snapshot.items.map((item, index) => {
    const existing = old.get(item.id);
    if (existing?.queueRequest) savePendingSend(item.id);
    return {
      ...item, serverQueued: true, status: item.checkReceipt ? 'unconfirmed' : 'queued',
      paused: snapshot.paused, first: index === 0,
      draftText: item.editing && existing?.editing ? existing.draftText : undefined,
    };
  });
  const local = previous.filter(item => !item.serverQueued && !ids.has(item.id) &&
    !(item.queueRequest && item.id === operation?.id));
  const next = [...queued, ...local];
  if (next.length) state.queuedMessagesBySession.set(key, next);
  else state.queuedMessagesBySession.delete(key);
  revisions.set(key, snapshot.revision);
  if (!active(backend, sid)) return;
  renderQueuedBubbles(operation?.action === 'edit');
  // When the server promotes a bubble, reconcile its persisted user message and
  // attach to the new turn even if the old stream missed its final frame.
  if (previous.some(item => (item.serverQueued || (item.queueRequest && operation?.id === item.id)) && !ids.has(item.id) &&
      !(operation?.action === 'remove' && operation.id === item.id) &&
      !state.current.messages.some(m => m.clientMessageId === item.id))) {
    void syncSessionState(backend, sid, state.navToken, state.runToken, true, { background: true });
  }
}

// Only refresh this session when opening it or when the existing task poll reports a change.
export function refreshServerQueue(backend, sid, revision) {
  if (!backend || !sid) return;
  const key = sessionCacheKey(backend, sid);
  if (requests.has(key) || (revision && revisions.get(key) === revision)) return;
  void serial(key, async () => {
    const snapshot = await api(endpoint(backend, sid), { signal: AbortSignal.timeout(8000) });
    applyQueue(backend, sid, snapshot);
  }).catch(() => revisions.delete(key));
}

export function queueOnServer(backend, sid, item) {
  const key = sessionCacheKey(backend, sid);
  const id = item.clientMessageId || item.id;
  const pending = { ...item, id, clientMessageId: id, key, queueRequest: true, status: 'saving' };
  const list = state.queuedMessagesBySession.get(key) || [];
  state.queuedMessagesBySession.set(key, [...list.filter(i => i.id !== id), pending]);
  savePendingSend(id, pending);
  if (active(backend, sid)) renderQueuedBubbles(true);
  return changeServerQueue(backend, sid, pending, 'add');
}

export function changeServerQueue(backend, sid, item, action, rawText) {
  const key = sessionCacheKey(backend, sid);
  const { id, version } = item;
  const operation = action === 'add' ? { ...item, action }
    : item.queueRequest && action === 'remove' ? { action, id, version: 1, unconfirmed: true }
    : { action, id, version, rawText };
  return serial(key, async () => {
    const post = async payload => {
      const body = JSON.stringify(payload);
      return api(endpoint(backend, sid), {
        method: 'POST', body, keepalive: body.length < 14000, signal: AbortSignal.timeout(20000),
      });
    };
    try {
      let snapshot;
      try {
        snapshot = await post(operation);
      } catch (error) {
        if (action !== 'send' || !active(backend, sid) ||
            (!error.codexSwitch && error.code !== 'CODEX_UNKNOWN_SOURCE')) throw error;
        const inherit = error.code === 'CODEX_UNKNOWN_SOURCE';
        if (!window.confirm(error.message + (inherit ? '\n是否沿用原线程设置？' : ''))) return;
        snapshot = await post({ ...operation, codexSwitch: error.codexSwitch, inherit });
      }
      if (action === 'add' || item.queueRequest) savePendingSend(id);
      applyQueue(backend, sid, snapshot, operation);
      if (action === 'save-edit' && active(backend, sid)) toast('排队消息已更新', 'ok');
    } catch (err) {
      revisions.delete(key);
      if (action === 'add') {
        const list = state.queuedMessagesBySession.get(key) || [];
        state.queuedMessagesBySession.set(key, list.map(i => i.id === id && i.queueRequest
          ? { ...i, status: 'unconfirmed' } : i));
      }
      if (active(backend, sid)) {
        renderQueuedBubbles(false);
        toast((action === 'add' ? '入队未确认：' : '队列操作失败：') + err.message, 'error');
      }
      try {
        applyQueue(backend, sid, await api(endpoint(backend, sid), { signal: AbortSignal.timeout(6000) }));
      } catch { /* Keep pending input and retry reconciliation on the next task poll. */ }
    }
  });
}
