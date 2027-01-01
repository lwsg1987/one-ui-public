import { layout, withAgent } from './layout.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { spawn, execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';

import { parseOutput, normalizeTitle } from '../backend/lib/title_generator.mjs';
import { resolveOfficialPricing, getTokenStats } from '../backend/lib/token_stats.mjs';
import { queuePersist as queueArchivePersist } from '../backend/lib/auto_archive.mjs';
import { formatAgyStepEvent } from '../middleware/agy/lib/backends/agy.mjs';
import { WORKSPACE_DIR } from '../backend/lib/runners.mjs';
import { queuePersist as queueTitlePersist } from '../backend/lib/session_titles.mjs';
import { toIsoDate } from '../backend/lib/native_history.mjs';
import { mergeNativeCodexSession } from '../backend/lib/adapters.mjs';

const execFileAsync = promisify(execFile);
const ROOT_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

async function createIsolatedWorkspace(prefix = 'one-ui-test-') {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
  const homeDir = path.join(dir, 'home');
  await fs.mkdir(homeDir, { recursive: true });
  await layout(dir);
  return {
    dir,
    homeDir,
    cleanup: () => fs.rm(dir, { recursive: true, force: true }),
  };
}

async function runIsolatedScript(workspace, script, extraEnv = {}) {
  const env = {
        PATH: process.env.PATH || '/usr/local/bin:/usr/bin:/bin',
        HOME: workspace.homeDir,
        ONE_UI_WORKSPACE: workspace.dir,
        ONE_UI_WORKER_LAUNCHER: 'spawn',
        ONE_UI_CODEX_TRANSPORT: 'exec',
        TZ: 'Asia/Shanghai',
        CODEX_BIN: '/bin/true',
        HERMES_BIN: '/bin/true',
        AGY_BIN: '/bin/true',
        ...extraEnv,
      };
  const agent = extraEnv.AGY_BIN?.endsWith('.mjs') ? 'agy'
    : script.includes("sendMessage('codex'") || extraEnv.CODEX_BIN ? 'codex' : null;
  const {stdout,stderr} = await withAgent(workspace.dir,env,agent,()=>execFileAsync(process.execPath,
    ['--input-type=module','-e',script],{cwd:workspace.dir,env,timeout:18000}));
  return { stdout, stderr };
}

test('title_generator parseOutput deduplicates delta + final result and never falls back to raw JSON', () => {
  const hermesStdout = [
    JSON.stringify({ type: 'text', text: '修复登录接口' }),
    JSON.stringify({ type: 'text', text: '超时问题' }),
    JSON.stringify({ type: 'result', session_id: 'h-1', text: '修复登录接口超时问题' }),
  ].join('\n');
  const h = parseOutput('hermes', hermesStdout);
  assert.equal(h.text, '修复登录接口超时问题');
  assert.equal(h.sessionId, 'h-1');

  const agyStdout = [
    JSON.stringify({ event: 'step_update', step_update: { step_type: 'agent_response', text_delta: '重构缓存' } }),
    JSON.stringify({ event: 'result', result: { conversation_id: 'a-1', response: '重构缓存逻辑' } }),
  ].join('\n');
  const a = parseOutput('agy', agyStdout);
  assert.equal(a.text, '重构缓存逻辑');
  assert.equal(a.sessionId, 'a-1');

  const brokenCodexStdout = [
    JSON.stringify({ type: 'thread.started', thread_id: 'c-1' }),
    JSON.stringify({ type: 'turn.failed', error: { message: 'boom' } }),
  ].join('\n');
  const c = parseOutput('codex', brokenCodexStdout);
  assert.equal(c.text, '');
  assert.equal(c.sessionId, 'c-1');
});

test('title_generator normalizeTitle rejects JSON fragments and cleans punctuation', () => {
  assert.equal(normalizeTitle('{"event":"result","result":{'), '');
  assert.equal(normalizeTitle('{"type":"thread.started","th'), '');
  assert.equal(normalizeTitle('[{"a":1}]'), '');
  assert.equal(normalizeTitle('会话标题：「优化前端渲染性能」。'), '优化前端渲染性能');
});

test('token_stats resolveOfficialPricing matches demo-model-free and demo-model-pro', () => {
  const free = resolveOfficialPricing('demo-model-free');
  assert.equal(free.matched, true);
  assert.equal(free.input, 0);
  assert.equal(free.output, 0);

  const pro = resolveOfficialPricing('demo-model-pro-low');
  assert.equal(pro.matched, true);
  assert.equal(pro.input, 2.0);
  assert.equal(pro.output, 12.0);
});

test('write queues recover cleanly after a transient failure', async () => {
  await assert.rejects(
    queueArchivePersist(async () => {
      throw new Error('simulated disk error');
    }),
    /simulated disk error/
  );
  const ok1 = await queueArchivePersist(async () => 'recovered-archive');
  assert.equal(ok1, 'recovered-archive');

  await assert.rejects(
    queueTitlePersist(async () => {
      throw new Error('simulated title disk error');
    }),
    /simulated title disk error/
  );
  const ok2 = await queueTitlePersist(async () => 'recovered-title');
  assert.equal(ok2, 'recovered-title');
});

test('native_history toIsoDate parses naive SQLite UTC timestamps as UTC', () => {
  assert.equal(toIsoDate('2026-12-24 04:01:04'), '2026-12-24T04:01:04.000Z');
  assert.equal(toIsoDate('2026-12-24 04:01:04.123+00:00'), '2026-12-24T04:01:04.123Z');
});

test('mergeNativeCodexSession preserves local metadata, appends missing messages, is idempotent, and rejects truncated/unaligned history', () => {
  const local = {
    id: 'sess-1',
    backend: 'codex',
    title: 'Local',
    updatedAt: '2025-01-01T00:00:00.000Z',
    cliSessionId: 'sess-1',
    messages: [
      {
        id: 'local-u1',
        role: 'user',
        content: 'hello',
        attachments: [{ name: 'a.txt', path: '/tmp/a.txt', size: 10, mime: 'text/plain', is_image: false }],
        createdAt: '2025-01-01T00:00:00.000Z',
      },
      {
        id: 'local-a1',
        role: 'assistant',
        content: 'hi there',
        steps: [{ kind: 'tool', title: 'read_file', detail: 'a.txt', status: 'done' }],
        usage: { input_tokens: 10, output_tokens: 20 },
        status: 'ok',
        createdAt: '2025-01-01T00:00:05.000Z',
      },
    ],
  };

  const nativeUpdated = {
    updatedAt: '2025-01-02T00:00:00.000Z',
    messages: [
      { id: 'n-1', nativeId: 'msg_1', role: 'user', content: 'hello\n\n【用户上传的附件（本地路径，可直接读取分析）】\n- a.txt (10 B): /tmp/a.txt' },
      { id: 'n-2', nativeId: 'msg_2', role: 'assistant', content: 'hi there' },
      { id: 'n-3', nativeId: 'msg_3', role: 'user', content: 'follow up' },
      { id: 'n-4', nativeId: 'msg_4', role: 'assistant', content: 'external reply' },
    ],
  };

  const first = mergeNativeCodexSession(local, nativeUpdated);
  assert.equal(first.changed, true);
  assert.equal(first.appendedCount, 2);
  assert.equal(first.session.messages.length, 4);
  assert.equal(first.session.messages[0].id, 'local-u1');
  assert.equal(first.session.messages[0].attachments.length, 1);
  assert.equal(first.session.messages[1].steps.length, 1);
  assert.deepEqual(first.session.messages[1].usage, { input_tokens: 10, output_tokens: 20 });
  assert.equal(first.session.messages[1].status, 'ok');
  assert.equal(first.session.messages[3].content, 'external reply');

  // Repeated sync must be a no-op
  const repeat = mergeNativeCodexSession(first.session, nativeUpdated);
  assert.equal(repeat.changed, false);
  assert.equal(repeat.session.messages.length, 4);

  // Truncated native history must NOT overwrite local record
  const truncated = mergeNativeCodexSession(first.session, {
    updatedAt: '2025-01-03T00:00:00.000Z',
    messages: [{ id: 'n-9', nativeId: 'msg_9', role: 'user', content: 'only one' }],
  });
  assert.equal(truncated.changed, false);
  assert.equal(truncated.session.messages.length, 4);

  // Unaligned / non-contiguous native history (e.g. skipped middle message) must NOT overwrite local record
  const nonContiguous = mergeNativeCodexSession(local, {
    updatedAt: '2025-01-03T00:00:00.000Z',
    messages: [
      { id: 'n-1', role: 'user', content: 'hello' },
      { id: 'n-x', role: 'assistant', content: 'inserted middle' },
      { id: 'n-2', role: 'assistant', content: 'hi there' },
      { id: 'n-3', role: 'user', content: 'extra' },
    ],
  });
  assert.equal(nonContiguous.changed, false);
  assert.equal(nonContiguous.session.messages.length, 2);

  const unaligned = mergeNativeCodexSession(local, {
    updatedAt: '2025-01-03T00:00:00.000Z',
    messages: [
      { id: 'x-1', role: 'user', content: 'different prompt' },
      { id: 'x-2', role: 'assistant', content: 'different answer' },
      { id: 'x-3', role: 'user', content: 'extra' },
    ],
  });
  assert.equal(unaligned.changed, false);
  assert.equal(unaligned.session.messages.length, 2);
});

test('token_stats serves warm cache quickly', async () => {
  const first = await getTokenStats({ range: '7d', backend: 'all' });
  assert.equal(first.ok, true);
  assert.ok(Array.isArray(first.notes));
  assert.ok(!first.summary.unmatchedModels.includes('demo-model-free'));
  assert.ok(!first.summary.unmatchedModels.includes('demo-model-pro-low'));

  const t0 = Date.now();
  const second = await getTokenStats({ range: '7d', backend: 'all' });
  const elapsed = Date.now() - t0;
  assert.equal(second.generatedAt, first.generatedAt);
  assert.ok(elapsed < 50, `Expected cached response <50ms, got ${elapsed}ms`);
});

