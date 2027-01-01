import { test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { once } from 'node:events';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createModelAccess } from '../backend/lib/model_access.mjs';
import { createVault } from '../backend/lib/vault.mjs';
import { normalizeEndpoint, requestModel } from '../backend/lib/model_endpoint.mjs';
import { syncModel, buildHindsightEnv, modelConnectionEncoding, waitForHindsightReady } from '../backend/lib/hindsight_sync.mjs';

const config = { baseUrl: 'https://models.example.org/v1', apiKey: 'test-secret-123', model: 'vendor/test-1:free' };
const env = [
  'HINDSIGHT_API_LLM_MODEL=old-main',
  'HINDSIGHT_API_CONSOLIDATION_LLM_MODEL=old-model',
  'HINDSIGHT_API_CONSOLIDATION_LLM_EXTRA_BODY=old-body',
  'HINDSIGHT_API_ENABLE_AUTO_CONSOLIDATION=false',
  'HINDSIGHT_API_RERANKER_PROVIDER=local',
  'HINDSIGHT_API_EMBEDDINGS_PROVIDER=onnx',
  '',
].join('\n');
const list = { data: [{ id: config.model }, { id: 'm2' }, { id: 'm2' }, { id: config.apiKey }, { id: "bad'\nVAR=1" }] };
const ok = { choices: [{ message: { content: 'OK' } }] };
const responses = (text, status = 'completed') => ({ status, output: [
  { type: 'reasoning', summary: [{ type: 'summary_text', text: 'not the answer' }] },
  { type: 'message', role: 'assistant', content: [{ type: 'output_text', text }] },
] });

test('model access normalizes OpenAI-compatible endpoints and rejects local destinations and credentials', () => {
  for (const suffix of ['', '/', '/v1/', '/v1/models', '/v1/chat/completions/', '/v1/responses/']) {
    assert.equal(normalizeEndpoint('https://models.example.org' + suffix), config.baseUrl);
  }
  assert.equal(normalizeEndpoint('https://example.org/api/v2'), 'https://example.org/api/v2');
  for (const url of ['http://example.org', 'https://user@example.org', 'https://example.org/?k=1',
    'https://127.1', 'https://169.254.169.254/', 'https://10.1.1.1', 'https://localhost',
    'https://[::1]', 'https://[::ffff:7f00:1]', 'https://[fd00::1]']) {
    assert.throws(() => normalizeEndpoint(url), { status: 400 });
  }
});

test('local model HTTP requires the exact operator-approved base with a private literal IP', () => {
  const origin = 'http://127.0.0.1:23471';
  const opts = { localEndpoints: [origin + '/v1', 'http://192.168.1.20:9000/model-api', 'http://[::1]:9000/v1'] };
  for (const suffix of ['', '/v1/models', '/v1/responses/']) {
    assert.equal(normalizeEndpoint(origin + suffix, opts), origin + '/v1');
  }
  assert.equal(normalizeEndpoint('http://192.168.1.20:9000/model-api', opts), opts.localEndpoints[1]);
  assert.equal(normalizeEndpoint('http://[::1]:9000/v1', opts), opts.localEndpoints[2]);
  for (const value of [origin + '/admin', origin + '/v1?key=test', 'http://user@127.0.0.1:23471/v1',
    'http://127.0.0.1:23475/v1', 'https://127.0.0.1:23471/v1', 'http://127.0.0.2:23471/v1']) {
    assert.throws(() => normalizeEndpoint(value, opts), { status: 400 });
  }
  for (const value of ['http://localhost/v1', 'http://169.254.169.254/v1', 'http://example.org/v1',
    'http://1.1.1.1/v1', 'http://[::ffff:127.0.0.1]/v1']) {
    assert.throws(() => normalizeEndpoint(value, { localEndpoints: [value] }), { status: 400 });
  }
});

