import { layout } from './layout.mjs';
import test from 'node:test';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { execFile, spawn } from 'node:child_process';
import { promisify } from 'node:util';

const exec = promisify(execFile);

// The fixture exercises the JSONL boundary and a detached worker without an installed Pi or credentials.
const fakePi = String.raw`#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';
import { createInterface } from 'node:readline';
const args = process.argv.slice(2);
const arg = (name) => args[args.indexOf(name) + 1];
const catalog = args.includes('--no-session');
fs.appendFileSync('starts', catalog ? 'catalog\n' : 'chat\n');
const sessionId = catalog ? 'catalog' : arg('--session-id');
const sessionFile = catalog ? null : path.join(arg('--session-dir'), 'test.jsonl');
const previous = sessionFile && fs.existsSync(sessionFile) ? fs.readFileSync(sessionFile, 'utf8') : '';
const models = [
  { provider: 'fixture', id: 'plain', reasoning: false },
  { provider: 'fixture', id: 'think', reasoning: true },
];
let model = models[0];
let thinkingLevel = 'off';
let pendingDialog;
const emit = (event) => console.log(JSON.stringify(event));
function reply(text, usage, errorMessage) {
  emit({ type: 'message_start', message: { role: 'assistant' } });
  if (text) emit({ type: 'message_update', assistantMessageEvent: { type: 'text_delta', delta: text } });
  if (text || errorMessage) emit({
    type: 'message_end', message: {
      role: 'assistant', content: errorMessage || !text ? [] : [{ type: 'text', text }],
      usage, stopReason: errorMessage ? 'error' : 'stop', errorMessage,
    },
  });
}
for await (const line of createInterface({ input: process.stdin })) {
  const cmd = JSON.parse(line);
  const respond = (data) => emit({ type: 'response', id: cmd.id, success: true, data });
  switch (cmd.type) {
  case 'get_state':
    respond({ sessionId, sessionFile, model, thinkingLevel, messageCount: previous ? 1 : 0 });
    break;
  case 'get_available_models':
    respond({ models });
    break;
  case 'set_model':
    if (!fs.existsSync('ignore-set-model')) model = models.find(({ id }) => id === cmd.modelId);
    respond(model);
    break;
  case 'get_available_thinking_levels':
    respond({ levels: model.reasoning ? ['off', 'high'] : ['off'] });
    break;
  case 'set_thinking_level':
    thinkingLevel = cmd.level;
    respond();
    break;
  case 'prompt': {
    fs.appendFileSync('prompts', JSON.stringify({ text: cmd.message, previous, thinkingLevel }) + '\n');
    if (['select', 'confirm', 'input', 'editor'].includes(cmd.message)) {
      pendingDialog = cmd;
      emit({ type: 'extension_ui_request', id: 'dialog-' + cmd.message, method: cmd.message });
      break;
    }
    respond({ disposition: 'started' });
    if (cmd.message === 'stop') {
      emit({ type: 'message_start', message: { role: 'assistant' } });
      emit({ type: 'message_update', assistantMessageEvent: { type: 'text_delta', delta: 'before stop' } });
      break;
    }
    if (cmd.message === 'partial' || cmd.message === 'empty-error') {
      reply(cmd.message === 'partial' ? 'partial result' : '', null, 'Provider failed');
      emit({ type: 'agent_settled' });
      break;
    }
    if (cmd.message === 'first') await new Promise(resolve => setTimeout(resolve, 1450));
    const usage = { input: 43, output: 5, cacheRead: 5, cacheWrite: 2 };
    if (cmd.message === 'first') reply('tool round', usage);
    reply('answer', usage);
    fs.appendFileSync(sessionFile, cmd.message + '\n');
    emit({ type: 'agent_settled' });
    break;
  }
  case 'extension_ui_response':
    if (cmd.id !== 'dialog-' + pendingDialog?.message || cmd.cancelled !== true ||
        'value' in cmd || 'confirmed' in cmd) process.exit(5);
    fs.appendFileSync('cancelled-dialogs', pendingDialog.message + '\n');
    emit({ type: 'response', id: pendingDialog.id, success: true, data: { disposition: 'handled' } });
    break;
  }
}
`;