test('isolated concurrency, Codex lock/merge/prefetch, response_item parsing, and restore protection', async () => {
  const ws = await createIsolatedWorkspace('one-ui-core-');
  try {
    const { stdout } = await runIsolatedScript(ws, `
      import assert from 'node:assert/strict';
      import fs from 'node:fs/promises';
      import path from 'node:path';
      import {
        updateSession,
        sendMessage,
        getSessionDetail,
        runAutoArchiveSweep,
      } from './lib/adapters.mjs';
      import { readNativeHistoryDetail } from './lib/native_history.mjs';
      import {
        setAutoArchived,
        getAutoArchiveFile,
        getAutoArchiveEntry,
      } from './lib/auto_archive.mjs';
      import {
        setManualSessionTitle,
        getSessionTitleFile,
      } from './lib/session_titles.mjs';
      import { withSessionLock, readStoredSession } from './lib/store.mjs';

      const home = process.env.HOME;
      const codexDir = path.join(home, '.codex', 'sessions');
      await fs.mkdir(codexDir, { recursive: true });
      await fs.mkdir('data/sessions/codex', { recursive: true });

      // 1. Concurrent cold-start writes preserve all 12/12 entries
      await Promise.all(Array.from({ length: 12 }, (_, i) => setAutoArchived('codex', 'cold' + i)));
      await Promise.all(Array.from({ length: 12 }, (_, i) => setManualSessionTitle('codex', 'cold' + i, 'Title ' + i)));
      const archDisk = JSON.parse(await fs.readFile(getAutoArchiveFile(), 'utf8'));
      const titleDisk = JSON.parse(await fs.readFile(getSessionTitleFile(), 'utf8'));
      assert.equal(Object.keys(archDisk.sessions).length, 12);
      assert.equal(Object.keys(titleDisk.sessions).length, 12);

      // 2. Codex lock re-entry fix + prefetch read-only + metadata preservation
      async function seed(id) {
        const old = '2025-01-01T00:00:00.000Z';
        const now = '2025-01-02T00:00:00.000Z';
        const session = {
          id,
          backend: 'codex',
          title: 'before',
          updatedAt: old,
          cliSessionId: id,
          messages: [
            {
              id: 'u-1',
              role: 'user',
              content: 'test',
              attachments: [{ name: 'a.txt', path: '/dummy/a.txt', size: 12, mime: 'text/plain', is_image: false }],
              createdAt: old,
            },
          ],
        };
        const lines = [
          { type: 'session_meta', payload: { id } },
          { type: 'event_msg', payload: { type: 'user_message', message: 'test' } },
          { type: 'event_msg', payload: { type: 'agent_message', message: 'reply' } },
        ];
        await fs.writeFile(path.join(codexDir, id + '.jsonl'), lines.map((l) => JSON.stringify({ ...l, timestamp: now })).join('\\n'));
        await fs.writeFile('data/sessions/codex/' + id + '.json', JSON.stringify(session));
      }

      await seed('stale_001');
      await updateSession('codex', 'stale_001', { title: 'after' });
      let lockOk = false;
      await withSessionLock('codex:stale_001', async () => { lockOk = true; });
      assert.equal(lockOk, true);
      const afterRename = await readStoredSession('codex', 'stale_001');
      assert.equal(afterRename.title, 'after');
      assert.equal(afterRename.messages.length, 2);
      assert.equal(afterRename.messages[0].attachments.length, 1);

      // Prefetch must leave file bytes completely unchanged
      await seed('detail_01');
      const beforeBytes = await fs.readFile('data/sessions/codex/detail_01.json', 'utf8');
      const prefetched = await getSessionDetail('codex', 'detail_01', { prefetch: true });
      const afterPrefetchBytes = await fs.readFile('data/sessions/codex/detail_01.json', 'utf8');
      assert.equal(afterPrefetchBytes, beforeBytes);
      assert.equal(prefetched.messages.length, 2);
      assert.equal(prefetched.messages[0].attachments.length, 1);

      // Normal open syncs once, preserves attachments, and is idempotent on repeat
      const opened = await getSessionDetail('codex', 'detail_01');
      assert.equal(opened.messages.length, 2);
      assert.equal(opened.messages[0].attachments.length, 1);
      const afterOpen = await readStoredSession('codex', 'detail_01');
      assert.equal(afterOpen.messages.length, 2);
      assert.equal(afterOpen.messages[0].attachments.length, 1);
      const openedAgain = await getSessionDetail('codex', 'detail_01');
      assert.equal(openedAgain.messages.length, 2);

      // Concurrent sendMessage on stale session: only one accepted, external reply + local message preserved
      await seed('stale_002');
      const [r1, r2] = await Promise.allSettled([
        sendMessage('codex', 'stale_002', { text: 'hello-1' }),
        sendMessage('codex', 'stale_002', { text: 'hello-2' }),
      ]);
      const fulfilled = [r1, r2].filter((r) => r.status === 'fulfilled');
      const rejected = [r1, r2].filter((r) => r.status === 'rejected');
      assert.equal(fulfilled.length, 1);
      assert.equal(rejected.length, 1);
      assert.equal(rejected[0].reason.status, 409);
      const afterSend = await readStoredSession('codex', 'stale_002');
      assert.ok(afterSend.messages.some((m) => m.content === 'test' && m.attachments?.length === 1));
      assert.ok(afterSend.messages.some((m) => m.content === 'reply'));
      assert.ok(afterSend.messages.some((m) => m.content === 'hello-1' || m.content === 'hello-2'));

      // 3. Codex response_item fallback + 1-to-1 same-turn dedup + implicit & explicit cross-turn duplicate text preserved
      const respLines = [
        { type: 'session_meta', payload: { id: 'resp_01' } },
        { type: 'response_item', payload: { type: 'message', role: 'developer', content: [{ type: 'input_text', text: 'sys' }] } },
        { type: 'response_item', payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: '<environment_context><cwd>/tmp</cwd></environment_context>' }] } },
        { type: 'response_item', payload: { type: 'message', role: 'user', id: 'm1', content: [{ type: 'input_text', text: '继续' }] } },
        { type: 'event_msg', payload: { type: 'user_message', message: '继续' } },
        { type: 'event_msg', payload: { type: 'agent_message', message: '处理中' } },
        { type: 'event_msg', payload: { type: 'agent_message', message: '处理中' } },
        { type: 'response_item', payload: { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: '处理中' }] } },
        { type: 'response_item', payload: { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: '处理中' }] } },
        // Second turn WITHOUT explicit turn_context and switching source from response_item to event_msg:
        { type: 'event_msg', payload: { type: 'user_message', message: '继续' } },
        { type: 'response_item', payload: { type: 'message', role: 'assistant', id: 'm4', content: [{ type: 'output_text', text: '好的' }] } },
      ];
      await fs.writeFile(path.join(codexDir, 'resp_01.jsonl'), respLines.map((l) => JSON.stringify({ ...l, timestamp: '2025-01-02T00:00:00.000Z' })).join('\\n'));
      const parsedResp = await readNativeHistoryDetail('codex', 'resp_01');
      assert.equal(parsedResp.messages.length, 5);
      assert.deepEqual(parsedResp.messages.map((m) => [m.role, m.content]), [
        ['user', '继续'],
        ['assistant', '处理中'],
        ['assistant', '处理中'],
        ['user', '继续'],
        ['assistant', '好的'],
      ]);

      // 4. Restored old session stays unarchived across immediate sweep, and count-based overflow archives oldest across backends
      await seed('restore_01');
      await setAutoArchived('codex', 'restore_01');
      await updateSession('codex', 'restore_01', { archived: false });
      assert.equal(Boolean(await getAutoArchiveEntry('codex', 'restore_01')), false);
      await runAutoArchiveSweep('codex', { force: true });
      assert.equal(Boolean(await getAutoArchiveEntry('codex', 'restore_01')), false);

      // 4b. Count-based auto-archive: 14 active sessions across agy+codex, limit 10 -> oldest 4 archived
      const { updateAutoArchiveConfig } = await import('./lib/adapters.mjs');
      await fs.mkdir('data/sessions/agy', { recursive: true });
      const countIds = [];
      for (let i = 0; i < 14; i++) {
        const b = i % 2 === 0 ? 'agy' : 'codex';
        const sid = 'cnt_' + String(i).padStart(2, '0');
        const ts = new Date(Date.UTC(2025, 0, 1 + i)).toISOString();
        const obj = {
          id: sid,
          backend: b,
          title: 'Count ' + i,
          createdAt: ts,
          updatedAt: ts,
          messages: [{ id: 'u' + i, role: 'user', content: 'hi ' + i, createdAt: ts }],
        };
        await fs.writeFile('data/sessions/' + b + '/' + sid + '.json', JSON.stringify(obj));
        countIds.push({ b, id: sid, i });
      }
      const upd = await updateAutoArchiveConfig({ maxSessions: 10 });
      assert.equal(upd.maxSessions, 10);
      assert.ok(upd.archived >= 4, 'expected at least 4 oldest sessions archived, got ' + upd.archived);
      for (const item of countIds.slice(0, 4)) {
        assert.equal(Boolean(await getAutoArchiveEntry(item.b, item.id)), true, 'oldest session should be archived: ' + item.i);
      }
      for (const item of countIds.slice(-6)) {
        assert.equal(Boolean(await getAutoArchiveEntry(item.b, item.id)), false, 'newest session must stay active: ' + item.i);
      }
      // Restore limit back to 200 for restart verification
      await updateAutoArchiveConfig({ maxSessions: 200 });

      console.log('CORE_OK');
    `, { ONE_UI_MAX_RUNS: '4' });
    assert.match(stdout, /CORE_OK/);

    // 5. Verify persistence across restart (new Node process): 12 entries + restore protection survive restart
    const { stdout: restartOut } = await runIsolatedScript(ws, `
      import assert from 'node:assert/strict';
      import { runAutoArchiveSweep } from './lib/adapters.mjs';
      import { getAutoArchiveEntry, listAutoArchivedForBackend } from './lib/auto_archive.mjs';
      import { getSessionTitleState } from './lib/session_titles.mjs';

      const archived = await listAutoArchivedForBackend('codex');
      assert.equal(archived.filter((x) => x.sessionId.startsWith('cold')).length, 12);
      for (let i = 0; i < 12; i++) {
        const t = await getSessionTitleState('codex', 'cold' + i);
        assert.equal(t?.title, 'Title ' + i);
      }
      await runAutoArchiveSweep('codex');
      assert.equal(Boolean(await getAutoArchiveEntry('codex', 'restore_01')), false);
      console.log('RESTART_OK');
    `);
    assert.match(restartOut, /RESTART_OK/);

    // 6. Corrupted registry file must NOT be overwritten with an empty table
    await fs.writeFile(path.join(ws.dir, 'data', 'session_titles.json'), '{broken json', 'utf8');
    const { stdout: corruptOut } = await runIsolatedScript(ws, `
      import assert from 'node:assert/strict';
      import fs from 'node:fs/promises';
      import { setManualSessionTitle, getSessionTitleFile } from './lib/session_titles.mjs';

      await assert.rejects(setManualSessionTitle('codex', 'x1', 'ShouldFail'));
      const raw = await fs.readFile(getSessionTitleFile(), 'utf8');
      assert.equal(raw, '{broken json');
      console.log('CORRUPT_PRESERVED');
    `);
    assert.match(corruptOut, /CORRUPT_PRESERVED/);
  } finally {
    await ws.cleanup();
  }
});

