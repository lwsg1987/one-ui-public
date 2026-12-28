import { api } from './api.js';
import { setSessionDetailCache, findSessionSummary, getSessionEpoch, invalidateSessionCaches } from './cache.js';
import { backendLabel } from './config.js';
import { toast } from './diagnostics.js';
import { el } from './dom.js';
import { updateComposerAvailability } from './input.js';
import {
  isNearBottom, scrollToBottom, renderMessages, currentStreamMessage, ensureStreamingAssistantMsg,
  renderStreamingSteps, renderStreamingQuestions, updateStreamingAssistant,
} from './messages.js';
import { renderModels } from './models.js';
import { markAgentSessionRunning, notifyAgentCompleted } from './notify.js';
import { loadQuota } from './quota.js';
import { syncSessionItemStates, renderSessions, loadSessions } from './sidebar.js';
import { state } from './state.js';
import { markSessionRead } from './read-state.js';
import { rememberBackendDefaults } from './storage.js';
import { clearRunningTask } from './tasks.js';
import { sessionCacheKey } from './utils.js';

let onSessionIdleHandler = null;
let onMessageReceipts = null;

export function setMessageReceiptHandler(handler) {
  onMessageReceipts = handler;
}
let queueRecovery = null;
let recoveryTimer;
let recovering;
const retryDelays = [800, 1500, 2200, 3000, 3500, 4000];

function sameRun(backend, sid, navToken, runToken) {
  return backend === state.backend && sid === state.current?.id &&
    navToken === state.navToken && runToken === state.runToken;
}

function scheduleRecovery(backend, sid, navToken, runToken) {
  if (!sameRun(backend, sid, navToken, runToken) || state.source) return;
  clearTimeout(recoveryTimer);
  const delay = retryDelays[state.sseRetryCount++];
  // The run may still be active on the server. Do not mark it finished or drain the queue.
  setRunning(true, delay ? '连接恢复中…' : '连接中断，状态未知');
  setReconnectVisible(true);
  el.reconnect.textContent = '重新同步';
  if (delay) recoveryTimer = setTimeout(() => {
    if (sameRun(backend, sid, navToken, runToken) && !state.source) void retryConnection();
  }, delay);
}

export async function retryConnection() {
  if (recovering || !state.current) return;
  clearTimeout(recoveryTimer);
  const args = [state.backend, state.current.id, state.navToken, state.runToken];
  const request = new AbortController();
  recovering = request;
  el.reconnect.disabled = true;
  try {
    const result = await syncSessionState(...args, true, { recovery: request });
    if (recovering !== request || !sameRun(...args)) return;
    if (!result && !state.source) scheduleRecovery(...args);
    else setReconnectVisible(false);
  } finally {
    if (recovering === request) {
      recovering = null;
      el.reconnect.disabled = false;
    }
  }
}

export function setOnSessionIdle(handler) {
  onSessionIdleHandler = typeof handler === 'function' ? handler : null;
}

export function pauseQueueAutoDrain(key) {
  state.awaitingQueueCompletion.delete(key);
  state.pendingAutoDrainSessions.delete(key);
}

export async function recoverQueuedSession() {
  const { backend, current, navToken, runToken } = state;
  if (recovering || state.connectionLost || !current || state.navigating || state.sending || state.stopping) return;
  const key = sessionCacheKey(backend, current.id);
  if (state.manualStopBySession.has(key) ||
      !(state.awaitingQueueCompletion.has(key) || (state.running && state.pendingAutoDrainSessions.has(key)))) return;
  if (queueRecovery?.navToken === navToken && queueRecovery.runToken === runToken) return;

  const recovery = { navToken, runToken };
  queueRecovery = recovery;
  try {
    await syncSessionState(backend, current.id, navToken, runToken, true, { background: true });
  } finally {
    if (queueRecovery === recovery) queueRecovery = null;
  }
}

