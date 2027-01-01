import { DatabaseSync } from 'node:sqlite';
import { mkdirSync, chmodSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { getDefaultVault } from './vault.mjs';
import { HttpError } from './adapters.mjs';

const file = new URL('../data/preferences/state.sqlite', import.meta.url);
mkdirSync(new URL('.', file), { recursive: true, mode: 0o700 });
const db = new DatabaseSync(fileURLToPath(file));
chmodSync(file, 0o600);
db.exec('PRAGMA journal_mode=WAL; PRAGMA busy_timeout=100');
db.exec('CREATE TABLE IF NOT EXISTS prefs (k TEXT PRIMARY KEY, v BLOB NOT NULL)');
db.exec('CREATE TABLE IF NOT EXISTS legacy_conflicts(k TEXT, at INTEGER, v BLOB NOT NULL)');
const prior = db.prepare('SELECT v FROM prefs WHERE k=?');
const archive = db.prepare('INSERT INTO legacy_conflicts VALUES (?,?,?)');
const read = db.prepare('SELECT * FROM prefs');
const write = db.prepare('INSERT OR REPLACE INTO prefs VALUES (?,?)');
const drop = db.prepare('DELETE FROM prefs WHERE k=?');
const allowed = /^oneui:(?:settings|lastBackend|sidebarCollapsed|studio:(?:night|compact|pins)|(?:lastSessionByBackend|backendDefaults|recentModels:v1):(?:agy|codex|hermes|pi|opencode)|composerDrafts:v1:(?:agy|codex|hermes|pi|opencode):[\w-]{1,80}|pendingSends:v1:[\w-]{8,80})$/;
const cliUpdateAck = /^oneui:cliUpdateAck:(?:agy|codex|opencode):\d{1,9}\.\d{1,9}\.\d{1,9}$/;

export const preferences = {
  snapshot() {
    return Object.fromEntries(read.all().map(({ k, v }) => [k, getDefaultVault().openQueue('preferences/'+k, v)]));
  },
  update(body) {
    const rows = Object.entries(body?.changes || {});
    if (!rows.length || rows.length > 1000 || rows.some(([k,v]) =>
      cliUpdateAck.test(k) ? v !== 'true' : !allowed.test(k) || (v !== null && typeof v !== 'string'))) {
      throw new HttpError(400, '偏好记录格式错误');
    }
    const conflicts = [];
    const imported = {};
    db.exec('BEGIN IMMEDIATE');
    try {
      for (const [k,v] of rows) {
        if (body.migration === true) {
          const existing = prior.get(k);
          if (existing) {
            const value = getDefaultVault().openQueue('preferences/'+k, existing.v);
            if (v !== value) {
              archive.run(k,Date.now(),getDefaultVault().sealQueue('legacy/'+k,v));
              conflicts.push(k);
            }
            imported[k] = value;
            continue;
          }
          imported[k] = v;
        }
        if (v === null) drop.run(k);
        else write.run(k, getDefaultVault().sealQueue('preferences/'+k, v));
      }
      db.exec('COMMIT');
    } catch (err) {
      db.exec('ROLLBACK');
      throw err;
    }
    return { ok: true, imported, conflicts };
  },
};