for (const mode of ['detached']) {
  test(`Codex provider switch: consent, fork, resume, rollback and branch visibility (${mode})`, async () => {
    const workspace = await createIsolatedWorkspace('one-ui-fork-');
    try {
      const mock = path.join(workspace.dir, 'mock-codex.mjs');
      await fs.writeFile(mock, `#!/usr/bin/env node
import fs from 'node:fs';
const args = process.argv.slice(2);
const [parent, prompt] = args.slice(-2);
const provider = args.find(arg => arg.startsWith('model_provider=')).split('=')[1];
const model = args[args.indexOf('-m') + 1];
const id = args[1] === 'fork' ? 'branch-' + prompt : parent;
fs.appendFileSync('calls', [args[1], parent, provider, model].join(' ') + '\\n');
const emit = event => console.log(JSON.stringify(event));
const file = thread => process.env.HOME + '/.codex/sessions/' + thread + '.jsonl';
const history = fs.readFileSync(file(parent), 'utf8').trim().split('\\n').map(JSON.parse);
history[0].payload = { id, model_provider: provider };
history.push({ type: 'turn_context', payload: { model, effort: 'high' } },
  { type: 'event_msg', payload: { type: 'user_message', message: prompt } });
fs.writeFileSync(file(id), history.map(row => JSON.stringify(row)).join('\\n') + '\\n');
emit({ type: 'thread.started', thread_id: id });
if (prompt === 'fail') {
  emit({ type: 'turn.failed', error: { message: 'mock failure' } });
} else if (prompt !== 'incomplete') {
  fs.appendFileSync(file(id), JSON.stringify({ type: 'event_msg', payload: { type: 'agent_message', message: 'reply' } }) + '\\n');
  emit({ type: 'item.completed', item: { type: 'agent_message', text: 'reply' } });
  emit({ type: 'turn.completed' });
}
`, { mode: 0o755 });
      const { stdout } = await runIsolatedScript(workspace, `
        import assert from 'node:assert/strict';
        import fs from 'node:fs/promises';
        import http from 'node:http';
        import { once } from 'node:events';
        import { createStoredSession, readStoredSession } from './lib/store.mjs';
        import { getSessions, getSessionDetail, deleteSession } from './lib/adapters.mjs';
        import { isSessionRunning } from './lib/runners.mjs';
        import { shutdownRunRegistryWatchers } from './lib/run_registry.mjs';
        const create = http.createServer;
        let server;
        http.createServer = (...args) => (server = create(...args));
        await import('./server.mjs');
        await once(server, 'listening');
        const dir = process.env.HOME + '/.codex/sessions';
        await fs.mkdir(dir, { recursive: true });
        const seed = [
          { type: 'session_meta', payload: { id: 'parent', model_provider: 'relay-b' } },
          { type: 'turn_context', payload: { model: 'original', effort: 'low' } },
          { type: 'event_msg', payload: { type: 'user_message', message: 'seed' } },
        ].map(row => JSON.stringify(row)).join('\\n');
        await fs.writeFile(dir + '/parent.jsonl', seed);
        const { id } = await createStoredSession('codex', { cliSessionId: 'parent', model: 'relay-f/demo-general' });
        const read = () => readStoredSession('codex', id);
        const post = async (text, model, codexSwitch, status = 202) => {
          const response = await fetch('http://127.0.0.1:' + server.address().port + '/api/codex/sessions/' + id + '/messages', {
            method: 'POST', headers: { 'X-Requested-With': 'one-ui', 'Content-Type': 'application/json' },
            body: JSON.stringify({ text, model, effort: 'high', codexSwitch }),
          });
          const result = await response.json();
          assert.equal(response.status, status, JSON.stringify(result));
          while (isSessionRunning('codex', id)) await new Promise(resolve => setTimeout(resolve, 20));
          return result;
        };
        const destination = 'relay-f/demo-general';
        const consent = (await post('fail', destination, undefined, 409)).codexSwitch;
        assert.ok(consent);
        await post('fail', destination, 'wrong', 409);
        assert.equal((await read()).messages.length, 0);
        await assert.rejects(fs.access('calls'));
        for (const prompt of ['fail', 'incomplete']) {
          await post(prompt, destination, consent);
          const failed = await read();
          assert.equal(failed.cliSessionId, 'parent');
          assert.equal(failed.model, 'relay-b/original');
          assert.equal(failed.effort, 'low');
          assert.equal(failed.messages.at(-1).status, 'error');
        }
        await post('forward', destination, consent);
        assert.equal((await read()).cliSessionId, 'branch-forward');
        assert.equal((await read()).model, destination);
        await post('next', 'relay-f/demo-light');
        assert.equal((await read()).model, 'relay-f/demo-light');
        const reverse = (await post('back', 'relay-b/other', consent, 409)).codexSwitch;
        assert.ok(reverse && reverse !== consent);
        await post('back', 'relay-b/other', reverse);
        assert.equal((await read()).cliSessionId, 'branch-back');
        assert.equal(await fs.readFile(dir + '/parent.jsonl', 'utf8'), seed);
        assert.deepEqual((await fs.readFile('calls', 'utf8')).trim().split('\\n'), [
          'fork parent relay-f demo-general', 'fork parent relay-f demo-general', 'fork parent relay-f demo-general',
          'resume branch-forward relay-f demo-light', 'fork branch-forward relay-b other',
        ]);
        const detail = await getSessionDetail('codex', id);
        assert.equal(detail.messages.length, 11);
        const list = async () => (await getSessions('codex', { includeArchived: true })).sessions.map(row => row.id);
        assert.deepEqual(await list(), [id]);
        await deleteSession('codex', id);
        assert.deepEqual(await list(), []);
        assert.equal(await fs.readFile(dir + '/parent.jsonl', 'utf8'), seed);
        shutdownRunRegistryWatchers();
        server.close();
        console.log('FORK_OK');
      `, { CODEX_BIN: mock, ONE_UI_RUN_MODE: mode, ONE_UI_PORT: '0', ONE_UI_TITLE_API_BASE: 'http://127.0.0.1:1' });
      assert.match(stdout, /FORK_OK/);
    } finally {
      await workspace.cleanup();
    }
  });
}

