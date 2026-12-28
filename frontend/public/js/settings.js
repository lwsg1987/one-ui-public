import { scheduleComposerRedactionPreview } from './vault.js';
import { openModelAccess, closeModelAccess } from './model-access.js';
import { api } from './api.js';
import { sessionsListCacheKey } from './cache.js';
import { BACKEND_LIST, THEME_OPTIONS, applyTheme } from './config.js';
import { toast } from './diagnostics.js';
import { el } from './dom.js';
import { renderMessages } from './messages.js';
import { renderBackendSelect } from './models.js';
import { loadQuota } from './quota.js';
import { SOUND_PRESETS, normalizeSoundPreset, playNotificationSound } from './notify.js';
import { ensureSingleEmptyNewSession, switchBackend } from './sessions.js';
import { renderSessions, refreshSidebar, loadSessions } from './sidebar.js';
import { state, enabledBackendList } from './state.js';
import { saveSettings } from './storage.js';
import { loadSysinfo } from './sysinfo.js';
import { esc, getTimeZone, isValidTimeZone, setActiveTimeZone } from './utils.js';

const TIMEZONE_CUSTOM_VALUE = '__custom__';
const TIMEZONE_PRESETS = [
  ['', '跟随服务端默认'],
  ['Asia/Shanghai', 'Asia/Shanghai · 北京 / 上海 (UTC+8)'],
  ['Asia/Hong_Kong', 'Asia/Hong_Kong · 香港 (UTC+8)'],
  ['Asia/Taipei', 'Asia/Taipei · 台北 (UTC+8)'],
  ['Asia/Singapore', 'Asia/Singapore · 新加坡 (UTC+8)'],
  ['Asia/Tokyo', 'Asia/Tokyo · 东京 (UTC+9)'],
  ['Asia/Seoul', 'Asia/Seoul · 首尔 (UTC+9)'],
  ['Asia/Kolkata', 'Asia/Kolkata · 印度 (UTC+5:30)'],
  ['Europe/London', 'Europe/London · 伦敦'],
  ['Europe/Berlin', 'Europe/Berlin · 柏林'],
  ['Europe/Paris', 'Europe/Paris · 巴黎'],
  ['America/New_York', 'America/New_York · 纽约'],
  ['America/Chicago', 'America/Chicago · 芝加哥'],
  ['America/Los_Angeles', 'America/Los_Angeles · 洛杉矶'],
  ['Australia/Sydney', 'Australia/Sydney · 悉尼'],
  ['UTC', 'UTC · 协调世界时'],
  [TIMEZONE_CUSTOM_VALUE, '自定义 IANA 时区…'],
];

function formatClockPreview(timeZone) {
  try {
    return new Date().toLocaleString('zh-CN', {
      timeZone,
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      hour12: false,
    });
  } catch {
    return '';
  }
}

function selectedTimezoneValue() {
  if (!el.timezoneSelect) return state.savedTimeZone || '';
  if (el.timezoneSelect.value === TIMEZONE_CUSTOM_VALUE) {
    return (el.timezoneCustomInput?.value || '').trim();
  }
  return el.timezoneSelect.value;
}

let timezoneSaving = false;
let timezoneDirty = false;
let timezoneReqSeq = 0;

function updateTimezonePreview() {
  if (!el.timezonePreview) return;
  const active = state.timeZone || getTimeZone();
  const isCustom = el.timezoneSelect?.value === TIMEZONE_CUSTOM_VALUE;
  const pending = selectedTimezoneValue();
  if (isCustom && !pending) {
    el.timezonePreview.textContent = `当前生效：${active} · 请输入标准 IANA 时区名称`;
    return;
  }
  if (pending && !isValidTimeZone(pending)) {
    el.timezonePreview.textContent = `无效时区：${pending}（请输入标准 IANA 名称，如 Europe/Berlin）`;
    return;
  }
  const effective = pending || state.defaultTimeZone || active;
  const clock = formatClockPreview(effective);
  const unchanged = pending === (state.savedTimeZone || '');
  if (unchanged) {
    const modeNote = pending ? '' : `（跟随默认）`;
    el.timezonePreview.textContent = `当前生效：${effective}${modeNote}${clock ? ` · ${clock}` : ''}`;
  } else {
    const targetLabel = pending ? effective : `跟随默认 (${effective})`;
    el.timezonePreview.textContent = `当前生效：${active} → 待保存：${targetLabel}${clock ? ` · ${clock}` : ''}`;
  }
}

