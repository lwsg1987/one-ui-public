import { markSessionRead, replyTime } from './read-state.js';
import { api } from './api.js';
import {
  isEmptyNewSession, sessionsListCacheKey, nextResourceSeq, isLatestResourceSeq, getSessionEpoch,
  sessionList, invalidateSessionCaches, getSessionDetailCache, setSessionDetailCache,
  findSessionSummary, isSessionDetailFresh, sessionDetailDigest, fetchSessionDetail,
  prefetchSession,
} from './cache.js';
import { backendLabel } from './config.js';
import { toast } from './diagnostics.js';
import { el } from './dom.js';
import { autoResizeInput, renderPendingAttachments, updateComposerAvailability } from './input.js';
import { currentStreamMessage, renderMessages } from './messages.js';
import { closeMessageSearch } from './modals.js';
import {
  syncModelRefreshState, renderBackendSelect, renderModels, applyModelsPayload,
  resolveBackendDefaults, MODELS_CACHE_TTL_MS, loadModels,
} from './models.js';
import { loadQuota } from './quota.js';
import {
  isSessionRunningAnywhere, isSessionUnread, sidebarSessions, syncSessionItemStates,
  renderSessions, loadSessions, resetSidebarFilters,
} from './sidebar.js';
import {
  setRunning, stopEvents, applySessionMessages, connectEvents, syncSessionState,
  prepareSessionEvents, discardPreparedEvents,
} from './sse.js';
import { getLastCompletedAt } from './notify.js';
import { state, enabledBackendList } from './state.js';
import {
  getRememberedSessionId, rememberLocation,
  forgetRememberedSession, getSessionDraft, setSessionDraft, clearSessionDraft, hasSessionDraft,
} from './storage.js';
import { clearComposerRedactionHint, scheduleComposerRedactionPreview } from './vault.js';
import { parseSessionTimeMs, sessionCacheKey } from './utils.js';

let lastAppliedDraftKey = '';

// Keep only a non-interactive preview. The next SSE snapshot replaces it.
function rememberRunningView() {
  const { current, backend, source } = state;
  const draft = currentStreamMessage();
  if (!source || !current?.running || state.sending || state.stopping ||
      !draft || draft.status || (!draft.content && !draft.steps?.length)) return;
  const { messages, ...session } = current;
  const key = sessionCacheKey(backend, current.id);
  const startedAt = state.prevRunningTaskMap.get(key)?.startedAt;
  // A revalidation started before departure must not evict the newer view.
  state.sessionDetailRequests.delete(key);
  setSessionDetailCache(backend, current.id, {
    session, messages: messages.slice(0, -1), redactionMap: state.currentRedactionMap,
    livePreview: { savedAt: Date.now(), startedAt, message: { ...draft, questions: [] } },
  });
}

function cachedView(backend, id, summary, running) {
  const detail = getSessionDetailCache(backend, id);
  if (!detail) return null;
  if (running && !detail.session.running) return null;
  if (summary && !running && detail.session.running) return null;
  const preview = detail.livePreview;
  if (preview) {
    const key = sessionCacheKey(backend, id);
    const task = state.prevRunningTaskMap.get(key);
    if (!running || Date.now() - preview.savedAt > 120_000 ||
        getLastCompletedAt(key) >= preview.savedAt ||
        (preview.startedAt !== task?.startedAt) ||
        (summary?.messageCount > detail.messages.length)) return null;
  }
  return detail;
}

function persistCurrentComposerDraft() {
  if (!state.backend || !state.current?.id || !el.input) return;
  setSessionDraft(state.backend, state.current.id, el.input.value || '');
  syncSessionItemStates();
}

function restoreSessionComposerDraft(backend, sid) {
  if (!el.input) return;
  const nextKey = backend && sid ? sessionCacheKey(backend, sid) : '';
  const saved = nextKey ? getSessionDraft(backend, sid) : '';
  if (el.input.value !== saved) {
    el.input.value = saved;
    autoResizeInput();
  }
  if (saved.trim()) {
    scheduleComposerRedactionPreview();
  } else {
    clearComposerRedactionHint();
  }
  lastAppliedDraftKey = nextKey;
  renderPendingAttachments();
  updateComposerAvailability();
}

const cleanupRequests = new Set();

function findEmptyNewSession(backend, list) {
  for (const s of Array.isArray(list) ? list : []) {
    if (!s || s.autoArchived) continue;
    if (cleanupRequests.has(sessionCacheKey(backend, s.id))) continue;
    if (isEmptyNewSession(backend, s.id, s)) return s;
  }
  return null;
}