for (const mode of ['detached']) {
  test(`AGY uses the native workspace, validates efforts, and reports quota and stream errors (${mode})`, async () => {
    const workspace = await createIsolatedWorkspace('one-ui-agy-');
    try {
      const mock = path.join(workspace.dir, 'mock-agy.mjs');
      await fs.writeFile(mock, `#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';
const args = process.argv.slice(2);
const emit = value => console.log(JSON.stringify(value));
if (args[0] === 'models') {
  fs.appendFileSync(path.join(process.env.ONE_UI_WORKSPACE, 'catalog-calls'), 'models\\n');
  console.log('demo-alpha-xhigh\\tDemo Alpha (XHigh)\\ndemo-model-1-low\\tDemo Model 1 (Low)\\ndemo-model-1-high\\tDemo Model 1 (High)');
} else if (args[0] === 'usage') {
  if (args[1] !== '--json' || process.env.GEMINI_API_KEY) process.exit(2);
  emit({ status: 'SUCCESS', command: { data: { groups: [
    { name: 'Demo Model Group', buckets: [{ id: 'demo-weekly', window: 'weekly', remaining_fraction: 0.5, reset_time: '2026-12-27T00:00:00Z' }] },
    { name: 'Demo Partner Group', buckets: [{ id: 'demo-partner-5h', window: '5h', remaining_fraction: 0 }] },
  ] } } });
} else {
  const prompt = args.at(-1);
  fs.appendFileSync(path.join(process.env.ONE_UI_WORKSPACE, 'calls'), JSON.stringify({ args, cwd: process.cwd() }) + '\\n');
  await new Promise(resolve => setTimeout(resolve, 300));
  if (prompt === 'structured') emit({ event: 'error', error: { details: { message: 'Provider unavailable' } } });
  const result = prompt === 'success' ? { status: 'SUCCESS', response: 'reply' } : { status: 'FAILED' };
  emit({ event: 'result', result });
}
`, { mode: 0o755 });

      await runIsolatedScript(workspace, `
        import assert from 'node:assert/strict';
        import fs from 'node:fs/promises';
        import http from 'node:http';
        import path from 'node:path';
        import { once } from 'node:events';
        import { DatabaseSync } from 'node:sqlite';
        import { pathToFileURL } from 'node:url';
        import { readAgyNativeWorkspace } from './lib/native_history.mjs';
        import { atomicWriteJson, readStoredSession, sessionFilePath } from './lib/store.mjs';
        import { shutdownRunRegistryWatchers } from './lib/run_registry.mjs';

        const nativeDir = path.join(process.env.HOME, '.gemini/antigravity-cli');
        const nativeCwd = path.join(process.cwd(), 'AGY 工作区');
        await fs.mkdir(nativeDir, { recursive: true });
        await fs.mkdir(nativeCwd);
        const dbPath = path.join(nativeDir, 'conversation_summaries.db');
        const db = new DatabaseSync(dbPath);
        db.exec('CREATE TABLE conversation_summaries (conversation_id TEXT, title TEXT, preview TEXT, last_modified_time TEXT)');
        db.exec("INSERT INTO conversation_summaries VALUES ('fresh', 'Imported AGY conversation', '', '2026-12-26T00:00:00Z')");
        assert.equal(readAgyNativeWorkspace('fresh'), '');
        db.exec('ALTER TABLE conversation_summaries ADD COLUMN workspace_uris TEXT');
        const workspaceUri = pathToFileURL(nativeCwd).href;
        const uris = JSON.stringify([workspaceUri, workspaceUri + '/', 'file://elsewhere/project', 'file:///broken%ZZ']);
        db.prepare("UPDATE conversation_summaries SET workspace_uris = ? WHERE conversation_id = 'fresh'").run(uris);
        const insert = db.prepare('INSERT INTO conversation_summaries VALUES (?, ?, ?, ?, ?)');
        insert.run('legacy', 'Legacy import', '', '2026-12-26T00:00:00Z', uris);
        insert.run('multi', 'Multiple roots', '', '2026-12-26T00:00:00Z', JSON.stringify([workspaceUri, 'file:///another']));
        db.close();
        const originalDb = await fs.readFile(dbPath);
        assert.equal(readAgyNativeWorkspace('fresh'), nativeCwd);
        assert.equal(readAgyNativeWorkspace('multi'), '');

        await atomicWriteJson(sessionFilePath('agy', 'legacy'), {
          id: 'legacy', backend: 'agy', cliSessionId: 'legacy', cwd: process.cwd(),
          model: 'demo-alpha', effort: 'xhigh', messages: [],
        });

        const create = http.createServer;
        let server;
        http.createServer = (...args) => (server = create(...args));
        await import('./server.mjs');
        await once(server, 'listening');
        const base = 'http://127.0.0.1:' + server.address().port + '/api/agy';
        const endpoint = id => base + '/sessions/' + id;
        const headers = { 'X-Requested-With': 'one-ui', 'Content-Type': 'application/json' };
        const settingsFiles = [
          [path.join(nativeDir, 'settings.json'), JSON.stringify({ model: 'Demo Alpha (XHigh)' })],
          [path.join(process.env.HOME, '.codex/config.toml'), '# Codex fixture'],
          [path.join(process.env.HOME, '.pi/agent/settings.json'), '{"defaultThinkingLevel":"off"}'],
        ];
        for (const [file, contents] of settingsFiles) {
          await fs.mkdir(path.dirname(file), { recursive: true });
          await fs.writeFile(file, contents);
        }
        for (const backend of ['agy', 'codex', 'opencode']) {
          const updated = await fetch('http://127.0.0.1:' + server.address().port + '/api/' + backend + '/models', {
            method: 'PATCH', headers, body: JSON.stringify({ model: 'demo-model-1', effort: 'low' }),
          });
          assert.equal(updated.status, 405);
          assert.equal(updated.headers.get('allow'), 'GET');
        }
        for (const [file, contents] of settingsFiles) {
          assert.deepEqual(await fs.readFile(file), Buffer.from(contents));
        }
        const invalidStats = await fetch('http://127.0.0.1:' + server.address().port + '/api/token-stats?backend=unknown');
        assert.equal(invalidStats.status, 404);
        const post = (id, text, options = {}) => fetch(endpoint(id) + '/messages', {
          method: 'POST', headers, body: JSON.stringify({ text, ...options }),
        });
        const run = async (id, text, options) => {
          const response = await post(id, text, options);
          assert.equal(response.status, 202, await response.text());
          const events = await fetch(endpoint(id) + '/events', { signal: AbortSignal.timeout(5000) });
          return (await events.text()).split('\\n')
            .filter(line => line.startsWith('data: '))
            .map(line => JSON.parse(line.slice(6)));
        };

        const usage = await (await fetch(base + '/usage?refresh=1')).json();
        assert.equal(usage.ok, true, JSON.stringify(usage));
        assert.deepEqual(usage.groups.map(group => group.name), ['Demo Model Group', 'Demo Partner Group']);
        assert.equal(usage.groups[0].buckets[0].percent, 50);
        assert.equal(usage.groups[1].buckets[0].percent, 0);
        assert.equal(usage.groups[1].buckets[0].reset_bj, '');

        const model = 'demo-model-1';
        const bad = await post('fresh', 'invalid', { model, effort: 'xhigh' });
        assert.equal(bad.status, 400);
        assert.match((await bad.json()).error, /xhigh/);
        assert.equal(await readStoredSession('agy', 'fresh'), null);
        await assert.rejects(fs.access('calls'), { code: 'ENOENT' });

        await run('fresh', 'success', { model, effort: 'high' });
        assert.equal((await readStoredSession('agy', 'fresh')).messages.at(-1).content, 'reply');

        for (const [prompt, error] of [['structured', 'Provider unavailable'], ['status', 'AGY 执行失败（FAILED）']]) {
          const events = await run('legacy', prompt, { model });
          assert.equal(events.find(event => event.type === 'error')?.message, error);
          assert.equal(events.find(event => event.type === 'done')?.error, error);
          const session = await readStoredSession('agy', 'legacy');
          assert.equal(session.cwd, nativeCwd);
          assert.equal(session.effort, 'low');
          assert.equal(session.messages.at(-1).status, 'error');
        }

        const calls = (await fs.readFile('calls', 'utf8')).trim().split('\\n').map(JSON.parse);
        assert.deepEqual(calls.map(({ args, cwd }) => [
          cwd, args[args.indexOf('--conversation') + 1], args[args.indexOf('--model') + 1],
        ]), [
          [nativeCwd, 'fresh', 'demo-model-1-high'],
          [nativeCwd, 'legacy', 'demo-model-1-low'],
          [nativeCwd, 'legacy', 'demo-model-1-low'],
        ]);
        assert.equal(await fs.readFile('catalog-calls', 'utf8'), 'models\\n');
        assert.deepEqual(await fs.readFile(dbPath), originalDb);
        shutdownRunRegistryWatchers();
        await new Promise(resolve => server.close(resolve));
      `, {
        AGY_BIN: mock,
        GEMINI_API_KEY: 'mock-key-must-not-reach-subscription-quota',
        ONE_UI_RUN_MODE: mode,
        ONE_UI_PORT: '0',
        ONE_UI_TITLE_API_BASE: 'http://127.0.0.1:1',
      });
    } finally {
      await workspace.cleanup();
    }
  });
}

test('sandbox images require an assistant image reference in the requested session', async () => {
  const workspace = await createIsolatedWorkspace('one-ui-images-');
  const images = path.join(workspace.dir, 'data', 'images');
  try {
    await fs.mkdir(images, { recursive: true });
    const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=', 'base64');
    for (const name of ['测试 图.png', 'hidden.png', 'user.png', 'code.png', 'fence.png']) {
      await fs.writeFile(path.join(images, name), png);
    }
    await fs.writeFile(path.join(images, 'fake.png'), 'not an image');
    await fs.symlink('hidden.png', path.join(images, 'link.png'));
    await runIsolatedScript(workspace, `
      import assert from 'node:assert/strict';
      import http from 'node:http';
      import { once } from 'node:events';
      import { createStoredSession, mutateStoredSession } from './lib/store.mjs';
      import { shutdownRunRegistryWatchers } from './lib/run_registry.mjs';
      const { id } = await createStoredSession('codex');
      const other = await createStoredSession('codex');
      const image = name => '![效果](sandbox:/mnt/data/' + name + ')';
      const valid = '测试%20图.png';
      const forbidden = ['link.png', '../outside.png', '%2e%2e/outside.png', 'file.svg'];
      await mutateStoredSession('codex', id, session => {
        session.messages.push({ role: 'user', content: image('user.png') }, {
          role: 'assistant', content: [image(valid), ...forbidden.map(image), image('fake.png'),
            '\\x60' + image('code.png') + '\\x60', '\\x60\\x60\\x60md', image('fence.png'), '\\x60\\x60\\x60'].join('\\n'),
        });
      });
      const create = http.createServer;
      let server;
      http.createServer = (...args) => (server = create(...args));
      await import('./server.mjs');
      await once(server, 'listening');
      const request = (name, extra = {}, method = 'GET') => {
        const params = new URLSearchParams({ path: 'sandbox:/mnt/data/' + name, backend: 'codex', sid: id, ...extra });
        return fetch('http://127.0.0.1:' + server.address().port + '/api/file?' + params, { method });
      };
      const view = await request(valid);
      assert.equal(view.status, 200);
      assert.equal(view.headers.get('content-type'), 'image/png');
      assert.match(view.headers.get('content-disposition'), /^inline/);
      assert.equal(Buffer.from(await view.arrayBuffer()).toString('base64'), '${png.toString('base64')}');
      const download = await request(valid, { download: '1' }, 'HEAD');
      assert.match(download.headers.get('content-disposition'), /^attachment/);
      assert.equal((await request(valid, { sid: other.id })).status, 403);
      assert.equal((await request(valid, { sid: '' })).status, 403);
      assert.equal((await request(valid, { preview: '1' })).status, 403);
      assert.equal((await request('fake.png')).status, 415);
      const mislabeled = await request('fake.png', { download: '1' });
      assert.equal(mislabeled.status, 200);
      assert.match(mislabeled.headers.get('content-disposition'), /^attachment/);
      assert.equal(mislabeled.headers.get('content-type'), 'application/octet-stream');
      assert.equal(await mislabeled.text(), 'not an image');
      for (const name of [...forbidden, 'user.png', 'hidden.png', 'code.png', 'fence.png']) {
        assert.equal((await request(name)).status, 403, name);
      }
      shutdownRunRegistryWatchers();
      server.close();
    `, { ONE_UI_SANDBOX_DIR: images, ONE_UI_PORT: '0' });
  } finally {
    await workspace.cleanup();
  }
});

