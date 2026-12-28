import { hasUnreadReply } from './read-state.js';
import { api } from './api.js';
import {
  isEmptyNewSession, sessionsListCacheKey, nextResourceSeq, isLatestResourceSeq, sessionList,
  prefetchSession, prefetchTopSessions,
} from './cache.js';
import { el } from './dom.js';
import { ICON_EDIT, ICON_ARCHIVE, ICON_TRASH, ICON_HANDOFF } from './icons.js';
import { state, enabledBackendList } from './state.js';
import {
  saveSidebarCollapsed, readSidebarCollapsed, hasSessionDraft,
} from './storage.js';
import { parseSessionTimeMs, esc, fmtTime, getTimeZone, sessionCacheKey } from './utils.js';

const mobileMq = window.matchMedia('(max-width: 900px)');

const RECENT_ARCHIVE_WINDOW_MS = 5 * 60 * 1000;

function isRecentlyArchived(session, now = Date.now()) {
  if (!session?.autoArchived) return false;
  const archivedMs = parseSessionTimeMs(session.archivedAt);
  return archivedMs > 0 && now - archivedMs <= RECENT_ARCHIVE_WINDOW_MS;
}

export function isSessionRunningAnywhere(backend, sid, session = null) {
  if (!backend || !sid) return false;
  if (session?.running) return true;
  if (state.backend === backend && state.current?.id === sid && state.running) return true;
  if (Array.isArray(state.runningTasks) && state.runningTasks.some((t) => t.backend === backend && t.id === sid)) {
    return true;
  }
  return false;
}

export function isSessionUnread(backend, session) {
  if (!session || !session.id || session.autoArchived) return false;
  if (isSessionRunningAnywhere(backend, session.id, session)) return false;
  if (isEmptyNewSession(backend, session.id, session)) return false;
  if (!document.hidden && state.backend === backend && state.current?.id === session.id) {
    return false;
  }
  return hasUnreadReply(backend, session);
}

export function setArchivedView(show) {
  const next = Boolean(show);
  if (state.showArchived === next) return;
  state.showArchived = next;
  el.archiveToggle.classList.toggle('active', state.showArchived);
  const label = state.showArchived ? '返回最近会话' : '显示已归档会话';
  el.archiveToggle.title = label;
  el.archiveToggle.setAttribute('aria-label', label);
  el.archiveToggle.setAttribute('aria-pressed', String(state.showArchived));
  el.sessionsLabel.textContent = state.showArchived ? '已归档会话' : '最近会话';
}

export function isMobileViewport() {
  return mobileMq.matches;
}

function updateSidebarToggleHint() {
  const hidden = isMobileViewport()
    ? !el.sidebar.classList.contains('open')
    : el.app.classList.contains('sidebar-collapsed');
  el.menuBtn.title = hidden ? '展开侧边栏 (Ctrl+B)' : '收起侧边栏 (Ctrl+B)';
  el.menuBtn.setAttribute('aria-expanded', String(!hidden));
}

export function setDrawer(open) {
  if (!isMobileViewport()) {
    el.sidebar.classList.remove('open');
    el.drawerMask.classList.add('hidden');
    updateSidebarToggleHint();
    return;
  }
  const wasOpen = el.sidebar.classList.contains('open');
  el.sidebar.classList.toggle('open', Boolean(open));
  if (!open && wasOpen) {
    document.querySelector('.main').inert = false;
    el.menuBtn.focus({ preventScroll: true });
  }
  el.drawerMask.classList.toggle('hidden', !open);
  updateSidebarToggleHint();
}

export function setDesktopSidebarCollapsed(collapsed, persist = true) {
  el.app.classList.toggle('sidebar-collapsed', Boolean(collapsed));
  if (persist) saveSidebarCollapsed(collapsed);
  updateSidebarToggleHint();
}

