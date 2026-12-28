import fssync from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawn, execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';
import { isProcessAlive, readProcessStartTicks } from './file_lock.mjs';
import { mutateStoredSession } from './store.mjs';
import {
  TERMINAL_RUN_STATUSES,
  RUN_LOG_TTL_HOURS,
  createRunId,
  isValidRunId,
  ensureRunsRoot,
  runPaths,
  withReserveLock,
  withRunLifecycleLock,
  writeRunSpec,
  writeRunState,
  readRunState,
  readRunStateResult,
  readRunControl,
  writeRunControl,
  appendRunEventLine,
  ensureEventsTrailingNewline,
  readRunEventsDelta,
  rebuildRunSnapshot,
  listAllRunStates,
  cleanupExpiredRuns,
} from './run_store.mjs';
import {
  BACKENDS,
  PER_AGENT_LIMIT,
  WORKSPACE_DIR,
  fetchNativeModels,
  RunnerError,
  resolveBinary,
  sanitizeCliToken,
  notifyRunSettled,
  notifyDeletedRunCliId,
  registerExternalRunInspector,
} from './runners.mjs';

import { sendLiveCommand } from './live_control.mjs';
import { executable, exchange, rpc } from './backends/index.mjs';
import { expandUserPath, getCodexEnvFiles } from './config.mjs';

const execFileAsync = promisify(execFile);
const LIB_DIR = path.dirname(fileURLToPath(import.meta.url));
const ROOT_DIR = path.resolve(LIB_DIR, '..');
const residentMode = mode => typeof mode === 'string' && mode.endsWith('-resident');

const WORKER_ENV_PASSLIST = [
  'HOME',
  'PATH',
  'TZ',
  'LANG',
  'LC_ALL',
  'NODE_ENV',
  'ONE_UI_WORKSPACE',
  'ONE_UI_CONFIG',
  'ONE_UI_EXTRA_PATH',
  'HERMES_ENV',
  'ONE_UI_RUN_TIMEOUT_MS',
  'ONE_UI_RUN_LOG_TTL_HOURS',
  'ONE_UI_CODEX_TRANSPORT',
  'ONE_UI_AGY_TRANSPORT',
  'ONE_UI_AGY_ACP_SOCKET',
  'ONE_UI_CODEX_DEFAULT_MODE_REQUEST_USER_INPUT',
  'AGY_BIN',
  'CODEX_BIN',
  'CODEX_HOME',
  'HERMES_BIN',
  'HERMES_CONFIG',
  'HERMES_HOME',
  'HERMES_AGENT_DIR',
  'HERMES_PYTHON',
  'ONE_UI_SANDBOX_DIR',
  'ONE_UI_OPENCODE_PORT',
  'ONE_UI_OPENCODE_TOKEN_FILE',
  'PI_BIN',
  'PI_CODING_AGENT_DIR',
  'HTTP_PROXY',
  'HTTPS_PROXY',
  'NO_PROXY',
  'http_proxy',
  'https_proxy',
  'no_proxy',
];

const STARTUP_GRACE_MS = 20_000;
const PREFLIGHT_GRACE_MS = 60_000;
const RECONCILE_INTERVAL_MS = 30_000;
const CLEANUP_INTERVAL_MS = 6 * 60 * 60 * 1000;

export const RUN_MODE = 'detached';
function resolveWorkerLauncher() {
  const explicit = String(process.env.ONE_UI_WORKER_LAUNCHER || 'auto').trim().toLowerCase();
  if (explicit === 'spawn' || process.env.ONE_UI_NO_SYSTEMD === '1') return 'spawn';
  if (explicit === 'systemd') return 'systemd';
  // System-level systemd-run requires root privileges; non-root falls back cleanly to spawn.
  const isRoot = typeof process.getuid === 'function' ? process.getuid() === 0 : false;
  if (
    isRoot &&
    process.platform === 'linux' &&
    fssync.existsSync('/run/systemd/system') &&
    fssync.existsSync('/usr/bin/systemd-run')
  ) {
    return 'systemd';
  }
  return 'spawn';
}

function collectWorkerEnv() {
  const env = {};
  for (const key of WORKER_ENV_PASSLIST) {
    if (process.env[key] !== undefined && process.env[key] !== '') {
      env[key] = process.env[key];
    }
  }
  for (const name of ['ONE_UI_CONFIG', 'CODEX_HOME', 'HERMES_HOME', 'HERMES_CONFIG', 'HERMES_ENV',
    'HERMES_AGENT_DIR', 'PI_BIN', 'PI_CODING_AGENT_DIR']) {
    if (env[name]) env[name] = path.resolve(expandUserPath(env[name]));
  }
  // Preserve even an explicit empty list, which disables the default env file.
  env.ONE_UI_CODEX_ENV_FILE = getCodexEnvFiles().map((file) => path.resolve(file)).join(path.delimiter);
  return env;
}