test('sandbox files require an explicit assistant link and restrict preview, size and paths', async () => {
  const workspace = await createIsolatedWorkspace('one-ui-files-');
  const files = path.join(workspace.dir, 'exports');
  try {
    await fs.mkdir(files, { recursive: true });
    for (const name of ['规则 V2.json', 'user.json', 'unlinked.json', 'code.json', 'fence.json',
      'unfinished.json', 'wrong.json', 'bare.json', 'report.pdf', 'doc.html', 'hard.json',
      'opendesign.wasm', 'installer.exe', 'archive.custom-format', 'README', '.env.json', 'id_rsa.txt', 'key.pem', 'db.sqlite']) {
      await fs.writeFile(path.join(files, name), '{"ok":true}', { mode: 0o600 });
    }
    await fs.symlink('unlinked.json', path.join(files, 'link.json'));
    await fs.link(path.join(files, 'hard.json'), path.join(files, 'alias.json'));
    await fs.writeFile(path.join(files, 'large.txt'), 'a'.repeat(512 * 1024 + 1));
    const sizes = { 'full.zip': 1024 ** 3, 'huge.zip': 1024 ** 3 + 1, 'empty.txt': 0 };
    for (const [name, size] of Object.entries(sizes)) {
      const file = path.join(files, name);
      await fs.writeFile(file, '');
      await fs.truncate(file, size);
    }
    const largeImage = path.join(files, 'large.png');
    await fs.writeFile(largeImage, Buffer.from('89504e470d0a1a0a', 'hex'));
    await fs.truncate(largeImage, 50 * 1024 * 1024 + 1);
    await runIsolatedScript(workspace, `
      import assert from 'node:assert/strict';
      import http from 'node:http';
      import { once } from 'node:events';
      import { createStoredSession, mutateStoredSession } from './lib/store.mjs';
      import { shutdownRunRegistryWatchers } from './lib/run_registry.mjs';
      const { id } = await createStoredSession('codex');
      const other = await createStoredSession('codex');
      const prefix = 'sandbox:/mnt/data/';
      const valid = '规则%20V2.json';
      const link = name => '[下载](' + prefix + name + ')';
      const denied = ['link.json', 'alias.json', '../outside.json', '%2e%2e/outside.json',
        './README', 'a//b', 'a%00.json', '%ZZ.json'];
      const arbitrary = ['opendesign.wasm', 'installer.exe', 'archive.custom-format', 'README',
        '.env.json', 'id_rsa.txt', 'key.pem', 'db.sqlite'];
      await mutateStoredSession('codex', id, session => {
        session.messages.push({ role: 'user', content: link('user.json') }, {
          role: 'assistant', content: [link(valid), ...denied.map(link), ...arbitrary.slice(1).map(link),
            link('report.pdf'), link('doc.html'),
            ...['missing.json', 'large.txt', 'large.png', 'full.zip', 'huge.zip', 'empty.txt'].map(link),
            prefix + 'bare.json', '!' + link('wrong.json'),
            '\\x60' + link('code.json') + '\\x60', '~~~md', link('fence.json'), '~~~',
            '\\x60\\x60\\x60markdown', link('unfinished.json')].join('\\n'),
          attachments: [{ path: prefix + arbitrary[0], name: arbitrary[0], is_image: false }],
        });
      });
      const create = http.createServer;
      let server;
      http.createServer = (...args) => (server = create(...args));
      await import('./server.mjs');
      await once(server, 'listening');
      const request = (name, extra = {}, method = 'GET') => {
        const params = new URLSearchParams({ path: prefix + name, backend: 'codex', sid: id, ...extra });
        return fetch('http://127.0.0.1:' + server.address().port + '/api/file?' + params, { method });
      };
      try {
        const download = await request(valid, { download: '1' });
        assert.equal(download.status, 200);
        assert.match(download.headers.get('content-disposition'), /^attachment.*%20V2.json$/);
        assert.equal(await download.text(), '{"ok":true}');
        const preview = { preview: '1' };
        const data = await (await request(valid, preview)).json();
        assert.equal(data.path, prefix + valid);
        assert.equal(data.name, '规则 V2.json');
        assert.equal(data.content, '{"ok":true}');
        assert.equal(data.truncated, false);
        const large = await (await request('large.txt', preview)).json();
        assert.equal(large.content.length, 512 * 1024);
        assert.equal(large.truncated, true);
        for (const name of ['report.pdf', 'doc.html']) {
          const head = await request(name, {}, 'HEAD');
          assert.equal(head.status, 200);
          assert.equal(head.headers.get('content-type'), 'application/octet-stream');
          assert.match(head.headers.get('content-disposition'), /^attachment/);
        }
        for (const name of arbitrary) {
          const file = await request(name);
          assert.equal(file.status, 200, name);
          assert.match(file.headers.get('content-disposition'), /^attachment/);
          assert.equal(file.headers.get('content-type'), 'application/octet-stream');
          assert.equal(await file.text(), '{"ok":true}');
          assert.equal((await request(name, { sid: other.id })).status, 403, name);
        }
        assert.equal((await request('report.pdf', preview)).status, 403);
        assert.equal((await request('installer.exe', preview)).status, 403);
        assert.equal((await request(valid, { sid: other.id })).status, 403);
        assert.equal((await request(valid, { ...preview, sid: other.id })).status, 403);
        assert.equal((await request(valid, { backend: '' })).status, 403);
        for (const paramsFor of [name => ({}), name => ({ path: ${JSON.stringify(files)} + '/' + name })]) {
          const full = await request('full.zip', paramsFor('full.zip'), 'HEAD');
          assert.equal(full.status, 200);
          assert.equal(full.headers.get('content-length'), String(1024 ** 3));
          const huge = await request('huge.zip', paramsFor('huge.zip'));
          assert.equal(huge.status, 413);
          assert.match((await huge.json()).error, /1 GiB/);
          const empty = await request('empty.txt', paramsFor('empty.txt'));
          assert.equal(empty.status, 200);
          assert.equal(await empty.text(), '');
          const imageParams = paramsFor('large.png');
          assert.equal((await request('large.png', imageParams, 'HEAD')).status, 413);
          assert.equal((await request('large.png', { ...imageParams, download: '1' }, 'HEAD')).status, 200);
        }
        assert.equal((await request('missing.json')).status, 404);
        for (const name of [...denied, 'unlinked.json', 'user.json', 'code.json', 'fence.json',
          'unfinished.json', 'wrong.json', 'bare.json', '规则 V2.json']) {
          assert.equal((await request(name)).status, 403, name);
        }
      } finally {
        shutdownRunRegistryWatchers();
        server.close();
      }
    `, { ONE_UI_SANDBOX_DIR: files, ONE_UI_PORT: '0' });
  } finally {
    await workspace.cleanup();
  }
});

