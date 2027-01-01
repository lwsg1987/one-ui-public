import { spawn } from 'node:child_process';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import http from 'node:http';
import net from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { setTimeout as wait } from 'node:timers/promises';
import { layout, withAgent } from './layout.mjs';

async function until(check) {
  for (let attempt = 0; attempt < 200; ++attempt) {
    const result = await check().catch(() => null);
    if (result) return result;
    await wait(30);
  }
  throw new Error('OpenCode answer route fixture timed out');
}

test('oneUI forwards an OpenCode answer to the active run', { timeout: 20000 }, async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'oneui-form-route-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  await layout(dir);
  const token = 'example-test-token-for-open-code-forms';
  const tokenFile = join(dir, 'bridge.token');
  await writeFile(tokenFile, token, { mode: 0o600 });
  await writeFile(join(dir, 'middleware/opencode/bridge.py'), 'from signal import pause\npause()\n');
  const model = 'fixture/local/form';
  const nativeSession = 'ses_oneui_form';
  const formId = 'frm_oneui_answer';
  let stream;
  let turnId;
  const replies = [];
  function event(response, type, data) {
    response.write(JSON.stringify({ type, data }) + '\n');
  }
  const bridge = http.createServer(async (req, res) => {
    if (req.headers.authorization !== 'Bearer ' + token) return res.writeHead(401).end();
    res.setHeader('Content-Type', 'application/json');
    if (req.url === '/models') {
      return res.end(JSON.stringify([{ id: model, name: 'Fixture', efforts: [], input: ['text'] }]));
    }
    if (req.url === '/sessions' && req.method === 'POST') {
      return res.end(JSON.stringify({ id: nativeSession }));
    }
    if (req.method !== 'POST') return res.writeHead(404).end();
    let raw = '';
    for await (const chunk of req) raw += chunk;
    const body = JSON.parse(raw);
    if (req.url === `/sessions/${nativeSession}/stream`) {
      stream = res;
      turnId = body.turnId;
      res.setHeader('Content-Type', 'application/x-ndjson');
      return event(res, 'form', { id: formId, fields: [
        { key: 'pick', type: 'string', description: 'Continue?', options: [{ value: 'continue', label: '继续' }] },
      ] });
    }
    if (req.url === `/sessions/${nativeSession}/forms/${formId}/reply`) {
      replies.push(body);
      res.end(JSON.stringify({ replied: true, id: formId }));
      event(stream, 'done', { session: nativeSession, role: 'assistant', model, text: '已继续。' });
      return stream.end();
    }
    return res.writeHead(404).end();
  });
  t.after(() => { bridge.closeAllConnections(); bridge.close(); });
  bridge.listen(0, '127.0.0.1');
  await once(bridge, 'listening');
  const portProbe = net.createServer().listen(0, '127.0.0.1');
  await once(portProbe, 'listening');
  const port = portProbe.address().port;
  await new Promise((resolve) => portProbe.close(resolve));
  const env = {
    PATH: process.env.PATH, HOME: dir, ONE_UI_WORKSPACE: dir, ONE_UI_SANDBOX_DIR: join(dir, 'sandbox'),
    ONE_UI_PORT: String(port), ONE_UI_OPENCODE_PORT: String(bridge.address().port), ONE_UI_OPENCODE_TOKEN_FILE: tokenFile,
    ONE_UI_NO_SYSTEMD: '1', ONE_UI_CODEX_ENV_FILE: '', ONE_UI_TITLE_API_BASE: 'http://127.0.0.1:1',
  };
  await withAgent(dir, env, 'opencode', async () => {
    const backend = spawn(process.execPath, ['backend/server.mjs'], { cwd: dir, env, stdio: 'inherit' });
    try {
      await until(async () => (await fetch(`http://127.0.0.1:${port}/api/preferences`)).ok);
      const base = `http://127.0.0.1:${port}/api/opencode/sessions`;
      const post = (url, body) => fetch(url, {
        method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Requested-With': 'one-ui' },
        body: JSON.stringify(body), signal: AbortSignal.timeout(5000),
      });
      const created = await post(base, { model });
      assert.equal(created.status, 201, await created.clone().text());
      const { session } = await created.json();
      const route = `${base}/${session.id}`;
      const submitted = await post(route + '/messages', { model, text: 'Ask before continuing' });
      assert.equal(submitted.status, 202, await submitted.clone().text());
      const { runId } = await submitted.json();
      assert.ok(runId);
      const readState = async () => JSON.parse(await readFile(join(dir, 'data/runs', runId, 'state.json'), 'utf8'));
      await until(async () => (await readState()).questions?.some((question) => question.id === formId && question.status === 'pending'));
      const answer = { questionId: formId, values: { pick: ['继续'] }, text: '继续' };
      const history = await post(route + '/questions/respond', { ...answer, mode: 'history' });
      assert.equal(history.status, 409);
      assert.equal(replies.length, 0);
      const accepted = await post(route + '/questions/respond', answer);
      assert.equal(accepted.status, 200, await accepted.clone().text());
      assert.equal((await accepted.json()).dispatchedLive, true);
      assert.deepEqual(replies, [{ turnId, answer: { pick: 'continue' } }]);
      const finished = await until(async () => {
        const state = await readState();
        return state.status === 'done' ? state : null;
      });
      assert.equal(finished.questions.find((question) => question.id === formId)?.status, 'answered');
      const detail = await fetch(route, { signal: AbortSignal.timeout(5000) });
      assert.equal(detail.status, 200);
      assert.equal((await detail.json()).messages.at(-1).content, '已继续。');
      const stale = await post(route + '/questions/respond', answer);
      assert.equal(stale.status, 409);
      assert.equal(replies.length, 1);
    } finally {
      if (backend.exitCode === null && backend.signalCode === null) {
        const exited = once(backend, 'exit');
        backend.kill();
        await exited;
      }
    }
  });
});
