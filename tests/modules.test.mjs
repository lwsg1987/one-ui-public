import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { BACKENDS, getDriver as client } from '../backend/lib/backends/index.mjs';
const modules = new Map();
for (const id of Object.keys(BACKENDS)) modules.set(id, await import('../middleware/'+id+'/lib/backends/index.mjs'));
const getDriver = id => modules.get(id).getDriver(id);
import { resolveAgySelection } from '../middleware/agy/lib/backends/agy.mjs';
import { fetchCodexModels, fetchCodexUsage, parseTomlModelProviders } from '../middleware/codex/lib/backends/codex.mjs';
import { buildHermesCmdArgs, fetchHermesModels, parseHermesConfig, splitHermesModel } from '../middleware/hermes/lib/backends/hermes.mjs';
import {
  DEFAULT_PRICING_CONFIG_PATH,
  dayStartMsInTimeZone,
  getBillingTimeZone,
  getCodexEnvFiles,
  getExtraPathDirs,
  getTimeZone,
  getTitleApiConfig,
  getWorkspaceDir,
  loadRuntimeConfig,
  updateUiTimeZone,
} from '../backend/lib/config.mjs';
import { loadPricingRules, resolveOfficialPricing } from '../backend/lib/token_stats.mjs';
import {
  cleanSessionTitle,
  cleanUserPrompt,
  loadEnvFileMap,
  mapWithConcurrency,
  openReadOnlyDb,
  readEnvKeyFromFile,
  setLruCache,
  splitCodexModel,
  toIsoDate,
  toTimestampMs,
} from '../backend/lib/utils.mjs';
import { renderMarkdown, renderStreamMarkdown } from '../frontend/public/js/markdown.js';
import {
  findLastUserMessage, mergeRevisionPayload, shouldShowStopButton,
} from '../frontend/public/js/composer_helpers.js';
import { state } from '../frontend/public/js/state.js';
import { fmtTime, getTimeZone as getClientTimeZone, setActiveTimeZone } from '../frontend/public/js/utils.js';

test('registry dispatches only declared drivers and keeps quota support explicit', () => {
  for (const [id, metadata] of Object.entries(BACKENDS)) {
    const driver = getDriver(id);
    assert.equal(driver.metadata.id, metadata.id);
    assert.equal(client(id).metadata,metadata);
    assert.deepEqual(Object.keys(modules.get(id).BACKENDS),[id]);
    const executionHooks = driver.runTurn ? ['runTurn'] : ['buildCommand', 'parseEvent', 'formatToolStep'];
    for (const hook of ['fetchModels', 'bindSession', 'commitSession', ...executionHooks]) {
      assert.equal(typeof driver[hook], 'function', `${id}.${hook}`);
    }
  }
  assert.equal(getDriver('hermes').fetchUsage, undefined);
  assert.equal(getDriver('opencode').fetchUsage, undefined);
  assert.throws(() => client('constructor'), { code: 'INVALID_BACKEND' });
  for(const mod of modules.values()) assert.equal(mod.resolveBinary('unknown'),null);
});

test('AGY resolves catalog effort aliases and preserves resume and attachment arguments', async () => {
  const { cmdArgs, envExtras } = await getDriver('agy').buildCommand({
    session: { cliSessionId: 'original' }, model: 'example', effort: 'high', text: 'review',
    attachments: [{ name: 'notes.txt', size: 12, path: '/tmp/notes.txt' }],
    getModels: async () => ({ _internalModels: [{ id: 'example', rawByEffort: { high: 'native-id' } }] }),
  });
  assert.equal(cmdArgs[cmdArgs.indexOf('--model') + 1], 'native-id');
  assert.ok(!cmdArgs.includes('--effort'));
  assert.ok(!cmdArgs.includes('--settings'));
  assert.equal(envExtras.GEMINI_API_KEY, null);
  assert.deepEqual(cmdArgs.slice(-4, -1), ['--conversation', 'original', '-p']);
  assert.match(cmdArgs.at(-1), /review[\s\S]+\/tmp\/notes\.txt/);

  await assert.rejects(getDriver('agy').buildCommand({
    session: { cliSessionId: 'original' }, model: 'gemini-api/demo-alpha', text: 'hi',
    getModels: assert.fail,
  }), { code: 'AGY_API_REMOVED' });
});

test('AGY validates explicit efforts and resolves stale preferences and native model IDs', async () => {
  const demoModel = 'demo-model-1';
  const getModels = async () => ({
    defaultModel: demoModel,
    defaultEffort: 'high',
    _internalModels: [
      { id: demoModel, efforts: ['low', 'high'], rawByEffort: { low: demoModel + '-low', high: demoModel + '-high' } },
      { id: 'demo-studio', efforts: ['medium', 'high'], standalone: true },
    ],
  });
  const resolve = (session, options = {}) => resolveAgySelection({ session, getModels, ...options });
  assert.equal((await resolve({})).modelArg, demoModel + '-high');
  assert.equal((await resolve({}, { model: demoModel })).modelArg, demoModel + '-low');
  assert.equal((await resolve({ model: demoModel, effort: 'xhigh' })).modelArg, demoModel + '-low');
  assert.equal((await resolve({ model: demoModel, effort: 'high' })).modelArg, demoModel + '-high');
  assert.equal((await resolve({ model: demoModel + '-high', effort: 'low' })).effort, 'high');
  await assert.rejects(resolve({}, { model: demoModel + '-high', effort: 'low' }), { code: 'AGY_UNSUPPORTED_EFFORT' });
  await assert.rejects(resolve({}, { model: 'unknown', effort: 'high' }), { code: 'AGY_UNKNOWN_MODEL' });
  assert.equal((await resolve({}, { model: 'demo-studio', effort: 'medium' })).effortArg, 'medium');

  const unavailable = async () => { throw new Error('catalog unavailable'); };
  assert.equal((await resolve({}, { model: demoModel + '-high', getModels: unavailable })).modelArg, demoModel + '-high');
  await assert.rejects(resolve({}, { model: demoModel, effort: 'high', getModels: unavailable }),
    { code: 'AGY_MODELS_UNAVAILABLE' });
});

test('Codex token accumulation is isolated by turn and prefers unique snapshots', () => {
  const driver = getDriver('codex');
  const first = { turn: driver.createTurn(), session: {}, run: {} };
  const second = { turn: driver.createTurn(), session: {}, run: {} };
  for (const total of [23, 23, 12]) {
    driver.parseEvent({ type: 'token_count', info: { last_token_usage: { total_tokens: total } } }, first);
  }
  for (const context of [first, second]) {
    driver.parseEvent({ type: 'turn.completed', usage: { total_tokens: 90 } }, context);
    driver.finalizeTurn(context);
  }
  assert.equal(first.turn.usage.total_tokens, 35);
  assert.equal(second.turn.usage.total_tokens, 90);
});

test('Hermes binds stderr session IDs and matches stream-json tool results by ID', () => {
  const driver = getDriver('hermes');
  const ids = [];
  const context = { run: { steps: [] }, turn: {}, bindCliSessionId: (id) => ids.push(id) };
  driver.parseStderr('session_id: native-1', context);
  for (const id of ['first', 'second']) {
    const { step } = driver.parseEvent({
      type: 'tool_use', tool_call_id: id, name: 'read_file', input: { path: `/tmp/${id}` },
    }, context);
    context.run.steps.push(step);
  }
  const failed = driver.parseEvent({
    type: 'tool_result', tool_call_id: 'second', name: 'read_file',
    output: 'permission denied', is_error: true, duration_ms: 21,
  }, context);
  const done = driver.parseEvent({
    type: 'tool_result', tool_call_id: 'first', name: 'read_file',
    output: 'Error counter: 0', is_error: false, duration_ms: 0,
  }, context);
  assert.deepEqual(ids, ['native-1']);
  assert.equal(failed.step.key, context.run.steps[1].key);
  assert.equal(failed.step.status, 'error');
  assert.equal(failed.step.durationMs, 21);
  assert.match(failed.step.detail, /permission denied/);
  assert.match(failed.step.detail, /\/tmp\/second/);
  assert.equal(done.step.key, context.run.steps[0].key);
  assert.equal(done.step.status, 'done');
  assert.equal(done.step.durationMs, 0);
  assert.match(done.step.detail, /Error counter: 0/);
});