test('server HTTP integration: CSP, theme-init, tasks, archived sessions, business status codes, security guards, graceful shutdown', async () => {
  const ws = await createIsolatedWorkspace('one-ui-http-');
  const port = 18215 + Math.floor(Math.random() * 500);
  const baseUrl = `http://127.0.0.1:${port}`;
  const internalFile = path.join(ws.dir, 'data', 'internal_guard_check.json');
  const missingInternalFile = path.join(ws.dir, 'data', 'definitely_missing_file.json');
  await fs.mkdir(path.dirname(internalFile), { recursive: true });
  await fs.writeFile(internalFile, JSON.stringify({ secret: true }), 'utf8');

  const ports={...process.env,ONE_UI_FRONT_PORT:String(port+2),ONE_UI_EDGE_PORT:String(port),ONE_UI_API_PORT:String(port+1)};
  const frontend=spawn(process.execPath,['frontend/server.mjs'],{env:ports});
  const edge=spawn(process.execPath,['ingress/server.mjs'],{env:ports});
  const child = spawn(process.execPath, ['--input-type=module','-e',`
    import { BACKENDS } from './lib/runners.mjs';
    BACKENDS.hermes.candidates = [];
    BACKENDS.hermes.cmdName = '__nonexistent_hermes_cli__';
    await import('./server.mjs');
  `], {
    cwd: ws.dir,
    env: {
      PATH: process.env.PATH || '/usr/local/bin:/usr/bin:/bin',
      HOME: ws.homeDir,
      ONE_UI_WORKSPACE: ws.dir,
      ONE_UI_WORKER_LAUNCHER: 'spawn',
      ONE_UI_HOST: '127.0.0.1',
      ONE_UI_PORT: String(port+1),
      ONE_UI_MAX_RUNS: '1',
      CODEX_BIN: '/bin/sleep',
      HERMES_BIN: '/nonexistent/hermes-missing',
      AGY_BIN: '/bin/true',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });

  try {
    await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('server startup timeout')), 10_000);
      let out = '';
      child.stdout.setEncoding('utf8');
      child.stdout.on('data', (chunk) => {
        out += chunk;
        if (out.includes('listening on')) {
          clearTimeout(timer);
          resolve();
        }
      });
      child.once('exit', (code) => {
        clearTimeout(timer);
        reject(new Error(`server exited early with code=${code}`));
      });
    });

    // 1. HTML pages must have zero inline <script> under script-src 'self'
    for (const p of ['/', '/stats.html']) {
      const res = await fetch(`${baseUrl}${p}`);
      assert.equal(res.status, 200);
      const csp = res.headers.get('content-security-policy') || '';
      assert.match(csp, /script-src 'self'/);
      const html = await res.text();
      if (p === '/') assert.match(html, /<script type="module" src="\/app\.js(?:\?[^"]*)?"><\/script>/);
      assert.match(html, /\/theme-init\.js/);
      assert.equal(/<script(?![^>]*\bsrc=)[^>]*>/i.test(html), false, `${p} should not contain inline <script>`);
    }

    // 2. /theme-init.js served cleanly
    const themeJs = await fetch(`${baseUrl}/theme-init.js`);
    assert.equal(themeJs.status, 200);
    assert.match(themeJs.headers.get('content-type') || '', /javascript/);

    for (const asset of ['/app.js', '/js/sse.js', '/js/markdown.js']) {
      const response = await fetch(baseUrl + asset, { method: 'HEAD' });
      assert.equal(response.status, 200);
      assert.match(response.headers.get('content-type'), /javascript/);
      assert.equal(response.headers.get('cache-control'), 'no-cache');
    }

    // 3. /api/health returns workspaceDir
    const health = await (await fetch(`${baseUrl}/api/health`)).json();
    assert.equal(health.workspaceDir, ws.dir);

    // 4. /api/tasks returns O(1) active task list
    const tasksRes = await fetch(`${baseUrl}/api/tasks`);
    assert.equal(tasksRes.status, 200);
    const tasksBody = await tasksRes.json();
    assert.equal(tasksBody.ok, true);
    assert.ok(Array.isArray(tasksBody.tasks));

    // 5. Archived sessions visible on includeArchived=1 and internal registry path not leaked
    const hermesArch = await (await fetch(`${baseUrl}/api/hermes/sessions?includeArchived=1`)).json();
    assert.equal(hermesArch.autoArchive?.registry, undefined);
    assert.equal(hermesArch.autoArchive?.mode, 'count');
    assert.equal(hermesArch.autoArchive?.maxSessions, 200);

    // 5b. Auto-archive limit settings API: GET default, CSRF check, validation, PATCH persistence
    const archGet = await (await fetch(`${baseUrl}/api/settings/auto-archive`)).json();
    assert.equal(archGet.ok, true);
    assert.equal(archGet.maxSessions, 200);
    const archNoCsrf = await fetch(`${baseUrl}/api/settings/auto-archive`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ maxSessions: 150 }),
    });
    assert.equal(archNoCsrf.status, 403);
    const archBad = await fetch(`${baseUrl}/api/settings/auto-archive`, {
      method: 'PATCH',
      headers: { 'X-Requested-With': 'one-ui', 'Content-Type': 'application/json' },
      body: JSON.stringify({ maxSessions: 3 }),
    });
    assert.equal(archBad.status, 400);
    const archPatch = await (await fetch(`${baseUrl}/api/settings/auto-archive`, {
      method: 'PATCH',
      headers: { 'X-Requested-With': 'one-ui', 'Content-Type': 'application/json' },
      body: JSON.stringify({ maxSessions: 150 }),
    })).json();
    assert.equal(archPatch.ok, true);
    assert.equal(archPatch.maxSessions, 150);
    const archGet2 = await (await fetch(`${baseUrl}/api/settings/auto-archive`)).json();
    assert.equal(archGet2.maxSessions, 150);

    // 6. CSRF header enforced on write endpoints
    const csrfRes = await fetch(`${baseUrl}/api/agy/sessions`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: '{}',
    });
    assert.equal(csrfRes.status, 403);

    // 7. File endpoint blocks traversal & existing internal data dir (403) and returns 404 for missing file
    const etcRes = await fetch(`${baseUrl}/api/file?path=${encodeURIComponent('/usr/bin/true')}`);
    assert.equal(etcRes.status, 403);
    const internalRes = await fetch(`${baseUrl}/api/file?path=${encodeURIComponent(internalFile)}`);
    assert.equal(internalRes.status, 403);
    const missingRes = await fetch(`${baseUrl}/api/file?path=${encodeURIComponent(missingInternalFile)}`);
    assert.equal(missingRes.status, 404);

    // 8. Missing CLI returns 503 and keeps archived state untouched
    const hCreate = await (await fetch(`${baseUrl}/api/hermes/sessions`, {
      method: 'POST',
      headers: { 'X-Requested-With': 'one-ui', 'Content-Type': 'application/json' },
      body: JSON.stringify({ title: 'Hermes Test' }),
    })).json();
    const hSid = hCreate.session.id;
    await fetch(`${baseUrl}/api/hermes/sessions/${hSid}`, {
      method: 'PATCH',
      headers: { 'X-Requested-With': 'one-ui', 'Content-Type': 'application/json' },
      body: JSON.stringify({ archived: true }),
    });
    const missingCliRes = await fetch(`${baseUrl}/api/hermes/sessions/${hSid}/messages`, {
      method: 'POST',
      headers: { 'X-Requested-With': 'one-ui', 'Content-Type': 'application/json' },
      body: JSON.stringify({ text: 'hi' }),
    });
    const hermesHealth = health.backends.find((b) => b.id === 'hermes');
    assert.equal(hermesHealth?.ok, false);
    assert.equal(missingCliRes.status, 503);
    const hDetail = await (await fetch(`${baseUrl}/api/hermes/sessions/${hSid}`)).json();
    assert.equal(hDetail.session.autoArchived, true);

    // Auto cleanup must check the stored record, even when the caller's timestamp matches.
    const discardHeaders = { 'X-Requested-With': 'one-ui', 'Content-Type': 'application/json' };
    const newEmpty = async () => (await (await fetch(baseUrl + '/api/codex/sessions',
      { method: 'POST', headers: discardHeaders, body: '{}' })).json()).session;
    const discard = (s, stamp = s.updatedAt) => fetch(
      baseUrl + '/api/codex/sessions/' + s.id + '/empty?updatedAt=' + encodeURIComponent(stamp),
      { method: 'DELETE', headers: discardHeaders });
    const extra = await newEmpty();
    assert.equal((await (await discard(extra, 'stale')).json()).deleted, false);
    assert.equal((await (await discard(extra)).json()).deleted, true);
    assert.equal((await (await discard(extra)).json()).deleted, false);
    const used = await newEmpty();
    const file = path.join(ws.dir, 'data/sessions/codex', used.id + '.json');
    const original = JSON.parse(await fs.readFile(file, 'utf8'));
    for (const change of [{ cliSessionId: 'native' }, { codexBranchIds: ['branch'] }, { messages: null },
      { title: '已命名' }, { messages: [{ role: 'user', content: '新消息' }] }]) {
      const expected = { ...original, ...change };
      await fs.writeFile(file, JSON.stringify(expected));
      assert.equal((await (await discard(used)).json()).deleted, false);
      assert.deepEqual(JSON.parse(await fs.readFile(file, 'utf8')), expected);
    }

    // 9. Business error status codes: 409 busy, 429 max concurrent runs, archive preserved on reject
    const headers = { 'X-Requested-With': 'one-ui', 'Content-Type': 'application/json' };
    const sA = (await (await fetch(`${baseUrl}/api/codex/sessions`, { method: 'POST', headers, body: '{}' })).json()).session;
    const sB = (await (await fetch(`${baseUrl}/api/codex/sessions`, { method: 'POST', headers, body: '{}' })).json()).session;
    await fetch(`${baseUrl}/api/codex/sessions/${sB.id}`, {
      method: 'PATCH',
      headers,
      body: JSON.stringify({ archived: true }),
    });

    assert.equal((await (await discard(sB)).json()).deleted, false);

    // Use a dedicated isolated workspace so detached runs from the parent server never interfere.
    const wsBiz = await createIsolatedWorkspace('one-ui-biz-');
    try {
      const sleeper = path.join(wsBiz.dir, 'mock-codex.sh');
      await fs.writeFile(sleeper, '#!/bin/sh\nsleep 30\n', { mode: 0o755 });
      const { stdout: httpBizOut } = await runIsolatedScript(wsBiz, `
      import assert from 'node:assert/strict';
      import http from 'node:http';
      import { once } from 'node:events';
      import { createStoredSession, readStoredSession } from './lib/store.mjs';
      import { setAutoArchived, getAutoArchiveEntry } from './lib/auto_archive.mjs';
      import { stopAllDetachedRunsAndWait as stopAllActiveRunsAndWait } from './lib/run_registry.mjs';

      const origCreate = http.createServer;
      let srv;
      http.createServer = (...args) => (srv = origCreate(...args));
      await import('./server.mjs');
      await once(srv, 'listening');
      const base = 'http://127.0.0.1:' + srv.address().port;
      const h = { 'X-Requested-With': 'one-ui', 'Content-Type': 'application/json' };

      const a = await createStoredSession('codex');
      const b = await createStoredSession('codex');
      await setAutoArchived('codex', b.id);

      const okRes = await fetch(base + '/api/codex/sessions/' + a.id + '/messages', {
        method: 'POST', headers: h, body: JSON.stringify({ text: 'first' })
      });
      assert.equal(okRes.status, 202);

      const busyRes = await fetch(base + '/api/codex/sessions/' + a.id + '/messages', {
        method: 'POST', headers: h, body: JSON.stringify({ text: 'dup' })
      });
      assert.equal(busyRes.status, 409);

      for(let i=0;i<2;i++){
        const more=await createStoredSession('codex');
        const extra=await fetch(base+'/api/codex/sessions/'+more.id+'/messages',{method:'POST',headers:h,body:JSON.stringify({text:'parallel'})});
        assert.equal(extra.status,202);
      }
      const limitRes = await fetch(base + '/api/codex/sessions/' + b.id + '/messages', {
        method: 'POST', headers: h, body: JSON.stringify({ text: 'over-limit' })
      });
      assert.equal(limitRes.status, 202);
      assert.equal((await limitRes.json()).queued,true);
      assert.equal(Boolean(await getAutoArchiveEntry('codex', b.id)), true);
      assert.equal((await readStoredSession('codex', b.id)).messages.length, 0);

      await stopAllActiveRunsAndWait(3000);

      // Missing CLI returns 503 and preserves archive state
      const { BACKENDS } = await import('./lib/runners.mjs');
      BACKENDS.hermes.candidates = ['/nonexistent/hermes'];
      BACKENDS.hermes.cmdName = '__nonexistent_hermes_cli__';
      const hSess = await createStoredSession('hermes');
      await setAutoArchived('hermes', hSess.id);
      const cliRes = await fetch(base + '/api/hermes/sessions/' + hSess.id + '/messages', {
        method: 'POST', headers: h, body: JSON.stringify({ text: 'no-cli' })
      });
      assert.equal(cliRes.status, 503);
      assert.equal(Boolean(await getAutoArchiveEntry('hermes', hSess.id)), true);

      srv.close();
      console.log('HTTP_BIZ_OK');
    `, {
      PATH: '/usr/bin:/bin',
      ONE_UI_HOST: '127.0.0.1',
      ONE_UI_PORT: '0',
      ONE_UI_MAX_RUNS: '1',
      CODEX_BIN: sleeper,
      HERMES_BIN: '/nonexistent/hermes',
      AGY_BIN: '/nonexistent/agy',
    });
    assert.match(httpBizOut, /HTTP_BIZ_OK/);
    } finally {
      await wsBiz.cleanup();
    }

    // Hermes cmd args: create passes -m/--reasoning; resume omits them and relies on gateway policy sync
    const { stdout: hermesArgsOut } = await runIsolatedScript(ws, `
      import assert from 'node:assert/strict';
      import { buildHermesCmdArgs, syncHermesResumePolicy } from './middleware/hermes/lib/backends/hermes.mjs';

      const fresh = buildHermesCmdArgs({
        session: { cliSessionId: '', model: 'demo-fast', effort: 'max' },
        model: 'demo-fast',
        effort: 'max',
        text: 'hello',
      });
      assert.equal(fresh.isResume, false);
      assert.ok(fresh.cmdArgs.includes('-m'));
      assert.ok(fresh.cmdArgs.includes('demo-fast'));
      assert.ok(fresh.cmdArgs.includes('--reasoning'));
      assert.ok(fresh.cmdArgs.includes('max'));
      assert.equal(fresh.cmdArgs.includes('--resume'), false);

      const resumed = buildHermesCmdArgs({
        session: { cliSessionId: 'local-abc123', model: 'demo-fast', effort: 'max' },
        model: 'demo-general',
        effort: 'low',
        text: 'continue',
      });
      assert.equal(resumed.isResume, true);
      assert.equal(resumed.cmdArgs.includes('-m'), false);
      assert.equal(resumed.cmdArgs.includes('--reasoning'), false);
      assert.ok(resumed.cmdArgs.includes('--resume'));
      assert.ok(resumed.cmdArgs.includes('local-abc123'));

      const skipped = await syncHermesResumePolicy({
        sessionId: 'local-abc123',
        model: 'default',
        effort: 'default',
        prevModel: 'default',
        prevEffort: 'default',
      });
      assert.equal(skipped.ok, true);
      assert.equal(skipped.skipped, true);

      await assert.rejects(
        () => syncHermesResumePolicy({
          sessionId: 'local-abc123',
          model: 'demo-general',
          effort: 'default',
          prevModel: 'demo-fast',
          prevEffort: 'default',
        }),
        (err) => err?.status === 503 && err?.code === 'HERMES_POLICY_SYNC_UNAVAILABLE'
      );

      console.log('HERMES_RESUME_ARGS_OK');
    `, {
      PATH: '/usr/bin:/bin',
      HERMES_AGENT_DIR: '/nonexistent/hermes-agent',
    });
    assert.match(hermesArgsOut, /HERMES_RESUME_ARGS_OK/);
    void sA;
    void sB;
  } finally {
    frontend.kill();edge.kill();
    const exitCode = await new Promise((resolve) => {
      const killTimer = setTimeout(() => {
        child.kill('SIGKILL');
        resolve(-1);
      }, 8000);
      child.once('exit', (code) => {
        clearTimeout(killTimer);
        resolve(code);
      });
      child.kill('SIGTERM');
    });
    await ws.cleanup();
    assert.equal(exitCode, 0, `server should exit cleanly with code 0, got ${exitCode}`);
  }
});

