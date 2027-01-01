#!/usr/bin/env node
import fssync from 'node:fs';
import { readProcessStartTicks } from './file_lock.mjs';
import { mutateStoredSession } from './store.mjs';
import {
  isValidRunId,
  TERMINAL_RUN_STATUSES,
  runPaths,
  withRunLifecycleLock,
  readRunSpec,
  readRunState,
  readRunControl,
  writeRunState,
  appendRunEventLine,
  ensureEventsTrailingNewline,
} from './run_store.mjs';
import { listenForCommands } from './live_control.mjs';
import { listenResident } from './resident.mjs';
import { respond } from './operations.mjs';
import { disposeSdkRuntime } from './backends/pi.mjs';
const agent = 'pi';
import { BACKENDS, ActiveRun, executeRunInProcess, resolveBinary } from './runners.mjs';
import { cleanExecutionError } from './redaction.mjs';

const WORKER_START_TICKS = readProcessStartTicks(process.pid) || '';

async function runTask(runId, resident = null) {
  const ASSISTANT_MSG_ID = `msg-run-${runId}`;
  const spec = await readRunSpec(runId);
  if (spec?.backend !== agent || !spec.session?.id) throw new Error('无效的任务规格');
  if (resident && (spec.backend !== agent || spec.launchMode !== 'pi-resident' ||
      spec.claimToken !== resident.token || spec.runId !== runId || (spec.bin && spec.bin !== resident.bin))) return;
  if (!resident && spec.launchMode === 'pi-resident') return;
  if (!resident && !['systemd', 'spawn'].includes(spec.launchMode)) return;

  // Atomically claim the reserved slot before doing any work.
  // If the reservation was cancelled, recovered as dead, or already claimed, exit cleanly.
  const claimedState = await withRunLifecycleLock(runId, async () => {
    const cur = await readRunState(runId);
    if (!cur) return null;
    if (cur.backend !== agent || cur.status !== 'starting' || cur.workerPid) return null;
    if (spec.claimToken && cur.claimToken && cur.claimToken !== spec.claimToken) return null;
    if (resident && (cur.backend !== agent || cur.launchMode !== 'pi-resident' ||
        cur.claimToken !== resident.token || cur.sid !== spec.session.id)) return null;
    const claimed = {
      ...cur,
      workerPid: process.pid,
      workerStartTicks: WORKER_START_TICKS,
      status: 'running',
      updatedAt: new Date().toISOString(),
    };
    await writeRunState(runId, claimed);
    return claimed;
  });

  if (!claimedState) {
    // Late or duplicate worker: reservation is no longer claimable.
    return;
  }

  const { backend, session, text, attachments = [], model, effort, prevModel, prevEffort, agySelection } = spec;
  const bin = resident?.bin || resolveBinary(backend);
  const paths = runPaths(runId);

  const run = new ActiveRun(backend, session.id);
  run.onSdkAbortTimeout = () => {
    console.error('[one-ui-worker] Pi SDK did not stop; recycling worker:', runId);
    if (resident) void resident.recycle();
    else process.exit(1);
  };
  run.startedAt = Number(claimedState.startedAt || spec.startedAt || Date.now());
  run.title = String(session.title || claimedState.title || '新对话');
  run.model = String(model || session.model || claimedState.model || '');
  run.cliSessionId = String(session.cliSessionId || claimedState.cliSessionId || '');

  let issuedSeq = Number(claimedState.lastSeq || 0);
  let committedSeq = issuedSeq;
  let eventLogIncomplete = Boolean(claimedState.eventLogIncomplete);
  let repairEventTail = eventLogIncomplete;
  let cliStartTicks = '';
  let deletedCliSessionId = String(claimedState.deletedCliSessionId || '');
  let ioChain = Promise.resolve();
  let controlChain = Promise.resolve();
  let stateFlushTimer = null;
  let dirtyState = false;
  let finalCommitted = false;
  let controlWatcher = null;
  let controlPoller = null;
  let closeCommands;

  const buildStateSnapshot = (overrideStatus = null, finishedAt = null) => {
    const status =
      overrideStatus ||
      (run.done
        ? run.cancelled
          ? 'cancelled'
          : run.error
            ? 'error'
            : 'done'
        : run.stopping
          ? 'stopping'
          : 'running');
    return {
      runId,
      claimToken: claimedState.claimToken || spec.claimToken || '',
      backend,
      sid: session.id,
      unitName: claimedState.unitName || spec.unitName || '',
      launchMode: claimedState.launchMode || spec.launchMode || 'detached',
      workerPid: process.pid,
      workerStartTicks: WORKER_START_TICKS,
      cliPid: run.procPid || null,
      cliStartTicks,
      title: run.title || '新对话',
      model: run.model || '',
      effort: String(effort || session.effort || ''),
      effectiveModel: run.effectiveModel,
      effectiveEffort: run.effectiveEffort,
      cliSessionId: run.cliSessionId || '',
      pendingNew: !run.cliSessionId && !spec.session.cliSessionId,
      userMessageId: spec.userMessageId,
      deleted: Boolean(run.deleted),
      deletedCliSessionId,
      status,
      statusLabel: run.statusLabel || '',
      lastSeq: committedSeq,
      ...(eventLogIncomplete && { eventLogIncomplete }),
      textLen: run.text.length,
      steps: run.steps.slice(0, 200),
      questions: run.questions.slice(0, 50),
      error: run.error || '',
      startedAt: run.startedAt,
      launchStartedAt: claimedState.launchStartedAt || run.startedAt,
      updatedAt: new Date().toISOString(),
      finishedAt: finishedAt ?? (run.done ? Date.now() : null),
    };
  };

  const enqueueIo = (fn) => {
    ioChain = ioChain.then(fn).catch((err) => {
      console.error(`[one-ui-worker] IO error (${runId}):`, err?.message || err);
    });
    return ioChain;
  };

  const flushStateNow = (overrideStatus = null, finishedAt = null) => {
    if (finalCommitted) return ioChain;
    if (stateFlushTimer) {
      clearTimeout(stateFlushTimer);
      stateFlushTimer = null;
    }
    dirtyState = false;
    return enqueueIo(async () => {
      if (finalCommitted) return;
      const snap = buildStateSnapshot(overrideStatus, finishedAt);
      if (TERMINAL_RUN_STATUSES.has(snap.status)) return; // Terminal commit only via commitTerminalState
      await writeRunState(runId, snap);
    });
  };

  const scheduleStateFlush = () => {
    if (finalCommitted) return;
    dirtyState = true;
    if (stateFlushTimer) return;
    stateFlushTimer = setTimeout(() => {
      stateFlushTimer = null;
      if (dirtyState && !finalCommitted) void flushStateNow();
    }, 250);
    stateFlushTimer.unref();
  };

  const appendEvent = (ev) => {
    issuedSeq += 1;
    const mySeq = issuedSeq;
    const stamped = { ...ev, seq: mySeq, ts: Date.now() };
    enqueueIo(async () => {
      try {
        if (repairEventTail) await ensureEventsTrailingNewline(runId);
        await appendRunEventLine(runId, stamped);
        repairEventTail = false;
        committedSeq = mySeq;
      } catch (err) {
        repairEventTail = eventLogIncomplete = true;
        throw err;
      }
    });
    if (ev.type === 'question' || ev.type === 'error') {
      void flushStateNow();
    } else if (ev.type !== 'done') {
      scheduleStateFlush();
    }
  };

  const applyControl = (fallbackAction = '') => {
    controlChain = controlChain
      .then(async () => {
        if (finalCommitted) return;
        const ctrl = await readRunControl(runId);
        const action = String(ctrl?.action || fallbackAction || '').trim().toLowerCase();
        if (action === 'delete') {
          if (!run.deleted) {
            run.markDeleted();
            void flushStateNow('stopping');
          }
          return;
        }
        if (action === 'stop' && !run.cancelled && !run.done) {
          run.stop();
          void flushStateNow('stopping');
          return;
        }
      })
      .catch(() => {});
    return controlChain;
  };

  const persistIdempotentMessage = async (content, status, error) => {
    // Check latest control.json before writing so a concurrent delete is strictly honored.
    const ctrl = await readRunControl(runId);
    if (run.deleted || ctrl?.action === 'delete') {
      run.deleted = true;
      return;
    }
    await mutateStoredSession(backend, session.id, (s) => {
      if (run.cliSessionId && !s.cliSessionId) s.cliSessionId = run.cliSessionId;
      const request = spec.userMessageId && s.messages.find((message) => message.id === spec.userMessageId);
      if (request?.dispatchStatus === 'pending') request.dispatchStatus = 'accepted';
      if (!s.messages.some((m) => m?.id === ASSISTANT_MSG_ID)) {
        s.messages.push({
          id: ASSISTANT_MSG_ID,
          role: 'assistant',
          content,
          createdAt: new Date().toISOString(),
          model: backend === 'pi' ? run.effectiveModel : String(model || session.model || '').trim() || undefined,
          effort: backend === 'pi' ? run.effectiveEffort : String(effort || session.effort || '').trim() || undefined,
          selectionVerified: backend === 'pi' && run.effectiveModel ? true : undefined,
          error: status === 'error' ? error : undefined,
          steps: run.steps.length ? [...run.steps] : undefined,
          questions: run.questions.length ? [...run.questions] : undefined,
          durationMs: Math.max(0, Date.now() - run.startedAt),
          status,
        });
      }
    }).catch(() => {});
  };

  const onSignal = () => {
    void applyControl('stop');
  };
  if (!resident) {
    process.on('SIGTERM', onSignal);
    process.on('SIGINT', onSignal);
  }

  try {
    controlWatcher = fssync.watch(paths.dir, (_eventType, filename) => {
      if (!filename || filename === 'control.json') {
        void applyControl();
      }
    });
    controlWatcher.on('error', () => {});
  } catch {}
  controlPoller = setInterval(() => {
    if (!run.done && !finalCommitted) void applyControl();
  }, 500);
  controlPoller.unref();

  // Keep the first token immediate. Coalesce only adjacent text
  // deltas, flushing before tools, replacements, questions and completion.
  let firstDelta = true;
  let lastStatus;
  let batch;
  let batchTimer;
  const flushBatch = () => {
    if (!batch) return;
    clearTimeout(batchTimer);
    appendEvent(batch);
    batch = null;
  };
  run.subscribe(ev => {
    if (ev.type === 'status') {
      if (ev.label === lastStatus) return;
      lastStatus = ev.label;
    }
    if (ev.type !== 'delta' || firstDelta) {
      if (ev.type === 'delta') firstDelta = false;
      flushBatch();
      appendEvent(ev);
      return;
    }
    if (batch) batch.text += ev.text;
    else {
      batch = { ...ev };
      batchTimer = setTimeout(flushBatch, 16);
    }
    if (batch.text.length >= 16384) flushBatch();
  });

  if (resident) resident.claim(run);

  // Check whether stop/delete already arrived before worker claimed the slot
  await applyControl();
  if (run.cancelled || run.done) {
    await persistIdempotentMessage('（已停止生成）', 'cancelled');
    run.finish({ finalText: run.deleted ? '' : '（已停止生成）' });
  } else if (!bin && BACKENDS[backend]?.transport !== 'http') {
    const msg = `本机未安装 ${backend} CLI`;
    await persistIdempotentMessage(`执行失败：${msg}`, 'error', msg);
    run.finish({ finalText: `执行失败：${msg}`, error: msg });
  } else {
    try {
      closeCommands = await listenForCommands(runId, run);
      await executeRunInProcess({
        run,
        bin,
        backend,
        session,
        text,
        attachments,
        model,
        effort,
        prevModel,
        prevEffort,
        agySelection,
        expectResume: Boolean(spec.expectResume),
        hermesSelection: spec.hermesSelection,
        prepared: Boolean(spec.prepared ?? spec.hermesPolicySynced),
        assistantMessageId: ASSISTANT_MSG_ID,
        userMessageId: spec.userMessageId,
        onCliSpawned: (pid) => {
          cliStartTicks = readProcessStartTicks(pid) || '';
          void flushStateNow();
        },
        onCliSessionBound: () => {
          void flushStateNow();
        },
        onDeletedCliSessionId: (cid) => {
          deletedCliSessionId = String(cid || '');
          void flushStateNow();
        },
      });
      await run.exitPromise;
    } catch (err) {
      const errMsg = cleanExecutionError(err?.message) || '任务执行异常';
      await persistIdempotentMessage(`执行失败：${errMsg}`, 'error', errMsg);
      run.finish({ finalText: `执行失败：${errMsg}`, error: errMsg });
    }
  }

  flushBatch();
  if (closeCommands) await closeCommands();
  if (controlWatcher) {
    try {
      controlWatcher.close();
    } catch {}
  }
  if (controlPoller) clearInterval(controlPoller);
  if (stateFlushTimer) {
    clearTimeout(stateFlushTimer);
    stateFlushTimer = null;
  }

  // Wait for any in-flight control handling and event appends before committing immutable terminal state.
  await controlChain;
  await ioChain;

  await withRunLifecycleLock(runId, async () => {
    finalCommitted = true;
    const latest = await readRunState(runId);
    if (latest && TERMINAL_RUN_STATUSES.has(latest.status)) {
      return; // Never regress or overwrite an already committed terminal state.
    }
    const ctrl = await readRunControl(runId);
    if (ctrl?.action === 'delete') run.deleted = true;
    const finalStatus = run.cancelled ? 'cancelled' : run.error ? 'error' : 'done';
    const terminalSnap = buildStateSnapshot(finalStatus, Date.now());
    await writeRunState(runId, terminalSnap);
  });
}

