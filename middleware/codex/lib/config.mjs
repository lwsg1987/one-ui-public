import fs from 'node:fs/promises';
import fssync from 'node:fs';
import crypto from 'node:crypto';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const ROOT_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');
export const HOME_DIR = process.env.HOME || os.homedir() || ROOT_DIR;
export const DEFAULT_LOCAL_CONFIG_PATH = path.join(ROOT_DIR, 'config', 'local.json');
export const DEFAULT_PRICING_CONFIG_PATH = path.join(ROOT_DIR, 'config', 'pricing.json');
export const UI_SETTINGS_FILE = path.join(ROOT_DIR, 'data', 'ui_settings.json');

export function expandUserPath(rawPath, homeDir = HOME_DIR) {
  const s = String(rawPath || '').trim();
  if (!s) return '';
  if (s === '~') return homeDir;
  if (s.startsWith('~/') || s.startsWith('~\\')) {
    return path.join(homeDir, s.slice(2));
  }
  return s;
}

export const CODEX_HOME = expandUserPath(process.env.CODEX_HOME) || path.join(HOME_DIR, '.codex');

function splitPathList(raw, homeDir = HOME_DIR) {
  const items = Array.isArray(raw)
    ? raw
    : typeof raw === 'string'
      ? raw.split(path.delimiter)
      : [];
  const out = [];
  for (const item of items) {
    const expanded = expandUserPath(item, homeDir);
    if (expanded) out.push(expanded);
  }
  return out;
}

export function loadRuntimeConfig(configPath = process.env.ONE_UI_CONFIG || DEFAULT_LOCAL_CONFIG_PATH) {
  const resolved = expandUserPath(configPath);
  if (!resolved || !fssync.existsSync(resolved)) return {};
  try {
    const parsed = JSON.parse(fssync.readFileSync(resolved, 'utf8'));
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {};
  } catch (err) {
    console.warn(`[one-ui] 读取配置文件失败 (${resolved}): ${err?.message || err}`);
    return {};
  }
}

export const runtimeConfig = loadRuntimeConfig();

function loadUiSettingsSync(filePath = UI_SETTINGS_FILE) {
  if (!filePath || !fssync.existsSync(filePath)) return {};
  try {
    const parsed = JSON.parse(fssync.readFileSync(filePath, 'utf8'));
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {};
  } catch (err) {
    console.warn(`[one-ui] 读取界面配置失败 (${filePath}): ${err?.message || err}`);
    return {};
  }
}

let uiSettings = loadUiSettingsSync();
let uiSettingsWriteQueue = Promise.resolve();

export function isValidTimeZone(tz) {
  if (typeof tz !== 'string' || !tz.trim()) return false;
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: tz.trim() });
    return true;
  } catch {
    return false;
  }
}

export function getDefaultTimeZone(env = process.env, cfg = runtimeConfig) {
  const candidates = [
    env?.ONE_UI_TIMEZONE,
    cfg?.timezone,
    env?.TZ,
    (() => {
      try {
        return Intl.DateTimeFormat().resolvedOptions().timeZone;
      } catch {
        return '';
      }
    })(),
    'UTC',
  ];
  for (const candidate of candidates) {
    if (isValidTimeZone(candidate)) return candidate.trim();
  }
  return 'UTC';
}

export function getSavedUiTimeZone() {
  return isValidTimeZone(uiSettings?.timezone) ? uiSettings.timezone.trim() : '';
}

export function getTimeZone(env, cfg) {
  if (env === undefined && cfg === undefined) {
    const saved = getSavedUiTimeZone();
    if (saved) return saved;
    return getDefaultTimeZone(process.env, runtimeConfig);
  }
  return getDefaultTimeZone(env ?? process.env, cfg ?? runtimeConfig);
}

export function getUiTimeZoneSettings() {
  return {
    timeZone: getTimeZone(),
    savedTimeZone: getSavedUiTimeZone(),
    defaultTimeZone: getDefaultTimeZone(),
  };
}

export async function updateUiTimeZone(rawTimeZone, { filePath = UI_SETTINGS_FILE } = {}) {
  if (typeof rawTimeZone !== 'string') {
    const err = new Error('timeZone 必须为字符串');
    err.status = 400;
    throw err;
  }
  const next = rawTimeZone.trim();
  if (next.length > 128 || (next && !isValidTimeZone(next))) {
    const err = new Error(`无效的 IANA 时区标识：${next.slice(0, 60)}`);
    err.status = 400;
    throw err;
  }

  const run = async () => {
    const current = filePath === UI_SETTINGS_FILE
      ? { ...uiSettings }
      : loadUiSettingsSync(filePath);
    if (next) {
      current.timezone = next;
    } else {
      delete current.timezone;
    }
    current.updatedAt = new Date().toISOString();

    await fs.mkdir(path.dirname(filePath), { recursive: true });
    const tmp = `${filePath}.${crypto.randomBytes(4).toString('hex')}.tmp`;
    try {
      await fs.writeFile(tmp, JSON.stringify(current, null, 2), 'utf8');
      await fs.rename(tmp, filePath);
    } catch (err) {
      await fs.unlink(tmp).catch(() => {});
      throw err;
    }

    if (filePath === UI_SETTINGS_FILE) {
      uiSettings = current;
    }

    return {
      timeZone: filePath === UI_SETTINGS_FILE ? getTimeZone() : (next || getDefaultTimeZone()),
      savedTimeZone: next,
      defaultTimeZone: getDefaultTimeZone(),
    };
  };

  const task = uiSettingsWriteQueue.then(run, run);
  uiSettingsWriteQueue = task.catch(() => {});
  return task;
}