export function toggleSidebar() {
  if (isMobileViewport()) {
    setDrawer(!el.sidebar.classList.contains('open'));
  } else {
    setDesktopSidebarCollapsed(!el.app.classList.contains('sidebar-collapsed'));
  }
}

export function initSidebarState() {
  setDesktopSidebarCollapsed(readSidebarCollapsed(), false);
  setDrawer(false);
}

const SIDEBAR_PAGE_SIZE = 48;

export function sidebarSessions() {
  const query = state.searchQuery.trim().toLowerCase();
  const now = Date.now();
  return enabledBackendList().flatMap(([backend, label]) => sessionList(backend)
    .filter((session) => !query || [session.title, session.model, backend, label]
      .some((value) => String(value || '').toLowerCase().includes(query)))
    .map((session) => {
      const archivedMs = parseSessionTimeMs(session.archivedAt);
      return {
        ...session,
        backend,
        label,
        timestamp: parseSessionTimeMs(session.updatedAt),
        archivedMs,
        isEmptyNew: !session.autoArchived && isEmptyNewSession(backend, session.id, session),
        isRecentArchived: state.showArchived && isRecentlyArchived(session, now),
      };
    })
  ).sort((left, right) => {
    if (left.isEmptyNew !== right.isEmptyNew) return left.isEmptyNew ? -1 : 1;
    if (left.isEmptyNew && right.isEmptyNew) {
      const leftCurrent = left.backend === state.backend ? 1 : 0;
      const rightCurrent = right.backend === state.backend ? 1 : 0;
      if (leftCurrent !== rightCurrent) return rightCurrent - leftCurrent;
    }
    if (left.isRecentArchived !== right.isRecentArchived) return left.isRecentArchived ? -1 : 1;
    if (left.isRecentArchived && right.isRecentArchived) {
      return right.archivedMs - left.archivedMs;
    }
    return right.timestamp - left.timestamp;
  });
}

function scheduleRecentArchiveRefresh(visible) {
  if (state.recentArchiveTimer) {
    clearTimeout(state.recentArchiveTimer);
    state.recentArchiveTimer = null;
  }
  if (!state.showArchived) return;
  const now = Date.now();
  let minRemaining = Infinity;
  for (const session of visible) {
    if (!session.isRecentArchived || !session.archivedMs) continue;
    const remaining = RECENT_ARCHIVE_WINDOW_MS - (now - session.archivedMs);
    if (remaining < minRemaining) minRemaining = remaining;
  }
  if (Number.isFinite(minRemaining)) {
    state.recentArchiveTimer = setTimeout(() => {
      state.recentArchiveTimer = null;
      if (state.showArchived) renderSessions();
    }, Math.max(1000, minRemaining + 250));
  }
}

export function syncSessionItemStates() {
  const activeId = state.loadingSessionId || state.current?.id;
  const byKey = new Map();
  for (const [backend] of enabledBackendList()) {
    for (const session of sessionList(backend)) byKey.set(sessionCacheKey(backend, session.id), session);
  }
  el.sessions.querySelectorAll('.session').forEach((node) => {
    const { backend, id } = node.dataset;
    const isActive = backend === state.backend && id === activeId;
    const isLoading = isActive && id === state.loadingSessionId;
    const item = byKey.get(sessionCacheKey(backend, id));
    const isUnread = isSessionUnread(backend, item);
    const hasDraft = hasSessionDraft(backend, id) || state.attachmentDrafts.has(sessionCacheKey(backend, id));
    node.classList.toggle('active', isActive);
    node.classList.toggle('loading', isLoading);
    node.classList.toggle('unread', isUnread);
    node.classList.toggle('has-draft', hasDraft);
    node.querySelector('.draft-badge')?.classList.toggle('hidden', !hasDraft);
    node.querySelector('.unread-badge').classList.toggle('hidden', !isUnread);
    node.setAttribute('aria-busy', String(isLoading));
  });
  el.sessions.dispatchEvent(new Event('session-state-synced'));
}

