import { api } from './api.js';
import {
  isEmptyNewSession, nextResourceSeq, isLatestResourceSeq, setSessionDetailCache,
} from './cache.js';
import { backendLabel } from './config.js';
import { toast } from './diagnostics.js';
import { el } from './dom.js';
import { updateComposerAvailability } from './input.js';
import { describeModel, effortOptions } from './model_options.js';
import { state, enabledBackendList } from './state.js';
import { getBackendDefaults, rememberBackendDefaults } from './storage.js';
import { esc, setActiveTimeZone } from './utils.js';

function backendStatus(info) {
  if (!info) return '检测中';
  if (info.transport === 'http') return info.ok ? '服务在线' : '服务不可用';
  return info.ok ? '已检测到 CLI' : '未检测到 CLI';
}

export function renderBackendSelect() {
  el.backend.innerHTML = enabledBackendList().map(([id, label]) => {
    const info = state.backends[id];
    const status = backendStatus(info);
    const text = info && !info.ok ? `${label} (${status})` : label;
    return `<option value="${id}" aria-label="${label} · ${status}">${text}</option>`;
  }).join('');
  el.backend.value = state.backend;
  const currentInfo = state.backends[state.backend];
  const currentStatus = !currentInfo ? 'unknown' : currentInfo.ok ? 'ok' : 'err';
  const currentLabel = backendLabel(state.backend);
  const statusText = backendStatus(currentInfo);
  el.backend.dataset.status = currentStatus;
  el.backend.title = `当前智能体：${currentLabel}（${statusText}）· 模型和思考档位会按智能体分别记住`;
  syncModelRefreshState();
}

export function renderEfforts(selectedEffort) {
  const selectedModel = state.models.find((m) => m.id === el.model.value);
  const modelLabel = selectedModel?.name || selectedModel?.id || (state.models.length ? '请选择可用渠道' : '');
  const compactLabel = selectedModel && describeModel(selectedModel, state.backend);
  el.compactModel.textContent = compactLabel ? `${compactLabel.provider}\n${compactLabel.name}` : modelLabel;
  el.model.title = modelLabel;
  const { list, target } = effortOptions(selectedModel, selectedEffort, state);

  const key = list.map((val) => `${val}:${state.effortLabels[val] || ''}`).join('|');
  if (key !== state.lastEffortsKey || !el.effort.options.length) {
    state.lastEffortsKey = key;
    el.effort.innerHTML = list
      .map((val) => {
        const label = state.effortLabels[val] ? `${val} (${state.effortLabels[val]})` : val;
        return `<option value="${esc(val)}">${esc(label)}</option>`;
      })
      .join('');
  }
  if (el.effort.value !== target) el.effort.value = target;
  el.model.dispatchEvent(new Event('modelsrendered'));
}

export function selectModel(id, effort = el.effort.value) {
  if (isRefreshingModels()) return;
  if (!state.models.some((model) => model.id === id)) return;
  el.model.value = id;
  state.agySelectionRequired = false;
  renderEfforts(effort);
  saveSelectedModel();
}

export function resolveBackendDefaults(backend, modelsPayload = state.modelsByBackend.get(backend)) {
  const list = Array.isArray(modelsPayload?.models) ? modelsPayload.models : [];
  const remembered = getBackendDefaults(backend);
  const rememberedModel = typeof remembered.model === 'string' ? remembered.model.trim() : '';
  const rememberedEffort = typeof remembered.effort === 'string' ? remembered.effort.trim() : '';
  const rawServerModel = typeof modelsPayload?.defaultModel === 'string' ? modelsPayload.defaultModel.trim() : '';
  const serverEffort = typeof modelsPayload?.defaultEffort === 'string' && modelsPayload.defaultEffort.trim()
    ? modelsPayload.defaultEffort.trim()
    : 'high';

  let model = '';
  if (list.length) {
    if (rememberedModel && list.some((m) => m.id === rememberedModel)) {
      model = rememberedModel;
    } else if (rawServerModel && list.some((m) => m.id === rawServerModel)) {
      model = rawServerModel;
    } else {
      model = list[0]?.id || '';
    }
  } else {
    model = rememberedModel || rawServerModel || '';
  }

  let effort = rememberedEffort || serverEffort;
  if (list.length) {
    const selectedModel = list.find((m) => m.id === model);
    effort = effortOptions(selectedModel, rememberedEffort, {
      efforts: Array.isArray(modelsPayload?.efforts) ? modelsPayload.efforts : [],
      defaultEffort: serverEffort,
    }).target;
  }

  return { model, effort };
}