test('Hermes matches ID-less tool results by name in start order', () => {
  const { formatToolStep } = getDriver('hermes');
  const steps = [];
  for (const name of ['terminal', 'read_file', 'read_file']) {
    steps.push(formatToolStep({ type: 'tool_use', name }, steps).step);
  }
  assert.equal(new Set(steps.map((step) => step.key)).size, 3);
  const complete = (output) => formatToolStep({ type: 'tool_result', name: 'read_file', output }, steps).step;
  const first = complete('first output');
  assert.equal(first.key, steps[1].key);
  steps[1] = first;
  const second = complete('second output');
  assert.equal(second.key, steps[2].key);
  assert.match(second.detail, /second output/);
  assert.equal(steps[0].status, 'running');
});

test('Markdown escapes raw HTML and scopes sandbox images to the current session', () => {
  const previous = { backend: state.backend, current: state.current };
  try {
    state.backend = 'agy';
    state.current = { id: 'session-1' };
    const html = renderMarkdown('**bold** <script>\n\n![image](sandbox:/mnt/data/example.png)');
    assert.match(html, /<strong>bold<\/strong> &lt;script&gt;/);
    assert.match(html, /sandbox%3A%2Fmnt%2Fdata%2Fexample.png&amp;backend=agy&amp;sid=session-1/);
  } finally {
    Object.assign(state, previous);
  }
});

