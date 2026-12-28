import fssync from 'node:fs';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { CODEX_HOME, HOME_DIR, getExtraPathDirs, getWorkspaceDir } from '../config.mjs';

export const execFileAsync = promisify(execFile);
export { HOME_DIR, CODEX_HOME };
export const WORKSPACE_DIR = getWorkspaceDir();

export const BLOCKED_ENV_KEYS = new Set([
  'PATH',
  'HOME',
  'SHELL',
  'USER',
  'LOGNAME',
  'NODE_OPTIONS',
  'LD_PRELOAD',
  'LD_LIBRARY_PATH',
  'PYTHONPATH',
]);

function isExecutableAbsFile(filePath) {
  if (typeof filePath !== 'string' || !path.isAbsolute(filePath)) return false;
  try {
    fssync.accessSync(filePath, fssync.constants.X_OK);
    return fssync.statSync(filePath).isFile();
  } catch {
    return false;
  }
}

export function findBinary(metadata) {
  if (!metadata) return null;
  for (const cand of metadata.candidates) {
    if (isExecutableAbsFile(cand)) return cand;
  }
  const pathDirs = (process.env.PATH || '')
    .split(path.delimiter)
    .filter((d) => d && path.isAbsolute(d));
  for (const dir of pathDirs) {
    const full = path.join(dir, metadata.cmdName);
    if (isExecutableAbsFile(full)) return full;
  }
  return null;
}

export function buildChildEnv(extra = {}) {
  const safePathParts = [
    path.join(HOME_DIR, '.local', 'bin'),
    ...getExtraPathDirs(),
    '/usr/local/bin',
    ...(process.env.PATH || '/usr/local/bin:/usr/bin:/bin')
      .split(path.delimiter)
      .filter((d) => d && path.isAbsolute(d)),
  ];
  const mergedPath = [...new Set(safePathParts)].join(path.delimiter);
  const env = { ...process.env };
  for (const [k, v] of Object.entries(extra || {})) {
    if (!k || BLOCKED_ENV_KEYS.has(k.toUpperCase())) continue;
    if (v === null || v === undefined) delete env[k];
    else if (typeof v === 'string') env[k] = v;
  }
  return {
    ...env,
    HOME: HOME_DIR,
    CODEX_HOME,
    NO_COLOR: '1',
    PATH: mergedPath,
  };
}

export class RunnerError extends Error {
  constructor(status, code, message) {
    super(message);
    this.name = 'RunnerError';
    this.status = status;
    this.code = code;
  }
}

const SAFE_CLI_TOKEN_RE = /^[A-Za-z0-9._:@/-]{1,120}$/;

export function isCliToken(value) {
  return typeof value === 'string' && SAFE_CLI_TOKEN_RE.test(value) && !value.startsWith('-');
}

export function validatePromptArgument(text) {
  if (process.platform === 'linux' && Buffer.byteLength(text, 'utf8') >= 128 * 1024) {
    throw new RunnerError(413, 'CLI_PROMPT_TOO_LARGE', '这条消息超过原生命令行的单个参数上限。请缩短文字，或将长文本作为附件上传。');
  }
}

export function sanitizeCliToken(val, fallback = '') {
  const s = String(val || '').trim();
  if (!s) return fallback;
  if (!isCliToken(s)) {
    throw new RunnerError(400, 'INVALID_ARGUMENT', `非法的模型或档位参数：${s.slice(0, 40)}`);
  }
  return s;
}

function formatFileSize(bytes) {
  const n = Number(bytes || 0);
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
  return `${(n / (1024 * 1024)).toFixed(2)} MB`;
}

export function appendAttachmentNotes(text, attachments) {
  if (!Array.isArray(attachments) || !attachments.length) return text;
  const lines = attachments.map(
    (a) => `- ${a.name} (${formatFileSize(a.size)}): ${a.path}`
  );
  return `${text}\n\n【用户上传的附件（本地路径，可直接读取分析）】\n${lines.join('\n')}`;
}
