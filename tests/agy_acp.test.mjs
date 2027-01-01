import { layout } from './layout.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { execFile, spawn } from 'node:child_process';
import { promisify } from 'node:util';

import { once } from 'node:events';
import net from 'node:net';
import { createInterface } from 'node:readline';
import { startAgyAcpBridge } from '../middleware/agy/lib/agy_acp_bridge.mjs';

const exec = promisify(execFile);

const agy = String.raw`#!/usr/bin/env node
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { createInterface } from 'node:readline';
const args = process.argv.slice(2);
if (args[0] === 'models') {
  console.log('demo-model-1-high\tDemo Model 1 (High)\ndemo-model-1-low\tDemo Model 1 (Low)');
  process.exit(0);
}
if (args[0] === 'usage') process.exit(1);
if (args.includes('-p')) {
  assert.ok(args.includes('cli-old'));
  console.log(JSON.stringify({ event: 'result', result: { status: 'ok', response: 'legacy reply', conversation_id: 'cli-old' } }));
  process.exit(0);
}
const skipPermissions = process.env.ONE_UI_AGY_SKIP_PERMISSIONS === '1';
assert.deepEqual(args, skipPermissions
  ? ['acp', '--stdio', '--dangerously-skip-permissions']
  : ['acp', '--stdio']);
assert.ok(!process.env.GEMINI_API_KEY);
const write = message => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...message }) + '\n');
const reply = (id, result) => write({ id, result });
const update = (sessionId, update) => write({ method: 'session/update', params: { sessionId, update } });
const log = (method, fields = {}) => fs.appendFileSync('calls.jsonl', JSON.stringify({ method, pid: process.pid, ...fields }) + '\n');
const options = () => [
  { type: 'select', id: 'model', category: 'model', currentValue: 'default-model', options: [{ value: 'demo-model-1' }] },
  { type: 'select', id: 'thought_level', currentValue: 'high', options: [{ value: 'high' }, { value: 'low' }] },
  { type: 'select', id: 'mode', currentValue: 'accept-edits', options: [{ value: 'default' }] },
];
const configs = new Map();
const waiting = new Map();
let next = 0;
for await (const line of createInterface({ input: process.stdin })) {
  const { id, method, params, result } = JSON.parse(line);
  if (!method) {
    const current = waiting.get(id);
    assert.ok(current);
    waiting.delete(id);
    log('permission', result.outcome);
    if (current.ambiguous && result.outcome.outcome === 'cancelled') {
      reply(current.promptId, { stopReason: 'cancelled' });
    }
    if (result.outcome.outcome === 'selected') {
      update(current.sessionId, { sessionUpdate: 'tool_call_update', toolCallId: 'tool', status: 'completed' });
      update(current.sessionId, { sessionUpdate: 'agent_message_chunk',
        content: { type: 'text', text: result.outcome.optionId } });
      reply(current.promptId, { stopReason: 'end_turn', usage: { inputTokens: 10, outputTokens: 5 } });
    }
  } else if (method === 'initialize') {
    log(method);
    reply(id, { protocolVersion: 1, agentCapabilities: { loadSession: true, sessionCapabilities: { resume: {}, close: {} } } });
  } else if (method === 'session/new' || method === 'session/resume') {
    assert.equal(params.cwd, process.cwd());
    assert.deepEqual(params.mcpServers, []);
    const sessionId = params.sessionId || 'native-' + process.pid + '-' + ++next;
    log(method, { sessionId });
    const configOptions = options();
    configs.set(sessionId, configOptions);
    reply(id, { sessionId, configOptions });
  } else if (method === 'session/set_config_option') {
    log(method, { id: params.configId, value: params.value });
    const configOptions = configs.get(params.sessionId);
    configOptions.find(opt => opt.id === params.configId).currentValue = params.value;
    reply(id, { configOptions });
  } else if (method === 'session/prompt') {
    const { sessionId, prompt } = params;
    log(method, { sessionId, text: prompt[0].text });
    if (prompt[0].text === 'crash') process.exit(7);
    const config = configs.get(sessionId);
    assert.equal(config[0].currentValue, 'demo-model-1');
    assert.equal(config[1].currentValue, 'low');
    assert.equal(config[2].currentValue, skipPermissions ? 'accept-edits' : 'default');
    if (skipPermissions) {
      reply(id, { stopReason: 'end_turn' });
      continue;
    }
    update(sessionId, { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'streamed ' } });
    if (prompt[0].text === 'truncated') {
      reply(id, { stopReason: 'max_tokens' });
      continue;
    }
    update(sessionId, { sessionUpdate: 'tool_call', toolCallId: 'tool', status: 'pending',
      title: 'Run a test command', rawInput: { command: 'printf test API_KEY=example-fixture-value' } });
    const rpcId = 'approval-' + sessionId;
    const ambiguous = prompt[0].text === 'ambiguous';
    waiting.set(rpcId, { sessionId, promptId: id, ambiguous });
    write({ id: rpcId, method: 'session/request_permission', params: {
      sessionId, toolCall: { toolCallId: 'tool' },
      options: [
        { optionId: 'allow', name: 'Allow once', kind: 'allow_once' },
        { optionId: 'always', name: 'Always allow', kind: 'allow_always' },
        { optionId: ambiguous ? 'allow' : 'reject', name: 'Reject once', kind: 'reject_once' },
      ],
    } });
  } else if (method === 'session/cancel') {
    log(method, { sessionId: params.sessionId });
    const current = waiting.get('approval-' + params.sessionId);
    if (current && params.sessionId !== 'stuck') reply(current.promptId, { stopReason: 'cancelled' });
  } else if (method === 'session/close') {
    if (params.sessionId === 'stuck') continue;
    configs.delete(params.sessionId);
    reply(id, {});
  } else assert.fail(method);
}
`;

