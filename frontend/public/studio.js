import { saveSettings } from './js/storage.js';
import { applyTheme, backendLabel } from './js/config.js';
import { preferences } from './js/preferences.js';
import { $, el } from './js/dom.js';
import { state, enabledBackendList } from './js/state.js';
import { isEmptyNewSession, sessionList, findSessionSummary } from './js/cache.js';
import { setDrawer } from './js/sidebar.js';
import { resolveBackendDefaults } from './js/models.js';
import { switchBackend, openNewSessionForBackend } from './js/sessions.js';
import { initModelPicker } from './js/model-picker.js';
import { initWorkspaceTools } from './js/workspace-tools.js';
import { placeCollabSidebarEntry } from './js/collab.js';
import { sessionCacheKey, getTimeZone } from './js/utils.js';

const panel = $('#studioPanel');
const workspaceTool = initWorkspaceTools(el.app);
const modelPicker = $('#modelPicker');
initModelPicker(modelPicker);
const details = $('#monitorDetails');
const focusButton = $('#focusToggle');
const icons = {
  opencode: '<rect x="2" y="2" width="20" height="20" rx="5" fill="#087f8c"/><path d="m10 7-5 5 5 5m4-10 5 5-5 5" fill="none" stroke="white" stroke-width="2"/>',
  codex: '<path fill="#4c88ec" d="M8.8 20a6.8 6.8 0 0 1-2.3-13A7 7 0 0 1 19 8.7 5.8 5.8 0 0 1 17 20Z"/><path stroke="white" stroke-linecap="round" stroke-linejoin="round" stroke-width="1.7" fill="none" d="m8 10 3 2.5L8 15m5 0h3"/>',
  agy: '<path fill="#8878e8" d="M2 18 9 5q3-5 6 0l7 13q.8 2-1.8 1l-5-3-3-6-3 6-5.2 3q-2.7 1-2-1Z"/><path fill="#c288df" d="m12 12 3 6-3 3-3-3z"/>',
  hermes: '<path fill="#df944c" d="M1 4q6 0 10 4v11L7 16v-3Q2 12 2 9l5 1Q1 8 1 4Zm22 0q-6 0-10 4v11l4-3v-3q5-1 5-4l-5 1q6-2 6-6Z"/>',
  pi: '<rect x="1" y="1" width="22" height="22" rx="6" fill="#d94862"/><path d="M5.2 7.4h13.6M9.1 7.4c0 4.2-.6 7.3-1.8 9.8M14.9 7.4v7.6c0 1.9.9 2.7 2.5 2.1" fill="none" stroke="white" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round"/>',
};

function agentIcon(backend) {
  return `<svg class="agent-symbol" aria-hidden="true" viewBox="0 0 24 24">${icons[backend] || ''}</svg>`;
}

function readOption(key, fallback) {
  try {
    return JSON.parse(preferences.getItem(`oneui:studio:${key}`)) ?? fallback;
  } catch { return fallback; }
}

function saveOption(key, value) {
  try { preferences.setItem(`oneui:studio:${key}`, JSON.stringify(value)); } catch {}
}

for (const key of ['night', 'compact']) {
  const button = $(`#${key}Toggle`);
  const apply = (enabled) => {
    if (key === 'night') {
      document.documentElement.classList.toggle(key, enabled);
      applyTheme(state.settings.theme);
    }
    el.app.classList.toggle(key, enabled);
    panel.classList.toggle(key, enabled);
    button.setAttribute('aria-pressed', String(enabled));
  };
  apply(readOption(key, false) === true);
  button.onclick = () => {
    const enabled = !el.app.classList.contains(key);
    apply(enabled);
    saveOption(key, enabled);
  };
}

function setFocus(enabled) {
  el.app.classList.toggle('focused', enabled);
  focusButton.setAttribute('aria-pressed', String(enabled));
  focusButton.title = enabled ? '退出专注模式' : '专注模式';
  focusButton.setAttribute('aria-label', focusButton.title);
}

