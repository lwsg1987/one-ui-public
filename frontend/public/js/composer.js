import { flushPreferences } from './preferences.js';
import { queueOnServer, changeServerQueue, refreshServerQueue } from './server-queue.js';
import { api } from './api.js';
import { invalidateSessionCaches, findSessionSummary, setSessionDetailCache } from './cache.js';
import { findLastUserMessage, mergeRevisionPayload } from './composer_helpers.js';
import { toast } from './diagnostics.js';
import { el } from './dom.js';
import {
  hasComposerDraft, renderPendingAttachments, updateComposerAvailability, autoResizeInput,
} from './input.js';
import {
  renderMessages, currentStreamMessage, renderQueuedBubbles, setQueuedBubbleActionHandler,
} from './messages.js';
import { setQuestionActionHandler } from './questions.js';
import { markAgentSessionRunning } from './notify.js';
import { ensureSingleEmptyNewSession, newChat } from './sessions.js';
import { composerReviewChoice, clearComposerRedactionHint, scheduleComposerRedactionPreview } from './vault.js';
import { isSessionRunningAnywhere, renderSessions, syncSessionItemStates } from './sidebar.js';
import {
  applySessionMessages, retryConnection, setRunning, stopEvents, syncSessionState, connectEvents,
  pauseQueueAutoDrain, setMessageReceiptHandler,
} from './sse.js';
import { state } from './state.js';
import { setSessionDraft, clearSessionDraft, rememberRecentModel, savePendingSend } from './storage.js';
import { esc, sessionCacheKey } from './utils.js';

function currentQueueKey(backend = state.backend, sid = state.current?.id) {
  if (!backend || !sid) return '';
  return sessionCacheKey(backend, sid);
}

function getSessionQueue(backend = state.backend, sid = state.current?.id) {
  const key = currentQueueKey(backend, sid);
  if (!key) return [];
  return state.queuedMessagesBySession.get(key) || [];
}

function setSessionQueue(backend, sid, items) {
  const key = currentQueueKey(backend, sid);
  if (!key) return;
  if (items.length) {
    state.queuedMessagesBySession.set(key, items);
  } else {
    state.queuedMessagesBySession.delete(key);
    pauseQueueAutoDrain(key);
  }
}

function removeQueuedItem(backend, sid, qid) {
  const list = getSessionQueue(backend, sid);
  const next = list.filter((item) => item.id !== qid);
  if (next.length !== list.length) {
    setSessionQueue(backend, sid, next);
    renderQueueBar();
  }
}

function setQueuedItemStatus(backend, sid, qid, status) {
  const list = getSessionQueue(backend, sid);
  let changed = false;
  const next = list.map((item) => {
    if (item.id !== qid) return item;
    changed = true;
    return { ...item, status };
  });
  if (changed) {
    setSessionQueue(backend, sid, next);
    renderQueueBar();
  }
}

function isComposerBusy() {
  return Boolean(
    state.navigating ||
    state.sending ||
    state.stopping ||
    state.uploadingCount > 0 ||
    state.refreshingBackends?.has(state.backend)
  );
}

export function isSendModeMenuOpen() {
  return Boolean(state.sendModeMenuOpen && el.sendModeMenu && !el.sendModeMenu.classList.contains('hidden'));
}

export function setSendModeActive(mode = 'queue') {
  const safe = mode === 'revise' ? 'revise' : 'queue';
  state.sendModeActive = safe;
  if (!el.sendModeMenu) return;
  el.sendModeMenu.querySelectorAll('.send-mode-opt[data-mode]').forEach((btn) => {
    btn.classList.toggle('active', btn.dataset.mode === safe);
  });
}

export function openSendModeMenu() {
  if (!el.sendModeMenu || !state.running || !hasComposerDraft() || isComposerBusy()) return false;
  state.sendModeMenuOpen = true;
  setSendModeActive('queue');
  el.sendModeMenu.classList.remove('hidden');
  return true;
}

export function closeSendModeMenu() {
  state.sendModeMenuOpen = false;
  if (el.sendModeMenu) el.sendModeMenu.classList.add('hidden');
}

export function moveSendModeSelection() {
  if (!isSendModeMenuOpen()) return;
  setSendModeActive(state.sendModeActive === 'queue' ? 'revise' : 'queue');
}

export function syncSendModeMenu() {
  if (state.sendModeMenuOpen && (!state.running || !hasComposerDraft() || isComposerBusy())) {
    closeSendModeMenu();
  }
  renderQueueBar();
  const { backend, current } = state;
  const key = currentQueueKey(backend, current?.id);
  if (key && state.pendingAutoDrainSessions.has(key) && !state.running && !isComposerBusy()) {
    queueMicrotask(() => drainNextQueuedMessage(backend, current.id));
  }
}