const trackedRuns = new Map(); // key: `${backend}:${sid}` -> entry
const trackedByRunId = new Map();
const notifiedDeletedCli = new Set();
// Directory scans can span several turn completions. Never resurrect a
// finished run from a scan that started before the final state was saved.
const settledRunIds = new Set();
function rememberSettled(id) {
  settledRunIds.add(id);
  if (settledRunIds.size > 4096) settledRunIds.delete(settledRunIds.values().next().value);
}

let reconcileTimer = null;
let cleanupTimer = null;
let reconcileInflight = null;

function sessionKey(backend, sid) {
  return `${backend}:${sid}`;
}

function isTerminalState(st) {
  return Boolean(st && TERMINAL_RUN_STATUSES.has(st.status));
}

function updateTrackedRunState(entry, state) {
  if (isTerminalState(entry.state)) return;
  if (isTerminalState(state)) rememberSettled(entry.runId);
  else if (entry.state?.lastSeq > state.lastSeq || entry.state?.updatedAt > state.updatedAt) return;
  const prevCliId = entry.state?.cliSessionId || '';
  entry.state = state;
  if (isTerminalState(state) || (state.cliSessionId && state.cliSessionId !== prevCliId)) {
    notifyRunSettled(entry.backend, entry.sid);
  }
}

function cleanupEntryResources(entry) {
  if (!entry) return;
  if (entry.watcher) {
    try {
      entry.watcher.close();
    } catch {}
    entry.watcher = null;
  }
  if (entry.poller) {
    clearInterval(entry.poller);
    entry.poller = null;
  }
}

function untrackEntry(entry) {
  if (!entry) return;
  cleanupEntryResources(entry);
  if (trackedRuns.get(entry.key) === entry) {
    trackedRuns.delete(entry.key);
  }
  if (trackedByRunId.get(entry.runId) === entry) {
    trackedByRunId.delete(entry.runId);
  }
}

function maybeNotifyDeletedCli(state) {
  const cid = String(state?.deletedCliSessionId || '').trim();
  if (!cid || !state?.backend) return;
  const dedup = `${state.backend}:${cid}`;
  if (notifiedDeletedCli.has(dedup)) return;
  notifiedDeletedCli.add(dedup);
  if (notifiedDeletedCli.size > 500) {
    const first = notifiedDeletedCli.values().next().value;
    if (first !== undefined) notifiedDeletedCli.delete(first);
  }
  notifyDeletedRunCliId(state.backend, cid);
}

async function deliverSubscriberDelta(entry, sub, offsetCache) {
  if (sub.closed || !sub.ready) return false;
  const offset = sub.byteOffset;
  let delta = offsetCache.get(sub.byteOffset);
  if (!delta) {
    delta = await readRunEventsDelta(entry.runId, sub.byteOffset);
    offsetCache.set(sub.byteOffset, delta);
  }
  for (const ev of delta.events) {
    if (sub.closed) break;
    const evSeq = Number(ev.seq || 0);
    if (evSeq > 0 && evSeq <= sub.lastSeq) continue;
    // Keep the terminal event available until detail and task requests see the committed state.
    if (ev.type === 'done' && !isTerminalState(entry.state)) return false;
    if (ev.type === 'done' && evSeq && evSeq < entry.state.lastSeq) continue;
    if (evSeq > sub.lastSeq + 1) sub.streamIncomplete = true;
    if (evSeq > sub.lastSeq) sub.lastSeq = evSeq;
    try {
      sub.onEvent(ev.type === 'done' && (sub.streamIncomplete || entry.state.eventLogIncomplete)
        ? { ...ev, streamIncomplete: true } : ev);
    } catch {
      sub.closed = true;
      entry.subscribers.delete(sub);
      break;
    }
    if (ev.type === 'done') {
      sub.closed = true;
      entry.subscribers.delete(sub);
      break;
    }
  }
  sub.byteOffset = delta.nextByteOffset;
  return sub.byteOffset > offset;
}

async function pumpEntry(entry) {
  if (!entry || entry.pumping) return;
  entry.pumping = true;
  try {
    const stateRes = await readRunStateResult(entry.runId);
    if (stateRes.state) {
      updateTrackedRunState(entry, stateRes.state);
      maybeNotifyDeletedCli(stateRes.state);
    }

    const terminal = isTerminalState(entry.state);
    if (terminal && trackedRuns.get(entry.key) === entry) trackedRuns.delete(entry.key);
    const offsetCache = new Map();
    for (const sub of [...entry.subscribers]) {
      if (sub.closed) {
        entry.subscribers.delete(sub);
        continue;
      }
      if (!sub.ready) continue;
      const progressed = await deliverSubscriberDelta(entry, sub, offsetCache);
      if (!terminal || sub.closed) continue;
      if (progressed && sub.lastSeq < entry.state.lastSeq) {
        entry.pumpAgain = true;
        continue;
      }
      // Empty/incomplete logs still close the stream so the frontend can
      // reconcile from the committed session detail.
      try {
        if (entry.state.error) {
          sub.onEvent({ type: 'error', backend: entry.backend, sessionId: entry.sid,
            running: false, message: entry.state.error });
        }
        sub.onEvent({ type: 'done', backend: entry.backend, sessionId: entry.sid,
          status: entry.state.status, error: entry.state.error || '',
          streamIncomplete: Boolean(sub.streamIncomplete || entry.state.eventLogIncomplete ||
            sub.lastSeq < entry.state.lastSeq) });
      } catch {}
      sub.closed = true;
      entry.subscribers.delete(sub);
    }
    if (terminal && !entry.subscribers.size) untrackEntry(entry);
  } catch (err) {
    console.warn(`[one-ui] pumpEntry warning (${entry?.runId}):`, err?.message || err);
  } finally {
    entry.pumping = false;
    if (entry.pumpAgain && trackedByRunId.get(entry.runId) === entry) {
      entry.pumpAgain = false;
      void pumpEntry(entry);
    }
  }
}

