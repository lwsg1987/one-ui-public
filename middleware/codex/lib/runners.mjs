import crypto from 'node:crypto';
import { spawn } from 'node:child_process';
import { mutateStoredSession } from './store.mjs';
import { cleanExecutionError } from './redaction.mjs';
import { upsertQuestionGroup } from './questions.mjs';
import { WORKSPACE_DIR, RunnerError, buildChildEnv } from './backends/common.mjs';
import { BACKENDS, getDriver, getRunTurn, resolveBinary } from './backends/index.mjs';

export { BACKENDS, WORKSPACE_DIR, RunnerError, resolveBinary };
export { checkBackendHealth } from './backends/index.mjs';
export { sanitizeCliToken } from './backends/common.mjs';
export { formatGenericToolStep } from './backends/tools.mjs';
const DEFAULT_RUN_TIMEOUT_MS = 6 * 60 * 60 * 1000;
const parsedRunTimeout = Number(process.env.ONE_UI_RUN_TIMEOUT_MS ?? DEFAULT_RUN_TIMEOUT_MS);
const RUN_TIMEOUT_MS =
  Number.isFinite(parsedRunTimeout) && parsedRunTimeout >= 30_000
    ? parsedRunTimeout
    : DEFAULT_RUN_TIMEOUT_MS;

function formatRunTimeoutLabel(ms) {
  if (ms >= 3_600_000 && ms % 3_600_000 === 0) {
    return `${ms / 3_600_000} 小时`;
  }
  return `${Math.round(ms / 60_000)} 分钟`;
}

const MAX_LINE_BYTES = 4 * 1024 * 1024;
const MAX_TEXT_CHARS = 2 * 1024 * 1024;
const MAX_STEPS = 200;

/* ==================== Native Models ==================== */
const modelsCache = new Map();
const modelsInflight = new Map();

function refreshModelsInBackground(backendId, force = false) {
  const existing = modelsInflight.get(backendId);
  if (existing && (!force || existing.force)) return existing.promise;

  const start = async () => {
    const prev = modelsCache.get(backendId);
    try {
      const data = await getDriver(backendId).fetchModels({ refresh: Boolean(force) });
      modelsCache.set(backendId, { data, expiresAt: Date.now() + 5 * 60_000 });
      return data;
    } catch (err) {
      if (!force && prev?.data) {
        // Back off 15s on background refresh error to avoid retry storms
        modelsCache.set(backendId, { data: prev.data, expiresAt: Date.now() + 15_000 });
        return prev.data;
      }
      throw err;
    }
  };

  const entry = { force: Boolean(force), promise: null };
  const req = (existing ? existing.promise.catch(() => {}).then(start) : start()).finally(() => {
    if (modelsInflight.get(backendId) === entry) {
      modelsInflight.delete(backendId);
    }
  });
  entry.promise = req;
  modelsInflight.set(backendId, entry);
  return req;
}

export async function fetchNativeModels(backendId, force = false) {
  const now = Date.now();
  const hit = modelsCache.get(backendId);
  if (!force && hit) {
    if (hit.expiresAt > now) {
      return hit.data;
    }
    void refreshModelsInBackground(backendId, false).catch(() => {});
    return hit.data;
  }

  return refreshModelsInBackground(backendId, Boolean(force));
}

/* ==================== Native Usage / Quota ==================== */
function notifyRunSettled() {} // observed by the API via state.json
function notifyDeletedRunCliId() {} // persisted by the caller
function signalProcessGroup(pid, sig) {
  if (!pid || !Number.isInteger(pid)) return;
  try {
    process.kill(-pid, sig);
  } catch {
    try {
      process.kill(pid, sig);
    } catch {}
  }
}

export class ActiveRun {
  constructor(backend, sid) {
    this.backend = backend;
    this.sid = sid;
    this.key = `${backend}:${sid}`;
    this.title = '';
    this.model = '';
    this.text = '';
    this.steps = [];
    this.questions = [];
    this.controlHandler = null;
    this.stopHandler = null;
    this.statusLabel = '正在启动…';
    this.done = false;
    this.stopping = false;
    this.cancelled = false;
    this.timedOut = false;
    this.error = '';
    this.proc = null;
    this.procPid = null;
    this.killTimer = null;
    this.timeoutTimer = null;
    this.subscribers = new Set();
    this.startedAt = Date.now();
    this.updatedAt = new Date(this.startedAt).toISOString();
    this.deleted = false;
    this.cliSessionId = '';
    this.pendingCliSessionId = '';
    this.persistedCliSessionId = '';
    this._resolveExit = null;
    this.exitPromise = new Promise((resolve) => {
      this._resolveExit = resolve;
    });
  }