test('Pi verifies resume and effort, counts model responses and cancels extension dialogs', { timeout: 35000 }, async (t) => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'oneui-pi-rpc-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  await layout(dir);
  await fs.copyFile(new URL('../package.json', import.meta.url), path.join(dir, 'package.json'));
  await fs.writeFile(path.join(dir, 'pi.mjs'), fakePi, { mode: 0o700 });
  const env = {
    HOME: dir, PATH: path.dirname(process.execPath) + ':/usr/bin:/bin', TZ: 'Asia/Shanghai',
    PI_BIN: path.join(dir, 'pi.mjs'), PI_CODING_AGENT_DIR: path.join(dir, 'pi-config'),
    AGY_BIN: '/bin/false', CODEX_BIN: '/bin/false', HERMES_BIN: '/bin/false',
    ONE_UI_WORKSPACE: dir, ONE_UI_TITLE_API_BASE: 'http://127.0.0.1:1',
  };
  const worker = spawn(process.execPath, [path.join(dir, 'middleware/pi/lib/run_worker.mjs'), '--pi-resident'], {
    cwd: dir, env, stdio: ['ignore', 'pipe', 'pipe'],
  });
  let workerErr = '';
  worker.stderr.on('data', d => { workerErr += d.toString(); });
  t.after(async () => {
    if (worker.exitCode === null) {
      worker.kill('SIGTERM');
      await new Promise(resolve => {
        const timer = setTimeout(() => { worker.kill('SIGKILL'); resolve(); }, 3000);
        worker.once('close', () => { clearTimeout(timer); resolve(); });
      });
    }
  });
  await exec(process.execPath, ['--input-type=module', '-e', `
    import { setTimeout as delay } from 'node:timers/promises';
    import { residentRequest } from './middleware/pi/lib/resident.mjs';
    for (let i = 0; i < 100; i++) {
      const ok = await residentRequest({ action: 'ping' }, 500).catch(() => null);
      if (ok === 'ok') process.exit(0);
      await delay(50);
    }
    throw new Error('pi resident worker did not become ready');
  `], { cwd: dir, env, timeout: 10000 }).catch(err => {
    throw new Error(err.message + (workerErr ? '\nworker stderr: ' + workerErr : ''));
  });
  await exec(process.execPath, ['--input-type=module', '-e', `
    import assert from 'node:assert/strict';
    import fs from 'node:fs/promises';
    import { setTimeout as delay } from 'node:timers/promises';
    import { BACKENDS, createSession, getSessionDetail, sendMessage, stopSession } from './lib/adapters.mjs';
    import { getTokenStats } from './lib/token_stats.mjs';
    import { mutateStoredSession } from './lib/store.mjs';
    import { readRunState } from './lib/run_store.mjs';
    import { shutdownRunRegistryWatchers } from './lib/run_registry.mjs';

    const sessions = async () => (await createSession('pi')).session.id;
    const start = (sid, text, model = 'fixture/plain', effort = 'off') => sendMessage('pi', sid, { text, model, effort });
    const readReply = async sid => (await getSessionDetail('pi', sid)).messages.at(-1);
    const waitFor = async (read, accept) => {
      for (let i = 0; i < 400; i++) {
        const value = await read();
        if (accept(value)) return value;
        await delay(20);
      }
      assert.fail('Timed out waiting for fixture state');
    };
    const finish = async (sid, run, status) => {
      const state = await waitFor(() => readRunState(run.runId), row => ['done', 'error', 'cancelled'].includes(row?.status));
      assert.equal(state.status, status);
      return readReply(sid);
    };
    const run = async (sid, text, status, ...selection) => finish(sid, await start(sid, text, ...selection), status);
    const prompts = async () => (await fs.readFile('prompts', 'utf8')).trim().split('\\n').map(JSON.parse);
    try {
      assert.deepEqual(Object.keys(BACKENDS), ['agy', 'codex', 'hermes', 'pi', 'opencode']);
      const sid = await sessions();
      const first = await run(sid, 'first', 'done');
      assert.equal(first.usage.modelCalls, 2);
      assert.equal(first.selectionVerified, true);
      assert.equal(await fs.readFile('starts', 'utf8'), 'catalog\\nchat\\n');
      assert.equal((await run(sid, 'resume', 'done', 'fixture/think', 'high')).effort, 'high');
      assert.match((await prompts()).at(-1).previous, /first/);
      const native = 'data/pi/sessions/' + sid + '/test.jsonl';
      await fs.writeFile(native, 'compacted context');
      assert.equal((await run(sid, 'after compaction', 'done')).status, 'ok');
      assert.match((await prompts()).at(-1).previous, /compacted context/);
      assert.equal((await run(sid, 'partial', 'error')).content, 'partial result');
      assert.equal((await readReply(sid)).error, 'Provider failed');
      assert.equal((await run(sid, 'empty-error', 'error')).content, '执行失败：Provider failed');
      const stopped = await start(sid, 'stop');
      await waitFor(() => readRunState(stopped.runId), row => row?.textLen > 0);
      await stopSession('pi', sid);
      const cancelled = await finish(sid, stopped, 'cancelled');
      assert.equal(cancelled.status, 'cancelled');
      assert.equal(cancelled.content, 'before stop');
      await fs.unlink(native);
      assert.equal((await run(sid, 'missing native', 'error')).errorCode, 'PI_HISTORY_MISSING');
      const bad = await sessions();
      const badReply = await run(bad, 'bad effort', 'error', 'fixture/plain', 'high');
      assert.equal(badReply.errorCode, 'PI_UNSUPPORTED_EFFORT');
      assert.equal(badReply.effort, undefined);
      assert.equal(badReply.requestedEffort, 'high');
      assert.equal((await prompts()).length, 6);
      await fs.writeFile('ignore-set-model', '');
      const unchanged = await run(bad, 'must not be submitted', 'error', 'fixture/think');
      assert.equal(unchanged.errorCode, 'PI_MODEL_NOT_APPLIED');
      assert.equal((await prompts()).length, 6);
      await fs.unlink('ignore-set-model');
      for (const dialog of ['select', 'confirm', 'input', 'editor']) {
        assert.equal((await run(bad, dialog, 'error')).errorCode, 'PI_EXTENSION_UI_UNSUPPORTED');
      }
      assert.equal(await fs.readFile('cancelled-dialogs', 'utf8'), 'select\\nconfirm\\ninput\\neditor\\n');
      for (const backend of ['pi', 'all']) {
        const stats = await getTokenStats({ backend, range: 'all', refresh: true });
        assert.equal(stats.backend, backend);
        assert.equal(stats.summary.totalTokens, 220);
        assert.equal(stats.summary.cacheWrite, 8);
        assert.equal(stats.summary.calls, 4);
        assert.equal(stats.summary.pricingMatched, false);
      }
      await assert.rejects(getTokenStats({ backend: 'invalid' }), { code: 'INVALID_BACKEND' });
      assert.equal((await run(bad, 'empty-error', 'error')).status, 'error');
      assert.equal((await run(bad, 'first successful retry', 'done')).status, 'ok');
      await mutateStoredSession('pi', bad, session => {
        session.messages.push({ id: 'legacy', role: 'assistant', createdAt: new Date().toISOString(),
          model: 'fixture/plain', usage: { input_tokens: 10, output_tokens: 2 } });
      });
      const legacy = await getTokenStats({ backend: 'pi', range: 'all', refresh: true });
      assert.equal(legacy.summary.totalTokens, 287);
      assert.equal(legacy.summary.calls, 5);
      assert.ok(legacy.notes.some(note => note.includes('旧 Pi 回复缺少模型调用计数')));
    } finally {
      shutdownRunRegistryWatchers();
    }
  `], {
    cwd: dir,
    timeout: 30000,
    env: {
      HOME: dir, PATH: path.dirname(process.execPath) + ':/usr/bin:/bin', TZ: 'Asia/Shanghai',
      PI_BIN: path.join(dir, 'pi.mjs'), PI_CODING_AGENT_DIR: path.join(dir, 'pi-config'),
      AGY_BIN: '/bin/false', CODEX_BIN: '/bin/false', HERMES_BIN: '/bin/false',
      ONE_UI_WORKSPACE: dir, ONE_UI_WORKER_LAUNCHER: 'spawn', ONE_UI_TITLE_API_BASE: 'http://127.0.0.1:1',
    },
  });
});