function renderTimezoneSettings() {
  if (!el.timezoneSelect) return;
  const defaultLabel = state.defaultTimeZone
    ? `跟随服务端默认（${state.defaultTimeZone}）`
    : '跟随服务端默认';
  el.timezoneSelect.innerHTML = TIMEZONE_PRESETS
    .map(([val, label]) => `<option value="${esc(val)}">${esc(val === '' ? defaultLabel : label)}</option>`)
    .join('');

  const saved = state.savedTimeZone || '';
  const isPreset = TIMEZONE_PRESETS.some(([val]) => val === saved && val !== TIMEZONE_CUSTOM_VALUE);
  if (isPreset) {
    el.timezoneSelect.value = saved;
    el.timezoneCustomInput?.classList.add('hidden');
  } else {
    el.timezoneSelect.value = TIMEZONE_CUSTOM_VALUE;
    if (el.timezoneCustomInput) {
      el.timezoneCustomInput.value = saved;
      el.timezoneCustomInput.classList.remove('hidden');
    }
  }

  el.timezoneSelect.onchange = () => {
    timezoneDirty = true;
    const isCustom = el.timezoneSelect.value === TIMEZONE_CUSTOM_VALUE;
    if (el.timezoneCustomInput) {
      el.timezoneCustomInput.classList.toggle('hidden', !isCustom);
      if (isCustom) el.timezoneCustomInput.focus();
    }
    updateTimezonePreview();
  };
  if (el.timezoneCustomInput) {
    el.timezoneCustomInput.oninput = () => {
      timezoneDirty = true;
      updateTimezonePreview();
    };
  }
  updateTimezonePreview();
}

function renderNotifySettings() {
  if (!el.notifySoundToggle || !el.notifySoundSelect) return;
  const enabled = state.settings.notifySoundEnabled !== false;
  const soundId = normalizeSoundPreset(state.settings.notifySound);
  el.notifySoundToggle.checked = enabled;
  el.notifySoundSelect.innerHTML = SOUND_PRESETS
    .map(([id, label, desc]) => `<option value="${esc(id)}">${esc(label)} · ${esc(desc)}</option>`)
    .join('');
  el.notifySoundSelect.value = soundId;
  el.notifySoundSelect.disabled = !enabled;

  el.notifySoundToggle.onchange = () => {
    const nextEnabled = Boolean(el.notifySoundToggle.checked);
    state.settings = { ...state.settings, notifySoundEnabled: nextEnabled };
    saveSettings(state.settings);
    el.notifySoundSelect.disabled = !nextEnabled;
    toast(nextEnabled ? '已开启完成提示音' : '已关闭完成提示音', 'ok');
    if (nextEnabled) playNotificationSound(state.settings.notifySound, { force: true });
  };

  el.notifySoundSelect.onchange = () => {
    const nextSound = normalizeSoundPreset(el.notifySoundSelect.value);
    state.settings = { ...state.settings, notifySound: nextSound };
    saveSettings(state.settings);
    playNotificationSound(nextSound, { force: true });
  };

  if (el.notifySoundPreview) {
    el.notifySoundPreview.onclick = () => {
      const nextSound = normalizeSoundPreset(el.notifySoundSelect.value);
      playNotificationSound(nextSound, { force: true });
    };
  }
}

function renderSettings() {
  el.settingsThemes.innerHTML = THEME_OPTIONS.map(([id, label, description]) => `
    <button class="theme-option ${state.settings.theme === id ? 'active' : ''}" type="button" data-theme="${id}" aria-pressed="${state.settings.theme === id}">
      <span class="theme-swatch theme-swatch-${id}"><i></i><i></i><i></i></span>
      <span class="theme-option-copy"><b>${label}</b><small>${description}</small></span>
      <span class="theme-check">✓</span>
    </button>
  `).join('');
  el.settingsThemes.querySelectorAll('[data-theme]').forEach((button) => {
    button.onclick = () => {
      const theme = button.dataset.theme;
      state.settings = { ...state.settings, theme };
      saveSettings(state.settings);
      applyTheme(theme);
      el.settingsThemes.querySelectorAll('[data-theme]').forEach(option => {
        const active = option === button;
        option.classList.toggle('active', active);
        option.setAttribute('aria-pressed', String(active));
      });
      toast(`已切换为「${button.querySelector('b')?.textContent || theme}」主题`, 'ok');
    };
  });

  el.settingsAgents.innerHTML = BACKEND_LIST.map(([id, label]) => `
    <label class="agent-setting" for="agentSetting-${id}">
      <span class="agent-setting-main"><span class="dot ${id}"></span><span><b>${label}</b><small>${label} 智能体</small></span></span>
      <input id="agentSetting-${id}" type="checkbox" data-agent="${id}" ${state.settings.agents[id] !== false ? 'checked' : ''}>
      <span class="switch-track" aria-hidden="true"></span>
    </label>
  `).join('');
  el.settingsAgents.querySelectorAll('[data-agent]').forEach((input) => {
    input.onchange = () => setAgentEnabled(input.dataset.agent, input.checked);
  });
  if (el.autoArchiveLimitInput) {
    el.autoArchiveLimitInput.value = String(state.autoArchiveLimit || 200);
  }
  renderNotifySettings();
  renderTimezoneSettings();
}