  snapshot() {
    return {
      type: 'snapshot',
      backend: this.backend,
      sessionId: this.sid,
      text: this.text,
      label: this.statusLabel,
      steps: [...this.steps],
      questions: [...this.questions],
      running: !this.done,
      done: this.done,
      error: this.error,
    };
  }

  setControlHandler(fn) {
    this.controlHandler = typeof fn === 'function' ? fn : null;
  }

  setStopHandler(fn) {
    this.stopHandler = fn;
  }

  async sendControl(cmd) {
    if (this.done || this.stopping || this.cancelled || !this.controlHandler) return false;
    try {
      return (await this.controlHandler(cmd)) === true;
    } catch {
      return false;
    }
  }

  addQuestion(group) {
    if (!group || this.done) return null;
    const saved = upsertQuestionGroup(this.questions, group);
    if (!saved) return null;
    this.updatedAt = new Date().toISOString();
    this.broadcast({
      type: 'question',
      backend: this.backend,
      sessionId: this.sid,
      question: saved,
    });
    return saved;
  }

  subscribe(fn) {
    this.subscribers.add(fn);
    return () => this.subscribers.delete(fn);
  }

  broadcast(ev) {
    for (const fn of [...this.subscribers]) {
      try {
        fn(ev);
      } catch {
        this.subscribers.delete(fn);
      }
    }
  }

  setStatus(label) {
    if (!label || this.done) return;
    this.statusLabel = label;
    this.updatedAt = new Date().toISOString();
    this.broadcast({
      type: 'status',
      backend: this.backend,
      sessionId: this.sid,
      running: true,
      label,
    });
  }

  addStep(step) {
    if (!step || !step.title || this.done) return;
    this.updatedAt = new Date().toISOString();
    if (step.key) {
      const idx = this.steps.findIndex((s) => s.key === step.key);
      if (idx >= 0) {
        const prev = this.steps[idx];
        const merged = {
          ...prev,
          ...step,
          detail: step.detail || prev.detail || '',
        };
        if (
          prev.title === merged.title &&
          (prev.detail || '') === (merged.detail || '') &&
          prev.status === merged.status &&
          prev.durationMs === merged.durationMs
        ) {
          return;
        }
        this.steps[idx] = merged;
        this.broadcast({
          type: 'tool',
          backend: this.backend,
          sessionId: this.sid,
          step: merged,
          event: merged,
        });
        return;
      }
    }
    if (this.steps.length >= MAX_STEPS) return;
    const last = this.steps.at(-1);
    if (last && !step.key && last.title === step.title && (last.detail || '') === (step.detail || '')) return;
    this.steps.push(step);
    this.broadcast({
      type: 'tool',
      backend: this.backend,
      sessionId: this.sid,
      step,
      event: step,
    });
  }

  broadcastText(type, text) {
    const limit = 64 * 1024;
    for (let offset = 0; offset < text.length || offset === 0;) {
      let end = Math.min(offset + limit, text.length);
      const last = text.charCodeAt(end - 1);
      if (end < text.length && last >= 0xd800 && last <= 0xdbff) end--;
      this.broadcast({ type: offset ? 'delta' : type, backend: this.backend,
        sessionId: this.sid, text: text.slice(offset, end) });
      if (end === text.length) break;
      offset = end;
    }
  }

  appendDelta(chunk) {
    if (!chunk || this.done || this.stopping) return;
    const s = String(chunk);
    if (this.text.length + s.length > MAX_TEXT_CHARS) {
      this.stopWithError('单轮输出超过 2MB 安全上限，已中止任务');
      return;
    }
    this.text += s;
    this.updatedAt = new Date().toISOString();
    this.broadcastText('delta', s);
  }

  replaceText(text) {
    if (this.done || this.stopping) return;
    if (text.length > MAX_TEXT_CHARS) {
      this.stopWithError('单轮输出超过 2MB 安全上限，已中止任务');
      return;
    }
    this.text = text;
    this.updatedAt = new Date().toISOString();
    this.broadcastText('text_replace', text);
  }

  terminateGroup() {
    if (this.stopHandler) return this.stopHandler();
    const pid = this.procPid;
    if (!pid) return;
    // Never reset an already-armed SIGKILL escalation timer on repeated stop calls.
    if (this.killTimer) return;
    signalProcessGroup(pid, 'SIGTERM');
    this.killTimer = setTimeout(() => {
      signalProcessGroup(pid, 'SIGKILL');
    }, 3000);
    this.killTimer.unref();
  }