test('approved loopback uses real HTTP for listing and the selected protocol, without redirects', async t => {
  const calls = [];
  let redirect = false;
  const server = http.createServer(async (req, res) => {
    let raw = '';
    for await (const part of req) raw += part;
    calls.push([req.method, req.url, req.headers.authorization, raw]);
    if (redirect) return res.writeHead(302, { Location: '/unexpected' }).end();
    const reply = req.method === 'GET' ? list : req.url.endsWith('/responses') ? responses('OK') : ok;
    res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify(reply));
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => new Promise(resolve => server.close(resolve)));
  const local = { ...config, baseUrl: `http://127.0.0.1:${server.address().port}/v1` };
  const opts = { localEndpoints: [local.baseUrl] };
  await assert.rejects(requestModel(local), { status: 400 });
  assert.deepEqual(await requestModel(local, null, opts), list);
  assert.deepEqual(await requestModel(local, { messages: [] }, opts), ok);
  assert.deepEqual(await requestModel({ ...local, protocol: 'responses' }, { input: [] }, opts), responses('OK'));
  redirect = true;
  await assert.rejects(requestModel(local, null, opts), { status: 502 });
  assert.deepEqual(calls, [
    ['GET', '/v1/models', `Bearer ${config.apiKey}`, ''],
    ['POST', '/v1/chat/completions', `Bearer ${config.apiKey}`, '{"messages":[]}'],
    ['POST', '/v1/responses', `Bearer ${config.apiKey}`, '{"input":[]}'],
    ['GET', '/v1/models', `Bearer ${config.apiKey}`, ''],
  ]);
});

test('refresh binds listed models, key and endpoint together, hides secrets, prevents replay', async () => {
  const calls = [];
  let applied;
  const api = createModelAccess({
    read: async () => config,
    request: async (cred, body) => { calls.push(cred); return body ? ok : list; },
    apply: async data => { applied = data; return true; },
  });
  assert.deepEqual(await api.get(), { baseUrl: config.baseUrl, model: config.model, hasKey: true, protocol: 'chat', saving: false });
  await assert.rejects(api.refresh({ ...config, protocol: '/custom' }), { status: 400 });
  await assert.rejects(api.refresh({ baseUrl: 'https://other.example.org' }), { status: 400 });
  await assert.rejects(api.refresh({ ...config, apiKey: 'bad\nFOO=1' }), { status: 400 });
  assert.equal(calls.length, 0);
  const { ticket, models } = await api.refresh({ baseUrl: config.baseUrl });
  assert.deepEqual(models, ['m2', config.model]);
  assert.equal(calls[0].apiKey, config.apiKey);
  await assert.rejects(api.save({ ticket, model: 'unknown' }), { status: 409 });
  const result = await api.save({ ticket, model: 'm2', baseUrl: 'https://other.example.org' });
  assert.deepEqual(applied, { ...config, model: 'm2', protocol: 'chat' });
  assert.equal(result.changed, true);
  assert.equal(JSON.stringify(result).includes(config.apiKey), false);
  await assert.rejects(api.save({ ticket, model: 'm2' }), { status: 409 });
});

test('unusable chat model and overlapping saves cannot apply a change', async () => {
  let count = 0;
  let probe = {};
  const api = createModelAccess({
    read: async () => null, request: async (_, body) => body ? probe : list,
    apply: async () => { count++; return true; },
  });
  const { ticket } = await api.refresh(config);
  const choice = { ticket, model: config.model };
  await assert.rejects(api.save(choice), { status: 422 });
  assert.equal(count, 0);
  probe = ok;
  const first = api.save(choice);
  await assert.rejects(api.save(choice), { status: 409 });
  await first;
  assert.equal(count, 1);
});

