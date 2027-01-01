import { markSessionRead, onReadStateChange, syncReadState } from './js/read-state.js';
import { fetchSessionDetail } from './js/cache.js';
import { showCliUpdates } from './js/cli-updates.js';
import {
  send, handleSendTrigger, stopCurrent, reconnectCurrent,
  isSendModeMenuOpen, closeSendModeMenu, moveSendModeSelection,
  confirmSendModeSelection, drainNextQueuedMessage, syncSendModeMenu,
} from './js/composer.js';
import { applyTheme } from './js/config.js';
import { diagnosticText, openDiagnosticModal, closeDiagnosticModal, toast } from './js/diagnostics.js';
import { $, el } from './js/dom.js';
import { openHandoffModal, closeHandoffModal, executeHandoff } from './js/handoff.js';
import { uploadFiles, updateComposerAvailability, autoResizeInput, setComposerSyncHooks } from './js/input.js';
import { bindRunDetails, jumpToEdge, pageMessageWindow } from './js/messages.js';
import {
  scheduleMessageSearch, moveMessageSearch, openMessageSearch, closeMessageSearch,
  closeFilePreview, openFilePreview, bindPreviewActions,
} from './js/modals.js';
import { renderBackendSelect, selectModel, saveSelectedModel, loadHealth, loadModels, refreshModels } from './js/models.js';
import { bindNotificationLifecycle } from './js/notify.js';
import { loadQuota } from './js/quota.js';
import { maskExpiredRedactedElements, toggleRedactedElement } from './js/redaction.js';
import {
  ensureSingleEmptyNewSession, applyLoadedSessionDetail, loadSession, newChat, renameSession,
  archiveSession, restoreSession, removeSession, warmupOtherBackends, switchBackend,
} from './js/sessions.js';
import { saveAutoArchiveLimit, saveTimezone, openSettings, closeSettings } from './js/settings.js';
import {
  setArchivedView, isMobileViewport, setDrawer, setDesktopSidebarCollapsed, toggleSidebar,
  initSidebarState, sidebarSessions, syncSessionItemStates, renderSessions, refreshSidebar,
  pollSessionsRunning, loadSessions, bindSidebarActions,
} from './js/sidebar.js';
import { setOnSessionIdle } from './js/sse.js';
import { state, enabledBackendList } from './js/state.js';
import {
  readHashLocation, getRememberedSessionId, setSessionDraft, hasSessionDraft, flushSessionDrafts,
} from './js/storage.js';
import { loadSysinfo, startSysinfoPolling } from './js/sysinfo.js';
import { refreshRunningTasks, openTasksModal, closeTasksModal } from './js/tasks.js';
import { bindVaultEvents, closeVaultModal, scheduleComposerRedactionPreview } from './js/vault.js';
import { initCollab } from './js/collab.js';

import { bindLayers } from './js/layers.js';

bindLayers();
applyTheme(state.settings.theme);
setComposerSyncHooks({ onAvailabilityChange: syncSendModeMenu });
setOnSessionIdle(drainNextQueuedMessage);
bindNotificationLifecycle();
bindSidebarActions({
  openHandoffModal, renameSession, archiveSession, restoreSession, removeSession, switchBackend,
});
bindPreviewActions();
bindRunDetails();
bindVaultEvents();
initCollab();
void showCliUpdates();

onReadStateChange(syncSessionItemStates);
window.addEventListener('online', () => {
  void refreshRunningTasks();
  void pollSessionsRunning();
});

document.addEventListener('visibilitychange', () => {
  if (document.hidden) flushSessionDrafts();
  else {
    if (state.current?.id) {
      markSessionRead(state.backend, state.current);
      syncSessionItemStates();
    }
    void loadSysinfo();
    void pollSessionsRunning();
    void refreshRunningTasks();
  }
});

let armedStop;
function requestKeyboardStop(e) {
  if (e.target.closest?.('textarea,input,select,button,[contenteditable]') || e.repeat) return;
  e.preventDefault();
  const now = performance.now();
  if (armedStop && now < armedStop.until && armedStop.run === state.runToken &&
      armedStop.nav === state.navToken && armedStop.message === state.streamMsgRef) {
    armedStop = null;
    void stopCurrent();
    return;
  }
  armedStop = { run: state.runToken, nav: state.navToken, message: state.streamMsgRef, until: now + 2000 };
  toast('再按一次 Esc 停止当前任务', 'info', { duration: 2000 });
}