function findAllEmptyNewSessions(preferredBackend = state.backend) {
  const items = [];
  for (const [backend] of enabledBackendList()) {
    for (const session of sessionList(backend, false)) {
      if (!session || session.autoArchived) continue;
      if (cleanupRequests.has(sessionCacheKey(backend, session.id))) continue;
      if (isEmptyNewSession(backend, session.id, session)) {
        items.push({ backend, session });
      }
    }
  }
  items.sort((a, b) => {
    const aCurrent = a.backend === state.backend && a.session.id === state.current?.id ? 1 : 0;
    const bCurrent = b.backend === state.backend && b.session.id === state.current?.id ? 1 : 0;
    if (aCurrent !== bCurrent) return bCurrent - aCurrent;
    const aPref = a.backend === preferredBackend ? 1 : 0;
    const bPref = b.backend === preferredBackend ? 1 : 0;
    if (aPref !== bPref) return bPref - aPref;
    return parseSessionTimeMs(b.session.updatedAt) - parseSessionTimeMs(a.session.updatedAt);
  });
  return items;
}

async function discardEmpty(backend, session) {
  const { id, updatedAt } = session;
  const key = sessionCacheKey(backend, id);
  if (!updatedAt || (session.title && session.title !== '新对话') ||
      cleanupRequests.has(key) || hasSessionDraft(backend, id) || state.attachmentDrafts.has(key) ||
      state.queuedMessagesBySession.get(key)?.length || state.sessionDetailRequests.has(key) ||
      (state.backend === backend && [state.current?.id, state.loadingSessionId].includes(id))) return;
  cleanupRequests.add(key);
  try {
    const result = await api(`/api/${backend}/sessions/${encodeURIComponent(id)}/empty?updatedAt=${encodeURIComponent(updatedAt)}`,
      { method: 'DELETE' });
    if (!result.deleted) {
      await loadSessions(backend, false);
      return;
    }
    forgetRememberedSession(backend, id);
    updateSessionSummary(backend, id);
  } catch {
    // Older servers lack conditional cleanup. Never fall back to unconditional DELETE.
  } finally {
    cleanupRequests.delete(key);
  }
}

export function deleteRedundantEmptySessions(keepBackend = '', keepSid = '') {
  const redundant = findAllEmptyNewSessions(keepBackend || state.backend).filter(({ backend, session }) => {
    if (backend === keepBackend && session.id === keepSid) return false;
    if (backend === state.backend && session.id === state.current?.id) return false;
    return true;
  });
  for (const { backend, session } of redundant) void discardEmpty(backend, session);
}

export async function ensureSingleEmptyNewSession(options = {}) {
  const preferredBackend = options.preferredBackend || state.backend;
  const keepBackend = options.keepBackend || '';
  const keepSid = options.keepSid || '';

  if (state.ensuringEmptyChat) {
    try {
      await state.ensuringEmptyChat;
    } catch {}
    const afterWait = findAllEmptyNewSessions(preferredBackend);
    if (afterWait.length > 0) {
      const keep =
        (keepBackend && keepSid && afterWait.find((item) => item.backend === keepBackend && item.session.id === keepSid)) ||
        afterWait[0];
      deleteRedundantEmptySessions(keep.backend, keep.session.id);
      return keep;
    }
  }

  const existing = findAllEmptyNewSessions(preferredBackend);
  if (existing.length > 0) {
    const keep =
      (keepBackend && keepSid && existing.find((item) => item.backend === keepBackend && item.session.id === keepSid)) ||
      existing[0];
    deleteRedundantEmptySessions(keep.backend, keep.session.id);
    return keep;
  }

  const enabledIds = enabledBackendList().map(([id]) => id);
  const targetBackend = enabledIds.includes(preferredBackend) ? preferredBackend : state.backend;
  const resolved = resolveBackendDefaults(targetBackend);
  const model = targetBackend === state.backend ? (resolved.model || state.defaultModel || el.model.value || '') : (resolved.model || '');
  const effort = targetBackend === state.backend ? (resolved.effort || state.defaultEffort || el.effort.value || '') : (resolved.effort || '');

  const task = (async () => {
    try {
      const r = await api(`/api/${targetBackend}/sessions`, {
        method: 'POST',
        body: JSON.stringify({ model, effort }),
      });
      if (!r?.session?.id) return null;
      const createdSession = {
        ...r.session,
        messageCount: 0,
        source: r.session?.source || targetBackend,
      };
      const latestEmpties = findAllEmptyNewSessions(targetBackend);
      if (latestEmpties.length > 0) {
        // Another flow already created an empty session concurrently; discard this extra one.
        void discardEmpty(targetBackend, createdSession);
        deleteRedundantEmptySessions(latestEmpties[0].backend, latestEmpties[0].session.id);
        return latestEmpties[0];
      }
      updateSessionSummary(targetBackend, createdSession.id, createdSession);
      setSessionDetailCache(targetBackend, createdSession.id, {
        session: createdSession,
        messages: [],
      });
      deleteRedundantEmptySessions(targetBackend, createdSession.id);
      return { backend: targetBackend, session: createdSession };
    } catch {
      return null;
    } finally {
      if (state.ensuringEmptyChat === task) {
        state.ensuringEmptyChat = null;
      }
    }
  })();

  state.ensuringEmptyChat = task;
  return task;
}