function syncCurrentSessionRunningFlag(running) {
  if (!state.current) return;
  state.current.running = Boolean(running);
  const item = findSessionSummary(state.backend, state.current.id);
  if (item && Boolean(item.running) !== Boolean(running)) {
    item.running = Boolean(running);
    renderSessions();
  }
}

export function setReconnectVisible(visible) {
  state.connectionLost = Boolean(visible);
  el.reconnect.classList.toggle('hidden', !state.connectionLost);
}

export function setRunning(running, label = '', renderCard = true) {
  const shouldScroll = renderCard && isNearBottom();
  state.running = Boolean(running);
  state.runningLabel = state.running ? label : '';
  if (!state.running || state.source) setReconnectVisible(false);
  el.state.classList.toggle('hidden', state.running);
  el.state.classList.remove('error');
  el.state.textContent = state.running ? '' : label || '就绪';
  if (renderCard) {
    if (state.running && state.current) {
      ensureStreamingAssistantMsg();
    } else {
      const msg = currentStreamMessage();
      if (msg && !msg.steps?.length && !msg.questions?.length && !msg.content) {
        state.streamBubbleEl?.closest('.msg')?.remove();
        state.current.messages.pop();
        state.streamMsgRef = state.streamBubbleEl = state.streamQuestionsEl = null;
        el.empty.classList.toggle('hidden', Boolean(state.current.messages.length));
      } else if (msg?.questions?.length) {
        renderStreamingQuestions();
      }
    }
  }
  renderStreamingSteps();
  syncCurrentSessionRunningFlag(state.running);
  updateComposerAvailability();
  if (shouldScroll) scrollToBottom(true);
}

// Buffer only until the matching detail is mounted. A slow or failed preview
// can always fall back to a fresh subscription (which includes a snapshot).
let pendingStream = null;

function sessionEventsUrl(backend, sid) {
  return `/api/${backend}/sessions/${encodeURIComponent(sid)}/events`;
}

export function prepareSessionEvents(backend, sid, navToken, runToken) {
  const source = new EventSource(sessionEventsUrl(backend, sid));
  const pending = { source, backend, sid, navToken, runToken, events: [] };
  pendingStream = pending;
  let bytes = 0;
  source.onerror = () => {
    if (pendingStream === pending) discardPreparedEvents();
  };
  source.onmessage = (event) => {
    if (pendingStream !== pending) return;
    bytes += event.data.length * 2;
    if (pending.events.length >= 256 || bytes > 2_000_000) {
      discardPreparedEvents();
      return;
    }
    pending.events.push(event);
  };
}

export function discardPreparedEvents() {
  pendingStream?.source.close();
  pendingStream = null;
}

export function stopEvents(resetRetries = true) {
  discardPreparedEvents();
  clearTimeout(recoveryTimer);
  recovering?.abort();
  recovering = null;
  el.reconnect.disabled = false;
  if (state.connectionLost) setReconnectVisible(false);
  if (state.stopFallbackTimer) {
    clearTimeout(state.stopFallbackTimer);
    state.stopFallbackTimer = null;
  }
  if (state.source) {
    state.source.close();
    state.source = null;
  }
  if (resetRetries) {
    state.sseRetryCount = 0;
  }
}

export function applySessionMessages(detail) {
  const session = detail.session;
  const sameSession = state.current?.id === session.id && state.current?.backend === session.backend;
  const draft = session.running && sameSession ? currentStreamMessage() : null;
  const lastRequest = session.running ? detail.messages?.findLast(m => m.role === 'user') : null;
  const priorRequest = draft ? state.current.messages.findLast(m => m.role === 'user') : null;
  const advanced = draft && lastRequest?.clientMessageId && priorRequest?.clientMessageId &&
    lastRequest.clientMessageId !== priorRequest.clientMessageId;
  if (advanced) stopEvents();
  const keepDraft = draft && !draft.status && !advanced;
  const messages = [...(detail.messages || [])];
  onMessageReceipts?.(session.backend, session.id, messages);
  if (keepDraft) messages.push(draft);
  state.current = { ...session, messages };
  const nextMap = detail.redactionMap && typeof detail.redactionMap === 'object' ? detail.redactionMap : {};
  state.currentRedactionMap = { ...nextMap };
  setRunning(session.running, keepDraft ? state.runningLabel : '', false);
}

