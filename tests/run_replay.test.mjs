import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import { appendFileSync, renameSync, writeFileSync } from 'node:fs';
import { subscribeDetachedSessionEvents, initRunRegistry, shutdownRunRegistryWatchers } from '../backend/lib/run_registry.mjs';
import { appendRunEventLine, readRunEventsDelta, runPaths, writeRunState, createRunId } from '../backend/lib/run_store.mjs';

test('reads the events after a single oversized frame written by an older worker', async t => {
  const runId = createRunId();
  t.after(() => fs.rm(runPaths(runId).dir, { force: true, recursive: true }));
  await writeRunState(runId, { status: 'running' });
  await appendRunEventLine(runId, { type: 'text_replace', seq: 1, text: '\x01'.repeat(1500000) });
  await appendRunEventLine(runId, { type: 'done', seq: 2, finalText: 'complete' });
  const first = await readRunEventsDelta(runId);
  assert.equal(first.events.length, 0);
  assert.ok(first.nextByteOffset > 8 * 1024 * 1024);
  assert.deepEqual((await readRunEventsDelta(runId, first.nextByteOffset)).events,
    [{ type: 'done', seq: 2, finalText: 'complete' }]);
});

test('SSE drains three pages of events before notifying both subscriber streams', { timeout: 10000 }, async t => {
  const sid = 'run-replay-test';
  const runId = createRunId();
  const initial = { runId, backend: 'opencode', sid, startedAt: Date.now(), status: 'running', workerPid: process.pid };
  const files = runPaths(runId);
  await writeRunState(runId, initial);
  t.after(async () => {
    shutdownRunRegistryWatchers();
    await fs.rm(files.dir, { force: true, recursive: true });
  });
  await initRunRegistry();
  const subscribe = () => {
    const ready = Promise.withResolvers();
    const result = Promise.withResolvers();
    const seen = [];
    const dispose = subscribeDetachedSessionEvents('opencode', sid, event => {
      if (event.type === 'snapshot') {
        ready.resolve();
      } else {
        seen.push([event.type, event.seq, event.finalText]);
        if (event.type === 'done') result.resolve(seen);
      }
    });
    t.after(dispose);
    return { ready: ready.promise, result: result.promise };
  };

  const subs = [subscribe(), subscribe()];
  await Promise.all(subs.map(sub => sub.ready));
  // Commit a backlog between pump iterations. Large synthetic status events
  // exercise pagination without requiring multi-megabyte user-visible replies.
  const label = 'x'.repeat(5 * 1024 * 1024);
  for (const seq of [1, 2, 3]) appendFileSync(files.events, JSON.stringify({ type: 'status', seq, label }) + '\n');
  appendFileSync(files.events, JSON.stringify({ type: 'done', seq: 4, finalText: 'complete' }) + '\n');
  writeFileSync(files.state + '.new', JSON.stringify({ ...initial, status: 'done', lastSeq: 4 }));
  renameSync(files.state + '.new', files.state);
  const expected = [['status', 1, undefined], ['status', 2, undefined], ['status', 3, undefined], ['done', 4, 'complete']];
  assert.deepEqual(await Promise.all(subs.map(sub => sub.result)), [expected, expected]);
});