test('Responses probe uses the selected protocol only and requires completed assistant text', async () => {
  const calls = [];
  let saved = config;
  let reply = ok;
  const api = createModelAccess({
    read: async () => saved,
    request: async (cred, body) => { calls.push({ cred, body }); return body ? reply : list; },
    apply: async data => { saved = data; return true; },
  });
  const { ticket } = await api.refresh({ baseUrl: config.baseUrl + '/responses', protocol: 'responses' });
  const choice = { ticket, model: config.model, protocol: 'chat' };
  await assert.rejects(api.save(choice), { status: 422, message: /Responses/ });
  assert.equal(calls.length, 2);
  assert.equal(saved, config);
  reply = responses('partial', 'incomplete');
  await assert.rejects(api.save(choice), { status: 422, message: /Responses/ });
  reply = responses('OK');
  assert.equal((await api.save(choice)).protocol, 'responses');
  assert.deepEqual(saved, { ...config, protocol: 'responses' });
  assert.equal((await api.get()).protocol, 'responses');
  for (const { cred, body } of calls.slice(1)) {
    assert.equal(cred.protocol, 'responses');
    assert.equal(body.model, config.model);
    assert.deepEqual(body.input, [{ role: 'user', content: 'Reply OK' }]);
    assert.ok(body.max_output_tokens >= 96);
    assert.equal(body.store, false);
    assert.equal(body.messages, undefined);
  }
});

test('Hindsight env updates are scoped, literal, idempotent and preserve retrieval', () => {
  const { text, values } = buildHindsightEnv(env, config);
  assert.equal(buildHindsightEnv(text, config).text, text);
  for (const line of env.trim().split('\n').filter(l => !l.includes('_CONSOLIDATION_LLM_'))) assert.ok(text.includes(line));
  for (const op of ['CONSOLIDATION', 'REFLECT']) {
    const prefix = 'HINDSIGHT_API_' + op + '_LLM_';
    assert.equal(values[prefix + 'API_KEY'], config.apiKey);
    assert.equal(values[prefix + 'MODEL'], config.model);
    assert.equal(values[prefix + 'BASE_URL'], config.baseUrl);
    assert.equal(values[prefix + 'PROVIDER'], 'openai');
  }
  assert.doesNotMatch(text, /old-model|old-body/);
  assert.throws(() => buildHindsightEnv(env, { ...config, model: "bad'\nFOO=x" }));
});

function readinessFixture() {
  let elapsed = 0;
  const checks = [];
  return { checks, now: () => elapsed, pause: async ms => { elapsed += ms; } };
}

test('Hindsight waits past 60 seconds for HTTP readiness and verifies each new service PID', async () => {
  const clock = readinessFixture();
  const expected = { HINDSIGHT_API_REFLECT_LLM_MODEL: config.model };
  await waitForHindsightReady(expected, {
    ...clock,
    readState: async () => clock.now() < 10000 ? { ActiveState: 'activating', MainPID: '0' } :
      { ActiveState: 'active', MainPID: clock.now() < 40000 ? '11' : '22' },
    readEnvironment: async pid => {
      clock.checks.push(pid);
      return `HINDSIGHT_API_REFLECT_LLM_MODEL=${config.model}\0`;
    },
    checkHealth: async () => clock.now() >= 78000,
  });
  assert.equal(clock.now(), 78000);
  assert.deepEqual(clock.checks, ['11', '22']);
});

test('Hindsight distinguishes failed service, still-starting timeout, and invalid configuration', async () => {
  const clock = readinessFixture();
  let lastProbeTimeout;
  await assert.rejects(waitForHindsightReady(null, {
    ...clock,
    readState: async () => ({ ActiveState: 'active', MainPID: '11' }),
    checkHealth: async timeout => { lastProbeTimeout = timeout; return false; },
  }), { code: 'readiness-timeout', message: /180 秒/ });
  assert.equal(clock.now(), 180000);
  assert.ok(lastProbeTimeout <= 1500);
  const failed = readinessFixture();
  await assert.rejects(waitForHindsightReady(null, {
    ...failed,
    readState: async () => ({ ActiveState: failed.now() < 4000 ? 'activating' : 'failed', MainPID: '0' }),
    checkHealth: async () => assert.fail('must not perform HTTP health check for a stopped service'),
  }), { code: 'startup-failed' });
  assert.equal(failed.now(), 4000);
  const mismatch = readinessFixture();
  await assert.rejects(waitForHindsightReady({ FIELD: 'test-key' }, {
    ...mismatch,
    readState: async () => ({ ActiveState: 'active', MainPID: '11' }),
    readEnvironment: async () => 'FIELD=other-secret\0',
    checkHealth: async () => assert.fail('must not check HTTP before verifying the environment'),
  }), { code: 'environment-mismatch' });
});