test('cross-process session file lock serializes concurrent writers without losing messages', async () => {
  const ws = await createIsolatedWorkspace('one-ui-lock-');
  try {
    const { stdout: initOut } = await runIsolatedScript(ws, `
      import { createStoredSession } from './lib/store.mjs';
      const s = await createStoredSession('codex', { title: 'LockTest' });
      console.log(s.id);
    `);
    const sid = initOut.trim().split('\n').pop();
    const workers = [0, 1, 2, 3].map((wid) =>
      runIsolatedScript(ws, `
        import { mutateStoredSession } from './lib/store.mjs';
        for (let i = 0; i < 8; i++) {
          await mutateStoredSession('codex', ${JSON.stringify(sid)}, (s) => {
            s.messages.push({ id: 'w${wid}-' + i, role: 'user', content: 'msg-${wid}-' + i });
          });
        }
      `)
    );
    await Promise.all(workers);

    const { stdout: checkOut } = await runIsolatedScript(ws, `
      import assert from 'node:assert/strict';
      import { readStoredSession } from './lib/store.mjs';
      const s = await readStoredSession('codex', ${JSON.stringify(sid)});
      assert.equal(s.messages.length, 32);
      const ids = new Set(s.messages.map((m) => m.id));
      assert.equal(ids.size, 32);
      console.log('LOCK_32_OK');
    `);
    assert.match(checkOut, /LOCK_32_OK/);
  } finally {
    await ws.cleanup();
  }
});

test('detached Hermes validates attachments and steering and preserves tool results across server restart', async () => {
  const ws = await createIsolatedWorkspace('one-ui-survive-');
  const mockCli = path.join(ws.dir, 'mock-hermes-stream.mjs');
  await fs.writeFile(
    mockCli,
    `#!/usr/bin/env node
import assert from 'node:assert/strict';
const args = process.argv.slice(2);
assert.equal(args.includes('--image'), false);
assert.ok(args.at(-1).includes('notes.txt'));
const parts = ['[P1]', '[P2]', '[P3]', '[P4]', '[P5]', '[P6]'];
console.log(JSON.stringify({ type: 'system', subtype: 'init', session_id: 'mock-hermes-001' }));
console.log(JSON.stringify({ type: 'tool_use', name: 'read_file', tool_call_id: 'read-notes', input: { path: 'notes.txt' } }));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
(async () => {
  for (const part of parts) {
    console.log(JSON.stringify({ type: 'text', text: part }));
    await sleep(350);
  }
  console.log(JSON.stringify({ type: 'tool_result', name: 'read_file', tool_call_id: 'read-notes', output: 'note contents', is_error: false, duration_ms: 25 }));
  console.log(JSON.stringify({ type: 'result', session_id: 'mock-hermes-001', text: parts.join('') }));
})();
`,
    { mode: 0o755 }
  );

  const startServer = async (port) => {
    const srvChild = spawn(process.execPath, [path.join(ws.dir, 'server.mjs')], {
      cwd: ws.dir,
      env: {
        PATH: process.env.PATH || '/usr/local/bin:/usr/bin:/bin',
        HOME: ws.homeDir,
        ONE_UI_WORKSPACE: ws.dir,
        ONE_UI_HOST: '127.0.0.1',
        ONE_UI_PORT: String(port),
        ONE_UI_RUN_MODE: 'detached',
        ONE_UI_WORKER_LAUNCHER: 'spawn',
        HERMES_BIN: mockCli,
        CODEX_BIN: '/nonexistent/codex',
        AGY_BIN: '/nonexistent/agy',
      },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('server start timeout')), 10_000);
      let out = '';
      srvChild.stdout.setEncoding('utf8');
      srvChild.stdout.on('data', (chunk) => {
        out += chunk;
        if (out.includes('listening on')) {
          clearTimeout(timer);
          resolve();
        }
      });
      srvChild.once('exit', (code) => {
        clearTimeout(timer);
        reject(new Error(`server exited early: ${code}`));
      });
    });
    return srvChild;
  };

  const stopServer = (srvChild) =>
    new Promise((resolve) => {
      const t = setTimeout(() => {
        srvChild.kill('SIGKILL');
        resolve(-1);
      }, 6000);
      srvChild.once('exit', (code) => {
        clearTimeout(t);
        resolve(code);
      });
      srvChild.kill('SIGTERM');
    });

  const port1 = 18800 + Math.floor(Math.random() * 400);
  const port2 = port1 + 1;
  const h = { 'X-Requested-With': 'one-ui', 'Content-Type': 'application/json' };
  let srv1 = null;
  let srv2 = null;

  try {
    srv1 = await startServer(port1);
    const base1 = `http://127.0.0.1:${port1}`;
    const created = await (await fetch(`${base1}/api/hermes/sessions`, {
      method: 'POST', headers: h, body: JSON.stringify({ title: 'Survive Restart' }),
    })).json();
    const sid = created.session.id;

    const upload = (backend, name, body) => fetch(`${base1}/api/${backend}/upload`, {
      method: 'POST',
      headers: { 'X-Requested-With': 'one-ui', 'Content-Type': 'application/octet-stream', 'X-Filename': name },
      body,
    });
    const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=', 'base64');
    const rejectedUpload = await upload('hermes', 'picture.png', png);
    assert.equal(rejectedUpload.status, 400);
    assert.match((await rejectedUpload.json()).error, /不支持图片附件/);
    const uploadDir = path.join(ws.dir, 'data', 'uploads');
    assert.deepEqual(await fs.readdir(uploadDir).catch((err) => {
      if (err.code === 'ENOENT') return [];
      throw err;
    }), []);

    const picture = await upload('codex', 'picture.png', png);
    assert.equal(picture.status, 200);
    const pictureAttachment = await picture.json();
    const sessionUrl = `${base1}/api/hermes/sessions/${sid}`;
    const post = (endpoint, body) => fetch(`${sessionUrl}/${endpoint}`, {
      method: 'POST', headers: h, body: JSON.stringify(body),
    });
    const rejectedSend = await post('messages', {
      text: 'go', attachments: [{ ...pictureAttachment, name: 'picture.txt', is_image: false, mime: 'text/plain' }],
    });
    assert.equal(rejectedSend.status, 400);
    assert.match((await rejectedSend.json()).error, /不支持图片附件/);
    assert.deepEqual((await (await fetch(sessionUrl)).json()).messages, []);

    const notes = await upload('hermes', 'notes.txt', 'note contents');
    assert.equal(notes.status, 200);
    const sendRes = await post('messages', { text: 'go', attachments: [await notes.json()] });
    assert.equal(sendRes.status, 202);
    const { runId } = await sendRes.json();

    // Wait briefly so worker outputs first chunk(s), then restart Web server mid-flight!
    await new Promise((r) => setTimeout(r, 500));
    const active = await (await fetch(`${base1}/api/tasks`)).json();
    assert.equal(active.tasks.some((task) => task.backend === 'hermes' && task.id === sid), true);
    const steer = await post('steer', { text: 'clarify' });
    assert.equal(steer.status, 409);
    assert.match((await steer.json()).error, /排队执行/);
    await assert.rejects(fs.access(path.join(ws.dir, 'data', 'runs', runId, 'commands.jsonl')), { code: 'ENOENT' });

    const exit1 = await stopServer(srv1);
    srv1 = null;
    assert.equal(exit1, 0);

    // Start Server #2 against the same workspace while detached worker is still streaming
    srv2 = await startServer(port2);
    const base2 = `http://127.0.0.1:${port2}`;

    // Reconnect SSE on Server #2 and reconstruct streamed text exactly as frontend does
    const sseRes = await fetch(`${base2}/api/hermes/sessions/${sid}/events`);
    assert.equal(sseRes.status, 200);
    const reader = sseRes.body.getReader();
    const decoder = new TextDecoder();
    let buf = '';
    let streamedText = '';
    let sawDoneOrIdle = false;
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      buf += decoder.decode(value, { stream: true });
      let idx;
      while ((idx = buf.indexOf('\n\n')) !== -1) {
        const frame = buf.slice(0, idx);
        buf = buf.slice(idx + 2);
        const dataLine = frame.split('\n').find((l) => l.startsWith('data: '));
        if (!dataLine) continue;
        const ev = JSON.parse(dataLine.slice(6));
        if (ev.type === 'snapshot') {
          streamedText = ev.text || '';
          if (ev.done) sawDoneOrIdle = true;
        } else if (ev.type === 'delta') {
          streamedText += ev.text || '';
        } else if (ev.type === 'done' || ev.type === 'idle') {
          sawDoneOrIdle = true;
        }
      }
    }
    assert.equal(sawDoneOrIdle, true);

    // Wait briefly for session detail & tasks cleanup
    await new Promise((r) => setTimeout(r, 300));
    const detail = await (await fetch(`${base2}/api/hermes/sessions/${sid}`)).json();
    const assistant = (detail.messages || []).find((m) => m.role === 'assistant');
    assert.ok(assistant, 'assistant message should be persisted after Web restart');
    assert.equal(assistant.content, '[P1][P2][P3][P4][P5][P6]');
    const readStep = assistant.steps.find((step) => step.key === 'hermes:read-notes');
    assert.ok(readStep, 'session detail should preserve the tool call ID');
    assert.equal(readStep.status, 'done');
    assert.equal(readStep.durationMs, 25);
    assert.match(readStep.detail, /note contents/);
    const storedRaw = JSON.parse(await fs.readFile(path.join(ws.dir, 'data', 'sessions', 'hermes', `${sid}.json`), 'utf8'));
    assert.equal(storedRaw.cliSessionId, 'mock-hermes-001');
    if (streamedText) {
      assert.equal(streamedText, '[P1][P2][P3][P4][P5][P6]', 'SSE reconnect should have zero missing or duplicated chunks');
    }

    const tasks = await (await fetch(`${base2}/api/tasks`)).json();
    assert.equal(tasks.tasks.length, 0);
  } finally {
    if (srv1) await stopServer(srv1);
    if (srv2) await stopServer(srv2);
    await ws.cleanup();
  }
});