function pickBackendSession(backend) {
  const sessions = sessionList(backend, false);
  const savedSid = getRememberedSessionId(backend);
  const unread = sessions.filter((session) => isSessionUnread(backend, session));
  return unread.find((session) => session.id === savedSid) || unread[0] || findEmptyNewSession(backend, sessions);
}

function updateSessionSummary(backend, sid, summary = null, shouldRender = true) {
  invalidateSessionCaches(backend, sid);
  for (const archived of [false, true]) {
    const listKey = sessionsListCacheKey(backend, archived);
    const matchesBucket = Boolean(summary) && Boolean(summary.autoArchived) === archived;
    if (!state.sessionsByBackend.has(listKey) && !(matchesBucket && archived === state.showArchived)) {
      continue;
    }
    const list = sessionList(backend, archived).filter((session) => session.id !== sid);
    if (matchesBucket) list.unshift(summary);
    state.sessionsByBackend.set(listKey, list);
  }
  if (shouldRender) renderSessions();
}

export function applyLoadedSessionDetail(backend, detail, navToken, options = {}) {
  const forceScroll = options.forceScroll !== false;
  const connectIfRunning = options.connectIfRunning !== false;
  const nextKey = detail?.session?.id ? sessionCacheKey(backend, detail.session.id) : '';
  const switchedSession = Boolean(nextKey && (!state.current || nextKey !== lastAppliedDraftKey));
  applySessionMessages(detail);
  if (detail.livePreview && state.current.running && !currentStreamMessage()) {
    state.current.messages.push({ ...detail.livePreview.message });
  }
  rememberLocation(backend, state.current.id);
  el.title.textContent = state.current.title || '新对话';
  const emptySession = isEmptyNewSession(backend, state.current.id, state.current);
  const resolved = emptySession ? resolveBackendDefaults(backend) : null;
  const targetModel = emptySession
    ? (resolved.model || state.defaultModel || state.current.model)
    : (state.current.model || state.defaultModel);
  const targetEffort = emptySession
    ? (resolved.effort || state.defaultEffort || state.current.effort)
    : (state.current.effort || state.defaultEffort);
  if (emptySession) {
    if (targetModel) state.current.model = targetModel;
    if (targetEffort) state.current.effort = targetEffort;
  }
  renderModels(targetModel, targetEffort);
  if (switchedSession) {
    restoreSessionComposerDraft(backend, state.current.id);
  }
  syncSessionItemStates();
  renderMessages(forceScroll);
  markSessionRead(backend, state.current);
  if (connectIfRunning && state.current.running) {
    void connectEvents(navToken, state.runToken, true);
  }
}

function handleBackgroundDetailRevalidate(backend, id, navToken, runToken, reqEpoch, renderedDigest, request) {
  void (request || fetchSessionDetail(backend, id))
    .then((latest) => {
      if (
        navToken !== state.navToken ||
        runToken !== state.runToken ||
        reqEpoch !== getSessionEpoch(backend, id) ||
        backend !== state.backend ||
        state.current?.id !== id ||
        state.sending
      ) {
        return;
      }
      if (sessionDetailDigest(latest) !== renderedDigest) {
        const wasRunning = Boolean(state.current?.running);
        if (wasRunning && !latest.session.running) {
          // A fast open can observe completion before the stream's final event.
          // Reuse normal idle handling for queued sends and completion notices.
          return syncSessionState(backend, id, navToken, runToken, false, { settledDetail: latest });
        }
        applyLoadedSessionDetail(backend, latest, navToken, {
          forceScroll: false,
          connectIfRunning: !wasRunning,
        });
      }
    })
    .catch((err) => {
      if (
        err?.status === 404 &&
        navToken === state.navToken &&
        backend === state.backend &&
        state.current?.id === id
      ) {
        updateSessionSummary(backend, id);
        void loadSessions(backend).catch(() => {});
      }
    });
}

// A different device may have run this chat while it remained open here.
// Revalidate the actual messages before acknowledging a newer list entry.
export function refreshVisibleReply() {
  const { backend, current, navToken, runToken } = state;
  if (document.hidden || !current || state.navigating || state.sending || state.running) return;
  const summary = findSessionSummary(backend, current.id);
  if (!summary || summary.running) return;
  const revisionChanged = summary.contentRevision && summary.contentRevision !== current.contentRevision;
  if (!revisionChanged && (!summary.replyAt || replyTime(summary) <= replyTime(current))) return;
  if (state.sessionDetailRequests.has(sessionCacheKey(backend, current.id))) return;
  handleBackgroundDetailRevalidate(backend, current.id, navToken, runToken, getSessionEpoch(backend, current.id),
    sessionDetailDigest({ session: current, messages: current.messages }));
}

