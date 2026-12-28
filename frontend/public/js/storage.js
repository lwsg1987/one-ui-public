import { preferences } from './preferences.js';
import {
  BACKEND_LIST, VALID_BACKENDS, DEFAULT_THEME, THEME_OPTIONS, filterBackends,
} from './config.js';
import { parseSessionTimeMs, sessionCacheKey } from './utils.js';

const STORAGE_BACKEND_KEY = 'oneui:lastBackend';
const STORAGE_SESSIONS_KEY = 'oneui:lastSessionByBackend';
const STORAGE_SIDEBAR_KEY = 'oneui:sidebarCollapsed';
const STORAGE_DEFAULTS_KEY = 'oneui:backendDefaults';
const RECENT_MODELS_KEY = 'oneui:recentModels:v1:';
const MAX_RECENT_MODELS = 5;
const STORAGE_SETTINGS_KEY = 'oneui:settings';
const STORAGE_DRAFTS_KEY = 'oneui:composerDrafts:v1';
const MAX_STORED_DRAFTS = 200;

function loadDraftsMap() {
  try {
    const raw = preferences.getItem(STORAGE_DRAFTS_KEY);
    const parsed = raw ? JSON.parse(raw) : {};
    if (!parsed || typeof parsed !== 'object') return {};
    const clean = {};
    for (const [k, v] of Object.entries(parsed)) {
      if (!k) continue;
      if (typeof v === 'string' && v.trim()) {
        clean[k] = { text: v, updatedAt: Date.now() };
      } else if (v && typeof v === 'object' && typeof v.text === 'string' && v.text.trim()) {
        clean[k] = { text: v.text, updatedAt: Number(v.updatedAt) || Date.now() };
      }
    }
    return clean;
  } catch {
    return {};
  }
}

const composerDrafts = loadDraftsMap();

// A reload may lose the HTTP response. Keep the identifier and original
// request together on the server so a retry can check the existing send.
const PENDING_SENDS_KEY = 'oneui:pendingSends:v1';
const pendingSends = new Map();
try {
  const saved = JSON.parse(preferences.getItem(PENDING_SENDS_KEY) || '[]');
  for (const item of saved) {
    if (item && /^(agy|codex|hermes|pi|opencode):[A-Za-z0-9_-]{1,80}$/.test(item.key) &&
        /^[A-Za-z0-9_-]{8,80}$/.test(item.id) && typeof item.text === 'string') {
      pendingSends.set(item.id, { ...item, status: 'unconfirmed' });
    }
  }
} catch {}

export function loadPendingSendQueues() {
  const queues = new Map();
  for (const item of pendingSends.values()) {
    const queue = queues.get(item.key) || [];
    queue.push(item);
    queues.set(item.key, queue);
  }
  return queues;
}

export function savePendingSend(id, item = null) {
  if (item) pendingSends.set(id, { ...item, id });
  else if (!pendingSends.delete(id)) return;
  try {
    preferences.setItem(PENDING_SENDS_KEY, JSON.stringify([...pendingSends.values()]));
  } catch {}
}

let draftTimer = null;

export function flushSessionDrafts() {
  if (draftTimer !== null) persistDraftsMap();
}

function persistDraftsMap() {
  clearTimeout(draftTimer);
  draftTimer = null;
  try {
    const entries = Object.entries(composerDrafts);
    if (entries.length > MAX_STORED_DRAFTS) {
      entries.sort((a, b) => Number(b[1]?.updatedAt || 0) - Number(a[1]?.updatedAt || 0));
      const keep = new Set(entries.slice(0, MAX_STORED_DRAFTS).map(([k]) => k));
      for (const k of Object.keys(composerDrafts)) {
        if (!keep.has(k)) delete composerDrafts[k];
      }
    }
    preferences.setItem(STORAGE_DRAFTS_KEY, JSON.stringify(composerDrafts));
  } catch {}
}

export function getSessionDraft(backend, sid) {
  if (!backend || !sid) return '';
  const item = composerDrafts[sessionCacheKey(backend, sid)];
  return item && typeof item.text === 'string' ? item.text : '';
}

