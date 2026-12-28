import fs from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import { atomicWriteJson } from './store.mjs';

const validTime = value => Number.isSafeInteger(value) && value > 0;
const validMap = value => value != null && typeof value === 'object' && !Array.isArray(value) &&
  Object.entries(value).every(([key, stamp]) => /^(agy|codex|hermes|pi|opencode):[A-Za-z0-9_-]{1,80}$/.test(key) && validTime(stamp));

export function validReadPatch(body) {
  return validMap(body?.readAt) && Object.keys(body.readAt).length <= 1000 &&
    (body.baselineAt === undefined || validTime(body.baselineAt));
}

// One single-user server owns this file. Serialize read/merge/rename, including
// initial creation, and never publish a revision until the write succeeds.
export function createReadStore(file) {
  const startedAt = Date.now();
  let revision = randomUUID();
  let snapshot;
  let tail = Promise.resolve();

  async function update(patch) {
    if (!snapshot) {
      try {
        const data = JSON.parse(await fs.readFile(file, 'utf8'));
        if (!validTime(data?.baselineAt) || !validMap(data?.readAt)) throw new Error('Invalid read state');
        snapshot = data;
      } catch (error) {
        if (error.code !== 'ENOENT') throw error; // never overwrite a damaged registry
      }
    }
    const now = Date.now();
    // Only a legacy browser can move the initial history cutoff earlier.
    // A fresh device must never mark all earlier replies as read.
    const baselineAt = Math.min(snapshot?.baselineAt ?? startedAt, patch?.baselineAt ?? startedAt);
    const readAt = { ...snapshot?.readAt };
    let changed = baselineAt !== snapshot?.baselineAt;
    for (const [key, stamp] of Object.entries(patch?.readAt ?? {})) {
      const next = Math.min(stamp, now);
      if (next <= (readAt[key] || 0)) continue;
      readAt[key] = next;
      changed = true;
    }
    if (changed) {
      await atomicWriteJson(file, { baselineAt, readAt });
      snapshot = { baselineAt, readAt };
      revision = randomUUID();
    }
    return { revision, ...snapshot };
  }

  return {
    get revision() { return revision; },
    sync(patch) {
      const result = tail.then(() => update(patch));
      tail = result.catch(() => {});
      return result;
    },
  };
}