export async function loadSession(id, navToken) {
  const backend = state.backend;
  if (id === state.current?.id && !state.navigating && (!state.running || state.source)) {
    state.loadingSessionId = '';
    syncSessionItemStates();
    return;
  }

  document.querySelector('.session-opening')?.remove();
  navToken ??= ++state.navToken;
  rememberRunningView();
  persistCurrentComposerDraft();
  closeMessageSearch();
  stopEvents();
  const runToken = ++state.runToken;
  const reqEpoch = getSessionEpoch(backend, id);

  const summary = findSessionSummary(backend, id);
  const running = isSessionRunningAnywhere(backend, id, summary);
  const anyCached = cachedView(backend, id, summary, running);
  const fresh = isSessionDetailFresh(backend, id, { forOpen: true });

  // Show cached history while the server reconciles a running or stale session.
  if (anyCached) {
    state.loadingSessionId = '';
    state.navigating = false;
    const renderedDigest = sessionDetailDigest(anyCached);
    applyLoadedSessionDetail(backend, anyCached, navToken);
    updateComposerAvailability();

    if (fresh) {
      return;
    }

    handleBackgroundDetailRevalidate(backend, id, navToken, runToken, reqEpoch, renderedDigest);
    return;
  }

  // Cold miss path: keep sidebar responsive with zero innerHTML rebuild
  state.navigating = true;
  state.loadingSessionId = id;
  el.messages.inert = true;
  el.messages.style.opacity = '0.5';
  el.messages.setAttribute('aria-busy', 'true');
  const notice = document.createElement('div');
  notice.className = 'session-opening';
  notice.setAttribute('role', 'status');
  notice.textContent = '正在打开 ' + (summary?.title || '会话') + '…';
  el.messages.before(notice);
  const skeleton = setTimeout(() => notice.classList.add('waiting'), 150);
  el.state.classList.remove('hidden', 'error');
  el.state.textContent = '切换中…';
  updateComposerAvailability();
  syncSessionItemStates();

  try {
    if (running) prepareSessionEvents(backend, id, navToken, runToken);
    const pending = state.sessionDetailRequests.get(sessionCacheKey(backend, id));
    // Explicit opens record activity and reconcile native history. Keep that
    // request, but use an earlier preview for first paint if it wins.
    const open = fetchSessionDetail(backend, id);
    const preview = pending?.prefetch && pending.epoch === reqEpoch ? pending.promise : null;
    const firstPreview = preview?.then((detail) =>
      running && !detail.session.running ? open : detail, () => open);
    const r = firstPreview ? await Promise.race([open, firstPreview]) : await open;
    if (navToken !== state.navToken || runToken !== state.runToken || backend !== state.backend) return;
    if (reqEpoch !== getSessionEpoch(backend, id)) throw new Error('会话已变更，请重新打开');
    state.loadingSessionId = '';
    state.navigating = false;
    applyLoadedSessionDetail(backend, r, navToken);
    if (preview) {
      handleBackgroundDetailRevalidate(backend, id, navToken, runToken, reqEpoch, sessionDetailDigest(r), open);
    }
  } catch (err) {
    if (navToken !== state.navToken) return;
    if (state.current?.running) {
      void connectEvents(navToken, runToken, true);
    } else {
      if (!state.current) {
        el.title.textContent = '新对话';
        restoreSessionComposerDraft(backend, '');
      }
      setRunning(false, '加载失败');
    }
    el.state.classList.add('error');
    syncSessionItemStates();
    renderMessages(true);
    toast(`加载会话失败：${err.message}`, 'error', {
      label: '重试', action: () => switchBackend(backend, { targetSessionId: id }),
    });
  } finally {
    clearTimeout(skeleton);
    notice.remove();
    if (navToken === state.navToken) {
      discardPreparedEvents();
      state.loadingSessionId = '';
      state.navigating = false;
      updateComposerAvailability();
      syncSessionItemStates();
    }
  }
}

function resolveServerDefaults(modelsPayload) {
  const list = Array.isArray(modelsPayload?.models) ? modelsPayload.models : [];
  const rawModel = typeof modelsPayload?.defaultModel === 'string' ? modelsPayload.defaultModel.trim() : '';
  const model = (rawModel && list.some((m) => m.id === rawModel))
    ? rawModel
    : (list[0]?.id || rawModel || '');
  const effort = typeof modelsPayload?.defaultEffort === 'string' && modelsPayload.defaultEffort.trim()
    ? modelsPayload.defaultEffort.trim()
    : 'high';
  return { model, effort };
}

