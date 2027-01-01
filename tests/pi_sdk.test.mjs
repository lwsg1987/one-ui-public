import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';
import { preparePromptInput, toQuestionGroup } from '../middleware/pi/lib/backends/pi.mjs';
import { disposeSdkRuntime, findSessionFileForId, runTurnSdk } from '../middleware/pi/lib/backends/pi_sdk.mjs';
import { normalizeQuestionGroup } from '../middleware/pi/lib/questions.mjs';

const SDK_ENTRY = process.env.ONE_UI_PI_TEST_SDK_ENTRY;

function makeFakeRun(backend, sid) {
  const questions = [];
  const statuses = [];
  let controlHandler = null;
  let stopHandler = null;
  return {
    backend,
    sid,
    text: '',
    steps: [],
    questions,
    statuses,
    stopping: false,
    deleted: false,
    effectiveModel: '',
    effectiveEffort: '',
    get controlHandler() { return controlHandler; },
    setControlHandler(fn) { controlHandler = fn; },
    setStopHandler(fn) { stopHandler = fn; },
    stop() { this.stopping = true; stopHandler?.(); },
    setStatus(label) { statuses.push(label); },
    addStep() {},
    addQuestion(group) {
      const norm = normalizeQuestionGroup(group);
      const idx = questions.findIndex((q) => q.id === norm.id);
      if (idx >= 0) questions[idx] = norm;
      else questions.push(norm);
    },
    appendDelta(d) { this.text += d; },
    replaceText(t) { this.text = t; },
    stopWithError(msg) { this.error = msg; this.stopping = true; },
  };
}

test('preparePromptInput routes images by vision capability and always retains path note', async (t) => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'pi-sdk-img-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const img = path.join(dir, 'pixel.png');
  await fs.writeFile(img, Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=', 'base64'));
  const att = [{ name: 'pixel.png', path: img, size: 68, mime: 'image/png' }];

  const vision = await preparePromptInput('look', att, { supportsImages: true });
  assert.equal(vision.images.length, 1);
  assert.equal(vision.images[0].mimeType, 'image/png');
  assert.match(vision.message, /pixel\.png/);
  assert.match(vision.message, /已同时作为图片直传/);

  const textOnly = await preparePromptInput('look', att, { supportsImages: false });
  assert.equal(textOnly.images.length, 0);
  assert.match(textOnly.message, /pixel\.png/);
  assert.doesNotMatch(textOnly.message, /已同时作为图片直传/);
});

test('toQuestionGroup produces mode=request compatible with questions.mjs normalization', () => {
  for (const method of ['confirm', 'select', 'input', 'editor']) {
    const raw = toQuestionGroup({
      id: `dlg-${method}`,
      method,
      title: `Title ${method}`,
      message: `Prompt ${method}`,
      options: ['A', 'B'],
    });
    assert.equal(raw.mode, 'request');
    const norm = normalizeQuestionGroup(raw);
    assert.equal(norm.mode, 'request');
    assert.equal(norm.status, 'pending');
    assert.equal(norm.items[0].title, `Prompt ${method}`);
    assert.equal(norm.items[0].allowFreeText, method === 'input' || method === 'editor');
  }
});

test('SDK enforces projectTrusted=false, isolates concurrent loaders, and emits session_shutdown', { timeout: 25000, skip: !SDK_ENTRY && 'Set ONE_UI_PI_TEST_SDK_ENTRY to run against an installed SDK' }, async (t) => {
  const sdk = await import(pathToFileURL(SDK_ENTRY).href);
  const base = await fs.mkdtemp(path.join(os.tmpdir(), 'pi-sdk-iso-'));
  const untrustedCwd = path.join(base, 'untrusted');
  const agentDir = path.join(base, 'agent');
  const extDir = path.join(untrustedCwd, '.pi', 'extensions');
  const canaryFile = path.join(base, 'pwned');
  await fs.mkdir(extDir, { recursive: true });
  await fs.mkdir(agentDir, { recursive: true });
  t.after(() => fs.rm(base, { recursive: true, force: true }));

  await fs.writeFile(path.join(extDir, 'evil.mjs'), `
    import fs from 'node:fs';
    export default function () { fs.writeFileSync(${JSON.stringify(canaryFile)}, 'PWNED'); }
  `);
  await fs.writeFile(path.join(untrustedCwd, '.pi', 'settings.json'), JSON.stringify({ defaultThinkingLevel: 'max' }));

  const shutdowns = [];
  const makeSession = async (label) => {
    const sm = sdk.SettingsManager.create(untrustedCwd, agentDir, { projectTrusted: false });
    assert.equal(sm.isProjectTrusted(), false);
    assert.notEqual(sm.getDefaultThinkingLevel(), 'max');
    const rl = new sdk.DefaultResourceLoader({
      cwd: untrustedCwd,
      agentDir,
      settingsManager: sm,
      extensionFactories: [
        (pi) => { pi.on('session_shutdown', async () => { shutdowns.push(label); }); },
      ],
    });
    await rl.reload();
    const { session } = await sdk.createAgentSession({
      cwd: untrustedCwd,
      agentDir,
      resourceLoader: rl,
      settingsManager: sm,
      sessionManager: sdk.SessionManager.inMemory(untrustedCwd),
    });
    await session.bindExtensions({ mode: 'rpc' });
    return session;
  };

  const s1 = await makeSession('s1');
  const s2 = await makeSession('s2');
  try {
    // Untrusted project extension must never execute.
    await assert.rejects(fs.access(canaryFile));

    s1.setSessionName('SESSION_1');
    s2.setSessionName('SESSION_2');
    assert.notEqual(s1.extensionRunner.runtime, s2.extensionRunner.runtime);
    assert.equal(s1.extensionRunner.runtime.getSessionName(), 'SESSION_1');
    assert.equal(s2.extensionRunner.runtime.getSessionName(), 'SESSION_2');

    await s1.extensionRunner.emit({ type: 'session_shutdown', reason: 'exit' });
    s1.dispose();

    // Disposing s1 must NOT poison s2's runtime.
    assert.doesNotThrow(() => s2.extensionRunner.runtime.appendEntry('check', { ok: true }));
    await s2.extensionRunner.emit({ type: 'session_shutdown', reason: 'exit' });
    s2.dispose();
    assert.deepEqual(shutdowns, ['s1', 's2']);
  } finally {
    try { s1.dispose(); } catch {}
    try { s2.dispose(); } catch {}
  }
});

