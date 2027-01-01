import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { setTimeout as sleep } from 'node:timers/promises';
import { performance } from 'node:perf_hooks';
import fs from 'node:fs/promises';
import path from 'node:path';
import { randomBytes, randomUUID } from 'node:crypto';
import { getDefaultVault } from './vault.mjs';
import { ModelError, modelProtocol } from './model_endpoint.mjs';

const run = promisify(execFile);
const unit = process.env.ONE_UI_HINDSIGHT_MONITOR_UNIT || 'hindsight.service';

async function systemctl(args, timeout = 95000) {
  const { stdout } = await run('/usr/bin/systemctl', [...args, '--', unit], { timeout });
  return stdout.trim();
}

const startupMessages = {
  'restart-failed': 'Hindsight 重启命令失败',
  'startup-failed': 'Hindsight 启动失败（服务已停止）',
  'readiness-timeout': 'Hindsight 在 180 秒内未就绪',
  'status-unavailable': '无法读取 Hindsight 服务状态',
  'environment-unavailable': '无法验证 Hindsight 运行配置',
  'environment-mismatch': 'Hindsight 未加载新配置',
};

class HindsightStartupError extends Error {
  constructor(code) {
    super(startupMessages[code]);
    this.code = code;
  }
}

async function readHindsightState(timeout) {
  const output = await systemctl(['show', '-p', 'ActiveState', '-p', 'MainPID'], timeout);
  return Object.fromEntries(output.split('\n').map(line => line.split('=', 2)));
}

async function checkHindsightHealth(timeout) {
  try {
    const base = (process.env.ONE_UI_HINDSIGHT_URL || 'http://127.0.0.1:8888').replace(/\/+$/, '');
    const res = await fetch(new URL(base + '/health'), {
      signal: AbortSignal.timeout(timeout), redirect: 'error',
    });
    if (res.ok) return (await res.json())?.status === 'healthy';
    await res.body?.cancel();
  } catch {}
  return false;
}

export async function waitForHindsightReady(expected, {
  readState = readHindsightState,
  readEnvironment = pid => fs.readFile('/proc/' + pid + '/environ', 'utf8'),
  checkHealth = checkHindsightHealth,
  now = () => performance.now(),
  pause = sleep,
} = {}) {
  const deadline = now() + 180000;
  const remaining = () => Math.max(0, Math.ceil(deadline - now()));
  const expectedEntries = Object.entries(expected || {});
  let stateSeen = false;
  let verifiedPid;
  while (remaining()) {
    const state = await readState(Math.min(4000, remaining())).catch(() => null);
    if (state?.ActiveState) stateSeen = true;
    if (state?.ActiveState === 'failed' || state?.ActiveState === 'inactive') {
      throw new HindsightStartupError('startup-failed');
    }
    // Type=simple may be "active" before the API, database and local models are ready.
    const pid = state?.MainPID;
    if (state?.ActiveState === 'active' && /^[1-9]\d*$/.test(pid)) {
      if (expectedEntries.length && verifiedPid !== pid) {
        let raw;
        try { raw = await readEnvironment(pid); }
        catch (err) {
          if (err.code !== 'ENOENT' && err.code !== 'ESRCH') {
            throw new HindsightStartupError('environment-unavailable');
          }
        }
        if (raw !== undefined) {
          const env = new Set(raw.split('\0'));
          if (!expectedEntries.every(([key, value]) => env.has(key + '=' + value))) {
            throw new HindsightStartupError('environment-mismatch');
          }
          verifiedPid = pid;
        }
      }
      if ((!expectedEntries.length || verifiedPid === pid) && remaining() &&
          await checkHealth(Math.min(1500, remaining()))) return;
    } else {
      verifiedPid = undefined;
    }
    await pause(Math.min(2000, remaining()));
  }
  throw new HindsightStartupError(stateSeen ? 'readiness-timeout' : 'status-unavailable');
}

async function restartAndCheck(expected) {
  try { await systemctl(['restart']); }
  catch { throw new HindsightStartupError('restart-failed'); }
  await waitForHindsightReady(expected);
}

async function atomicWrite(file, text, owner) {
  const tmp = file + '.' + randomUUID() + '.tmp';
  try {
    await fs.writeFile(tmp, text, { flag: 'wx', mode: 0o600 });
    if (owner) await fs.chown(tmp, owner.uid, owner.gid);
    await fs.rename(tmp, file);
  } finally {
    await fs.rm(tmp, { force: true }).catch(() => {});
  }
}

