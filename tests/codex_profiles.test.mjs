import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { fetchCodexModels } from '../middleware/codex/lib/backends/codex.mjs';

test('Codex lists standalone provider profiles from their own catalog without fetching credentials', async (t) => {
  const home = await fs.mkdtemp(path.join(os.tmpdir(), 'oneui-codex-profile-'));
  t.after(() => fs.rm(home, { recursive: true, force: true }));
  await fs.writeFile(path.join(home, 'config.toml'), 'model_provider = "openai"\nmodel = "default-model"\n');
  await fs.writeFile(path.join(home, 'auth.json'), JSON.stringify({ tokens: { access_token: 'test' } }));
  await fs.writeFile(path.join(home, 'catalog.json'), JSON.stringify({ models: [
    { slug: 'remote-model', display_name: 'Remote', supported_reasoning_levels: [{ effort: 'none' }] },
    { slug: 'private-model', visibility: 'hide' },
  ] }));
  await fs.writeFile(path.join(home, 'antdigital.config.toml'), `
model_provider = "antdigital"
model = "remote-model"
model_catalog_json = "catalog.json"
[model_providers.antdigital]
name = "蚂蚁数科"
base_url = "https://provider.example/v1"
[model_providers.antdigital.auth]
command = "/nonexistent/token-helper"
`);
  await fs.writeFile(path.join(home, 'alias.config.toml'), 'model_provider = "openai"\nmodel = "default-model"\n');
  const fetched = [];
  const result = await fetchCodexModels({
    codexHome: home,
    envExtras: {},
    refresh: true,
    fetchImpl: async (url) => {
      fetched.push(url);
      return new Response(JSON.stringify({ models: [{ slug: 'default-model', visibility: 'list' }] }));
    },
  });
  assert.ok(fetched.every((url) => url.startsWith('https://chatgpt.com/')));
  assert.equal(result.defaultModel, 'openai/default-model');
  assert.deepEqual(result.models.filter((item) => item.id.startsWith('antdigital/')), [
    { id: 'antdigital/remote-model', name: '蚂蚁数科 · Remote', backend: 'codex', efforts: ['none'] },
  ]);
  assert.ok(!JSON.stringify(result).includes('token-helper'));
});

test('manual Codex refresh awaits the live profile catalog from the CLI', async (t) => {
  const home = await fs.mkdtemp(path.join(os.tmpdir(), 'oneui-codex-live-profile-'));
  t.after(() => fs.rm(home, { recursive: true, force: true }));
  const file = path.join(home, 'demo-relay.config.toml');
  await fs.writeFile(file, `
model_provider = "demo-relay"
[model_providers.demo-relay]
name = "DemoRelay"
base_url = "http://127.0.0.1:23471/v1"
model_catalog_url = "http://127.0.0.1:23471/codex/models"
wire_api = "responses"
`);
  const { promise: started, resolve: markStarted } = Promise.withResolvers();
  const { promise: upstream, resolve: finish } = Promise.withResolvers();
  let fetchCalls = 0;
  const options = {
    codexHome: home,
    envExtras: {},
    refresh: true,
    useCli: true,
    fetchImpl: async () => { fetchCalls++; throw new Error('oneUI must not fetch upstream'); },
    probeCliModels: async (id, _name, settings) => {
      if (id === 'openai') return [];
      assert.equal(id, 'demo-relay');
      assert.equal(settings.configFile, file);
      assert.equal(settings.refresh, true);
      assert.equal(settings.requireCatalogCache, true);
      markStarted();
      return upstream;
    },
  };
  let completed = false;
  const loading = fetchCodexModels(options).finally(() => { completed = true; });
  await Promise.race([started, loading]);
  assert.equal(completed, false);
  finish([{ id: 'demo-relay/new-model', model: 'new-model', name: 'DemoRelay · New Model', backend: 'codex', efforts: ['high'] }]);
  assert.deepEqual((await loading).models.map((item) => item.id), ['demo-relay/new-model']);
  assert.equal(fetchCalls, 0);

  const empty = await fetchCodexModels({ ...options, probeCliModels: async () => [] });
  assert.deepEqual(empty.models, []);
  await assert.rejects(fetchCodexModels({
    ...options,
    probeCliModels: async (id) => id === 'openai' ? [] : null,
  }), /Codex 未能从 DemoRelay 刷新模型目录/);
});