function triggerPump(entry) {
  if (!entry) return;
  if (entry.pumping) {
    entry.pumpAgain = true;
    return;
  }
  void pumpEntry(entry);
}

function attachRunWatchers(entry) {
  if (!entry || entry.watcher) return;
  const paths = runPaths(entry.runId);
  try {
    entry.watcher = fssync.watch(paths.dir, () => {
      triggerPump(entry);
    });
    entry.watcher.on('error', () => {});
  } catch {}
  entry.poller = setInterval(() => {
    if (trackedByRunId.get(entry.runId) !== entry) {
      cleanupEntryResources(entry);
      return;
    }
    triggerPump(entry);
  }, 500);
  entry.poller.unref();
}

function trackState(state) {
  if (!state || !state.runId || !state.backend || !state.sid) return null;
  if (isTerminalState(state)) {
    maybeNotifyDeletedCli(state);
    return null;
  }
  if (settledRunIds.has(state.runId)) return null;
  const existing = trackedByRunId.get(state.runId);
  if (existing) {
    updateTrackedRunState(existing, state);
    return existing;
  }
  const key = sessionKey(state.backend, state.sid);
  const prevForSession = trackedRuns.get(key);
  if (prevForSession && prevForSession.runId !== state.runId) {
    if (prevForSession.state.startedAt > state.startedAt) return null;
    if (isTerminalState(prevForSession.state)) triggerPump(prevForSession);
    else untrackEntry(prevForSession);
  }
  const entry = {
    runId: state.runId,
    backend: state.backend,
    sid: state.sid,
    key,
    state,
    subscribers: new Set(),
    watcher: null,
    poller: null,
    pumping: false,
    pumpAgain: false,
  };
  trackedRuns.set(key, entry);
  trackedByRunId.set(state.runId, entry);
  attachRunWatchers(entry);
  return entry;
}

async function isSystemdUnitAlive(unitName) {
  if (!unitName) return false;
  try {
    const { stdout } = await execFileAsync('systemctl', ['is-active', unitName], {
      timeout: 3000,
    });
    const val = String(stdout || '').trim();
    return val === 'active' || val === 'activating' || val === 'deactivating';
  } catch (err) {
    const out = String(err?.stdout || '').trim();
    return out === 'active' || out === 'activating' || out === 'deactivating';
  }
}

async function isRunWorkerAlive(state) {
  if (!state || isTerminalState(state)) return false;
  if (state.status === 'preflight') {
    return Date.now() - state.startedAt < PREFLIGHT_GRACE_MS &&
      Boolean(state.preflightPid && isProcessAlive(state.preflightPid, state.preflightStartTicks));
  }
  const pid = Number(state.workerPid || 0);
  if (pid > 0) {
    if (isProcessAlive(pid, state.workerStartTicks || '')) {
      return true;
    }
    if (state.launchMode === 'systemd' && state.unitName) {
      return await isSystemdUnitAlive(state.unitName);
    }
    // Also check if CLI child is still alive in spawn mode to avoid releasing slot prematurely.
    const cliPid = Number(state.cliPid || 0);
    if (cliPid > 0 && isProcessAlive(cliPid, state.cliStartTicks || '')) {
      return true;
    }
    return false;
  }
  const refTs = Math.max(Number(state.startedAt || 0), Number(state.launchStartedAt || 0));
  const ageMs = Date.now() - refTs;
  if (state.launchMode === 'systemd' && state.unitName) {
    if (await isSystemdUnitAlive(state.unitName)) return true;
  }
  return ageMs < STARTUP_GRACE_MS;
}