const scenario = String.raw`
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import http from 'node:http';
import { once } from 'node:events';
import { setTimeout as sleep } from 'node:timers/promises';
import { spawn } from 'node:child_process';
import { createStoredSession, readStoredSession } from './lib/store.mjs';
import { shutdownRunRegistryWatchers } from './lib/run_registry.mjs';
import { isSessionRunning } from './lib/runners.mjs';
import { checkAgyAcpBridge } from './middleware/agy/lib/backends/agy_acp.mjs';
import { getAgyTransport } from './middleware/agy/lib/backends/agy_acp.mjs';

let server;
let bridge;
const create = http.createServer;
http.createServer = (...args) => (server = create(...args));
const startBridge = async () => {
  bridge = spawn(process.execPath, ['middleware/agy/lib/run_worker.mjs'], { stdio: ['ignore', 'pipe', 'inherit'] });
  const result = await Promise.race([
    once(bridge.stdout, 'data'),
    once(bridge, 'exit').then(() => assert.fail('Bridge stopped during startup')),
  ]);
  assert.match(String(result[0]), /bridge ready/);
};
const stopBridge = async () => {
  const exited = once(bridge, 'exit');
  bridge.kill('SIGTERM');
  assert.equal((await exited)[0], 0);
  bridge = null;
};
const until = async (check) => {
  for (let i = 0; i < 160; i++) {
    const result = await check();
    if (result) return result;
    await sleep(20);
  }
  assert.fail('Timed out waiting for run state');
};
await import('./server.mjs');
await once(server, 'listening');
const root = 'http://127.0.0.1:' + server.address().port + '/api/agy/sessions';
const headers = { 'X-Requested-With': 'one-ui', 'Content-Type': 'application/json' };
const post = (url, body) => fetch(url, { method: 'POST', headers, body: JSON.stringify(body) });
const add = async (id, text) => post(root + '/' + id + '/messages', { text, model: 'demo-model-1', effort: 'low' });
const status = async (response, expected) => {
  const body = await response.text();
  assert.equal(response.status, expected, body);
  return JSON.parse(body);
};
const finished = (id, turn) => until(async () => {
  const s = await readStoredSession('agy', id);
  return s.messages.filter(m => m.role === 'assistant').length === turn ? s : null;
});
async function openEvents(id) {
  const response = await fetch(root + '/' + id + '/events', { signal: AbortSignal.timeout(6000) });
  assert.equal(response.status, 200);
  const reader = response.body.pipeThrough(new TextDecoderStream()).getReader();
  let buffer = '';
  let backlog = [];
  const next = async (predicate) => {
    for (;;) {
      const match = backlog.findIndex(predicate);
      if (match >= 0) return backlog.splice(match, 1)[0];
      const { value, done } = await reader.read();
      assert.equal(done, false, 'SSE finished early');
      buffer += value;
      const lines = buffer.split('\n');
      buffer = lines.pop();
      backlog.push(...lines.filter(line => line.startsWith('data: ')).map(line => JSON.parse(line.slice(6))));
    }
  };
  return { next, close: () => reader.cancel() };
}
try {
  assert.equal(getAgyTransport({ cliSessionId: 'cli-old' }), 'cli');
  process.env.ONE_UI_AGY_TRANSPORT = ' ACP ';
  assert.equal(getAgyTransport({}), 'acp');
  process.env.ONE_UI_AGY_TRANSPORT = 'invalid';
  assert.throws(() => getAgyTransport({}), { code: 'AGY_TRANSPORT_INVALID' });
  process.env.ONE_UI_AGY_TRANSPORT = 'acp';
  const first = await createStoredSession('agy', { cwd: process.cwd(), title: 'ACP test' });
  assert.equal((await status(await add(first.id, 'first'), 503)).code, 'AGY_UNAVAILABLE');
  assert.deepEqual((await readStoredSession('agy', first.id)).messages, []);
  await startBridge();
  await checkAgyAcpBridge();
  assert.equal((await fs.stat(process.env.ONE_UI_AGY_ACP_SOCKET)).mode & 0o777, 0o600);
  await status(await add(first.id, 'first'), 202);
  const initial = await openEvents(first.id);
  const hasPermission = e => (e.type === 'question' && e.question?.status === 'pending') ||
    (e.type === 'snapshot' && e.questions?.some(q => q.status === 'pending'));
  const approvalEvent = await initial.next(hasPermission);
  const question = approvalEvent.question || approvalEvent.questions[0];
  assert.match(question.items[0].title, /printf test/);
  assert.doesNotMatch(JSON.stringify(question), /example-fixture-value/);
  assert.deepEqual(question.items[0].options.map(x => x.label), ['仅允许本次','拒绝本次']);
  await initial.close();
  const reconnected = await openEvents(first.id);
  const recovered = await reconnected.next(e => e.type === 'snapshot' && e.questions?.length);
  assert.equal(recovered.text, 'streamed ');
  assert.equal(recovered.questions[0].id, question.id);
  const answer = (value) => post(root + '/' + first.id + '/questions/respond',
    { questionId: question.id, text: value, values: { permission: [value] } });
  await status(await answer('always'), 409);
  await status(await post(root + '/' + first.id + '/questions/respond',
    { questionId: question.id, text: '拒绝本次', values: { permission: ['仅允许本次'] } }), 409);
  await status(await answer('仅允许本次'), 200);
  const done = await reconnected.next(e => e.type === 'done');
  assert.equal(done.finalText, 'streamed allow');
  await reconnected.close();
  const saved = await finished(first.id, 1);
  assert.equal(saved.agyTransport, 'acp');
  assert.doesNotMatch(JSON.stringify(saved), /example-fixture-value/);
  assert.equal(saved.messages.at(-1).questions[0].status, 'answered');
  assert.ok(saved.cliSessionId.startsWith('native-'));

  await status(await add(first.id, 'second'), 202);
  const samePeer = await openEvents(first.id);
  const secondApproval = await samePeer.next(hasPermission);
  await status(await post(root + '/' + first.id + '/questions/respond',
    { questionId: (secondApproval.question || secondApproval.questions[0]).id, text: '拒绝本次' }), 200);
  assert.equal((await samePeer.next(e => e.type === 'done')).finalText, 'streamed reject');
  await samePeer.close();
  await finished(first.id, 2);

  await stopBridge();
  await startBridge();
  await status(await add(first.id, 'cancel'), 202);
  const third = await openEvents(first.id);
  await third.next(hasPermission);
  await status(await post(root + '/' + first.id + '/stop', {}), 200);
  assert.equal((await third.next(e => e.type === 'done')).status, 'cancelled');
  await third.close();
  assert.equal((await finished(first.id, 3)).messages.at(-1).questions[0].status, 'expired');

  await status(await add(first.id, 'truncated'), 202);
  const truncated = (await finished(first.id, 4)).messages.at(-1);
  assert.equal(truncated.status, 'error');
  assert.equal(truncated.content, 'streamed ');
  assert.match(truncated.error, /上限/);
  await until(() => !isSessionRunning('agy', first.id));
  await status(await add(first.id, 'disconnect'), 202);
  const interrupted = await openEvents(first.id);
  await interrupted.next(hasPermission);
  await stopBridge();
  const failure = await interrupted.next(e => e.type === 'done');
  assert.equal(failure.status,'cancelled');
  await interrupted.close();
  assert.equal((await finished(first.id, 5)).messages.at(-1).questions[0].status, 'expired');
  await status(await add(first.id, 'must not fall back'), 503);

  await startBridge();
  const legacy = await createStoredSession('agy', { cliSessionId: 'cli-old', cwd: process.cwd() });
  await status(await add(legacy.id, 'legacy'), 202);
  assert.equal((await finished(legacy.id, 1)).messages.at(-1).content, 'legacy reply');
  const log = (await fs.readFile('calls.jsonl', 'utf8')).trim().split('\n').map(JSON.parse);
  const prompts = log.filter(e => e.method === 'session/prompt');
  assert.deepEqual(prompts.map(e => e.text), ['first', 'second', 'cancel', 'truncated', 'disconnect']);
  assert.deepEqual(new Set(prompts.map(e => e.sessionId)), new Set([saved.cliSessionId]));
  assert.equal(prompts[0].pid, prompts[1].pid);
  assert.notEqual(prompts[1].pid, prompts[2].pid);
  assert.equal(prompts[2].pid, prompts[3].pid);
  assert.deepEqual(log.filter(e => e.method === 'permission').slice(0, 3).map(e => e.optionId || e.outcome),
    ['allow', 'reject', 'cancelled']);
  console.log('ACP scenario complete');
} finally {
  if (bridge) await stopBridge();
  shutdownRunRegistryWatchers();
  server.closeAllConnections();
  await new Promise(resolve => server.close(resolve));
}
process.exit(0);
`;

