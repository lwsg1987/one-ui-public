import { layout } from './layout.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { spawn, execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';

import { createVault, decryptLegacyFernet } from '../backend/lib/vault.mjs';
import {
  detectCredentials,
  previewRedaction,
  redactTextForSend,
  collectSessionRedactionMap,
  stripVaultPromptNote,
} from '../backend/lib/redaction.mjs';
import { cleanUserPrompt } from '../backend/lib/utils.mjs';
import { renderMarkdown } from '../frontend/public/js/markdown.js';
import {
  isMessageRedactionExpired,
  renderUserMessageHtml,
  resolveRedactedPlainText,
  trimIncompletePlaceholderTail,
  stripVaultNoteForDisplay,
} from '../frontend/public/js/redaction.js';

const execFileAsync = promisify(execFile);
const ROOT_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

function makeSyntheticFernetToken(keyBuf, plaintext) {
  const signingKey = keyBuf.subarray(0, 16);
  const encKey = keyBuf.subarray(16, 32);
  const version = Buffer.from([0x80]);
  const ts = Buffer.alloc(8);
  ts.writeBigUInt64BE(BigInt(Math.floor(Date.now() / 1000)));
  const iv = crypto.randomBytes(16);
  const cipher = crypto.createCipheriv('aes-128-cbc', encKey, iv);
  const ct = Buffer.concat([cipher.update(plaintext, 'utf8'), cipher.final()]);
  const body = Buffer.concat([version, ts, iv, ct]);
  const mac = crypto.createHmac('sha256', signingKey).update(body).digest();
  return Buffer.concat([body, mac]).toString('base64url');
}

async function createTempVaultDir(prefix = 'one-ui-vault-test-') {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
  return {
    dir,
    cleanup: () => fs.rm(dir, { recursive: true, force: true }),
  };
}

test('vault encrypts at rest, separates manual/temp partitions, prunes temp rolling window, and searches both', async () => {
  const tmp = await createTempVaultDir();
  const vault = createVault({ dir: tmp.dir, tempLimit: 3 });
  try {
    vault.putSecret('面板密码', {
      value: 'SuperManualSecret!99',
      description: '服务器管理面板口令',
      tags: 'prod, panel',
      kind: 'manual',
    });

    const t1 = vault.upsertTempSecret({ value: 'TempSecret_One_111', category: 'pwd', sourceRef: 'codex:s1' });
    const t2 = vault.upsertTempSecret({ value: 'TempSecret_Two_222', category: 'key', sourceRef: 'codex:s1' });
    const t3 = vault.upsertTempSecret({ value: 'TempSecret_Three_333', category: 'tok', sourceRef: 'agy:s2' });
    assert.match(t1.name, /^oneui_pwd_[a-f0-9]{8}$/);
    assert.match(t2.name, /^oneui_key_[a-f0-9]{8}$/);
    assert.match(t3.name, /^oneui_tok_[a-f0-9]{8}$/);

    // Deterministic reuse: same plaintext returns exact same placeholder name and touches last_used_at
    await new Promise((r) => setTimeout(r, 12));
    const t1Again = vault.upsertTempSecret({ value: 'TempSecret_One_111', category: 'pwd', sourceRef: 'codex:s1' });
    assert.equal(t1Again.name, t1.name);
    assert.equal(t1Again.reused, true);

    // Adding a 4th temp secret should evict the oldest unused temp (t2), never manual entries
    await new Promise((r) => setTimeout(r, 12));
    const t4 = vault.upsertTempSecret({ value: 'TempSecret_Four_444', category: 'sec', sourceRef: 'hermes:s3' });
    assert.equal(vault.getCounts().manual, 1);
    assert.equal(vault.getCounts().temp, 3);
    assert.equal(vault.getSecret(t1.name).value, 'TempSecret_One_111');
    assert.equal(vault.getSecret(t4.name).value, 'TempSecret_Four_444');
    assert.throws(() => vault.getSecret(t2.name), { status: 404 });
    assert.equal(vault.getSecret('面板密码').value, 'SuperManualSecret!99');

    // Searching with kind='all' finds both manual and temp entries
    const allList = vault.listSecrets({ kind: 'all' });
    assert.equal(allList.items.length, 4);
    assert.ok(allList.items.some((x) => x.name === '面板密码' && x.kind === 'manual'));
    assert.ok(allList.items.some((x) => x.name === t1.name && x.kind === 'temp'));

    // Promote temp -> manual with rename
    const promoted = vault.promoteTempSecret(t1.name, { newName: 'db_root_pw', description: '数据库密码' });
    assert.equal(promoted.name, 'db_root_pw');
    assert.equal(vault.getSecret('db_root_pw').value, 'TempSecret_One_111');
    assert.equal(vault.getSecretMeta('db_root_pw').kind, 'manual');

    // Verify ciphertext at rest (zero plaintext strings inside vault.db)
    const rawDbBuf = await fs.readFile(vault.dbPath);
    assert.equal(rawDbBuf.includes(Buffer.from('SuperManualSecret!99')), false);
    assert.equal(rawDbBuf.includes(Buffer.from('TempSecret_Four_444')), false);
    assert.equal(rawDbBuf.includes(Buffer.from('TempSecret_One_111')), false);
  } finally {
    vault.close();
    await tmp.cleanup();
  }
});