test('sync backs up before writes, persists only after health check, rolls back failures and skips unchanged restarts', async t => {
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'one-ui-model-test-'));
  t.after(() => fs.rm(tmp, { recursive: true, force: true }));
  const file = path.join(tmp, 'data', 'connection.json');
  const envFile = path.join(tmp, 'hindsight.env');
  await fs.writeFile(envFile, env, { mode: 0o600 });
  const restarts = [];
  const vault = createVault({ dir: path.join(tmp, 'vault') });
  t.after(() => vault.close());
  const encoding = modelConnectionEncoding(vault);
  const opts = { file, envFile, encoding, active: async () => {}, restart: async expected => {
    restarts.push(expected);
    if (expected) throw new Error('test health failure');
  } };
  await assert.rejects(syncModel(config, opts), /已保留原配置/);
  assert.equal(await fs.readFile(envFile, 'utf8'), env);
  await assert.rejects(fs.stat(file), { code: 'ENOENT' });
  assert.equal(restarts.length, 2);
  assert.equal(restarts[1], undefined);
  const backups = path.join(tmp, 'data', 'backups');
  const before = (await fs.readdir(backups))[0];
  const backup = await fs.readFile(path.join(backups, before));
  assert.equal(backup.includes('old-model'), false);
  assert.equal(vault.openQueue('model-access/backup/v1', backup).env, env);
  opts.restart = async expected => {
    await assert.rejects(fs.stat(file), { code: 'ENOENT' });
    restarts.push(expected);
  };
  assert.equal(await syncModel(config, opts), true);
  assert.equal(await syncModel(config, opts), false);
  assert.equal(restarts.length, 3);
  const sealed = await fs.readFile(file, 'utf8');
  assert.equal(sealed.includes(config.apiKey), false);
  assert.deepEqual(encoding.read(sealed), config);
  for (const fp of [file, envFile, path.join(backups, before)]) {
    assert.equal((await fs.stat(fp)).mode & 0o777, 0o600);
  }
  const last = await fs.readFile(envFile, 'utf8');
  opts.restart = async expected => { if (expected) throw new Error('failed'); };
  await assert.rejects(syncModel({ ...config, apiKey: 'replacement' }, opts), /已保留原配置/);
  assert.equal(await fs.readFile(envFile, 'utf8'), last);
  assert.equal(await fs.readFile(file, 'utf8'), sealed);
  opts.restart = async expected => {
    if (expected) throw new Error('first private diagnostic');
    throw new Error('rollback private diagnostic');
  };
  await assert.rejects(syncModel({ ...config, apiKey: 'replacement' }, opts), err => {
    assert.equal(err.status, 500);
    assert.match(err.message, /已写回原配置，但无法确认 Hindsight 已恢复/);
    assert.doesNotMatch(err.message, /private diagnostic|replacement/);
    return true;
  });
  assert.equal(await fs.readFile(envFile, 'utf8'), last);
  assert.equal(await fs.readFile(file, 'utf8'), sealed);
  opts.restart = async expected => { if (expected) throw new Error('failed'); };
  const next = { ...config, protocol: 'responses' };
  await assert.rejects(syncModel(next, opts), /已保留原配置/);
  assert.equal(await fs.readFile(envFile, 'utf8'), last);
  assert.equal(await fs.readFile(file, 'utf8'), sealed);
  opts.restart = async expected => { restarts.push(expected); };
  assert.equal(await syncModel(next, opts), true);
  assert.equal(await syncModel(next, opts), false);
  for (const op of ['CONSOLIDATION', 'REFLECT']) {
    assert.equal(restarts.at(-1)['HINDSIGHT_API_' + op + '_LLM_PROVIDER'], 'openai-responses');
  }
  assert.deepEqual(encoding.read(await fs.readFile(file, 'utf8')), next);
  assert.equal(await syncModel({ ...config, protocol: 'chat' }, opts), true);
  assert.equal(await fs.readFile(envFile, 'utf8'), last);
});