export function getBillingTimeZone(env = process.env, cfg = runtimeConfig) {
  const candidates = [
    env?.ONE_UI_BILLING_TIMEZONE,
    cfg?.billingTimezone,
  ];
  for (const candidate of candidates) {
    if (isValidTimeZone(candidate)) return candidate.trim();
  }
  return getTimeZone(env, cfg);
}

function wallClockParts(utcMs, timeZone) {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    hourCycle: 'h23',
  }).formatToParts(new Date(utcMs));
  const map = {};
  for (const p of parts) {
    if (p.type !== 'literal') map[p.type] = Number(p.value);
  }
  return {
    year: map.year,
    month: map.month,
    day: map.day,
    hour: map.hour === 24 ? 0 : map.hour,
    minute: map.minute,
    second: map.second,
  };
}

function dateKeyFromParts(p) {
  return p.year * 10000 + p.month * 100 + p.day;
}

export function dayStartMsInTimeZone(timeZone = getTimeZone(), daysAgo = 0, now = new Date()) {
  const tz = isValidTimeZone(timeZone) ? timeZone.trim() : 'UTC';
  const offsetDays = Number.isFinite(Number(daysAgo)) ? Math.trunc(Number(daysAgo)) : 0;
  const current = wallClockParts(now.getTime(), tz);
  const targetDate = new Date(Date.UTC(current.year, current.month - 1, current.day - offsetDays, 0, 0, 0));
  const targetUtc = targetDate.getTime();
  const targetKey =
    targetDate.getUTCFullYear() * 10000 +
    (targetDate.getUTCMonth() + 1) * 100 +
    targetDate.getUTCDate();

  const wallAsUtc = (ms) => {
    const p = wallClockParts(ms, tz);
    return Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute, p.second);
  };

  // Fast path for normal days & non-midnight DST transitions
  let candidate = targetUtc - (wallAsUtc(targetUtc) - targetUtc);
  candidate = targetUtc - (wallAsUtc(candidate) - candidate);
  const candParts = wallClockParts(candidate, tz);
  if (
    dateKeyFromParts(candParts) === targetKey &&
    candParts.hour === 0 &&
    candParts.minute === 0 &&
    candParts.second === 0 &&
    dateKeyFromParts(wallClockParts(candidate - 1000, tz)) < targetKey
  ) {
    return candidate;
  }

  // Exact fallback for midnight DST gaps (e.g. America/Sao_Paulo 2018-11-04), repeats, or skipped calendar days
  let loSec = Math.floor((targetUtc - 18 * 3600 * 1000) / 1000);
  let hiSec = Math.floor((targetUtc + 18 * 3600 * 1000) / 1000);
  while (loSec < hiSec) {
    const midSec = loSec + Math.floor((hiSec - loSec) / 2);
    if (dateKeyFromParts(wallClockParts(midSec * 1000, tz)) >= targetKey) {
      hiSec = midSec;
    } else {
      loSec = midSec + 1;
    }
  }
  return loSec * 1000;
}

export function getWorkspaceDir(env = process.env, cfg = runtimeConfig) {
  const homeDir = env?.HOME || HOME_DIR;
  const raw = env?.ONE_UI_WORKSPACE || cfg?.workspaceDir || '';
  const expanded = expandUserPath(raw, homeDir);
  return path.resolve(expanded || path.join(homeDir, 'work'));
}

export function getExtraPathDirs(env = process.env, cfg = runtimeConfig) {
  const homeDir = env?.HOME || HOME_DIR;
  const dirs = [
    path.dirname(process.execPath),
    ...splitPathList(env?.ONE_UI_EXTRA_PATH, homeDir),
    ...splitPathList(cfg?.extraPath, homeDir),
  ].filter((d) => d && path.isAbsolute(d));
  return [...new Set(dirs)];
}

export function getCodexEnvFiles(env = process.env, cfg = runtimeConfig) {
  const homeDir = env?.HOME || HOME_DIR;
  if (typeof env?.ONE_UI_CODEX_ENV_FILE === 'string') {
    return [...new Set(splitPathList(env.ONE_UI_CODEX_ENV_FILE, homeDir))];
  }
  if (Array.isArray(cfg?.codex?.envFiles)) {
    return [...new Set(splitPathList(cfg.codex.envFiles, homeDir))];
  }
  const codexHome = expandUserPath(env?.CODEX_HOME, homeDir) || path.join(homeDir, '.codex');
  return [path.join(codexHome, '.env')];
}

export function getTitleApiConfig(env = process.env, cfg = runtimeConfig) {
  const homeDir = env?.HOME || HOME_DIR;
  const baseUrl = String(env?.ONE_UI_TITLE_API_BASE ?? cfg?.titleApi?.baseUrl ?? '')
    .trim()
    .replace(/\/$/, '');
  const model = String(env?.ONE_UI_TITLE_MODEL ?? cfg?.titleApi?.model ?? '').trim();
  let envFiles;
  if (typeof env?.ONE_UI_TITLE_ENV_FILES === 'string') {
    envFiles = [...new Set(splitPathList(env.ONE_UI_TITLE_ENV_FILES, homeDir))];
  } else if (Array.isArray(cfg?.titleApi?.envFiles)) {
    envFiles = [...new Set(splitPathList(cfg.titleApi.envFiles, homeDir))];
  } else {
    envFiles = getCodexEnvFiles(env, cfg);
  }
  return { baseUrl, model, envFiles };
}

export function getPricingConfigPath(env = process.env, cfg = runtimeConfig) {
  const homeDir = env?.HOME || HOME_DIR;
  const raw = env?.ONE_UI_PRICING_CONFIG || cfg?.pricingConfig || DEFAULT_PRICING_CONFIG_PATH;
  const expanded = expandUserPath(raw, homeDir);
  return path.isAbsolute(expanded) ? expanded : path.resolve(ROOT_DIR, expanded);
}