focusButton.onclick = () => setFocus(!el.app.classList.contains('focused'));
document.addEventListener('keydown', (event) => {
  if ($('.removal-dialog[open]') || event.isComposing || workspaceTool.open || el.runDetails?.open) return;
  if (panel.open || modelPicker?.open) {
    if (modelPicker?.open && event.key !== 'Escape') return;
    if (event.key === 'Escape') {
      if (modelPicker?.open) {
        const searchInput = modelPicker.querySelector('#modelSearch');
        if (searchInput && document.activeElement === searchInput && searchInput.value) return;
      }
      event.preventDefault();
      (modelPicker?.open ? modelPicker : panel).close();
    }
    event.stopPropagation();
    return;
  }
  const focused = el.app.classList.contains('focused');
  if (focused && (event.ctrlKey || event.metaKey) && ['k', 'b'].includes(event.key.toLowerCase())) setFocus(false);
  if (event.key !== 'Escape' || $('.preview-modal:not(.hidden), #sendModeMenu:not(.hidden)')) return;
  if (menuRow?.isConnected) {
    if (menuRow.contains(document.activeElement)) menuRow.querySelector('.session-main').focus({ preventScroll: true });
    closeRowMenu();
  }
  else if (document.activeElement === el.sessionSearch) {
    el.searchClear.click();
    el.sessionSearch.blur();
  } else if (el.sidebar.classList.contains('open')) setDrawer(false);
  else if (focused) setFocus(false);
  else return;
  event.preventDefault();
  event.stopPropagation();
}, true);

for (const control of document.querySelectorAll('nav.studio-tools > *')) {
  control.dataset.tool = control.id;
  const shortcut = control.cloneNode(true);
  shortcut.removeAttribute('id');
  shortcut.onclick = () => {
    panel.close();
    if (control.tagName === 'BUTTON') control.click();
  };
  $('#toolShortcuts').append(shortcut);
}

function updateMonitor() {
  const [timestamp, ...metrics] = el.sysinfoBar.title.split('\n');
  if (!metrics.length) {
    details.textContent = el.sysinfoBar.textContent.trim();
    return;
  }
  const labels = { CPU: 'CPU 使用率', RAM: '内存', DISK: '磁盘', NET: '网络' };
  const note = document.createElement('small');
  note.textContent = timestamp;
  details.replaceChildren(note);
  for (const metric of metrics) {
    const [key, value] = metric.split(': ');
    const line = document.createElement('div');
    const label = document.createElement('span');
    label.textContent = labels[key] || key;
    line.append(label, value || '');
    details.append(line);
  }
}

const shortcuts = $('#shortcutMode');
function updateShortcuts() {
  shortcuts.value = state.settings.shortcuts;
  $('#shortcutHint').textContent = shortcuts.value === 'off' ? '' :
    `${shortcuts.selectedOptions[0].textContent} + N 新建 · 数字键切换（${enabledBackendList().map(([,label],i) => (i+1) + ' ' + label).join('，')}）`;
}
shortcuts.onchange = () => {
  state.settings.shortcuts = shortcuts.value;
  saveSettings(state.settings);
  updateShortcuts();
};
document.addEventListener('keydown', e => {
  if (e.defaultPrevented || e.repeat || e.isComposing || e.keyCode === 229 || !e.altKey || e.metaKey || e.ctrlKey ||
      state.settings.shortcuts === 'off' || (state.settings.shortcuts === 'altShift') !== e.shiftKey ||
      e.target.closest('input,textarea,select,[contenteditable]') || $('dialog[open],.preview-modal:not(.hidden)')) return;
  const agent = /^Digit[1-5]$/.test(e.code) && enabledBackendList()[Number(e.code.slice(-1)) - 1];
  if (!agent && e.code !== 'KeyN') return;
  e.preventDefault();
  if (state.navigating || state.sending || state.stopping) return;
  setDrawer(false);
  if (agent) void switchBackend(agent[0]);
  else void openNewSessionForBackend(state.backend);
});
$('#panelFocus').onclick = () => { panel.close(); focusButton.click(); };
$('#panelMonitor').onclick = () => { panel.close(); showPanel(true); };
const monitor = new MutationObserver(updateMonitor);
function showPanel(metrics) {
  updateShortcuts();
  $('#contextSummary').textContent = [backendLabel(state.backend), $('#modelTrigger').title || el.model.value, state.workspaceDir].filter(Boolean).join(' · ');
  $('#panelFocus').textContent = focusButton.title;
  $('#panelTitle').textContent = metrics ? '服务器监控' : '更多工具';
  $('#toolList').hidden = metrics;
  details.hidden = !metrics;
  $('#classic').href = '/classic.html' + location.hash;
  if (metrics) {
    updateMonitor();
    monitor.observe(el.sysinfoBar, { attributeFilter: ['title'], childList: true });
  }
  panel.showModal();
}