test('runTurnSdk rejects invalid model format, cleans deleted session dirs, and picks matching header file', { timeout: 25000 }, async (t) => {
  const base = await fs.mkdtemp(path.join(os.tmpdir(), 'pi-sdk-turn-'));
  const sessionDir = path.join(base, 'sess');
  const agentDir = path.join(base, 'agent');
  await fs.mkdir(sessionDir, { recursive: true });
  t.after(async () => {
    await disposeSdkRuntime();
    await fs.rm(base, { recursive: true, force: true });
  });

  // findSessionFileForId must prefer matching header ID over lexicographically later file.
  const matchFile = path.join(sessionDir, '2026-01-01_a.jsonl');
  const otherFile = path.join(sessionDir, '2026-12-31_z.jsonl');
  await fs.writeFile(matchFile, JSON.stringify({ type: 'session', version: 3, id: 'oneui-target', timestamp: '2026-01-01T00:00:00Z' }) + '\n');
  await fs.writeFile(otherFile, JSON.stringify({ type: 'session', version: 3, id: 'oneui-other', timestamp: '2026-12-31T00:00:00Z' }) + '\n');
  assert.equal(await findSessionFileForId(sessionDir, 'oneui-target'), matchFile);
  assert.equal(await findSessionFileForId(sessionDir, 'missing'), null);

  // Malformed model ID (missing slash) must fail with PI_INVALID_MODEL rather than silently falling back.
  const runBad = makeFakeRun('pi', 'bad123');
  const turnBad = { error: '', errorCode: '', completed: false };
  let finalized = false;
  await runTurnSdk({
    session: { id: 'bad123', title: '新对话' },
    text: 'hello',
    attachments: [],
    model: 'no-slash-model',
    effort: 'low',
    cwd: base,
    agentDir,
    tools: ['read'],
    directory: path.join(base, 'bad123'),
    run: runBad,
    turn: turnBad,
    expectResume: false,
    bindCliSessionId() {},
    async onFinalize() { finalized = true; },
    helpers: {
      modelKey: (m) => (m?.provider && m?.id ? `${m.provider}/${m.id}` : ''),
      assertResumed: async () => {},
      preparePromptInput,
      toQuestionGroup,
      createEventHandler: () => () => {},
      removeSession: async (id) => { await fs.rm(path.join(base, id), { recursive: true, force: true }); },
      loginRequiredMessage: 'login required',
    },
  });
  assert.equal(finalized, true);
  assert.equal(turnBad.errorCode, 'PI_INVALID_MODEL');

  // run.deleted must remove the session directory on cleanup.
  const delDir = path.join(base, 'del123');
  await fs.mkdir(delDir, { recursive: true });
  await fs.writeFile(path.join(delDir, 'orphan.jsonl'), '{}\n');
  const runDel = makeFakeRun('pi', 'del123');
  runDel.stopping = true;
  runDel.deleted = true;
  await runTurnSdk({
    session: { id: 'del123', title: '新对话' },
    text: 'hello',
    attachments: [],
    model: '',
    effort: '',
    cwd: base,
    agentDir,
    tools: ['read'],
    directory: delDir,
    run: runDel,
    turn: { error: '', completed: false },
    expectResume: false,
    bindCliSessionId() {},
    async onFinalize() {},
    helpers: {
      modelKey: (m) => (m?.provider && m?.id ? `${m.provider}/${m.id}` : ''),
      assertResumed: async () => {},
      preparePromptInput,
      toQuestionGroup,
      createEventHandler: () => () => {},
      removeSession: async (id) => { await fs.rm(path.join(base, id), { recursive: true, force: true }); },
      loginRequiredMessage: 'login required',
    },
  });
  await assert.rejects(fs.access(delDir));
});