for (const mode of ['detached']) {
  test(`oneUI AGY ACP round trips over HTTP/SSE using ${mode} workers`, async (t) => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'oneui-acp-test-'));
    t.after(() => fs.rm(dir, { recursive: true, force: true }));
    await layout(dir);
    const binary = path.join(dir, 'agy.mjs');
    await fs.writeFile(binary, agy, { mode: 0o700 });
    try {
      const { stdout, stderr } = await exec(process.execPath, ['--input-type=module', '-e', scenario], {
        cwd: dir,
        timeout: 18_000,
        env: {
          HOME: dir, PATH: path.dirname(process.execPath) + ':/usr/bin:/bin',
          ONE_UI_WORKSPACE: dir, ONE_UI_PORT: '0', ONE_UI_AGY_TRANSPORT: 'acp',
          ONE_UI_AGY_ACP_SOCKET: path.join(dir, 'socket', 'bridge.sock'),
          ONE_UI_RUN_MODE: mode, ONE_UI_WORKER_LAUNCHER: 'spawn',
          AGY_BIN: binary, CODEX_BIN: '/bin/false', HERMES_BIN: '/bin/false', PI_BIN: '/bin/false',
        },
      });
      assert.match(stdout, /ACP scenario complete/, stderr || stdout);
    } catch (error) {
      assert.fail(error.stderr || error.message);
    }
  });
}