async function recoverDeadRun(runId) {
  let finalNotified = null;
  await withRunLifecycleLock(runId, async () => {
    const res = await readRunStateResult(runId);
    if (!res.state) return; // Missing or corrupt: never fabricate state
    const latest = res.state;
    if (isTerminalState(latest)) {
      maybeNotifyDeletedCli(latest);
      finalNotified = latest;
      return;
    }
    // Re-verify liveness inside lifecycle lock to avoid racing a just-started or finishing worker.
    if (await isRunWorkerAlive(latest)) {
      return;
    }

    const ctrl = await readRunControl(runId);
    const isDeleted = Boolean(latest.deleted || ctrl?.action === 'delete');
    const rebuilt = await rebuildRunSnapshot(runId, latest);
    const partialText = rebuilt?.snapshot?.text || '';
    const steps = rebuilt?.snapshot?.steps || latest.steps || [];
    const terminal = rebuilt?.terminalEvent;
    let lastSeq = Math.max(rebuilt?.lastSeq || 0, latest.lastSeq || 0);
    const interrupted = '任务工作进程意外中止，已自动回收并保存已有输出';
    const cancelled = isDeleted || ctrl?.action === 'stop';
    let status = terminal?.status || (terminal ? (terminal.error ? 'error' : 'done') : cancelled ? 'cancelled' : 'error');
    let error = status === 'error' ? terminal?.error || rebuilt?.snapshot?.error || interrupted : '';
    let content = terminal ? partialText : cancelled ? partialText || '（已停止生成）' :
      partialText ? `${partialText}\n\n（${error}）` : `执行失败：${error}`;
    let questions = (rebuilt?.snapshot?.questions || []).map((question) =>
      question.mode === 'request' && question.status === 'pending' ? { ...question, status: 'expired' } : question);
    const finishedAt = Date.now();
    const msgId = `msg-run-${runId}`;

    if (!isDeleted) {
      await mutateStoredSession(latest.backend, latest.sid, (s) => {
        const saved = s.messages.find((message) => message.id === msgId);
        const request = s.messages.find((message) => message.id === latest.userMessageId);
        if (request?.dispatchStatus === 'pending') {
          request.dispatchStatus = latest.workerPid || terminal ? 'accepted' : 'not_sent';
        }
        if (saved) {
          status = saved.status === 'ok' ? 'done' : saved.status === 'cancelled' ? 'cancelled' : 'error';
          error = status === 'error' ? saved.error || error || interrupted : '';
          content = saved.content;
          questions = saved.questions || questions;
          return;
        }
        if (latest.cliSessionId && !s.cliSessionId) s.cliSessionId = latest.cliSessionId;
        if (request?.dispatchStatus === 'not_sent') return;
        if (content || steps.length || questions.length) {
          s.messages.push({
            id: msgId,
            role: 'assistant',
            content,
            createdAt: new Date(finishedAt).toISOString(),
            model: latest.backend === 'pi' ? latest.effectiveModel : String(latest.model || '').trim() || undefined,
            effort: latest.backend === 'pi' ? latest.effectiveEffort : String(latest.effort || '').trim() || undefined,
            selectionVerified: latest.backend === 'pi' && latest.effectiveModel ? true : undefined,
            steps: steps.length ? steps : undefined,
            questions: questions.length ? questions : undefined,
            durationMs: Math.max(0, finishedAt - Number(latest.startedAt || finishedAt)),
            status: status === 'done' ? 'ok' : status,
            error: error || undefined,
          });
        }
      });
    } else {
      maybeNotifyDeletedCli(latest);
    }

    if (!terminal || terminal.error !== error || terminal.finalText !== content ||
        (terminal.status && terminal.status !== status)) {
      await ensureEventsTrailingNewline(runId);
      if (error && !terminal) {
        await appendRunEventLine(runId, {
          type: 'error', backend: latest.backend, sessionId: latest.sid,
          running: false, message: error, seq: ++lastSeq, ts: finishedAt,
        });
      }
      await appendRunEventLine(runId, {
        type: 'done', backend: latest.backend, sessionId: latest.sid,
        finalText: content, error, status, seq: ++lastSeq, ts: finishedAt,
      });
    }

    const nextState = {
      ...latest,
      deleted: isDeleted,
      status,
      statusLabel: status === 'error' ? '出错' : status === 'cancelled' ? '已停止' : '',
      error,
      questions,
      lastSeq,
      finishedAt,
      updatedAt: new Date(finishedAt).toISOString(),
    };
    await writeRunState(runId, nextState);
    finalNotified = nextState;
  });

  if (finalNotified) {
    const entry = trackedByRunId.get(runId);
    if (entry) {
      updateTrackedRunState(entry, finalNotified);
      triggerPump(entry);
    } else {
      notifyRunSettled(finalNotified.backend, finalNotified.sid);
    }
  }
}

export async function reconcileRuns() {
  if (reconcileInflight) return reconcileInflight;
  reconcileInflight = (async () => {
    await ensureRunsRoot();
    const states = await listAllRunStates();
    const aliveIds = new Set();

    for (const st of states) {
      if (isTerminalState(st)) {
        maybeNotifyDeletedCli(st);
        const existing = trackedByRunId.get(st.runId);
        if (existing) {
          updateTrackedRunState(existing, st);
          triggerPump(existing);
        }
        continue;
      }
      const alive = await isRunWorkerAlive(st);
      if (alive) {
        aliveIds.add(st.runId);
        trackState(st);
      } else {
        await recoverDeadRun(st.runId);
      }
    }

    for (const entry of [...trackedByRunId.values()]) {
      if (!aliveIds.has(entry.runId) && entry.state?.status !== 'starting') {
        const res = await readRunStateResult(entry.runId);
        if (res.corrupt) continue; // Keep conservative tracking on unreadable state
        if (res.missing || isTerminalState(res.state)) {
          if (res.state) {
            updateTrackedRunState(entry, res.state);
            triggerPump(entry);
          } else {
            notifyRunSettled(entry.backend, entry.sid);
            untrackEntry(entry);
          }
        }
      }
    }
  })()
    .catch((err) => {
      console.warn('[one-ui] reconcileRuns warning:', err?.message || err);
    })
    .finally(() => {
      reconcileInflight = null;
    });
  return reconcileInflight;
}

