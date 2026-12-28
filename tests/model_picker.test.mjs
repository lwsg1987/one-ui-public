import test from 'node:test';
import assert from 'node:assert/strict';
import { effortOptions, modelCatalog } from '../frontend/public/js/model_options.js';
import { getRecentModels, rememberRecentModel } from '../frontend/public/js/storage.js';

test('provider groups retain full model IDs, including nested routes and display names', () => {
  const { groups, byId } = modelCatalog([
    { id: 'relay-b/mix', name: 'Relay B · Mix' },
    { id: 'relay-f/mix', name: 'relay-f · Mix' },
    { id: 'relay-b/other/path', name: 'Relay B · Other · Fast' },
    { id: 'another/mix', name: 'Relay B · Mix' },
  ], 'codex');
  assert.deepEqual(groups.map((group) => group.provider), ['Relay B (relay-b)', 'relay-f', 'Relay B (another)']);
  assert.deepEqual(groups[0].items.map(({ id, name }) => [id, name]), [
    ['relay-b/mix', 'Mix'], ['relay-b/other/path', 'Other · Fast'],
  ]);
  assert.equal(byId.get('another/mix').provider, 'Relay B (another)');
  const hermes = modelCatalog([{ id: 'router/vendor/model' }, { id: 'default', name: '跟随配置' }], 'hermes');
  assert.equal(hermes.byId.get('router/vendor/model').name, 'vendor/model');
  assert.equal(hermes.byId.get('default').provider, 'Hermes');
  const agy = modelCatalog([{ id: 'gemini' }, { id: 'custom', provider: 'alpha', providerName: 'Alpha' }], 'agy');
  assert.equal(agy.byId.get('gemini').provider, 'AGY');
  assert.equal(agy.byId.get('custom').provider, 'Alpha');
});

test('recent and manual selections use the same valid effort fallback', () => {
  const defaults = { efforts: ['low', 'high'], defaultEffort: 'high' };
  assert.equal(effortOptions({ efforts: ['low', 'max'] }, 'max', defaults).target, 'max');
  assert.equal(effortOptions({ efforts: ['medium'] }, 'max', defaults).target, 'medium');
  assert.equal(effortOptions({}, 'max', defaults).target, 'high');
  assert.equal(effortOptions(null, 'low', defaults).target, 'low');
});

test('recents store five distinct models per backend, with the latest effort first', (context) => {
  const entries = new Map();
  globalThis.localStorage = { getItem: key => entries.get(key), setItem: (key, value) => entries.set(key, value) };
  context.after(() => { delete globalThis.localStorage; });
  for (let index = 0; index < 6; index++) rememberRecentModel('codex', `model${index}`, 'low');
  rememberRecentModel('codex', 'model3', 'max');
  rememberRecentModel('hermes', 'model3', 'minimal');
  const recent = getRecentModels('codex');
  assert.deepEqual(recent.map((item) => item.id), ['model3', 'model5', 'model4', 'model2', 'model1']);
  assert.equal(recent[0].effort, 'max');
  assert.deepEqual(getRecentModels('hermes'), [{ id: 'model3', effort: 'minimal' }]);
  assert.deepEqual(getRecentModels('agy'), []);
  assert.deepEqual(getRecentModels('codex', [], new Set(['model2'])), [{ id: 'model2', effort: 'low' }]);
});

test('history fills from actual replies, never from empty chats or deleted models, even without browser storage', (context) => {
  globalThis.localStorage = { getItem: () => '{', setItem: () => { throw new Error('unavailable'); } };
  context.after(() => { delete globalThis.localStorage; });
  rememberRecentModel('agy', 'unused', 'high');
  const reply = { backend: 'agy', model: 'first', replyAt: '2026-01-01', effort: 'low' };
  const sessions = [reply, { ...reply, model: 'second', replyAt: '2026-01-02' },
    { ...reply, model: 'empty', replyAt: '' }, { ...reply, model: 'gone' },
    { ...reply, model: 'second', backend: 'codex', replyAt: '2026-01-04', effort: 'high' }];
  const models = new Set(['first', 'second', 'empty']);
  assert.deepEqual(getRecentModels('agy', sessions, models), [{ id: 'second', effort: 'low' }, { id: 'first', effort: 'low' }]);
  assert.equal(sessions[0], reply);
});