export function saveSelectedModel() {
  const backend = state.backend;
  const model = el.model.value;
  const effort = el.effort.value;
  if (!model || !effort) return;
  rememberBackendDefaults(backend, { model, effort });
  state.defaultModel = model;
  state.defaultEffort = effort;
  if (state.current && isEmptyNewSession(backend, state.current.id, state.current)) {
    state.current.model = model;
    state.current.effort = effort;
    const { messages, ...session } = state.current;
    setSessionDetailCache(backend, state.current.id, {
      session,
      messages: Array.isArray(messages) ? messages : [],
      redactionMap: state.currentRedactionMap,
    });
  }
  el.model?.dispatchEvent?.(new Event('backenddefaultschanged'));
}

export function renderModels(selectedModel, selectedEffort) {
  if (!state.models.length) {
    state.agySelectionRequired = state.backend === 'agy' && Boolean(selectedModel || state.current?.model);
    const emptyKey = `__empty__:${state.backend}`;
    if (state.lastModelsKey !== emptyKey || !el.model.options.length) {
      state.lastModelsKey = emptyKey;
      const unavailable = state.modelsByBackend.get(state.backend)?.unavailableReason || '无可用模型';
      el.model.innerHTML = `<option value="">${esc(unavailable)}</option>`;
    }
    renderEfforts(selectedEffort);
    return;
  }

  const fallback = state.models.some((m) => m.id === state.defaultModel) ? state.defaultModel : state.models[0].id;
  const selectedExists = state.models.some((m) => m.id === selectedModel);
  const missingChannel = state.backend === 'agy' && !selectedExists && /^gemini-api[:/]/i.test(selectedModel);
  state.agySelectionRequired = Boolean(missingChannel);
  const targetModel = missingChannel ? '' : selectedExists ? selectedModel : fallback;

  const key = String(Boolean(missingChannel)) + state.models.map((m) => `${m.id}:${m.name}`).join('|');
  if (key !== state.lastModelsKey || !el.model.options.length) {
    state.lastModelsKey = key;
    el.model.innerHTML = (missingChannel ? '<option value="" disabled>请选择订阅模型</option>' : '') + state.models
      .map((m) => `<option value="${esc(m.id)}">${esc(m.name)}</option>`)
      .join('');
  }
  if (el.model.value !== targetModel) el.model.value = targetModel;
  renderEfforts(selectedEffort);
}

export async function loadHealth() {
  const tzVersion = state.timezoneVersion;
  try {
    const h = await api('/api/health');
    state.backends = Object.fromEntries((h.backends || []).map((x) => [x.id, x]));
    if (typeof h.version === 'string' && h.version.trim()) {
      const normalized = h.version.trim().replace(/^one-ui-/i, '');
      const displayVersion = normalized.startsWith('v') ? normalized : `v${normalized}`;
      const brandVer = document.querySelector('.brand-ver');
      if (brandVer && normalized) {
        brandVer.textContent = displayVersion;
        brandVer.title = `当前后端版本：${displayVersion}`;
      }
    }
    if (typeof h.workspaceDir === 'string' && h.workspaceDir.trim()) {
      state.workspaceDir = h.workspaceDir.trim();
      const brandSub = document.querySelector('.brand-info small');
      if (brandSub) brandSub.title = `工作区：${state.workspaceDir}`;
    }
    if (tzVersion === state.timezoneVersion && typeof h.timeZone === 'string' && h.timeZone.trim()) {
      state.timeZone = setActiveTimeZone(h.timeZone);
    }
    renderBackendSelect();
  } catch (err) {
    toast(err.message, 'error');
  }
}