export async function initRunRegistry() {
  await reconcileRuns();
  if (!reconcileTimer) {
    reconcileTimer = setInterval(() => {
      void reconcileRuns();
    }, RECONCILE_INTERVAL_MS);
    reconcileTimer.unref();
  }
  if (!cleanupTimer) {
    const runCleanup = async () => {
      try {
        const res = await cleanupExpiredRuns(RUN_LOG_TTL_HOURS);
        if (res.removed > 0) {
          console.log(`[one-ui] run log cleanup: removed ${res.removed}/${res.scanned} expired run(s) (TTL ${RUN_LOG_TTL_HOURS}h)`);
        }
      } catch (err) {
        console.warn('[one-ui] run log cleanup skipped:', err?.message || err);
      }
    };
    setTimeout(() => void runCleanup(), 60_000).unref();
    cleanupTimer = setInterval(() => void runCleanup(), CLEANUP_INTERVAL_MS);
    cleanupTimer.unref();
  }
}

export function shutdownRunRegistryWatchers() {
  if (reconcileTimer) {
    clearInterval(reconcileTimer);
    reconcileTimer = null;
  }
  if (cleanupTimer) {
    clearInterval(cleanupTimer);
    cleanupTimer = null;
  }
  for (const entry of [...trackedByRunId.values()]) {
    for (const sub of [...entry.subscribers]) {
      sub.closed = true;
    }
    entry.subscribers.clear();
    cleanupEntryResources(entry);
  }
  trackedRuns.clear();
  trackedByRunId.clear();
}

export async function reserveDetachedSlot(backend, sid, { session = null, model = '', effort = '', userMessageId = '' } = {}) {
  const bin = await resolveBinary(backend);
  if (!bin && BACKENDS[backend]?.transport !== 'http') {
    throw new RunnerError(503, 'CLI_NOT_FOUND', `本机未安装 ${BACKENDS[backend]?.label || backend} CLI`);
  }
  const deadRunIds = [];
  const reservation = await withReserveLock(backend, async () => {
    const states = (await listAllRunStates({ skipIds: settledRunIds })).filter(row=>row.backend===backend);
    let activeCount = 0;
    for (const st of states) {
      if (isTerminalState(st)) {
        rememberSettled(st.runId);
        continue;
      }
      const alive = await isRunWorkerAlive(st);
      if (settledRunIds.has(st.runId)) continue;
      if (!alive) {
        deadRunIds.push(st.runId);
        continue;
      }
      activeCount += 1;
      trackState(st);
      if (st.backend === backend && st.sid === sid) {
        throw new RunnerError(409, 'SESSION_BUSY', '该会话正在执行中，请等待完成或先点击停止');
      }
    }
    if (activeCount >= PER_AGENT_LIMIT) {
      throw new RunnerError(429, 'MAX_RUNS_EXCEEDED', `该智能体同时运行的任务过多（上限 ${PER_AGENT_LIMIT}）`);
    }

    const runId = createRunId();
    const claimToken = crypto.randomBytes(8).toString('hex');
    const launcher = BACKENDS[backend].resident ? backend+'-resident' : resolveWorkerLauncher();
    const unitName = launcher === 'systemd' ? `one-ui-run-${runId}.service` : '';
    const now = Date.now();
    const initialState = {
      runId,
      claimToken,
      backend,
      sid,
      unitName,
      launchMode: launcher,
      workerPid: null,
      workerStartTicks: '',
      cliPid: null,
      cliStartTicks: '',
      title: String(session?.title || '新对话'),
      model: String(model || session?.model || ''),
      effort: String(effort || session?.effort || ''),
      cliSessionId: String(session?.cliSessionId || ''),
      pendingNew: !session?.cliSessionId,
      userMessageId,
      preflightPid: process.pid,
      preflightStartTicks: readProcessStartTicks(process.pid) || '',
      deleted: false,
      deletedCliSessionId: '',
      status: 'preflight',
      statusLabel: '正在预检…',
      lastSeq: 0,
      textLen: 0,
      steps: [],
      error: '',
      startedAt: now,
      launchStartedAt: now,
      updatedAt: new Date(now).toISOString(),
      finishedAt: null,
    };
    await writeRunState(runId, initialState);
    const entry = trackState(initialState);
    return {
      detached: true,
      runId,
      claimToken,
      unitName,
      launcher,
      bin,
      backend,
      sid,
      entry,
      startedAt: now,
    };
  });

  // Recover dead runs outside per-agent reserve lock to avoid nested lock inversion.
  if (deadRunIds.length) {
    void Promise.allSettled(deadRunIds.map((id) => recoverDeadRun(id)));
  }

  return reservation;
}