async function loadTimezoneSettings(seq) {
  try {
    const res = await api('/api/settings/timezone');
    if (seq !== timezoneReqSeq) return;
    if (typeof res?.defaultTimeZone === 'string') {
      state.defaultTimeZone = res.defaultTimeZone.trim();
    }
    if (typeof res?.savedTimeZone === 'string') {
      state.savedTimeZone = res.savedTimeZone.trim();
    }
    if (typeof res?.timeZone === 'string' && res.timeZone.trim()) {
      state.timeZone = setActiveTimeZone(res.timeZone.trim());
    }
    if (!timezoneDirty) {
      renderTimezoneSettings();
    } else {
      updateTimezonePreview();
    }
  } catch (err) {
    if (seq === timezoneReqSeq && el.timezonePreview) {
      el.timezonePreview.textContent = `当前生效：${state.timeZone || getTimeZone()}（读取服务端时区失败）`;
    }
  }
}

export async function saveTimezone() {
  if (timezoneSaving || !el.timezoneSelect || !el.timezoneSave) return;
  const raw = selectedTimezoneValue();
  if (el.timezoneSelect.value === TIMEZONE_CUSTOM_VALUE && !raw) {
    toast('请输入自定义 IANA 时区，例如 Europe/Berlin', 'error');
    el.timezoneCustomInput?.focus();
    return;
  }
  if (raw && !isValidTimeZone(raw)) {
    toast(`无效的时区标识：${raw}`, 'error');
    el.timezoneCustomInput?.focus();
    return;
  }
  timezoneSaving = true;
  const seq = ++timezoneReqSeq;
  el.timezoneSave.disabled = true;
  el.timezoneSelect.disabled = true;
  if (el.timezoneCustomInput) el.timezoneCustomInput.disabled = true;
  el.timezoneSave.textContent = '保存中…';

  let res;
  try {
    res = await api('/api/settings/timezone', {
      method: 'PATCH',
      body: JSON.stringify({ timeZone: raw }),
    });
  } catch (err) {
    toast(`保存时区失败：${err.message}`, 'error');
    return;
  } finally {
    timezoneSaving = false;
    el.timezoneSave.disabled = false;
    el.timezoneSelect.disabled = false;
    if (el.timezoneCustomInput) el.timezoneCustomInput.disabled = false;
    el.timezoneSave.textContent = '保存';
  }

  if (seq !== timezoneReqSeq) return;
  timezoneDirty = false;
  state.timezoneVersion++;
  state.savedTimeZone = typeof res?.savedTimeZone === 'string' ? res.savedTimeZone.trim() : raw;
  if (typeof res?.defaultTimeZone === 'string') {
    state.defaultTimeZone = res.defaultTimeZone.trim();
  }
  const effective = typeof res?.timeZone === 'string' && res.timeZone.trim()
    ? res.timeZone.trim()
    : (raw || state.defaultTimeZone || state.timeZone);
  state.timeZone = setActiveTimeZone(effective);
  state.settings = { ...state.settings, timeZone: effective };
  saveSettings(state.settings);

  renderTimezoneSettings();
  state.lastSessionsRenderKey = '';
  renderSessions();
  if (state.current) renderMessages(false);
  void Promise.allSettled([loadQuota(true), loadSysinfo()]);
  toast(state.savedTimeZone ? `时区已更新为 ${effective}` : `已恢复跟随服务端默认时区（${effective}）`, 'ok');
}

async function loadAutoArchiveSettings() {
  const before = el.autoArchiveLimitInput?.value;
  const seq = timezoneReqSeq;
  try {
    const res = await api('/api/settings/auto-archive');
    const maxSessions = Number(res?.maxSessions);
    if (Number.isInteger(maxSessions) && maxSessions >= 10 && maxSessions <= 5000) {
      state.autoArchiveLimit = maxSessions;
      if (seq === timezoneReqSeq && el.autoArchiveLimitInput?.value === before) el.autoArchiveLimitInput.value = String(maxSessions);
    }
  } catch {}
}

