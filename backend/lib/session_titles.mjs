import fs from 'node:fs/promises';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';

const ROOT_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const TITLE_FILE = path.join(ROOT_DIR, 'data', 'session_titles.json');

let cache = null;
let loadPromise = null;
let writeQueue = Promise.resolve();

function keyOf(backend, sessionId) {
  return `${String(backend)}:${String(sessionId)}`;
}

function emptyRegistry() {
  return { version: 1, sessions: {} };
}

function cloneRegistry(reg) {
  const sessions = {};
  for (const [k, v] of Object.entries(reg.sessions || {})) {
    sessions[k] = { ...v };
  }
  return { version: 1, sessions };
}

function normalize(raw) {
  const source = raw && typeof raw === 'object' ? raw.sessions : null;
  const sessions = {};
  if (source && typeof source === 'object' && !Array.isArray(source)) {
    for (const [, item] of Object.entries(source)) {
      if (!item || typeof item !== 'object' || !item.backend || !item.sessionId || !item.title) continue;
      sessions[keyOf(item.backend, item.sessionId)] = {
        backend: String(item.backend),
        sessionId: String(item.sessionId),
        title: String(item.title).trim().slice(0, 80),
        source: item.source === 'manual' ? 'manual' : 'auto',
        generatedAt: String(item.generatedAt || ''),
      };
    }
  }
  return { version: 1, sessions };
}

async function loadRegistryStrict() {
  if (cache) return cache;
  if (!loadPromise) {
    loadPromise = (async () => {
      try {
        const raw = JSON.parse(await fs.readFile(TITLE_FILE, 'utf8'));
        if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
          throw new Error('Invalid session title registry root');
        }
        if (Object.hasOwn(raw, 'sessions') && (!raw.sessions || typeof raw.sessions !== 'object' || Array.isArray(raw.sessions))) {
          throw new Error('Invalid session title registry field: sessions');
        }
        const parsed = normalize(raw);
        cache = parsed;
        return parsed;
      } catch (err) {
        if (err?.code === 'ENOENT') {
          const empty = emptyRegistry();
          cache = empty;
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
    console.warn('[one-ui] session title registry unreadable (preserving file on disk):', err?.message || err);
    return emptyRegistry();
  }
}

async function writeRegistryAtomic(registry) {
  await fs.mkdir(path.dirname(TITLE_FILE), { recursive: true });
  const tmp = `${TITLE_FILE}.${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp`;
  try {
    await fs.writeFile(tmp, `${JSON.stringify(registry, null, 2)}\n`, 'utf8');
    await fs.rename(tmp, TITLE_FILE);
  } catch (err) {
    await fs.unlink(tmp).catch(() => {});
    throw err;
  }
}

export function queuePersist(persistFn = async () => {
  const reg = await loadRegistryStrict();
  await writeRegistryAtomic(reg);
}) {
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
    cache = draft;
    return outcome.result;
  });
}

export function getSessionTitleFile() {
  return TITLE_FILE;
}

export async function getSessionTitleState(backend, sessionId) {
  const registry = await readRegistrySafe();
  const entry = registry.sessions[keyOf(backend, sessionId)];
  return entry ? { ...entry } : null;
}

export async function setAutoSessionTitle(backend, sessionId, title) {
  const clean = String(title || '').replace(/\s+/g, ' ').trim().slice(0, 80);
  if (!clean) return null;
  return mutateRegistry((registry) => {
    const key = keyOf(backend, sessionId);
    const previous = registry.sessions[key];
    if (previous?.source === 'manual') {
      return { changed: false, result: { ...previous } };
    }
    const next = {
      backend: String(backend),
      sessionId: String(sessionId),
      title: clean,
      source: 'auto',
      generatedAt: new Date().toISOString(),
    };
    registry.sessions[key] = next;
    return { changed: true, result: { ...next } };
  });
}

export async function setManualSessionTitle(backend, sessionId, title) {
  const clean = String(title || '').replace(/\s+/g, ' ').trim().slice(0, 80);
  if (!clean) return null;
  return mutateRegistry((registry) => {
    const key = keyOf(backend, sessionId);
    const next = {
      backend: String(backend),
      sessionId: String(sessionId),
      title: clean,
      source: 'manual',
      generatedAt: new Date().toISOString(),
    };
    registry.sessions[key] = next;
    return { changed: true, result: { ...next } };
  });
}

export async function deleteSessionTitle(backend, sessionId) {
  return mutateRegistry((registry) => {
    const key = keyOf(backend, sessionId);
    if (!registry.sessions[key]) {
      return { changed: false, result: false };
    }
    delete registry.sessions[key];
    return { changed: true, result: true };
  });
}

export async function hasGeneratedSessionTitle(backend, sessionId) {
  return Boolean(await getSessionTitleState(backend, sessionId));
}
