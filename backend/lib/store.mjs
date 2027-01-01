import fs from 'node:fs/promises';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { withFileLock } from './file_lock.mjs';
import { getWorkspaceDir } from './config.mjs';
import { mapWithConcurrency, setLruCache } from './utils.mjs';

const ROOT_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
export const SESSIONS_ROOT = path.join(ROOT_DIR, 'data', 'sessions');
const SESSION_LOCKS_DIR = path.join(SESSIONS_ROOT, '.locks');

const VALID_ID_RE = /^[A-Za-z0-9_-]{1,80}$/;
const summaryCache = new Map(); // filePath -> { mtimeMs, size, summary }
const SUMMARY_CACHE_MAX = 2000;
const LIST_READ_CONCURRENCY = 16;

// Only a persisted assistant reply advances the unread cursor. A user send,
// a new chat or a metadata-only edit must not generate an unread badge.
export function replyTimestamp(session) {
  const last = Array.isArray(session.messages) ? session.messages.at(-1) : null;
  return last?.role === 'assistant' ? (last.createdAt || session.updatedAt || '') : '';
}

function buildStoredSummary(raw) {
  const messages = Array.isArray(raw.messages) ? raw.messages : [];
  let firstUserContent = '';
  for (const m of messages) {
    if (m?.role === 'user' && typeof m.content === 'string' && m.content.trim()) {
      firstUserContent = m.content;
      break;
    }
  }
  return {
    id: String(raw.id),
    backend: String(raw.backend || ''),
    title: String(raw.title || '新对话'),
    model: String(raw.model || ''),
    effort: String(raw.effort || ''),
    cliSessionId: raw.cliSessionId ? String(raw.cliSessionId) : '',
    codexBranchIds: Array.isArray(raw.codexBranchIds) ? raw.codexBranchIds : [],
    cwd: String(raw.cwd || ''),
    createdAt: raw.createdAt || '',
    updatedAt: raw.updatedAt || raw.createdAt || '',
    replyAt: replyTimestamp(raw),
    contentRevision: raw.contentRevision || undefined,
    messageCount: messages.length,
    firstUserContent,
    ...(raw.hiddenInList === true ? { hiddenInList: true } : {}),
    ...(raw.collabTaskId ? { collabTaskId: String(raw.collabTaskId) } : {}),
  };
}

function sessionLockPath(key) {
  const safe = String(key || 'default').replace(/[^A-Za-z0-9._-]/g, '_').slice(0, 120);
  return path.join(SESSION_LOCKS_DIR, `${safe}.lock`);
}

export async function withSessionLock(key, fn) {
  return withFileLock(sessionLockPath(key), fn);
}

export function isValidSessionId(sid) {
  return typeof sid === 'string' && VALID_ID_RE.test(sid);
}

function backendDir(backend) {
  return path.join(SESSIONS_ROOT, backend);
}

export function sessionFilePath(backend, sid) {
  if (!isValidSessionId(sid)) {
    throw new Error('非法的会话 ID');
  }
  return path.join(backendDir(backend), `${sid}.json`);
}

function sessionFile(backend, sid) {
  return sessionFilePath(backend, sid);
}

export async function atomicWriteJson(filePath, obj) {
  await fs.mkdir(path.dirname(filePath), { recursive: true, mode: 0o700 });
  const tmp = `${filePath}.${crypto.randomBytes(4).toString('hex')}.tmp`;
  try {
    await fs.writeFile(tmp, JSON.stringify(obj, null, 2), { encoding: 'utf8', mode: 0o600 });
    await fs.rename(tmp, filePath);
    summaryCache.delete(filePath);
  } catch (err) {
    await fs.unlink(tmp).catch(() => {});
    throw err;
  }
}

