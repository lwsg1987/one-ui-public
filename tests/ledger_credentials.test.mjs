import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

test('ledger keeps legacy read support and seals new credentials', async t => {
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'oneui-ledger-'));
  t.after(() => fs.rm(tmp, { recursive: true, force: true }));
  const moduleDir = new URL('../backend/lib/host_tools/', import.meta.url).pathname;
  await promisify(execFile)('python3', ['-B', '-c', `
from pathlib import Path
import os, sys
sys.path.insert(0, sys.argv[1])
import ledger_store as store
store.DB_PATH = Path(sys.argv[2]) / "test.db"
store.init_db()
with store.connect() as conn:
    conn.execute("UPDATE settings SET v=? WHERE k='hetzner_token'", ("legacy-fixture",))
assert store.get_settings()["hetzner_token"] == "legacy-fixture"
credential = "synthetic-ledger-token"
store.save_settings({"hetzner_token": credential})
assert store.get_settings()["hetzner_token"] == credential
with store.connect() as conn:
    stored = conn.execute("SELECT v FROM settings WHERE k='hetzner_token'").fetchone()[0]
assert stored.startswith("fernet:v1:") and credential not in stored
assert credential.encode() not in store.DB_PATH.read_bytes()
key = store.DB_PATH.parent / "ledger-secret.key"
assert key.stat().st_mode & 0o777 == 0o600
key.rename(key.with_suffix(".missing"))
try:
    store.save_settings({"openrouter_key": "next-fixture"})
except FileNotFoundError:
    pass
else:
    raise AssertionError("should not replace missing key")
assert not key.exists()
`, moduleDir, tmp]);
});