function applyEmptySessionModelOverride(backend, model, effort) {
  if (!model) return;
  if (state.current && state.backend === backend) {
    state.current.model = model;
    if (effort) state.current.effort = effort;
    const { messages, ...session } = state.current;
    setSessionDetailCache(backend, state.current.id, {
      session,
      messages: Array.isArray(messages) ? messages : [],
      redactionMap: state.currentRedactionMap,
    });
  }
  renderModels(model, effort);
}

export async function newChat(navToken = ++state.navToken, options = {}) {
  const backend = state.backend;
  const silent = Boolean(options?.silent);
  const forceModel = Boolean(options?.forceModel);
  const preferredModel = typeof options?.model === 'string' ? options.model.trim() : '';
  const preferredEffort = typeof options?.effort === 'string' ? options.effort.trim() : '';
  if (state.creatingChat && state.creatingChatBackend === backend) {
    return state.creatingChat;
  }

  if (!silent) persistCurrentComposerDraft();
  resetSidebarFilters();
  const existingEmpty = findEmptyNewSession(backend, sessionList(backend, false));
  if (existingEmpty) {
    deleteRedundantEmptySessions(backend, existingEmpty.id);
    if (state.current?.id === existingEmpty.id && !state.running) {
      el.title.textContent = state.current.title || '新对话';
      if (forceModel && preferredModel) {
        applyEmptySessionModelOverride(backend, preferredModel, preferredEffort);
      }
      renderSessions();
      if (!silent) el.input.focus();
      return state.current;
    }
    renderSessions();
    await loadSession(existingEmpty.id, navToken);
    if (navToken !== state.navToken || backend !== state.backend) return null;
    if (state.current?.id === existingEmpty.id) {
      if (forceModel && preferredModel) {
        applyEmptySessionModelOverride(backend, preferredModel, preferredEffort);
      }
      if (!silent) el.input.focus();
      return state.current;
    }
  }

  rememberRunningView();
  closeMessageSearch();
  stopEvents();
  if (!silent) {
    state.navigating = true;
    updateComposerAvailability();
  }
  state.runToken++;

  const reqModel = (forceModel && preferredModel) ? preferredModel : (preferredModel || state.defaultModel || el.model.value);
  const reqEffort = (forceModel && preferredEffort) ? preferredEffort : (preferredEffort || state.defaultEffort || el.effort.value);

  const task = (async () => {
    try {
      const r = await api(`/api/${backend}/sessions`, {
        method: 'POST',
        body: JSON.stringify({
          model: reqModel,
          effort: reqEffort,
        }),
      });
      if (navToken !== state.navToken || backend !== state.backend) return null;
      const createdSession = {
        ...r.session,
        model: (forceModel && preferredModel) ? preferredModel : (r.session?.model || reqModel),
        effort: (forceModel && preferredEffort) ? preferredEffort : (r.session?.effort || reqEffort),
        messageCount: 0,
        source: r.session?.source || backend,
      };
      const temporaryKey = sessionCacheKey(backend, '');
      const temporary = !state.current && state.attachmentDrafts.get(temporaryKey);
      state.current = { ...createdSession, messages: [] };
      if (temporary) {
        state.attachmentDrafts.delete(temporaryKey);
        state.attachmentDrafts.set(state.attachmentKey, temporary);
      }
      renderPendingAttachments();
      updateSessionSummary(backend, createdSession.id, createdSession, false);
      deleteRedundantEmptySessions(backend, createdSession.id);
      setSessionDetailCache(backend, state.current.id, {
        session: createdSession,
        messages: [],
      });
      rememberLocation(backend, state.current.id);
      if (!silent) {
        restoreSessionComposerDraft(backend, state.current.id);
        renderModels(
          (forceModel && preferredModel) ? preferredModel : (state.current.model || state.defaultModel),
          (forceModel && preferredEffort) ? preferredEffort : (state.current.effort || state.defaultEffort)
        );
      }
      el.title.textContent = state.current.title || '新对话';
      setRunning(false);
      renderSessions();
      if (!silent || el.messages.children.length > 0) renderMessages(true);
      if (!silent) el.input.focus();
      return state.current;
    } catch (err) {
      if (navToken === state.navToken) {
        toast(`新建对话失败：${err.message}`, 'error');
      }
      return null;
    } finally {
      if (state.creatingChat === task) {
        state.creatingChat = null;
        state.creatingChatBackend = '';
      }
      if (!silent && navToken === state.navToken) {
        state.navigating = false;
        updateComposerAvailability();
      }
    }
  })();

  state.creatingChat = task;
  state.creatingChatBackend = backend;
  return task;
}

