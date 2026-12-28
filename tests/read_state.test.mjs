import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { createReadStore, validReadPatch } from '../backend/lib/read_state.mjs';
import { replyTimestamp } from '../backend/lib/store.mjs';

async function fixture(t) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'oneui-reads-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  return path.join(dir, 'reads.json');
}

test('concurrent reads, old browser migration, duplicate receipts and restart', async t => {
  const file = await fixture(t);
  const store = createReadStore(file);
  const before = await store.sync();
  await Promise.all([
    store.sync({ baselineAt: 100, readAt: { 'codex:s': 301 } }),
    store.sync({ baselineAt: 200, readAt: { 'codex:s': 105, 'hermes:s': 114 } }),
    store.sync({ readAt: { 'agy:s': 205 } }),
  ]);
  const after = await store.sync();
  assert.notEqual(before.revision, after.revision);
  assert.equal(after.baselineAt, 100);
  assert.deepEqual(after.readAt, { 'codex:s': 301, 'hermes:s': 114, 'agy:s': 205 });
  assert.equal((await store.sync({ readAt: { 'codex:s': 210 } })).revision, after.revision);
  assert.deepEqual((await createReadStore(file).sync()).readAt, after.readAt);
});

test('invalid payloads rejected and damaged file never overwritten', async t => {
  assert.equal(validReadPatch({ readAt: { 'agy:s-1': 123 } }), true);
  for (const readAt of [[], null, { '../x': 1 }, { 'agy:s': '1' }, { 'hermes:s': -1 }, { 'other:s': 1 }]) {
    assert.equal(validReadPatch({ readAt }), false);
  }
  const file = await fixture(t);
  await fs.writeFile(file, 'broken');
  const store = createReadStore(file);
  await assert.rejects(store.sync({ readAt: { 'codex:s': 300 } }));
  assert.equal(await fs.readFile(file, 'utf8'), 'broken');
  await fs.writeFile(file, JSON.stringify({ baselineAt: 100, readAt: {} }));
  assert.equal((await store.sync()).baselineAt, 100);
});

test('new chat, user message and rename never advance a reply cursor', () => {
  const reply = { role: 'assistant', createdAt: '2026-12-01T00:00:00Z' };
  assert.equal(replyTimestamp({ messages: [] }), '');
  assert.equal(replyTimestamp({ messages: [reply, { role: 'user' }] }), '');
  assert.equal(replyTimestamp({ messages: [reply], updatedAt: '2026-12-02T00:00:00Z' }), reply.createdAt);
});

test('server read receipts survive reload; older reply cannot clear a newer one or reintroduce a stale unread flag', async t => {
  const store = createReadStore(await fixture(t));
  const entries = new Map([['oneui:sessionReadState:v1', JSON.stringify({ baselineAt: 100, readAt: { 'codex:s': 140 }, unread: { 'codex:s': 555 } })]]);
  globalThis.localStorage = { getItem: key => entries.get(key), setItem: (key, value) => entries.set(key, value) };
  globalThis.document = { hidden: true };
  t.after(() => { delete globalThis.localStorage; delete globalThis.document; });
  await store.sync({baselineAt:100,readAt:{'codex:s':140}});
  let offline = false;
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    assert.equal(url, '/api/read-state');
    if (offline) throw new Error('offline');
    return Response.json(await store.sync(options.body && JSON.parse(options.body)));
  });
  const client = await import('../frontend/public/js/read-state.js?offline');
  await client.syncReadState();
  offline = true;
  const session = { id: 's', replyAt: new Date(200).toISOString(), messages: [{ role: 'assistant' }] };
  client.markSessionRead('codex', session);
  assert.ok(client.hasUnreadReply('codex', session));
  document.hidden = false;
  client.markSessionRead('codex', { ...session, running: true });
  assert.ok(client.hasUnreadReply('codex', session));
  client.markSessionRead('codex', session);
  assert.equal(client.hasUnreadReply('codex', session), false);
  await store.sync({ readAt: { 'codex:s': 240 } });
  offline = false;
  const reloaded = await import('../frontend/public/js/read-state.js?reloaded');
  await reloaded.syncReadState(store.revision);
  assert.equal((await store.sync()).readAt['codex:s'], 240);
  assert.equal(reloaded.hasUnreadReply('codex', session), false);
  assert.equal(reloaded.hasUnreadReply('codex', { ...session, replyAt: new Date(260).toISOString() }), true);
});
