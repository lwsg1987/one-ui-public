import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { once } from 'node:events';
import { randomBytes } from 'node:crypto';
import { mkdtemp, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

test('OpenCode interactive forms convert to question cards and reply live', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'oneui-opencode-form-'));
  const file = join(dir, 'http.token');
  const token = randomBytes(32).toString('base64url');
  await writeFile(file, token, { mode: 0o600 });

  const model = 'local/a/b';
  const sid = 'ses_form_test';
  const formId = 'frm_001';
  const replies = [];
  let streamRes = null;

  const server = http.createServer(async (req, res) => {
    if (req.headers.authorization !== 'Bearer ' + token) return res.writeHead(401).end();
    if (req.url === '/sessions/' + sid + '/stream') {
      res.writeHead(200, { 'Content-Type': 'application/x-ndjson' });
      streamRes = res;
      res.write(JSON.stringify({
        type: 'tool',
        data: { key: 'call_q', tool: 'question', status: 'running', title: '', input: {} },
      }) + '\n');
      res.write(JSON.stringify({
        type: 'form',
        data: {
          id: formId,
          title: 'Questions',
          fields: [
            {
              key: 'q0',
              title: 'oneUI 接入范围',
              description: '是否同步接入 oneUI？',
              type: 'string',
              options: [
                { value: 'sync_oneui', label: '同步接入 oneUI', description: '先备份再验证' },
                { value: 'cli_only', label: '仅命令行' },
              ],
              custom: true,
            },
            {
              key: 'q1',
              title: '额外项',
              description: '选择额外操作',
              type: 'multiselect',
              options: [
                { value: 'backup', label: '先备份' },
                { value: 'test', label: '跑测试' },
              ],
              custom: true,
            },
            {
              key: 'q2',
              title: '确认',
              description: '允许继续吗？',
              type: 'boolean',
            },
          ],
        },
      }) + '\n');
      return;
    }
    if (req.url === `/sessions/${sid}/forms/${formId}/reply` && req.method === 'POST') {
      let raw = '';
      for await (const chunk of req) raw += chunk;
      const body = JSON.parse(raw);
      replies.push(body);
      res.end(JSON.stringify({ replied: true, id: formId }));
      if (streamRes) {
        streamRes.write(JSON.stringify({
          type: 'tool',
          data: { key: 'call_q', tool: 'question', status: 'completed', title: '', input: {}, output: 'ok' },
        }) + '\n');
        streamRes.write(JSON.stringify({
          type: 'delta',
          data: '收到，已继续。',
        }) + '\n');
        streamRes.end(JSON.stringify({
          type: 'done',
          data: { session: sid, role: 'assistant', model, text: '收到，已继续。', modelCalls: 1, tokens: { input: 5, output: 3 } },
        }) + '\n');
      }
      return;
    }
    res.writeHead(404).end();
  });

  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(async () => {
    server.close();
    await rm(dir, { recursive: true, force: true });
  });

  process.env.ONE_UI_OPENCODE_PORT = String(server.address().port);
  process.env.ONE_UI_OPENCODE_TOKEN_FILE = file;
  const mod = await import(`../middleware/opencode/lib/backends/opencode.mjs?case=${Date.now()}`);
  const driver = mod.default;

  const questions = [];
  const statuses = [];
  const steps = [];
  let controlHandler = null;
  const turn = {};
  const questionReady = Promise.withResolvers();
  const run = {
    text: '',
    stopping: false,
    done: false,
    setStopHandler() {},
    setControlHandler(fn) { controlHandler = fn; },
    setStatus(s) { statuses.push(s); },
    addStep(s) { steps.push(s); },
    addQuestion(q) {
      questions.push(q);
      if (q.status === 'pending') questionReady.resolve(q);
      return true;
    },
    appendDelta(s) { this.text += s; },
    replaceText(s) { this.text = s; },
  };
  const finished = Promise.withResolvers();
  await driver.runTurn({
    session: { id: 'local', cliSessionId: sid, messages: [] },
    text: 'hi',
    model,
    effort: 'default',
    attachments: [],
    turn,
    run,
    bindCliSessionId() {},
  }, { onFinalize: finished.resolve });

  const q = await questionReady.promise;
  assert.equal(q.id, formId);
  assert.equal(q.source, 'opencode.form');
  assert.equal(q.mode, 'request');
  assert.equal(q.status, 'pending');
  assert.equal(q.items.length, 3);
  assert.equal(q.items[0].header, 'oneUI 接入范围');
  assert.equal(q.items[0].title, '是否同步接入 oneUI？');
  assert.equal(q.items[0].options[0].label, '同步接入 oneUI');
  assert.equal(q.items[2].options.length, 2);
  assert.equal(q.items[2].allowFreeText, false);
  assert.equal(steps[0].title, '询问确认');
  assert.equal(statuses.at(-1), 'OpenCode 等待你的选择…');

  assert.equal(typeof controlHandler, 'function');
  const accepted = await controlHandler({
    action: 'respond_request',
    questionId: formId,
    values: { q0: ['同步接入 oneUI'], q1: ['先备份', '自定义项'], q2: ['是'] },
    text: '1. 同步接入 oneUI\n2. 先备份，自定义项\n3. 是',
  });
  assert.equal(accepted, true);
  assert.equal(replies.length, 1);
  assert.deepEqual(replies[0].answer, {
    q0: 'sync_oneui',
    q1: ['backup', '自定义项'],
    q2: true,
  });

  assert.equal(await finished.promise, 0);
  assert.equal(run.text, '收到，已继续。');
  assert.equal(questions.at(-1).status, 'answered');
  assert.equal(controlHandler, null);
});

