import fs from 'node:fs/promises';
import fssync from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { isProcessAlive, readProcessStartTicks, withFileLock } from './file_lock.mjs';
import { INLINE_PREVIEW_EXTS, TEXT_PREVIEW_EXTS, parseSandboxFile } from './file_types.mjs';
import { isSensitiveFile } from './file_policy.mjs';
import { WORKSPACE_DIR } from './runners.mjs';

const ROOT_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
export const DEFAULT_COLLAB_ROOT = path.join(ROOT_DIR, 'data', 'collab');
export const DEFAULT_DELIVERY_CHANNEL = 'oneui';
export const MAX_REVIEW_SLOTS = 5;
export const MIN_REVIEW_SLOTS = 1;
export const DEFAULT_STEP_TIMEOUT_SEC = 1200;
export const MIN_STEP_TIMEOUT_SEC = 60;
export const MAX_STEP_TIMEOUT_SEC = 3600;
export const DEFAULT_MAX_REWORKS = 1;
export const MAX_ALLOWED_REWORKS = 2;

const MAX_DELIVERABLE_BYTES = 1024 ** 3;
const MAX_DELIVERABLES_PER_TASK = 15;
const VALID_DELIVERY_CHANNELS = new Set(['oneui']);
const VALID_TASK_ID_RE = /^col_[0-9]{8}_[0-9]{6}_[a-f0-9]{6,16}$/;
const SAFE_MD_FILENAME_RE = /^[A-Za-z0-9\u4e00-\u9fa5][A-Za-z0-9\u4e00-\u9fa5._ -]{0,115}\.md$/;
const SAFE_ARTIFACT_NAME_RE = /^[A-Za-z0-9\u4e00-\u9fa5._-]{1,160}\.md$/;
const SAFE_DELIVERABLE_FILENAME_RE = /^[A-Za-z0-9\u4e00-\u9fa5][A-Za-z0-9\u4e00-\u9fa5._ -]{0,140}$/;
const PRIVATE_DELIVERABLE_DIRECTORIES = new Set(['.ssh', '.gnupg', '.gemini', '.codex', '.hermes', '.config']);
const BLOCKED_DELIVERABLE_PREFIXES = [
  '/etc/', '/proc/', '/sys/', '/dev/', '/boot/', '/var/run/',
];

export class CollabStoreError extends Error {
  constructor(status, message, details = undefined) {
    super(message);
    this.name = 'CollabStoreError';
    this.status = status;
    this.details = details;
  }
}

export function isValidCollabTaskId(id) {
  return typeof id === 'string' && VALID_TASK_ID_RE.test(id);
}

export function createCollabTaskId(now = new Date()) {
  const pad = (n) => String(n).padStart(2, '0');
  const d = now instanceof Date ? now : new Date(now);
  const stamp = [
    d.getFullYear(),
    pad(d.getMonth() + 1),
    pad(d.getDate()),
    '_',
    pad(d.getHours()),
    pad(d.getMinutes()),
    pad(d.getSeconds()),
  ].join('');
  return `col_${stamp}_${crypto.randomBytes(4).toString('hex')}`;
}

async function atomicWriteFile(filePath, content, mode = 0o600) {
  await fs.mkdir(path.dirname(filePath), { recursive: true, mode: 0o700 });
  const tmp = `${filePath}.${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp`;
  try {
    await fs.writeFile(tmp, content, { encoding: 'utf8', mode });
    await fs.rename(tmp, filePath);
  } catch (err) {
    await fs.unlink(tmp).catch(() => {});
    throw err;
  }
}

async function atomicWriteJson(filePath, data) {
  await atomicWriteFile(filePath, JSON.stringify(data, null, 2) + '\n', 0o600);
}

function sanitizeAgentSlot(raw, label, validBackends, { defaultId = 'slot', index = null, preserveUnavailable = false } = {}) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new CollabStoreError(400, `${label}配置格式无效`);
  }
  const enabled = raw.enabled !== false;
  const backend = String(raw.backend || '').trim();
  const isKnown = Boolean(backend && (!validBackends || validBackends.has(backend)));
  if (!backend || (!isKnown && !preserveUnavailable)) {
    if (enabled || !preserveUnavailable) {
      throw new CollabStoreError(400, `${label}包含未知或不可用智能体：${backend || '(空)'}`);
    }
  }
  const idRaw = String(raw.id || defaultId).trim();
  const id = /^[A-Za-z0-9_-]{1,48}$/.test(idRaw) ? idRaw : defaultId;
  const model = typeof raw.model === 'string' ? raw.model.trim().slice(0, 200) : '';
  const effort = typeof raw.effort === 'string' ? raw.effort.trim().slice(0, 40) : '';
  return {
    id,
    enabled,
    ...(index !== null ? { priority: index + 1 } : {}),
    backend,
    model,
    effort,
    ...(!isKnown && backend ? { unavailable: true } : {}),
  };
}

export function normalizeStepTimeoutSec(value, fallback = DEFAULT_STEP_TIMEOUT_SEC) {
  if (value === undefined || value === null || value === '') return fallback;
  const n = Number(value);
  if (!Number.isFinite(n)) return fallback;
  return Math.max(MIN_STEP_TIMEOUT_SEC, Math.min(MAX_STEP_TIMEOUT_SEC, Math.round(n)));
}

export function normalizeMaxReworks(value, fallback = DEFAULT_MAX_REWORKS) {
  if (value === undefined || value === null || value === '') return fallback;
  const n = Number(value);
  if (!Number.isFinite(n)) return fallback;
  return Math.max(0, Math.min(MAX_ALLOWED_REWORKS, Math.round(n)));
}

export function normalizeDeliveryChannel(value, fallback = DEFAULT_DELIVERY_CHANNEL) {
  const clean = typeof value === 'string' ? value.trim().toLowerCase() : '';
  return VALID_DELIVERY_CHANNELS.has(clean) ? clean : fallback;
}