export async function openNewSessionForBackend(name, options = {}) {
  const useServerDefault = options.useServerDefault === true;
  if (!name || !enabledBackendList().some(([id]) => id === name)) return null;
  if (state.creatingChat && state.creatingChatBackend === name) {
    return state.creatingChat;
  }

  persistCurrentComposerDraft();
  rememberRunningView();
  resetSidebarFilters();

  const navToken = ++state.navToken;
  const switching = name !== state.backend;
  if (switching) {
    state.runToken++;
    closeMessageSearch();
    stopEvents();
    state.backend = name;
    state.current = null;
    renderPendingAttachments();
    renderBackendSelect();
    el.quotaTitle.textContent = `${backendLabel(name)} · 额度`;
    if (!state.quotaByBackend.has(name)) el.quotaBody.textContent = '加载中…';
    void loadQuota(false, name);
  }

  let modelsPayload = state.modelsByBackend.get(name);
  const modelsFresh = modelsPayload && (Date.now() - (state.modelsFetchedAt.get(name) || 0) < MODELS_CACHE_TTL_MS);
  const listCached = state.sessionsByBackend.has(sessionsListCacheKey(name, false));

  try {
    if (modelsPayload) {
      if (switching) applyModelsPayload(name, modelsPayload);
      if (!modelsFresh) void loadModels(name, { preserveSelection: true }).catch(() => {});
    } else {
      state.navigating = true;
      state.loadingSessionId = '';
      if (switching) {
        applyModelsPayload(name, {});
        el.title.textContent = '新对话';
        setRunning(false, '切换中…');
        renderMessages(true);
      }
      updateComposerAvailability();
      syncSessionItemStates();
      modelsPayload = await loadModels(name);
      if (navToken !== state.navToken || state.backend !== name) return null;
    }

    const defaults = useServerDefault
      ? resolveServerDefaults(modelsPayload)
      : resolveBackendDefaults(name, modelsPayload);

    if (defaults.model) {
      renderModels(defaults.model, defaults.effort);
    }

    if (!listCached) {
      state.navigating = true;
      updateComposerAvailability();
      try {
        await loadSessions(name, false);
      } catch (err) {
        if (navToken === state.navToken) toast(`加载会话失败：${err.message}`, 'error');
      }
      if (navToken !== state.navToken || state.backend !== name) return null;
    } else if (switching) {
      void loadSessions(name, false).catch(() => {});
    }

    const created = await newChat(navToken, {
      model: defaults.model,
      effort: defaults.effort,
      forceModel: Boolean(defaults.model),
    });
    if (navToken !== state.navToken || state.backend !== name) return null;

    if (defaults.model) {
      applyEmptySessionModelOverride(name, defaults.model, defaults.effort);
    }
    return created;
  } catch (err) {
    if (navToken === state.navToken) {
      setRunning(false, '切换失败');
      toast(`打开 ${backendLabel(name)} 新会话失败：${err.message}`, 'error');
    }
    return null;
  } finally {
    if (navToken === state.navToken) {
      state.loadingSessionId = '';
      state.navigating = false;
      updateComposerAvailability();
      syncSessionItemStates();
    }
  }
}

export async function renameSession(backend, sid) {
  const session = findSessionSummary(backend, sid);
  const nextTitle = window.prompt(`重命名 ${backendLabel(backend)} 会话：`, session?.title || '新对话');
  if (!nextTitle?.trim()) return;
  try {
    const result = await api(`/api/${backend}/sessions/${encodeURIComponent(sid)}`, {
      method: 'PATCH',
      body: JSON.stringify({ title: nextTitle.trim() }),
    });
    updateSessionSummary(backend, sid, result.session);
    if (backend === state.backend && state.current?.id === sid) {
      state.current.title = result.session.title;
      el.title.textContent = result.session.title;
    }
    toast('已重命名会话', 'ok');
  } catch (err) {
    toast(`重命名失败：${err.message}`, 'error');
  }
}

export async function archiveSession(backend, sid) {
  const session = findSessionSummary(backend, sid);
  if (isSessionRunningAnywhere(backend, sid, session)) {
    toast('会话正在运行，请完成后再归档', 'info');
    return;
  }
  try {
    const result = await api(`/api/${backend}/sessions/${encodeURIComponent(sid)}`, {
      method: 'PATCH',
      body: JSON.stringify({ archived: true }),
    });
    const archivedSession = {
      ...(result.session || session || { id: sid }),
      autoArchived: true,
      archivedAt: result.session?.archivedAt || new Date().toISOString(),
    };
    forgetRememberedSession(backend, sid);
    updateSessionSummary(backend, sid, archivedSession);
    if (backend === state.backend && state.current?.id === sid) {
      stopEvents();
      state.current = null;
      renderPendingAttachments();
      rememberLocation(backend, '');
      el.title.textContent = '新对话';
      setRunning(false);
      renderMessages(true);
      const next = sidebarSessions()[0];
      if (next) await switchBackend(next.backend, { targetSessionId: next.id });
    }
    toast(`已归档「${archivedSession.title || session?.title || sid}」`, 'ok',
      { duration: 8000, label: '撤销', action: () => restoreSession(backend, sid) });
  } catch (err) {
    toast(`归档失败：${err.message}`, 'error');
  }
}