test('decryptLegacyFernet decodes valid secretsd tokens and rejects tampered HMAC', () => {
  const keyBuf = crypto.randomBytes(32);
  const keyB64 = keyBuf.toString('base64url');
  const token = makeSyntheticFernetToken(keyBuf, 'legacy-secret-中文-123!');
  assert.equal(decryptLegacyFernet(keyB64, token), 'legacy-secret-中文-123!');
  // SQLite BLOB columns arrive as Uint8Array in node:sqlite
  assert.equal(decryptLegacyFernet(keyB64, new TextEncoder().encode(token)), 'legacy-secret-中文-123!');

  const bad = `${token.slice(0, -2)}AA`;
  assert.throws(() => decryptLegacyFernet(keyB64, bad));
});

test('default redaction has zero rules and performs zero interception (exact byte passthrough)', async () => {
  const tmp = await createTempVaultDir();
  const vault = createVault({ dir: tmp.dir });
  try {
    const sample = `请帮我配置密码是 Abc123456! 且 API_KEY=sk-proj-${'0'.repeat(16)}`;
    const emptyRulesPath = path.join(tmp.dir, 'nonexistent_rules.json');
    const prevEnv = process.env.ONE_UI_REDACTION_RULES_PATH;
    process.env.ONE_UI_REDACTION_RULES_PATH = emptyRulesPath;
    try {
      assert.deepEqual(detectCredentials(sample, { vault }), []);
      assert.deepEqual(previewRedaction(sample, { vault }), { hasRules: false, count: 0, categories: [] });
      const res = redactTextForSend(sample, { backend: 'codex', sid: 's1', vault });
      assert.equal(res.changed, false);
      assert.equal(res.displayText, sample);
      assert.equal(res.cliText, sample);
      assert.deepEqual(res.allPlaceholders, []);
      assert.equal(vault.getCounts().temp, 0);
    } finally {
      if (prevEnv === undefined) delete process.env.ONE_UI_REDACTION_RULES_PATH;
      else process.env.ONE_UI_REDACTION_RULES_PATH = prevEnv;
    }
  } finally {
    vault.close();
    await tmp.cleanup();
  }
});