test('OpenCode marks pending form expired when turn ends without reply', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'oneui-opencode-exp-'));
  const file = join(dir, 'http.token');
  const token = randomBytes(32).toString('base64url');
  await writeFile(file, token, { mode: 0o600 });

  const sid = 'ses_exp_test';
  const formId = 'frm_exp';
  const server = http.createServer((req, res) => {
    if (req.url === '/sessions/' + sid + '/stream') {
      res.writeHead(200, { 'Content-Type': 'application/x-ndjson' });
      res.write(JSON.stringify({
        type: 'form',
        data: { id: formId, fields: [{ key: 'q0', description: 'Pick one', type: 'string', options: [{ value: 'a', label: 'A' }] }] },
      }) + '\n');
      res.write(JSON.stringify({
        type: 'form_state',
        data: { id: formId, status: 'answered', answer: { q0: 'a' } },
      }) + '\n');
      res.write(JSON.stringify({
        type: 'form',
        data: { id: 'frm_unanswered', fields: [{ key: 'q0', description: 'Left hanging', type: 'string' }] },
      }) + '\n');
      res.end(JSON.stringify({ type: 'error', data: 'cancelled' }) + '\n');
      return;
    }
    res.writeHead(404).end();
  });

  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(async () => {
    server.close();
    await rm(dir, { recursive: true, force: true });
  });

  process.env.ONE_UI_OPENCODE_PORT = String(server.address().port);
  process.env.ONE_UI_OPENCODE_TOKEN_FILE = file;
  const mod = await import(`../middleware/opencode/lib/backends/opencode.mjs?case=${Date.now()}`);
  const driver = mod.default;

  const questions = [];
  const run = {
    text: '',
    stopping: false,
    done: false,
    setStopHandler() {},
    setControlHandler() {},
    setStatus() {},
    addQuestion(q) { questions.push(q); return true; },
    appendDelta(s) { this.text += s; },
    replaceText(s) { this.text = s; },
  };
  const finished = Promise.withResolvers();
  await driver.runTurn({
    session: { id: 'local', cliSessionId: sid, messages: [] },
    text: 'hi',
    model: 'local/a/b',
    effort: 'default',
    attachments: [],
    turn: {},
    run,
    bindCliSessionId() {},
  }, { onFinalize: finished.resolve });

  assert.equal(await finished.promise, 1);
  assert.equal(questions.some((q) => q.id === formId && q.status === 'answered' && q.answer?.text === 'A'), true);
  assert.equal(questions.some((q) => q.id === 'frm_unanswered' && q.status === 'expired'), true);
});