// Each fixture owns its socket directory and executable. Never start a native agent here.
async function bridgeFixture(t) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'oneui-acp-wire-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const socketPath = path.join(dir, 'bridge.sock');
  const binary = path.join(dir, 'fixture.mjs');
  await fs.writeFile(binary, agy, { mode: 0o700 });
  const start = async () => {
    const bridge = await startAgyAcpBridge({ binary, socketPath, cwd: dir });
    t.after(() => bridge.close());
  };
  const open = (text, sessionId = '', extras = {}) => {
    const socket = net.createConnection(socketPath);
    t.after(() => socket.destroy());
    const lines = createInterface({ input: socket })[Symbol.asyncIterator]();
    const send = message => socket.write(JSON.stringify(message) + '\n');
    send({ ...extras, type: 'prompt', text, sessionId, cwd: dir, modelArg: 'demo-model-1-low', effort: 'low' });
    const read = async (type) => {
      for (;;) {
        const { value, done } = await lines.next();
        assert.ok(!done, 'Bridge closed before ' + type);
        const message = JSON.parse(value);
        if (message.type === type || (type === 'decision' && ['permission', 'done'].includes(message.type))) return message;
        assert.ok(!['done', 'error'].includes(message.type), JSON.stringify(message));
      }
    };
    return { send, read, socket };
  };
  return { dir, binary, socketPath, start, open };
}

test('bridge reclaims a stale Unix socket after a crash, preserving live listeners and regular files',
  { timeout: 6000 }, async t => {
    const { socketPath, start, binary } = await bridgeFixture(t);
    await fs.writeFile(socketPath, 'keep');
    await assert.rejects(start());
    assert.equal(await fs.readFile(socketPath, 'utf8'), 'keep');
    await fs.unlink(socketPath);
    const child = spawn(process.execPath, ['-e',
      "require('node:net').createServer().listen(process.argv[1], () => process.exit(0))", socketPath]);
    assert.equal((await once(child, 'exit'))[0], 0);
    assert.ok((await fs.lstat(socketPath)).isSocket());
    await start();
    await assert.rejects(startAgyAcpBridge({ binary, socketPath }), { code: 'EADDRINUSE' });
    const socket = net.createConnection(socketPath);
    t.after(() => socket.destroy());
    socket.write('{"type":"health"}\n');
    assert.equal(JSON.parse((await once(socket, 'data'))[0]).type, 'ready');
  });