export function createCollabStore({
  rootDir = DEFAULT_COLLAB_ROOT,
  workspaceDir = WORKSPACE_DIR,
  validBackends = null,
  sandboxRoot = '',
} = {}) {
  const collabRoot = path.resolve(rootDir);
  const internalDataDir = path.join(ROOT_DIR, 'data');
  const resolvedSandboxRoot = path.resolve(sandboxRoot || process.env.ONE_UI_SANDBOX_DIR || '/mnt/data');
  const tasksRoot = path.join(collabRoot, 'tasks');
  const locksRoot = path.join(collabRoot, '.task-locks');
  const configFile = path.join(collabRoot, 'config.json');
  const configBackupFile = path.join(collabRoot, 'config.json.bak');
  const activeLockFile = path.join(collabRoot, 'active.lock');
  const unconfirmedStopsFile = path.join(collabRoot, 'unconfirmed_stops.json');
  const mutexFile = path.join(collabRoot, '.active.mutex');
  const ensuredEventTails = new Set();

  async function ensureRoot() {
    await fs.mkdir(tasksRoot, { recursive: true, mode: 0o700 });
    await fs.mkdir(locksRoot, { recursive: true, mode: 0o700 });
  }

  async function resolveDefaultDir() {
    const base = path.resolve(workspaceDir || WORKSPACE_DIR);
    try {
      return await fs.realpath(base);
    } catch {
      return base;
    }
  }

  // Unrestricted directory scope: defaults to WORKSPACE_DIR when omitted, accepts any existing directory on host.
  async function validateProjectDir(rawDir, { allowEmpty = true } = {}) {
    const defaultDir = await resolveDefaultDir();
    if (rawDir === undefined || rawDir === null || (typeof rawDir === 'string' && !rawDir.trim())) {
      if (allowEmpty) return defaultDir;
      throw new CollabStoreError(400, '默认项目目录不能为空');
    }
    if (typeof rawDir !== 'string') {
      throw new CollabStoreError(400, '项目目录必须是字符串');
    }
    const trimmed = rawDir.trim();
    const expanded = trimmed.startsWith('~/') || trimmed === '~'
      ? path.join(process.env.HOME || '/root', trimmed.slice(1))
      : trimmed;
    const resolved = path.isAbsolute(expanded) ? path.resolve(expanded) : path.resolve(defaultDir, expanded);
    let realTarget;
    let stat;
    try {
      realTarget = await fs.realpath(resolved);
      stat = await fs.stat(realTarget);
    } catch {
      throw new CollabStoreError(400, `目标项目目录不存在或无法访问：${trimmed}`);
    }
    if (!stat.isDirectory()) {
      throw new CollabStoreError(400, `目标路径不是目录：${trimmed}`);
    }
    return realTarget;
  }

  async function statProjectDirIdentity(rawDir) {
    const realPath = await validateProjectDir(rawDir, { allowEmpty: false });
    const st = await fs.stat(realPath);
    if (!st.isDirectory()) throw new CollabStoreError(400, `目标路径不是目录：${rawDir}`);
    return { realPath, dev: Number(st.dev), ino: Number(st.ino) };
  }

  async function verifyProjectDirIdentity(rawDir, expectedIdentity = null) {
    if (typeof rawDir !== 'string' || !rawDir.trim()) {
      throw new CollabStoreError(400, '默认项目目录不能为空');
    }
    const target = path.resolve(rawDir.trim());
    // Reject if the stored canonical directory (or any ancestor) was swapped to a symlink pointing elsewhere
    let realTarget;
    let stat;
    try {
      const lst = await fs.lstat(target);
      if (lst.isSymbolicLink() || !lst.isDirectory()) {
        throw new CollabStoreError(403, '目标项目目录已被替换为符号链接或非目录，已拒绝导出');
      }
      realTarget = await fs.realpath(target);
      stat = await fs.stat(realTarget);
    } catch (err) {
      if (err instanceof CollabStoreError) throw err;
      throw new CollabStoreError(400, `目标项目目录不存在或无法访问：${rawDir}`);
    }
    if (!stat.isDirectory()) {
      throw new CollabStoreError(400, `目标路径不是目录：${rawDir}`);
    }
    if (realTarget !== target) {
      throw new CollabStoreError(403, '目标项目目录路径发生符号链接重定向，已拒绝导出');
    }
    if (expectedIdentity && typeof expectedIdentity === 'object') {
      if (
        (expectedIdentity.realPath && realTarget !== expectedIdentity.realPath)
        || (Number.isFinite(expectedIdentity.dev) && Number(stat.dev) !== expectedIdentity.dev)
        || (Number.isFinite(expectedIdentity.ino) && Number(stat.ino) !== expectedIdentity.ino)
      ) {
        throw new CollabStoreError(403, '目标项目目录身份与任务创建时不一致，已拒绝导出');
      }
    }
    return { realPath: realTarget, dev: Number(stat.dev), ino: Number(stat.ino) };
  }

  async function listWorkspaceProjects() {
    const defaultDir = await resolveDefaultDir();
    const items = [{ path: defaultDir, name: path.basename(defaultDir) || defaultDir, isRoot: true }];
    try {
      const entries = await fs.readdir(defaultDir, { withFileTypes: true });
      const dirs = [];
      for (const ent of entries) {
        if (!ent.name || ent.name.startsWith('.') || ent.name === 'node_modules') continue;
        const full = path.join(defaultDir, ent.name);
        let isDir = ent.isDirectory();
        if (!isDir && ent.isSymbolicLink()) {
          try {
            const real = await fs.realpath(full);
            if ((await fs.stat(real)).isDirectory()) isDir = true;
          } catch {}
        }
        if (isDir) dirs.push({ path: full, name: ent.name, isRoot: false });
      }
      dirs.sort((a, b) => a.name.localeCompare(b.name, 'zh-CN'));
      items.push(...dirs);
    } catch {}
    return { workspaceDir: defaultDir, projects: items };
  }

  function taskDir(taskId) {
    if (!isValidCollabTaskId(taskId)) throw new CollabStoreError(400, '非法的协作任务 ID');
    return path.join(tasksRoot, taskId);
  }

  function taskMetaPath(taskId) {
    return path.join(taskDir(taskId), 'meta.json');
  }

  function taskEventsPath(taskId) {
    return path.join(taskDir(taskId), 'events.jsonl');
  }

  async function withTaskLock(taskId, fn) {
    if (!isValidCollabTaskId(taskId)) throw new CollabStoreError(400, '非法的协作任务 ID');
    await ensureRoot();
    return withFileLock(path.join(locksRoot, `${taskId}.lock`), fn);
  }

  function migrateV1ToV2Raw(raw) {
    // Only migrate genuine V1 payloads (explicitly non-v2, no V2 stage keys, and valid V1 slots array)
    const hasV2Field = raw.version === 2
      || Object.hasOwn(raw, 'reviewSlots')
      || Object.hasOwn(raw, 'dispatcher')
      || Object.hasOwn(raw, 'operateSlot')
      || Object.hasOwn(raw, 'auditSlot');
    if (hasV2Field) {
      if (!Array.isArray(raw.reviewSlots)) {
        throw new CollabStoreError(400, 'V2 协作配置缺少有效的 reviewSlots 数组');
      }
      return raw;
    }
    if (!Array.isArray(raw.slots)) {
      throw new CollabStoreError(400, '协作配置缺少有效的 reviewSlots（或旧版 slots）字段');
    }
    const legacySlots = raw.slots;
    const enabledLegacy = legacySlots.filter(
      (s) => s && typeof s === 'object' && s.enabled !== false && s.backend && (!validBackends || validBackends.has(s.backend))
    );
    const fallbackSlot = enabledLegacy.at(-1) || null;
    const makeDerived = (id) => (fallbackSlot
      ? {
          id,
          enabled: true,
          backend: fallbackSlot.backend,
          model: typeof fallbackSlot.model === 'string' ? fallbackSlot.model : '',
          effort: typeof fallbackSlot.effort === 'string' ? fallbackSlot.effort : 'high',
        }
      : {
          id,
          enabled: false,
          backend: '',
          model: '',
          effort: '',
        });
    return {
      version: 2,
      updatedAt: raw.updatedAt || '',
      projectDir: raw.projectDir || '',
      roundTimeoutSec: raw.roundTimeoutSec || DEFAULT_STEP_TIMEOUT_SEC,
      maxReworks: DEFAULT_MAX_REWORKS,
      dispatcher: makeDerived('dispatcher'),
      reviewSlots: legacySlots,
      operateSlot: makeDerived('operate'),
      auditSlot: makeDerived('audit'),
    };
  }

  async function readConfigResult() {
    let rawText;
    try {
      rawText = await fs.readFile(configFile, 'utf8');
    } catch (err) {
      if (err?.code === 'ENOENT') {
        return { exists: false, corrupt: false, error: '', config: null };
      }
      throw new CollabStoreError(500, `读取协作配置失败：${err?.message || 'IO 错误'}`, {
        code: 'COLLAB_CONFIG_UNREADABLE',
      });
    }

    let parsed;
    try {
      parsed = JSON.parse(rawText);
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
        throw new Error('配置根节点不是对象');
      }
    } catch (err) {
      return {
        exists: true,
        corrupt: true,
        error: `协作配置文件已损坏（${err?.message || 'JSON 解析失败'}），未自动覆盖原文件`,
        config: null,
      };
    }

    let raw;
    try {
      raw = migrateV1ToV2Raw(parsed);
    } catch (err) {
      return {
        exists: true,
        corrupt: true,
        error: `协作配置结构损坏（${err?.message || '无效版本结构'}），未自动覆盖原文件`,
        config: null,
      };
    }
    try {
      const rawReview = Array.isArray(raw.reviewSlots) ? raw.reviewSlots.slice(0, MAX_REVIEW_SLOTS) : [];
      const reviewSlots = rawReview.map((s, idx) =>
        sanitizeAgentSlot(s, `评审第 ${idx + 1} 槽`, validBackends, { defaultId: `rev-${idx + 1}`, index: idx, preserveUnavailable: true })
      );
      const dispatcher = raw.dispatcher
        ? sanitizeAgentSlot(raw.dispatcher, '调度员', validBackends, { defaultId: 'dispatcher', preserveUnavailable: true })
        : null;
      const operateSlot = raw.operateSlot
        ? sanitizeAgentSlot(raw.operateSlot, '操作阶段', validBackends, { defaultId: 'operate', preserveUnavailable: true })
        : null;
      const auditSlot = raw.auditSlot
        ? sanitizeAgentSlot(raw.auditSlot, '回检优化阶段', validBackends, { defaultId: 'audit', preserveUnavailable: true })
        : null;

      return {
        exists: true,
        corrupt: false,
        error: '',
        config: {
          version: 2,
          updatedAt: typeof raw.updatedAt === 'string' ? raw.updatedAt : '',
          projectDir: typeof raw.projectDir === 'string' ? raw.projectDir : '',
          roundTimeoutSec: normalizeStepTimeoutSec(raw.roundTimeoutSec, DEFAULT_STEP_TIMEOUT_SEC),
          maxReworks: normalizeMaxReworks(raw.maxReworks, DEFAULT_MAX_REWORKS),
          deliveryChannel: normalizeDeliveryChannel(raw.deliveryChannel, DEFAULT_DELIVERY_CHANNEL),
          dispatcher,
          reviewSlots,
          operateSlot,
          auditSlot,
        },
      };
    } catch (err) {
      return {
        exists: true,
        corrupt: true,
        error: `协作配置结构损坏（${err?.message || '无效槽位'}），未自动覆盖原文件`,
        config: null,
      };
    }
  }

  async function readConfig() {
    const res = await readConfigResult();
    if (res.corrupt) {
      throw new CollabStoreError(500, res.error, { code: 'COLLAB_CONFIG_CORRUPT' });
    }
    return res.config;
  }

  async function normalizeConfig(payload = {}, { requireActivePipeline = false } = {}) {
    if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
      throw new CollabStoreError(400, '配置必须是 JSON 对象');
    }
    const raw = migrateV1ToV2Raw(payload);
    const rawReview = Array.isArray(raw.reviewSlots) ? raw.reviewSlots : [];
    if (rawReview.length > MAX_REVIEW_SLOTS) {
      throw new CollabStoreError(400, `评审槽位数量不能超过 ${MAX_REVIEW_SLOTS} 个`);
    }

    const seenIds = new Set();
    const reviewSlots = rawReview.map((slot, idx) => {
      const clean = sanitizeAgentSlot(slot, `评审第 ${idx + 1} 槽`, validBackends, {
        defaultId: `rev-${idx + 1}`,
        index: idx,
        preserveUnavailable: slot?.enabled === false,
      });
      if (seenIds.has(clean.id)) {
        clean.id = `rev-${idx + 1}-${crypto.randomBytes(2).toString('hex')}`;
      }
      seenIds.add(clean.id);
      return clean;
    });

    const dispatcher = raw.dispatcher
      ? sanitizeAgentSlot(raw.dispatcher, '调度员', validBackends, {
          defaultId: 'dispatcher',
          preserveUnavailable: raw.dispatcher?.enabled === false,
        })
      : { id: 'dispatcher', enabled: false, backend: '', model: '', effort: '' };

    const operateSlot = raw.operateSlot
      ? sanitizeAgentSlot(raw.operateSlot, '操作阶段', validBackends, {
          defaultId: 'operate',
          preserveUnavailable: raw.operateSlot?.enabled === false,
        })
      : { id: 'operate', enabled: false, backend: '', model: '', effort: '' };

    const auditSlot = raw.auditSlot
      ? sanitizeAgentSlot(raw.auditSlot, '回检优化阶段', validBackends, {
          defaultId: 'audit',
          preserveUnavailable: raw.auditSlot?.enabled === false,
        })
      : { id: 'audit', enabled: false, backend: '', model: '', effort: '' };

    if (requireActivePipeline) {
      const allActiveSlots = [
        ['调度员', dispatcher],
        ...reviewSlots.map((s, idx) => [`评审第 ${idx + 1} 槽`, s]),
        ['操作阶段', operateSlot],
        ['回检优化阶段', auditSlot],
      ];
      for (const [label, s] of allActiveSlots) {
        if (s.enabled && (s.unavailable || !s.backend)) {
          throw new CollabStoreError(400, `${label}已启用但未选择可用智能体`);
        }
      }
      const enabledReviews = reviewSlots.filter((s) => s.enabled && !s.unavailable);
      const hasOperate = operateSlot.enabled && !operateSlot.unavailable && Boolean(operateSlot.backend);
      const hasAudit = auditSlot.enabled && !auditSlot.unavailable && Boolean(auditSlot.backend);
      if (enabledReviews.length < MIN_REVIEW_SLOTS && !hasOperate && !hasAudit) {
        throw new CollabStoreError(400, '至少需要启用评审、操作或回检优化中的 1 个可用阶段');
      }
    }

    const projectDir = await validateProjectDir(raw.projectDir, { allowEmpty: true });
    return {
      version: 2,
      updatedAt: new Date().toISOString(),
      projectDir,
      roundTimeoutSec: normalizeStepTimeoutSec(raw.roundTimeoutSec, DEFAULT_STEP_TIMEOUT_SEC),
      maxReworks: normalizeMaxReworks(raw.maxReworks, DEFAULT_MAX_REWORKS),
      deliveryChannel: normalizeDeliveryChannel(raw.deliveryChannel, DEFAULT_DELIVERY_CHANNEL),
      dispatcher,
      reviewSlots,
      operateSlot,
      auditSlot,
    };
  }

  async function saveConfig(payload = {}, { requireActivePipeline = false, normalized = null } = {}) {
    const saved = normalized || await normalizeConfig(payload, { requireActivePipeline });
    await ensureRoot();
    try {
      const prev = await fs.readFile(configFile, 'utf8');
      JSON.parse(prev);
      await atomicWriteFile(configBackupFile, prev, 0o600);
    } catch {}
    await atomicWriteJson(configFile, saved);
    return saved;
  }

  async function readTaskMeta(taskId) {
    try {
      const data = JSON.parse(await fs.readFile(taskMetaPath(taskId), 'utf8'));
      return data && typeof data === 'object' ? data : null;
    } catch (err) {
      if (err?.code === 'ENOENT') return null;
      throw err;
    }
  }

  async function writeTaskMeta(taskId, meta) {
    await ensureRoot();
    await atomicWriteJson(taskMetaPath(taskId), meta);
  }

  async function writeStepMarkdown(taskId, stepIndex, kind, backend, content, { partial = false } = {}) {
    const num = String(Math.max(1, Number(stepIndex) + 1)).padStart(2, '0');
    const safeKind = String(kind || 'step').replace(/[^A-Za-z0-9_-]/g, '');
    const safeBackend = String(backend || 'agent').replace(/[^A-Za-z0-9_-]/g, '');
    const filename = `step-${num}-${safeKind}-${safeBackend}${partial ? '-partial' : ''}.md`;
    const filePath = path.join(taskDir(taskId), filename);
    await atomicWriteFile(filePath, String(content ?? ''), 0o600);
    return { filename, filePath };
  }

  async function writeNamedArtifact(taskId, filename, content) {
    const clean = String(filename || '').trim();
    if (!SAFE_ARTIFACT_NAME_RE.test(clean) || clean.includes('/') || clean.includes('\\') || clean.includes('..')) {
      throw new CollabStoreError(400, '非法产物文件名');
    }
    const filePath = path.join(taskDir(taskId), clean);
    await atomicWriteFile(filePath, String(content ?? ''), 0o600);
    return { filename: clean, filePath };
  }

  async function writeFinalMarkdown(taskId, content) {
    return writeNamedArtifact(taskId, 'final_项目方案.md', content);
  }

  async function readTaskMarkdown(taskId, filename) {
    const name = String(filename || '').trim();
    if (!SAFE_ARTIFACT_NAME_RE.test(name) || name.includes('/') || name.includes('\\') || name.includes('..')) {
      throw new CollabStoreError(400, '非法的文件名');
    }
    const filePath = path.join(taskDir(taskId), name);
    try {
      return await fs.readFile(filePath, 'utf8');
    } catch (err) {
      if (err?.code === 'ENOENT') return '';
      throw err;
    }
  }

  async function ensureEventsTrailingNewline(taskId) {
    const filePath = taskEventsPath(taskId);
    try {
      const stat = await fs.stat(filePath);
      if (stat.size <= 0) return;
      const fh = await fs.open(filePath, 'r');
      try {
        const buf = Buffer.alloc(1);
        await fh.read(buf, 0, 1, stat.size - 1);
        if (buf[0] !== 0x0a) {
          await fs.appendFile(filePath, '\n', { encoding: 'utf8', mode: 0o600 });
        }
      } finally {
        await fh.close();
      }
    } catch (err) {
      if (err?.code !== 'ENOENT') {
        console.warn(`[one-ui] collab ensureEventsTrailingNewline (${taskId}):`, err?.message || err);
      }
    }
  }

  async function appendTaskEvent(taskId, event) {
    const filePath = taskEventsPath(taskId);
    await fs.mkdir(path.dirname(filePath), { recursive: true, mode: 0o700 });
    if (!ensuredEventTails.has(taskId)) {
      await ensureEventsTrailingNewline(taskId);
      ensuredEventTails.add(taskId);
    }
    await fs.appendFile(filePath, JSON.stringify(event) + '\n', { encoding: 'utf8', mode: 0o600 });
  }

  async function readTaskEvents(taskId) {
    try {
      const text = await fs.readFile(taskEventsPath(taskId), 'utf8');
      const lines = text.split('\n');
      const out = [];
      let corruptMidLines = 0;
      for (let i = 0; i < lines.length; i++) {
        const line = lines[i];
        if (!line.trim()) continue;
        try {
          out.push(JSON.parse(line));
        } catch {
          const isTrailingFragment = i === lines.length - 1 || (i === lines.length - 2 && !lines[lines.length - 1]);
          if (!isTrailingFragment) corruptMidLines += 1;
        }
      }
      if (corruptMidLines > 0) {
        console.warn(`[one-ui] collab task ${taskId} events.jsonl skipped ${corruptMidLines} corrupt line(s)`);
      }
      return out;
    } catch (err) {
      if (err?.code === 'ENOENT') return [];
      throw err;
    }
  }

  async function readActiveLockStrict() {
    let text;
    try {
      text = await fs.readFile(activeLockFile, 'utf8');
    } catch (err) {
      if (err?.code === 'ENOENT') return null;
      throw new CollabStoreError(500, `无法读取协作活动锁：${err?.message || 'IO 错误'}`, {
        code: 'COLLAB_LOCK_UNREADABLE',
      });
    }
    let raw;
    try {
      raw = JSON.parse(text);
    } catch {
      throw new CollabStoreError(500, '协作活动锁文件损坏，已禁止自动抢占，请检查 data/collab/active.lock', {
        code: 'COLLAB_LOCK_CORRUPT',
      });
    }
    if (!raw || typeof raw !== 'object' || Array.isArray(raw) || !isValidCollabTaskId(raw.taskId) || !Number.isInteger(raw.pid) || raw.pid <= 0) {
      throw new CollabStoreError(500, '协作活动锁结构异常，已禁止自动抢占', {
        code: 'COLLAB_LOCK_CORRUPT',
      });
    }
    return raw;
  }

  async function readActiveLock() {
    const lock = await readActiveLockStrict();
    if (!lock) return null;
    const alive = isProcessAlive(lock.pid, lock.startTicks || '');
    return { ...lock, stale: !alive };
  }

  async function markTaskInterruptedLocked(taskId, stepReason, taskReason) {
    if (!isValidCollabTaskId(taskId)) return { updated: false, status: 'invalid' };
    const meta = await readTaskMeta(taskId);
    if (!meta) return { updated: false, status: 'missing' };
    if (!['running', 'waiting_user'].includes(meta.status)) return { updated: false, status: 'noop' };
    // If paused waiting on dispatcher checkpoint Q&A (no live CLI process), keep resumable waiting_user across restart!
    if (meta.status === 'waiting_user' && meta.pendingInteraction?.kind === 'dispatcher_questions') {
      return { updated: false, status: 'preserved' };
    }
    await ensureEventsTrailingNewline(taskId);
    const nowIso = new Date().toISOString();
    const listKey = Array.isArray(meta.steps) ? 'steps' : 'rounds';
    const items = Array.isArray(meta[listKey]) ? meta[listKey].map((r) => (
      r.status === 'running' || r.status === 'waiting_user'
        ? { ...r, status: 'interrupted', statusLabel: '已中断', error: stepReason, finishedAt: nowIso }
        : r
    )) : [];
    await writeTaskMeta(taskId, {
      ...meta,
      status: 'interrupted',
      error: taskReason,
      pendingInteraction: null,
      currentStepIndex: -1,
      currentRoundIndex: -1,
      [listKey]: items,
      finishedAt: nowIso,
      updatedAt: nowIso,
    });
    return { updated: true, status: 'interrupted' };
  }

  async function unlinkActiveLockStrict() {
    try {
      await fs.unlink(activeLockFile);
      return true;
    } catch (err) {
      if (err?.code === 'ENOENT') return false;
      throw new CollabStoreError(500, `清理协作活动锁失败：${err?.message || 'IO 错误'}`, {
        code: 'COLLAB_LOCK_RELEASE_FAILED',
      });
    }
  }

  async function recoverStaleLockAndTasks() {
    await ensureRoot();
    return withFileLock(mutexFile, async () => {
      const recovered = [];
      let lock = null;
      let lockCorrupt = false;
      try {
        lock = await readActiveLockStrict();
      } catch (err) {
        if (err instanceof CollabStoreError && err.details?.code === 'COLLAB_LOCK_CORRUPT') {
          console.error('[one-ui] collab active.lock corrupt on startup:', err.message);
          lockCorrupt = true;
        } else {
          throw err;
        }
      }

      if (lock) {
        const alive = isProcessAlive(lock.pid, lock.startTicks || '');
        if (!alive) {
          // Persist interrupted task state BEFORE unlinking stale lock so failures remain retryable
          const res = await markTaskInterruptedLocked(lock.taskId, '服务重启导致本步中断', '服务重启，已自动清理遗留锁并保留已落盘产物');
          await unlinkActiveLockStrict();
          if (res.updated) recovered.push(lock.taskId);
        }
      }

      if (lockCorrupt) return recovered;

      const currentLock = await readActiveLockStrict();
      const lockedTaskId = currentLock?.taskId || '';
      const entries = await fs.readdir(tasksRoot, { withFileTypes: true }).catch(() => []);
      for (const ent of entries) {
        if (!ent.isDirectory() || !isValidCollabTaskId(ent.name) || ent.name === lockedTaskId) continue;
        try {
          const res = await markTaskInterruptedLocked(ent.name, '未检测到运行进程，已自动回收', '任务未正常结束，已自动回收并保留已落盘产物');
          if (res.updated) recovered.push(ent.name);
        } catch (err) {
          console.error(`[one-ui] collab recover task ${ent.name} failed:`, err?.message || err);
        }
      }
      return recovered;
    });
  }

  async function acquireActiveLock(taskId) {
    if (!isValidCollabTaskId(taskId)) throw new CollabStoreError(400, '非法的协作任务 ID');
    await ensureRoot();
    return withFileLock(mutexFile, async () => {
      const existing = await readActiveLockStrict();
      if (existing) {
        const alive = isProcessAlive(existing.pid, existing.startTicks || '');
        if (alive) {
          throw new CollabStoreError(409, '当前已有正在运行的多智能体协作任务', {
            code: 'COLLAB_BUSY',
            activeTaskId: existing.taskId,
          });
        }
        await markTaskInterruptedLocked(
          existing.taskId,
          '原执行进程已退出，本步中断',
          '原协作进程异常退出，新任务接管时已自动回收并保留已落盘产物'
        );
        await unlinkActiveLockStrict();
      }
      const lock = {
        taskId,
        pid: process.pid,
        startTicks: readProcessStartTicks(process.pid) || '',
        startedAt: new Date().toISOString(),
      };
      await atomicWriteJson(activeLockFile, lock);
      return lock;
    });
  }

  async function releaseActiveLock(taskId) {
    await ensureRoot();
    return withFileLock(mutexFile, async () => {
      const existing = await readActiveLockStrict();
      if (!existing) return true;
      if (taskId && existing.taskId !== taskId) return false;
      await unlinkActiveLockStrict();
      return true;
    });
  }

  async function readUnconfirmedStops() {
    try {
      const raw = JSON.parse(await fs.readFile(unconfirmedStopsFile, 'utf8'));
      return Array.isArray(raw) ? raw.filter((x) => x && x.backend && x.sessionId) : [];
    } catch (err) {
      if (err?.code === 'ENOENT') return [];
      throw err;
    }
  }

  async function recordUnconfirmedStop(entry) {
    await ensureRoot();
    return withFileLock(mutexFile, async () => {
      const list = await readUnconfirmedStops().catch(() => []);
      const filtered = list.filter((x) => !(x.backend === entry.backend && x.sessionId === entry.sessionId));
      filtered.push({
        backend: String(entry.backend || ''),
        sessionId: String(entry.sessionId || ''),
        taskId: String(entry.taskId || ''),
        since: entry.since || new Date().toISOString(),
      });
      await atomicWriteJson(unconfirmedStopsFile, filtered.slice(-20));
    });
  }

  async function clearUnconfirmedStop(backend, sessionId) {
    await ensureRoot();
    return withFileLock(mutexFile, async () => {
      const list = await readUnconfirmedStops().catch(() => []);
      const next = list.filter((x) => !(x.backend === backend && x.sessionId === sessionId));
      if (next.length === 0) {
        await fs.unlink(unconfirmedStopsFile).catch(() => {});
      } else {
        await atomicWriteJson(unconfirmedStopsFile, next);
      }
    });
  }

  async function listTaskSummaries(limit = 40) {
    await ensureRoot();
    const entries = await fs.readdir(tasksRoot, { withFileTypes: true }).catch(() => []);
    const list = [];
    for (const ent of entries) {
      if (!ent.isDirectory() || !isValidCollabTaskId(ent.name)) continue;
      const meta = await readTaskMeta(ent.name).catch(() => null);
      if (!meta) continue;
      const items = Array.isArray(meta.steps) ? meta.steps : (Array.isArray(meta.rounds) ? meta.rounds : []);
      const doneCount = items.filter((r) => r.status === 'done').length;
      const lastScored = [...items].reverse().find((r) => Number.isFinite(r?.score));
      list.push({
        id: meta.id,
        version: meta.version || 1,
        title: meta.title || '多智能体协作',
        projectDir: meta.projectDir || '',
        status: meta.status || 'unknown',
        currentPhase: meta.currentPhase || '',
        totalSteps: items.length,
        completedSteps: doneCount,
        lastScore: lastScored ? lastScored.score : null,
        hasFinal: Boolean(meta.finalFile),
        deliverablesCount: Array.isArray(meta.deliverables) ? meta.deliverables.length : 0,
        deliveryChannel: meta.deliveryChannel || DEFAULT_DELIVERY_CHANNEL,
        startedAt: meta.startedAt || '',
        finishedAt: meta.finishedAt || '',
        updatedAt: meta.updatedAt || meta.startedAt || '',
        durationMs: Number.isFinite(meta.durationMs) ? meta.durationMs : null,
        slots: items.map((r) => ({
          phase: r.phase || 'review',
          label: r.label || '',
          backend: r.backend,
          model: r.model,
          effort: r.effort,
          status: r.status,
          score: r.score ?? null,
        })),
      });
    }
    list.sort((a, b) => String(b.startedAt || '').localeCompare(String(a.startedAt || '')));
    return list.slice(0, Math.max(1, Math.min(200, Number(limit) || 40)));
  }

  async function exportMarkdownToProject(taskId, {
    filename = '项目方案.md',
    overwrite = false,
    stepIndex = null,
    roundIndex = null,
    contentOverride = null,
  } = {}) {
    if (typeof overwrite !== 'boolean') {
      throw new CollabStoreError(400, 'overwrite 必须为布尔值');
    }
    const meta = await readTaskMeta(taskId);
    if (!meta) throw new CollabStoreError(404, '协作任务不存在');
    const dirInfo = await verifyProjectDirIdentity(meta.projectDir, meta.projectDirIdentity || null);
    const targetDir = dirInfo.realPath;

    const cleanName = String(filename || '项目方案.md').trim();
    if (!SAFE_MD_FILENAME_RE.test(cleanName) || cleanName.includes('/') || cleanName.includes('\\') || cleanName.includes('..')) {
      throw new CollabStoreError(400, '导出文件名无效，仅支持单层 .md 文件名');
    }

    const hasExplicitIndex = (stepIndex !== null && stepIndex !== undefined)
      || (roundIndex !== null && roundIndex !== undefined);
    const rawIdx = (stepIndex !== null && stepIndex !== undefined) ? stepIndex : roundIndex;
    const items = Array.isArray(meta.steps) ? meta.steps : (Array.isArray(meta.rounds) ? meta.rounds : []);
    let content = typeof contentOverride === 'string' ? contentOverride : '';
    if (!content) {
      if (hasExplicitIndex) {
        if (!Number.isSafeInteger(rawIdx) || rawIdx < 0 || rawIdx >= items.length) {
          throw new CollabStoreError(400, '指定的步骤索引超出范围');
        }
        const artifact = items[rawIdx]?.artifactFile;
        if (!artifact) {
          throw new CollabStoreError(409, '指定步骤尚未生成可导出的产物文件');
        }
        content = await readTaskMarkdown(taskId, artifact);
      } else if (meta.finalFile) {
        content = await readTaskMarkdown(taskId, meta.finalFile);
      }
    }
    if (!content.trim()) {
      throw new CollabStoreError(409, '当前任务暂无可导出的方案内容');
    }

    const destPath = path.join(targetDir, cleanName);
    const makeConflictError = () => {
      const base = cleanName.replace(/\.md$/i, '');
      const stamp = new Date().toISOString().replace(/[-:T]/g, '').slice(0, 14);
      return new CollabStoreError(409, `目标目录已存在同名文件：${cleanName}`, {
        code: 'FILE_EXISTS',
        suggestedFilename: `${base}_${stamp}.md`,
        destPath,
      });
    };

    const destLstat = await fs.lstat(destPath).catch((err) => (err?.code === 'ENOENT' ? null : Promise.reject(err)));
    if (destLstat) {
      if (destLstat.isSymbolicLink() || !destLstat.isFile()) {
        throw new CollabStoreError(403, '目标路径为符号链接或非普通文件，已拒绝写入');
      }
      if (!overwrite) throw makeConflictError();
    }

    const tmpName = `.oneui-export-${process.pid}-${crypto.randomBytes(6).toString('hex')}.tmp`;
    const tmpPath = path.join(targetDir, tmpName);
    const { O_WRONLY, O_CREAT, O_EXCL, O_NOFOLLOW } = fssync.constants;
    let fh;
    try {
      await verifyProjectDirIdentity(targetDir, dirInfo);
      fh = await fs.open(tmpPath, O_WRONLY | O_CREAT | O_EXCL | (O_NOFOLLOW || 0), 0o644);
      await fh.writeFile(content, 'utf8');
      await fh.close();
      fh = null;

      await verifyProjectDirIdentity(targetDir, dirInfo);

      if (overwrite) {
        const latestLstat = await fs.lstat(destPath).catch((err) => (err?.code === 'ENOENT' ? null : Promise.reject(err)));
        if (latestLstat && (latestLstat.isSymbolicLink() || !latestLstat.isFile())) {
          throw new CollabStoreError(403, '目标路径为符号链接或非普通文件，已拒绝覆盖');
        }
        await fs.rename(tmpPath, destPath);
      } else {
        try {
          await fs.link(tmpPath, destPath);
          await fs.unlink(tmpPath).catch(() => {});
        } catch (err) {
          if (err?.code === 'EEXIST') throw makeConflictError();
          if (err?.code === 'EXDEV' || err?.code === 'EPERM' || err?.code === 'ENOTSUP') {
            try {
              await fs.writeFile(destPath, content, { encoding: 'utf8', mode: 0o644, flag: 'wx' });
            } catch (wErr) {
              if (wErr?.code === 'EEXIST') throw makeConflictError();
              await fs.unlink(destPath).catch(() => {});
              throw wErr;
            }
          } else {
            throw err;
          }
        }
      }
    } catch (err) {
      if (fh) await fh.close().catch(() => {});
      await fs.unlink(tmpPath).catch(() => {});
      throw err;
    }

    return {
      ok: true,
      path: destPath,
      filename: cleanName,
      bytes: Buffer.byteLength(content, 'utf8'),
    };
  }

  function stagingDirForTask(taskId) {
    if (!isValidCollabTaskId(taskId)) throw new CollabStoreError(400, '非法的协作任务 ID');
    return path.join(resolvedSandboxRoot, `oneui-collab-${taskId}`);
  }

  function isBlockedDeliverablePath(realTarget, { allowPath = '' } = {}) {
    if (allowPath && realTarget === allowPath) return false;
    if (isSensitiveFile(realTarget)) return true;
    if (realTarget === collabRoot || realTarget.startsWith(collabRoot + path.sep)) return true;
    if (realTarget === internalDataDir || realTarget.startsWith(internalDataDir + path.sep)) return true;
    for (const prefix of BLOCKED_DELIVERABLE_PREFIXES) {
      if (realTarget.startsWith(prefix)) return true;
    }
    return realTarget.split(path.sep).some(segment => PRIVATE_DELIVERABLE_DIRECTORIES.has(segment));
  }

  function sanitizeDeliverableName(rawName, fallbackExt = '') {
    let base = path.basename(String(rawName || '').trim())
      .replace(/[/\\\x00-\x1f\x7f:*?"<>|]/g, '_')
      .replace(/^\.+/, '')
      .trim();
    if (!base || base === '.' || base === '..') {
      base = `deliverable${fallbackExt || '.bin'}`;
    }
    const ext = path.extname(base);
    if (base.length > 120) {
      const stem = base.slice(0, Math.max(1, 120 - ext.length));
      base = `${stem}${ext}`;
    }
    if (!SAFE_DELIVERABLE_FILENAME_RE.test(base)) {
      const safeExt = /^[.][A-Za-z0-9]{1,12}$/.test(ext) ? ext : (fallbackExt || '');
      base = `deliverable_${crypto.randomBytes(3).toString('hex')}${safeExt}`;
    }
    return base;
  }

  async function hashFileSha256(filePath) {
    const { O_RDONLY, O_NOFOLLOW } = fssync.constants;
    const fh = await fs.open(filePath, O_RDONLY | (O_NOFOLLOW || 0));
    try {
      const hash = crypto.createHash('sha256');
      const buf = Buffer.allocUnsafe(64 * 1024);
      let total = 0;
      while (true) {
        const { bytesRead } = await fh.read(buf, 0, buf.length, null);
        if (!bytesRead) break;
        total += bytesRead;
        hash.update(buf.subarray(0, bytesRead));
      }
      return { sha256: hash.digest('hex'), size: total };
    } finally {
      await fh.close();
    }
  }

  async function copyAndVerifyDeliverable({ srcPath, stagingDir, targetName, allowPath = '' }) {
    const { O_RDONLY, O_WRONLY, O_CREAT, O_EXCL, O_NOFOLLOW } = fssync.constants;
    let srcHandle;
    let dstHandle;
    const tmpPath = path.join(stagingDir, `.stage-${process.pid}-${crypto.randomBytes(5).toString('hex')}.tmp`);
    try {
      const lst = await fs.lstat(srcPath);
      if (lst.isSymbolicLink() || !lst.isFile()) return null;
      const realSource = await fs.realpath(srcPath);
      if (isBlockedDeliverablePath(realSource, { allowPath })) return null;

      srcHandle = await fs.open(realSource, O_RDONLY | (O_NOFOLLOW || 0));
      const stat = await srcHandle.stat();
      if (!stat.isFile() || stat.size > MAX_DELIVERABLE_BYTES) return null;

      dstHandle = await fs.open(tmpPath, O_WRONLY | O_CREAT | O_EXCL | (O_NOFOLLOW || 0), 0o644);
      const srcHash = crypto.createHash('sha256');
      const buf = Buffer.allocUnsafe(64 * 1024);
      let copied = 0;
      while (true) {
        const { bytesRead } = await srcHandle.read(buf, 0, buf.length, null);
        if (!bytesRead) break;
        const slice = buf.subarray(0, bytesRead);
        srcHash.update(slice);
        let offset = 0;
        while (offset < slice.length) {
          const { bytesWritten } = await dstHandle.write(slice, offset, slice.length - offset, null);
          offset += bytesWritten;
        }
        copied += bytesRead;
      }
      await dstHandle.close();
      dstHandle = null;
      await srcHandle.close();
      srcHandle = null;

      await fs.chmod(tmpPath, 0o644);
      const stagedPath = path.join(stagingDir, targetName);
      await fs.rename(tmpPath, stagedPath);

      const stagedLstat = await fs.lstat(stagedPath);
      if (stagedLstat.isSymbolicLink() || !stagedLstat.isFile() || stagedLstat.nlink !== 1 || stagedLstat.size !== copied) {
        await fs.unlink(stagedPath).catch(() => {});
        return null;
      }
      const verified = await hashFileSha256(stagedPath);
      const expectedSha = srcHash.digest('hex');
      if (verified.size !== copied || verified.sha256 !== expectedSha) {
        await fs.unlink(stagedPath).catch(() => {});
        return null;
      }
      return {
        realSource,
        stagedPath,
        size: copied,
        sha256: expectedSha,
      };
    } catch {
      await fs.unlink(tmpPath).catch(() => {});
      return null;
    } finally {
      if (dstHandle) await dstHandle.close().catch(() => {});
      if (srcHandle) await srcHandle.close().catch(() => {});
    }
  }

  async function stageTaskDeliverables(taskId, candidates = [], {
    projectDir = '',
    fallbackReportFile = '',
    deliveryChannel = DEFAULT_DELIVERY_CHANNEL,
  } = {}) {
    if (!isValidCollabTaskId(taskId)) throw new CollabStoreError(400, '非法的协作任务 ID');
    const stagingDir = stagingDirForTask(taskId);
    await fs.mkdir(stagingDir, { recursive: true, mode: 0o755 });
    const realStagingDir = await fs.realpath(stagingDir);
    const nowIso = new Date().toISOString();
    const channel = normalizeDeliveryChannel(deliveryChannel, DEFAULT_DELIVERY_CHANNEL);

    const staged = [];
    const seenSources = new Set();
    const usedNames = new Set();

    const allocName = (preferredName, fallbackExt) => {
      let base = sanitizeDeliverableName(preferredName, fallbackExt);
      if (!usedNames.has(base.toLowerCase())) {
        usedNames.add(base.toLowerCase());
        return base;
      }
      const ext = path.extname(base);
      const stem = ext ? base.slice(0, -ext.length) : base;
      for (let n = 2; n < 200; n++) {
        const cand = `${stem}_${n}${ext}`;
        if (!usedNames.has(cand.toLowerCase())) {
          usedNames.add(cand.toLowerCase());
          return cand;
        }
      }
      const rand = `${stem}_${crypto.randomBytes(2).toString('hex')}${ext}`;
      usedNames.add(rand.toLowerCase());
      return rand;
    };

    const tryStage = async (rawCandidate, { allowPath = '' } = {}) => {
      if (staged.length >= MAX_DELIVERABLES_PER_TASK) return;
      let rawPath = typeof rawCandidate?.path === 'string' ? rawCandidate.path.trim() : '';
      if (!rawPath) return;
      if (rawPath.startsWith('sandbox:/mnt/data/')) {
        const parsed = parseSandboxFile(rawPath);
        if (!parsed) return;
        rawPath = path.join(resolvedSandboxRoot, parsed.relative);
      } else if (rawPath.startsWith('file://')) {
        rawPath = rawPath.slice('file://'.length);
      }
      const resolved = path.isAbsolute(rawPath)
        ? path.resolve(rawPath)
        : (projectDir ? path.resolve(projectDir, rawPath) : '');
      if (!resolved) return;

      let realCheck;
      try {
        const lst = await fs.lstat(resolved);
        if (lst.isSymbolicLink() || !lst.isFile()) return;
        realCheck = await fs.realpath(resolved);
      } catch {
        return;
      }
      if (seenSources.has(realCheck)) return;
      if (isBlockedDeliverablePath(realCheck, { allowPath })) return;

      const srcExt = path.extname(realCheck).toLowerCase();
      const targetName = allocName(rawCandidate?.name || path.basename(realCheck), srcExt);
      const copied = await copyAndVerifyDeliverable({
        srcPath: resolved,
        stagingDir: realStagingDir,
        targetName,
        allowPath,
      });
      if (!copied) return;
      seenSources.add(copied.realSource);
      const finalExt = path.extname(targetName).toLowerCase();
      staged.push({
        id: `del-${staged.length + 1}`,
        name: targetName,
        kind: rawCandidate?.kind === 'report' ? 'report' : 'product',
        description: String(rawCandidate?.description || '').trim().slice(0, 240),
        sourcePath: copied.realSource,
        stagedPath: copied.stagedPath,
        sandboxUri: `sandbox:/mnt/data/oneui-collab-${taskId}/${encodeURIComponent(targetName)}`,
        size: copied.size,
        sha256: copied.sha256,
        ext: finalExt,
        isImage: INLINE_PREVIEW_EXTS.has(finalExt),
        isTextPreviewable: TEXT_PREVIEW_EXTS.has(finalExt),
        deliveredVia: channel,
        deliveredAt: nowIso,
      });
    };

    for (const cand of Array.isArray(candidates) ? candidates : []) {
      await tryStage(cand);
    }

    if (staged.length === 0 && fallbackReportFile) {
      const reportPath = path.join(taskDir(taskId), fallbackReportFile);
      let realReport = '';
      try { realReport = await fs.realpath(reportPath); } catch {}
      if (realReport) {
        await tryStage(
          { path: realReport, name: '项目交付报告.md', kind: 'report', description: '多智能体协作最终交付报告' },
          { allowPath: realReport }
        );
      }
    }

    return staged;
  }

  async function openStagedDeliverable(taskId, deliverableId) {
    if (!isValidCollabTaskId(taskId)) throw new CollabStoreError(400, '非法的协作任务 ID');
    const cleanId = String(deliverableId || '').trim();
    if (!/^[A-Za-z0-9_-]{1,40}$/.test(cleanId)) {
      throw new CollabStoreError(400, '非法的产物 ID');
    }
    const meta = await readTaskMeta(taskId);
    if (!meta) throw new CollabStoreError(404, '协作任务不存在');
    const list = Array.isArray(meta.deliverables) ? meta.deliverables : [];
    const deliv = list.find((d) => d && d.id === cleanId);
    if (!deliv || !deliv.stagedPath) throw new CollabStoreError(404, '交付产物不存在');

    const expectedDir = stagingDirForTask(taskId);
    let realDir;
    let realFile;
    try {
      realDir = await fs.realpath(expectedDir);
      realFile = await fs.realpath(deliv.stagedPath);
    } catch {
      throw new CollabStoreError(404, '交付产物文件已不存在');
    }
    if (path.dirname(realFile) !== realDir || path.resolve(deliv.stagedPath) !== realFile) {
      throw new CollabStoreError(403, '交付产物路径校验失败');
    }

    const { O_RDONLY, O_NOFOLLOW, O_NONBLOCK } = fssync.constants;
    let handle;
    try {
      handle = await fs.open(realFile, O_RDONLY | (O_NOFOLLOW || 0) | (O_NONBLOCK || 0));
      const stat = await handle.stat();
      if (!stat.isFile() || stat.nlink !== 1) {
        throw new CollabStoreError(403, '交付产物文件完整性异常');
      }
      if (process.platform === 'linux') {
        const fdTarget = await fs.readlink(`/proc/self/fd/${handle.fd}`).catch(() => '');
        if (fdTarget && fdTarget !== realFile) {
          throw new CollabStoreError(403, '交付产物文件描述符路径不一致');
        }
      }
      if (stat.size > MAX_DELIVERABLE_BYTES) {
        throw new CollabStoreError(413, '文件超过 1 GiB 下载上限');
      }
      return { deliverable: deliv, handle, stat, filePath: realFile };
    } catch (err) {
      if (handle) await handle.close().catch(() => {});
      if (err instanceof CollabStoreError) throw err;
      throw new CollabStoreError(404, '交付产物文件无法读取');
    }
  }

  async function exportDeliverableToProject(taskId, deliverableId, {
    filename = '',
    targetDir = '',
    overwrite = false,
  } = {}) {
    if (typeof overwrite !== 'boolean') {
      throw new CollabStoreError(400, 'overwrite 必须为布尔值');
    }
    const meta = await readTaskMeta(taskId);
    if (!meta) throw new CollabStoreError(404, '协作任务不存在');

    const rawTarget = typeof targetDir === 'string' ? targetDir.trim() : '';
    const useCustomDir = Boolean(rawTarget && path.resolve(rawTarget) !== path.resolve(meta.projectDir || ''));
    const dirInfo = useCustomDir
      ? await statProjectDirIdentity(rawTarget)
      : await verifyProjectDirIdentity(meta.projectDir, meta.projectDirIdentity || null);
    const destDir = dirInfo.realPath;

    const opened = await openStagedDeliverable(taskId, deliverableId);
    const { deliverable, handle, stat } = opened;
    const cleanName = String(filename || deliverable.name || '').trim();
    if (!SAFE_DELIVERABLE_FILENAME_RE.test(cleanName) || cleanName.includes('/') || cleanName.includes('\\') || cleanName.includes('..')) {
      await handle.close().catch(() => {});
      throw new CollabStoreError(400, '导出文件名无效，仅支持单层合法文件名');
    }

    const destPath = path.join(destDir, cleanName);
    const makeConflictError = () => {
      const ext = path.extname(cleanName);
      const base = ext ? cleanName.slice(0, -ext.length) : cleanName;
      const stamp = new Date().toISOString().replace(/[-:T]/g, '').slice(0, 14);
      return new CollabStoreError(409, `目标目录已存在同名文件：${cleanName}`, {
        code: 'FILE_EXISTS',
        suggestedFilename: `${base}_${stamp}${ext}`,
        destPath,
      });
    };

    const tmpName = `.oneui-deliver-${process.pid}-${crypto.randomBytes(6).toString('hex')}.tmp`;
    const tmpPath = path.join(destDir, tmpName);
    const { O_WRONLY, O_CREAT, O_EXCL, O_NOFOLLOW } = fssync.constants;
    let dstFh = null;
    try {
      const destLstat = await fs.lstat(destPath).catch((err) => (err?.code === 'ENOENT' ? null : Promise.reject(err)));
      if (destLstat) {
        if (destLstat.isSymbolicLink() || !destLstat.isFile()) {
          throw new CollabStoreError(403, '目标路径为符号链接或非普通文件，已拒绝写入');
        }
        if (!overwrite) throw makeConflictError();
      }

      await verifyProjectDirIdentity(destDir, dirInfo);
      dstFh = await fs.open(tmpPath, O_WRONLY | O_CREAT | O_EXCL | (O_NOFOLLOW || 0), 0o644);
      const buf = Buffer.allocUnsafe(64 * 1024);
      let pos = 0;
      while (true) {
        const { bytesRead } = await handle.read(buf, 0, buf.length, pos);
        if (!bytesRead) break;
        pos += bytesRead;
        let offset = 0;
        while (offset < bytesRead) {
          const { bytesWritten } = await dstFh.write(buf, offset, bytesRead - offset, null);
          offset += bytesWritten;
        }
      }
      await dstFh.close();
      dstFh = null;

      await verifyProjectDirIdentity(destDir, dirInfo);

      if (overwrite) {
        const latestLstat = await fs.lstat(destPath).catch((err) => (err?.code === 'ENOENT' ? null : Promise.reject(err)));
        if (latestLstat && (latestLstat.isSymbolicLink() || !latestLstat.isFile())) {
          throw new CollabStoreError(403, '目标路径为符号链接或非普通文件，已拒绝覆盖');
        }
        await fs.rename(tmpPath, destPath);
      } else {
        try {
          await fs.link(tmpPath, destPath);
          await fs.unlink(tmpPath).catch(() => {});
        } catch (err) {
          if (err?.code === 'EEXIST') throw makeConflictError();
          if (err?.code === 'EXDEV' || err?.code === 'EPERM' || err?.code === 'ENOTSUP') {
            await fs.copyFile(tmpPath, destPath, fssync.constants.COPYFILE_EXCL).catch((cErr) => {
              if (cErr?.code === 'EEXIST') throw makeConflictError();
              throw cErr;
            });
            await fs.unlink(tmpPath).catch(() => {});
          } else {
            throw err;
          }
        }
      }

      return {
        ok: true,
        path: destPath,
        filename: cleanName,
        bytes: stat.size,
        sha256: deliverable.sha256 || '',
        deliverableId: deliverable.id,
      };
    } catch (err) {
      if (dstFh) await dstFh.close().catch(() => {});
      await fs.unlink(tmpPath).catch(() => {});
      throw err;
    } finally {
      await handle.close().catch(() => {});
    }
  }

  return {
    rootDir: collabRoot,
    tasksRoot,
    sandboxRoot: resolvedSandboxRoot,
    ensureRoot,
    validateProjectDir,
    statProjectDirIdentity,
    verifyProjectDirIdentity,
    listWorkspaceProjects,
    taskDir,
    stagingDirForTask,
    withTaskLock,
    readConfigResult,
    readConfig,
    normalizeConfig,
    saveConfig,
    readTaskMeta,
    writeTaskMeta,
    writeStepMarkdown,
    writeNamedArtifact,
    writeFinalMarkdown,
    readTaskMarkdown,
    ensureEventsTrailingNewline,
    appendTaskEvent,
    readTaskEvents,
    readActiveLock,
    recoverStaleLockAndTasks,
    acquireActiveLock,
    releaseActiveLock,
    readUnconfirmedStops,
    recordUnconfirmedStop,
    clearUnconfirmedStop,
    listTaskSummaries,
    exportMarkdownToProject,
    stageTaskDeliverables,
    openStagedDeliverable,
    exportDeliverableToProject,
  };
}