export function buildHindsightEnv(original, { baseUrl, apiKey, model, protocol }) {
  const provider = modelProtocol(protocol) === 'responses' ? 'openai-responses' : 'openai';
  // Values come from the validated model list and credentials. Use literal
  // systemd EnvironmentFile quoting, never a shell or interpolated command.
  const values = {};
  const drop = new Set();
  for (const role of ['CONSOLIDATION', 'REFLECT']) {
    const prefix = 'HINDSIGHT_API_' + role + '_LLM_';
    for (const [field, value] of Object.entries({ PROVIDER: provider, BASE_URL: baseUrl, API_KEY: apiKey, MODEL: model })) {
      if (!value || /['\r\n\0]/.test(value)) throw new ModelError(400, '模型配置含不支持的字符');
      values[prefix + field] = value;
    }
    // Old provider-specific thinking options can break a new endpoint.
    drop.add(prefix + 'EXTRA_BODY');
    drop.add(prefix + 'REASONING_EFFORT');
  }
  const lines = original.split('\n').filter(line => {
    const assignment = line.match(/^\s*[A-Za-z_][A-Za-z0-9_]*\s*=\s*(.*)$/);
    const value = assignment?.[1]?.trim() || '';
    if (line.trimEnd().endsWith('\\') ||
        (value.startsWith("'") && !/^'[^']*'(?:\s*#.*)?\s*$/.test(value)) ||
        (value.startsWith('"') && !/^"(?:[^"\\]|\\.)*"(?:\s*#.*)?\s*$/.test(value))) {
      throw new ModelError(409, 'Hindsight 环境文件含多行或不支持的引号格式，请先核对配置');
    }
    const name = line.match(/^\s*([A-Z0-9_]+)\s*=/)?.[1];
    return !drop.has(name) && !Object.hasOwn(values, name);
  });
  const entries = Object.entries(values).map(([k, v]) => k + "='" + v + "'");
  return { text: lines.join('\n').trimEnd() + '\n' + entries.join('\n') + '\n', values };
}

export function modelConnectionEncoding(vault = getDefaultVault()) {
  const scope = 'model-access/connection/v1';
  const backupScope = 'model-access/backup/v1';
  return {
    read(text) {
      const parsed = JSON.parse(text);
      if (parsed?.version !== 1) return parsed; // existing installations retain read compatibility
      if (typeof parsed.sealed !== 'string') throw new Error('Invalid model settings');
      return vault.openQueue(scope, Buffer.from(parsed.sealed, 'base64'));
    },
    write(config) {
      return JSON.stringify({ version: 1, sealed: vault.sealQueue(scope, config).toString('base64') }) + '\n';
    },
    isSealed(text) { return JSON.parse(text)?.version === 1; },
    backup(config) { return vault.sealQueue(backupScope, config); },
  };
}

const BACKUP_LIMIT = 5;

async function pruneEncryptedBackups(dir) {
  const entries = await fs.readdir(dir, { withFileTypes: true });
  const backups = entries
    .filter(entry => entry.isFile() && /^\d{13}-[a-f0-9]{12}\.sealed$/.test(entry.name))
    .map(entry => entry.name).sort().reverse();
  await Promise.all(backups.slice(BACKUP_LIMIT).map(name => fs.unlink(path.join(dir, name))));
}

export async function syncModel(config, {
  file, envFile = process.env.ONE_UI_HINDSIGHT_ENV_FILE,
  active = () => systemctl(['is-active', '--quiet'], 4000), restart = restartAndCheck,
  encoding = modelConnectionEncoding(),
}) {
  if (!envFile) throw new ModelError(503, '请先配置 ONE_UI_HINDSIGHT_ENV_FILE');
  const dir = path.dirname(file);
  const old = await fs.readFile(file, 'utf8').catch(err => {
    if (err.code !== 'ENOENT') throw err;
    return null;
  });
  await active().catch(() => { throw new ModelError(503, 'Hindsight 未运行，未更改配置'); });
  const owner = await fs.lstat(envFile);
  if (!owner.isFile()) throw new ModelError(500, 'Hindsight 配置文件异常');
  const original = await fs.readFile(envFile, 'utf8');
  const { text, values } = buildHindsightEnv(original, config);
  const previous = old === null ? null : encoding.read(old);
  const sameSettings = previous && ['baseUrl', 'apiKey', 'model'].every(key => previous[key] === config[key]) &&
    modelProtocol(previous.protocol) === modelProtocol(config.protocol);
  if (original === text && sameSettings && encoding.isSealed(old)) return false;

  const next = encoding.write(config);
  const backupDir = path.join(dir, 'backups');
  await fs.mkdir(backupDir, { recursive: true, mode: 0o700 });
  const backup = path.join(backupDir, `${Date.now()}-${randomBytes(6).toString('hex')}.sealed`);
  await atomicWrite(backup, encoding.backup({ env: original, connection: previous }));
  await pruneEncryptedBackups(backupDir);
  if (await fs.readFile(envFile, 'utf8') !== original) throw new ModelError(409, 'Hindsight 配置已变化，请重试');
  if (original !== text) await atomicWrite(envFile, text, owner);
  try {
    if (original !== text) await restart(values);
    // Only switch title generation once Hindsight is healthy.
    await atomicWrite(file, next);
  } catch (err) {
    const cause = err instanceof HindsightStartupError ? err.message : '模型同步失败';
    if (original !== text) {
      let restored = false;
      try {
        if (await fs.readFile(envFile, 'utf8') !== text) throw new Error('Concurrent edit');
        await atomicWrite(envFile, original, owner);
        restored = true;
        await restart();
      } catch (rollbackErr) {
        const rollback = restored
          ? '已写回原配置，但' + (rollbackErr instanceof HindsightStartupError ? rollbackErr.message : '无法确认 Hindsight 已恢复')
          : '无法确认已写回原配置';
        throw new ModelError(500, cause + '；' + rollback + '。请检查备份 ' + path.basename(backup));
      }
    }
    throw new ModelError(502, cause + '，已保留原配置');
  }
  return true;
}