test('sandbox links render preview and download controls in history and streaming messages', () => {
  const previous = { backend: state.backend, current: state.current };
  try {
    state.backend = 'codex';
    state.current = { id: 'original' };
    const source = '[下载 V2 脱敏规则](sandbox:/mnt/data/oneui-redaction-v2.json)';
    for (const html of [renderMarkdown(source), renderStreamMarkdown(source).tail]) {
      assert.match(html, /class="md-file-card"/);
      assert.match(html, /下载 V2 脱敏规则/);
      assert.match(html, /data-path="sandbox:\/mnt\/data\/oneui-redaction-v2.json"/);
      assert.match(html, /href="\/api\/file\?path=sandbox%3A%2Fmnt%2Fdata%2Foneui-redaction-v2.json&amp;backend=codex&amp;sid=original&amp;download=1" download/);
    }
    const zip = renderMarkdown('[<bundle>](sandbox:/mnt/data/资料 A&B.zip)');
    assert.match(zip, /&lt;bundle&gt;/);
    assert.match(zip, /%20A%26B.zip/);
    assert.doesNotMatch(zip, /preview-trigger/);
    assert.match(zip, /data-risk-download=/);
    for (const name of ['installer.exe', 'opendesign.wasm', 'README', '.env.json', 'key.pem']) {
      const html = renderMarkdown('[文件](sandbox:/mnt/data/' + name + ')');
      assert.match(html, /data-risk-download="\/api\/file/);
    }
    const generic = renderMarkdown('[文件](sandbox:/mnt/data/file.custom-format)');
    assert.match(generic, /href="\/api\/file[^"]+download=1" download/);
    assert.doesNotMatch(generic, /data-risk-download|preview-trigger/);
    for (const name of ['../test.json', '%2e%2e/test.json', './file', 'a//b', '%ZZ.json']) {
      assert.doesNotMatch(renderMarkdown('[file](sandbox:/mnt/data/' + name + ')'), /api\/file/);
    }
    assert.doesNotMatch(renderMarkdown('`' + source + '`'), /api\/file/);
  } finally {
    Object.assign(state, previous);
  }
});

test('Markdown unescapes HTML entities in local links and images without double-encoding or XSS', () => {
  const previous = { workspaceDir: state.workspaceDir };
  try {
    state.workspaceDir = '/workspace/demo';
    const md = [
      "[R&D note](/workspace/demo/R&D/Bob's_notes.md)",
      "[Literal entity](/workspace/demo/a&amp;b.txt)",
      "[Raw bin](file:///workspace/demo/a&b'c.zip)",
      "![Pic](/workspace/demo/a&b'c.png)",
      '[Docs](https://example.com/q?a=1&b=2#top)',
      '[AttrEscape](https://example.com/"onclick="alert)',
      '[BadProto](javascript:alert)',
    ].join('\n\n');
    const html = renderMarkdown(md);

    // Local previewable link: single-escaped data-path, real & encoded as %26 (no %26amp%3B)
    assert.match(html, /data-path="\/workspace\/demo\/R&amp;D\/Bob&#39;s_notes\.md"/);
    assert.match(html, /href="\/api\/file\?path=%2Fworkspace%2Fdemo%2FR%26D%2FBob&#39;s_notes\.md&amp;download=1"/);
    assert.doesNotMatch(html, /%26%2339%3B|&amp;amp;amp;|&amp;#39;/);

    // Literal &amp; in path is preserved (not double-unescaped into &)
    assert.match(html, /data-path="\/workspace\/demo\/a&amp;amp;b\.txt"/);
    assert.match(html, /href="\/api\/file\?path=%2Fworkspace%2Fdemo%2Fa%26amp%3Bb\.txt&amp;download=1"/);

    // Local non-previewable file:// link
    assert.match(html, /data-risk-download="\/api\/file\?path=%2Fworkspace%2Fdemo%2Fa%26b&#39;c\.zip&amp;download=1"/);

    // Image link with & and ' should not duplicate into the outgoing files tray
    assert.match(html, /src="\/api\/file\?path=%2Fworkspace%2Fdemo%2Fa%26b&#39;c\.png"/);
    assert.doesNotMatch(html, /class="md-file-bar"/);

    // External URL keeps &amp;, escapes quotes cleanly, and rejects javascript: links
    assert.match(html, /<a href="https:\/\/example\.com\/q\?a=1&amp;b=2#top" target="_blank" rel="noopener noreferrer">Docs<\/a>/);
    assert.match(html, /<a href="https:\/\/example\.com\/&quot;onclick=&quot;alert" target="_blank" rel="noopener noreferrer">AttrEscape<\/a>/);
    assert.doesNotMatch(html, /href="javascript:/i);
  } finally {
    Object.assign(state, previous);
  }
});

test('Markdown renders nested mixed lists, continuations, start=0, depth caps, and indented code blocks', () => {
  const md = [
    '0. Setup',
    '   - Install deps',
    '     - Node 22',
    '     - npm',
    '   - Configure env',
    '     extra detail',
    '1. Run',
    '   ```bash',
    '   npm test',
    '   ```',
    '',
    '2. Verify',
    '\t1. Unit',
    '\t2. E2E',
  ].join('\n');
  const html = renderMarkdown(md, { includeOutgoingTray: false });

  assert.equal(
    html,
    '<ol start="0">'
      + '<li>Setup<ul>'
      + '<li>Install deps<ul><li>Node 22</li><li>npm</li></ul></li>'
      + '<li>Configure env<br>extra detail</li>'
      + '</ul></li>'
      + '<li>Run<div class="code-block"><div class="code-head"><span>bash</span><button class="copy-btn" type="button">复制</button></div><pre><code>npm test</code></pre></div></li>'
      + '<li>Verify<ol><li>Unit</li><li>E2E</li></ol></li>'
      + '</ol>'
  );

  // 1-space stray indent does not nest under a parent item
  const strayIndent = renderMarkdown('10. Parent\n - Sibling', { includeOutgoingTray: false });
  assert.equal(strayIndent, '<ol start="10"><li>Parent</li></ol><ul><li>Sibling</li></ul>');

  // Deeply nested lists are capped safely without stack overflow
  const deepMd = Array.from({ length: 120 }, (_, idx) => `${'  '.repeat(idx)}- level ${idx}`).join('\n');
  const deepHtml = renderMarkdown(deepMd, { includeOutgoingTray: false });
  assert.match(deepHtml, /level 0/);
  assert.match(deepHtml, /level 119/);
});

test('incremental Markdown matches full rendering at every boundary and resets on replacement', (t) => {
  const previousWorkspace = state.workspaceDir;
  t.after(() => { state.workspaceDir = previousWorkspace; });
  state.workspaceDir = '/workspace/demo';
  const source = [
    '## 进度', 'See /workspace/demo/example.md', '', '1. parent', '   - child', '',
    '   ```js', '   const name = "<script>";', '   ```', '', '2. more', '',
    '| a | b |', '|---|---|', '| 1 | 2 |', '', '> quote', '> more', '',
    '[report](/workspace/demo/example.md)', '~~~txt', 'not a **link**', '~~~', 'final',
  ].join('\r\n');
  let frozen = '';
  let previous;
  for (let length = 1; length <= source.length; length++) {
    const text = source.slice(0, length);
    const result = renderStreamMarkdown(text, previous);
    frozen += result.frozen;
    assert.equal(frozen + result.tail, renderMarkdown(text, { isStreaming: true }));
    previous = result;
  }
  assert.ok(frozen.includes('<table>'));
  const replacement = renderStreamMarkdown('replacement', previous);
  assert.ok(replacement.reset);
  assert.equal(replacement.frozen + replacement.tail, '<p>replacement</p>');
});

test('stream snapshots reuse only a matching stable prefix and invalidate changed redactions', () => {
  const source = 'first\r\n\r\nsecond\r\n\r\nlast';
  const initial = renderStreamMarkdown(source);
  const update = source.replace('last', 'updated');
  const result = renderStreamMarkdown(update, initial);
  assert.equal(result.reset, false);
  assert.equal(initial.frozen + result.frozen + result.tail, renderMarkdown(update, { isStreaming: true }));
  assert.ok(renderStreamMarkdown(source.replace('second', 'changed'), initial).reset);
  const original = state.currentRedactionMap;
  try {
    state.currentRedactionMap = {};
    assert.ok(renderStreamMarkdown(source, initial).reset);
  } finally {
    state.currentRedactionMap = original;
  }
});

test('assistant Markdown hides provider history references without changing source or quoted code', () => {
  const marker = '<!-- Provider Ref · DemoSourceNoteTextLinkFileTag -->';
  const opts = { hideProviderReferences: true };
  const text = '先说一～';
  assert.equal(renderMarkdown(`${text}${marker}\n\n${marker}`, opts), `<p>${text}</p>`);
  assert.match(renderMarkdown(marker), /&lt;!-- Provider Ref/);
  assert.match(renderMarkdown('<!-- other comment -->', opts), /&lt;!-- other comment/);
  assert.match(renderMarkdown('`' + marker + '`', opts), /<code>&lt;!-- Provider Ref/);
  assert.match(renderMarkdown('```html\n' + marker + '\n```', opts), /<pre><code>&lt;!-- Provider Ref/);

  const prefix = '第一段\n\n第二段\n\n第三段\n\n';
  const initial = renderStreamMarkdown(prefix + text, undefined, opts);
  let frozen = initial.frozen;
  let previous = initial;
  for (let size = 1; size <= marker.length; size++) {
    const source = prefix + text + marker.slice(0, size);
    const frame = renderStreamMarkdown(source, previous, opts);
    if (frame.reset) frozen = '';
    frozen += frame.frozen;
    assert.equal(frozen + frame.tail, renderMarkdown(prefix + text, opts));
    assert.equal(frame.source, source);
    previous = frame;
  }
});

test('Markdown renders unclosed streaming fenced code blocks without flicker and respects container boundaries', (t) => {
  const previousWorkspace = state.workspaceDir;
  t.after(() => { state.workspaceDir = previousWorkspace; });
  state.workspaceDir = '/workspace/demo';
  // Partial SSE stream with unclosed fence containing markdown-like syntax and a workspace file path
  const streaming = [
    'Intro',
    '```python',
    '# not a heading',
    '- not a list',
    'path = "/workspace/demo/secret.txt"',
  ].join('\n');
  const streamingHtml = renderMarkdown(streaming, { isStreaming: true });
  assert.match(streamingHtml, /^<p>Intro<\/p><div class="code-block is-streaming">/);
  assert.match(streamingHtml, /<span>python<\/span>/);
  assert.match(streamingHtml, /<pre><code># not a heading\n- not a list\npath = &quot;\/workspace\/demo\/secret\.txt&quot;<\/code><\/pre>/);
  assert.doesNotMatch(streamingHtml, /<h1>|<ul>|class="md-file-bar"/);

  // Non-streaming unclosed fence still renders as a code block, without is-streaming class
  const staticUnclosed = renderMarkdown(streaming);
  assert.match(staticUnclosed, /^<p>Intro<\/p><div class="code-block">/);
  assert.doesNotMatch(staticUnclosed, /is-streaming/);

  // Opening fence alone at EOF during streaming
  const openingOnly = renderMarkdown('```ts', { includeOutgoingTray: false, isStreaming: true });
  assert.match(openingOnly, /^<div class="code-block is-streaming">.*<span>ts<\/span>.*<pre><code><\/code><\/pre><\/div>$/);

  // Closing the fence produces the same code-block structure without is-streaming
  const closedHtml = renderMarkdown(`${streaming}\n\`\`\``, { isStreaming: true });
  assert.match(closedHtml, /^<p>Intro<\/p><div class="code-block">/);
  assert.doesNotMatch(closedHtml, /is-streaming/);

  // Unclosed indented fence inside a list closes when a dedented list item exits the container
  const listUnclosedFence = [
    '1. Step one',
    '   ```bash',
    '   npm test',
    '2. Step two',
    '',
    'See /workspace/demo/report.pdf',
  ].join('\n');
  const listFenceHtml = renderMarkdown(listUnclosedFence);
  assert.match(listFenceHtml, /<li>Step one<div class="code-block">.*<code>npm test<\/code>.*<\/div><\/li><li>Step two<\/li>/);
  assert.match(listFenceHtml, /class="md-file-bar"/);

  // 4-backtick outer fence preserves inner 3-backtick fence
  const nestedFence = '````markdown\n```js\nalert(1);\n```\n````';
  const nestedHtml = renderMarkdown(nestedFence, { includeOutgoingTray: false });
  assert.match(nestedHtml, /<span>markdown<\/span>/);
  assert.match(nestedHtml, /<pre><code>```js\nalert\(1\);\n```<\/code><\/pre>/);

  // Single-line inline triple backticks do not open a fenced code block
  const inlineTicks = renderMarkdown('```inline```', { includeOutgoingTray: false });
  assert.doesNotMatch(inlineTicks, /class="code-block"/);

  // NUL characters in text do not cause placeholder collisions or slowdown
  const withNul = `${'\u0000'.repeat(1024)}\n\`\`\`txt\nok\n\`\`\``;
  assert.match(renderMarkdown(withNul, { includeOutgoingTray: false }), /<pre><code>ok<\/code><\/pre>/);
});

test('SSE completion rechecks stale running details and ignores navigation during the retry', async (context) => {
  globalThis.document = { querySelector: () => null };
  globalThis.window = { matchMedia: () => ({ matches: false }) };
  const previous = { backend: state.backend, current: state.current, navToken: state.navToken };
  context.after(() => {
    delete globalThis.window;
    delete globalThis.document;
    Object.assign(state, previous);
  });
  const { syncSessionState } = await import('../frontend/public/js/sse.js');
  state.backend = 'hermes';
  state.current = { id: 'original' };
  let requests = 0;
  context.mock.method(globalThis, 'fetch', async () => {
    requests++;
    if (requests === 2) {
      state.navToken++;
      state.current = { id: 'next' };
    }
    return Response.json({ session: { id: 'original', running: requests === 1 } });
  });
  await syncSessionState(state.backend, state.current.id, state.navToken, state.runToken);
  assert.equal(requests, 2);
  assert.deepEqual(state.current, { id: 'next' });
});

test('late monitor and task responses cannot overwrite fresh snapshots; failures are marked until recovery', async (context) => {
  globalThis.document = { hidden: false, querySelector: () => null };
  globalThis.window = { matchMedia: () => ({ matches: false }) };
  const { el } = await import('../frontend/public/js/dom.js');
  const { loadSysinfo } = await import('../frontend/public/js/sysinfo.js');
  const { refreshRunningTasks } = await import('../frontend/public/js/tasks.js');
  const classes = () => {
    const names = new Set(['hidden']);
    return {
      contains: name => names.has(name),
      add: name => names.add(name),
      remove: name => names.delete(name),
      toggle: (name, enabled) => enabled ? names.add(name) : names.delete(name),
    };
  };
  const previous = { ...el };
  const priorState = { ...state };
  context.after(() => {
    delete globalThis.document;
    delete globalThis.window;
    Object.assign(el, previous);
    Object.assign(state, priorState);
  });
  state.resourceSeq = new Map();
  state.prevRunningTaskMap = new Map();
  el.sysinfoBar = { classList: classes(), dataset: { ready: '1' }, querySelector: selector => selector === '.sys-metric' ? {} : null };
  el.tasksBtn = { classList: classes() };
  el.tasksBadge = { classList: classes() };
  el.tasksModal = { classList: classes() };
  el.tasksMeta = {};
  const delayed = Promise.withResolvers();
  let mode = 'late';
  context.mock.method(globalThis, 'fetch', async path => {
    const late = mode === 'late';
    if (late) await delayed.promise;
    if (mode === 'offline') throw new Error('offline');
    if (path === '/api/tasks') return Response.json({ tasks: late ? [{ backend: 'codex', id: 'late' }] : [] });
    return Response.json({ ok: true, updated_at: late ? '10:00:00' : '10:00:05' });
  });
  const poll = () => Promise.all([loadSysinfo(), refreshRunningTasks()]);
  const pending = poll();
  mode = 'fresh';
  await poll();
  delayed.resolve();
  await pending;
  assert.match(el.sysinfoBar.title, /10:00:05/);
  assert.deepEqual(state.runningTasks, []);
  mode = 'offline';
  await poll();
  assert.match(el.sysinfoBar.title, /已过期/);
  assert.ok(el.tasksBtn.classList.contains('is-stale'));
  mode = 'fresh';
  await poll();
  assert.ok(!el.sysinfoBar.classList.contains('is-stale'));
  assert.ok(!el.tasksBtn.classList.contains('is-stale'));
});

test('lib/utils unifies concurrency mapping, LRU caching, timestamps, titles, .env parsing, and Codex model split', async () => {
  // mapWithConcurrency preserves order, caps active workers, and clamps invalid concurrency
  let active = 0;
  let peak = 0;
  const out = await mapWithConcurrency([1, 2, 3, 4, 5], 2, async (n) => {
    active++;
    peak = Math.max(peak, active);
    await new Promise((r) => setTimeout(r, 5));
    active--;
    return n * 10;
  });
  assert.deepEqual(out, [10, 20, 30, 40, 50]);
  assert.ok(peak <= 2);
  assert.deepEqual(await mapWithConcurrency([7], 0, async (n) => n + 1), [8]);

  // setLruCache refreshes recency, evicts oldest, and handles undefined keys safely
  const cache = new Map();
  setLruCache(cache, undefined, 0, 2);
  setLruCache(cache, 'a', 1, 2);
  setLruCache(cache, 'b', 2, 2);
  setLruCache(cache, 'a', 10, 2);
  setLruCache(cache, 'c', 3, 2);
  assert.deepEqual([...cache.entries()], [['a', 10], ['c', 3]]);

  // openReadOnlyDb returns null cleanly for nonexistent paths
  assert.equal(openReadOnlyDb('/nonexistent/one-ui-test.db'), null);

  // toTimestampMs & toIsoDate handle SQLite naive UTC, seconds, ms, out-of-range numbers, and invalid inputs
  assert.equal(toTimestampMs('2026-12-24 04:01:04'), Date.parse('2026-12-24T04:01:04.000Z'));
  assert.equal(toIsoDate('2026-12-24 04:01:04'), '2026-12-24T04:01:04.000Z');
  assert.equal(toTimestampMs(1700000000), 1700000000000);
  assert.equal(toTimestampMs(1e18), 0);
  assert.doesNotThrow(() => toIsoDate(1e18));
  assert.equal(toTimestampMs('invalid'), 0);

  // cleanUserPrompt & cleanSessionTitle strip wrapper/memory/system blocks without leaking stripped text into titles
  const wrapped = '<USER_REQUEST>\n  修复   Bug\n【自动召回的历史记忆参考】abc\n（系统提示：当前为独立网页版对话通道）xyz\n</USER_REQUEST>';
  assert.equal(cleanUserPrompt(wrapped), '修复   Bug');
  assert.equal(cleanSessionTitle(wrapped, { fallback: '默认', maxLength: 48 }), '修复 Bug');
  assert.equal(cleanSessionTitle('【自动召回的历史记忆参考】敏感内容', { fallback: '默认' }), '默认');
  assert.equal(cleanSessionTitle('   ', { fallback: '默认' }), '默认');
  assert.equal(cleanSessionTitle('1234567890', { maxLength: 5 }), '12345…');

  // loadEnvFileMap & readEnvKeyFromFile respect blockedKeys, quotes, CRLF, null-prototype, and file-order lookup
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'oneui-utils-'));
  const envFile = path.join(tmpDir, 'test.env');
  try {
    await fs.writeFile(
      envFile,
      [
        '# comment',
        'export PATH=/evil',
        '__proto__=bad',
        'DEMO_ALT_API_KEY="fk-1"',
        "ONE_UI_TITLE_API_KEY='tk-2'",
        'SINGLE_QUOTE="',
      ].join('\r\n'),
      'utf8'
    );
    const map = await loadEnvFileMap(envFile, { blockedKeys: new Set(['PATH']) });
    assert.equal(Object.getPrototypeOf(map), null);
    assert.equal(map.PATH, undefined);
    assert.equal(map.toString, undefined);
    assert.equal(map.DEMO_ALT_API_KEY, 'fk-1');
    assert.equal(map.ONE_UI_TITLE_API_KEY, 'tk-2');
    assert.equal(map.SINGLE_QUOTE, '"');

    // Preserves file-order first non-empty match semantics for readEnvKeyFromFile
    const picked = await readEnvKeyFromFile(envFile, ['ONE_UI_TITLE_API_KEY', 'DEMO_ALT_API_KEY']);
    assert.equal(picked, 'fk-1');
  } finally {
    await fs.rm(tmpDir, { recursive: true, force: true });
  }

  // splitCodexModel splits provider/model cleanly
  assert.deepEqual(splitCodexModel('relay-f/demo-general'), { provider: 'relay-f', model: 'demo-general' });
  assert.deepEqual(splitCodexModel('demo-model-plus'), { provider: '', model: 'demo-model-plus' });
  assert.deepEqual(splitCodexModel(''), { provider: '', model: '' });
});

test('lib/config and externalized config/pricing.json decouple host-specific env, timezone, paths, and pricing', async () => {
  // Timezone resolution & invalid timezone fallback
  assert.equal(getTimeZone({ ONE_UI_TIMEZONE: 'America/New_York' }, { timezone: 'Asia/Tokyo' }), 'America/New_York');
  assert.equal(getTimeZone({ ONE_UI_TIMEZONE: 'Invalid/Zone' }, { timezone: 'Asia/Tokyo' }), 'Asia/Tokyo');
  assert.equal(getTimeZone({ TZ: 'UTC' }, {}), 'UTC');
  assert.equal(getBillingTimeZone({ ONE_UI_BILLING_TIMEZONE: 'Asia/Shanghai', ONE_UI_TIMEZONE: 'UTC' }, {}), 'Asia/Shanghai');

  // Timezone-accurate day start across standard, fractional, DST, and midnight-DST gap timezones
  const sampleNow = new Date('2026-12-26T05:30:00.000Z');
  assert.equal(new Date(dayStartMsInTimeZone('Asia/Shanghai', 0, sampleNow)).toISOString(), '2026-12-25T16:00:00.000Z');
  assert.equal(new Date(dayStartMsInTimeZone('UTC', 0, sampleNow)).toISOString(), '2026-12-26T00:00:00.000Z');
  assert.equal(new Date(dayStartMsInTimeZone('Asia/Kolkata', 0, sampleNow)).toISOString(), '2026-12-25T18:30:00.000Z');
  assert.equal(new Date(dayStartMsInTimeZone('Asia/Kathmandu', 0, sampleNow)).toISOString(), '2026-12-25T18:15:00.000Z');
  assert.equal(new Date(dayStartMsInTimeZone('America/New_York', 0, new Date('2026-07-15T12:00:00.000Z'))).toISOString(), '2026-07-15T04:00:00.000Z');
  // America/New_York spring-forward (23h day) & fall-back (25h day)
  const nySpringDay = dayStartMsInTimeZone('America/New_York', 0, new Date('2026-03-08T12:00:00.000Z'));
  const nyNextDay = dayStartMsInTimeZone('America/New_York', 0, new Date('2026-03-09T12:00:00.000Z'));
  assert.equal((nyNextDay - nySpringDay) / 3600000, 23);
  const nyFallDay = dayStartMsInTimeZone('America/New_York', 0, new Date('2026-11-01T12:00:00.000Z'));
  const nyAfterFall = dayStartMsInTimeZone('America/New_York', 0, new Date('2026-11-02T12:00:00.000Z'));
  assert.equal((nyAfterFall - nyFallDay) / 3600000, 25);
  // America/Sao_Paulo 2018-11-04 midnight DST gap: 00:00 does not exist, day starts at 01:00 local (03:00 UTC)
  assert.equal(
    new Date(dayStartMsInTimeZone('America/Sao_Paulo', 0, new Date('2018-11-04T12:00:00.000Z'))).toISOString(),
    '2018-11-04T03:00:00.000Z'
  );
  // Pacific/Apia 2011-12-30 skipped entire calendar day: resolves to first valid instant (2011-12-31 00:00 local = 2011-12-30T10:00Z)
  assert.equal(
    new Date(dayStartMsInTimeZone('Pacific/Apia', 0, new Date('2011-12-31T00:00:00.000Z'))).toISOString(),
    '2011-12-30T10:00:00.000Z'
  );
  assert.equal(new Date(dayStartMsInTimeZone('Asia/Shanghai', 6, sampleNow)).toISOString(), '2026-12-19T16:00:00.000Z');

  // Default workspace resolves to ~/work rather than process.cwd() or /
  assert.equal(getWorkspaceDir({ HOME: '/tmp/user' }, {}), '/tmp/user/work');
  assert.equal(getWorkspaceDir({ HOME: '/tmp/user', ONE_UI_WORKSPACE: '~/custom' }, {}), '/tmp/user/custom');

  // Extra PATH dirs include current Node bin dir automatically without hardcoded /usr/local/bin
  const extraDirs = getExtraPathDirs({ ONE_UI_EXTRA_PATH: '/custom/bin:relative/ignored' }, { extraPath: ['/cfg/bin'] });
  assert.ok(extraDirs.includes(path.dirname(process.execPath)));
  assert.ok(extraDirs.includes('/custom/bin'));
  assert.ok(extraDirs.includes('/cfg/bin'));
  assert.ok(!extraDirs.includes('relative/ignored'));

  // Portable defaults have no personal gateway/env hardcoding, and explicit [] disables defaults
  const portableTitle = getTitleApiConfig({ HOME: '/tmp/user' }, {});
  assert.equal(portableTitle.baseUrl, '');
  assert.equal(portableTitle.model, '');
  assert.deepEqual(portableTitle.envFiles, ['/tmp/user/.codex/.env']);
  assert.deepEqual(getCodexEnvFiles({ HOME: '/tmp/user' }, {}), ['/tmp/user/.codex/.env']);
  assert.deepEqual(getCodexEnvFiles({ HOME: '/tmp/user' }, { codex: { envFiles: [] } }), []);

  // Env overrides take precedence over config file
  const envTitle = getTitleApiConfig(
    {
      ONE_UI_TITLE_API_BASE: 'http://127.0.0.1:9000/v1/',
      ONE_UI_TITLE_MODEL: 'small-model',
      ONE_UI_TITLE_ENV_FILES: '/etc/a.env:/etc/b.env',
    },
    { titleApi: { baseUrl: 'http://ignored', model: 'ignored', envFiles: ['/ignored'] } }
  );
  assert.equal(envTitle.baseUrl, 'http://127.0.0.1:9000/v1');
  assert.equal(envTitle.model, 'small-model');
  assert.deepEqual(envTitle.envFiles, ['/etc/a.env', '/etc/b.env']);

  // External config & pricing JSON loading + stateful flags & malformed entry resilience
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'oneui-cfg-'));
  try {
    const cfgFile = path.join(tmpDir, 'custom.json');
    await fs.writeFile(cfgFile, JSON.stringify({ timezone: 'Europe/Berlin', codex: { envFiles: ['~/my.env'] } }), 'utf8');
    const loadedCfg = loadRuntimeConfig(cfgFile);
    assert.equal(loadedCfg.timezone, 'Europe/Berlin');
    assert.deepEqual(loadRuntimeConfig(path.join(tmpDir, 'missing.json')), {});

    // Default config/pricing.json works consistently across repeated calls
    const defaultRules = loadPricingRules(DEFAULT_PRICING_CONFIG_PATH);
    assert.equal(defaultRules.length, 2);
    for (let k = 0; k < 5; k++) {
      assert.equal(resolveOfficialPricing('demo-model-pro', defaultRules).matched, true);
    }

    // Custom pricing file rejects invalid regex, stateful g/y flags, null/negative prices
    const pricingFile = path.join(tmpDir, 'pricing.json');
    await fs.writeFile(
      pricingFile,
      JSON.stringify({
        rules: [
          { pattern: '[invalid-regex', input: 1, cacheRead: 0, output: 2, label: 'Broken' },
          { pattern: 'negative', input: -1, cacheRead: 0, output: 1, label: 'Neg' },
          { pattern: 'null-price', input: null, cacheRead: 0, output: 1, label: 'NullPrice' },
          { pattern: 'stateful', flags: 'gi', input: 1, cacheRead: 0, output: 2, label: 'Stateful' },
          { pattern: '^custom-model$', flags: 'i', input: 1.5, cacheRead: 0.2, output: 4.5, label: 'Custom Model' },
        ],
      }),
      'utf8'
    );
    const customRules = loadPricingRules(pricingFile);
    assert.equal(customRules.length, 1);
    assert.deepEqual(resolveOfficialPricing('CUSTOM-MODEL', customRules), {
      input: 1.5,
      cacheRead: 0.2,
      output: 4.5,
      label: 'Custom Model',
      matched: true,
    });

    // Persistent UI timezone setting (isolated filePath) validates, saves, and clears cleanly
    const uiSettingsFile = path.join(tmpDir, 'ui_settings.json');
    const savedTz = await updateUiTimeZone('Europe/Berlin', { filePath: uiSettingsFile });
    assert.equal(savedTz.timeZone, 'Europe/Berlin');
    assert.equal(savedTz.savedTimeZone, 'Europe/Berlin');
    const persisted = JSON.parse(await fs.readFile(uiSettingsFile, 'utf8'));
    assert.equal(persisted.timezone, 'Europe/Berlin');

    await assert.rejects(
      () => updateUiTimeZone('Invalid/Zone', { filePath: uiSettingsFile }),
      (err) => err?.status === 400
    );
    await assert.rejects(
      () => updateUiTimeZone(null, { filePath: uiSettingsFile }),
      (err) => err?.status === 400
    );
    await assert.rejects(
      () => updateUiTimeZone(['UTC'], { filePath: uiSettingsFile }),
      (err) => err?.status === 400
    );

    const clearedTz = await updateUiTimeZone('', { filePath: uiSettingsFile });
    assert.equal(clearedTz.savedTimeZone, '');
    const clearedPersisted = JSON.parse(await fs.readFile(uiSettingsFile, 'utf8'));
    assert.equal(clearedPersisted.timezone, undefined);

    // Frontend active timezone updates fmtTime dynamically
    const prevClientTz = getClientTimeZone();
    try {
      setActiveTimeZone('UTC');
      assert.equal(fmtTime('2026-12-26T00:15:00.000Z'), '12/26 00:15');
      setActiveTimeZone('Asia/Tokyo');
      assert.equal(fmtTime('2026-12-26T00:15:00.000Z'), '12/26 09:15');
    } finally {
      setActiveTimeZone(prevClientTz);
    }
  } finally {
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
});

test('composer_helpers toggle stop vs send button and merge revision payloads cleanly', () => {
  // Idle: always show Send (never Stop)
  assert.equal(shouldShowStopButton({ running: false, inputText: '' }), false);
  assert.equal(shouldShowStopButton({ running: false, inputText: 'hello' }), false);

  // Running with empty composer: show Stop
  assert.equal(shouldShowStopButton({ running: true, inputText: '   ', pendingAttachmentsCount: 0, uploadingCount: 0 }), true);

  // Running with typed text, attachment, or active upload: morph back to Send
  assert.equal(shouldShowStopButton({ running: true, inputText: '补充说明' }), false);
  assert.equal(shouldShowStopButton({ running: true, inputText: '', pendingAttachmentsCount: 1 }), false);
  assert.equal(shouldShowStopButton({ running: true, inputText: '', uploadingCount: 1 }), false);

  // Revision merges last user message text + new text and deduplicates attachments by path
  const messages = [
    { role: 'user', content: '第一轮问题' },
    { role: 'assistant', content: '第一轮回复' },
    {
      role: 'user',
      content: '重构 markdown.js',
      attachments: [{ name: 'a.txt', path: '/workspace/demo/a.txt', size: 10 }],
    },
    { role: 'assistant', content: '正在思考…' },
  ];
  const lastUser = findLastUserMessage(messages);
  assert.equal(lastUser?.content, '重构 markdown.js');

  const merged = mergeRevisionPayload(lastUser, {
    rawText: '顺便补上单测',
    attachments: [
      { name: 'a.txt', path: '/workspace/demo/a.txt', size: 10 },
      { name: 'b.png', path: '/workspace/demo/b.png', size: 20 },
    ],
  });
  assert.equal(merged.text, '重构 markdown.js\n\n【补充修正】\n顺便补上单测');
  assert.deepEqual(merged.attachments.map((x) => x.path), ['/workspace/demo/a.txt', '/workspace/demo/b.png']);

  // Revision with only a new attachment still preserves previous prompt
  const attOnly = mergeRevisionPayload(lastUser, {
    rawText: '',
    attachments: [{ name: 'c.pdf', path: '/workspace/demo/c.pdf', size: 30 }],
  });
  assert.match(attOnly.text, /重构 markdown\.js[\s\S]+【补充修正】/);
  assert.equal(attOnly.attachments.length, 2);

  // Revision without any previous user message falls back cleanly to new message
  const noPrev = mergeRevisionPayload(null, { rawText: '直接发送', attachments: [] });
  assert.equal(noPrev.text, '直接发送');
});

test('notifyAgentCompleted plays once per completed session run and allows distinct sessions or new runs', async (context) => {
  let oscStarts = 0;
  class FakeAudioContext {
    constructor() {
      this.currentTime = 0;
      this.state = 'running';
      this.destination = {};
    }
    createOscillator() {
      return {
        type: 'sine',
        frequency: {
          setValueAtTime() {},
          exponentialRampToValueAtTime() {},
        },
        connect() {},
        start() { oscStarts++; },
        stop() {},
      };
    }
    createGain() {
      return {
        gain: {
          setValueAtTime() {},
          linearRampToValueAtTime() {},
          exponentialRampToValueAtTime() {},
        },
        connect() {},
      };
    }
    resume() { return Promise.resolve(); }
  }

  const prevDoc = globalThis.document;
  const prevWin = globalThis.window;
  const prevSettings = { ...state.settings };
  globalThis.document = { hidden: true, title: '', hasFocus: () => false };
  globalThis.window = { AudioContext: FakeAudioContext };
  state.settings = { ...state.settings, notifySoundEnabled: true, notifySound: 'subtle-ping' };

  const {
    notifyAgentCompleted,
    markAgentSessionRunning,
    getLastCompletedAt,
    resetNotificationTrackingForTests,
  } = await import('../frontend/public/js/notify.js');

  context.after(() => {
    resetNotificationTrackingForTests();
    state.settings = prevSettings;
    if (prevDoc === undefined) delete globalThis.document;
    else globalThis.document = prevDoc;
    if (prevWin === undefined) delete globalThis.window;
    else globalThis.window = prevWin;
  });

  resetNotificationTrackingForTests();

  // First completion for agy:s1 fires once
  assert.equal(notifyAgentCompleted({ key: 'agy:s1' }), true);
  assert.equal(oscStarts, 1);

  // Duplicate trigger for the same session (e.g., later tasks poll / tab focus) is suppressed
  assert.equal(notifyAgentCompleted({ key: 'agy:s1' }), false);
  assert.equal(oscStarts, 1);

  // Stale running observation from before completion must NOT re-arm notification
  const completedAt = getLastCompletedAt('agy:s1');
  assert.equal(markAgentSessionRunning('agy:s1', { observedAt: completedAt - 10 }), false);
  assert.equal(notifyAgentCompleted({ key: 'agy:s1' }), false);

  // A different completed session fires its own notification (staggered if simultaneous)
  assert.equal(notifyAgentCompleted({ key: 'codex:s2' }), true);

  // Starting a brand-new run for agy:s1 re-arms it so its next completion notifies once again
  assert.equal(markAgentSessionRunning('agy:s1', { force: true }), true);
  assert.equal(notifyAgentCompleted({ key: 'agy:s1' }), true);
  assert.equal(notifyAgentCompleted({ key: 'agy:s1' }), false);

  // Wait for staggered sounds (2 * 550ms) to finish and confirm exact count = 3 (s1 run1, s2 run1, s1 run2)
  await new Promise((r) => setTimeout(r, 1250));
  assert.equal(oscStarts, 3);
});

test('parseTomlModelProviders parses mixed-case and quoted model_providers sections', () => {
  const sample = `
model = "demo-model-alpha"
model_provider = "relay-b"

[model_providers.relay-b]
name = "Relay B"
base_url = "https://relay-b.example.org/v1"
env_key = "RELAY_B_API_KEY"

[model_providers.RelayC] # inline comment must not break section parsing
name = "relay-c"
base_url = "https://relay-c.example.org/v1"
env_key = "RELAY_C_API_KEY"

[model_providers."custom-relay"]
name = 'Custom Relay'
base_url = 'https://relay.example.com/v1'
experimental_bearer_token = 'tok-123'

[mcp_servers.hindsight] # non-provider section must stop collecting keys
env_key = "SHOULD_NOT_LEAK"
url = "http://localhost:8888/mcp/demo/"
`;
  const providers = parseTomlModelProviders(sample);
  assert.deepEqual(providers, [
    { id: 'relay-b', name: 'Relay B', baseUrl: 'https://relay-b.example.org/v1', envKey: 'RELAY_B_API_KEY', bearerToken: '' },
    { id: 'RelayC', name: 'relay-c', baseUrl: 'https://relay-c.example.org/v1', envKey: 'RELAY_C_API_KEY', bearerToken: '' },
    { id: 'custom-relay', name: 'Custom Relay', baseUrl: 'https://relay.example.com/v1', envKey: '', bearerToken: 'tok-123' },
  ]);
});

test('fetchCodexModels probes live /models endpoints, preserves all returned models without filtering, blocks remote HTTP credentials, and falls back gracefully', async (t) => {
  const tmpHome = await fs.mkdtemp(path.join(os.tmpdir(), 'oneui-codex-models-'));
  t.after(async () => { await fs.rm(tmpHome, { recursive: true, force: true }); });

  await fs.mkdir(path.join(tmpHome, 'model-catalogs'), { recursive: true });
  await fs.writeFile(path.join(tmpHome, 'config.toml'), `
model = "demo-model-alpha"
model_provider = "relay-b"
model_reasoning_effort = "high"

[model_providers.relay-b]
name = "Relay B"
base_url = "https://relay-b.example.org/v1"
env_key = "RELAY_B_API_KEY"

[model_providers.relay-c]
name = "relay-c"
base_url = "https://relay-c.example.org/v1"
env_key = "RELAY_C_API_KEY"

[model_providers.insecure]
name = "Insecure"
base_url = "http://remote.example.com/v1"
env_key = "INSECURE_KEY"

[model_providers.offline]
name = "Offline"
base_url = "https://offline.example.com/v1"
env_key = "OFFLINE_KEY"
`, 'utf8');

  await fs.writeFile(path.join(tmpHome, 'model-catalogs', 'relay-b.json'), JSON.stringify({
    models: [
      { slug: 'demo-model-alpha', display_name: 'demo-model-alpha', visibility: 'list', supported_reasoning_levels: [{ effort: 'low' }, { effort: 'high' }] },
      { slug: 'hidden-model', display_name: 'Hidden', visibility: 'hidden' },
    ],
  }), 'utf8');
  await fs.writeFile(path.join(tmpHome, 'auth.json'), JSON.stringify({
    tokens: { access_token: 'tok-openai-test', account_id: 'acct-test' },
  }), 'utf8');
  await fs.writeFile(path.join(tmpHome, 'model-catalogs', 'relay-f.json'), JSON.stringify({ models: [] }), 'utf8');

  const seenAuth = {};
  const fetchImpl = async (url, init) => {
    seenAuth[url] = init?.headers?.Authorization || '';
    if (url.startsWith('https://chatgpt.com/backend-api/codex/models')) {
      return {
        ok: true,
        text: async () => JSON.stringify({
          models: [
            { slug: 'demo-model-alpha', display_name: 'demo-model-alpha', visibility: 'list', supported_reasoning_levels: [{ effort: 'low' }, { effort: 'high' }] },
            { slug: 'demo-model-reserve', display_name: 'demo-model-reserve', visibility: 'hide' },
          ],
        }),
      };
    }
    if (url === 'https://relay-b.example.org/v1/models') {
      throw new Error('simulated network timeout');
    }
    if (url === 'https://relay-c.example.org/v1/models') {
      return {
        ok: true,
        text: async () => JSON.stringify({
          data: [
            { id: 'demo-model-basic', display_name: 'demo-model-basic', created: 1700000000 },
            { id: 'demo-image', display_name: 'GPT Image 2', created: 1730000000 },
            { id: 'demo-model-beta', display_name: 'demo-model-beta', created: 1797000000, reasoning_efforts: ['low', 'medium', 'high', 'xhigh', 'max'] },
          ],
        }),
      };
    }
    return { ok: false, status: 503, text: async () => '{}' };
  };

  const result = await fetchCodexModels({
    codexHome: tmpHome,
    fetchImpl,
    env: {},
    envExtras: {
      RELAY_B_API_KEY: 'sk-relay-b-test',
      RELAY_C_API_KEY: 'sk-relay-c-test',
      INSECURE_KEY: 'sk-never-send-over-http',
      OFFLINE_KEY: 'sk-offline-test',
    },
  });

  assert.equal(seenAuth['https://relay-c.example.org/v1/models'], 'Bearer sk-relay-c-test');
  assert.equal(seenAuth['https://chatgpt.com/backend-api/codex/models?client_version=0.180.0'], 'Bearer tok-openai-test');
  assert.equal(seenAuth['http://remote.example.com/v1/models'], undefined);
  assert.equal(result.defaultModel, 'relay-b/demo-model-alpha');

  const ids = result.models.map((m) => m.id);
  // relay-b falls back to local catalog (all models preserved, no oneUI filtering)
  assert.ok(ids.includes('relay-b/demo-model-alpha'));
  assert.ok(ids.includes('relay-b/hidden-model'));
  // No hardcoded relay-f fallback models when relay-f is not configured
  assert.ok(!ids.some((id) => id.startsWith('relay-f/')));
  assert.ok(ids.includes('openai/demo-model-alpha'));
  assert.ok(ids.includes('openai/demo-model-reserve'));
  // Native OpenAI OAuth models labeled as ChatGPT 订阅
  const nativeOai = result.models.find((m) => m.id === 'openai/demo-model-alpha');
  assert.equal(nativeOai.name, 'ChatGPT 订阅 · demo-model-alpha');
  // relay-c live models included verbatim (including image models), newest created sorted first
  assert.ok(ids.includes('relay-c/demo-model-beta'));
  assert.ok(ids.includes('relay-c/demo-model-basic'));
  assert.ok(ids.includes('relay-c/demo-image'));
  assert.ok(ids.indexOf('relay-c/demo-model-beta') < ids.indexOf('relay-c/demo-model-basic'));
  const beta = result.models.find((m) => m.id === 'relay-c/demo-model-beta');
  assert.deepEqual(beta.efforts, ['low', 'medium', 'high', 'xhigh', 'max']);
  assert.equal(beta.name, 'relay-c · demo-model-beta');
});

test('fetchCodexModels strictly prefers upstream /v1/models when codex debug models falls back to bundled catalog', async (t) => {
  const tmpHome = await fs.mkdtemp(path.join(os.tmpdir(), 'oneui-codex-strict-'));
  t.after(async () => { await fs.rm(tmpHome, { recursive: true, force: true }); });

  await fs.writeFile(path.join(tmpHome, 'config.toml'), `
model = "demo-model-alpha"
model_provider = "openai"

[model_providers.relay-a]
name = "relay-a"
base_url = "https://relay-a.example.org/v1"
env_key = "RELAY_A_API_KEY"

[model_providers.relay-c]
name = "relay-c"
base_url = "https://relay-c.example.org/v1"
env_key = "RELAY_C_API_KEY"

[model_providers.offline]
name = "Offline"
base_url = "https://offline.example.com/v1"
env_key = "OFFLINE_KEY"
`, 'utf8');

  const fetchImpl = async (url) => {
    // OpenAI-compatible gateway (NewAPI / relay-a): returns {"data": [...]} for both URLs
    if (url.startsWith('https://relay-a.example.org/v1/models')) {
      return {
        ok: true,
        text: async () => JSON.stringify({
          object: 'list',
          data: [
            { id: 'demo-model-alpha', created: 1626777600 },
            { id: 'demo-model-beta', created: 1626777600 },
          ],
        }),
      };
    }
    // Codex-native gateway (relay-c): ?client_version returns {"models": [...]} subset
    if (url === 'https://relay-c.example.org/v1/models') {
      return {
        ok: true,
        text: async () => JSON.stringify({
          data: [
            { id: 'demo-model-alpha' },
            { id: 'demo-model-beta' },
            { id: 'demo-app-server-model' },
            { id: 'demo-image-preview' },
          ],
        }),
      };
    }
    if (url.startsWith('https://relay-c.example.org/v1/models?client_version=')) {
      return {
        ok: true,
        text: async () => JSON.stringify({
          models: [
            { slug: 'demo-model-alpha', display_name: 'demo-model-alpha' },
            { slug: 'demo-model-beta', display_name: 'demo-model-beta' },
            { slug: 'demo-app-server-model', display_name: 'App-server model' },
          ],
        }),
      };
    }
    return { ok: false, status: 503, text: async () => '{}' };
  };

  const probeCliModels = async (providerId, providerName) => {
    if (providerId === 'openai') {
      return [{ id: 'openai/demo-model-alpha', provider: 'openai', model: 'demo-model-alpha', name: 'ChatGPT 订阅 · demo-model-alpha', backend: 'codex', efforts: ['low', 'high'] }];
    }
    if (providerId === 'relay-a') {
      // Simulate silent fallback to Codex CLI's bundled model list containing phantom models
      return [
        { id: 'relay-a/demo-model-alpha', provider: 'relay-a', model: 'demo-model-alpha', name: 'relay-a · demo-model-alpha', backend: 'codex', efforts: ['low', 'medium', 'high', 'xhigh', 'max', 'ultra'] },
        { id: 'relay-a/demo-model-beta', provider: 'relay-a', model: 'demo-model-beta', name: 'relay-a · demo-model-beta', backend: 'codex', efforts: ['low', 'medium', 'high', 'xhigh', 'max', 'ultra', 'persistent'] },
        { id: 'relay-a/demo-model-extra', provider: 'relay-a', model: 'demo-model-extra', name: 'relay-a · Demo Extra', backend: 'codex', efforts: ['low', 'high'] },
        { id: 'relay-a/demo-model-basic', provider: 'relay-a', model: 'demo-model-basic', name: 'relay-a · demo-model-basic', backend: 'codex', efforts: ['low', 'high'] },
      ];
    }
    if (providerId === 'relay-c') {
      return [
        { id: 'relay-c/demo-model-alpha', provider: 'relay-c', model: 'demo-model-alpha', name: 'relay-c · demo-model-alpha', backend: 'codex', efforts: ['low', 'medium', 'high', 'xhigh'] },
        { id: 'relay-c/demo-model-beta', provider: 'relay-c', model: 'demo-model-beta', name: 'relay-c · demo-model-beta', backend: 'codex', efforts: ['low', 'medium', 'high', 'xhigh', 'max'] },
      ];
    }
    // Simulate bundled fallback even when offline
    return [
      { id: `${providerId}/demo-model-basic`, provider: providerId, model: 'demo-model-basic', name: `${providerName} · demo-model-basic`, backend: 'codex', efforts: ['low', 'high'] },
    ];
  };

  const result = await fetchCodexModels({
    codexHome: tmpHome,
    fetchImpl,
    useCli: true,
    probeCliModels,
    env: {},
    envExtras: {
      RELAY_A_API_KEY: 'sk-relay-a-test',
      RELAY_C_API_KEY: 'sk-relay-c-test',
      OFFLINE_KEY: 'sk-offline-test',
    },
  });

  const ids = result.models.map((m) => m.id);
  const relayAIds = ids.filter((id) => id.startsWith('relay-a/')).sort();
  assert.deepEqual(relayAIds, ['relay-a/demo-model-alpha', 'relay-a/demo-model-beta']);
  const relayABeta = result.models.find((m) => m.id === 'relay-a/demo-model-beta');
  assert.equal(relayABeta.name, 'relay-a · demo-model-beta');
  assert.ok(relayABeta.efforts.includes('persistent'));

  // The provider's Codex catalog excludes the image model and includes a model
  // missing from the local CLI cache.
  const relayCIds = ids.filter((id) => id.startsWith('relay-c/')).sort();
  assert.deepEqual(relayCIds, ['relay-c/demo-app-server-model', 'relay-c/demo-model-alpha', 'relay-c/demo-model-beta']);

  // Offline provider must NOT leak bundled fallback models
  assert.deepEqual(ids.filter((id) => id.startsWith('offline/')), []);
});

test('fetchHermesModels syncs via gateway RPC without filtering and only falls back on non-refresh failure', async (t) => {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'oneui-hermes-rpc-'));
  t.after(async () => { await fs.rm(tmpDir, { recursive: true, force: true }); });

  const cfgPath = path.join(tmpDir, 'config.yaml');
  await fs.writeFile(cfgPath, `
model:
  default: "fallback-model"
  provider: "relay-d"
agent:
  reasoning_effort: medium
providers:
  relay-d:
    name: 演示网关 (relay-d.example.org)
    models:
      - id: fallback-model
`, 'utf8');

  const seenRefresh = [];
  const nanoModels = Array.from({ length: 260 }, (_, i) => `vendor/model-${i}`);
  const synced = await fetchHermesModels({
    configPath: cfgPath,
    refresh: true,
    gatewayFetch: async ({ refresh }) => {
      seenRefresh.push(refresh);
      return {
        ok: true,
        provider: 'relay-d',
        model: 'demo-fast-1',
        providers: [
          { slug: 'relay-d', name: '演示网关 (relay-d.example.org)', models: ['demo-fast-1', 'demo-video-1', 'demo-audio-1'] },
          { slug: 'relay-e', name: 'relay-e (relay-e.example.org)', models: nanoModels },
        ],
      };
    },
  });

  assert.deepEqual(seenRefresh, [true]);
  assert.equal(synced.defaultEffort, 'medium');
  // 1 default + 3 relay-d + 260 relay-e = 264 (no 200-cap, no filtering)
  assert.equal(synced.models.length, 264);
  assert.ok(synced.models.some((m) => m.id === 'relay-d/demo-video-1'));
  assert.ok(synced.models.some((m) => m.id === 'relay-e/vendor/model-259'));

  // refresh=true fails loudly instead of returning stale config.yaml
  await assert.rejects(
    () => fetchHermesModels({
      configPath: cfgPath,
      refresh: true,
      gatewayFetch: async () => { throw new Error('gateway down'); },
    }),
    /gateway down/
  );

  // refresh=false gracefully falls back to config.yaml
  const fallback = await fetchHermesModels({
    configPath: cfgPath,
    refresh: false,
    gatewayFetch: async () => { throw new Error('gateway down'); },
  });
  assert.deepEqual(fallback.models.map((m) => m.id), ['default', 'relay-d/fallback-model']);
});