export function hasSessionDraft(backend, sid) {
  if (!backend || !sid) return false;
  const item = composerDrafts[sessionCacheKey(backend, sid)];
  return Boolean(item && typeof item.text === 'string' && item.text.trim().length > 0);
}

export function setSessionDraft(backend, sid, text, { defer = false } = {}) {
  if (!backend || !sid) return false;
  const key = sessionCacheKey(backend, sid);
  const raw = typeof text === 'string' ? text : '';
  const hasContent = raw.trim().length > 0;
  const prev = composerDrafts[key];
  if (!hasContent) {
    if (!(key in composerDrafts)) return false;
    delete composerDrafts[key];
    persistDraftsMap();
    return true;
  }
  if (prev && prev.text === raw) {
    if (!defer) flushSessionDrafts();
    return false;
  }
  composerDrafts[key] = { text: raw, updatedAt: Date.now() };
  // Persist the first edit immediately. Bound the loss window during continuous typing.
  if (defer && prev) draftTimer ??= setTimeout(persistDraftsMap, 250);
  else persistDraftsMap();
  return true;
}

export function clearSessionDraft(backend, sid) {
  return setSessionDraft(backend, sid, '');
}

export function readSettings() {
  const defaults = {
    theme: DEFAULT_THEME,
    agents: Object.fromEntries(BACKEND_LIST.map(([id]) => [id, true])),
    timeZone: '',
    notifySoundEnabled: true,
    notifySound: 'soft-chime',
    shortcuts: 'alt',
  };
  try {
    const raw = preferences.getItem(STORAGE_SETTINGS_KEY);
    const parsed = raw ? JSON.parse(raw) : {};
    const agents = Object.fromEntries(
      BACKEND_LIST.map(([id]) => [id, parsed?.agents?.[id] !== false])
    );
    if (!Object.values(agents).some(Boolean)) {
      agents[BACKEND_LIST[0][0]] = true;
    }
    const theme = THEME_OPTIONS.some(([id]) => id === parsed?.theme) ? parsed.theme : defaults.theme;
    const timeZone = typeof parsed?.timeZone === 'string' ? parsed.timeZone.trim() : '';
    const notifySoundEnabled = parsed?.notifySoundEnabled !== false;
    const notifySound = typeof parsed?.notifySound === 'string' && parsed.notifySound.trim()
      ? parsed.notifySound.trim()
      : defaults.notifySound;
    const shortcuts = ['off', 'alt', 'altShift'].includes(parsed?.shortcuts) ? parsed.shortcuts : 'alt';
    return { theme, agents, timeZone, notifySoundEnabled, notifySound, shortcuts };
  } catch {
    return defaults;
  }
}

export function saveSettings(settings) {
  try {
    preferences.setItem(STORAGE_SETTINGS_KEY, JSON.stringify(settings));
  } catch {}
}

function readStoredSessionsMap() {
  try {
    const raw = preferences.getItem(STORAGE_SESSIONS_KEY);
    const parsed = raw ? JSON.parse(raw) : {};
    return parsed && typeof parsed === 'object' ? parsed : {};
  } catch {
    return {};
  }
}