test('parallel ACP turns isolate approvals and reject duplicate session and answer IDs',
  { timeout: 6000 }, async t => {
    const { start, open } = await bridgeFixture(t);
    await start();
    const a = open('alpha', '', { skipPermissions: true });
    const b = open('beta');
    const id = (await a.read('session')).id;
    const other = (await b.read('session')).id;
    assert.notEqual(id, other);
    const first = await a.read('permission');
    const second = await b.read('permission');
    assert.match((await open('duplicate', id).read('error')).message, /任务/);
    a.send({ type: 'permission', key: second.key, optionId: 'allow' });
    assert.equal((await a.read('permission_result')).ok, false);
    b.send({ type: 'cancel' });
    assert.equal((await b.read('done')).stopReason, 'cancelled');
    const answer = { type: 'permission', key: first.key, optionId: 'reject' };
    a.send(answer);
    a.send(answer);
    assert.equal((await a.read('permission_result')).ok, true);
    assert.equal((await a.read('permission_result')).ok, false);
    assert.equal((await a.read('done')).stopReason, 'end_turn');
  });

test('a missed cancel and failed close cannot lock a session or kill a concurrent turn',
  { timeout: 9500 }, async t => {
    const { start, open } = await bridgeFixture(t);
    await start();
    const stuck = open('hang', 'stuck');
    const active = open('keep');
    await stuck.read('permission');
    const approval = await active.read('permission');
    stuck.send({ type: 'cancel' });
    assert.match((await stuck.read('error')).message, /取消/);
    active.send({ type: 'permission', key: approval.key, optionId: 'allow' });
    assert.equal((await active.read('done')).stopReason, 'end_turn');
    // The retiring subprocess must exit before the native ID can be acquired again.
    const retry = open('retry', 'stuck');
    const current = await retry.read('permission');
    retry.send({ type: 'permission', key: current.key, optionId: 'reject' });
    assert.equal((await retry.read('done')).stopReason, 'end_turn');
  });

test('an unambiguous one-time permission is required even if an option ID is reused',
  { timeout: 5000 }, async t => {
    const { start, open } = await bridgeFixture(t);
    await start();
    const client = open('ambiguous');
    const event = await client.read('session');
    assert.ok(event.id);
    const finished = await client.read('decision');
    assert.equal(finished.stopReason, 'cancelled');
  });

test('ACP child failure ends the affected turn once and starts a fresh peer on the next prompt',
  { timeout: 6000 }, async t => {
    const { start, open, dir } = await bridgeFixture(t);
    await start();
    const crash = open('crash');
    assert.match((await crash.read('error')).message, /断开/);
    const next = open('recover');
    const approval = await next.read('permission');
    next.send({ type: 'permission', key: approval.key, optionId: 'allow' });
    assert.equal((await next.read('done')).stopReason, 'end_turn');
    const lines = (await fs.readFile(path.join(dir, 'calls.jsonl'), 'utf8')).trim().split('\n');
    const prompts = lines.map(JSON.parse).filter(event => event.method === 'session/prompt');
    assert.deepEqual(prompts.map(event => event.text), ['crash', 'recover']);
    assert.notEqual(prompts[0].pid, prompts[1].pid);
  });

test('AGY service opt-in skips tool approvals for new and resumed conversations',
  { timeout: 6000 }, async t => {
    const { start, open, dir } = await bridgeFixture(t);
    const previous = process.env.ONE_UI_AGY_SKIP_PERMISSIONS;
    process.env.ONE_UI_AGY_SKIP_PERMISSIONS = '1';
    try {
      await start();
      const first = open('first');
      const id = (await first.read('session')).id;
      assert.equal((await first.read('decision')).stopReason, 'end_turn');
      const resumed = open('again', id);
      assert.equal((await resumed.read('decision')).stopReason, 'end_turn');
      const calls = (await fs.readFile(path.join(dir, 'calls.jsonl'), 'utf8')).trim().split('\n').map(JSON.parse);
      assert.ok(calls.some(call => call.method === 'session/resume' && call.sessionId === id));
      assert.ok(!calls.some(call => call.method === 'session/set_config_option' && call.id === 'mode'));
    } finally {
      if (previous === undefined) delete process.env.ONE_UI_AGY_SKIP_PERMISSIONS;
      else process.env.ONE_UI_AGY_SKIP_PERMISSIONS = previous;
    }
  });
