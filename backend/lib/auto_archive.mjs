import fs from 'node:fs/promises';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';

const ROOT_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const ARCHIVE_FILE = path.join(ROOT_DIR, 'data', 'auto_archived_sessions.json');
export const AUTO_ARCHIVE_MIN_LIMIT = 10;
export const AUTO_ARCHIVE_MAX_LIMIT = 5000;
export const AUTO_ARCHIVE_INTERVAL_MS = 30 * 60 * 1000;
const ACTIVE_HOLD_MS = 60 * 60 * 1000;
const RESTORE_HOLD_MS = 60 * 60 * 1000;
const MAX_ACTIVE_TRACKED = 500;

export function normalizeAutoArchiveLimit(value, fallback = null) {
  const num = Number(value);
  if (!Number.isFinite(num) || !Number.isInteger(num)) return fallback;
  if (num < AUTO_ARCHIVE_MIN_LIMIT || num > AUTO_ARCHIVE_MAX_LIMIT) return fallback;
  return num;
}

export const DEFAULT_AUTO_ARCHIVE_LIMIT = normalizeAutoArchiveLimit(
  process.env.ONE_UI_AUTO_ARCHIVE_LIMIT ?? 200,
  200
);

let registryCache = null;
let loadPromise = null;
let writeQueue = Promise.resolve();
const activeSessions = new Map();
const lastSweepAt = new Map();
const sweepInFlight = new Map();

function keyOf(backend, sessionId) {
  return `${String(backend)}:${String(sessionId)}`;
}

function emptyRegistry() {
  return {
    version: 1,
    config: { maxSessions: DEFAULT_AUTO_ARCHIVE_LIMIT },
    sessions: {},
    restored: {},
  };
}

function cloneRegistry(reg) {
  const sessions = {};
  for (const [k, v] of Object.entries(reg.sessions || {})) {
    sessions[k] = { ...v };
  }
  const restored = {};
  for (const [k, v] of Object.entries(reg.restored || {})) {
    restored[k] = { ...v };
  }
  const maxSessions = normalizeAutoArchiveLimit(reg.config?.maxSessions, DEFAULT_AUTO_ARCHIVE_LIMIT);
  return { version: 1, config: { maxSessions }, sessions, restored };
}

function normalizeRegistry(raw) {
  const source = raw && typeof raw === 'object' ? raw.sessions : null;
  const sessions = {};
  if (source && typeof source === 'object' && !Array.isArray(source)) {
    for (const [, item] of Object.entries(source)) {
      if (!item || typeof item !== 'object' || !item.backend || !item.sessionId) continue;
      sessions[keyOf(item.backend, item.sessionId)] = {
        backend: String(item.backend),
        sessionId: String(item.sessionId),
        archivedAt: String(item.archivedAt || new Date(0).toISOString()),
        lastActivityAt: String(item.lastActivityAt || ''),
        reason: String(item.reason || `overflow-${DEFAULT_AUTO_ARCHIVE_LIMIT}`),
      };
    }
  }
  const rawRestored = raw && typeof raw === 'object' ? raw.restored : null;
  const restored = {};
  if (rawRestored && typeof rawRestored === 'object' && !Array.isArray(rawRestored)) {
    for (const [, item] of Object.entries(rawRestored)) {
      if (!item || typeof item !== 'object' || !item.backend || !item.sessionId || !item.restoredAt) continue;
      restored[keyOf(item.backend, item.sessionId)] = {
        backend: String(item.backend),
        sessionId: String(item.sessionId),
        restoredAt: String(item.restoredAt),
      };
    }
  }
  const rawConfig = raw && typeof raw === 'object' && raw.config && typeof raw.config === 'object' && !Array.isArray(raw.config)
    ? raw.config
    : {};
  const maxSessions = normalizeAutoArchiveLimit(rawConfig.maxSessions, DEFAULT_AUTO_ARCHIVE_LIMIT);
  return { version: 1, config: { maxSessions }, sessions, restored };
}

async function loadRegistryStrict() {
  if (registryCache) return registryCache;
  if (!loadPromise) {
    loadPromise = (async () => {
      try {
        const text = await fs.readFile(ARCHIVE_FILE, 'utf8');
        const raw = JSON.parse(text);
        if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
          throw new Error('Invalid auto archive registry root');
        }
        if (Object.hasOwn(raw, 'sessions') && (!raw.sessions || typeof raw.sessions !== 'object' || Array.isArray(raw.sessions))) {
          throw new Error('Invalid auto archive registry field: sessions');
        }
        if (Object.hasOwn(raw, 'restored') && (!raw.restored || typeof raw.restored !== 'object' || Array.isArray(raw.restored))) {
          throw new Error('Invalid auto archive registry field: restored');
        }
        const parsed = normalizeRegistry(raw);
        registryCache = parsed;
        return parsed;
      } catch (err) {
        if (err?.code === 'ENOENT') {
          const empty = emptyRegistry();
          registryCache = empty;
          return empty;
        }
        throw err;
      } finally {
        loadPromise = null;
      }
    })();
  }
  return loadPromise;
}

