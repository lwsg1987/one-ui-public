import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { setTimeout as sleep } from 'node:timers/promises';
import fs from 'node:fs/promises';
import path from 'node:path';
import { randomBytes, randomUUID } from 'node:crypto';
import { getDefaultVault } from './vault.mjs';
import { ModelError } from './model_endpoint.mjs';

const run = promisify(execFile);
const unit = process.env.ONE_UI_HINDSIGHT_MONITOR_UNIT || 'hindsight.service';

async function systemctl(...args) {
  const { stdout } = await run('/usr/bin/systemctl', [...args, '--', unit], { timeout: 95000 });
  return stdout.trim();
}

async function restartAndCheck(expected) {
  const base = (process.env.ONE_UI_HINDSIGHT_URL || 'http://127.0.0.1:8888').replace(/\/+$/, '');
  const healthUrl = new URL(base + '/health');
  await systemctl('restart');
  const pid = await systemctl('show', '-p', 'MainPID', '--value');
  if (!/^[1-9]\d*$/.test(pid)) throw new Error('No Hindsight PID');
  if (expected) {
    const env = new Set((await fs.readFile('/proc/' + pid + '/environ', 'utf8')).split('\0'));
    if (!Object.entries(expected).every(([key, value]) => env.has(key + '=' + value))) {
      throw new Error('Hindsight environment mismatch');
    }
  }
  for (let i = 0; i < 60; i++) {
    try {
      const res = await fetch(healthUrl, {
        signal: AbortSignal.timeout(1500), redirect: 'error',
      });
      if (res.ok && (await res.json()).status === 'healthy') return;
    } catch {}
    await sleep(1000);
  }
  throw new Error('Hindsight readiness timeout');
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

export function buildHindsightEnv(original, { baseUrl, apiKey, model }) {
  // Values come from the validated model list and credentials. Use literal
  // systemd EnvironmentFile quoting, never a shell or interpolated command.
  const values = {};
  const drop = new Set();
  for (const role of ['CONSOLIDATION', 'REFLECT']) {
    const prefix = 'HINDSIGHT_API_' + role + '_LLM_';
    for (const [field, value] of Object.entries({ PROVIDER: 'openai', BASE_URL: baseUrl, API_KEY: apiKey, MODEL: model })) {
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
  active = () => systemctl('is-active', '--quiet'), restart = restartAndCheck,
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
  const sameSettings = previous && ['baseUrl', 'apiKey', 'model'].every(key => previous[key] === config[key]);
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
  } catch {
    if (original !== text) {
      try {
        if (await fs.readFile(envFile, 'utf8') !== text) throw new Error('Concurrent edit');
        await atomicWrite(envFile, original, owner);
        await restart();
      } catch {
        throw new ModelError(500, '同步失败，无法确认回滚结果，请检查 Hindsight 和备份 ' + path.basename(backup));
      }
    }
    throw new ModelError(502, '模型同步失败，已保留原配置');
  }
  return true;
}
