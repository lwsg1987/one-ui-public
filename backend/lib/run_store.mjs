import fs from 'node:fs/promises';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { atomicWriteJson } from './store.mjs';
import { withFileLock } from './file_lock.mjs';
import { upsertQuestionGroup } from './questions.mjs';

const ROOT_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
export const RUNS_ROOT = path.join(ROOT_DIR, 'data', 'runs');


const VALID_RUN_ID_RE = /^[A-Za-z0-9_-]{4,64}$/;
export const TERMINAL_RUN_STATUSES = new Set(['done', 'error', 'cancelled']);
const MAX_DELTA_READ_BYTES = 8 * 1024 * 1024;

const parsedRunTtlHours = Number(process.env.ONE_UI_RUN_LOG_TTL_HOURS ?? 24);
export const RUN_LOG_TTL_HOURS =
  Number.isFinite(parsedRunTtlHours) && parsedRunTtlHours >= 1
    ? parsedRunTtlHours
    : 24;

export function isValidRunId(runId) {
  return typeof runId === 'string' && VALID_RUN_ID_RE.test(runId);
}

export function createRunId() {
  const d = new Date();
  const pad = (n) => String(n).padStart(2, '0');
  const stamp =
    `${d.getUTCFullYear()}${pad(d.getUTCMonth() + 1)}${pad(d.getUTCDate())}` +
    `${pad(d.getUTCHours())}${pad(d.getUTCMinutes())}${pad(d.getUTCSeconds())}`;
  return `${stamp}_${crypto.randomBytes(4).toString('hex')}`;
}

export async function ensureRunsRoot() {
  await fs.mkdir(RUNS_ROOT, { recursive: true, mode: 0o700 });
}

export function runPaths(runId) {
  if (!isValidRunId(runId)) {
    throw new Error(`非法的任务 ID：${String(runId || '').slice(0, 40)}`);
  }
  const dir = path.join(RUNS_ROOT, runId);
  return {
    dir,
    spec: path.join(dir, 'spec.json'),
    state: path.join(dir, 'state.json'),
    events: path.join(dir, 'events.jsonl'),
    control: path.join(dir, 'control.json'),
    lifecycleLock: path.join(dir, '.lifecycle.lock'),
  };
}

export async function withReserveLock(agent, fn, options = {}) {
  if (!/^[a-z]+$/.test(agent)) throw Error('invalid agent');
  await ensureRunsRoot();
  return withFileLock(path.join(RUNS_ROOT, '.reserve-'+agent+'.lock'), fn, options);
}

export async function withRunLifecycleLock(runId, fn, options = {}) {
  const p = runPaths(runId);
  await fs.mkdir(p.dir, { recursive: true, mode: 0o700 });
  return withFileLock(p.lifecycleLock, fn, options);
}

export async function writeRunSpec(runId, spec) {
  const p = runPaths(runId);
  await fs.mkdir(p.dir, { recursive: true, mode: 0o700 });
  await atomicWriteJson(p.spec, spec);
}

export async function readRunSpec(runId) {
  const p = runPaths(runId);
  try {
    const raw = JSON.parse(await fs.readFile(p.spec, 'utf8'));
    return raw && typeof raw === 'object' ? raw : null;
  } catch (err) {
    if (err?.code === 'ENOENT') return null;
    throw err;
  }
}

export async function writeRunState(runId, state) {
  const p = runPaths(runId);
  await fs.mkdir(p.dir, { recursive: true, mode: 0o700 });
  await atomicWriteJson(p.state, state);
}

export async function readRunStateResult(runId) {
  const p = runPaths(runId);
  try {
    const raw = JSON.parse(await fs.readFile(p.state, 'utf8'));
    if (raw && typeof raw === 'object') {
      return { state: raw, missing: false, corrupt: false };
    }
    return { state: null, missing: false, corrupt: true, error: 'state.json is not an object' };
  } catch (err) {
    if (err?.code === 'ENOENT') {
      return { state: null, missing: true, corrupt: false };
    }
    return { state: null, missing: false, corrupt: true, error: err?.message || String(err) };
  }
}

export async function readRunState(runId) {
  const res = await readRunStateResult(runId);
  return res.state;
}

// Monotonic control escalation: delete > stop. A persisted delete is never downgraded to stop.
export async function writeRunControl(runId, action) {
  const normalized = String(action || 'stop').trim().toLowerCase() === 'delete' ? 'delete' : 'stop';
  return await withRunLifecycleLock(runId, async () => {
    const existing = await readRunControl(runId);
    const effectiveAction = existing?.action === 'delete' ? 'delete' : normalized;
    const p = runPaths(runId);
    await fs.mkdir(p.dir, { recursive: true, mode: 0o700 });
    const payload = { action: effectiveAction, ts: Date.now() };
    await atomicWriteJson(p.control, payload);
    return payload;
  });
}