  stop() {
    if (this.done) return;
    this.cancelled = true;
    this.stopping = true;
    this.setStatus('正在停止…');
    this.terminateGroup();
  }

  markDeleted() {
    this.deleted = true;
    this.stop();
  }

  stopWithError(reason) {
    if (this.done || this.stopping) return;
    this.stopping = true;
    this.error = reason;
    this.terminateGroup();
  }

  clearTimers() {
    if (this.killTimer) {
      clearTimeout(this.killTimer);
      this.killTimer = null;
    }
    if (this.timeoutTimer) {
      clearTimeout(this.timeoutTimer);
      this.timeoutTimer = null;
    }
  }

  finish({ finalText = '', error = '', usage = undefined } = {}) {
    if (this.done) return;
    this.done = true;
    this.clearTimers();
    const replaceLargeText = finalText && finalText !== this.text && finalText.length > 64 * 1024;
    if (finalText) this.text = finalText;
    if (replaceLargeText) this.broadcastText('text_replace', this.text);
    this.error = error || this.error || '';
    if (this.error) {
      this.broadcast({
        type: 'error',
        backend: this.backend,
        sessionId: this.sid,
        running: false,
        message: this.error,
      });
    }
    this.broadcast({
      type: 'done',
      backend: this.backend,
      sessionId: this.sid,
      ...(this.text.length <= 64 * 1024 && { finalText: this.text }),
      error: this.error,
      status: this.cancelled ? 'cancelled' : this.error ? 'error' : 'done',
      usage,
    });
    this.subscribers.clear();
    this._resolveExit?.();
    notifyRunSettled(this.backend, this.sid);
  }
}