export function applyModelsPayload(backend, r, { preserveSelection = false } = {}) {
  if (!r || backend !== state.backend) return;
  const prevModel = preserveSelection ? el.model.value : '';
  const prevEffort = preserveSelection ? el.effort.value : '';
  state.models = r.models || [];
  state.agyUnavailable = backend === 'agy' ? (r.unavailable || []) : [];
  if (state.agyUnavailable.length) toast(state.agyUnavailable.join('、') + ' 模型暂不可用，请核对所选渠道', 'info');
  const remembered = getBackendDefaults(backend);
  const resolved = resolveBackendDefaults(backend, r);
  state.defaultModel = resolved.model;
  state.defaultEffort = resolved.effort;
  state.efforts = r.efforts || [];
  state.effortLabels = r.effortLabels || {};
  const sessionPreferences = state.current && !isEmptyNewSession(backend, state.current.id, state.current)
    ? state.current
    : null;
  renderModels(
    (preserveSelection && prevModel && (backend === 'agy' || state.models.some((m) => m.id === prevModel))
      ? prevModel : '') || sessionPreferences?.model || (backend === 'agy' && remembered.model) || state.defaultModel,
    (preserveSelection && prevEffort) || sessionPreferences?.effort || state.defaultEffort
  );
}

export const MODELS_CACHE_TTL_MS = 5 * 60 * 1000;

const manualModelLoads = new Map();

export async function loadModels(backend, options = {}) {
  const pending = manualModelLoads.get(backend);
  if (pending) return pending;
  const request = requestModels(backend, options);
  if (!options.refresh) return request;
  manualModelLoads.set(backend, request);
  try {
    return await request;
  } finally {
    manualModelLoads.delete(backend);
  }
}

async function requestModels(backend, { refresh = false, preserveSelection = false } = {}) {
  const seqKey = `models:${backend}`;
  const seq = nextResourceSeq(seqKey);
  const url = refresh ? `/api/${backend}/models?refresh=1` : `/api/${backend}/models`;
  const r = await api(url);
  if (!isLatestResourceSeq(seqKey, seq)) return null;
  state.modelsByBackend.set(backend, r);
  state.modelsFetchedAt.set(backend, Date.now());
  if (backend !== state.backend) return r;
  applyModelsPayload(backend, r, { preserveSelection });
  return r;
}

export function isRefreshingModels(backend = state.backend) {
  return Boolean(state.refreshingBackends?.has(backend));
}

export function syncModelRefreshState() {
  const busy = isRefreshingModels(state.backend);
  if (el.modelRefreshBtn) {
    el.modelRefreshBtn.disabled = busy;
    el.modelRefreshBtn.classList.toggle('is-loading', busy);
    el.modelRefreshBtn.setAttribute('aria-busy', busy ? 'true' : 'false');
    el.modelRefreshBtn.title = busy ? '正在同步智能体模型清单，请稍候…' : '同步并刷新当前智能体模型清单';
  }
  if (el.model) {
    el.model.disabled = busy;
    el.model.dispatchEvent(new Event('modelsrefreshstate'));
  }
  if (el.effort) {
    el.effort.disabled = busy;
  }
  updateComposerAvailability();
}

export async function refreshModels(backend = state.backend) {
  const targetBackend = backend || state.backend;
  if (state.refreshingBackends.has(targetBackend)) return;
  state.refreshingBackends.add(targetBackend);
  syncModelRefreshState();
  try {
    const r = await loadModels(targetBackend, { refresh: true, preserveSelection: true });
    if (!r) return;
    const count = Array.isArray(r.models) ? r.models.length : 0;
    if (r?.unavailableReason) toast(r.unavailableReason, 'info');
    else toast(`已同步并刷新 ${backendLabel(targetBackend)} 模型清单（共 ${count} 个）`, 'ok');
  } catch (err) {
    toast(err?.message || `刷新 ${backendLabel(targetBackend)} 模型清单失败`, 'error');
  } finally {
    state.refreshingBackends.delete(targetBackend);
    syncModelRefreshState();
  }
}