export async function readRunControl(runId) {
  const p = runPaths(runId);
  try {
    const raw = JSON.parse(await fs.readFile(p.control, 'utf8'));
    return raw && typeof raw === 'object' ? raw : null;
  } catch {
    return null;
  }
}

export async function appendRunEventLine(runId, ev) {
  const p = runPaths(runId);
  const line = `${JSON.stringify(ev)}\n`;
  await fs.appendFile(p.events, line, { encoding: 'utf8', mode: 0o600 });
}

// If an interrupted write left an unterminated partial line, terminate it before appending new events.
export async function ensureEventsTrailingNewline(runId) {
  const p = runPaths(runId);
  let fh;
  try {
    fh = await fs.open(p.events, 'r');
  } catch (err) {
    if (err?.code === 'ENOENT') return;
    throw err;
  }
  let needsNl = false;
  try {
    const st = await fh.stat();
    if (st.size > 0) {
      const buf = Buffer.allocUnsafe(1);
      const { bytesRead } = await fh.read(buf, 0, 1, st.size - 1);
      if (bytesRead === 1 && buf[0] !== 0x0a) needsNl = true;
    }
  } finally {
    await fh.close();
  }
  if (needsNl) {
    await fs.appendFile(p.events, '\n', { encoding: 'utf8', mode: 0o600 });
  }
}

export async function readRunEventsDelta(runId, byteOffset = 0) {
  const p = runPaths(runId);
  let fh;
  try {
    fh = await fs.open(p.events, 'r');
  } catch (err) {
    if (err?.code === 'ENOENT') {
      return { events: [], nextByteOffset: byteOffset };
    }
    throw err;
  }
  try {
    const st = await fh.stat();
    if (st.size <= byteOffset) {
      return { events: [], nextByteOffset: byteOffset };
    }
    const readLen = Math.min(st.size - byteOffset, MAX_DELTA_READ_BYTES);
    const buf = Buffer.allocUnsafe(readLen);
    let totalRead = 0;
    while (totalRead < readLen) {
      const { bytesRead } = await fh.read(buf, totalRead, readLen - totalRead, byteOffset + totalRead);
      if (bytesRead <= 0) break;
      totalRead += bytesRead;
    }
    if (totalRead <= 0) {
      return { events: [], nextByteOffset: byteOffset };
    }
    const slice = buf.subarray(0, totalRead);
    const lastNl = slice.lastIndexOf(0x0a);
    if (lastNl === -1) {
      // Older workers could append a single frame larger than a read window.
      // Do not advance over a partial line until we actually find its delimiter.
      if (totalRead === MAX_DELTA_READ_BYTES) {
        const tail = Buffer.allocUnsafe(64 * 1024);
        const limit = Math.min(st.size, byteOffset + 4 * MAX_DELTA_READ_BYTES);
        for (let position = byteOffset + totalRead; position < limit;) {
          const { bytesRead } = await fh.read(tail, 0, Math.min(tail.length, limit - position), position);
          if (!bytesRead) break;
          const newline = tail.subarray(0, bytesRead).indexOf(10);
          if (newline !== -1) return { events: [], nextByteOffset: position + newline + 1 };
          position += bytesRead;
        }
      }
      return { events: [], nextByteOffset: byteOffset };
    }
    const completeBuf = slice.subarray(0, lastNl + 1);
    const nextByteOffset = byteOffset + lastNl + 1;
    const lines = completeBuf.toString('utf8').split('\n');
    const events = [];
    for (const line of lines) {
      const trimmed = line.trim();
      if (!trimmed) continue;
      try {
        const parsed = JSON.parse(trimmed);
        if (parsed && typeof parsed === 'object') events.push(parsed);
      } catch {}
    }
    return { events, nextByteOffset };
  } finally {
    await fh.close();
  }
}