export function readHashLocation() {
  try {
    const hash = location.hash.replace(/^#\/?/, '').trim();
    if (!hash) return { backend: '', sid: '' };
    const [rawBackend, ...rest] = hash.split('/');
    const backend = VALID_BACKENDS.has(rawBackend) ? rawBackend : '';
    const sid = rest.length ? decodeURIComponent(rest.join('/')) : '';
    return { backend, sid };
  } catch {
    return { backend: '', sid: '' };
  }
}

export function getInitialBackend(settings) {
  const enabled = new Set(filterBackends(settings).map(([id]) => id));
  const fromHash = readHashLocation();
  if (fromHash.backend && enabled.has(fromHash.backend)) return fromHash.backend;
  try {
    const saved = preferences.getItem(STORAGE_BACKEND_KEY);
    if (saved && VALID_BACKENDS.has(saved) && enabled.has(saved)) return saved;
  } catch {}
  return filterBackends(settings)[0][0];
}

export function getRememberedSessionId(backend) {
  const fromHash = readHashLocation();
  if (fromHash.backend === backend && fromHash.sid) return fromHash.sid;
  const map = readStoredSessionsMap();
  return typeof map[backend] === 'string' ? map[backend] : '';
}

export function rememberLocation(backend, sid = '') {
  if (!VALID_BACKENDS.has(backend)) return;
  try {
    preferences.setItem(STORAGE_BACKEND_KEY, backend);
    const map = readStoredSessionsMap();
    if (sid) {
      map[backend] = sid;
    } else {
      delete map[backend];
    }
    preferences.setItem(STORAGE_SESSIONS_KEY, JSON.stringify(map));
  } catch {}
  try {
    if (location.hash) history.replaceState(null, '', location.pathname + location.search);
  } catch {}
}

export function forgetRememberedSession(backend, sid) {
  try {
    const map = readStoredSessionsMap();
    if (map[backend] === sid) {
      delete map[backend];
      preferences.setItem(STORAGE_SESSIONS_KEY, JSON.stringify(map));
    }
  } catch {}
}

function readBackendDefaultsMap() {
  try {
    const raw = preferences.getItem(STORAGE_DEFAULTS_KEY);
    const parsed = raw ? JSON.parse(raw) : {};
    return parsed && typeof parsed === 'object' ? parsed : {};
  } catch {
    return {};
  }
}

export function getBackendDefaults(backend) {
  const map = readBackendDefaultsMap();
  const item = map[backend];
  return item && typeof item === 'object' ? item : {};
}

export function rememberBackendDefaults(backend, patch = {}) {
  if (!VALID_BACKENDS.has(backend)) return;
  try {
    const map = readBackendDefaultsMap();
    map[backend] = {
      ...(map[backend] && typeof map[backend] === 'object' ? map[backend] : {}),
      ...patch,
    };
    preferences.setItem(STORAGE_DEFAULTS_KEY, JSON.stringify(map));
  } catch {}
}

export function getRecentModels(backend, sessions = [], available = null) {
  if (!VALID_BACKENDS.has(backend)) return [];
  const recent = new Map();
  function add(id, effort) {
    if (typeof id !== 'string' || !id || typeof effort !== 'string' || !effort) return;
    if (recent.has(id) || (available && !available.has(id))) return;
    recent.set(id, { id, effort });
  }
  try {
    const items = JSON.parse(preferences.getItem(RECENT_MODELS_KEY + backend));
    if (Array.isArray(items)) {
      for (const item of items.slice(0, MAX_RECENT_MODELS)) add(item?.id, item?.effort);
    }
  } catch {}
  if (recent.size < MAX_RECENT_MODELS && sessions.length) {
    const latest = new Map();
    for (const session of sessions) {
      const { model, effort, replyAt } = session;
      if (session.backend !== backend || !model || !effort || !replyAt || session.running) continue;
      if (recent.has(model) || (available && !available.has(model))) continue;
      const time = parseSessionTimeMs(replyAt);
      if (time > (latest.get(model)?.time || 0)) latest.set(model, { model, effort, time });
    }
    for (const item of [...latest.values()].sort((first, second) => second.time - first.time)) {
      add(item.model, item.effort);
      if (recent.size === MAX_RECENT_MODELS) break;
    }
  }
  return [...recent.values()];
}

export function rememberRecentModel(backend, id, effort) {
  if (!VALID_BACKENDS.has(backend) || !id || !effort) return;
  const recent = getRecentModels(backend).filter((item) => item.id !== id);
  recent.unshift({ id, effort });
  try {
    preferences.setItem(RECENT_MODELS_KEY + backend, JSON.stringify(recent.slice(0, MAX_RECENT_MODELS)));
  } catch {}
}

export function saveSidebarCollapsed(collapsed) {
  try {
    preferences.setItem(STORAGE_SIDEBAR_KEY, collapsed ? '1' : '0');
  } catch {}
}

export function readSidebarCollapsed() {
  try {
    return preferences.getItem(STORAGE_SIDEBAR_KEY) === '1';
  } catch {
    return false;
  }
}
