import { preferences } from '../frontend/public/js/preferences.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import { state } from '../frontend/public/js/state.js';
import { getSessionDraft, setSessionDraft, flushSessionDrafts, clearSessionDraft } from '../frontend/public/js/storage.js';

globalThis.document = { querySelector: () => null };
const {
  isEmptyNewSession, isSessionDetailFresh, setSessionDetailCache, getSessionDetailCache, fetchSessionDetail,
} = await import('../frontend/public/js/cache.js');
delete globalThis.document;

test('a stale empty summary cannot override activity in cached session details', () => {
  const session = { id: 'check', source: 'codex', messageCount: 0 };
  const empty = () => isEmptyNewSession('codex', session.id, session);
  assert.equal(empty(), true);
  for (const detail of [
    { session, messages: [{ content: 'new message' }] },
    { session: { ...session, running: true }, messages: [] },
    { session: { ...session, cliSessionId: 'native' }, messages: [] },
  ]) {
    setSessionDetailCache('codex', session.id, detail);
    assert.equal(empty(), false);
  }
  setSessionDetailCache('codex', session.id, { session, messages: [{ content: 'x'.repeat(800000) }] });
  assert.equal(getSessionDetailCache('codex', session.id), null);
});

test('completed previews can render immediately but still require a normal open', () => {
  const session = { id: 'preview', updatedAt: '2026-12-26T01:00:00Z' };
  state.sessionsByBackend.set('agy:0', [session]);
  setSessionDetailCache('agy', session.id, { session, messages: [] }, { prefetch: true });
  assert.equal(isSessionDetailFresh('agy', session.id), true);
  assert.equal(isSessionDetailFresh('agy', session.id, { forOpen: true }), false);
  setSessionDetailCache('agy', session.id, { session, messages: [] });
  assert.equal(isSessionDetailFresh('agy', session.id, { forOpen: true }), true);
});

test('a preview finishing after a normal open cannot replace its result', async (t) => {
  const pending = Promise.withResolvers();
  const urls = [];
  t.mock.method(globalThis, 'fetch', async (url) => {
    urls.push(url);
    if (url.includes('?prefetch')) await pending.promise;
    return Response.json({ session: { id: 'race', title: url }, messages: [] });
  });
  const preview = fetchSessionDetail('codex', 'race', { prefetch: true });
  const open = fetchSessionDetail('codex', 'race');
  const same = fetchSessionDetail('codex', 'race');
  assert.equal(urls.length, 2);
  assert.equal((await open).session.title, '/api/codex/sessions/race');
  assert.deepEqual(await same, await open);
  pending.resolve();
  await preview;
  assert.deepEqual(getSessionDetailCache('codex', 'race'), await open);
  assert.equal(state.prefetchInflight, 0);
});

test('draft typing is batched, with immediate flush on switch and deletion', () => {
  const writes = [];
  const old = preferences.setItem; preferences.setItem = (key,value) => writes.push(JSON.parse(value));
  try {
    const type = text => setSessionDraft('agy', 'sid', text, { defer: true });
    type('a');
    type('ab');
    type('abc');
    assert.equal(writes.length, 1);
    assert.equal(getSessionDraft('agy', 'sid'), 'abc');
    setSessionDraft('agy', 'sid', 'abc');
    assert.equal(writes.at(-1)['agy:sid'].text, 'abc');
    type('abcd');
    flushSessionDrafts();
    assert.equal(writes.at(-1)['agy:sid'].text, 'abcd');
    type('abcde');
    clearSessionDraft('agy', 'sid');
    flushSessionDrafts();
    assert.equal(writes.length, 4);
    assert.deepEqual(writes.at(-1), {});
  } finally {
    preferences.setItem = old;
  }
});
