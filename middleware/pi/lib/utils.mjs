import fs from 'node:fs/promises';
import fssync from 'node:fs';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
let cachedDatabaseSync = undefined;
let warnedSqliteUnavailable = false;

function getDatabaseSync() {
  if (cachedDatabaseSync !== undefined) return cachedDatabaseSync;
  try {
    ({ DatabaseSync: cachedDatabaseSync } = require('node:sqlite'));
  } catch (err) {
    cachedDatabaseSync = null;
    if (!warnedSqliteUnavailable) {
      warnedSqliteUnavailable = true;
      console.warn(`[one-ui] node:sqlite 不可用，已降级跳过 SQLite 读取: ${err?.message || err}`);
    }
  }
  return cachedDatabaseSync;
}

export async function mapWithConcurrency(items, concurrency, mapper) {
  const list = Array.isArray(items) ? items : Array.from(items || []);
  const results = new Array(list.length);
  if (!list.length) return results;
  let cursor = 0;
  const rawLimit = Number(concurrency);
  const limit = Number.isFinite(rawLimit) ? Math.max(1, Math.floor(rawLimit)) : 1;
  const workerCount = Math.min(limit, list.length);
  const workers = Array.from({ length: workerCount }, async () => {
    while (true) {
      const idx = cursor++;
      if (idx >= list.length) break;
      results[idx] = await mapper(list[idx], idx);
    }
  });
  await Promise.all(workers);
  return results;
}

export function setLruCache(map, key, value, max) {
  map.delete(key);
  map.set(key, value);
  const rawMax = Number(max);
  const limit = Number.isFinite(rawMax) ? Math.max(0, Math.floor(rawMax)) : 0;
  while (map.size > limit) {
    const oldest = map.keys().next();
    if (oldest.done) break;
    map.delete(oldest.value);
  }
}

export function openReadOnlyDb(dbPath, { busyTimeoutMs = 150 } = {}) {
  if (!dbPath || !fssync.existsSync(dbPath)) return null;
  const DatabaseSync = getDatabaseSync();
  if (!DatabaseSync) return null;
  try {
    const db = new DatabaseSync(dbPath, { readOnly: true });
    const rawTimeout = Number(busyTimeoutMs);
    const timeout = Number.isFinite(rawTimeout) ? Math.min(5000, Math.max(0, Math.floor(rawTimeout))) : 150;
    if (timeout > 0) {
      try {
        db.exec(`PRAGMA busy_timeout = ${timeout};`);
      } catch {}
    }
    return db;
  } catch {
    return null;
  }
}

function parseTimestampMs(val) {
  if (val === null || val === undefined || val === '' || val === 0) return null;
  if (typeof val === 'number') {
    if (!Number.isFinite(val)) return null;
    const ms = val > 1e12 ? val : val * 1000;
    const d = new Date(ms);
    return Number.isNaN(d.getTime()) ? null : d.getTime();
  }
  const s = String(val).trim();
  if (!s) return null;
  // Convert SQLite timestamp "2026-12-24 04:01:04(.123)" to ISO; assume UTC when timezone offset is omitted
  let normalized = s.includes('T') ? s : s.replace(' ', 'T');
  if (/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?$/.test(normalized)) {
    normalized += 'Z';
  }
  const d = new Date(normalized);
  return Number.isNaN(d.getTime()) ? null : d.getTime();
}

export function toTimestampMs(val) {
  return parseTimestampMs(val) ?? 0;
}

export function toIsoDate(val) {
  const ms = parseTimestampMs(val);
  return ms === null ? new Date().toISOString() : new Date(ms).toISOString();
}

export function cleanUserPrompt(raw, { fallbackToRaw = true } = {}) {
  let text = String(raw || '').trim();
  const reqMatch = text.match(/<USER_REQUEST>\s*([\s\S]*?)\s*<\/USER_REQUEST>/);
  if (reqMatch) text = reqMatch[1].trim();
  text = text.replace(/\n*【自动召回的历史记忆参考[\s\S]*$/m, '').trim();
  text = text.replace(/\n*（系统提示：当前为独立网页版对话通道[\s\S]*$/m, '').trim();
  text = text.replace(/\n*\[oneUI-vault\][^\n]*$/gm, '').trim();
  return text || (fallbackToRaw ? String(raw || '').trim() : '');
}

export function cleanSessionTitle(raw, { fallback = '会话', maxLength = 56, fallbackToRaw = false } = {}) {
  const oneLine = cleanUserPrompt(raw, { fallbackToRaw }).replace(/\s+/g, ' ').trim();
  if (!oneLine) return fallback;
  const rawLimit = Number(maxLength);
  const limit = Number.isFinite(rawLimit) ? Math.max(1, Math.floor(rawLimit)) : 56;
  return oneLine.length > limit ? `${oneLine.slice(0, limit)}…` : oneLine;
}

const UNSAFE_OBJECT_KEYS = new Set(['__proto__', 'constructor', 'prototype']);
const VALID_ENV_KEY_RE = /^[A-Za-z_][A-Za-z0-9_]*$/;

function parseEnvEntries(txt, { blockedKeys = null } = {}) {
  const entries = [];
  for (const rawLine of String(txt || '').replace(/\r\n?/g, '\n').split('\n')) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#')) continue;
    const eq = line.indexOf('=');
    if (eq <= 0) continue;
    const k = line.slice(0, eq).trim().replace(/^export\s+/, '');
    if (!k || UNSAFE_OBJECT_KEYS.has(k) || !VALID_ENV_KEY_RE.test(k)) continue;
    if (blockedKeys && blockedKeys.has(k.toUpperCase())) continue;
    let v = line.slice(eq + 1).trim();
    if (v.length >= 2 && ((v.startsWith('"') && v.endsWith('"')) || (v.startsWith("'") && v.endsWith("'")))) {
      v = v.slice(1, -1);
    }
    entries.push([k, v]);
  }
  return entries;
}

export async function loadEnvFileMap(filePath, { blockedKeys = null } = {}) {
  const out = Object.create(null);
  if (!filePath) return out;
  try {
    const txt = await fs.readFile(filePath, 'utf8');
    for (const [k, v] of parseEnvEntries(txt, { blockedKeys })) {
      out[k] = v;
    }
  } catch {}
  return out;
}

export async function readEnvKeyFromFile(filePath, keys, opts = {}) {
  if (!filePath || !Array.isArray(keys) || !keys.length) return '';
  const wanted = new Set(keys.filter((k) => typeof k === 'string' && k && !UNSAFE_OBJECT_KEYS.has(k)));
  if (!wanted.size) return '';
  try {
    const txt = await fs.readFile(filePath, 'utf8');
    for (const [k, v] of parseEnvEntries(txt, opts)) {
      if (wanted.has(k) && v) return v;
    }
  } catch {}
  return '';
}

export function splitCodexModel(modelId) {
  const s = String(modelId || '');
  const idx = s.indexOf('/');
  if (idx > 0) {
    return { provider: s.slice(0, idx), model: s.slice(idx + 1) };
  }
  return { provider: '', model: s };
}