test('manual vault secret values act as credential detection criteria even without regex rules', async () => {
  const tmp = await createTempVaultDir();
  const vault = createVault({ dir: tmp.dir });
  const emptyRulesPath = path.join(tmp.dir, 'nonexistent_rules.json');
  const prevEnv = process.env.ONE_UI_REDACTION_RULES_PATH;
  process.env.ONE_UI_REDACTION_RULES_PATH = emptyRulesPath;
  try {
    vault.putSecret('demo_admin_password', { value: 'R00t$Pass*(123)', description: '服务器密码' });
    vault.putSecret('cloudflare_apikey', { value: 'cf-short-prefix', description: '短前缀' });
    vault.putSecret('cloudflare_apikey_full', { value: 'cf-short-prefix-full-999', description: '完整密钥' });
    vault.putSecret('HarmonyOS_token', { value: 'hmTok_889900', tags: 'token' });
    vault.putSecret('too_short', { value: 'abc', description: '过短不自动子串拦截' });

    const text = '密码 R00t$Pass*(123) 密钥 cf-short-prefix-full-999 令牌 hmTok_889900 普通字 abc';
    const preview = previewRedaction(text, { vault });
    assert.equal(preview.hasRules, true);
    assert.equal(preview.count, 3);
    assert.deepEqual(preview.categories.sort(), ['key', 'pwd', 'tok']);

    const r1 = redactTextForSend(text, { backend: 'codex', sid: 'm1', vault });
    assert.equal(r1.changed, true);
    assert.equal(r1.allPlaceholders.length, 3);
    assert.ok(!r1.displayText.includes('R00t$Pass*(123)'));
    assert.ok(!r1.displayText.includes('cf-short-prefix-full-999'));
    assert.ok(!r1.displayText.includes('hmTok_889900'));
    assert.ok(r1.displayText.includes('普通字 abc')); // <4 chars not redacted
    assert.ok(r1.allPlaceholders.some((p) => p.startsWith('oneui_pwd_')));
    assert.ok(r1.allPlaceholders.some((p) => p.startsWith('oneui_key_')));
    assert.ok(r1.allPlaceholders.some((p) => p.startsWith('oneui_tok_')));

    // Already redacted displayText must not re-match placeholders on second pass
    const rSecondPass = detectCredentials(r1.displayText, { vault });
    assert.deepEqual(rSecondPass, []);

    // Updating & deleting manual secrets invalidates cache immediately
    vault.putSecret('demo_admin_password', { value: 'NewRootPass!777', description: '新密码' });
    assert.equal(detectCredentials('R00t$Pass*(123)', { vault }).length, 0);
    assert.equal(detectCredentials('NewRootPass!777', { vault }).length, 1);

    vault.deleteSecret('demo_admin_password');
    assert.equal(detectCredentials('NewRootPass!777', { vault }).length, 0);

    // Combined mode: manual secret + regex rule both detected and merged cleanly
    const combo = detectCredentials('使用 hmTok_889900 和 sk-RegexOnly123456', {
      rules: [{ id: 'sk', category: 'key', pattern: 'sk-[A-Za-z0-9]{12,}', flags: 'g', group: 0 }],
      vault,
    });
    assert.equal(combo.length, 2);
  } finally {
    if (prevEnv === undefined) delete process.env.ONE_UI_REDACTION_RULES_PATH;
    else process.env.ONE_UI_REDACTION_RULES_PATH = prevEnv;
    vault.close();
    await tmp.cleanup();
  }
});

test('configured rules redact deterministically and preserve prompt-cache prefix invariants across turns', async () => {
  const tmp = await createTempVaultDir();
  const vault = createVault({ dir: tmp.dir });
  try {
    const testRules = [
      { id: 'test-sk', category: 'key', pattern: 'sk-[A-Za-z0-9]{12,}', flags: 'g', group: 0 },
      { id: 'test-pw', category: 'pwd', pattern: '密码是\\s*([A-Za-z0-9_!@#$%^&*]{6,})', flags: 'g', group: 1 },
    ];

    // Turn 1: contains two credentials -> replaced deterministically, note appended once at tail
    const r1 = redactTextForSend('密码是 MyPass99! 并且 key 是 sk-AbCdEf1234567890', {
      backend: 'codex',
      sid: 'sess-cache-1',
      rules: testRules,
      knownPlaceholders: [],
      vault,
    });
    assert.equal(r1.changed, true);
    assert.equal(r1.allPlaceholders.length, 2);
    assert.equal(r1.newPlaceholders.length, 2);
    assert.ok(!r1.displayText.includes('MyPass99!'));
    assert.ok(!r1.displayText.includes('sk-AbCdEf1234567890'));
    assert.ok(!r1.displayText.includes('[oneUI-vault]'));
    assert.ok(r1.cliText.includes('[oneUI-vault]'));
    assert.equal(stripVaultPromptNote(r1.cliText), r1.displayText);
    assert.equal(cleanUserPrompt(r1.cliText), r1.displayText);

    // Turn 2: reuses the exact same secret -> exact same placeholder name, NO duplicate vault note
    const r2 = redactTextForSend('再次使用密码是 MyPass99! 验证下', {
      backend: 'codex',
      sid: 'sess-cache-1',
      rules: testRules,
      knownPlaceholders: r1.allPlaceholders,
      vault,
    });
    assert.equal(r2.changed, true);
    assert.equal(r2.allPlaceholders[0], r1.allPlaceholders[0]);
    assert.deepEqual(r2.newPlaceholders, []);
    assert.equal(r2.cliText, r2.displayText); // Zero note appended when placeholder already introduced

    // Turn 3: plain follow-up with no credentials -> zero modification
    const r3 = redactTextForSend('请帮我检查 nginx 配置', {
      backend: 'codex',
      sid: 'sess-cache-1',
      rules: testRules,
      knownPlaceholders: r1.allPlaceholders,
      vault,
    });
    assert.equal(r3.changed, false);
    assert.equal(r3.cliText, '请帮我检查 nginx 配置');

    // Session redaction map automatically resolves all placeholders from messages
    const map = collectSessionRedactionMap(
      { redactionPlaceholders: r1.allPlaceholders },
      [{ role: 'user', content: r1.displayText }],
      { vault }
    );
    assert.equal(map[r1.allPlaceholders[0]].value, 'MyPass99!');
    assert.equal(map[r1.allPlaceholders[1]].value, 'sk-AbCdEf1234567890');
  } finally {
    vault.close();
    await tmp.cleanup();
  }
});