function dedupeSessions(list) {
  const seen = new Set();
  return (Array.isArray(list) ? list : []).filter((session) => {
    const id = String(session?.id || '');
    if (!id || seen.has(id)) return false;
    seen.add(id);
    return true;
  });
}

export function renderSessions() {
  const allVisible = sidebarSessions();
  scheduleRecentArchiveRefresh(allVisible);
  const failed = enabledBackendList().filter(([backend]) => state.listErrors.has(sessionsListCacheKey(backend)));
  const warning = failed.length
    ? `<div class="sessions-empty" role="status">${failed.map(([, label]) => label).join('、')} 会话刷新失败</div>`
    : '';
  if (!allVisible.length) {
    const pending = enabledBackendList().some(([backend]) => !state.sessionsByBackend.has(sessionsListCacheKey(backend)));
    const message = pending ? '正在加载会话…' : state.searchQuery.trim() ? '没有找到匹配的会话'
      : state.showArchived ? '暂无已归档会话' : '暂无会话，点击输入框旁的「＋」新建对话';
    const emptyHtml = warning || `<div class="sessions-empty">${message}</div>`;
    const emptyKey = `empty:${emptyHtml}`;
    if (state.lastSessionsRenderKey !== emptyKey) {
      state.lastSessionsRenderKey = emptyKey;
      el.sessions.innerHTML = emptyHtml;
      el.sessions.dispatchEvent(new Event('sessions-rendered'));
    }
    return;
  }

  const limit = Math.max(SIDEBAR_PAGE_SIZE, state.sidebarRenderLimit || SIDEBAR_PAGE_SIZE);
  const visible = allVisible.length > limit ? allVisible.slice(0, limit) : allVisible;
  const remaining = allVisible.length - visible.length;

  const zone = getTimeZone();
  const signatures = visible.map((session) => {
    const { backend, id, title, model, updatedAt, autoArchived, isRecentArchived, isEmptyNew } = session;
    return JSON.stringify([backend, id, title, model, updatedAt, autoArchived, isRecentArchived, isEmptyNew,
      isSessionRunningAnywhere(backend, id, session), zone]);
  });
  const renderKey = [warning, remaining, Boolean(state.searchQuery), ...signatures].join('\n');
  if (renderKey === state.lastSessionsRenderKey && el.sessions.querySelector('.session')) {
    syncSessionItemStates();
    return;
  }
  state.lastSessionsRenderKey = renderKey;
  const existing = new Map();
  for (const row of [...el.sessions.children]) {
    if (row.classList.contains('session')) existing.set(rowSignatures.get(row), row);
    else row.remove();
  }
  const keep = new Set(signatures);
  for (const [signature, row] of existing) {
    if (!keep.has(signature)) row.remove();
  }
  let cursor = el.sessions.firstElementChild;
  const template = document.createElement('template');
  visible.forEach((session, index) => {
    const signature = signatures[index];
    let row = existing.get(signature);
    if (!row) {
      template.innerHTML = renderSessionRow(session);
      row = template.content.firstElementChild;
      rowSignatures.set(row, signature);
    }
    if (cursor !== row) el.sessions.insertBefore(row, cursor);
    else cursor = row.nextElementSibling;
  });
  if (warning) el.sessions.insertAdjacentHTML('afterbegin', warning);
  if (remaining) {
    el.sessions.insertAdjacentHTML('beforeend',
      `<div class="sessions-empty sessions-more" data-action="load-more" style="cursor:pointer;padding:10px 8px">向下滚动或点击加载更多（还有 ${remaining} 条）</div>`);
  }
  syncSessionItemStates();
  el.sessions.dispatchEvent(new Event('sessions-rendered'));
}

const rowSignatures = new WeakMap();