export async function listStoredSessionSummaries(backend) {
  const dir = backendDir(backend);
  let entries;
  try {
    entries = await fs.readdir(dir, { withFileTypes: true });
  } catch (err) {
    if (err?.code === 'ENOENT') return [];
    throw err;
  }

  const files = [];
  for (const ent of entries) {
    if (!ent.isFile() || !ent.name.endsWith('.json')) continue;
    files.push(path.join(dir, ent.name));
  }

  const fileSet = new Set(files);
  const dirPrefix = dir + path.sep;
  for (const cachedPath of summaryCache.keys()) {
    if (cachedPath.startsWith(dirPrefix) && !fileSet.has(cachedPath)) {
      summaryCache.delete(cachedPath);
    }
  }

  const loaded = await mapWithConcurrency(files, LIST_READ_CONCURRENCY, async (full) => {
    try {
      const st = await fs.stat(full);
      const cached = summaryCache.get(full);
      if (cached && cached.mtimeMs === st.mtimeMs && cached.size === st.size) {
        return cached.summary;
      }
      const raw = JSON.parse(await fs.readFile(full, 'utf8'));
      if (raw && typeof raw === 'object' && raw.id) {
        const summary = buildStoredSummary(raw);
        setLruCache(summaryCache, full, { mtimeMs: st.mtimeMs, size: st.size, summary }, SUMMARY_CACHE_MAX);
        return summary;
      }
    } catch {}
    return null;
  });

  const sessions = loaded.filter(Boolean);
  sessions.sort((a, b) => {
    const ta = Date.parse(a.updatedAt || a.createdAt || 0) || 0;
    const tb = Date.parse(b.updatedAt || b.createdAt || 0) || 0;
    return tb - ta;
  });
  return sessions;
}

export async function listStoredSessions(backend) {
  const dir = backendDir(backend);
  let entries;
  try {
    entries = await fs.readdir(dir, { withFileTypes: true });
  } catch (err) {
    if (err?.code === 'ENOENT') return [];
    throw err;
  }

  const files = [];
  for (const ent of entries) {
    if (!ent.isFile() || !ent.name.endsWith('.json')) continue;
    files.push(path.join(dir, ent.name));
  }

  const loaded = await mapWithConcurrency(files, LIST_READ_CONCURRENCY, async (full) => {
    try {
      const raw = JSON.parse(await fs.readFile(full, 'utf8'));
      if (raw && typeof raw === 'object' && raw.id) {
        return raw;
      }
    } catch {}
    return null;
  });

  const sessions = loaded.filter(Boolean);
  sessions.sort((a, b) => {
    const ta = Date.parse(a.updatedAt || a.createdAt || 0) || 0;
    const tb = Date.parse(b.updatedAt || b.createdAt || 0) || 0;
    return tb - ta;
  });
  return sessions;
}

export async function readStoredSession(backend, sid) {
  if (!isValidSessionId(sid)) return null;
  try {
    const raw = JSON.parse(await fs.readFile(sessionFile(backend, sid), 'utf8'));
    if (!raw || typeof raw !== 'object') return null;
    if (!Array.isArray(raw.messages)) raw.messages = [];
    return raw;
  } catch (err) {
    if (err?.code === 'ENOENT') return null;
    throw err;
  }
}

export async function createStoredSession(backend, fields = {}) {
  const id = crypto.randomBytes(6).toString('hex');
  const now = new Date().toISOString();
  const session = {
    id,
    backend,
    title: String(fields.title || '新对话').trim().slice(0, 80) || '新对话',
    model: String(fields.model || ''),
    effort: String(fields.effort || ''),
    cliSessionId: fields.cliSessionId ? String(fields.cliSessionId) : '',
    cwd: String(fields.cwd || getWorkspaceDir()),
    ...(fields.hiddenInList === true ? { hiddenInList: true } : {}),
    ...(fields.collabTaskId ? { collabTaskId: String(fields.collabTaskId) } : {}),
    createdAt: now,
    updatedAt: now,
    messages: [],
  };
  await atomicWriteJson(sessionFile(backend, id), session);
  return session;
}

export async function mutateStoredSession(backend, sid, updater, options = {}) {
  const touchUpdatedAt = options?.touchUpdatedAt !== false;
  return withSessionLock(`${backend}:${sid}`, async () => {
    const session = await readStoredSession(backend, sid);
    if (!session) return null;
    const result = await updater(session);
    if (touchUpdatedAt) {
      session.updatedAt = new Date().toISOString();
    }
    await atomicWriteJson(sessionFile(backend, sid), session);
    return result === undefined ? session : result;
  });
}

export async function deleteStoredSession(backend, sid, { onlyIf } = {}) {
  return withSessionLock(`${backend}:${sid}`, async () => {
    if (!isValidSessionId(sid)) return false;
    const fp = sessionFile(backend, sid);
    try {
      // Compare and remove under the same lock used to persist new messages.
      // Read the raw file so malformed messages can never be normalized to [].
      if (onlyIf && !await onlyIf(JSON.parse(await fs.readFile(fp, 'utf8')))) return false;
      await fs.unlink(fp);
      summaryCache.delete(fp);
      return true;
    } catch (err) {
      if (err?.code === 'ENOENT') {
        summaryCache.delete(fp);
        return false;
      }
      throw err;
    }
  });
}
