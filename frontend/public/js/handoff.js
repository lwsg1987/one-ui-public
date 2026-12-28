import { scheduleComposerRedactionPreview } from './vault.js';
import { api } from './api.js';
import { findSessionSummary, prefetchSession } from './cache.js';
import { backendLabel } from './config.js';
import { toast } from './diagnostics.js';
import { el } from './dom.js';
import { renderPendingAttachments, updateComposerAvailability, autoResizeInput } from './input.js';
import { renderBackendSelect, loadModels, resolveBackendDefaults } from './models.js';
import { loadQuota } from './quota.js';
import { deleteRedundantEmptySessions, ensureSingleEmptyNewSession, loadSession } from './sessions.js';
import { setDrawer, loadSessions, resetSidebarFilters } from './sidebar.js';
import { stopEvents } from './sse.js';
import { state, enabledBackendList } from './state.js';
import { getBackendDefaults, rememberLocation } from './storage.js';

export function openHandoffModal(backend, targetSid) {
  const sessMeta = findSessionSummary(backend, targetSid);
  state.handoffBackend = backend;
  state.handoffSessionId = targetSid;

  const others = enabledBackendList().filter(([id]) => id !== backend);
  if (!others.length) return toast('请先在设置中启用其他智能体', 'info');
  if (!others.some(([id]) => id === state.handoffTarget)) {
    state.handoffTarget = others[0][0];
  }
  const renderTargetBtns = () => {
    el.handoffTargets.innerHTML = others
      .map(([id, label]) => {
        const info = state.backends[id];
        const dotClass = info ? (info.ok ? 'ok' : 'err') : '';
        return `<button type="button" class="handoff-target-btn ${id === state.handoffTarget ? 'active' : ''}" data-target="${id}"><span class="dot ${dotClass}"></span><span>${label}</span></button>`;
      })
      .join('');
    el.handoffTargets.querySelectorAll('button').forEach((btn) => {
      btn.onclick = () => {
        state.handoffTarget = btn.dataset.target;
        renderTargetBtns();
      };
    });
  };
  el.handoffSubtitle.textContent = `转交 ${backendLabel(backend)} 会话「${sessMeta?.title || targetSid}」的上下文`;
  renderTargetBtns();
  el.handoffNote.value = '';
  setDrawer(false);
  el.handoffModal.classList.remove('hidden');
  el.handoffNote.focus();
}

export function closeHandoffModal() {
  el.handoffModal.classList.add('hidden');
}

export async function executeHandoff(autoSend) {
  const fromSessionId = state.handoffSessionId || state.current?.id || '';
  if (!fromSessionId || !state.handoffTarget) return;
  const fromBackend = state.handoffBackend;
  const toBackend = state.handoffTarget;
  const recentCount = Number(el.handoffCount.value || 6);
  const note = el.handoffNote.value.trim();

  let navToken = null;
  el.handoffFillBtn.disabled = true;
  el.handoffSendBtn.disabled = true;
  try {
    const hasTargetCatalog = state.modelsByBackend.has(toBackend);
    const rememberedTarget = getBackendDefaults(toBackend);
    const targetDefaults = hasTargetCatalog
      ? resolveBackendDefaults(toBackend)
      : {
          model: typeof rememberedTarget.model === 'string' ? rememberedTarget.model.trim() : '',
          effort: typeof rememberedTarget.effort === 'string' ? rememberedTarget.effort.trim() : '',
        };
    const res = await api('/api/handoff', {
      method: 'POST',
      body: JSON.stringify({
        fromBackend,
        fromSessionId,
        toBackend,
        recentCount,
        note,
        autoSend,
        targetModel: targetDefaults.model || '',
        targetEffort: targetDefaults.effort || '',
      }),
    });
    closeHandoffModal();
    rememberLocation(toBackend, res.session.id);

    navToken = ++state.navToken;
    state.runToken++;
    state.navigating = true;
    updateComposerAvailability();
    stopEvents(true);
    state.backend = toBackend;
    state.current = null;
    resetSidebarFilters();
    renderPendingAttachments();
    renderBackendSelect();

    void loadQuota(false, toBackend);
    prefetchSession(res.session.id, toBackend);
    await Promise.all([
      loadModels(toBackend),
      loadSessions(toBackend, false),
    ]);
    if (navToken !== state.navToken) return;
    await loadSession(res.session.id, navToken);
    if (navToken !== state.navToken) return;
    if (res.sent) {
      void ensureSingleEmptyNewSession({ preferredBackend: toBackend });
    } else {
      deleteRedundantEmptySessions(toBackend, res.session.id);
    }

    if (!res.sent && res.prompt) {
      el.input.value = res.prompt;
      scheduleComposerRedactionPreview();
      autoResizeInput();
      el.input.focus();
      if (res.sendError) {
        toast(`已创建 ${res.toLabel} 会话但自动发送失败（${res.sendError}），内容已填入输入框可直接重发`, 'error');
      } else {
        toast(`已切换到 ${res.toLabel} 并填入转交上下文，可微调后发送`, 'ok');
      }
    } else {
      toast(`已成功转交给 ${res.toLabel} 执行`, 'ok');
    }
  } catch (err) {
    toast(`转交失败：${err.message}`, 'error');
  } finally {
    el.handoffFillBtn.disabled = false;
    el.handoffSendBtn.disabled = false;
    if (navToken !== null && navToken === state.navToken) {
      state.navigating = false;
      updateComposerAvailability();
    }
  }
}