/* Event bindings */
el.menuBtn.onclick = () => {
  if (isMobileViewport()) setDrawer(true);
  else setDesktopSidebarCollapsed(false);
};
el.closeDrawer.onclick = () => {
  if (isMobileViewport()) setDrawer(false);
  else setDesktopSidebarCollapsed(true);
};
el.drawerMask.onclick = () => setDrawer(false);

document.addEventListener('keydown', (e) => {
  if (document.querySelector('dialog[open],.preview-modal:not(.hidden):not(#messageSearchModal)')) return;
  if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'b') {
    const tag = (document.activeElement?.tagName || '').toLowerCase();
    if (tag !== 'textarea' && tag !== 'input') {
      e.preventDefault();
      toggleSidebar();
    }
  }
});

el.backend.onchange = () => void switchBackend(el.backend.value);
if (el.modelRefreshBtn) {
  el.modelRefreshBtn.onclick = () => void refreshModels();
}
el.model.onchange = () => selectModel(el.model.value);
el.effort.onchange = saveSelectedModel;
function openNewChat() {
  void newChat();
  setDrawer(false);
}
$('#newChat')?.addEventListener('click', openNewChat);
el.composerNewChat.onclick = openNewChat;
el.send.onclick = () => void handleSendTrigger({ fromKeyboard: false });
if (el.sendModeMenu) {
  el.sendModeMenu.addEventListener('click', (e) => {
    const opt = e.target.closest('.send-mode-opt[data-mode]');
    if (!opt) return;
    e.stopPropagation();
    void confirmSendModeSelection(opt.dataset.mode);
  });
}
document.addEventListener('click', (e) => {
  if (!isSendModeMenuOpen()) return;
  if (el.sendModeMenu?.contains(e.target) || el.send?.contains(e.target)) return;
  closeSendModeMenu();
});
if (el.modelCheckBtn) {
  el.modelCheckBtn.onclick = () => void send({ text: '检测模型' });
}
el.stop.onclick = () => void stopCurrent();
el.reconnect.onclick = () => void reconnectCurrent();
el.tasksBtn.onclick = openTasksModal;
el.tasksClose.onclick = closeTasksModal;
el.tasksBackdrop.onclick = closeTasksModal;
el.tasksRefresh.onclick = () => void refreshRunningTasks();

el.messageSearchBtn.onclick = openMessageSearch;
el.settingsBtn.onclick = openSettings;
el.settingsClose.onclick = closeSettings;
el.settingsBackdrop.onclick = closeSettings;
if (el.timezoneSave) {
  el.timezoneSave.onclick = () => void saveTimezone();
}
if (el.timezoneCustomInput) {
  el.timezoneCustomInput.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') {
      e.preventDefault();
      void saveTimezone();
    }
  });
}
if (el.autoArchiveLimitSave) {
  el.autoArchiveLimitSave.onclick = () => void saveAutoArchiveLimit();
}
if (el.autoArchiveLimitInput) {
  el.autoArchiveLimitInput.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') {
      e.preventDefault();
      void saveAutoArchiveLimit();
    }
  });
}
el.messageSearchClose.onclick = closeMessageSearch;
el.messageSearchBackdrop.onclick = closeMessageSearch;
el.messageSearchInput.addEventListener('input', scheduleMessageSearch);
el.messageSearchInput.onkeydown = e => {
  if (e.key !== 'Enter' || e.isComposing || e.keyCode === 229) return;
  e.preventDefault();
  moveMessageSearch(e.shiftKey ? -1 : 1);
};
el.messageSearchInput.onclick = () => { el.messageSearchBody.hidden = false; };
el.messageSearchPrev.onclick = () => moveMessageSearch(-1);
el.messageSearchNext.onclick = () => moveMessageSearch(1);

el.diagnosticBtn.onclick = openDiagnosticModal;
el.diagnosticClose.onclick = closeDiagnosticModal;
el.diagnosticBackdrop.onclick = closeDiagnosticModal;
el.diagnosticCopy.onclick = async () => {
  try {
    await navigator.clipboard.writeText(el.diagnosticBody.textContent);
    toast('已复制错误详情', 'ok');
  } catch {
    toast('复制失败，请手动选中错误详情', 'error');
  }
};