export async function restoreSession(backend, sid) {
  try {
    const result = await api(`/api/${backend}/sessions/${encodeURIComponent(sid)}`, {
      method: 'PATCH',
      body: JSON.stringify({ archived: false }),
    });
    updateSessionSummary(backend, sid, result.session);
    if (backend === state.backend && state.current?.id === sid) state.current.autoArchived = false;
    toast(`已恢复「${result.session.title || sid}」`, 'ok');
  } catch (err) {
    toast(`恢复失败：${err.message}`, 'error');
  }
}

function chooseRemoval(backend, session, sid) {
  const dialog = document.createElement('dialog');
  dialog.className = 'removal-dialog';
  dialog.setAttribute('aria-labelledby', 'removalTitle');
  dialog.innerHTML = `<form method="dialog">
    <h2 id="removalTitle">删除会话？</h2><p></p>
    <small>删除后无法在工作台恢复。${session?.autoArchived ? '' : '也可以归档，稍后再恢复。'}</small>
    <footer><button class="preview-btn" value="cancel" autofocus>取消</button>
      ${session?.autoArchived ? '' : '<button class="preview-btn" value="archive">改为归档</button>'}
      <button class="preview-btn danger" value="delete">确认删除</button></footer>
  </form>`;
  dialog.querySelector('p').textContent = [backendLabel(backend), session?.title || sid,
    Number.isInteger(session?.messageCount) ? session.messageCount + ' 条消息' : ''].filter(Boolean).join(' · ');
  document.body.append(dialog);
  return new Promise(resolve => {
    dialog.onclose = () => { dialog.remove(); resolve(dialog.returnValue); };
    dialog.showModal();
  });
}

export async function removeSession(backend, sid) {
  const session = findSessionSummary(backend, sid);
  const skipConfirm = isEmptyNewSession(backend, sid, session);
  if (!skipConfirm || state.attachmentDrafts.has(sessionCacheKey(backend,sid)) || hasSessionDraft(backend,sid)) {
    const decision = await chooseRemoval(backend, session, sid);
    if (decision === 'archive') return archiveSession(backend, sid);
    if (decision !== 'delete') return;
  }
  try {
    await api(`/api/${backend}/sessions/${encodeURIComponent(sid)}`, { method: 'DELETE' });
    forgetRememberedSession(backend, sid);
    clearSessionDraft(backend, sid);
    state.attachmentDrafts.delete(sessionCacheKey(backend, sid));
    updateSessionSummary(backend, sid);
    const deletingCurrent = backend === state.backend && state.current?.id === sid;
    if (deletingCurrent) {
      stopEvents();
      state.current = null;
      renderPendingAttachments();
      rememberLocation(backend, '');
      el.title.textContent = '新对话';
      setRunning(false);
      renderMessages(true);
    }
    if (!state.showArchived && findAllEmptyNewSessions(state.backend).length === 0) {
      await ensureSingleEmptyNewSession({ preferredBackend: state.backend });
    }
    if (deletingCurrent) {
      const next = sidebarSessions()[0];
      if (next) await switchBackend(next.backend, { targetSessionId: next.id });
    }
    toast('会话已删除', 'ok');
  } catch (err) {
    toast(`删除失败：${err.message}`, 'error');
  }
}

export function warmupOtherBackends() {
  const others = enabledBackendList()
    .map(([id]) => id)
    .filter((id) => id !== state.backend);
  const runWarmup = () => {
    others.forEach((backend, idx) => {
      setTimeout(async () => {
        try {
          if (!state.modelsByBackend.has(backend)) {
            const seqKey = `models:${backend}`;
            const seq = nextResourceSeq(seqKey);
            const m = await api(`/api/${backend}/models`);
            if (isLatestResourceSeq(seqKey, seq)) {
              state.modelsByBackend.set(backend, m);
            }
          }
          const list = sessionList(backend, false);
          const savedSid = getRememberedSessionId(backend);
          const candidate = list.find((session) => session.id === savedSid) || list[0];
          if (candidate && !candidate.running) prefetchSession(candidate.id, backend);
          if (!state.quotaByBackend.has(backend)) {
            const qSeqKey = `quota:${backend}`;
            const qSeq = nextResourceSeq(qSeqKey);
            api(`/api/${backend}/usage`)
              .then((q) => {
                if (isLatestResourceSeq(qSeqKey, qSeq)) {
                  state.quotaByBackend.set(backend, q);
                }
              })
              .catch(() => {});
          }
        } catch {}
      }, 250 + idx * 350);
    });
  };
  if (typeof window.requestIdleCallback === 'function') {
    window.requestIdleCallback(runWarmup, { timeout: 1500 });
  } else {
    setTimeout(runWarmup, 500);
  }
}