export async function rebuildRunSnapshot(runId, fallbackState = null, { deferDone = false } = {}) {
  const state = fallbackState || (await readRunState(runId));
  if (!state) return null;

  let offset = 0;
  let text = '';
  const steps = [];
  const questions = [];
  let label = state.statusLabel || '正在执行…';
  let error = state.error || '';
  const done = TERMINAL_RUN_STATUSES.has(state.status);
  let lastSeq = 0;
  let terminalEvent = null;

  // Read in bounded chunks so large logs never allocate one giant buffer.
  readChunks: for (let pass = 0; pass < 32; pass++) {
    const { events, nextByteOffset } = await readRunEventsDelta(runId, offset);
    if (nextByteOffset <= offset) break;
    for (const ev of events) {
      // Leave this chunk available to the event subscriber until the run is committed.
      if (deferDone && !done && ev.type === 'done') break readChunks;
      if (Number.isFinite(ev.seq) && ev.seq > lastSeq) lastSeq = ev.seq;
      if (ev.type === 'delta' && typeof ev.text === 'string') {
        text += ev.text;
      } else if (ev.type === 'text_replace' && typeof ev.text === 'string') {
        text = ev.text;
      } else if (ev.type === 'status' && ev.label) {
        label = String(ev.label);
      } else if (ev.type === 'tool' && ev.step && ev.step.title) {
        if (ev.step.key) {
          const idx = steps.findIndex((s) => s.key === ev.step.key);
          if (idx >= 0) {
            steps[idx] = { ...steps[idx], ...ev.step, detail: ev.step.detail || steps[idx].detail || '' };
          } else if (steps.length < 200) {
            steps.push(ev.step);
          }
        } else {
          const prev = steps.at(-1);
          if (!prev || prev.title !== ev.step.title || (prev.detail || '') !== (ev.step.detail || '')) {
            if (steps.length < 200) steps.push(ev.step);
          }
        }
        label = ev.step.statusLabel || (ev.step.kind === 'tool' ? `调用工具：${ev.step.title}` : ev.step.title);
      } else if (ev.type === 'question' && ev.question) {
        upsertQuestionGroup(questions, ev.question);
      } else if (ev.type === 'error' && ev.message) {
        error = String(ev.message);
      } else if (ev.type === 'done') {
        terminalEvent = ev;
        if (typeof ev.finalText === 'string') {
          text = ev.finalText;
        }
        error = String(ev.error || '');
      }
    }
    offset = nextByteOffset;
  }

  const finalSteps = steps.length ? steps : Array.isArray(state.steps) ? [...state.steps] : [];
  const finalQuestions = (questions.length ? questions : state.questions || []).map((question) =>
    done && question.mode === 'request' && question.status === 'pending'
      ? { ...question, status: 'expired' }
      : question);

  return {
    snapshot: {
      type: 'snapshot',
      backend: state.backend,
      sessionId: state.sid,
      text,
      label,
      steps: finalSteps,
      questions: finalQuestions,
      running: !done,
      done,
      error,
      seq: lastSeq,
    },
    lastSeq,
    terminalEvent,
    nextByteOffset: offset,
    state,
  };
}

export async function listAllRunStates({ skipIds } = {}) {
  let entries;
  try {
    entries = await fs.readdir(RUNS_ROOT, { withFileTypes: true });
  } catch (err) {
    if (err?.code === 'ENOENT') return [];
    throw err;
  }
  const states = [];
  for (const ent of entries) {
    if (!ent.isDirectory() || !isValidRunId(ent.name) || skipIds?.has(ent.name)) continue;
    const res = await readRunStateResult(ent.name);
    if (res.state) {
      states.push(res.state);
    } else if (res.corrupt) {
      console.warn(`[one-ui] unreadable run state (${ent.name}): ${res.error}`);
    }
  }
  states.sort((a, b) => Number(b.startedAt || 0) - Number(a.startedAt || 0));
  return states;
}

export async function cleanupExpiredRuns(maxAgeHours = RUN_LOG_TTL_HOURS) {
  const hours = Number(maxAgeHours);
  const safeHours = Number.isFinite(hours) && hours >= 1 ? hours : 24;
  const cutoffMs = Date.now() - safeHours * 60 * 60 * 1000;
  let entries;
  try {
    entries = await fs.readdir(RUNS_ROOT, { withFileTypes: true });
  } catch (err) {
    if (err?.code === 'ENOENT') return { scanned: 0, removed: 0 };
    throw err;
  }
  let scanned = 0;
  let removed = 0;
  for (const ent of entries) {
    if (!ent.isDirectory() || !isValidRunId(ent.name)) continue;
    scanned++;
    const p = runPaths(ent.name);
    const res = await readRunStateResult(ent.name);
    // Never auto-delete directories whose state is unreadable/corrupt or non-terminal.
    if (res.corrupt) continue;
    if (res.state && !TERMINAL_RUN_STATUSES.has(res.state.status)) continue;
    let ts = Number(res.state?.finishedAt || 0);
    if (!ts) {
      try {
        const dirStat = await fs.stat(p.dir);
        ts = dirStat.mtimeMs;
      } catch {
        continue;
      }
    }
    if (ts < cutoffMs) {
      await fs.rm(p.dir, { recursive: true, force: true }).catch(() => {});
      removed++;
    }
  }
  return { scanned, removed };
}