test('resolveBackendDefaults prefers saved model and effort for OpenCode and falls back safely', async (context) => {
  const prevDoc = globalThis.document;
  const prevWin = globalThis.window;
  globalThis.document = { querySelector: () => null };
  globalThis.window = { matchMedia: () => ({ matches: false }) };
  context.after(() => {
    if (prevDoc === undefined) delete globalThis.document; else globalThis.document = prevDoc;
    if (prevWin === undefined) delete globalThis.window; else globalThis.window = prevWin;
  });

  const { state } = await import('../frontend/public/js/state.js');
  const { el } = await import('../frontend/public/js/dom.js');
  const { rememberBackendDefaults } = await import('../frontend/public/js/storage.js');
  const { resolveBackendDefaults, applyModelsPayload, saveSelectedModel } = await import('../frontend/public/js/models.js');

  const catalog = {
    models: [
      { id: 'relay-a/demo-model-alpha', name: 'demo-model-alpha', efforts: ['default', 'low', 'medium', 'high', 'xhigh', 'max'] },
      { id: 'demo-gateway/demo-fast-1', name: 'demo-fast-1', efforts: ['default', 'off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'] },
      { id: 'vendor/no-max', name: 'No Max', efforts: ['default', 'low'] },
    ],
    defaultModel: 'relay-a/demo-model-alpha',
    defaultEffort: 'default',
    efforts: ['default'],
    effortLabels: { default: '模型默认' },
  };

  // Without saved preference, falls back to server defaults.
  assert.deepEqual(resolveBackendDefaults('opencode', catalog), {
    model: 'relay-a/demo-model-alpha',
    effort: 'default',
  });

  // Saved user preference overrides server defaults (both before and after catalog load).
  rememberBackendDefaults('opencode', {
    model: 'demo-gateway/demo-fast-1',
    effort: 'max',
  });
  assert.deepEqual(resolveBackendDefaults('opencode', undefined), {
    model: 'demo-gateway/demo-fast-1',
    effort: 'max',
  });
  assert.deepEqual(resolveBackendDefaults('opencode', catalog), {
    model: 'demo-gateway/demo-fast-1',
    effort: 'max',
  });

  // Unsupported effort for the selected model falls back to server default effort.
  rememberBackendDefaults('opencode', { model: 'vendor/no-max', effort: 'max' });
  assert.deepEqual(resolveBackendDefaults('opencode', catalog), {
    model: 'vendor/no-max',
    effort: 'default',
  });

  // Removed model falls back to server default model while preserving supported effort.
  rememberBackendDefaults('opencode', { model: 'gone/model', effort: 'high' });
  assert.deepEqual(resolveBackendDefaults('opencode', catalog), {
    model: 'relay-a/demo-model-alpha',
    effort: 'high',
  });

  // Empty new session follows saved defaults on applyModelsPayload and syncs on saveSelectedModel,
  // while non-empty session preserves its own model/effort.
  const events = [];
  el.model = { options: [], value: '', innerHTML: '', title: '', dispatchEvent(ev) { events.push(ev.type); } };
  el.effort = { options: [], value: '', innerHTML: '' };
  el.compactModel = { textContent: '' };

  rememberBackendDefaults('opencode', {
    model: 'demo-gateway/demo-fast-1',
    effort: 'max',
  });
  state.backend = 'opencode';
  state.current = {
    id: 'empty-oc-1',
    source: 'opencode',
    messageCount: 0,
    messages: [],
    model: 'relay-a/demo-model-alpha',
    effort: 'default',
  };
  applyModelsPayload('opencode', catalog);
  assert.equal(el.model.value, 'demo-gateway/demo-fast-1');
  assert.equal(el.effort.value, 'max');

  el.model.value = 'relay-a/demo-model-alpha';
  el.effort.value = 'xhigh';
  saveSelectedModel();
  assert.equal(state.current.model, 'relay-a/demo-model-alpha');
  assert.equal(state.current.effort, 'xhigh');
  assert.ok(events.includes('backenddefaultschanged'));

  state.current = {
    id: 'active-oc-2',
    source: 'opencode',
    cliSessionId: 'ses_existing',
    messageCount: 2,
    messages: [{ role: 'user', content: 'hi' }, { role: 'assistant', content: 'ok' }],
    model: 'demo-gateway/demo-fast-1',
    effort: 'low',
  };
  applyModelsPayload('opencode', catalog);
  assert.equal(el.model.value, 'demo-gateway/demo-fast-1');
  assert.equal(el.effort.value, 'low');
});