export async function switchBackend(name, options = {}) {
  const explicitSid = options.targetSessionId || '';
  if (name === state.backend) {
    if (explicitSid) await loadSession(explicitSid);
    return;
  }
  persistCurrentComposerDraft();
  rememberRunningView();
  const prevBackend = state.backend;
  const prevSummary = state.current?.id ? (findSessionSummary(prevBackend, state.current.id) || state.current) : null;
  const wasPendingEmpty = !state.current && Boolean(state.creatingChat && state.creatingChatBackend === prevBackend);
  const wasOnEmptyNew = !explicitSid && (wasPendingEmpty || Boolean(state.current?.id && isEmptyNewSession(prevBackend, state.current.id, prevSummary)));
  const navToken = ++state.navToken;
  state.runToken++;
  closeMessageSearch();
  stopEvents();
  state.backend = name;
  state.current = null;
  if (!explicitSid) resetSidebarFilters();
  renderPendingAttachments();
  renderBackendSelect();
  el.quotaTitle.textContent = `${backendLabel(name)} · 额度`;
  if (!state.quotaByBackend.has(name)) el.quotaBody.textContent = '加载中…';
  void loadQuota(false, name);

  const cachedModels = state.modelsByBackend.get(name);
  const modelsFresh = cachedModels && (Date.now() - (state.modelsFetchedAt.get(name) || 0) < MODELS_CACHE_TTL_MS);
  const listCached = state.sessionsByBackend.has(sessionsListCacheKey(name, false));
  if (cachedModels) applyModelsPayload(name, cachedModels);
  else applyModelsPayload(name, {});

  // Instant 0ms path: switching agents while on an empty new chat with warm caches
  if (wasOnEmptyNew && cachedModels && listCached) {
    restoreSessionComposerDraft(name, '');
    state.loadingSessionId = '';
    state.navigating = false;
    el.title.textContent = '新对话';
    setRunning(false, '就绪');
    if (el.messages.children.length > 0) renderMessages(true);
    updateComposerAvailability();
    if (!modelsFresh) void loadModels(name).catch(() => {});
    const existingEmpty = findEmptyNewSession(name, sessionList(name, false));
    if (existingEmpty) {
      deleteRedundantEmptySessions(name, existingEmpty.id);
      void loadSession(existingEmpty.id, navToken);
    } else {
      void newChat(navToken, { silent: true });
    }
    return;
  }

  state.navigating = true;
  state.loadingSessionId = explicitSid;
  setRunning(false, '切换中…');
  syncSessionItemStates();
  if (explicitSid) {
    // Keep the old title and rows together until the next view is ready.
    // Disable actions on the old DOM once its backend has changed.
    el.messages.inert = true;
    el.messages.style.opacity = '0.5';
  } else {
    el.title.textContent = '新对话';
    renderMessages(true);
  }
  try {
    if (!modelsFresh && explicitSid && !cachedModels) {
      // History can be read before the model list arrives. Keep sending
      // disabled until the target backend has selected the correct channel.
      if (!state.refreshingBackends.has(name)) {
        state.refreshingBackends.add(name);
        syncModelRefreshState();
        void loadModels(name).catch((err) => {
          if (state.backend === name) toast(err.message, 'error');
        }).finally(() => {
          state.refreshingBackends.delete(name);
          syncModelRefreshState();
        });
      }
    } else if (!modelsFresh) {
      const models = loadModels(name);
      if (cachedModels) void models.catch(() => {});
      else await models;
    }
    if (navToken !== state.navToken) return;
    if (explicitSid) {
      await loadSession(explicitSid, navToken);
    } else {
      if (listCached) {
        void loadSessions(name, false).catch(() => {});
      } else {
        await loadSessions(name, false);
        if (navToken !== state.navToken) return;
      }
      if (wasOnEmptyNew) {
        await newChat(navToken);
      } else {
        const candidate = pickBackendSession(name);
        if (candidate) {
          await loadSession(candidate.id, navToken);
          void ensureSingleEmptyNewSession({ preferredBackend: name });
        } else {
          await newChat(navToken);
        }
      }
    }
  } catch (err) {
    if (navToken !== state.navToken) return;
    setRunning(false, '切换失败');
    if (!state.current) renderMessages(true);
    toast(`切换智能体失败：${err.message}`, 'error');
  } finally {
    if (navToken === state.navToken) {
      state.loadingSessionId = '';
      state.navigating = false;
      updateComposerAvailability();
      syncSessionItemStates();
    }
  }
}
