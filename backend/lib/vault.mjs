import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import fssync from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const ROOT_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const DEFAULT_VAULT_DIR = path.join(ROOT_DIR, 'data', 'vault');

const ENC_VERSION = 1;
const IV_BYTES = 12;
const TAG_BYTES = 16;
const MAX_VALUE_BYTES = 64 * 1024;
const MAX_DESC_LEN = 2000;
const MAX_TAGS_LEN = 500;
const DEFAULT_TEMP_LIMIT = 1000;
const NAME_VALID_RE = /^[\p{L}\p{N}_.-]{1,64}$/u;
const ALLOWED_KINDS = new Set(['manual', 'temp']);
const ALLOWED_CATEGORIES = new Set(['pwd', 'key', 'tok', 'sec']);

let cachedDatabaseSync = undefined;
function getDatabaseSync() {
  if (cachedDatabaseSync !== undefined) return cachedDatabaseSync;
  ({ DatabaseSync: cachedDatabaseSync } = require('node:sqlite'));
  return cachedDatabaseSync;
}

export class VaultError extends Error {
  constructor(status, message, code = 'VAULT_ERROR') {
    super(message);
    this.name = 'VaultError';
    this.status = status;
    this.code = code;
  }
}

export function isValidSecretName(name) {
  return typeof name === 'string' && NAME_VALID_RE.test(name);
}

function nowIso() {
  return new Date().toISOString();
}

function ensureSecureDir(dirPath) {
  if (!fssync.existsSync(dirPath)) {
    fssync.mkdirSync(dirPath, { recursive: true, mode: 0o700 });
  }
  try {
    fssync.chmodSync(dirPath, 0o700);
  } catch {}
}

function writeSecretFileOnce(filePath, content) {
  // Write to a private temp file first, then link atomically so concurrent readers never observe a half-written key.
  const tmpPath = `${filePath}.${process.pid}.${crypto.randomBytes(6).toString('hex')}.tmp`;
  const fd = fssync.openSync(tmpPath, fssync.constants.O_WRONLY | fssync.constants.O_CREAT | fssync.constants.O_EXCL, 0o600);
  try {
    fssync.writeFileSync(fd, content);
    fssync.fsyncSync(fd);
  } finally {
    fssync.closeSync(fd);
  }
  try {
    fssync.linkSync(tmpPath, filePath);
  } finally {
    try {
      fssync.unlinkSync(tmpPath);
    } catch {}
  }
}

function loadOrCreateMasterKey(keyPath) {
  if (fssync.existsSync(keyPath)) {
    const raw = fssync.readFileSync(keyPath, 'utf8').trim();
    const buf = Buffer.from(raw, 'base64');
    if (buf.length !== 32) {
      throw new VaultError(500, '密码本主密钥长度异常，请检查 master.key', 'INVALID_MASTER_KEY');
    }
    return buf;
  }
  const key = crypto.randomBytes(32);
  try {
    writeSecretFileOnce(keyPath, `${key.toString('base64')}\n`);
    return key;
  } catch (err) {
    if (err?.code === 'EEXIST') {
      return Buffer.from(fssync.readFileSync(keyPath, 'utf8').trim(), 'base64');
    }
    throw err;
  }
}

function loadOrCreateAgentToken(tokenPath, envToken = '') {
  if (envToken && envToken.trim()) return envToken.trim();
  if (fssync.existsSync(tokenPath)) {
    const existing = fssync.readFileSync(tokenPath, 'utf8').trim();
    if (existing) return existing;
  }
  const tok = crypto.randomBytes(32).toString('base64url');
  try {
    writeSecretFileOnce(tokenPath, `${tok}\n`);
    return tok;
  } catch (err) {
    if (err?.code === 'EEXIST') {
      return fssync.readFileSync(tokenPath, 'utf8').trim();
    }
    throw err;
  }
}