function restoreOrQueueDraft(backend, sid, draft, isCurrentSession) {
  const rawText = String(draft?.rawText || '').trim();
  const attachments = Array.isArray(draft?.attachments) ? [...draft.attachments] : [];
  if (!rawText && !attachments.length) return;

  if (isCurrentSession && !hasComposerDraft()) {
    el.input.value = rawText;
    autoResizeInput();
    state.pendingAttachments = attachments;
    renderPendingAttachments();
    setSessionDraft(backend, sid, rawText);
    scheduleComposerRedactionPreview();
    syncSessionItemStates();
    updateComposerAvailability();
    return;
  }

  // Never overwrite a newer draft or lose a draft after switching sessions: preserve it in that session's queue.
  const list = getSessionQueue(backend, sid);
  setSessionQueue(backend, sid, [
    {
      id: `q-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
      text: rawText || '请查看我上传的附件。',
      rawText,
      attachments,
      model: draft?.model || el.model.value,
      effort: draft?.effort || el.effort.value,
      status: 'draft',
    },
    ...list,
  ]);
  renderQueueBar();
}

function handleQueuedBubbleAction(action, qid, editedValue = '') {
  const backend = state.backend;
  const sid = state.current?.id;
  if (!backend || !sid || !qid) return;
  const list = [...getSessionQueue(backend, sid)];
  const idx = list.findIndex((item) => item.id === qid);
  if (idx < 0 || list[idx].status === 'sending') return;

  const target = list[idx];
  if (target.status === 'saving') return;
  if (target.queueRequest && action === 'send') {
    void queueOnServer(backend, sid, target);
    return;
  }
  if ((target.serverQueued || (target.queueRequest && action === 'remove')) && action !== 'draft-edit') {
    void changeServerQueue(backend, sid, target, action, editedValue);
    return;
  }

  if (action === 'remove') {
    const [removed] = list.splice(idx, 1);
    savePendingSend(removed.clientMessageId || removed.id);
    setSessionQueue(backend, sid, list);
    renderQueueBar();
    drainNextQueuedMessage(backend, sid);
    return;
  }

  if (action === 'restore-protection') {
    const next = list.map(item => item.id === qid ? { ...item, reviewExceptions: undefined } : item);
    setSessionQueue(backend, sid, next);
    renderQueueBar();
    return;
  }

  if (action === 'edit') {
    if (list[idx].status === 'unconfirmed') {
      toast('请先用原内容核对送达状态', 'info');
      return;
    }
    const next = list.map((item) => {
      if (item.id === qid) {
        return { ...item, editing: true, draftText: item.draftText ?? item.rawText ?? item.text ?? '' };
      }
      const { draftText, ...rest } = item;
      return { ...rest, editing: false };
    });
    setSessionQueue(backend, sid, next);
    renderQueueBar(true);
    return;
  }

  if (action === 'draft-edit') {
    const next = list.map((item) =>
      item.id === qid && item.editing
        ? { ...item, draftText: String(editedValue ?? '') }
        : item
    );
    setSessionQueue(backend, sid, next);
    return;
  }

  if (action === 'cancel-edit') {
    const next = list.map((item) => {
      if (item.id !== qid) return item;
      const { draftText, ...rest } = item;
      return { ...rest, editing: false };
    });
    setSessionQueue(backend, sid, next);
    renderQueueBar();
    if (!state.running && !isComposerBusy()) {
      queueMicrotask(() => drainNextQueuedMessage(backend, sid));
    }
    return;
  }

  if (action === 'save-edit') {
    const trimmed = String(editedValue || '').trim();
    const cur = list[idx];
    if (!trimmed && !(cur.attachments && cur.attachments.length)) {
      toast('消息内容不能为空，如需移除请点「取消」', 'error');
      return;
    }
    const next = list.map((item) => {
      if (item.id !== qid) return item;
      const { draftText, ...rest } = item;
      if (trimmed !== item.rawText) {
        delete rest.reviewExceptions;
        delete rest.questionId;
        delete rest.onAccepted;
        delete rest.questionReply;
      }
      return { ...rest, rawText: trimmed, text: trimmed || '请查看我上传的附件。', editing: false };
    });
    setSessionQueue(backend, sid, next);
    renderQueueBar();
    toast('排队消息已更新', 'ok');
    if (!state.running && !isComposerBusy()) {
      queueMicrotask(() => drainNextQueuedMessage(backend, sid));
    }
    return;
  }

  if (action === 'send') {
    if (state.running || isComposerBusy()) return;
    const key = currentQueueKey(backend, sid);
    state.manualStopBySession.delete(key);
    void dispatchQueuedItem(backend, sid, list[idx]);
  }
}

setQueuedBubbleActionHandler(handleQueuedBubbleAction);

const submittingQuestions = new Set();

async function handleQuestionAction({ action, message, group, isLiveRequest, values, text }) {
  const backend = state.backend;
  const sid = state.current?.id;
  if (!backend || !sid || !group) return;

  const secret = group.items?.some(item => item.isSecret);
  if (secret && (!isLiveRequest || group.mode !== 'request' || action !== 'respond')) {
    toast('保密回答只能在原问题等待时提交', 'error');
    return;
  }
  if (action === 'prefill') {
    if (!text) return;
    el.input.value = text;
    autoResizeInput();
    scheduleComposerRedactionPreview();
    setSessionDraft(backend, sid, text);
    el.input.focus();
    toast('已填入输入框', 'info');
    return;
  }

  if (action !== 'respond') return;
  const cleanText = String(text || '').trim();
  if (!cleanText) return;

  // Live blocking/interactive RPC request on app-server: respond directly without ending or queueing the turn.
  if (isLiveRequest && group.mode === 'request') {
    const requestKey = JSON.stringify([backend, sid, group.id]);
    if (submittingQuestions.has(requestKey)) return;
    submittingQuestions.add(requestKey);
    const run = state.runToken;
    try {
      const confirmation = await api(`/api/${backend}/sessions/${encodeURIComponent(sid)}/questions/respond`, {
        method: 'POST',
        body: JSON.stringify({
          messageId: message?.id || '',
          questionId: group.id,
          values,
          text: cleanText,
        }),
      });
      if (!confirmation.dispatchedLive) throw new Error('未确认回答送达');
      if (run !== state.runToken || state.current?.id !== sid || backend !== state.backend) return;
      group.status = 'answered';
      group.answer = { text: secret ? '已提交保密回答' : cleanText, values: secret ? {} : values, answeredAt: new Date().toISOString() };
      renderMessages(false);
      toast(secret ? '已提交保密回答' : `已发送选择：${cleanText.slice(0, 40)}`, 'ok');
    } catch (err) {
      toast(`发送选择失败：${err.message}`, 'error');
    } finally {
      submittingQuestions.delete(requestKey);
    }
    return;
  }

  // Live async question while the agent is still running (e.g. waiting in clock.sleep):
  // deliver immediately via turn/steer so it never deadlocks in the browser queue!
  if (state.running && group.mode === 'async' && (backend === 'codex' || backend === 'pi')) {
    try {
      const confirmation = await api(`/api/${backend}/sessions/${encodeURIComponent(sid)}/steer`, {
        method: 'POST',
        body: JSON.stringify({
          questionId: group.id,
          values,
          text: cleanText,
        }),
      });
      if (!confirmation.steered) throw new Error('未确认插话送达');
      group.status = 'answered';
      group.answer = { text: cleanText, values, answeredAt: new Date().toISOString() };
      renderMessages(false);
      toast(`已实时发送选择：${cleanText.slice(0, 40)}`, 'ok');
      return;
    } catch (err) {
      // Transport failures are ambiguous. Never automatically replay the user's command.
      toast(`未确认实时回复，请刷新核对：${err.message}`, 'error');
      return;
    }
  }

  // History-only answers should follow the accepted send.
  const questionReply = { mode: 'history', messageId: message?.id || '', questionId: group.id, values, text: cleanText };
  const markAnswered = () => {
    group.status = 'answered';
    group.answer = { text: cleanText, values, answeredAt: new Date().toISOString() };
    if (state.backend === backend && state.current?.id === sid) renderMessages(false);
    saveHistoryAnswer(backend, sid, questionReply);
  };

  if (state.running || isComposerBusy()) {
    if (getSessionQueue(backend, sid).some(item => item.questionId === group.id)) {
      toast('这个问题已有待发送的回答', 'info');
      return;
    }
    const item = {
      id: `q-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
      questionId: group.id,
      onAccepted: markAnswered,
      questionReply,
      text: cleanText,
      rawText: cleanText,
      attachments: [],
      model: el.model.value,
      effort: el.effort.value,
      createdAt: new Date().toISOString(),
      status: 'pending',
      hiddenInChat: false,
    };
    await queueOnServer(backend, sid, item);
    return;
  }

  const sent = await send({ text: cleanText, rawText: cleanText, attachments: [], onAccepted: markAnswered, questionReply });
  if (sent?.status === 'accepted') markAnswered();
}

setQuestionActionHandler(handleQuestionAction);

function saveHistoryAnswer(backend, sid, answer) {
  if (!answer?.messageId) return;
  void api(`/api/${backend}/sessions/${encodeURIComponent(sid)}/questions/respond`, {
    method: 'POST', body: JSON.stringify(answer),
  }).catch(() => {});
}

function finishQueuedSend(backend, sid, item) {
  removeQueuedItem(backend, sid, item.id);
  savePendingSend(item.clientMessageId || item.id);
  if (item.onAccepted) item.onAccepted();
  else saveHistoryAnswer(backend, sid, item.questionReply);
}

setMessageReceiptHandler((backend, sid, messages) => {
  refreshServerQueue(backend, sid);
  const unresolved = getSessionQueue(backend, sid).filter((item) => !item.serverQueued && item.status === 'unconfirmed');
  if (!unresolved.length) return;
  const accepted = new Set(messages.filter((m) => m.dispatchStatus === 'accepted').map((m) => m.clientMessageId));
  for (const item of unresolved) {
    if (accepted.has(item.clientMessageId || item.id)) finishQueuedSend(backend, sid, item);
  }
});

export function renderQueueBar(forceScroll = false) {
  // Queued messages are now displayed inline at the bottom of the chat timeline with a queued badge.
  if (el.queueBar) {
    el.queueBar.classList.add('hidden');
    el.queueBar.innerHTML = '';
  }
  renderQueuedBubbles(forceScroll);
}

async function dispatchQueuedItem(backend, sid, item) {
  if (!item || item.status === 'sending') return;
  if (state.backend !== backend || state.current?.id !== sid || state.running || isComposerBusy()) {
    return;
  }
  const key = currentQueueKey(backend, sid);
  pauseQueueAutoDrain(key);
  setQueuedItemStatus(backend, sid, item.id, 'sending');

  const result = await send({
    text: item.text,
    rawText: item.rawText,
    attachments: item.attachments,
    model: item.model,
    effort: item.effort,
    queueItemId: item.id,
    clientMessageId: item.clientMessageId || item.id,
    reviewExceptions: item.reviewExceptions,
    questionReply: item.questionReply,
    retryOnBusy: true,
  });

  if (result?.status === 'accepted') {
    finishQueuedSend(backend, sid, item);
  } else {
    // Restore queued bubble visibility if sending failed or was blocked
    const list = getSessionQueue(backend, sid).map((it) =>
      it.id === item.id
        ? { ...it, status: result?.status === 'unconfirmed' ? 'unconfirmed' : 'pending', hiddenInChat: false }
        : it
    );
    setSessionQueue(backend, sid, list);
    renderQueueBar();
  }
}

export function enqueueCurrentDraft() {
  if (!state.current?.id || isComposerBusy()) return false;
  const rawText = el.input.value.trim();
  const attachments = [...state.pendingAttachments];
  if (!rawText && !attachments.length) return false;

  const backend = state.backend;
  const sid = state.current.id;
  const text = rawText || '请查看我上传的附件。';
  const item = {
    id: `q-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
    text,
    rawText,
    ...composerReviewChoice(),
    attachments,
    model: el.model.value,
    effort: el.effort.value,
    createdAt: new Date().toISOString(),
    status: 'pending',
    hiddenInChat: false,
  };
  void queueOnServer(backend, sid, item);

  el.input.value = '';
  autoResizeInput();
  clearComposerRedactionHint();
  clearSessionDraft(backend, sid);
  syncSessionItemStates();
  state.pendingAttachments = [];
  renderPendingAttachments();
  closeSendModeMenu();
  renderQueueBar(true);
  updateComposerAvailability();

  return true;
}

export function drainNextQueuedMessage(backend, sid) {
  if (!backend || !sid) return;
  const key = currentQueueKey(backend, sid);
  if (!state.pendingAutoDrainSessions.has(key)) return;
  const [nextItem] = getSessionQueue(backend, sid);
  if (
    !nextItem || nextItem.serverQueued || nextItem.queueRequest || nextItem.status !== 'pending' || nextItem.editing ||
    state.backend !== backend ||
    state.current?.id !== sid ||
    state.running ||
    isComposerBusy() ||
    state.manualStopBySession.has(key)
  ) {
    return;
  }
  void dispatchQueuedItem(backend, sid, nextItem);
}

async function waitForSessionStopped(backend, sid, navToken, maxWaitMs = 12000) {
  const deadline = Date.now() + maxWaitMs;
  let delay = 200;
  while (Date.now() < deadline) {
    if (navToken !== state.navToken || state.backend !== backend || state.current?.id !== sid) {
      return { aborted: true, detail: null };
    }
    const remaining = Math.max(500, deadline - Date.now());
    try {
      const detail = await api(`/api/${backend}/sessions/${encodeURIComponent(sid)}`, {
        signal: AbortSignal.timeout(Math.min(4000, remaining)),
      });
      if (navToken !== state.navToken || state.backend !== backend || state.current?.id !== sid) {
        return { aborted: true, detail: null };
      }
      if (detail?.session && detail.session.running === false) {
        return { aborted: false, detail };
      }
    } catch (err) {
      if (err?.status === 404 || err?.status === 403 || err?.status === 400) {
        return { aborted: false, detail: null, error: err.message };
      }
    }
    await new Promise((resolve) => setTimeout(resolve, delay));
    delay = Math.min(500, delay + 100);
  }
  return { aborted: false, detail: null };
}

export async function reviseAndResend() {
  if (!state.current?.id || !state.running || isComposerBusy()) {
    return;
  }
  const rawText = el.input.value.trim();
  const newAttachments = [...state.pendingAttachments];
  if (!rawText && !newAttachments.length) return;

  const backend = state.backend;
  const sid = state.current.id;
  const key = currentQueueKey(backend, sid);
  const navToken = state.navToken;
  const opToken = ++state.composerOpSeq;
  const model = el.model.value;
  const effort = el.effort.value;
  const prevUserMsg = findLastUserMessage(state.current.messages);
  const merged = mergeRevisionPayload(prevUserMsg, { rawText, attachments: newAttachments });
  const draftBackup = { rawText, attachments: newAttachments, model, effort };
  const review = composerReviewChoice();

  const isCurrentSession = () => (
    navToken === state.navToken &&
    state.backend === backend &&
    state.current?.id === sid
  );

  closeSendModeMenu();
  el.input.value = '';
  autoResizeInput();
  clearComposerRedactionHint();
  clearSessionDraft(backend, sid);
  syncSessionItemStates();
  state.pendingAttachments = [];
  renderPendingAttachments();

  state.sending = true;
  state.stopping = true;
  state.manualStopBySession.add(key);
  pauseQueueAutoDrain(key);
  updateComposerAvailability();
  setRunning(true, '正在中止当前执行并合并重发…');

  let stoppedDetail = null;
  let failedReason = '';
  let aborted = false;
  try {
    invalidateSessionCaches(backend, sid);
    await api(`/api/${backend}/sessions/${encodeURIComponent(sid)}/stop`, {
      method: 'POST',
      body: '{}',
      signal: AbortSignal.timeout(5000),
    });
    if (!isCurrentSession()) {
      aborted = true;
      return;
    }
    stopEvents(true);
    const waited = await waitForSessionStopped(backend, sid, navToken);
    if (waited.aborted || !isCurrentSession()) {
      aborted = true;
      return;
    }
    if (!waited.detail) {
      failedReason = waited.error || '等待旧任务停止超时，请稍后重试';
    } else {
      stoppedDetail = waited.detail;
    }
  } catch (err) {
    if (!isCurrentSession()) {
      aborted = true;
      return;
    }
    failedReason = `中止当前任务失败：${err.message}`;
  } finally {
    if (opToken === state.composerOpSeq) {
      state.stopping = false;
      state.sending = false;
      updateComposerAvailability();
    }
    if (aborted) {
      restoreOrQueueDraft(backend, sid, draftBackup, false);
    }
  }

  if (aborted || !isCurrentSession()) return;

  if (failedReason || !stoppedDetail) {
    state.manualStopBySession.delete(key);
    restoreOrQueueDraft(backend, sid, draftBackup, true);
    toast(failedReason || '未能中止当前任务，已保留输入内容', 'error');
    void syncSessionState(backend, sid, navToken, state.runToken, true);
    return;
  }

  setSessionDetailCache(backend, sid, stoppedDetail);
  applySessionMessages(stoppedDetail);
  renderMessages(false);
  state.manualStopBySession.delete(key);
  toast(prevUserMsg ? '已中止当前任务，正在合并上次消息重发…' : '已中止当前任务，正在发送修正消息…', 'info');

  const sendResult = await send({
    text: merged.text,
    ...review,
    rawText,
    attachments: merged.attachments,
    model,
    effort,
    retryOnBusy: true,
    rollbackDraft: draftBackup,
  });

  if (sendResult?.status === 'blocked' || sendResult?.status === 'aborted') {
    restoreOrQueueDraft(backend, sid, draftBackup, isCurrentSession());
  }
}

export async function confirmSendModeSelection(explicitMode = null) {
  if (isComposerBusy()) return;
  const mode = explicitMode || state.sendModeActive || 'queue';
  closeSendModeMenu();
  if (mode === 'revise') {
    await reviseAndResend();
  } else {
    enqueueCurrentDraft();
  }
}

export async function handleSendTrigger({ fromKeyboard = false } = {}) {
  if (isComposerBusy()) return;
  if (!hasComposerDraft()) return;

  const knownRunning = Boolean(
    state.running ||
    (state.current?.id && isSessionRunningAnywhere(state.backend, state.current.id, state.current))
  );
  if (knownRunning) {
    if (!state.running && state.current?.id) {
      const key = currentQueueKey(state.backend, state.current.id);
      const task = state.prevRunningTaskMap.get(key)
        || (Array.isArray(state.runningTasks) ? state.runningTasks.find((t) => t.backend === state.backend && t.id === state.current.id) : null);
      setRunning(true, task?.statusLabel || '正在执行…');
      if (!state.source) {
        void syncSessionState(state.backend, state.current.id, state.navToken, state.runToken, true);
      }
    }
    if (isSendModeMenuOpen()) {
      if (fromKeyboard) {
        await confirmSendModeSelection();
      } else {
        closeSendModeMenu();
      }
      return;
    }
    openSendModeMenu();
    return;
  }

  closeSendModeMenu();
  await send();
}

export async function send(override = null) {
  const attachmentOwner = state.attachmentDrafts.get(state.attachmentKey);
  const isOverride = Boolean(override && typeof override.text === 'string');
  const rawText = isOverride
    ? String(override.rawText ?? override.text).trim()
    : el.input.value.trim();
  const attachments = isOverride
    ? (Array.isArray(override.attachments) ? [...override.attachments] : [])
    : [...state.pendingAttachments];
  const text = isOverride
    ? (override.text.trim() || '请查看我上传的附件。')
    : (rawText || '请查看我上传的附件。');

  if ((!rawText && !text && !attachments.length) || state.running || isComposerBusy()) {
    return { status: 'blocked' };
  }
  if (!isOverride && !rawText && !attachments.length) {
    return { status: 'blocked' };
  }

  const model = isOverride && override.model ? override.model : el.model.value;
  if (state.backend === 'agy' && (state.agySelectionRequired || state.agyUnavailable?.length) && !model) {
    toast('请先选择可用的 AGY 订阅模型', 'error');
    return { status: 'blocked' };
  }
  const effort = isOverride && override.effort ? override.effort : el.effort.value;
  const queueItemId = override?.queueItemId || '';
  const review = isOverride ? override : composerReviewChoice();
  const clientMessageId = review.clientMessageId ||
    Array.from(globalThis.crypto.getRandomValues(new Uint8Array(16)), (byte) => byte.toString(16).padStart(2, '0')).join('');
  const retryOnBusy = Boolean(override?.retryOnBusy);
  const rollbackDraft = override?.rollbackDraft || null;

  closeSendModeMenu();
  const opToken = ++state.composerOpSeq;
  state.sending = true;
  updateComposerAvailability();
  const navToken = state.navToken;
  const backend = state.backend;
  let keepPending = false;

  try {
    if (!state.current && state.creatingChat && state.creatingChatBackend === backend) {
      await state.creatingChat;
      if (navToken !== state.navToken || backend !== state.backend) return { status: 'aborted' };
    }
    if (!state.current) {
      const created = await newChat(navToken);
      if (!created || navToken !== state.navToken || backend !== state.backend) return { status: 'aborted' };
    }

    const sid = state.current.id;
    if (!isOverride && attachments.length && attachmentOwner !== state.attachmentDrafts.get(state.attachmentKey)) {
      toast('当前会话已改变，请核对附件后再发送', 'error');
      return { status: 'blocked' };
    }
    const key = currentQueueKey(backend, sid);
    const runToken = ++state.runToken;
    state.manualStopBySession.delete(key);
    invalidateSessionCaches(backend, sid);

    savePendingSend(clientMessageId, {
      key, clientMessageId, text, rawText, attachments, model, effort, questionReply: override?.questionReply,
    });
    if (!isOverride) {
      el.input.value = '';
      autoResizeInput();
      clearComposerRedactionHint();
      clearSessionDraft(backend, sid);
      syncSessionItemStates();
      state.pendingAttachments = [];
      renderPendingAttachments();
    }
    if (queueItemId) {
      // Seamlessly promote the inline queued bubble into the real user message without duplicate bubbles.
      const list = getSessionQueue(backend, sid).map((it) =>
        it.id === queueItemId ? { ...it, hiddenInChat: true } : it
      );
      setSessionQueue(backend, sid, list);
    }
    const userMsg = {
      id: `local-${clientMessageId}`,
      clientMessageId,
      role: 'user',
      content: text,
      attachments: attachments.length ? attachments : undefined,
      createdAt: new Date().toISOString(),
    };
    state.current.messages.push(userMsg);
    const summaryItem = findSessionSummary(backend, sid);
    const previousUpdatedAt = summaryItem?.updatedAt;
    if (summaryItem) {
      summaryItem.messageCount = Math.max(Number(summaryItem.messageCount || 0), state.current.messages.length);
      summaryItem.updatedAt = userMsg.createdAt;
    }
    renderMessages(true);
    setRunning(true, '正在发送…');

    try {
      await flushPreferences();
      const payload = { text, attachments, model, effort, clientMessageId, reviewExceptions: review.reviewExceptions };
      const postMessage = (codexSwitch) => api(`/api/${backend}/sessions/${encodeURIComponent(sid)}/messages`, {
        method: 'POST',
        body: JSON.stringify({ ...payload, codexSwitch }),
      });

      const postWithBusyRetry = async (codexSwitch) => {
        const maxAttempts = retryOnBusy ? 8 : 1;
        for (let attempt = 0; attempt < maxAttempts; attempt++) {
          try {
            return await postMessage(codexSwitch);
          } catch (err) {
            const isTransientBusy = err?.code === 'SESSION_BUSY';
            if (!isTransientBusy || attempt >= maxAttempts - 1) throw err;
            await new Promise((resolve) => setTimeout(resolve, Math.min(700, 250 + attempt * 150)));
            if (navToken !== state.navToken || runToken !== state.runToken) {
              const abortErr = new Error('导航已切换');
              abortErr.aborted = true;
              throw abortErr;
            }
          }
        }
        return null;
      };

      let acceptedRes = null;
      try {
        acceptedRes = await postWithBusyRetry();
      } catch (err) {
        if (err?.aborted) return { status: 'aborted' };
        if (backend !== 'codex' || (!err.codexSwitch && err.code !== 'CODEX_UNKNOWN_SOURCE')) throw err;
        if (navToken !== state.navToken || runToken !== state.runToken) return { status: 'aborted' };
        const keepNativeRoute = err.code === 'CODEX_UNKNOWN_SOURCE';
        const message = keepNativeRoute ? err.message + '\n是否沿用原线程设置发送本条消息？' : err.message;
        if (!window.confirm(message)) {
          err.switchCancelled = true;
          throw err;
        }
        if (keepNativeRoute) {
          payload.model = '';
          payload.effort = '';
        }
        acceptedRes = await postWithBusyRetry(err.codexSwitch);
        if (keepNativeRoute) acceptedRes = { ...acceptedRes, keptNativeRoute: true };
      }

      if (acceptedRes?.queued) {
        if (state.backend === backend && state.current?.id === sid) {
          state.current.messages = state.current.messages.filter(m => m.id !== userMsg.id);
          setRunning(false);
          renderMessages(false);
          refreshServerQueue(backend,sid);
          toast('该智能体已有 3 个任务，消息已在服务器排队', 'info');
        }
        return { status:'accepted' };
      }
      if (acceptedRes?.replayed) {
        await syncSessionState(backend, sid, navToken, runToken, true);
        return { status: 'accepted' };
      }
      if (!acceptedRes?.keptNativeRoute) rememberRecentModel(backend, model, effort);
      if (
        acceptedRes?.redaction?.map &&
        navToken === state.navToken &&
        state.backend === backend &&
        state.current?.id === sid
      ) {
        state.currentRedactionMap = {
          ...(state.currentRedactionMap || {}),
          ...acceptedRes.redaction.map,
        };
        if (typeof acceptedRes.redaction.displayText === 'string') {
          userMsg.content = acceptedRes.redaction.displayText;
          renderMessages(true);
        }
      }

      state.prevRunningTaskMap.set(key, { backend, id: sid });
      if (getSessionQueue(backend, sid).some((item) => !item.serverQueued && !item.queueRequest && item.status !== 'sending')) {
        state.awaitingQueueCompletion.add(key);
      }
      markAgentSessionRunning(key, { force: true });
      renderSessions();
      void ensureSingleEmptyNewSession({ preferredBackend: backend });
      if (navToken !== state.navToken || runToken !== state.runToken) return { status: 'accepted' };
      void connectEvents(navToken, runToken, true);
      return { status: 'accepted' };
    } catch (err) {
      if (err?.aborted) return { status: 'aborted' };
      const sameSession = navToken === state.navToken && runToken === state.runToken &&
        state.backend === backend && state.current?.id === sid;
      if (err.code === 'SEND_PENDING' || !err.status || [502, 504].includes(err.status)) {
        const detail = sameSession
          ? await syncSessionState(backend, sid, navToken, runToken, true, { background: true })
          : null;
        const receipt = detail?.messages?.find((message) => message.clientMessageId === clientMessageId);
        if (receipt?.dispatchStatus === 'accepted') return { status: 'accepted' };
        keepPending = true;
        pauseQueueAutoDrain(key);
        if (!queueItemId) {
          setSessionQueue(backend, sid, [{
            id: clientMessageId, clientMessageId, text, rawText, attachments, model, effort,
            status: 'unconfirmed', hiddenInChat: false, onAccepted: override?.onAccepted,
            questionReply: override?.questionReply,
          }, ...getSessionQueue(backend, sid)]);
        }
        if (navToken === state.navToken && runToken === state.runToken) {
          state.current.messages = state.current.messages.filter((message) => message.id !== userMsg.id);
          if (!detail) setRunning(false);
          renderMessages(false);
          toast('尚未确认消息送达，已保留原内容，可从队列重试核对', 'info');
        }
        return { status: 'unconfirmed' };
      }
      if (!sameSession) {
        if (!queueItemId && (!isOverride || rollbackDraft)) {
          restoreOrQueueDraft(backend, sid, rollbackDraft || { rawText, attachments, model, effort }, false);
        }
        return { status: 'aborted' };
      }
      state.current.messages = state.current.messages.filter((m) => m.id !== userMsg.id);
      const isSessionBusy409 = err.code === 'SESSION_BUSY';
      setRunning(isSessionBusy409, isSessionBusy409 ? '正在同步执行状态…' : '');
      const rollbackSummary = findSessionSummary(backend, sid);
      if (rollbackSummary) {
        rollbackSummary.messageCount = state.current.messages.length;
        rollbackSummary.updatedAt = previousUpdatedAt;
      }
      renderMessages(false);
      if (!queueItemId) {
        if (rollbackDraft) {
          restoreOrQueueDraft(backend, sid, rollbackDraft, true);
        } else if (!isOverride) {
          restoreOrQueueDraft(backend, sid, { rawText, attachments, model, effort }, true);
        }
      }
      if (isSessionBusy409) {
        if (queueItemId) state.awaitingQueueCompletion.add(key);
        toast('该会话正在执行中，已同步状态；可再按 Enter 选择排队或修正执行', 'info');
        void syncSessionState(backend, sid, navToken, runToken, true);
        return { status: 'busy' };
      }
      if (!err.switchCancelled) toast(err.message, 'error');
      return { status: 'failed' };
    }
  } finally {
    if (!keepPending) savePendingSend(clientMessageId);
    if (opToken === state.composerOpSeq) {
      state.sending = false;
      updateComposerAvailability();
    }
  }
}

export async function stopCurrent() {
  if (!state.current || !state.running || state.stopping) return;
  closeSendModeMenu();
  const backend = state.backend;
  const sid = state.current.id;
  const key = currentQueueKey(backend, sid);
  const navToken = state.navToken;
  const runToken = state.runToken;
  const opToken = ++state.composerOpSeq;

  state.stopping = true;
  state.manualStopBySession.add(key);
  pauseQueueAutoDrain(key);
  updateComposerAvailability();

  try {
    invalidateSessionCaches(backend, sid);
    await api(`/api/${backend}/sessions/${encodeURIComponent(sid)}/stop`, {
      method: 'POST',
      body: '{}',
      signal: AbortSignal.timeout(5000),
    });
    if (navToken !== state.navToken || runToken !== state.runToken || !state.running) return;
    setRunning(true, '正在停止并保存已生成内容…');
    toast('正在停止智能体执行…', 'info');
    // Keep SSE open so the backend's final persisted message & `done` event arrive cleanly.
    if (state.stopFallbackTimer) clearTimeout(state.stopFallbackTimer);
    state.stopFallbackTimer = setTimeout(() => {
      state.stopFallbackTimer = null;
      if (navToken !== state.navToken || runToken !== state.runToken) return;
      if (state.running) {
        stopEvents(true);
        const draft = currentStreamMessage();
        if (draft) draft.status = 'cancelled';
        state.manualStopBySession.delete(key);
        setRunning(false, '已停止');
        void syncSessionState(backend, sid, navToken, runToken, false);
      }
    }, 3500);
  } catch (err) {
    state.manualStopBySession.delete(key);
    toast(`停止失败：${err.message}`, 'error');
  } finally {
    if (opToken === state.composerOpSeq) {
      state.stopping = false;
      updateComposerAvailability();
    }
  }
}

export async function reconnectCurrent() {
  if (!state.current) return;
  await retryConnection();
}