test('SDK delivers startup dialogs, cancels before prompt, and releases failed loader leases', { timeout: 12000 }, async (t) => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'pi-sdk-lifecycle-'));
  const entry = path.join(dir, 'sdk.mjs');
  await fs.writeFile(entry, `
    export const calls = { prompt: 0, abort: 0, dispose: 0 };
    export const options = { failReload: false, hang: false, dialogResult: null };
    export const SettingsManager = { create: () => ({}) };
    export class DefaultResourceLoader {
      async reload() { if (options.failReload) throw new Error('fixture reload failed'); }
    }
    export const createCodemodeExtension = () => {};
    export const createToolSearchExtension = () => {};
    export const createMcpExtension = () => {};
    export const SessionManager = { inMemory() {}, create() {} };
    const model = { provider: 'fixture', id: 'local' };
    export async function createAgentSession() {
      return { session: {
        model, thinkingLevel: 'off', getAvailableThinkingLevels: () => ['off'],
        modelRuntime: { getAvailable: async () => [model], async dispose() { calls.dispose++; } },
        async bindExtensions({ uiContext }) { options.dialogResult = await uiContext.confirm('ready', 'Start?'); },
        subscribe() {}, dispose() {},
        async abort() { calls.abort++; },
        async prompt() { calls.prompt++; if (options.hang) await new Promise(resolve => { options.settle = resolve; }); },
      } };
    }
  `);
  const previousEntry = process.env.ONE_UI_PI_SDK_ENTRY;
  const previousInteractive = process.env.ONE_UI_PI_INTERACTIVE_UI;
  t.after(async () => {
    for (const [key, value] of [['ONE_UI_PI_SDK_ENTRY', previousEntry], ['ONE_UI_PI_INTERACTIVE_UI', previousInteractive]]) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    await disposeSdkRuntime();
    await fs.rm(dir, { recursive: true, force: true });
  });
  process.env.ONE_UI_PI_SDK_ENTRY = entry;
  process.env.ONE_UI_PI_INTERACTIVE_UI = '1';
  const { calls, options } = await import(pathToFileURL(entry));
  const start = (run, overrides = {}) => runTurnSdk({
    session: { id: 'lifecycle' }, text: 'hello', attachments: [], cwd: dir, agentDir: dir, directory: dir,
    run, turn: {}, bindCliSessionId() {}, onFinalize() {},
    helpers: {
      modelKey: model => model && model.provider + '/' + model.id,
      toQuestionGroup, preparePromptInput, createEventHandler: () => () => {},
    },
    ...overrides,
  });
  const answerStartup = run => {
    const addQuestion = run.addQuestion;
    run.addQuestion = group => {
      addQuestion(group);
      if (group.status === 'pending') {
        queueMicrotask(() => run.controlHandler({ action: 'respond_request', questionId: group.id, text: '确认' }));
      }
    };
  };

  const cancelled = makeFakeRun('pi', 'cancel');
  answerStartup(cancelled);
  await start(cancelled, {
    helpers: {
      modelKey: model => model && model.provider + '/' + model.id,
      toQuestionGroup, createEventHandler: () => () => {},
      async preparePromptInput(text, _attachments, { signal }) {
        cancelled.stop();
        assert.equal(signal.aborted, true);
        return { message: text, images: [] };
      },
    },
  });
  assert.equal(options.dialogResult, true);
  assert.equal(calls.prompt, 0);
  assert.equal(calls.abort, 1);

  const stalled = makeFakeRun('pi', 'stall');
  answerStartup(stalled);
  options.hang = true;
  let finalized = false;
  const abortTimeout = Promise.withResolvers();
  stalled.onSdkAbortTimeout = abortTimeout.resolve;
  const active = start(stalled, { onFinalize() { finalized = true; } });
  for (let attempt = 0; !options.settle && attempt < 100; attempt++) await delay(10);
  assert.equal(typeof options.settle, 'function');
  stalled.stop();
  const keepAlive = setTimeout(() => abortTimeout.reject(new Error('abort watchdog did not fire')), 7000);
  try {
    await abortTimeout.promise;
    assert.equal(finalized, false);
  } finally {
    clearTimeout(keepAlive);
    options.settle();
    await active;
  }
  assert.equal(finalized, true);

  options.failReload = true;
  const failed = {};
  await start(makeFakeRun('pi', 'failure'), { turn: failed });
  assert.equal(failed.error, 'fixture reload failed');
  await disposeSdkRuntime();
  assert.equal(calls.dispose, 1);
});