test('frontend redaction restores plaintext with green badge, escapes XSS, prevents streaming flicker, and keeps code copy clean', () => {
  const map = {
    oneui_pwd_a1b2c3d4: { name: 'oneui_pwd_a1b2c3d4', value: 'P@ss<script>1</script>' },
    oneui_key_deadbeef: { name: 'oneui_key_deadbeef', value: 'sk-live-secret999' },
  };

  // User bubble HTML: plaintext + green badge, XSS escaped, vault note hidden
  const userHtml = renderUserMessageHtml(
    '我的密码是 oneui_pwd_a1b2c3d4\n\n[oneUI-vault] 隐藏附注',
    map
  );
  assert.match(userHtml, /P@ss&lt;script&gt;1&lt;\/script&gt;/);
  assert.match(userHtml, /class="redacted-cred-badge"[^>]*>已脱敏</);
  assert.doesNotMatch(userHtml, /\[oneUI-vault\]/);
  assert.doesNotMatch(userHtml, /<script>/);

  // Markdown正文 + 代码块 (including credential containing '*' so bold/italic regex must not break HTML)
  const mapWithStar = {
    ...map,
    oneui_sec_11223344: { name: 'oneui_sec_11223344', value: 'a*b*c' },
  };
  const md = [
    '已配置密钥 `oneui_key_deadbeef`、密码 oneui_pwd_a1b2c3d4 和 **oneui_sec_11223344**。',
    '',
    '```bash',
    'export API_KEY="oneui_key_deadbeef"',
    '```',
  ].join('\n');
  const html = renderMarkdown(md, { redactionMap: mapWithStar, includeOutgoingTray: false });
  assert.match(html, /sk-live-secret999/);
  assert.match(html, /<strong><span class="redacted-cred"[^>]*><span class="redacted-cred-val">a\*b\*c<\/span>/);
  assert.doesNotMatch(html, /<em>/);
  assert.match(html, /class="redacted-cred-badge"[^>]*>已脱敏</);

  // Code block textContent (stripping HTML tags) must be 100% pure plaintext without "已脱敏"
  const codeMatch = html.match(/<pre><code>([\s\S]*?)<\/code><\/pre>/);
  assert.ok(codeMatch);
  const codeTextOnly = codeMatch[1].replace(/<[^>]+>/g, '');
  assert.equal(codeTextOnly, 'export API_KEY=&quot;sk-live-secret999&quot;');
  assert.doesNotMatch(codeTextOnly, /已脱敏/);

  // Plain text resolution for message copy button
  assert.equal(
    resolveRedactedPlainText('密钥：oneui_key_deadbeef\n\n[oneUI-vault] 附注', map),
    '密钥：sk-live-secret999'
  );
  assert.equal(stripVaultNoteForDisplay('hello\n\n[oneUI-vault] note'), 'hello');

  // Streaming incomplete placeholder tail is held back until complete
  assert.equal(trimIncompletePlaceholderTail('密码是 oneui_pwd_a1b', true, map), '密码是 ');
  assert.equal(trimIncompletePlaceholderTail('密码是 oneui_pwd_a1b2c3d4', true, map), '密码是 oneui_pwd_a1b2c3d4');
  assert.equal(trimIncompletePlaceholderTail('密码是 oneui_pwd_a1b', false, map), '密码是 oneui_pwd_a1b');

  // 10-minute auto-mask: messages >= 10 minutes old render as **** click-to-reveal without plaintext in HTML
  const nowMs = Date.now();
  assert.equal(isMessageRedactionExpired(new Date(nowMs - 9 * 60 * 1000).toISOString(), nowMs), false);
  assert.equal(isMessageRedactionExpired(new Date(nowMs - 10 * 60 * 1000 - 1000).toISOString(), nowMs), true);
  assert.equal(isMessageRedactionExpired('', nowMs), true);

  const oldTs = new Date(nowMs - 15 * 60 * 1000).toISOString();
  const maskedUserHtml = renderUserMessageHtml('密码 oneui_pwd_a1b2c3d4', map, { masked: true, createdAt: oldTs });
  assert.match(maskedUserHtml, /class="redacted-cred is-masked"/);
  assert.match(maskedUserHtml, />\*\*\*\*<\/span><span class="redacted-cred-badge"[^>]*>查看</);
  assert.doesNotMatch(maskedUserHtml, /P@ss/);

  const maskedMdHtml = renderMarkdown(md, {
    redactionMap: mapWithStar,
    includeOutgoingTray: false,
    maskCredentials: true,
    createdAt: oldTs,
  });
  assert.doesNotMatch(maskedMdHtml, /sk-live-secret999/);
  assert.doesNotMatch(maskedMdHtml, /P@ss/);
  assert.match(maskedMdHtml, /class="redacted-code-cred is-masked"[^>]*>\*\*\*\*<\/span>/);
});