el.input.addEventListener('input', () => {
  autoResizeInput();
  if (state.backend && state.current?.id) {
    const hadDraft = hasSessionDraft(state.backend, state.current.id);
    setSessionDraft(state.backend, state.current.id, el.input.value || '', { defer: true });
    if (hadDraft !== hasSessionDraft(state.backend, state.current.id)) syncSessionItemStates();
  }
  updateComposerAvailability();
  scheduleComposerRedactionPreview();
});
window.addEventListener('pagehide', flushSessionDrafts);
window.addEventListener('beforeunload', () => {
  if (state.backend && state.current?.id && el.input) {
    setSessionDraft(state.backend, state.current.id, el.input.value || '');
  }
  flushSessionDrafts();
});
el.input.addEventListener('keydown', (e) => {
  if (e.isComposing || e.keyCode === 229) return;
  if (isSendModeMenuOpen()) {
    if (e.key === 'ArrowUp' || e.key === 'ArrowDown') {
      e.preventDefault();
      e.stopPropagation();
      moveSendModeSelection();
      return;
    }
    if (e.key === 'Escape') {
      e.preventDefault();
      e.stopPropagation();
      closeSendModeMenu();
      return;
    }
  }
  if (e.key === 'Enter' && !e.shiftKey) {
    e.preventDefault();
    e.stopPropagation();
    if (e.repeat) return;
    void handleSendTrigger({ fromKeyboard: true });
  }
});

// File upload bindings: button, paste, drag & drop
el.attachBtn.onclick = () => el.fileInput.click();
el.fileInput.addEventListener('change', () => {
  if (el.fileInput.files?.length) {
    void uploadFiles(el.fileInput.files);
    el.fileInput.value = '';
  }
});

el.input.addEventListener('paste', (e) => {
  const items = Array.from(e.clipboardData?.items || []);
  const files = items
    .filter((item) => item.kind === 'file')
    .map((item) => item.getAsFile())
    .filter(Boolean);
  if (files.length) {
    e.preventDefault();
    void uploadFiles(files);
  }
});

let dragDepth = 0;
el.composer.addEventListener('dragenter', (e) => {
  if (!Array.from(e.dataTransfer?.types || []).includes('Files')) return;
  e.preventDefault();
  dragDepth++;
  el.composer.classList.add('drag-over');
});
el.composer.addEventListener('dragover', (e) => {
  if (!Array.from(e.dataTransfer?.types || []).includes('Files')) return;
  e.preventDefault();
});
el.composer.addEventListener('dragleave', () => {
  dragDepth = Math.max(0, dragDepth - 1);
  if (dragDepth === 0) el.composer.classList.remove('drag-over');
});
el.composer.addEventListener('drop', (e) => {
  e.preventDefault();
  dragDepth = 0;
  el.composer.classList.remove('drag-over');
  if (e.dataTransfer?.files?.length) {
    void uploadFiles(e.dataTransfer.files);
  }
});

el.quotaRefresh.onclick = () => void loadQuota(true);

el.handoffBackdrop.onclick = closeHandoffModal;
el.handoffClose.onclick = closeHandoffModal;
el.handoffFillBtn.onclick = () => void executeHandoff(false);
el.handoffSendBtn.onclick = () => void executeHandoff(true);

el.archiveToggle.addEventListener('click', () => {
  setArchivedView(!state.showArchived);
  renderSessions();
  refreshSidebar();
});

el.sessionSearch.addEventListener('input', () => {
  state.searchQuery = el.sessionSearch.value;
  el.searchClear.classList.toggle('hidden', !state.searchQuery);
  renderSessions();
});
el.sessionSearch.addEventListener('keydown', (e) => {
  if (e.key === 'Escape') {
    el.sessionSearch.value = '';
    state.searchQuery = '';
    el.searchClear.classList.add('hidden');
    renderSessions();
    el.sessionSearch.blur();
  }
});
el.searchClear.onclick = () => {
  el.sessionSearch.value = '';
  state.searchQuery = '';
  el.searchClear.classList.add('hidden');
  renderSessions();
  el.sessionSearch.focus();
};