// Only a positively identified, never-claimed reservation may clear a pending receipt.
export async function reconcilePendingReceipt(backend, sid, receipt) {
  if (receipt?.dispatchStatus !== 'pending' || !isValidRunId(receipt.runId)) return false;
  const state = await readRunState(receipt.runId);
  if (!isTerminalState(state) || state.backend !== backend || state.sid !== sid ||
      state.userMessageId !== receipt.id) return false;
  const status = state.workerPid ? 'accepted'
    : state.status === 'cancelled' && state.dispatchAborted === true ? 'not_sent' : '';
  if (!status) return false;
  await mutateStoredSession(backend, sid, session => {
    const current = session.messages.find(message => message.id === receipt.id && message.runId === receipt.runId);
    if (current?.dispatchStatus === 'pending') current.dispatchStatus = status;
  }, { touchUpdatedAt: false });
  return true;
}

export async function releaseDetachedSlot(reservation, { notify = true } = {}) {
  if (!reservation?.runId) return false;
  const released = await withRunLifecycleLock(reservation.runId, async () => {
    const state = await readRunState(reservation.runId);
    if (!state || state.workerPid || state.claimToken !== reservation.claimToken) return false;
    if (isTerminalState(state)) return true;
    if (!['preflight', 'starting'].includes(state.status)) return false;
    const now = Date.now();
    await writeRunState(reservation.runId, {
      ...state, status: 'cancelled', dispatchAborted: true, finishedAt: now, updatedAt: new Date(now).toISOString(),
    });
    return true;
  });
  if (released && notify) {
    const entry = trackedByRunId.get(reservation.runId);
    if (entry) triggerPump(entry);
    else notifyRunSettled(reservation.backend, reservation.sid);
  }
  return released;
}

async function spawnWorkerViaSystemd(backend, runId, unitName) {
  const args = [
    `--unit=${unitName}`,
    '--collect',
    '--no-block',
    `--working-directory=${ROOT_DIR}`,
    '--property=Slice=one-ui-runs.slice',
    '--property=KillMode=control-group',
    '--property=NoNewPrivileges=true',
  ];
  if (typeof process.getuid === 'function') {
    args.push(`--property=User=${process.getuid()}`);
  }
  if (typeof process.getgid === 'function') {
    args.push(`--property=Group=${process.getgid()}`);
  }
  const workerEnv = collectWorkerEnv();
  for (const [k, v] of Object.entries(workerEnv)) {
    args.push(`--setenv=${k}=${v}`);
  }
  args.push('--', process.execPath, executable(backend), runId);
  await execFileAsync('systemd-run', args, { timeout: 10_000 });
}

function spawnWorkerDetached(backend, runId) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [executable(backend), runId], {
      cwd: ROOT_DIR,
      env: collectWorkerEnv(),
      detached: true,
      stdio: 'ignore',
    });
    let settled = false;
    child.once('error', (err) => {
      if (settled) return;
      settled = true;
      reject(err);
    });
    child.once('spawn', () => {
      if (settled) return;
      settled = true;
      const pid = child.pid || null;
      child.unref();
      if (!pid) {
        reject(new Error('worker spawned without valid PID'));
        return;
      }
      resolve(pid);
    });
  });
}