function renderSessionRow(session) {
  const { backend, label, id, title, model, updatedAt, isEmptyNew } = session;
  const formattedTime = isEmptyNew ? '' : esc(fmtTime(updatedAt));
  const isActive = backend === state.backend && id === (state.loadingSessionId || state.current?.id);
  const isLoading = isActive && id === state.loadingSessionId;
  const isRunning = isSessionRunningAnywhere(backend, id, session);
  const isArchived = Boolean(session.autoArchived);
  const isRecentArchived = Boolean(session.isRecentArchived);
  const isUnread = isSessionUnread(backend, session);
  const hasDraft = hasSessionDraft(backend, id) || state.attachmentDrafts.has(sessionCacheKey(backend, id));
  return `
  <div class="session ${isEmptyNew ? 'empty-new' : ''} ${isActive ? 'active' : ''} ${isRunning ? 'running' : ''} ${isUnread ? 'unread' : ''} ${hasDraft ? 'has-draft' : ''} ${isArchived ? 'archived' : ''} ${isRecentArchived ? 'recently-archived' : ''} ${isLoading ? 'loading' : ''}" data-backend="${backend}" data-id="${esc(id)}" aria-busy="${isLoading}">
    <div class="session-main">
      <div class="session-title-row">
        <div class="session-title" title="${esc(title || '新对话')}">${esc(title || '新对话')}</div>
        ${isRunning ? '<span class="run-badge"><i class="run-dot"></i>运行中</span>' : ''}
        <span class="draft-badge${hasDraft ? '' : ' hidden'}" title="有未发送的草稿内容">草稿</span>
        <span class="unread-badge${isUnread ? '' : ' hidden'}"><i class="unread-dot"></i>未读</span>
        ${isArchived ? (isRecentArchived ? '<span class="archive-badge recent" title="最近 5 分钟内归档">刚刚归档</span>' : '<span class="archive-badge">已归档</span>') : ''}
      </div>
      <div class="session-meta">
        <span class="session-agent">${label}</span>
        ${model ? `<span title="${esc(model)}">· ${esc(model)}</span>` : ''}
        ${isEmptyNew ? '' : `<time datetime="${esc(updatedAt)}" title="${formattedTime}">${formattedTime}</time>`}
      </div>
    </div>
    ${isEmptyNew ? '' : `<div class="session-actions grid-2x2">
      <button class="session-btn handoff" type="button" title="转交给其他智能体" data-action="handoff">${ICON_HANDOFF}</button>
      <button class="session-btn rename" type="button" title="重命名" data-action="rename">${ICON_EDIT}</button>
      ${isArchived ? '<button class="session-btn restore" type="button" title="恢复会话" data-action="restore">↩</button>' : `<button class="session-btn archive" type="button" title="归档会话" data-action="archive">${ICON_ARCHIVE}</button>`}
      <button class="session-btn del" type="button" title="删除会话" data-action="delete">${ICON_TRASH}</button>
    </div>`}
  </div>`;
}

export function refreshSidebar(exceptBackend = '') {
  const tasks = [];
  for (const [backend] of enabledBackendList()) {
    if (backend !== exceptBackend) tasks.push(loadSessions(backend).catch(() => {}));
  }
  return Promise.allSettled(tasks);
}

export function pollSessionsRunning() {
  if (document.hidden || state.navigating || state.showArchived) return;
  refreshSidebar();
}