function encryptValue(masterKey, plaintext) {
  const iv = crypto.randomBytes(IV_BYTES);
  const cipher = crypto.createCipheriv('aes-256-gcm', masterKey, iv);
  const ciphertext = Buffer.concat([cipher.update(String(plaintext), 'utf8'), cipher.final()]);
  const tag = cipher.getAuthTag();
  return Buffer.concat([Buffer.from([ENC_VERSION]), iv, tag, ciphertext]);
}

function decryptValue(masterKey, payload) {
  const buf = Buffer.isBuffer(payload) ? payload : Buffer.from(payload);
  if (buf.length < 1 + IV_BYTES + TAG_BYTES) {
    throw new VaultError(500, '密文数据损坏', 'DECRYPT_FAILED');
  }
  const version = buf[0];
  if (version !== ENC_VERSION) {
    throw new VaultError(500, `不支持的密文版本：${version}`, 'UNSUPPORTED_ENC_VERSION');
  }
  const iv = buf.subarray(1, 1 + IV_BYTES);
  const tag = buf.subarray(1 + IV_BYTES, 1 + IV_BYTES + TAG_BYTES);
  const ciphertext = buf.subarray(1 + IV_BYTES + TAG_BYTES);
  const decipher = crypto.createDecipheriv('aes-256-gcm', masterKey, iv);
  decipher.setAuthTag(tag);
  return Buffer.concat([decipher.update(ciphertext), decipher.final()]).toString('utf8');
}

function computeValueHmac(masterKey, plaintext) {
  return crypto.createHmac('sha256', masterKey).update(`val:${String(plaintext)}`, 'utf8').digest('hex');
}

function computePlaceholderDigest(masterKey, category, plaintext, salt = '') {
  return crypto
    .createHmac('sha256', masterKey)
    .update(`placeholder:${category}:${salt}:${String(plaintext)}`, 'utf8')
    .digest('hex');
}

function normalizeKind(kind, fallback = 'manual') {
  const s = String(kind || fallback).trim().toLowerCase();
  return ALLOWED_KINDS.has(s) ? s : fallback;
}

function normalizeCategory(cat, fallback = 'sec') {
  const s = String(cat || fallback).trim().toLowerCase();
  return ALLOWED_CATEGORIES.has(s) ? s : fallback;
}

function rowToMeta(row) {
  if (!row) return null;
  return {
    name: String(row.name),
    kind: normalizeKind(row.kind, 'manual'),
    description: String(row.description || ''),
    tags: String(row.tags || ''),
    category: String(row.category || ''),
    source_ref: String(row.source_ref || ''),
    created_at: String(row.created_at || ''),
    updated_at: String(row.updated_at || ''),
    last_used_at: String(row.last_used_at || row.updated_at || ''),
  };
}

/**
 * Pure Node.js Fernet decryptor (AES-128-CBC + HMAC-SHA256) used solely for optional
 * one-way import from the legacy secrets database without needing Python.
 */
export function decryptLegacyFernet(fernetKeyB64Url, tokenBytesOrStr) {
  const keyBuf = Buffer.from(String(fernetKeyB64Url).trim(), 'base64url');
  if (keyBuf.length !== 32) {
    throw new VaultError(400, '旧版 secretsd master.key 格式无效');
  }
  const signingKey = keyBuf.subarray(0, 16);
  const encryptionKey = keyBuf.subarray(16, 32);
  const rawTokenStr = Buffer.isBuffer(tokenBytesOrStr)
    ? tokenBytesOrStr.toString('utf8').trim()
    : ArrayBuffer.isView(tokenBytesOrStr)
      ? Buffer.from(tokenBytesOrStr.buffer, tokenBytesOrStr.byteOffset, tokenBytesOrStr.byteLength).toString('utf8').trim()
      : String(tokenBytesOrStr || '').trim();
  const tokenBuf = Buffer.from(rawTokenStr, 'base64url');
  if (tokenBuf.length < 1 + 8 + 16 + 16 + 32 || tokenBuf[0] !== 0x80) {
    throw new VaultError(400, '旧版 Fernet 密文格式无效');
  }
  const body = tokenBuf.subarray(0, tokenBuf.length - 32);
  const mac = tokenBuf.subarray(tokenBuf.length - 32);
  const expectedMac = crypto.createHmac('sha256', signingKey).update(body).digest();
  if (!crypto.timingSafeEqual(mac, expectedMac)) {
    throw new VaultError(400, '旧版 Fernet HMAC 校验失败');
  }
  const iv = body.subarray(9, 25);
  const ciphertext = body.subarray(25);
  const decipher = crypto.createDecipheriv('aes-128-cbc', encryptionKey, iv);
  return Buffer.concat([decipher.update(ciphertext), decipher.final()]).toString('utf8');
}

const SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS secrets (
  name         TEXT PRIMARY KEY,
  kind         TEXT NOT NULL DEFAULT 'manual',
  value_enc    BLOB NOT NULL,
  value_hmac   TEXT NOT NULL DEFAULT '',
  description  TEXT NOT NULL DEFAULT '',
  tags         TEXT NOT NULL DEFAULT '',
  category     TEXT NOT NULL DEFAULT '',
  source_ref   TEXT NOT NULL DEFAULT '',
  created_at   TEXT NOT NULL,
  updated_at   TEXT NOT NULL,
  last_used_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_secrets_kind_used ON secrets(kind, last_used_at DESC, updated_at DESC);
CREATE INDEX IF NOT EXISTS idx_secrets_hmac ON secrets(kind, value_hmac);

CREATE TABLE IF NOT EXISTS audit (
  id     INTEGER PRIMARY KEY AUTOINCREMENT,
  ts     TEXT NOT NULL,
  actor  TEXT NOT NULL,
  action TEXT NOT NULL,
  name   TEXT,
  detail TEXT
);
CREATE INDEX IF NOT EXISTS idx_audit_ts ON audit(id DESC);
`;

export function createVault(options = {}) {
  const dir = path.resolve(options.dir || process.env.ONE_UI_VAULT_DIR || DEFAULT_VAULT_DIR);
  const parsedLimit = Number(options.tempLimit ?? process.env.ONE_UI_VAULT_MAX_TEMP ?? DEFAULT_TEMP_LIMIT);
  const tempLimit = Number.isFinite(parsedLimit) && parsedLimit >= 1 ? Math.trunc(parsedLimit) : DEFAULT_TEMP_LIMIT;
  const dbPath = path.join(dir, 'vault.db');
  const keyPath = path.join(dir, 'master.key');
  const tokenPath = path.join(dir, 'agent.token');

  ensureSecureDir(dir);
  const masterKey = loadOrCreateMasterKey(keyPath);
  const agentToken = loadOrCreateAgentToken(tokenPath, options.agentToken ?? process.env.ONE_UI_VAULT_AGENT_TOKEN ?? '');

  const DatabaseSync = getDatabaseSync();
  const db = new DatabaseSync(dbPath);
  try {
    fssync.chmodSync(dbPath, 0o600);
  } catch {}
  db.exec('PRAGMA journal_mode = WAL; PRAGMA busy_timeout = 5000; PRAGMA synchronous = NORMAL;');
  db.exec(SCHEMA_SQL);

  const stmtAudit = db.prepare(
    'INSERT INTO audit (ts, actor, action, name, detail) VALUES (?, ?, ?, ?, ?)'
  );
  const stmtCounts = db.prepare(
    `SELECT
       SUM(CASE WHEN kind = 'manual' THEN 1 ELSE 0 END) AS manual_count,
       SUM(CASE WHEN kind = 'temp' THEN 1 ELSE 0 END) AS temp_count,
       COUNT(*) AS total_count
     FROM secrets`
  );
  const stmtGetByName = db.prepare('SELECT * FROM secrets WHERE name = ?');
  const stmtTouch = db.prepare('UPDATE secrets SET last_used_at = ? WHERE name = ?');
  const stmtFindTempByHmac = db.prepare(
    "SELECT * FROM secrets WHERE kind = 'temp' AND value_hmac = ? ORDER BY last_used_at DESC"
  );
  const stmtPruneTemp = db.prepare(
    `DELETE FROM secrets
     WHERE kind = 'temp'
       AND name NOT IN (
         SELECT name FROM secrets
         WHERE kind = 'temp'
         ORDER BY last_used_at DESC, updated_at DESC, name DESC
         LIMIT ?
       )`
  );
  const stmtPruneAudit = db.prepare(
    'DELETE FROM audit WHERE id NOT IN (SELECT id FROM audit ORDER BY id DESC LIMIT 5000)'
  );
  const stmtListManualEnc = db.prepare(
    "SELECT name, value_enc, category, description, tags FROM secrets WHERE kind = 'manual'"
  );
  const stmtDataVersion = db.prepare('PRAGMA data_version');

  let manualCache = null;
  let manualLocalRev = 0;

  function invalidateManualCache() {
    manualLocalRev++;
    manualCache = null;
  }

  function listManualSecretsForRedaction() {
    let dataVersion = null;
    try {
      const v = Number(stmtDataVersion.get()?.data_version);
      if (Number.isFinite(v)) dataVersion = v;
    } catch {}
    if (
      dataVersion !== null &&
      manualCache &&
      manualCache.localRev === manualLocalRev &&
      manualCache.dataVersion === dataVersion
    ) {
      return manualCache.items;
    }
    const rows = stmtListManualEnc.all();
    const items = [];
    for (const row of rows) {
      let value;
      try {
        value = decryptValue(masterKey, row.value_enc);
      } catch {
        throw new VaultError(500, `手工凭据「${row.name}」解密失败，已中止脱敏检测以防泄密`, 'DECRYPT_FAILED');
      }
      if (typeof value === 'string' && value.length > 0) {
        items.push({
          name: String(row.name),
          category: String(row.category || ''),
          description: String(row.description || ''),
          tags: String(row.tags || ''),
          value,
        });
      }
    }
    // Longest values first so prefix/substring secrets never shadow longer full credentials.
    items.sort((a, b) => b.value.length - a.value.length || a.name.localeCompare(b.name));
    manualCache = dataVersion !== null ? { localRev: manualLocalRev, dataVersion, items } : null;
    return items;
  }

  function recordAudit(actor, action, name = null, detail = '') {
    try {
      stmtAudit.run(nowIso(), String(actor || 'system').slice(0, 64), String(action || '').slice(0, 64), name ? String(name).slice(0, 128) : null, String(detail || '').slice(0, 240));
    } catch {}
  }

  function getCounts() {
    const row = stmtCounts.get() || {};
    return {
      manual: Number(row.manual_count || 0),
      temp: Number(row.temp_count || 0),
      total: Number(row.total_count || 0),
      tempLimit,
    };
  }

  function pruneTemp() {
    const info = stmtPruneTemp.run(tempLimit);
    return Number(info?.changes || 0);
  }

  function listSecrets({ q = '', kind = 'all', limit = 1500 } = {}) {
    const normKind = String(kind || 'all').trim().toLowerCase();
    const safeLimit = Math.max(1, Math.min(2000, Number(limit) || 1500));
    const where = [];
    const args = [];
    if (normKind === 'manual' || normKind === 'temp') {
      where.push('kind = ?');
      args.push(normKind);
    }
    const kw = String(q || '').trim();
    if (kw) {
      where.push('(name LIKE ? OR description LIKE ? OR tags LIKE ? OR source_ref LIKE ?)');
      const like = `%${kw}%`;
      args.push(like, like, like, like);
    }
    const orderBy = normKind === 'temp'
      ? 'ORDER BY last_used_at DESC, updated_at DESC'
      : 'ORDER BY CASE WHEN kind = \'manual\' THEN 0 ELSE 1 END, updated_at DESC, last_used_at DESC';
    const sql = `SELECT name, kind, description, tags, category, source_ref, created_at, updated_at, last_used_at
                 FROM secrets ${where.length ? `WHERE ${where.join(' AND ')}` : ''}
                 ${orderBy} LIMIT ?`;
    args.push(safeLimit);
    const rows = db.prepare(sql).all(...args);
    const counts = getCounts();
    return {
      count: rows.length,
      counts,
      tempLimit,
      items: rows.map(rowToMeta),
    };
  }

  function getSecretMeta(name) {
    if (!isValidSecretName(name)) {
      throw new VaultError(400, '无效的凭据名称', 'INVALID_NAME');
    }
    const row = stmtGetByName.get(name);
    if (!row) throw new VaultError(404, `未找到凭据：${name}`, 'NOT_FOUND');
    return rowToMeta(row);
  }

  function getSecret(name, { actor = 'ui', touch = true, record = true } = {}) {
    if (!isValidSecretName(name)) {
      throw new VaultError(400, '无效的凭据名称', 'INVALID_NAME');
    }
    const row = stmtGetByName.get(name);
    if (!row) {
      if (record) recordAudit(actor, 'read_miss', name);
      throw new VaultError(404, `未找到凭据：${name}`, 'NOT_FOUND');
    }
    let value;
    try {
      value = decryptValue(masterKey, row.value_enc);
    } catch {
      throw new VaultError(500, '凭据解密失败，请检查 master.key', 'DECRYPT_FAILED');
    }
    if (touch) {
      const ts = nowIso();
      try {
        stmtTouch.run(ts, name);
      } catch {}
    }
    if (record) recordAudit(actor, 'read', name, row.kind);
    return {
      ...rowToMeta(row),
      value,
    };
  }

  function getSecretsByNames(names, { actor = 'ui:render', recordAudit: shouldAudit = false, touch = false, allowedKinds = null } = {}) {
    const unique = [...new Set((Array.isArray(names) ? names : []).map((n) => String(n || '').trim()).filter((n) => isValidSecretName(n)))];
    const result = Object.create(null);
    if (!unique.length) return result;
    const placeholders = unique.map(() => '?').join(',');
    const rows = db.prepare(`SELECT * FROM secrets WHERE name IN (${placeholders})`).all(...unique);
    const kindFilter = Array.isArray(allowedKinds) && allowedKinds.length ? new Set(allowedKinds) : null;
    const ts = touch ? nowIso() : '';
    for (const row of rows) {
      const rowKind = normalizeKind(row.kind, 'manual');
      if (kindFilter && !kindFilter.has(rowKind)) continue;
      try {
        const value = decryptValue(masterKey, row.value_enc);
        result[row.name] = {
          name: String(row.name),
          kind: rowKind,
          category: String(row.category || ''),
          description: String(row.description || ''),
          value,
        };
        if (touch) {
          try {
            stmtTouch.run(ts, row.name);
          } catch {}
        }
        if (shouldAudit) recordAudit(actor, 'read', row.name, rowKind);
      } catch {}
    }
    return result;
  }

  function putSecret(
    name,
    { value, description = '', tags = '', kind = 'manual', category = '', sourceRef = '', preserveCreatedAt = '' } = {},
    { actor = 'ui' } = {}
  ) {
    const cleanName = String(name || '').trim();
    if (!isValidSecretName(cleanName)) {
      throw new VaultError(400, '名称只允许 1-64 位字母、数字、中文及 _ . -', 'INVALID_NAME');
    }
    if (typeof value !== 'string') {
      throw new VaultError(400, '凭据值必须为字符串', 'INVALID_VALUE');
    }
    if (Buffer.byteLength(value, 'utf8') > MAX_VALUE_BYTES) {
      throw new VaultError(400, `凭据值不能超过 ${MAX_VALUE_BYTES} 字节`, 'VALUE_TOO_LARGE');
    }
    const safeDesc = String(description || '').slice(0, MAX_DESC_LEN);
    const safeTags = String(tags || '').slice(0, MAX_TAGS_LEN);
    const safeKind = normalizeKind(kind, 'manual');
    const safeCat = category ? normalizeCategory(category, 'sec') : '';
    const safeSource = String(sourceRef || '').slice(0, 160);

    const enc = encryptValue(masterKey, value);
    const valueHmac = computeValueHmac(masterKey, value);
    const ts = nowIso();
    const existing = stmtGetByName.get(cleanName);

    if (existing) {
      db.prepare(
        `UPDATE secrets
         SET kind = ?, value_enc = ?, value_hmac = ?, description = ?, tags = ?, category = ?, source_ref = ?, updated_at = ?, last_used_at = ?
         WHERE name = ?`
      ).run(
        safeKind,
        enc,
        valueHmac,
        safeDesc,
        safeTags,
        safeCat || existing.category || '',
        safeSource || existing.source_ref || '',
        ts,
        ts,
        cleanName
      );
      recordAudit(actor, 'update', cleanName, safeKind);
    } else {
      db.prepare(
        `INSERT INTO secrets (name, kind, value_enc, value_hmac, description, tags, category, source_ref, created_at, updated_at, last_used_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      ).run(
        cleanName,
        safeKind,
        enc,
        valueHmac,
        safeDesc,
        safeTags,
        safeCat,
        safeSource,
        preserveCreatedAt || ts,
        ts,
        ts
      );
      recordAudit(actor, 'create', cleanName, safeKind);
    }

    let pruned = 0;
    if (safeKind === 'temp') {
      pruned = pruneTemp();
    }
    if (safeKind === 'manual' || existing?.kind === 'manual') {
      invalidateManualCache();
    }
    stmtPruneAudit.run();
    return {
      ok: true,
      name: cleanName,
      kind: safeKind,
      action: existing ? 'update' : 'create',
      pruned,
      counts: getCounts(),
    };
  }

  function upsertTempSecret(
    { value, category = 'sec', description = '', sourceRef = '', tags = 'auto-redacted' } = {},
    { actor = 'redact' } = {}
  ) {
    if (typeof value !== 'string' || !value) {
      throw new VaultError(400, '脱敏凭据值不能为空', 'INVALID_VALUE');
    }
    if (Buffer.byteLength(value, 'utf8') > MAX_VALUE_BYTES) {
      throw new VaultError(400, `凭据值不能超过 ${MAX_VALUE_BYTES} 字节`, 'VALUE_TOO_LARGE');
    }
    const safeCat = normalizeCategory(category, 'sec');
    const valueHmac = computeValueHmac(masterKey, value);
    const ts = nowIso();

    // Reuse existing temp secret with identical plaintext value (deterministic across turns & sessions)
    const candidates = stmtFindTempByHmac.all(valueHmac);
    for (const row of candidates) {
      try {
        if (decryptValue(masterKey, row.value_enc) === value) {
          stmtTouch.run(ts, row.name);
          return {
            name: String(row.name),
            kind: 'temp',
            category: String(row.category || safeCat),
            reused: true,
          };
        }
      } catch {}
    }

    // Generate deterministic content-hash placeholder name: oneui_<cat>_<8hex>
    let chosenName = '';
    for (let attempt = 0; attempt < 8; attempt++) {
      const digest = computePlaceholderDigest(masterKey, safeCat, value, attempt === 0 ? '' : `#${attempt}`);
      const candidate = `oneui_${safeCat}_${digest.slice(0, 8)}`;
      const conflict = stmtGetByName.get(candidate);
      if (!conflict) {
        chosenName = candidate;
        break;
      }
      try {
        if (conflict.kind === 'temp' && decryptValue(masterKey, conflict.value_enc) === value) {
          stmtTouch.run(ts, conflict.name);
          return {
            name: String(conflict.name),
            kind: 'temp',
            category: String(conflict.category || safeCat),
            reused: true,
          };
        }
      } catch {}
    }
    if (!chosenName) {
      chosenName = `oneui_${safeCat}_${crypto.randomBytes(6).toString('hex')}`;
    }

    const enc = encryptValue(masterKey, value);
    const desc = String(description || `自动脱敏凭据 (${safeCat})`).slice(0, MAX_DESC_LEN);
    const safeTags = String(tags || 'auto-redacted').slice(0, MAX_TAGS_LEN);
    const safeSource = String(sourceRef || '').slice(0, 160);

    db.prepare(
      `INSERT INTO secrets (name, kind, value_enc, value_hmac, description, tags, category, source_ref, created_at, updated_at, last_used_at)
       VALUES (?, 'temp', ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    ).run(chosenName, enc, valueHmac, desc, safeTags, safeCat, safeSource, ts, ts, ts);
    recordAudit(actor, 'auto_redact', chosenName, safeSource || safeCat);
    pruneTemp();
    stmtPruneAudit.run();
    return {
      name: chosenName,
      kind: 'temp',
      category: safeCat,
      reused: false,
    };
  }

  function promoteTempSecret(name, { newName = '', description = null, tags = null } = {}, { actor = 'ui' } = {}) {
    const oldName = String(name || '').trim();
    if (!isValidSecretName(oldName)) {
      throw new VaultError(400, '无效的原凭据名称', 'INVALID_NAME');
    }
    const row = stmtGetByName.get(oldName);
    if (!row) throw new VaultError(404, `未找到凭据：${oldName}`, 'NOT_FOUND');
    const targetName = String(newName || oldName).trim();
    if (!isValidSecretName(targetName)) {
      throw new VaultError(400, '目标名称只允许 1-64 位字母、数字、中文及 _ . -', 'INVALID_NAME');
    }
    if (targetName !== oldName && stmtGetByName.get(targetName)) {
      throw new VaultError(409, `凭据名称已存在：${targetName}`, 'CONFLICT');
    }
    const ts = nowIso();
    const nextDesc = description !== null && description !== undefined ? String(description).slice(0, MAX_DESC_LEN) : String(row.description || '');
    const cleanedTags = tags !== null && tags !== undefined
      ? String(tags).slice(0, MAX_TAGS_LEN)
      : String(row.tags || '')
          .split(',')
          .map((t) => t.trim())
          .filter((t) => t && t !== 'auto-redacted')
          .join(', ');

    db.prepare(
      "UPDATE secrets SET name = ?, kind = 'manual', description = ?, tags = ?, updated_at = ?, last_used_at = ? WHERE name = ?"
    ).run(targetName, nextDesc, cleanedTags, ts, ts, oldName);
    invalidateManualCache();
    recordAudit(actor, 'promote', targetName, oldName !== targetName ? `from:${oldName}` : 'temp->manual');
    return {
      ok: true,
      name: targetName,
      previousName: oldName,
      kind: 'manual',
      counts: getCounts(),
    };
  }

  function deleteSecret(name, { actor = 'ui' } = {}) {
    const cleanName = String(name || '').trim();
    if (!isValidSecretName(cleanName)) {
      throw new VaultError(400, '无效的凭据名称', 'INVALID_NAME');
    }
    const existing = stmtGetByName.get(cleanName);
    if (!existing) throw new VaultError(404, `未找到凭据：${cleanName}`, 'NOT_FOUND');
    db.prepare('DELETE FROM secrets WHERE name = ?').run(cleanName);
    if (normalizeKind(existing.kind, 'manual') === 'manual') {
      invalidateManualCache();
    }
    recordAudit(actor, 'delete', cleanName, existing.kind);
    return {
      ok: true,
      name: cleanName,
      kind: normalizeKind(existing.kind, 'manual'),
      counts: getCounts(),
    };
  }

  function listAudit({ limit = 100 } = {}) {
    const safeLimit = Math.max(1, Math.min(500, Number(limit) || 100));
    const rows = db
      .prepare('SELECT id, ts, actor, action, name, detail FROM audit ORDER BY id DESC LIMIT ?')
      .all(safeLimit);
    return {
      count: rows.length,
      items: rows.map((r) => ({
        id: Number(r.id),
        ts: String(r.ts || ''),
        actor: String(r.actor || ''),
        action: String(r.action || ''),
        name: r.name ? String(r.name) : '',
        detail: r.detail ? String(r.detail) : '',
      })),
    };
  }

  function verifyAgentToken(candidate) {
    if (typeof candidate !== 'string' || !candidate) return false;
    const a = Buffer.from(candidate, 'utf8');
    const b = Buffer.from(agentToken, 'utf8');
    if (a.length !== b.length) return false;
    return crypto.timingSafeEqual(a, b);
  }

  function importLegacySecretsd({ legacyDir = process.env.ONE_UI_LEGACY_VAULT_DIR, overwrite = false, actor = 'import:secretsd' } = {}) {
    if (!legacyDir) throw new VaultError(404, '请先配置 ONE_UI_LEGACY_VAULT_DIR', 'LEGACY_NOT_FOUND');
    const legacyDbPath = path.join(legacyDir, 'secrets.db');
    const legacyKeyPath = path.join(legacyDir, 'master.key');
    if (!fssync.existsSync(legacyDbPath) || !fssync.existsSync(legacyKeyPath)) {
      throw new VaultError(404, `未找到旧版 secretsd 数据文件（${legacyDir}）`, 'LEGACY_NOT_FOUND');
    }
    const legacyKey = fssync.readFileSync(legacyKeyPath, 'utf8').trim();
    const legacyDb = new DatabaseSync(legacyDbPath, { readOnly: true });
    let imported = 0;
    let skipped = 0;
    const errors = [];
    try {
      const rows = legacyDb
        .prepare('SELECT name, value_enc, description, tags, created_at, updated_at FROM secrets ORDER BY created_at ASC')
        .all();
      for (const row of rows) {
        const name = String(row.name || '').trim();
        if (!isValidSecretName(name)) {
          errors.push({ name, error: '名称不符合规范' });
          continue;
        }
        if (!overwrite && stmtGetByName.get(name)) {
          skipped++;
          continue;
        }
        try {
          const plaintext = decryptLegacyFernet(legacyKey, row.value_enc);
          putSecret(
            name,
            {
              value: plaintext,
              description: String(row.description || ''),
              tags: String(row.tags || ''),
              kind: 'manual',
              preserveCreatedAt: String(row.created_at || ''),
            },
            { actor }
          );
          imported++;
        } catch (err) {
          errors.push({ name, error: err?.message || '解密失败' });
        }
      }
    } finally {
      try {
        legacyDb.close();
      } catch {}
    }
    recordAudit(actor, 'import_legacy', null, `imported=${imported},skipped=${skipped},errors=${errors.length}`);
    return {
      ok: true,
      imported,
      skipped,
      errors,
      counts: getCounts(),
    };
  }

  function getStatus() {
    const legacyDir = process.env.ONE_UI_LEGACY_VAULT_DIR;
    const legacyDbExists = Boolean(legacyDir &&
      fssync.existsSync(path.join(legacyDir, 'secrets.db')) &&
      fssync.existsSync(path.join(legacyDir, 'master.key')));
    return {
      ok: true,
      dir,
      counts: getCounts(),
      tempLimit,
      legacyImportAvailable: legacyDbExists,
    };
  }

  function close() {
    try {
      db.close();
    } catch {}
  }

  return {
    dir,
    dbPath,
    tokenPath,
    tempLimit,
    // Queue plaintext never goes through the secret list, audit log or temporary-secret quota.
    sealQueue(scope, queue) {
      return encryptValue(masterKey, JSON.stringify({ scope, queue }));
    },
    openQueue(scope, ciphertext) {
      const record = JSON.parse(decryptValue(masterKey, ciphertext));
      if (record.scope !== scope) throw new Error('队列会话不匹配');
      return record.queue;
    },
    getAgentToken: () => agentToken,
    verifyAgentToken,
    getCounts,
    getStatus,
    listSecrets,
    listManualSecretsForRedaction,
    getSecretMeta,
    getSecret,
    getSecretsByNames,
    putSecret,
    upsertTempSecret,
    promoteTempSecret,
    deleteSecret,
    listAudit,
    importLegacySecretsd,
    close,
  };
}

let defaultVaultInstance = null;

export function getDefaultVault() {
  if (!defaultVaultInstance) {
    defaultVaultInstance = createVault();
  }
  return defaultVaultInstance;
}

export function resetDefaultVaultForTests() {
  if (defaultVaultInstance) {
    defaultVaultInstance.close();
    defaultVaultInstance = null;
  }
}

export async function ensureVaultDirReadable() {
  await fs.mkdir(DEFAULT_VAULT_DIR, { recursive: true, mode: 0o700 });
}