test('end-to-end vault HTTP API, secretctl blackbox CLI (run scrub + render), and multi-turn Codex cache invariance', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'one-ui-vault-e2e-'));
  const homeDir = path.join(dir, 'home');
  const vaultDir = path.join(dir, 'vault');
  const rulesPath = path.join(dir, 'rules.json');
  const codexLog = path.join(dir, 'codex-invocations.jsonl');
  const mockCodex = path.join(dir, 'mock-codex.mjs');

  await fs.mkdir(homeDir, { recursive: true });
  await layout(dir);

  // Mock Codex CLI that records every prompt received and simulates realistic prompt caching
  await fs.writeFile(
    mockCodex,
    `#!/usr/bin/env node
import fs from 'node:fs';
const args = process.argv.slice(2);
if (args.includes('debug') && args.includes('models')) {
  console.log(JSON.stringify({ models: [] }));
  process.exit(0);
}
const emit = event => console.log(JSON.stringify(event));
let isResume=false;
const threadId='thread-cache-demo-001';
for await (const line of (await import('node:readline')).createInterface({input:process.stdin})) {
 const {id,method,params}=JSON.parse(line);
 if(method==='initialize'||method==='thread/unsubscribe')emit({id,result:{}});
 if(method==='thread/start'||method==='thread/resume'){
   isResume=method==='thread/resume';
   emit({id,result:{thread:{id:threadId},modelProvider:'relay-b'}});
 }
 if(method==='turn/start'){
   const prompt=params.input[0].text;
   fs.appendFileSync(${JSON.stringify(codexLog)}, JSON.stringify({ isResume, threadId, prompt }) + '\\n');
   const turnId=String(id);
   emit({id,result:{turn:{id:turnId}}});
   emit({method:'thread/tokenUsage/updated',params:{threadId,turnId,tokenUsage:{last:{inputTokens:2100,cachedInputTokens:isResume?1800:0,outputTokens:42}}}});
   emit({method:'item/agentMessage/delta',params:{threadId,turnId,itemId:'a',delta:'ok'}});
   emit({method:'turn/completed',params:{threadId,turn:{id:turnId,status:'completed'}}});
 }
}
`,
    { mode: 0o755 }
  );

  // Pick a random free local port
  const port = 18300 + Math.floor(Math.random() * 10000);
  const baseUrl = `http://127.0.0.1:${port}`;
  const resident = spawn(process.execPath,['middleware/codex/lib/run_worker.mjs'],{cwd:dir,env:{...process.env,HOME:homeDir,ONE_UI_WORKSPACE:dir,CODEX_BIN:mockCodex,ONE_UI_VAULT_DIR:vaultDir},stdio:'inherit'});
  const serverProc = spawn(process.execPath, [path.join(dir, 'server.mjs')], {
    cwd: dir,
    env: {
      PATH: process.env.PATH || '/usr/local/bin:/usr/bin:/bin',
      HOME: homeDir,
      ONE_UI_HOST: '127.0.0.1',
      ONE_UI_PORT: String(port),
      ONE_UI_WORKSPACE: dir,
      ONE_UI_RUN_MODE: 'inline',
      ONE_UI_CODEX_TRANSPORT: 'exec',
      ONE_UI_VAULT_DIR: vaultDir,
      ONE_UI_REDACTION_RULES_PATH: rulesPath,
      CODEX_BIN: mockCodex,
      AGY_BIN: '/bin/true',
      HERMES_BIN: '/bin/true',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });

  const waitForReady = async () => {
    const deadline = Date.now() + 8000;
    while (Date.now() < deadline) {
      try {
        const res = await fetch(`${baseUrl}/api/health`);
        if (res.ok) return;
      } catch {}
      await new Promise((r) => setTimeout(r, 100));
    }
    throw new Error('oneUI test server failed to start in time');
  };

  try {
    await waitForReady();

    // 1. UI Vault CRUD without secondary login (CSRF enforced on writes)
    const noCsrf = await fetch(`${baseUrl}/api/vault/secrets/test_pw`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ value: 'v1' }),
    });
    assert.equal(noCsrf.status, 403);

    const putManual = await fetch(`${baseUrl}/api/vault/secrets/${encodeURIComponent('数据库密码')}`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json', 'X-Requested-With': 'one-ui' },
      body: JSON.stringify({ value: 'DbSecret!789', description: '测试库口令', tags: 'db,test', kind: 'manual' }),
    });
    assert.equal(putManual.status, 200);

    // 2. Test secretctl CLI (read-only agent token)
    const secretctl = path.join(dir, 'bin', 'secretctl');
    const tokenFile = path.join(vaultDir, 'agent.token');
    const agentToken = (await fs.readFile(tokenFile, 'utf8')).trim();

    // Agent token cannot write, read audit, or access redaction rules config
    const agentWrite = await fetch(`${baseUrl}/api/vault/secrets/evil`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${agentToken}` },
      body: JSON.stringify({ value: 'nope' }),
    });
    assert.equal(agentWrite.status, 403);
    const agentAudit = await fetch(`${baseUrl}/api/vault/audit`, {
      headers: { Authorization: `Bearer ${agentToken}` },
    });
    assert.equal(agentAudit.status, 403);
    const agentRules = await fetch(`${baseUrl}/api/vault/redaction-rules`, {
      headers: { Authorization: `Bearer ${agentToken}` },
    });
    assert.equal(agentRules.status, 403);

    // UI Redaction rules GET / PUT validation / test / clear
    const rulesInit = await (await fetch(`${baseUrl}/api/vault/redaction-rules`)).json();
    assert.equal(rulesInit.exists, false);
    assert.equal(rulesInit.count, 0);
    assert.ok(rulesInit.template.includes('api-sk-key'));

    const badRulePut = await fetch(`${baseUrl}/api/vault/redaction-rules`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json', 'X-Requested-With': 'one-ui' },
      body: JSON.stringify({ text: '[{"id":"bad","category":"key","pattern":"[unclosed"}]' }),
    });
    assert.equal(badRulePut.status, 400);

    const draftRulesText = JSON.stringify([
      { id: 'draft-tok', category: 'tok', pattern: 'tok_[A-Za-z0-9]{10,}', flags: 'g', group: 0, enabled: true },
    ]);
    const testRes = await (await fetch(`${baseUrl}/api/vault/redaction-rules/test`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Requested-With': 'one-ui' },
      body: JSON.stringify({ rulesText: draftRulesText, sampleText: '演示 tok_AbCdEf123456 和 DbSecret!789' }),
    })).json();
    assert.equal(testRes.count, 2);
    assert.ok(testRes.maskedPreview.includes('[已脱敏:tok:draft-tok]'));
    assert.ok(testRes.maskedPreview.includes('[已脱敏:pwd:vault:manual]'));

    const saveRes = await (await fetch(`${baseUrl}/api/vault/redaction-rules`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json', 'X-Requested-With': 'one-ui' },
      body: JSON.stringify({ text: draftRulesText }),
    })).json();
    assert.equal(saveRes.exists, true);
    assert.equal(saveRes.enabledCount, 1);

    // Clear back to empty rules before continuing no-regex-rules test
    const clearRes = await (await fetch(`${baseUrl}/api/vault/redaction-rules`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json', 'X-Requested-With': 'one-ui' },
      body: JSON.stringify({ text: '' }),
    })).json();
    assert.equal(clearRes.exists, false);
    assert.equal(clearRes.count, 0);

    const cliEnv = { ...process.env, ONE_UI_URL: baseUrl, ONE_UI_VAULT_TOKEN: agentToken };

    // secretctl list finds manual secret
    const listOut = await execFileAsync(process.execPath, [secretctl, 'list', '测试库'], { env: cliEnv });
    assert.match(listOut.stdout, /数据库密码/);

    // secretctl get refuses plaintext by default (exit code 4)
    await assert.rejects(
      execFileAsync(process.execPath, [secretctl, 'get', '数据库密码'], { env: cliEnv }),
      (err) => err.code === 4
    );

    // secretctl run injects env var, strips vault token from child env, AND scrubs accidental plaintext echo!
    const runOut = await execFileAsync(
      process.execPath,
      [secretctl, 'run', 'DB_PASS=数据库密码', '--', process.execPath, '-e', 'console.log("len=" + process.env.DB_PASS.length + " tok=" + Boolean(process.env.ONE_UI_VAULT_TOKEN) + " echo=" + process.env.DB_PASS)'],
      { env: cliEnv }
    );
    assert.match(runOut.stdout, /len=12/);
    assert.match(runOut.stdout, /tok=false/);
    assert.doesNotMatch(runOut.stdout, /DbSecret!789/);
    assert.match(runOut.stdout, /echo=数据库密码/);

    // 3. No regex rules file, but manual vault has 1 entry ('数据库密码' = 'DbSecret!789'):
    //    - unrelated text passes through untouched (count=0)
    //    - text containing manual secret value is detected & redacted automatically
    const previewUnmatched = await (await fetch(`${baseUrl}/api/redaction/preview`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Requested-With': 'one-ui' },
      body: JSON.stringify({ text: 'key sk-TestKey999888777' }),
    })).json();
    assert.deepEqual(previewUnmatched, { hasRules: true, count: 0, categories: [] });

    const previewManualHit = await (await fetch(`${baseUrl}/api/redaction/preview`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Requested-With': 'one-ui' },
      body: JSON.stringify({ text: '登录密码是 DbSecret!789 请测试' }),
    })).json();
    assert.deepEqual(previewManualHit, { hasRules: true, count: 1, categories: ['pwd'] });

    const createdSess = await (await fetch(`${baseUrl}/api/codex/sessions`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Requested-With': 'one-ui' },
      body: JSON.stringify({ model: 'relay-b/demo-model-standard', effort: 'high' }),
    })).json();
    const sid = createdSess.session.id;

    // Turn 1 with NO matching manual secret & NO regex rules -> exact original text sent to Codex
    const send1 = await (await fetch(`${baseUrl}/api/codex/sessions/${sid}/messages`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Requested-With': 'one-ui' },
      body: JSON.stringify({ text: '普通消息 sk-RawNoRule123456' }),
    })).json();
    assert.equal(send1.redaction, undefined);
    await new Promise((r) => setTimeout(r, 350));

    // Turn 1.5 with manual vault secret value (still no regex rules) -> auto-redacted by manual value match
    const sendManual = await (await fetch(`${baseUrl}/api/codex/sessions/${sid}/messages`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Requested-With': 'one-ui' },
      body: JSON.stringify({ text: '连接库密码 DbSecret!789 测试' }),
    })).json();
    assert.equal(sendManual.redaction.count, 1);
    const manualPlaceholder = Object.keys(sendManual.redaction.map)[0];
    assert.match(manualPlaceholder, /^oneui_pwd_[a-f0-9]{8}$/);
    await new Promise((r) => setTimeout(r, 350));

    // Now configure a test rule dynamically and send Turn 2 with a secret
    await fs.writeFile(
      rulesPath,
      JSON.stringify([{ id: 'sk', category: 'key', pattern: 'sk-[A-Za-z0-9]{12,}', flags: 'g', group: 0 }])
    );

    const previewWithRules = await (await fetch(`${baseUrl}/api/redaction/preview`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Requested-With': 'one-ui' },
      body: JSON.stringify({ text: '请用 sk-SecretToken987654 测试' }),
    })).json();
    assert.equal(previewWithRules.hasRules, true);
    assert.equal(previewWithRules.count, 1);

    const send2 = await (await fetch(`${baseUrl}/api/codex/sessions/${sid}/messages`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Requested-With': 'one-ui' },
      body: JSON.stringify({ text: '请用 sk-SecretToken987654 测试' }),
    })).json();
    assert.equal(send2.redaction.count, 1);
    const placeholder = Object.keys(send2.redaction.map)[0];
    assert.match(placeholder, /^oneui_key_[a-f0-9]{8}$/);
    await new Promise((r) => setTimeout(r, 350));

    // Verify secretctl list finds BOTH manual and temp secrets, and secretctl render injects into file
    const listBoth = await execFileAsync(process.execPath, [secretctl, 'list'], { env: cliEnv });
    assert.match(listBoth.stdout, /数据库密码/);
    assert.match(listBoth.stdout, new RegExp(placeholder));

    const cfgFile = path.join(dir, 'sample.env');
    await fs.writeFile(cfgFile, `API_KEY=${placeholder}\n`, { mode: 0o600 });
    const renderOut = await execFileAsync(process.execPath, [secretctl, 'render', cfgFile], { env: cliEnv });
    assert.doesNotMatch(renderOut.stdout, /sk-SecretToken987654/);
    assert.match(renderOut.stdout, /已向.*安全注入 1 处凭据/);
    assert.equal(await fs.readFile(cfgFile, 'utf8'), 'API_KEY=sk-SecretToken987654\n');

    // Verify session detail returns redactionMap, stores placeholders (no raw secret in stored turn 2), and cached_input_tokens intact
    const detail = await (await fetch(`${baseUrl}/api/codex/sessions/${sid}`)).json();
    assert.equal(detail.redactionMap[manualPlaceholder].value, 'DbSecret!789');
    assert.equal(detail.redactionMap[placeholder].value, 'sk-SecretToken987654');
    const invocations = (await fs.readFile(codexLog, 'utf8'))
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line));
    assert.equal(invocations.length, 3);
    assert.equal(invocations[0].prompt, '普通消息 sk-RawNoRule123456');
    assert.equal(invocations[1].isResume, true);
    assert.ok(!invocations[1].prompt.includes('DbSecret!789'));
    assert.ok(invocations[1].prompt.includes(manualPlaceholder));
    assert.equal(invocations[2].isResume, true);
    assert.equal(invocations[2].threadId, 'thread-cache-demo-001');
    assert.ok(!invocations[2].prompt.includes('sk-SecretToken987654'));
    assert.ok(invocations[2].prompt.includes(placeholder));
    // Verify Turn 2 usage kept cached_input_tokens intact
    const lastAssistant = detail.messages.filter((m) => m.role === 'assistant').at(-1);
    assert.equal(lastAssistant.usage.cached_input_tokens, 1800);
  } finally {
    resident.kill('SIGTERM');
    serverProc.kill('SIGTERM');
    await new Promise((r) => setTimeout(r, 300));
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test('redaction fails closed on corrupted rules file, resolves repeated capture groups accurately, and merges overlaps', async () => {
  const tmp = await createTempVaultDir();
  const badPath = path.join(tmp.dir, 'bad_rules.json');
  try {
    await fs.writeFile(badPath, '{not-valid-json');
    const prevEnv = process.env.ONE_UI_REDACTION_RULES_PATH;
    process.env.ONE_UI_REDACTION_RULES_PATH = badPath;
    try {
      assert.throws(() => detectCredentials('test'), { code: 'INVALID_REDACTION_RULES' });
    } finally {
      if (prevEnv === undefined) delete process.env.ONE_UI_REDACTION_RULES_PATH;
      else process.env.ONE_UI_REDACTION_RULES_PATH = prevEnv;
    }

    // Repeated substring in full match: capture group must point to the 2nd occurrence (the value), not the key name.
    const hits = detectCredentials('pass=pass', {
      rules: [{ id: 'kv', category: 'pwd', pattern: 'pass=(pass)', flags: 'g', group: 1 }],
    });
    assert.equal(hits.length, 1);
    assert.equal(hits[0].start, 5);
    assert.equal(hits[0].end, 9);

    // Overlapping spans must merge rather than dropping the tail of a longer overlap.
    const merged = detectCredentials('prefix_abcdef123456_suffix', {
      rules: [
        { id: 'r1', category: 'sec', pattern: 'abcdef123', flags: 'g', group: 0 },
        { id: 'r2', category: 'sec', pattern: 'def123456', flags: 'g', group: 0 },
      ],
    });
    assert.equal(merged.length, 1);
    assert.equal(merged[0].value, 'abcdef123456');
  } finally {
    await tmp.cleanup();
  }
});