async function readRegistrySafe() {
  try {
    return await loadRegistryStrict();
  } catch (err) {
    console.warn('[one-ui] auto archive registry unreadable (preserving file on disk):', err?.message || err);
    return emptyRegistry();
  }
}

async function writeRegistryAtomic(registry) {
  const body = `${JSON.stringify(registry, null, 2)}\n`;
  await fs.mkdir(path.dirname(ARCHIVE_FILE), { recursive: true });
  const tmp = `${ARCHIVE_FILE}.${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp`;
  try {
    await fs.writeFile(tmp, body, 'utf8');
    await fs.rename(tmp, ARCHIVE_FILE);
  } catch (err) {
    await fs.unlink(tmp).catch(() => {});
    throw err;
  }
}

export function queuePersist(persistFn = async () => {
  const reg = await loadRegistryStrict();
  await writeRegistryAtomic(reg);
}) {
  // Isolate failures so a single transient I/O error never poisons subsequent writes.
  const run = writeQueue.catch(() => {}).then(() => persistFn());
  writeQueue = run.catch(() => {});
  return run;
}

function mutateRegistry(mutator) {
  return queuePersist(async () => {
    const current = await loadRegistryStrict();
    const draft = cloneRegistry(current);
    const outcome = mutator(draft);
    if (!outcome?.changed) {
      return outcome?.result;
    }
    await writeRegistryAtomic(draft);
    registryCache = draft;
    return outcome.result;
  });
}

export function getAutoArchiveFile() {
  return ARCHIVE_FILE;
}

export async function getAutoArchiveLimit() {
  const registry = await readRegistrySafe();
  return normalizeAutoArchiveLimit(registry.config?.maxSessions, DEFAULT_AUTO_ARCHIVE_LIMIT);
}

export async function setAutoArchiveLimit(limit) {
  const normalized = normalizeAutoArchiveLimit(limit, null);
  if (normalized === null) {
    throw new Error(`自动归档上限必须是 ${AUTO_ARCHIVE_MIN_LIMIT}–${AUTO_ARCHIVE_MAX_LIMIT} 之间的整数`);
  }
  return mutateRegistry((registry) => {
    const prev = normalizeAutoArchiveLimit(registry.config?.maxSessions, DEFAULT_AUTO_ARCHIVE_LIMIT);
    registry.config = { ...(registry.config || {}), maxSessions: normalized };
    return { changed: prev !== normalized, result: { maxSessions: normalized } };
  });
}

export async function getAutoArchiveSettings() {
  const maxSessions = await getAutoArchiveLimit();
  return {
    enabled: true,
    mode: 'count',
    maxSessions,
    min: AUTO_ARCHIVE_MIN_LIMIT,
    max: AUTO_ARCHIVE_MAX_LIMIT,
    defaultMaxSessions: DEFAULT_AUTO_ARCHIVE_LIMIT,
    intervalMs: AUTO_ARCHIVE_INTERVAL_MS,
  };
}

export async function getAutoArchiveEntry(backend, sessionId) {
  const registry = await readRegistrySafe();
  const entry = registry.sessions[keyOf(backend, sessionId)];
  return entry ? { ...entry } : null;
}

export async function listAutoArchivedForBackend(backend) {
  const registry = await readRegistrySafe();
  const target = String(backend);
  return Object.values(registry.sessions)
    .filter((item) => item.backend === target)
    .map((item) => ({ ...item }));
}

export async function getRestoredAt(backend, sessionId) {
  const registry = await readRegistrySafe();
  return registry.restored[keyOf(backend, sessionId)]?.restoredAt || '';
}

export async function listRestoredForBackend(backend) {
  const registry = await readRegistrySafe();
  const target = String(backend);
  const out = new Map();
  for (const item of Object.values(registry.restored)) {
    if (item.backend === target && item.restoredAt) {
      out.set(item.sessionId, item.restoredAt);
    }
  }
  return out;
}

export async function isAutoArchived(backend, sessionId) {
  return Boolean(await getAutoArchiveEntry(backend, sessionId));
}

export async function setAutoArchived(backend, sessionId, metadata = {}) {
  return mutateRegistry((registry) => {
    const now = new Date().toISOString();
    const key = keyOf(backend, sessionId);
    const previous = registry.sessions[key];
    const limit = normalizeAutoArchiveLimit(registry.config?.maxSessions, DEFAULT_AUTO_ARCHIVE_LIMIT);
    const next = {
      backend: String(backend),
      sessionId: String(sessionId),
      archivedAt: previous?.archivedAt || now,
      lastActivityAt: String(metadata.lastActivityAt || previous?.lastActivityAt || ''),
      reason: String(metadata.reason || previous?.reason || `overflow-${limit}`),
    };
    registry.sessions[key] = next;
    delete registry.restored[key];
    return { changed: true, result: { ...next } };
  });
}