document.addEventListener('keydown', (e) => {
  if (document.querySelector('dialog[open],.preview-modal:not(.hidden):not(#messageSearchModal)')) return;
  if (e.defaultPrevented || e.isComposing || e.keyCode === 229) return;
  if (isSendModeMenuOpen()) {
    if (e.key === 'Escape') {
      e.preventDefault();
      closeSendModeMenu();
      el.input.focus();
      return;
    }
    const inComposer = Boolean(el.composer?.contains(document.activeElement));
    if (inComposer && (e.key === 'ArrowUp' || e.key === 'ArrowDown')) {
      e.preventDefault();
      moveSendModeSelection();
      return;
    }
    if (inComposer && e.key === 'Enter' && !e.shiftKey) {
      e.preventDefault();
      if (e.repeat) return;
      const focusedOpt = document.activeElement?.closest?.('.send-mode-opt[data-mode]');
      void confirmSendModeSelection(focusedOpt?.dataset?.mode || null);
      return;
    }
  }
  if (
    e.key === 'Escape' &&
    state.running &&
    !state.sending &&
    !isSendModeMenuOpen() &&
    el.handoffModal.classList.contains('hidden') &&
    el.previewModal.classList.contains('hidden') &&
    el.tasksModal.classList.contains('hidden') &&
    el.messageSearchModal.classList.contains('hidden') &&
    el.diagnosticModal.classList.contains('hidden') &&
    el.settingsModal.classList.contains('hidden') &&
    (!el.vaultModal || el.vaultModal.classList.contains('hidden'))
  ) {
    requestKeyboardStop(e);
    return;
  }
  if (e.key === 'Escape') {
    if (el.vaultModal && !el.vaultModal.classList.contains('hidden')) {
      closeVaultModal();
      return;
    }
    if (!el.handoffModal.classList.contains('hidden')) {
      closeHandoffModal();
      return;
    }
    if (!el.previewModal.classList.contains('hidden')) {
      closeFilePreview();
      return;
    }
    if (!el.tasksModal.classList.contains('hidden')) {
      closeTasksModal();
      return;
    }
    if (!el.messageSearchModal.classList.contains('hidden')) {
      closeMessageSearch();
      return;
    }
    if (!el.diagnosticModal.classList.contains('hidden')) {
      closeDiagnosticModal();
      return;
    }
    if (!el.settingsModal.classList.contains('hidden')) {
      closeSettings();
      return;
    }
  }
  if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'f') {
    e.preventDefault();
    openMessageSearch();
    return;
  }
  if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'k') {
    e.preventDefault();
    if (isMobileViewport()) setDrawer(true);
    else if (el.app.classList.contains('sidebar-collapsed')) setDesktopSidebarCollapsed(false);
    setTimeout(() => {
      el.sessionSearch.focus();
      el.sessionSearch.select();
    }, 40);
  }
});

// Delegated credential reveal + copy + file preview click handler
el.messages.addEventListener('click', async (e) => {
  const credEl = e.target.closest('.redacted-cred, .redacted-code-cred');
  if (credEl && (credEl.classList.contains('is-masked') || credEl.classList.contains('is-manual-revealed'))) {
    e.preventDefault();
    e.stopPropagation();
    toggleRedactedElement(credEl, state.currentRedactionMap);
    return;
  }

  const previewBtn = e.target.closest('.preview-trigger');
  if (previewBtn) {
    e.preventDefault();
    void openFilePreview(previewBtn.dataset.path);
    return;
  }

  const btn = e.target.closest('.copy-btn');
  if (!btn) return;
  const codeEl = btn.closest('.code-block')?.querySelector('pre code');
  if (!codeEl) return;
  try {
    await navigator.clipboard.writeText(codeEl.textContent || '');
    btn.textContent = '已复制';
    setTimeout(() => {
      btn.textContent = '复制';
    }, 1500);
  } catch {
    toast('复制失败，请手动选中复制', 'error');
  }
});

el.messages.addEventListener('keydown', (e) => {
  if (e.key !== 'Enter' && e.key !== ' ') return;
  const credEl = e.target.closest('.redacted-cred, .redacted-code-cred');
  if (!credEl || (!credEl.classList.contains('is-masked') && !credEl.classList.contains('is-manual-revealed'))) return;
  e.preventDefault();
  toggleRedactedElement(credEl, state.currentRedactionMap);
});

setInterval(() => {
  if (el.messages) maskExpiredRedactedElements(el.messages);
}, 15_000);

// Scroll-to-top / scroll-to-bottom floating squircle buttons (appear on user scroll, auto-hide after 10s)
let scrollNavHideTimer = null;
const SCROLL_NAV_HIDE_MS = 10_000;

function hideScrollNav() {
  if (scrollNavHideTimer) {
    clearTimeout(scrollNavHideTimer);
    scrollNavHideTimer = null;
  }
  el.scrollNav?.classList.remove('is-visible');
}