$('#monitorBtn').onclick = () => showPanel(true);
$('#moreTools').onclick = () => showPanel(false);
$('#closePanel').onclick = () => panel.close();
panel.onclose = () => monitor.disconnect();
panel.onclick = (event) => {
  const rect = panel.getBoundingClientRect();
  if (event.clientX < rect.left || event.clientX > rect.right || event.clientY < rect.top || event.clientY > rect.bottom) {
    if (event.detail) panel.close();
  }
};

const storedPins = readOption('pins', []);
const pins = new Set(Array.isArray(storedPins) ? storedPins : []);
const QUICK_NEW_AGENTS = [
  ['agy', 'AGY'],
  ['codex', 'Codex'],
  ['opencode', 'OpenCode'],
];
const quickNewBar = document.createElement('div');
quickNewBar.className = 'quick-new-bar';
quickNewBar.setAttribute('role', 'group');
quickNewBar.setAttribute('aria-label', '快捷新建智能体会话');
const pinList = document.createElement('div');
pinList.className = 'pinned-list';
($('.sidebar-top-controls') || $('.sessions-heading') || el.sessions).before(quickNewBar);
($('.sessions-heading') || el.sessions).before(pinList);

const extraNew = document.createElement('select');
extraNew.className = 'extra-new';
extraNew.setAttribute('aria-label', '更多新建');
extraNew.add(new Option('更多新建', ''));
extraNew.onchange = () => {
  const id = extraNew.value;
  extraNew.selectedIndex = 0;
  if (id) void openNewSessionForBackend(id);
  setDrawer(false);
};
quickNewBar.after(extraNew);
placeCollabSidebarEntry();

function syncQuickNewBar() {
  const enabled = enabledBackendList();
  const ordered = [...QUICK_NEW_AGENTS.filter(([id]) => enabled.some(([key]) => key === id)),
    ...enabled.filter(([id]) => !QUICK_NEW_AGENTS.some(([key]) => key === id))];
  const activeAgents = ordered.slice(0, 3);
  const extra = ordered.slice(3);
  if (extraNew.dataset.ids !== extra.map(([id]) => id).join(',')) {
    extraNew.dataset.ids = extra.map(([id]) => id).join(',');
    extraNew.hidden = !extra.length;
    extraNew.options.length = 1;
    for (const [id,label] of extra) extraNew.add(new Option(label, id));
  }
  quickNewBar.hidden = activeAgents.length === 0;
  if (quickNewBar.hidden) return;
  const renderedIds = [...quickNewBar.querySelectorAll('.quick-new-btn')].map((btn) => btn.dataset.backend);
  if (renderedIds.join(',') !== activeAgents.map(([id]) => id).join(',')) {
    quickNewBar.replaceChildren();
    for (const [id, label] of activeAgents) {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'quick-new-btn';
      btn.dataset.backend = id;
      btn.innerHTML = `${agentIcon(id)}<span>${label}</span>`;
      btn.onclick = () => {
        void openNewSessionForBackend(id);
        setDrawer(false);
      };
      quickNewBar.append(btn);
    }
  }
  const currentSummary = state.current?.id
    ? (findSessionSummary(state.backend, state.current.id) || state.current)
    : null;
  const onEmpty = Boolean(
    (state.current && isEmptyNewSession(state.backend, state.current.id, currentSummary)) ||
    (!state.current && state.creatingChatBackend === state.backend)
  );
  for (const btn of quickNewBar.querySelectorAll('.quick-new-btn')) {
    const id = btn.dataset.backend;
    const label = backendLabel(id);
    const isActive = onEmpty && state.backend === id;
    btn.classList.toggle('active', isActive);
    btn.setAttribute('aria-pressed', String(isActive));
    const resolved = resolveBackendDefaults(id, state.modelsByBackend.get(id));
    const summary = resolved.model
      ? (resolved.effort ? `${resolved.model} · ${resolved.effort}` : resolved.model)
      : '';
    btn.title = summary
      ? `新建 ${label} 会话（默认：${summary}）`
      : `新建 ${label} 会话（填入默认模型）`;
  }
}