test('detached worker supports stop, delete-while-running, and SIGKILL crash recovery', async () => {
  const ws = await createIsolatedWorkspace('one-ui-ctrl-');
  const mockSlow = path.join(ws.dir, 'mock-slow.mjs');
  await fs.writeFile(
    mockSlow,
    `#!/usr/bin/env node
console.log(JSON.stringify({ type: 'system', subtype: 'init', session_id: 'mock-slow-cid' }));
console.log(JSON.stringify({ type: 'text', text: 'partial-before-crash' }));
setTimeout(() => {
  console.log(JSON.stringify({ type: 'result', session_id: 'mock-slow-cid', text: 'never-reached' }));
}, 60000);
`,
    { mode: 0o755 }
  );

  try {
    const { stdout } = await runIsolatedScript(ws, `
      import assert from 'node:assert/strict';
      import { createStoredSession, readStoredSession } from './lib/store.mjs';
      import {
        initRunRegistry,
        reserveDetachedSlot,
        launchDetachedRun,
        stopDetachedRun,
        reconcileRuns,
        isDetachedSessionRunning,
        shutdownRunRegistryWatchers,
      } from './lib/run_registry.mjs';
      import { readRunState, rebuildRunSnapshot } from './lib/run_store.mjs';
      import { deleteSession } from './lib/adapters.mjs';

      const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
      await initRunRegistry();

      // 1) Stop running detached worker cleanly
      const s1 = await createStoredSession('hermes', { title: 'StopMe' });
      const r1 = await reserveDetachedSlot('hermes', s1.id, { session: s1 });
      await launchDetachedRun({ reservation: r1, bin: ${JSON.stringify(mockSlow)}, backend: 'hermes', session: s1, text: 'hi' });
      await sleep(500);
      assert.equal(isDetachedSessionRunning('hermes', s1.id), true);
      const stopped = await stopDetachedRun('hermes', s1.id, { deleted: false });
      assert.equal(stopped, true);
      for (let i = 0; i < 30; i++) {
        if (!isDetachedSessionRunning('hermes', s1.id)) break;
        await sleep(150);
      }
      assert.equal(isDetachedSessionRunning('hermes', s1.id), false);
      const st1 = await readRunState(r1.runId);
      assert.equal(st1.status, 'cancelled');

      // 2) Delete while running does not recreate deleted session file
      const s2 = await createStoredSession('hermes', { title: 'DeleteMe' });
      const r2 = await reserveDetachedSlot('hermes', s2.id, { session: s2 });
      await launchDetachedRun({ reservation: r2, bin: ${JSON.stringify(mockSlow)}, backend: 'hermes', session: s2, text: 'hi' });
      await sleep(500);
      await deleteSession('hermes', s2.id);
      await sleep(800);
      assert.equal(await readStoredSession('hermes', s2.id), null);

      // 3) Crash recovery when worker is SIGKILLed mid-run (plus concurrent reconcile idempotency)
      const s3 = await createStoredSession('hermes', { title: 'CrashMe' });
      const r3 = await reserveDetachedSlot('hermes', s3.id, { session: s3 });
      await launchDetachedRun({ reservation: r3, bin: ${JSON.stringify(mockSlow)}, backend: 'hermes', session: s3, text: 'hi' });
      let st3 = null;
      let partialSaved = false;
      for (let i = 0; i < 30; i++) {
        st3 = await readRunState(r3.runId);
        // Initial status events advance lastSeq before the CLI emits its first text.
        partialSaved = (await rebuildRunSnapshot(r3.runId, st3))?.snapshot.text.includes('partial-before-crash');
        if (st3?.workerPid && partialSaved) break;
        await sleep(150);
      }
      assert.ok(st3?.workerPid, 'workerPid should be recorded');
      try { process.kill(st3.workerPid, 'SIGKILL'); } catch {}
      if (st3.cliPid) { try { process.kill(st3.cliPid, 'SIGKILL'); } catch {} }
      assert.ok(partialSaved, 'mock output must be persisted before the crash');
      await sleep(300);
      await Promise.all([reconcileRuns(), reconcileRuns(), reconcileRuns()]);
      assert.equal(isDetachedSessionRunning('hermes', s3.id), false);
      const st3After = await readRunState(r3.runId);
      assert.equal(st3After.status, 'error');
      const s3After = await readStoredSession('hermes', s3.id);
      const a3List = s3After.messages.filter((m) => m.role === 'assistant');
      assert.equal(a3List.length, 1, 'crash recovery must persist exactly one idempotent assistant message');
      assert.ok(a3List[0].content.includes('partial-before-crash') && a3List[0].content.includes('意外中止'));

      // 4) Monotonic control escalation (delete > stop) & late worker refusal on cancelled slot
      const { writeRunControl, readRunControl } = await import('./lib/run_store.mjs');
      await writeRunControl(r3.runId, 'delete');
      await writeRunControl(r3.runId, 'stop');
      const ctrl3 = await readRunControl(r3.runId);
      assert.equal(ctrl3.action, 'delete', 'stop must never downgrade a persisted delete');

      const { execFile } = await import('node:child_process');
      const { promisify } = await import('node:util');
      const execFileAsync = promisify(execFile);
      await execFileAsync(process.execPath, ['./middleware/hermes/lib/run_worker.mjs', r3.runId], { timeout: 5000 });
      const st3Late = await readRunState(r3.runId);
      assert.equal(st3Late.status, 'error', 'late worker must refuse terminal/claimed run and never regress status');

      shutdownRunRegistryWatchers();
      console.log('CTRL_AND_CRASH_OK');
    `, {
      HERMES_BIN: mockSlow,
      ONE_UI_WORKER_LAUNCHER: 'spawn',
    });
    assert.match(stdout, /CTRL_AND_CRASH_OK/);
  } finally {
    await ws.cleanup();
  }
});

test('formatAgyStepEvent filters noisy internal steps and formats rich tool details', () => {
  assert.equal(formatAgyStepEvent({ step_type: 'user_input', state: 'DONE' }), null);
  assert.equal(formatAgyStepEvent({ step_type: 'system_message', state: 'DONE' }), null);
  assert.equal(formatAgyStepEvent({ step_type: 'agent_response', state: 'DONE' }), null);
  assert.deepEqual(formatAgyStepEvent({ step_type: 'agent_response', state: 'ACTIVE' }), {
    statusOnly: 'AGY 正在思考…',
  });

  const active = formatAgyStepEvent({
    step_index: 4,
    state: 'ACTIVE',
    step_type: 'tool',
    tool_name: 'run_command',
    tool_info: {
      name: 'run_command',
      parameters: { CommandLine: 'npm test', toolSummary: 'Run unit tests' },
    },
  });
  assert.equal(active.step.key, 'agy:4');
  assert.equal(active.step.title, '执行命令 · Run unit tests');
  assert.equal(active.step.detail, '$ npm test');
  assert.equal(active.step.status, 'running');
  assert.match(active.statusLabel, /执行命令：npm test/);

  const done = formatAgyStepEvent({
    step_index: 4,
    state: 'DONE',
    step_type: 'tool',
    tool_name: 'run_command',
    duration_seconds: 0.203,
    tool_info: {
      name: 'run_command',
      parameters: { CommandLine: 'npm test', toolSummary: 'Run unit tests' },
      output: 'Command exited with code 0.\n\nCommand output:\npass 13\n',
    },
  });
  assert.equal(done.step.key, 'agy:4');
  assert.equal(done.step.status, 'done');
  assert.equal(done.step.durationMs, 203);
  assert.match(done.step.detail, /\$ npm test\n→ 退出码 0 · pass 13/);

  const readStep = formatAgyStepEvent({
    step_index: 5,
    state: 'ACTIVE',
    step_type: 'tool',
    tool_name: 'read_file',
    tool_info: {
      parameters: { Path: path.join(WORKSPACE_DIR, 'one-ui/public/app.js'), StartLine: 10, EndLine: 40 },
    },
  });
  assert.equal(readStep.step.title, '读取文件');
  assert.equal(readStep.step.detail, 'one-ui/public/app.js (L10-L40)');
});