function showScrollNavTemporarily() {
  if (!el.scrollNav || !el.messages) return;
  const scrollable = el.messages.scrollHeight > el.messages.clientHeight + 24;
  if (!scrollable) {
    hideScrollNav();
    return;
  }
  el.scrollNav.classList.add('is-visible');
  if (scrollNavHideTimer) clearTimeout(scrollNavHideTimer);
  scrollNavHideTimer = setTimeout(() => {
    scrollNavHideTimer = null;
    el.scrollNav?.classList.remove('is-visible');
  }, SCROLL_NAV_HIDE_MS);
}

if (el.messages && el.scrollNav) {
  el.messages.addEventListener(
    'scroll',
    () => {
      pageMessageWindow();
      if (Date.now() < Number(state.progScrollUntil || 0)) return;
      showScrollNavTemporarily();
    },
    { passive: true }
  );
  el.scrollTopBtn?.addEventListener('click', () => {
    showScrollNavTemporarily();
    jumpToEdge(false);
  });
  el.scrollBottomBtn?.addEventListener('click', () => {
    showScrollNavTemporarily();
    jumpToEdge(true);
  });
}

el.previewBody.addEventListener('click', async (e) => {
  const btn = e.target.closest('.copy-btn');
  if (!btn) return;
  const codeEl = btn.closest('.code-block')?.querySelector('pre code');
  if (!codeEl) return;
  try {
    await navigator.clipboard.writeText(codeEl.textContent || '');
    btn.textContent = '已复制';
    setTimeout(() => {
      btn.textContent = '复制';
    }, 1500);
  } catch {
    toast('复制失败', 'error');
  }
});

/* Initial bootstrap */
(async () => {
  const navToken = ++state.navToken;
  const initialLocation = readHashLocation();
  if (!initialLocation.backend) {
    initialLocation.backend = state.backend;
    initialLocation.sid = getRememberedSessionId(state.backend);
  }
  state.navigating = true;
  updateComposerAvailability();
  initSidebarState();
  renderBackendSelect();
  renderSessions();
  void syncReadState('initial');
  startSysinfoPolling();
  // Health and quota load in background without blocking initial chat view
  void loadHealth();
  const backend = state.backend;
  void loadQuota(false, backend);
  // Preload models for all enabled agents immediately in parallel (1-4KB each) so switching agents is instant
  for (const [id] of enabledBackendList()) {
    if (id !== backend) void loadModels(id).catch(() => {});
  }
  const otherLoads = refreshSidebar(backend);
  try {
    const direct = initialLocation.backend === backend && /^[A-Za-z0-9_-]{1,80}$/.test(initialLocation.sid);
    const lists = Promise.allSettled([loadSessions(backend, false), otherLoads]);
    // Start the requested chat immediately. Only empty-chat selection needs every list.
    const [detail] = await Promise.all([
      direct ? fetchSessionDetail(backend, initialLocation.sid).catch((err) => {
        if (err.status === 404) return null;
        throw err;
      }) : null,
      loadModels(backend),
    ]);
    if (navToken !== state.navToken) return;
    if (detail) {
      applyLoadedSessionDetail(backend, detail, navToken);
      void lists.then(([active]) => {
        if (navToken !== state.navToken) return;
        if (active.status === 'fulfilled') void ensureSingleEmptyNewSession({ preferredBackend: backend });
        warmupOtherBackends();
      });
      return;
    }
    const [active] = await lists;
    if (navToken !== state.navToken) return;
    if (active.status === 'rejected') throw active.reason;
    const ensured = await ensureSingleEmptyNewSession({ preferredBackend: backend });
    if (navToken !== state.navToken) return;
    if (ensured?.session) {
      if (ensured.backend !== state.backend) {
        await switchBackend(ensured.backend, { targetSessionId: ensured.session.id });
      } else {
        await loadSession(ensured.session.id, navToken);
      }
    } else {
      const fallback = sidebarSessions()[0];
      if (fallback) {
        if (fallback.backend !== state.backend) {
          await switchBackend(fallback.backend, { targetSessionId: fallback.id });
        } else {
          await loadSession(fallback.id, navToken);
        }
      }
    }
    warmupOtherBackends();
  } catch (err) {
    if (navToken !== state.navToken) return;
    el.state.classList.add('error');
    el.state.textContent = '初始化失败';
    toast(err.message, 'error');
  } finally {
    if (navToken === state.navToken) {
      state.navigating = false;
      updateComposerAvailability();
    }
  }
})();