export async function setAutoArchivedBatch(items, options = {}) {
  const list = Array.isArray(items) ? items.filter((it) => it && it.backend && it.sessionId) : [];
  if (!list.length) return [];
  const shouldSkip = typeof options?.shouldSkip === 'function' ? options.shouldSkip : null;
  return mutateRegistry((registry) => {
    const nowMs = Date.now();
    const now = new Date(nowMs).toISOString();
    const restoreHoldCutoff = nowMs - RESTORE_HOLD_MS;
    const limit = normalizeAutoArchiveLimit(registry.config?.maxSessions, DEFAULT_AUTO_ARCHIVE_LIMIT);
    const added = [];
    let changed = false;
    for (const it of list) {
      const key = keyOf(it.backend, it.sessionId);
      if (registry.sessions[key]) continue;
      if (isRecentlyActive(it.backend, it.sessionId, nowMs)) continue;
      const restoredAtMs = Date.parse(String(registry.restored[key]?.restoredAt || ''));
      if (Number.isFinite(restoredAtMs) && restoredAtMs > restoreHoldCutoff) continue;
      if (shouldSkip && shouldSkip(it)) continue;
      const next = {
        backend: String(it.backend),
        sessionId: String(it.sessionId),
        archivedAt: now,
        lastActivityAt: String(it.lastActivityAt || ''),
        reason: String(it.reason || `overflow-${limit}`),
      };
      registry.sessions[key] = next;
      delete registry.restored[key];
      added.push({ ...next });
      changed = true;
    }
    return { changed, result: added };
  });
}

export async function clearAutoArchived(backend, sessionId, options = {}) {
  const recordRestored = options?.recordRestored !== false;
  return mutateRegistry((registry) => {
    const key = keyOf(backend, sessionId);
    const existed = Boolean(registry.sessions[key]);
    if (!existed) {
      return { changed: false, result: false };
    }
    delete registry.sessions[key];
    if (recordRestored) {
      registry.restored[key] = {
        backend: String(backend),
        sessionId: String(sessionId),
        restoredAt: new Date().toISOString(),
      };
    }
    return { changed: true, result: true };
  });
}

export async function deleteAutoArchived(backend, sessionId) {
  return mutateRegistry((registry) => {
    const key = keyOf(backend, sessionId);
    const hadArchive = Boolean(registry.sessions[key]);
    const hadRestored = Boolean(registry.restored[key]);
    if (!hadArchive && !hadRestored) {
      return { changed: false, result: false };
    }
    delete registry.sessions[key];
    delete registry.restored[key];
    return { changed: true, result: hadArchive };
  });
}

function pruneActiveSessions(now = Date.now()) {
  for (const [key, until] of activeSessions.entries()) {
    if (until <= now) activeSessions.delete(key);
  }
  while (activeSessions.size > MAX_ACTIVE_TRACKED) {
    const oldest = activeSessions.keys().next().value;
    if (oldest === undefined) break;
    activeSessions.delete(oldest);
  }
}

export async function markSessionActive(backend, sessionId) {
  const now = Date.now();
  const key = keyOf(backend, sessionId);
  activeSessions.delete(key);
  activeSessions.set(key, now + ACTIVE_HOLD_MS);
  if (activeSessions.size > MAX_ACTIVE_TRACKED) {
    pruneActiveSessions(now);
  }
}

export function isRecentlyActive(backend, sessionId, now = Date.now()) {
  const until = activeSessions.get(keyOf(backend, sessionId)) || 0;
  if (until > now) return true;
  if (until) activeSessions.delete(keyOf(backend, sessionId));
  return false;
}

export async function maybeRunAutoArchiveSweep(scopeKey, sweep, options = {}) {
  const force = Boolean(options?.force);
  const now = Date.now();
  if (!force) {
    const last = lastSweepAt.get(scopeKey) || 0;
    if (now - last < AUTO_ARCHIVE_INTERVAL_MS) return { archived: 0, skipped: true };
    if (sweepInFlight.has(scopeKey)) return sweepInFlight.get(scopeKey);
  } else if (sweepInFlight.has(scopeKey)) {
    try {
      await sweepInFlight.get(scopeKey);
    } catch {}
  }

  lastSweepAt.set(scopeKey, now);
  const task = Promise.resolve()
    .then(async () => {
      const maxSessions = await getAutoArchiveLimit();
      return sweep({
        scopeKey,
        maxSessions,
        isRecentlyActive: (backend, sessionId) => isRecentlyActive(backend, sessionId, now),
      });
    })
    .catch((err) => {
      console.warn(`[one-ui] auto archive sweep skipped (${scopeKey}):`, err?.message || err);
      return { archived: 0, skipped: false, error: err?.message || String(err) };
    })
    .finally(() => {
      if (sweepInFlight.get(scopeKey) === task) {
        sweepInFlight.delete(scopeKey);
      }
    });
  sweepInFlight.set(scopeKey, task);
  return task;
}