export async function saveAutoArchiveLimit() {
  if (!el.autoArchiveLimitInput || !el.autoArchiveLimitSave) return;
  const raw = Number(el.autoArchiveLimitInput.value);
  if (!Number.isFinite(raw) || !Number.isInteger(raw) || raw < 10 || raw > 5000) {
    toast('自动归档上限请输入 10–5000 之间的整数', 'error');
    el.autoArchiveLimitInput.focus();
    return;
  }
  el.autoArchiveLimitSave.disabled = true;
  el.autoArchiveLimitSave.textContent = '保存中…';
  try {
    const res = await api('/api/settings/auto-archive', {
      method: 'PATCH',
      body: JSON.stringify({ maxSessions: raw }),
    });
    const saved = Number(res?.maxSessions || raw);
    state.autoArchiveLimit = saved;
    el.autoArchiveLimitInput.value = String(saved);
    const archivedCount = Number(res?.archived || 0);
    if (archivedCount > 0) {
      for (const [b] of enabledBackendList()) {
        state.sessionsByBackend.delete(sessionsListCacheKey(b, false));
        state.sessionsByBackend.delete(sessionsListCacheKey(b, true));
      }
      state.lastSessionsRenderKey = '';
      void refreshSidebar();
      toast(`已保存：超过 ${saved} 条自动归档（本次归档 ${archivedCount} 条）`, 'ok');
    } else {
      toast(`已保存：超过 ${saved} 条自动归档`, 'ok');
    }
  } catch (err) {
    toast(`保存失败：${err.message}`, 'error');
  } finally {
    el.autoArchiveLimitSave.disabled = false;
    el.autoArchiveLimitSave.textContent = '保存';
  }
}

let reviewSeq = 0;
async function syncReviewMode(mode) {
  const select = document.getElementById('redactionMode');
  const status = document.getElementById('redactionModeStatus');
  if (!select) return;
  const seq = ++reviewSeq;
  select.disabled = true;
  status.textContent = mode ? '正在保存…' : '正在读取…';
  try {
    const data = await api('/api/settings/redaction-review', mode
      ? { method: 'PATCH', body: JSON.stringify({ mode }) } : {});
    if (seq !== reviewSeq) return;
    select.value = select.dataset.saved = data.mode;
    select.onchange = () => syncReviewMode(select.value);
    status.textContent = {
      off: '内置检测已关闭，手工密码本和自定义规则仍生效',
      local: '8 条严格规则自动脱敏，不调用复核模型',
      ai: '启用本机 Privacy Filter Q4 和凭据规则',
    }[data.mode];
    state.redactionHasRules = null;
    scheduleComposerRedactionPreview();
    select.disabled = false;
  } catch (err) {
    if (seq !== reviewSeq) return;
    status.textContent = err.message;
    if (select.dataset.saved) {
      select.value = select.dataset.saved;
      select.disabled = false;
    }
  }
}

function initSectionNavigation() {
  const body = el.settingsModal.querySelector('.settings-body');
  if (el.settingsModal.querySelector('.settings-nav')) return;
  const nav = document.createElement('nav');
  nav.className = 'settings-nav';
  nav.setAttribute('aria-label', '设置分区');
  const labels = { '强调色':'外观', '主题配色':'外观', '发送前凭据保护':'凭据保护', '时区设置':'时区' };
  body.querySelectorAll('.settings-section').forEach(section => {
    const button = document.createElement('button');
    button.type = 'button';
    const title = section.querySelector('b').textContent;
    button.textContent = labels[title] || title;
    button.onclick = () => {
      section.tabIndex = -1;
      section.focus({ preventScroll: true });
      body.scrollTop += section.getBoundingClientRect().top - body.getBoundingClientRect().top - 12;
      nav.querySelector('[aria-current]')?.removeAttribute('aria-current');
      button.setAttribute('aria-current', 'location');
    };
    nav.append(button);
  });
  body.before(nav);
}

export function openSettings() {
  initSectionNavigation();
  timezoneDirty = false;
  const seq = ++timezoneReqSeq;
  renderSettings();
  el.settingsModal.classList.remove('hidden');
  void openModelAccess();
  void syncReviewMode();
  void loadTimezoneSettings(seq);
  void loadAutoArchiveSettings();
}

export function closeSettings() {
  closeModelAccess();
  el.settingsModal.classList.add('hidden');
}

function setAgentEnabled(id, enabled) {
  const currentEnabled = enabledBackendList().map(([backend]) => backend);
  if (!enabled && currentEnabled.length <= 1) {
    toast('至少保留一个启用中的智能体', 'info');
    document.getElementById('agentSetting-' + id).checked = !enabled;
    return;
  }
  if (!enabled && id === state.backend && state.running) {
    toast('当前智能体正在执行，请完成后再关闭', 'info');
    document.getElementById('agentSetting-' + id).checked = !enabled;
    return;
  }

  state.settings = {
    ...state.settings,
    agents: { ...state.settings.agents, [id]: enabled },
  };
  saveSettings(state.settings);
  renderBackendSelect();
  renderSessions();
  if (enabled) void loadSessions(id).catch(() => {});

  if (!enabled && id === state.backend) {
    const next = enabledBackendList().find(([backend]) => backend !== id)?.[0];
    if (next) void switchBackend(next);
  } else if (!enabled) {
    void ensureSingleEmptyNewSession({ preferredBackend: state.backend });
  }
}