function renderPins() {
  pinList.replaceChildren();
  if (!pins.size || state.showArchived || state.searchQuery) return;
  for (const [backend] of enabledBackendList()) {
    for (const item of sessionList(backend)) {
      const key = sessionCacheKey(backend, item.id);
      if (!pins.has(key) || isEmptyNewSession(backend, item.id, item)) continue;
      const button = document.createElement('button');
      button.innerHTML = agentIcon(backend) + '<span></span>';
      button.querySelector('span').textContent = item.title || '新对话';
      button.onclick = () => {
        void switchBackend(backend, { targetSessionId: item.id });
        setDrawer(false);
      };
      const remove = document.createElement('button');
      remove.textContent = '×';
      remove.title = '取消置顶';
      remove.setAttribute('aria-label', remove.title);
      remove.onclick = () => togglePin(key);
      pinList.append(button, remove);
    }
  }
}

function togglePin(key) {
  if (pins.has(key)) pins.delete(key);
  else pins.add(key);
  saveOption('pins', [...pins]);
  renderPins();
  for (const button of el.sessions.querySelectorAll('.studio-pin')) {
    const row = button.closest('.session');
    button.title = pins.has(sessionCacheKey(row.dataset.backend, row.dataset.id)) ? '取消置顶' : '置顶';
  }
}

let menuRow = null;
let menuTimer = null;
let press = null;
let suppressTap = false;

function cancelPendingMenu() {
  clearTimeout(menuTimer);
  press = null;
}

function closeRowMenu() {
  cancelPendingMenu();
  const actions = menuRow?.querySelector('.session-actions');
  if (actions?.isConnected && actions.hidePopover) actions.hidePopover();
  menuRow?.querySelector('.session-main').setAttribute('aria-expanded', 'false');
  menuRow?.classList.remove('show-actions');
  menuRow = null;
}

function openRowMenu(row, left, top) {
  closeRowMenu();
  const actions = row.querySelector('.session-actions');
  if (!row.isConnected || !actions) return;
  menuRow = row;
  row.querySelector('.session-main').setAttribute('aria-expanded', 'true');
  row.classList.add('show-actions');
  if (!actions.showPopover) return;
  actions.popover = 'manual';
  actions.showPopover();
  const bounds = row.getBoundingClientRect();
  const horizontal = left ?? bounds.left + 30;
  const vertical = top ?? bounds.bottom;
  const { offsetWidth, offsetHeight } = actions;
  actions.style.left = `${Math.max(8, Math.min(horizontal, innerWidth - offsetWidth - 8))}px`;
  actions.style.top = `${Math.max(8, vertical + offsetHeight + 12 > innerHeight ? vertical - offsetHeight - 6 : vertical + 6)}px`;
}

el.sessions.addEventListener('contextmenu', (event) => {
  const row = event.composedPath()[0].closest('.session');
  if (!row) return;
  event.preventDefault();
  if (press || suppressTap || event.pointerType === 'touch') return;
  openRowMenu(row, event.clientX, event.clientY);
});

document.addEventListener('pointerdown', (event) => {
  suppressTap = false;
  const source = event.composedPath()[0];
  if (menuRow?.contains(source) && source.closest('.session-actions')) return;
  closeRowMenu();
  if (!event.isPrimary || event.pointerType === 'mouse' || event.button !== 0) return;
  const row = source.closest('#sessions .session:not(.empty-new)');
  if (!row) return;
  press = { id: event.pointerId, left: event.clientX, top: event.clientY };
  menuTimer = setTimeout(() => {
    suppressTap = true;
    openRowMenu(row, event.clientX, event.clientY);
  }, 500);
}, true);

el.sessions.addEventListener('pointermove', (event) => {
  if (press?.id === event.pointerId && Math.hypot(event.clientX - press.left, event.clientY - press.top) > 10) {
    cancelPendingMenu();
  }
}, { passive: true });

for (const name of ['pointerup', 'pointercancel']) {
  document.addEventListener(name, (event) => {
    if (press?.id === event.pointerId) cancelPendingMenu();
  }, true);
}
el.sessions.addEventListener('scroll', closeRowMenu, { passive: true });
window.addEventListener('blur', closeRowMenu);
window.addEventListener('resize', closeRowMenu);

el.sessions.addEventListener('click', (event) => {
  if (suppressTap && event.detail) {
    suppressTap = false;
    event.preventDefault();
    event.stopPropagation();
    return;
  }
  const source = event.composedPath()[0];
  const row = source.closest('.session');
  if (!row) return;
  const isMenu = source.closest('.session-actions');
  const button = source.closest('button');
  if (isMenu && (!button || menuRow !== row)) {
    event.stopPropagation();
    return;
  }
  closeRowMenu();
  if (button?.classList.contains('studio-pin')) {
    event.stopPropagation();
    togglePin(sessionCacheKey(row.dataset.backend, row.dataset.id));
  }
}, true);