export async function syncSessionState(
  backend,
  sid,
  navToken,
  runToken,
  reconnectIfRunning = false,
  options = {}
) {
  if (
    navToken !== state.navToken ||
    runToken !== state.runToken ||
    state.backend !== backend ||
    state.current?.id !== sid
  ) {
    return;
  }
  const sessionEpoch = getSessionEpoch(backend, sid);
  try {
    const detail = options.settledDetail ?? await api(`/api/${backend}/sessions/${encodeURIComponent(sid)}`, {
      signal: options.recovery ? AbortSignal.any([options.recovery.signal, AbortSignal.timeout(8000)])
        : AbortSignal.timeout(options.background ? 6000 : 12000),
    });
    if (
      navToken !== state.navToken ||
      runToken !== state.runToken ||
      state.backend !== backend ||
      state.current?.id !== sid ||
      sessionEpoch !== getSessionEpoch(backend, sid)
    ) {
      return;
    }
    if (!reconnectIfRunning && !state.running && detail.session.running) {
      await new Promise((resolve) => setTimeout(resolve, 200));
      return syncSessionState(backend, sid, navToken, runToken, true, options);
    }
    setSessionDetailCache(backend, sid, detail);
    applySessionMessages(detail);
    if (backend === 'codex' && !state.current.running) {
      const last = state.current.messages.at(-1);
      if (['error', 'cancelled'].includes(last?.status) && last.model === el.model.value && state.current.model) {
        renderModels(state.current.model, state.current.effort);
        rememberBackendDefaults(backend, { model: el.model.value, effort: el.effort.value });
      }
    }
    el.title.textContent = state.current.title || '新对话';
    renderMessages(false);
    markSessionRead(backend, state.current);
    syncSessionItemStates();
    void loadQuota(false, backend);
    if (reconnectIfRunning && state.current.running && !state.source) {
      connectEvents(navToken, runToken);
    }
    const key = sessionCacheKey(backend, sid);
    if (!detail.session.running) {
      const wasTracked = state.prevRunningTaskMap.has(key);
      clearRunningTask(backend, sid);
      stopEvents();
      const lastMessage = detail.messages?.at(-1);
      if (wasTracked && lastMessage?.role === 'assistant' && lastMessage.status !== 'cancelled' &&
          !state.manualStopBySession.has(key)) {
        notifyAgentCompleted({ key });
      }
      if (state.manualStopBySession.has(key) || ['error', 'cancelled'].includes(lastMessage?.status)) {
        pauseQueueAutoDrain(key);
      } else if (lastMessage?.role === 'assistant' && state.awaitingQueueCompletion.delete(key)) {
        state.pendingAutoDrainSessions.add(key);
      }
      onSessionIdleHandler?.(backend, sid);
    }
    void loadSessions(backend).catch(() => {});
    return detail;
  } catch (err) {
    if (options.recovery) return;
    if (reconnectIfRunning && !state.source && state.running && sameRun(backend, sid, navToken, runToken)) {
      scheduleRecovery(backend, sid, navToken, runToken);
      return;
    }
    if (!options.background && navToken === state.navToken && runToken === state.runToken) {
      toast(`同步会话失败：${err.message}`, 'error');
      if (state.awaitingQueueCompletion.has(sessionCacheKey(backend, sid))) {
        setTimeout(() => {
          if (navToken === state.navToken && runToken === state.runToken) void recoverQueuedSession();
        }, 500);
      }
    }
  }
}

function finishSessionRun(backend, sid) {
  invalidateSessionCaches(backend, sid);
  clearRunningTask(backend, sid);
}

