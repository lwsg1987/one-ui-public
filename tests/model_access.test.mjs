import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createModelAccess } from '../backend/lib/model_access.mjs';
import { createVault } from '../backend/lib/vault.mjs';
import { normalizeEndpoint } from '../backend/lib/model_endpoint.mjs';
import { syncModel, buildHindsightEnv, modelConnectionEncoding } from '../backend/lib/hindsight_sync.mjs';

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

test('model access normalizes OpenAI-compatible endpoints and rejects local destinations and credentials', () => {
  for (const suffix of ['', '/', '/v1/', '/v1/models', '/v1/chat/completions/']) {
    assert.equal(normalizeEndpoint('https://models.example.org' + suffix), config.baseUrl);
  }
  assert.equal(normalizeEndpoint('https://example.org/api/v2'), 'https://example.org/api/v2');
  for (const url of ['http://example.org', 'https://user@example.org', 'https://example.org/?k=1',
    'https://127.1', 'https://169.254.169.254/', 'https://10.1.1.1', 'https://localhost',
    'https://[::1]', 'https://[::ffff:7f00:1]', 'https://[fd00::1]']) {
    assert.throws(() => normalizeEndpoint(url), { status: 400 });
  }
});

test('refresh binds listed models, key and endpoint together, hides secrets, prevents replay', async () => {
  const calls = [];
  let applied;
  const api = createModelAccess({
    read: async () => config,
    request: async (cred, body) => { calls.push(cred); return body ? ok : list; },
    apply: async data => { applied = data; return true; },
  });
  assert.deepEqual(await api.get(), { baseUrl: config.baseUrl, model: config.model, hasKey: true, saving: false });
  await assert.rejects(api.refresh({ baseUrl: 'https://other.example.org' }), { status: 400 });
  await assert.rejects(api.refresh({ ...config, apiKey: 'bad\nFOO=1' }), { status: 400 });
  assert.equal(calls.length, 0);
  const { ticket, models } = await api.refresh({ baseUrl: config.baseUrl });
  assert.deepEqual(models, ['m2', config.model]);
  assert.equal(calls[0].apiKey, config.apiKey);
  await assert.rejects(api.save({ ticket, model: 'unknown' }), { status: 409 });
  const result = await api.save({ ticket, model: 'm2', baseUrl: 'https://other.example.org' });
  assert.deepEqual(applied, { ...config, model: 'm2' });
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
    write(chunk, _, done) {
      calls.push({ url, auth: opts.headers.Authorization, body: JSON.parse(chunk) });
      const response = Readable.from([Buffer.from(JSON.stringify({ choices: [{ message: { content: '共享模型生成标题' } }] }))]);
      response.statusCode = 200;
      callback(response);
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
  assert.equal(calls.length, 3);
  for (const { url, auth, body } of calls) {
    assert.equal(url, config.baseUrl + '/chat/completions');
    assert.equal(auth, 'Bearer ' + config.apiKey);
    assert.equal(body.model, config.model);
  }
});