test('all agents use the saved connection even with legacy titles off and respect manual titles', async t => {
  const { pathToFileURL, fileURLToPath } = await import('node:url');
  const { default: https } = await import('node:https');
  const { Readable, Writable } = await import('node:stream');
  const { setTimeout: sleep } = await import('node:timers/promises');
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'one-ui-shared-title-'));
  t.after(() => fs.rm(tmp, { recursive: true, force: true }));
  await fs.cp(fileURLToPath(new URL('../backend/lib/', import.meta.url)), tmp + '/lib', { recursive: true });
  await fs.mkdir(tmp + '/config');
  await fs.writeFile(tmp + '/config/local.json', '{"autoTitleEnabled":false}');
  const load = name => import(pathToFileURL(path.join(tmp, 'lib', name)));
  const { scheduleSessionTitle, stopTitleGenerator } = await load('title_generator.mjs');
  t.after(stopTitleGenerator);
  const { getSessionTitleState, setManualSessionTitle } = await load('session_titles.mjs');
  const calls = [];
  t.mock.method(https, 'request', (url, opts, callback) => new Writable({
    final(done) {
      const response = Readable.from([Buffer.from(JSON.stringify(
        opts.method === 'GET' ? list : url.endsWith('/responses') ? responses('共享模型生成标题') :
          { choices: [{ message: { content: '共享模型生成标题' } }] },
      ))]);
      response.statusCode = 200;
      callback(response);
      done();
    },
    write(chunk, _, done) {
      calls.push({ url, auth: opts.headers.Authorization, body: JSON.parse(chunk) });
      done();
    },
  }));
  const schedule = (backend, sessionId) => scheduleSessionTitle({
    backend, sessionId,
    loadSession: async () => ({ createdAt: '2020-01-01', model: 'agent-model', messages: [{ role: 'user', content: '测试标题' }] }),
  });
  schedule('codex', 'disabled');
  await fs.mkdir(tmp + '/data/model-access', { recursive: true });
  await fs.writeFile(tmp + '/data/model-access/connection.json', JSON.stringify(config));
  await setManualSessionTitle('codex', 'manual', '手动标题');
  schedule('codex', 'manual');
  for (const backend of ['codex', 'hermes', 'agy']) {
    schedule(backend, 'auto');
    for (let i = 0; i < 50 && !await getSessionTitleState(backend, 'auto'); i++) await sleep(50);
    assert.equal((await getSessionTitleState(backend, 'auto'))?.title, '共享模型生成标题');
  }
  assert.equal((await getSessionTitleState('codex', 'manual')).title, '手动标题');
  await fs.writeFile(tmp + '/data/model-access/connection.json', JSON.stringify({ ...config, protocol: 'responses' }));
  schedule('codex', 'responses');
  for (let i = 0; i < 50 && !await getSessionTitleState('codex', 'responses'); i++) await sleep(50);
  assert.equal((await getSessionTitleState('codex', 'responses'))?.title, '共享模型生成标题');
  assert.equal(calls.length, 4);
  for (const { url, auth, body } of calls.slice(0, 3)) {
    assert.equal(url, config.baseUrl + '/chat/completions');
    assert.equal(auth, 'Bearer ' + config.apiKey);
    assert.equal(body.model, config.model);
    assert.equal(body.messages[0].role, 'system');
  }
  const last = calls.at(-1);
  assert.equal(last.url, config.baseUrl + '/responses');
  assert.equal(last.auth, 'Bearer ' + config.apiKey);
  assert.equal(last.body.model, config.model);
  assert.deepEqual(last.body.input.map(m => m.role), ['system', 'user']);
  assert.equal(last.body.store, false);
});