function applyEvent(ev, navToken, runToken) {
  if (navToken !== state.navToken || runToken !== state.runToken) return;
  if (!state.current) return;
  if (ev.sessionId && ev.sessionId !== state.current.id) return;

  const backend = state.backend;
  const sid = state.current.id;

  if (ev.type === 'connected') {
    state.wsReady = true;
    if (state.wsReadyResolve) {
      state.wsReadyResolve(true);
      state.wsReadyResolve = null;
    }
    return;
  }

  if (ev.type === 'snapshot') {
    const key = sessionCacheKey(backend, sid);
    const wasCancelled = state.manualStopBySession.has(key) || ev.label === '正在停止…' || /^正在停止/.test(state.runningLabel);
    if (ev.running && !ev.done) {
      markAgentSessionRunning(key, { force: true });
    }
    if (ev.running || ev.text || ev.steps?.length || ev.questions?.length || currentStreamMessage()) {
      const shouldScroll = isNearBottom();
      const msg = ensureStreamingAssistantMsg();
      if (Array.isArray(ev.steps)) msg.steps = [...ev.steps];
      if (Array.isArray(ev.questions)) msg.questions = [...ev.questions];
      if (typeof ev.text === 'string') updateStreamingAssistant(ev.text, true, true);
      if (ev.questions?.length) renderStreamingQuestions();
      if (ev.done) msg.status = ev.error ? 'error' : wasCancelled ? 'cancelled' : 'ok';
      if (shouldScroll) scrollToBottom(true);
    }
    setRunning(Boolean(ev.running), ev.running ? ev.label || '' : ev.error ? '出错' : '');
    if (ev.error) {
      toast(ev.error, 'error');
    }
    if (ev.done) {
      state.manualStopBySession.delete(key);
      finishSessionRun(backend, sid);
      if (wasCancelled || ev.error) pauseQueueAutoDrain(key);
      if (!wasCancelled) notifyAgentCompleted({ key });
      stopEvents();
      void syncSessionState(backend, sid, navToken, runToken);
    }
    return;
  }

  if (ev.type === 'status') {
    if (ev.running) markAgentSessionRunning(sessionCacheKey(backend, sid), { force: true });
    setRunning(Boolean(ev.running), ev.label || '');
    return;
  }

  if (ev.type === 'notice') {
    if (state.running && ev.label) setRunning(true, ev.label);
    return;
  }

  if (ev.type === 'text_replace' && typeof ev.text === 'string') {
    markAgentSessionRunning(sessionCacheKey(backend, sid), { force: true });
    if (!state.running || state.runningLabel !== '正在生成回复…') setRunning(true, '正在生成回复…');
    updateStreamingAssistant(ev.text, true);
    return;
  }

  if (ev.type === 'delta') {
    markAgentSessionRunning(sessionCacheKey(backend, sid), { force: true });
    if (!state.running || state.runningLabel !== '正在生成回复…') setRunning(true, '正在生成回复…');
    updateStreamingAssistant(ev.text, false);
    return;
  }

  if (ev.type === 'tool') {
    markAgentSessionRunning(sessionCacheKey(backend, sid), { force: true });
    const step = ev.step || {
      kind: 'tool',
      title: ev.event?.name || ev.event?.tool || ev.event?.label || '工具调用',
      detail: '',
    };
    const shouldScroll = isNearBottom();
    const msg = ensureStreamingAssistantMsg();
    if (step.title) {
      if (step.key) {
        const idx = msg.steps.findIndex((s) => s.key === step.key);
        if (idx >= 0) {
          msg.steps[idx] = { ...msg.steps[idx], ...step, detail: step.detail || msg.steps[idx].detail || '' };
        } else {
          msg.steps.push(step);
        }
      } else {
        const last = msg.steps.at(-1);
        if (last?.title !== step.title || (last.detail || '') !== (step.detail || '')) {
          msg.steps.push(step);
        }
      }
    }
    const nextLabel = step.status === 'done'
      ? `${backendLabel(state.backend)} 正在思考…`
      : (step.statusLabel || (step.kind === 'tool' ? `调用工具：${step.title}` : step.title));
    setRunning(true, nextLabel);
    if (shouldScroll) scrollToBottom(true);
    return;
  }

  if (ev.type === 'question' && ev.question) {
    markAgentSessionRunning(sessionCacheKey(backend, sid), { force: true });
    const shouldScroll = isNearBottom();
    const msg = ensureStreamingAssistantMsg();
    if (!Array.isArray(msg.questions)) msg.questions = [];
    const idx = msg.questions.findIndex((q) => q?.id === ev.question.id);
    if (idx >= 0) msg.questions[idx] = ev.question;
    else msg.questions.push(ev.question);
    renderStreamingQuestions();
    if (ev.question.status === 'pending' && ev.question.mode === 'request') {
      setRunning(true, '等待你选择回复…');
    }
    if (shouldScroll) scrollToBottom(true);
    return;
  }

  if (ev.type === 'assistant_message' && ev.message) {
    updateStreamingAssistant(ev.message.content || '', true);
    return;
  }

  if (ev.type === 'error') {
    toast(ev.message || '智能体执行出错', 'error');
    if (ev.running === false) {
      const draft = currentStreamMessage();
      if (draft) draft.status = 'error';
      setRunning(false, '出错');
      el.state.classList.add('error');
    } else {
      setRunning(true, ev.message || '执行出错');
    }
    return;
  }

  if (ev.type === 'idle') {
    const key = sessionCacheKey(backend, sid);
    const wasCancelled = state.manualStopBySession.has(key) || /^正在停止/.test(state.runningLabel);
    state.manualStopBySession.delete(key);
    if (wasCancelled) pauseQueueAutoDrain(key);
    stopEvents();
    setRunning(false);
    finishSessionRun(backend, sid);
    void syncSessionState(backend, sid, navToken, runToken);
    return;
  }

  if (ev.type === 'done') {
    const key = sessionCacheKey(backend, sid);
    const wasCancelled = state.manualStopBySession.has(key) || /^正在停止/.test(state.runningLabel);
    state.manualStopBySession.delete(key);
    if (wasCancelled || ev.error) pauseQueueAutoDrain(key);
    if (typeof ev.finalText === 'string' && ev.finalText) updateStreamingAssistant(ev.finalText, true);
    const draft = currentStreamMessage();
    if (draft) draft.status = ev.error ? 'error' : wasCancelled ? 'cancelled' : 'ok';
    if (!wasCancelled) notifyAgentCompleted({ key });
    stopEvents();
    setRunning(false, ev.error ? '出错' : '');
    finishSessionRun(backend, sid);
    if (ev.error) el.state.classList.add('error');
    void syncSessionState(backend, sid, navToken, runToken);
  }
}

export function connectEvents(navToken = state.navToken, runToken = state.runToken, resetRetries = false) {
  const backend = state.backend;
  const sid = state.current?.id;
  const prepared = pendingStream && pendingStream.backend === backend && pendingStream.sid === sid &&
    pendingStream.navToken === navToken && pendingStream.runToken === runToken ? pendingStream : null;
  if (prepared) pendingStream = null;
  stopEvents(resetRetries);
  if (!sid) return Promise.resolve(false);
  const source = prepared?.source || new EventSource(sessionEventsUrl(backend, sid));
  state.source = source;

  source.onmessage = (e) => {
    if (state.source !== source) return;
    try {
      const frame = JSON.parse(e.data);
      if (frame.type !== 'connected') state.sseRetryCount = 0;
      applyEvent(frame, navToken, runToken);
    } catch {}
  };

  source.onerror = () => {
    if (state.source !== source) return;
    if (!state.running) {
      source.close();
      state.source = null;
      void recoverQueuedSession();
      return;
    }
    source.close();
    state.source = null;
    scheduleRecovery(backend, sid, navToken, runToken);
  };

  for (const event of prepared?.events || []) {
    if (state.source !== source) break;
    source.onmessage(event);
  }
  return Promise.resolve(true);
}
