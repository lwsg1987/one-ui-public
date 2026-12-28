import { getWorkspaceDir } from '../config.mjs';
export const WORKSPACE_DIR = getWorkspaceDir();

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

export function sanitizeCliToken(val, fallback = '') {
  const s = String(val || '').trim();
  if (!s) return fallback;
  if (!isCliToken(s)) {
    throw new RunnerError(400, 'INVALID_ARGUMENT', `非法的模型或档位参数：${s.slice(0, 40)}`);
  }
  return s;
}