test('parseHermesConfig and fetchHermesModels preserve provider groups and nested model IDs', async (t) => {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'oneui-hermes-models-'));
  t.after(async () => { await fs.rm(tmpDir, { recursive: true, force: true }); });

  const cfgPath = path.join(tmpDir, 'config.yaml');
  await fs.writeFile(cfgPath, `
model:
    default: "demo-fast-1"
    provider: "relay-d"
    aliases:
        default: wrong-model
        provider: wrong-provider
agent:
  reasoning_effort: high
  overrides:
    reasoning_effort: low
providers:
  relay-d:
    name: 演示网关 (relay-d.example.org)
    api: https://relay-d.example.org/v1
    key_env: RELAY_D_API_KEY
    models:
      - id: demo-fast-1
        context_length: 1048576
  relay-e:
    name: relay-e (relay-e.example.org)
    api: https://relay-e.example.org/api/v1
    key_env: RELAY_E_API_KEY
    models:
      - id: demo-family/demo-fast-1-uncensored:thinking
        context_length: 1048576
`, 'utf8');

  const parsed = parseHermesConfig(await fs.readFile(cfgPath, 'utf8'));
  assert.equal(parsed.defaultProvider, 'relay-d');
  assert.equal(parsed.defaultModel, 'demo-fast-1');
  assert.equal(parsed.defaultReasoning, 'high');
  assert.equal(parsed.providers.length, 2);

  const fetched = await fetchHermesModels({ configPath: cfgPath });
  const ids = fetched.models.map((m) => m.id);
  assert.deepEqual(ids, [
    'default',
    'relay-d/demo-fast-1',
    'relay-e/demo-family/demo-fast-1-uncensored:thinking',
  ]);
  const nano = fetched.models.find((m) => m.provider === 'relay-e');
  assert.equal(nano.providerName, 'relay-e');
  assert.equal(nano.model, 'demo-family/demo-fast-1-uncensored:thinking');

  const split = splitHermesModel('relay-e/demo-family/demo-fast-1-uncensored:thinking', parsed.providers);
  assert.deepEqual(split, { provider: 'relay-e', model: 'demo-family/demo-fast-1-uncensored:thinking' });

  const built = buildHermesCmdArgs({
    session: {},
    model: 'relay-e/demo-family/demo-fast-1-uncensored:thinking',
    effort: 'low',
    text: 'hi',
    providers: parsed.providers,
  });
  assert.ok(built.cmdArgs.includes('--provider'));
  assert.equal(built.cmdArgs[built.cmdArgs.indexOf('--provider') + 1], 'relay-e');
  assert.equal(built.cmdArgs[built.cmdArgs.indexOf('-m') + 1], 'demo-family/demo-fast-1-uncensored:thinking');
});