export async function launchDetachedRun({
  reservation,
  bin,
  backend,
  session,
  text,
  attachments = [],
  model,
  effort,
  prevModel,
  prevEffort,
  agySelection,
  expectResume,
  userMessageId,
  signal,
}) {
  signal?.throwIfAborted();
  if (model || session.model) sanitizeCliToken(model || session.model, '');
  if (effort || session.effort) sanitizeCliToken(effort || session.effort, '');
  if (session.cliSessionId) sanitizeCliToken(session.cliSessionId, '');

  const prior = { id:session.id, model:session.model, effort:session.effort, cliSessionId:session.cliSessionId,
    agyTransport:session.agyTransport, cwd:session.cwd };
  const { prepared, hermesSelection } = await rpc(backend,'prepare',{
    session:prior, model, effort, text, attachments, prevModel, prevEffort, agySelection, cwd:session.cwd || WORKSPACE_DIR,
  });

  const spec = {
    runId: reservation.runId,
    claimToken: reservation.claimToken,
    unitName: reservation.unitName,
    launchMode: reservation.launcher,
    bin,
    backend,
    session: {
      id: session.id,
      title: session.title,
      model: session.model,
      effort: session.effort,
      cliSessionId: session.cliSessionId || '',
      agyTransport: session.agyTransport,
      codexForkMessageId: session.codexForkMessageId,
      codexInheritRoute: session.codexInheritRoute,
      cwd: session.cwd || '',
    },
    text,
    attachments,
    model: model || session.model || '',
    effort: effort || session.effort || '',
    prevModel: prevModel || '',
    prevEffort: prevEffort || '',
    agySelection,
    hermesSelection,
    expectResume,
    userMessageId,
    prepared,
    startedAt: reservation.startedAt,
  };

  await withRunLifecycleLock(reservation.runId, async () => {
    const cur = await readRunState(reservation.runId);
    const control = await readRunControl(reservation.runId);
    signal?.throwIfAborted();
    if (!cur || cur.status !== 'preflight' || control?.action) {
      throw new RunnerError(409, 'RESERVATION_EXPIRED', '任务预约已失效，请重新发送');
    }
    await writeRunSpec(reservation.runId, spec);
    const launchTs = Date.now();
    await writeRunState(reservation.runId, {
      ...cur,
      status: 'starting',
      statusLabel: '正在启动…',
      launchStartedAt: launchTs,
      updatedAt: new Date(launchTs).toISOString(),
    });
  });

  signal?.throwIfAborted();
  try {
    if (residentMode(reservation.launcher)) {
      const reply = await exchange(backend, { action: 'run', runId: reservation.runId, token: reservation.claimToken }, 4000);
      if (reply === 'busy') throw new RunnerError(429, 'MAX_RUNS_EXCEEDED', '该智能体已满载');
      if (reply !== 'ok') throw new Error('常驻中间件未接收任务');
    } else if (reservation.launcher === 'systemd') {
      await spawnWorkerViaSystemd(backend, reservation.runId, reservation.unitName);
    } else {
      await spawnWorkerDetached(backend, reservation.runId);
    }
  } catch (err) {
    // The systemd request can time out after the worker already claimed the run.
    const unclaimed = await releaseDetachedSlot(reservation, { notify: false }).catch(() => false);
    if (!unclaimed) {
      throw new RunnerError(409, 'SEND_PENDING', '独立任务启动结果待确认，请检查会话状态');
    }
    if (err?.code === 'MAX_RUNS_EXCEEDED') throw err;
    if (residentMode(reservation.launcher)) {
      throw new RunnerError(503, backend.toUpperCase()+'_RESIDENT_UNAVAILABLE', '常驻服务未就绪，消息未发送');
    }
    throw new RunnerError(500, 'WORKER_LAUNCH_FAILED', `启动独立任务进程失败：${err?.message || err}`);
  }

  triggerPump(reservation.entry);
  return {
    accepted: true,
    sessionId: session.id,
    backend,
    runId: reservation.runId,
  };
}

async function forceKillEntryFallback(state) {
  // The PID owns every concurrent run in that middleware. Never signal it for one run.
  if (residentMode(state?.launchMode)) return;
  if (!state) return;
  if (state.launchMode === 'systemd' && state.unitName) {
    await execFileAsync('systemctl', ['stop', state.unitName], { timeout: 6000 }).catch(() => {});
    return;
  }
  const cliPid = Number(state.cliPid || 0);
  if (cliPid > 0 && isProcessAlive(cliPid, state.cliStartTicks || '')) {
    try {
      process.kill(-cliPid, 'SIGKILL');
    } catch {}
    try {
      process.kill(cliPid, 'SIGKILL');
    } catch {}
  }
  const workerPid = Number(state.workerPid || 0);
  if (workerPid > 0 && isProcessAlive(workerPid, state.workerStartTicks || '')) {
    try {
      process.kill(workerPid, 'SIGKILL');
    } catch {}
  }
}

export async function sendDetachedRunCommand(backend, sid, command, { expectedRunId } = {}) {
  const key = sessionKey(backend, sid);
  let entry = trackedRuns.get(key);
  let state = entry?.state || null;

  if (!state) {
    const states = await listAllRunStates();
    state = states.find((s) => s.backend === backend && s.sid === sid && !isTerminalState(s)) || null;
  }
  if (!state || isTerminalState(state)) return false;

  if (expectedRunId && state.runId !== expectedRunId) return false;
  if (backend !== 'codex' && (backend !== 'agy' || command?.action !== 'respond_request')) return false;
  const accepted = await sendLiveCommand(state.runId, command);
  if (entry && accepted) triggerPump(entry);
  return accepted;
}

export async function stopDetachedRun(backend, sid, { deleted = false } = {}) {
  const key = sessionKey(backend, sid);
  let entry = trackedRuns.get(key);
  let state = entry?.state || null;

  if (!state) {
    const states = await listAllRunStates();
    state = states.find((s) => s.backend === backend && s.sid === sid && !isTerminalState(s)) || null;
  }
  if (!state || isTerminalState(state)) return false;

  await writeRunControl(state.runId, deleted ? 'delete' : 'stop');
  if (await releaseDetachedSlot(state)) return true;

  const fresh = (await readRunState(state.runId)) || state;
  const pid = Number(fresh.workerPid || 0);
  if (!residentMode(fresh.launchMode) && pid > 0 && isProcessAlive(pid, fresh.workerStartTicks || '')) {
    try {
      process.kill(pid, 'SIGTERM');
    } catch {}
  }

  const fallbackTimer = setTimeout(() => {
    void (async () => {
      const latest = await readRunState(state.runId);
      if (latest && !isTerminalState(latest)) {
        const alive = await isRunWorkerAlive(latest);
        if (alive) {
          await forceKillEntryFallback(latest);
        }
        await recoverDeadRun(state.runId);
      }
    })().catch(() => {});
  }, 5000);
  fallbackTimer.unref();

  if (entry) triggerPump(entry);
  return true;
}

