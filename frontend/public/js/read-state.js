import { parseSessionTimeMs, sessionCacheKey } from './utils.js';

const pending = {};
let baselineAt = Date.now();
let readAt = {};
let revision = '';
let syncing = false;
let onChange = () => {};

export function onReadStateChange(handler) { onChange = handler; }

// Native history summaries lack replyAt. For managed sessions, an explicit
// empty replyAt means the last message isn't an assistant response.
export function replyTime(session) {
  return parseSessionTimeMs(session?.replyAt ?? session?.updatedAt);
}

export function hasUnreadReply(backend, session) {
  const key = sessionCacheKey(backend, session.id);
  return replyTime(session) > Math.max(baselineAt, readAt[key] || 0, pending[key] || 0);
}

export function markSessionRead(backend, session) {
  if (document.hidden || !backend || !session?.id || session.running) return;
  if (session.replyAt !== undefined && session.messages?.at(-1)?.role !== 'assistant') return;
  const stamp = replyTime(session);
  const key = sessionCacheKey(backend, session.id);
  if (stamp <= Math.max(readAt[key] || 0, pending[key] || 0)) return;
  pending[key] = stamp; // acknowledge only the reply actually rendered, never the device clock
  void syncReadState();
}

// The existing 2.5 s task poll carries a cheap revision. Fetch a full snapshot
// only after a change or a reconnect with unacknowledged local reads.
export async function syncReadState(remoteRevision) {
  if (syncing) return;
  const batch = Object.entries(pending).slice(0, 1000);
  const write = batch.length;
  if (!write && (revision && (!remoteRevision || remoteRevision === revision))) return;
  syncing = true;
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 4500);
  try {
    const response = await fetch('/api/read-state', {
      method: write ? 'PATCH' : 'GET',
      headers: { 'X-Requested-With': 'one-ui', 'Content-Type': 'application/json' },
      body: write ? JSON.stringify({ readAt: Object.fromEntries(batch) }) : undefined,
      signal: controller.signal,
    });
    if (!response.ok) throw new Error('已读同步失败');
    const data = await response.json();
    if (!data?.revision || !Number.isSafeInteger(data.baselineAt) || !data.readAt) throw new Error('已读状态无效');
    revision = data.revision;
    baselineAt = data.baselineAt;
    readAt = data.readAt;
    // Newer replies may have been opened while this request was in flight.
    for (const [key, stamp] of batch) if (pending[key] === stamp) delete pending[key];
    } catch {
    // Offline, restarting, or old server: preserve pending reads until the next task poll.
    return;
  } finally {
    clearTimeout(timeout);
    syncing = false;
  }
  if (Object.keys(pending).length) void syncReadState();
  onChange();
}