test('fetchCodexUsage reads native OpenAI subscription quota and handles auth failures', async (t) => {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'oneui-codex-usage-'));
  t.after(async () => { await fs.rm(tmpDir, { recursive: true, force: true }); });

  await fs.writeFile(path.join(tmpDir, 'config.toml'), `
model = "demo-model-alpha"
model_provider = "openai"

[model_providers.custom]
model_provider = "custom"
base_url = "https://example.invalid/v1"
env_key = "CUSTOM_KEY"
`, 'utf8');

  const missingAuth = await fetchCodexUsage({ codexHome: tmpDir, envExtras: {} });
  assert.equal(missingAuth.ok, false);
  assert.equal(missingAuth.provider, 'openai');
  assert.match(missingAuth.error, /OpenAI 订阅凭据/);

  await fs.writeFile(path.join(tmpDir, 'auth.json'), JSON.stringify({
    tokens: {
      access_token: 'tok-test',
      account_id: 'acct-test',
    },
  }), 'utf8');

  const seenRequests = [];
  const res = await fetchCodexUsage({
    codexHome: tmpDir,
    envExtras: {},
    nowMs: 1798283788 * 1000,
    fetchImpl: async (url, init) => {
      seenRequests.push({ url, headers: init.headers });
      return {
        ok: true,
        status: 200,
        headers: { get: () => null },
        text: async () => JSON.stringify({
          plan_type: 'team',
          rate_limit: {
            primary_window: {
              used_percent: 0,
              limit_window_seconds: 18000,
              reset_after_seconds: 18000,
              reset_at: 1798301788,
            },
            secondary_window: {
              used_percent: 31,
              limit_window_seconds: 604800,
              reset_after_seconds: 567030,
              reset_at: 1798850818,
            },
          },
        }),
      };
    },
  });

  assert.equal(seenRequests.length, 1);
  assert.equal(seenRequests[0].url, 'https://chatgpt.com/backend-api/wham/usage');
  assert.equal(seenRequests[0].headers.Authorization, 'Bearer tok-test');
  assert.equal(seenRequests[0].headers['chatgpt-account-id'], 'acct-test');
  assert.equal(res.ok, true);
  assert.equal(res.provider, 'openai');
  assert.equal(res.model, 'demo-model-alpha');
  assert.equal(res.plan_name, 'team');
  assert.equal(res.groups.length, 1);
  assert.equal(res.groups[0].short_name, 'OpenAI Team');
  assert.equal(res.groups[0].buckets.length, 2);
  assert.equal(res.groups[0].buckets[0].window, '5h');
  assert.equal(res.groups[0].buckets[0].percent, 100);
  assert.equal(res.groups[0].buckets[0].window_seconds, 18000);
  assert.equal(res.groups[0].buckets[0].window_start, new Date((1798301788 - 18000) * 1000).toISOString());
  assert.equal(res.groups[0].buckets[1].window, 'weekly');
  assert.equal(res.groups[0].buckets[1].label, '周');
  assert.equal(res.groups[0].buckets[1].percent, 69);
  assert.ok(res.groups[0].buckets[1].reset_bj);

  const expired = await fetchCodexUsage({
    codexHome: tmpDir,
    envExtras: {},
    fetchImpl: async () => ({
      ok: false,
      status: 401,
      headers: { get: () => null },
      text: async () => '',
    }),
  });
  assert.equal(expired.ok, false);
  assert.match(expired.error, /失效|重新登录/);

  const singleBucket = await fetchCodexUsage({
    codexHome: tmpDir,
    envExtras: {},
    fetchImpl: async () => ({
      ok: true,
      status: 200,
      headers: { get: () => null },
      text: async () => JSON.stringify({
        plan_type: 'plus',
        rate_limit: {
          primary_window: {
            used_percent: 25,
            limit_window_seconds: 18000,
            reset_after_seconds: 3600,
            reset_at: 1798301788,
          },
          secondary_window: null,
        },
      }),
    }),
  });
  assert.equal(singleBucket.ok, true);
  assert.equal(singleBucket.groups[0].short_name, 'OpenAI Plus');
  assert.equal(singleBucket.groups[0].buckets.length, 1);
  assert.equal(singleBucket.groups[0].buckets[0].percent, 75);
});