export async function executeRunInProcess({
  run,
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
  hermesSelection,
  expectResume = false,
  profile = null,
  prepared = false,
  assistantMessageId = '',
  userMessageId = '',
  onCliSpawned = null,
  onCliSessionBound = null,
  onDeletedCliSessionId = null,
}) {
  const cwd = session.cwd || WORKSPACE_DIR;
  const driver = getDriver(backend);
  const turn = driver.createTurn?.() ?? {};
  let newCliSessionId = session.cliSessionId || '';
  run.title = String(session.title || '新对话');
  run.model = String(model || session.model || '');
  run.cliSessionId = newCliSessionId;
  run.pendingCliSessionId = '';
  run.persistedCliSessionId = newCliSessionId;

  const bindCliSessionId = (rawId) => {
    const cid = String(rawId || '').trim();
    if (!cid) return;
    newCliSessionId = cid;
    run.cliSessionId = cid;
    if (typeof onCliSessionBound === 'function') {
      try {
        onCliSessionBound(cid);
      } catch {}
    }
    if (run.deleted) {
      notifyDeletedRunCliId(backend, cid);
      if (typeof onDeletedCliSessionId === 'function') {
        try {
          onDeletedCliSessionId(cid);
        } catch {}
      }
      return;
    }
    if (cid === run.persistedCliSessionId || cid === run.pendingCliSessionId) return;
    run.pendingCliSessionId = cid;
    notifyRunSettled(backend, session.id);
    void mutateStoredSession(backend, session.id, (s) => {
      driver.bindSession(s, { session, cliSessionId: cid });
    })
      .then((updated) => {
        if (run.pendingCliSessionId === cid) run.pendingCliSessionId = '';
        if (updated) {
          run.persistedCliSessionId = cid;
          notifyRunSettled(backend, session.id);
        } else if (run.deleted) {
          notifyDeletedRunCliId(backend, cid);
          if (typeof onDeletedCliSessionId === 'function') {
            try {
              onDeletedCliSessionId(cid);
            } catch {}
          }
        }
      })
      .catch((err) => {
        if (run.pendingCliSessionId === cid) run.pendingCliSessionId = '';
        console.warn(`[one-ui] early persist cliSessionId failed (${backend}/${session.id}):`, err?.message || err);
      });
  };

  const context = {
    session, text, attachments, model, effort, prevModel, prevEffort, agySelection, hermesSelection, cwd, profile,
    run, turn, expectResume, bindCliSessionId, getModels: () => fetchNativeModels(backend),
  };

  let finalizing = false;
  const finalize = async (exitCode, signal = null, spawnErr = null, overrideCliSessionId = '', overrideStderrLines = []) => {
    if (finalizing) return;
    finalizing = true;
    if (overrideCliSessionId) newCliSessionId = overrideCliSessionId;

    try {
      let finalErr = turn.extensionError || turn.error || run.error || '';
      if (spawnErr) {
        finalErr = `启动 ${BACKENDS[backend].label} 失败：${spawnErr.message}`;
      } else if (run.cancelled && !run.timedOut) {
        finalErr = '';
      } else if (!finalErr && (exitCode !== 0 || signal)) {
        const tail = overrideStderrLines.slice(-4).join(' | ');
        finalErr = tail || `${BACKENDS[backend].label} 异常退出（code=${exitCode}, signal=${signal || 'none'}）`;
      }

      if (!finalErr && !run.cancelled && !turn.completed) {
        finalErr = `${BACKENDS[backend].label} 输出提前结束，未收到完成事件`;
      }
      if (driver.finalizeTurn) {
        finalErr = driver.finalizeTurn({ ...context, cliSessionId: newCliSessionId, error: finalErr });
      }
      if (finalErr) finalErr = cleanExecutionError(finalErr) || '执行未完成';
      const { finalResponse, replayGap, usage: usageInfo } = turn;

      let chosenText = run.text;
      if (finalResponse && (!chosenText || replayGap || finalResponse.length > chosenText.length)) {
        chosenText = finalResponse;
      }
      if (chosenText.length > MAX_TEXT_CHARS) {
        chosenText = `${chosenText.slice(0, MAX_TEXT_CHARS)}\n\n…（输出超过 2MB 安全上限，已截断）`;
      }
      const answerText =
        chosenText ||
        (run.cancelled ? '（已停止生成）' : finalErr ? `执行失败：${finalErr}` : '');

      const msgId = String(assistantMessageId || '').trim() || `msg-${crypto.randomBytes(6).toString('hex')}`;
      const assistantMsg = {
        id: msgId,
        role: 'assistant',
        content: answerText || (run.steps.length || run.questions.length ? (run.steps.length ? '（已完成工具执行）' : '') : ''),
        createdAt: new Date().toISOString(),
        model: backend === 'pi' ? run.effectiveModel : String(model || session.model || '').trim() || undefined,
        effort: backend === 'pi' ? run.effectiveEffort : String(effort || session.effort || '').trim() || undefined,
        ...(backend === 'pi' && {
          selectionVerified: Boolean(run.effectiveModel),
          requestedModel: model || session.model || undefined,
          requestedEffort: effort || session.effort || undefined,
        }),
        steps: run.steps.length ? [...run.steps] : undefined,
        questions: run.questions.length ? [...run.questions] : undefined,
        attachments: turn.attachments?.length ? turn.attachments : undefined,
        usage: usageInfo,
        durationMs: Math.max(0, Date.now() - run.startedAt),
        status: run.cancelled ? 'cancelled' : finalErr ? 'error' : 'ok',
        error: finalErr || undefined,
        errorCode: finalErr ? turn.errorCode || (turn.extensionError ? 'PI_EXTENSION_UI_UNSUPPORTED' : undefined) : undefined,
      };

      if (run.deleted) {
        if (newCliSessionId) {
          notifyDeletedRunCliId(backend, newCliSessionId);
          if (typeof onDeletedCliSessionId === 'function') {
            try {
              onDeletedCliSessionId(newCliSessionId);
            } catch {}
          }
        }
        run.finish({ finalText: '', error: '', usage: usageInfo });
        return;
      }

      try {
        await mutateStoredSession(backend, session.id, (s) => {
          const request = userMessageId && s.messages.find((message) => message.id === userMessageId);
          if (request?.dispatchStatus === 'pending') request.dispatchStatus = 'accepted';
          driver.commitSession(s, {
            session, cliSessionId: newCliSessionId, turn, model, effort, success: !finalErr && !run.cancelled,
          });
          if ((answerText || run.steps.length > 0 || run.questions.length > 0) && !s.messages.some((m) => m?.id === msgId)) {
            s.messages.push(assistantMsg);
          }
        });
      } catch (err) {
        console.error(`[one-ui] persist assistant message failed (${backend}/${session.id}):`, err?.message || err);
        if (!finalErr) finalErr = `回复写入本地会话失败：${err?.message || 'IO 错误'}`;
      }

      run.finish({ finalText: assistantMsg.content, error: finalErr, usage: usageInfo });
    } catch (err) {
      const error = cleanExecutionError(err?.message) || '回复保存失败';
      run.finish({ finalText: run.text || `执行失败：${error}`, error });
    }
  };

  try {
    const runTurn = getRunTurn(driver, context);
    if (typeof runTurn === 'function') {
      run.timeoutTimer = setTimeout(() => {
        run.timedOut = true;
        run.stopWithError(`任务运行超过 ${formatRunTimeoutLabel(RUN_TIMEOUT_MS)}上限，已自动终止`);
      }, RUN_TIMEOUT_MS);
      run.timeoutTimer.unref();
      return await runTurn(context, {
        bin,
        onCliSpawned,
        onFinalize: (code, signal, spawnErr, cid, stderrLines) => finalize(code, signal, spawnErr, cid, stderrLines || []),
      });
    }

    const command = await driver.buildCommand(context);
    if (!run.stopping && !prepared && driver.prepareRun) await driver.prepareRun(context, command);
    const { cmdArgs, envExtras, statusLabel } = command;
    run.statusLabel = statusLabel;

    // Abort cleanly if stop()/deleteSession() happened during async setup
    if (run.cancelled || run.done) {
      await finalize(0);
      return { accepted: true, sessionId: session.id, backend };
    }

    const proc = spawn(bin, cmdArgs, {
      cwd,
      env: buildChildEnv(envExtras),
      detached: true,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    run.proc = proc;
    run.procPid = proc.pid || null;
    if (run.procPid && typeof onCliSpawned === 'function') {
      try {
        onCliSpawned(run.procPid);
      } catch {}
    }
    run.setStatus(run.statusLabel);

    run.timeoutTimer = setTimeout(() => {
      run.timedOut = true;
      run.stopWithError(`任务运行超过 ${formatRunTimeoutLabel(RUN_TIMEOUT_MS)}上限，已自动终止`);
    }, RUN_TIMEOUT_MS);
    run.timeoutTimer.unref();

    const stderrLines = [];
    let stdoutBuf = '';
    let stderrBuf = '';

    const handleLine = (line) => {
      const trimmed = line.trim();
      if (!trimmed) return;
      let ev;
      try {
        ev = JSON.parse(trimmed);
      } catch {
        return;
      }
      if (!ev || typeof ev !== 'object' || Array.isArray(ev)) return;

      try {
        const update = driver.parseEvent(ev, context);
        if (update?.step) run.addStep(update.step);
        if (update?.statusLabel) run.setStatus(update.statusLabel);
      } catch (err) {
        console.warn(`[one-ui] ${backend} stream event parse warning:`, err?.message || err);
      }
    };

    const handleStderrLine = (line) => {
      const t = line.trim();
      if (!t) return;
      if (driver.parseStderr?.(t, context) === false) return;
      if (stderrLines.length < 80) stderrLines.push(t.slice(0, 500));
    };

    proc.stdout.setEncoding('utf8');
    proc.stdout.on('error', () => {});
    proc.stdout.on('data', (chunk) => {
      stdoutBuf += chunk;
      if (stdoutBuf.length > MAX_LINE_BYTES) {
        stdoutBuf = '';
        run.stopWithError('上游单行输出超过 4MB 限制，已中止任务');
        return;
      }
      let idx;
      while ((idx = stdoutBuf.indexOf('\n')) !== -1) {
        const line = stdoutBuf.slice(0, idx);
        stdoutBuf = stdoutBuf.slice(idx + 1);
        handleLine(line);
      }
    });

    proc.stderr.setEncoding('utf8');
    proc.stderr.on('error', () => {});
    proc.stderr.on('data', (chunk) => {
      stderrBuf += chunk;
      if (stderrBuf.length > 256 * 1024) {
        stderrBuf = stderrBuf.slice(-32 * 1024);
      }
      let idx;
      while ((idx = stderrBuf.indexOf('\n')) !== -1) {
        const line = stderrBuf.slice(0, idx);
        stderrBuf = stderrBuf.slice(idx + 1);
        handleStderrLine(line);
      }
    });

    const finalizeStream = async (exitCode, signal = null, spawnErr = null) => {
      if (stdoutBuf.trim()) {
        handleLine(stdoutBuf);
        stdoutBuf = '';
      }
      if (stderrBuf.trim()) {
        handleStderrLine(stderrBuf);
        stderrBuf = '';
      }
      await finalize(exitCode, signal, spawnErr, '', stderrLines);
    };

    proc.on('error', (err) => void finalizeStream(1, null, err));
    proc.on('close', (code, signal) => void finalizeStream(code, signal, null));

    return { accepted: true, sessionId: session.id, backend };
  } catch (err) {
    if (finalizing) return;
    finalizing = true; // A late child exit must not commit a second outcome.
    if (run.procPid && run.proc?.exitCode === null && run.proc.signalCode === null) {
      const exited = new Promise(resolve => run.proc.once('exit', resolve));
      try { run.terminateGroup(); } catch {}
      let timeout;
      try {
        await Promise.race([exited, new Promise(resolve => { timeout = setTimeout(resolve, 3200); })]);
      } finally { clearTimeout(timeout); }
    } else if (run.stopHandler) {
      try { await run.terminateGroup(); } catch {}
    }
    throw err;
  }
}