export async function loadSessions(backend, archived = state.showArchived) {
  const listKey = sessionsListCacheKey(backend, archived);
  const seqKey = `sessions:${listKey}`;
  const seq = nextResourceSeq(seqKey);
  const query = archived ? '?includeArchived=1' : '';
  try {
    const result = await api(`/api/${backend}/sessions${query}`);
    if (!isLatestResourceSeq(seqKey, seq)) return;
    if (Number.isInteger(Number(result.autoArchive?.maxSessions))) {
      const limit = Number(result.autoArchive.maxSessions);
      if (limit >= 10 && limit <= 5000) state.autoArchiveLimit = limit;
    }
    const list = dedupeSessions(result.sessions).filter((session) => Boolean(session.autoArchived) === archived);
    const previous = state.sessionsByBackend.get(listKey);
    const recovered = state.listErrors.delete(listKey);
    if (!recovered && JSON.stringify(previous) === JSON.stringify(list)) return;
    state.sessionsByBackend.set(listKey, list);
    if (backend === state.backend) {
      const current = list.find((session) => session.id === state.current?.id);
      if (current?.title && current.title !== state.current.title) {
        state.current.title = current.title;
        el.title.textContent = current.title;
      }
      if (!archived && !previous) prefetchTopSessions(backend, list);
    }
    if (archived === state.showArchived) renderSessions();
  } catch (err) {
    if (!isLatestResourceSeq(seqKey, seq)) return;
    if (!state.listErrors.has(listKey)) {
      state.listErrors.add(listKey);
      if (archived === state.showArchived) renderSessions();
    }
    throw err;
  }
}

export function resetSidebarFilters() {
  const archived = state.showArchived;
  const hasQuery = Boolean(state.searchQuery || el.sessionSearch.value);
  if (!archived && !hasQuery) return;
  setArchivedView(false);
  state.searchQuery = '';
  el.sessionSearch.value = '';
  el.searchClear.classList.add('hidden');
  renderSessions();
  if (archived) refreshSidebar();
}

export function bindSidebarActions({
  openHandoffModal, renameSession, archiveSession, restoreSession, removeSession, switchBackend,
}) {
  el.sessions.addEventListener('attachment-drafts-changed', syncSessionItemStates);
  mobileMq.addEventListener('change', () => {
    setDrawer(false);
    updateSidebarToggleHint();
  });

  // Single delegated handlers for the unified sidebar (avoids rebinding ~1,000 closures on every render)
  el.sessions.addEventListener('contextmenu', (event) => {
    if (event.target.closest('.session.empty-new')) event.preventDefault();
  });
  el.sessions.addEventListener('click', (event) => {
    if (event.target.closest('[data-action="load-more"]')) {
      state.sidebarRenderLimit += SIDEBAR_PAGE_SIZE;
      renderSessions();
      return;
    }
    const node = event.target.closest('.session');
    if (!node) return;
    const { backend, id } = node.dataset;
    const actionEl = event.target.closest('[data-action]');
    const action = actionEl?.dataset.action;
    if (action === 'handoff') return openHandoffModal(backend, id);
    if (action === 'rename') return void renameSession(backend, id);
    if (action === 'archive') return void archiveSession(backend, id);
    if (action === 'restore') return void restoreSession(backend, id);
    if (action === 'delete') return void removeSession(backend, id);
    void switchBackend(backend, { targetSessionId: id });
    setDrawer(false);
  });
  el.sessions.addEventListener('scroll', () => {
    if (el.sessions.scrollTop + el.sessions.clientHeight + 240 >= el.sessions.scrollHeight) {
      if (el.sessions.querySelector('.sessions-more')) {
        state.sidebarRenderLimit += SIDEBAR_PAGE_SIZE;
        renderSessions();
      }
    }
  }, { passive: true });
  // A tap or quick click should issue only the explicit open.
  let hoverTimer;
  const cancelPreview = () => clearTimeout(hoverTimer);
  const schedulePreview = (event) => {
    const node = event.target.closest('.session');
    if (!node || node.contains(event.relatedTarget) || event.pointerType === 'touch') return;
    cancelPreview();
    const { backend, id } = node.dataset;
    hoverTimer = setTimeout(() => {
      if (node.isConnected) prefetchSession(id, backend);
    }, 80);
  };
  el.sessions.addEventListener('pointerover', schedulePreview);
  el.sessions.addEventListener('focusin', schedulePreview);
  el.sessions.addEventListener('pointerout', (event) => {
    if (!event.target.closest('.session')?.contains(event.relatedTarget)) cancelPreview();
  });
  for (const type of ['pointerdown', 'focusout', 'click']) {
    el.sessions.addEventListener(type, cancelPreview);
  }
}