el.sessions.addEventListener('keydown', (event) => {
  const main = event.composedPath()[0].closest('.session-main');
  if (!main) return;
  if (event.key === 'Enter' || event.key === ' ') {
    event.preventDefault();
    main.click();
  } else if (event.key === 'ContextMenu' || (event.shiftKey && event.key === 'F10')) {
    event.preventDefault();
    const row = main.closest('.session');
    openRowMenu(row);
    row.querySelector('.session-btn')?.focus({ preventScroll: true });
  }
});

el.sessions.addEventListener('focusout', (event) => {
  if (menuRow?.contains(event.composedPath()[0]) && !menuRow.contains(event.relatedTarget)) closeRowMenu();
});

function decorateSessions() {
  if (menuRow && !menuRow.isConnected) closeRowMenu();
  syncQuickNewBar();
  renderPins();
  const format = new Intl.DateTimeFormat('zh-CN', { timeZone: getTimeZone(), month: '2-digit', day: '2-digit', year: 'numeric' });
  const today = format.format(Date.now());
  for (const row of el.sessions.querySelectorAll('.session')) {
    const { backend, id } = row.dataset;
    const key = sessionCacheKey(backend, id);
    const time = row.querySelector('time');
    if (time) {
      const [date, clock] = time.title.split(' ');
      const stamp = Date.parse(time.dateTime);
      const day = Number.isFinite(stamp) ? format.format(stamp) : '';
      const display = day === today ? clock : date;
      if (display && time.textContent !== display) time.textContent = display;
    }
    if (row.querySelector('.agent-symbol')) continue;
    row.insertAdjacentHTML('afterbegin', agentIcon(backend));
    const label = row.querySelector('.session-agent').textContent;
    const model = row.querySelector('.session-meta span[title]')?.title;
    row.title = [label, model, row.querySelector('.session-title').textContent, time?.title].filter(Boolean).join(' · ');
    const main = row.querySelector('.session-main');
    main.tabIndex = 0;
    main.setAttribute('role', 'button');
    const actions = row.querySelector('.session-actions');
    if (!actions) continue;
    main.setAttribute('aria-keyshortcuts', 'ContextMenu Shift+F10');
    main.setAttribute('aria-expanded', 'false');
    actions.setAttribute('role', 'group');
    actions.setAttribute('aria-label', '会话操作');
    if (state.showArchived) continue;
    const pin = document.createElement('button');
    pin.type = 'button';
    pin.className = 'session-btn studio-pin';
    pin.title = pins.has(key) ? '取消置顶' : '置顶';
    pin.innerHTML = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8"><path d="M9 4h6m-5 0-1 6-3 3v2h12v-2l-3-3-1-6m-2 11v6"/></svg>';
    actions.prepend(pin);
  }
}

el.sessions.addEventListener('sessions-rendered', decorateSessions);
el.sessions.addEventListener('session-state-synced', syncQuickNewBar);
el.model?.addEventListener('modelsrendered', syncQuickNewBar);
el.model?.addEventListener('backenddefaultschanged', syncQuickNewBar);
decorateSessions();

function decorateMessage(row) {
  if (!row.matches?.('.msg.assistant') || row.querySelector('.reply-heading')) return;
  const meta = row.querySelector('.msg-meta > span');
  if (!meta) return;
  const heading = document.createElement('div');
  heading.className = 'reply-heading';
  const [name, date] = meta.textContent.split(' · ');
  const label = document.createElement('strong');
  label.textContent = name;
  const model = row.querySelector('.msg-usage-footer')?.textContent.match(/^模型 (.*?) · /)?.[1];
  heading.append(label);
  if (model) {
    const badge = document.createElement('span');
    badge.textContent = model;
    heading.append(badge);
  }
  heading.append(date || '');
  meta.hidden = true;
  row.querySelector('.avatar').innerHTML = agentIcon(state.backend);
  row.querySelector('.msg-body').prepend(heading);
}

new MutationObserver((changes) => {
  for (const change of changes) change.addedNodes.forEach(decorateMessage);
}).observe(el.messages, { childList: true });
el.messages.querySelectorAll('.msg.assistant').forEach(decorateMessage);