export async function stopAllDetachedRunsAndWait(timeoutMs = 4500) {
  const entries = [...trackedByRunId.values()];
  for (const entry of entries) {
    await stopDetachedRun(entry.backend, entry.sid, { deleted: false }).catch(() => {});
  }
  const deadline = Date.now() + Math.max(500, timeoutMs);
  while (Date.now() < deadline) {
    let anyAlive = false;
    for (const entry of entries) {
      const st = await readRunState(entry.runId);
      if (st && !isTerminalState(st) && (await isRunWorkerAlive(st))) {
        anyAlive = true;
        break;
      }
    }
    if (!anyAlive) break;
    await new Promise((r) => setTimeout(r, 150));
  }
  for (const entry of entries) {
    const st = await readRunState(entry.runId);
    if (st && !isTerminalState(st)) {
      await forceKillEntryFallback(st);
    }
    untrackEntry(entry);
  }
}

// A send can win the race against fs.watch even after a committed 'done'.
// Confirm the terminal state under the caller's session lock. The per-agent
// reservation lock still enforces mutual exclusion between senders.
export async function refreshDetachedCompletion(backend, sid) {
  const entry = getDetachedActiveRun(backend, sid);
  if (!entry) return;
  const latest = await readRunState(entry.runId);
  if (!isTerminalState(latest)) return;
  updateTrackedRunState(entry, latest);
  triggerPump(entry);
}

export function isDetachedSessionRunning(backend, sid) {
  const entry = trackedRuns.get(sessionKey(backend, sid));
  return Boolean(entry && !isTerminalState(entry.state));
}

export function getDetachedActiveRun(backend, sid) {
  const entry = trackedRuns.get(sessionKey(backend, sid));
  if (!entry || isTerminalState(entry.state)) return null;
  return entry;
}

export function getDetachedActiveCliSessionIds(backend) {
  const ids = new Set();
  for (const entry of trackedRuns.values()) {
    if (entry.backend !== backend || isTerminalState(entry.state)) continue;
    if (entry.state.cliSessionId) ids.add(entry.state.cliSessionId);
  }
  return ids;
}

export function getDetachedPendingNewRuns(backend) {
  const list = [];
  for (const entry of trackedRuns.values()) {
    if (entry.backend !== backend || isTerminalState(entry.state)) continue;
    if (entry.state.cliSessionId) continue;
    list.push({
      sid: entry.sid,
      startedAt: Number(entry.state.startedAt || 0),
    });
  }
  return list;
}

export function listDetachedActiveTasks() {
  const tasks = [];
  for (const entry of trackedRuns.values()) {
    if (isTerminalState(entry.state)) continue;
    const st = entry.state;
    tasks.push({
      id: entry.sid,
      backend: entry.backend,
      title: st.title || '新对话',
      model: st.model || '',
      updatedAt: st.updatedAt || new Date(st.startedAt || Date.now()).toISOString(),
      startedAt: new Date(st.startedAt || Date.now()).toISOString(),
      statusLabel: st.statusLabel || '正在执行…',
      running: true,
    });
  }
  tasks.sort((a, b) => Date.parse(b.startedAt) - Date.parse(a.startedAt));
  return tasks;
}

export function subscribeDetachedSessionEvents(backend, sid, onEvent) {
  const entry = trackedRuns.get(sessionKey(backend, sid));
  if (!entry || isTerminalState(entry.state)) {
    onEvent({ type: 'idle', backend, sessionId: sid });
    return null;
  }

  const sub = {
    onEvent,
    lastSeq: 0,
    byteOffset: 0,
    ready: false,
    closed: false,
  };
  entry.subscribers.add(sub);

  void (async () => {
    try {
      const rebuilt = await rebuildRunSnapshot(entry.runId, entry.state, { deferDone: true });
      if (sub.closed) return;
      if (!rebuilt) {
        sub.closed = true;
        entry.subscribers.delete(sub);
        onEvent({ type: 'idle', backend, sessionId: sid });
        return;
      }
      sub.lastSeq = rebuilt.lastSeq;
      sub.byteOffset = rebuilt.nextByteOffset;
      onEvent(rebuilt.snapshot);
      if (rebuilt.snapshot.done) {
        sub.closed = true;
        entry.subscribers.delete(sub);
        return;
      }

      // Once ready, only the pump owns this subscriber's read cursor.
      sub.ready = true;
      triggerPump(entry);
    } catch {
      if (!sub.closed) {
        sub.closed = true;
        entry.subscribers.delete(sub);
        try {
          onEvent({ type: 'idle', backend, sessionId: sid });
        } catch {}
      }
    }
  })();

  return () => {
    sub.closed = true;
    entry.subscribers.delete(sub);
  };
}

registerExternalRunInspector({
  isSessionRunning: isDetachedSessionRunning,
  getActiveCliSessionIds: getDetachedActiveCliSessionIds,
  getPendingNewRuns: getDetachedPendingNewRuns,
  listActiveTasks: listDetachedActiveTasks,
});
