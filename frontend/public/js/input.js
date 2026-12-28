import { shouldShowStopButton } from './composer_helpers.js';
import { toast } from './diagnostics.js';
import { el } from './dom.js';
import { fileUrl } from './markdown.js';
import { isNearBottom, scrollToBottom } from './messages.js';
import { state } from './state.js';
import { esc, formatBytes } from './utils.js';

let onComposerAvailabilityChange = null;

export function setComposerSyncHooks(hooks = {}) {
  onComposerAvailabilityChange = typeof hooks.onAvailabilityChange === 'function'
    ? hooks.onAvailabilityChange
    : null;
}

export function hasComposerDraft() {
  return Boolean(
    (el.input?.value || '').trim() ||
    state.pendingAttachments.length > 0 ||
    state.uploadingCount > 0
  );
}

export function renderPendingAttachments() {
  const list = state.pendingAttachments;
  const owner = state.attachmentKey;
  el.sessions?.dispatchEvent(new Event('attachment-drafts-changed'));
  if (!list.length && state.uploadingCount <= 0) {
    el.attachList.classList.add('hidden');
    el.attachList.innerHTML = '';
    return;
  }
  el.attachList.classList.remove('hidden');
  const chips = list.map((a, idx) => {
    const thumb = a.is_image
      ? `<img class="attach-thumb" src="${esc(fileUrl(a.path))}" alt="${esc(a.name)}">`
      : '<div class="attach-icon">📄</div>';
    return `
      <div class="attach-chip" title="${esc(a.name)}">
        ${thumb}
        <div class="attach-info">
          <div class="attach-name">${esc(a.name)}</div>
          <div class="attach-size">${esc(formatBytes(a.size))}</div>
        </div>
        <button class="attach-rm" type="button" data-idx="${idx}" title="移除附件" aria-label="移除附件">×</button>
      </div>`;
  });
  if (state.uploadingCount > 0) {
    chips.push(
      `<div class="attach-chip"><div class="attach-icon">⏳</div><div class="attach-info"><div class="attach-name">正在上传 ${state.uploadingCount} 个文件…</div></div></div>`
    );
  }
  el.attachList.innerHTML = chips.join('');
  el.attachList.querySelectorAll('.attach-rm').forEach((btn) => {
    btn.onclick = () => {
      const idx = Number(btn.dataset.idx);
      if (owner !== state.attachmentKey) return;
      state.pendingAttachments = list.filter((_, i) => i !== idx);
      renderPendingAttachments();
      updateComposerAvailability();
    };
  });
}

export async function uploadFiles(fileList) {
  const files = Array.from(fileList || []).filter(Boolean);
  if (!files.length) return;
  const backend = state.backend;
  if (state.navigating) {
    toast('请等会话切换完成后再添加附件');
    return;
  }
  const key = state.attachmentKey;
  const draft = state.attachmentDrafts.get(key) || { files: [], uploads: 0 };

  for (const file of files) {
    if (file.size <= 0) {
      toast(`跳过空文件：${file.name}`, 'error');
      continue;
    }
    if (file.size > 25 * 1024 * 1024) {
      toast(`「${file.name}」超过 25MB 上限`, 'error');
      continue;
    }

    if (state.attachmentKey !== key && !state.attachmentDrafts.has(key)) break;
    state.attachmentDrafts.set(key, draft);
    draft.uploads++;
    updateComposerAvailability();
    renderPendingAttachments();

    try {
      const res = await fetch(`/api/${backend}/upload`, {
        method: 'POST',
        headers: {
          'X-Requested-With': 'one-ui',
          'X-Filename': encodeURIComponent(file.name || 'upload.bin'),
          'Content-Type': 'application/octet-stream',
        },
        body: file,
      });
      const text = await res.text();
      let json;
      try {
        json = text ? JSON.parse(text) : {};
      } catch {
        throw new Error(`上传失败 HTTP ${res.status}`);
      }
      if (!res.ok) {
        throw new Error(json.error || `上传失败 HTTP ${res.status}`);
      }
      // A late upload belongs to the original draft even after navigation.
      draft.files.push({
        name: json.name || file.name,
        path: json.path,
        size: json.size ?? file.size,
        mime: json.mime || file.type || 'application/octet-stream',
        is_image: Boolean(json.is_image),
      });
    } catch (err) {
      toast(`上传「${file.name}」失败：${err.message}`, 'error');
    } finally {
      draft.uploads--;
      if (!draft.files.length && !draft.uploads && state.attachmentDrafts.get(key) === draft) {
        state.attachmentDrafts.delete(key);
      }
      updateComposerAvailability();
      renderPendingAttachments();
    }
  }
}

export function updateComposerAvailability() {
  if (el.input) el.input.readOnly = state.navigating;
  const showStop = shouldShowStopButton({
    running: state.running,
    inputText: el.input?.value || '',
    pendingAttachmentsCount: state.pendingAttachments.length,
    uploadingCount: state.uploadingCount,
  });
  el.send.classList.toggle('hidden', showStop);
  el.stop.classList.toggle('hidden', !showStop);
  el.send.title = state.running && !showStop
    ? '选择排队执行或修正执行 (Enter)'
    : '发送消息 (Enter)';

  const refreshingModels = Boolean(state.refreshingBackends?.has(state.backend));
  const baseDisabled = state.navigating || state.sending || state.stopping || state.uploadingCount > 0;
  const disabled = baseDisabled || refreshingModels;
  el.send.disabled = disabled;
  el.send.title = refreshingModels
    ? '正在同步模型清单，请稍候…'
    : state.running && !showStop
      ? '选择排队执行或修正执行 (Enter)'
      : '发送消息 (Enter)';
  el.stop.disabled = state.navigating || state.sending || state.stopping;
  el.composerNewChat.disabled = baseDisabled;
  el.attachBtn.disabled = state.navigating || state.sending || state.stopping;
  el.attachBtn.title = state.backend === 'opencode' ? '上传文件供 OpenCode 读取，视觉模型可直接接收图片（单文件最大 25MB）' : '上传文件（支持图片、PDF、代码等，最大 25MB）';
  if (el.modelCheckBtn) {
    el.modelCheckBtn.disabled = disabled || state.running;
    el.modelCheckBtn.title = refreshingModels
      ? '正在同步模型清单，请稍候…'
      : '检测模型（触发 self-model-check）';
  }
  if (onComposerAvailabilityChange) onComposerAvailabilityChange();
}

export function autoResizeInput() {
  const shouldScroll = isNearBottom();
  el.input.style.height = 'auto';
  el.input.style.height = `${Math.min(el.input.scrollHeight, 200)}px`;
  if (shouldScroll) scrollToBottom(true);
}