async function markFailed(runId, err, claimToken = '') {
  await withRunLifecycleLock(runId, async () => {
    const prev = await readRunState(runId);
    if (!prev || TERMINAL_RUN_STATUSES.has(prev.status) || prev.workerPid !== process.pid) return;
    if (claimToken && (prev.workerStartTicks !== WORKER_START_TICKS || prev.claimToken !== claimToken)) return;
    await writeRunState(runId, {
      ...prev, status: 'error', error: cleanExecutionError(err?.message) || 'Worker 异常退出',
      updatedAt: new Date().toISOString(), finishedAt: Date.now(),
    });
  });
}

async function serve() {
  const bin = resolveBinary(agent);
  if (!bin) throw new Error('缺少原生 Pi CLI');

  const jobs = new Map();
  let stopping = false;
  const listener = await listenResident(async msg => {
    if (stopping) return 'unavailable';
    if (msg?.action === 'rpc') return respond(msg);
    const id = msg?.runId;
    if (msg?.action !== 'run' || !isValidRunId(id) || !/^[0-9a-f]{16}$/.test(msg.token) || jobs.has(id)) return 'invalid';
    if (jobs.size >= 3) return 'busy';
    return new Promise(resolve => {
      const job = {};
      jobs.set(id, job);
      job.done = runTask(id, {
        bin, token: msg.token,
        recycle: () => shutdown(1),
        claim(run) {
          job.run = run;
          if (stopping) run.stop();
          resolve('ok');
        },
      }).catch(async err => {
        try { await markFailed(id, err, msg.token); }
        catch { console.error('[one-ui-worker] failed to persist terminal state:', id); }
      }).finally(() => {
        jobs.delete(id);
        resolve('rejected');
      });
    });
  });
  const shutdown = async (exitCode = 0) => {
    if (stopping) return;
    stopping = true;
    listener.close();
    for (const job of jobs.values()) job.run?.stop();
    const timer = setTimeout(() => process.exit(1), 8000);
    await Promise.allSettled([...jobs.values()].map(job => job.done));
    await disposeSdkRuntime();
    clearTimeout(timer);
    process.exit(exitCode);
  };
  process.once('SIGTERM', () => void shutdown());
  process.once('SIGINT', () => void shutdown());
  process.on('unhandledRejection', (err) => {
    console.error('[one-ui-worker] unhandledRejection:', err?.message || err);
  });
  process.on('uncaughtException', (err) => {
    console.error('[one-ui-worker] uncaughtException:', err?.message || err);
    if (jobs.size === 0) process.exit(1);
  });
}

const arg = process.argv[2];
if (arg && arg !== '--pi-resident') {
  if (!isValidRunId(arg)) process.exit(2);
  await runTask(arg).then(() => process.exit(0), async err => {
    console.error('[one-ui-worker] fatal error:', err.message);
    await markFailed(arg, err).catch(() => {});
    process.exit(1);
  });
} else {
  await serve().catch(err => {
    console.error('[one-ui-worker] resident startup error:', err.message);
    process.exit(1);
  });
}
