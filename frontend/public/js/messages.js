import { BACKEND_LIST } from './config.js';
import { toast } from './diagnostics.js';
import { el } from './dom.js';
import { ICON_SPARK, ICON_COPY } from './icons.js';
import { fileUrl, renderLocalFileControl, renderMarkdown, renderStreamMarkdown } from './markdown.js';
import { mountQuestionCards, stripDuplicateQuestionBlocks } from './questions.js';
import {
  isMessageRedactionExpired,
  renderUserMessageHtml,
  resolveRedactedPlainText,
} from './redaction.js';
import { state } from './state.js';
import { esc, fmtTime, getTimeZone, formatBytes, sessionCacheKey } from './utils.js';

let queuedBubbleActionHandler = null;

export function setQueuedBubbleActionHandler(handler) {
  queuedBubbleActionHandler = typeof handler === 'function' ? handler : null;
}

function getCurrentSessionQueue() {
  if (!state.backend || !state.current?.id) return [];
  const key = sessionCacheKey(state.backend, state.current.id);
  return state.queuedMessagesBySession.get(key) || [];
}

const queueViews = new WeakMap();

function canSendQueued() {
  return !state.running && !state.sending && !state.stopping && !state.navigating;
}

function createQueuedMessageElement(item, index) {
  const isSending = item.status === 'sending' || item.status === 'saving';
  const isUnconfirmed = item.status === 'unconfirmed';
  const isEditing = Boolean(item.editing) && !isSending;
  const row = document.createElement('div');
  row.className = `msg user is-queued${isSending ? ' is-sending' : ''}${isEditing ? ' is-editing' : ''}`;
  row.dataset.qid = String(item.id || '');

  const avatar = document.createElement('div');
  avatar.className = 'avatar';
  avatar.textContent = '你';

  const body = document.createElement('div');
  body.className = 'msg-body';

  const bubble = document.createElement('div');
  bubble.className = 'bubble queued-bubble';

  if (Array.isArray(item.attachments) && item.attachments.length) {
    const attWrap = document.createElement('div');
    attWrap.className = 'msg-attachments';
    attWrap.innerHTML = item.attachments
      .map((a) => {
        const href = esc(fileUrl(a.path));
        if (a.is_image) {
          return `<a class="msg-att-img" href="${href}" target="_blank" rel="noopener noreferrer" title="${esc(a.name)}"><img src="${href}" alt="${esc(a.name)}" loading="lazy"></a>`;
        }
        return renderLocalFileControl(a.path, esc(a.name), formatBytes(a.size));
      })
      .join('');
    bubble.appendChild(attWrap);
  }

  let editArea = null;
  if (isEditing) {
    editArea = document.createElement('textarea');
    editArea.className = 'queued-edit-textarea';
    editArea.rows = 3;
    editArea.value = String(item.draftText ?? item.rawText ?? item.text ?? '');
    editArea.placeholder = '编辑排队消息内容… (Ctrl+Enter 保存，Esc 取消)';
    editArea.addEventListener('input', () => {
      queuedBubbleActionHandler?.('draft-edit', item.id, editArea.value);
    });
    editArea.addEventListener('keydown', (e) => {
      if (e.isComposing || e.keyCode === 229) return;
      if (e.key === 'Escape') {
        e.preventDefault();
        e.stopPropagation();
        queuedBubbleActionHandler?.('cancel-edit', item.id);
      } else if ((e.ctrlKey || e.metaKey) && e.key === 'Enter') {
        e.preventDefault();
        queuedBubbleActionHandler?.('save-edit', item.id, editArea.value);
      }
    });
    bubble.appendChild(editArea);
  } else {
    const textSpan = document.createElement('div');
    const text = String(item.rawText || item.text || '');
    textSpan.innerHTML = esc(text).replace(/\n/g, '<br>');
    textSpan.className = 'user-text';
    bubble.appendChild(textSpan);
    const queueKey = sessionCacheKey(state.backend, state.current.id);
    makeFold(textSpan, bubble, 'queue:' + queueKey + ':' + item.id, `展开全文（${text.length} 字）`);
  }

  const footerRow = document.createElement('div');
  footerRow.className = 'msg-footer-row queued-footer-row';

  const meta = document.createElement('div');
  meta.className = 'msg-meta queued-meta';

  const badge = document.createElement('span');
  badge.className = `queued-pill${isSending ? ' sending' : ''}${isEditing ? ' editing' : ''}`;
  badge.innerHTML = `<span class="queued-dot"></span><span>${
    item.status === 'saving' ? '正在入队…' : isSending ? '正在发送…'
      : isUnconfirmed ? (item.queueRequest ? '入队待确认' : '送达待确认')
      : isEditing ? `编辑中 #${index + 1}` : item.status === 'draft' ? '待手动发送'
      : item.paused ? esc('已暂停 · ' + item.paused) : `排队中 #${index + 1}`
  }</span>`;
  meta.appendChild(badge);

  if (isEditing) {
    const saveBtn = document.createElement('button');
    saveBtn.type = 'button';
    saveBtn.className = 'queued-inline-btn primary';
    saveBtn.textContent = '保存';
    saveBtn.onclick = () => queuedBubbleActionHandler?.('save-edit', item.id, editArea?.value ?? '');
    meta.appendChild(saveBtn);

    const cancelBtn = document.createElement('button');
    cancelBtn.type = 'button';
    cancelBtn.className = 'queued-inline-btn';
    cancelBtn.textContent = '取消编辑';
    cancelBtn.onclick = () => queuedBubbleActionHandler?.('cancel-edit', item.id);
    meta.appendChild(cancelBtn);
  } else if (!isSending) {
    if (item.reviewExceptions && !isUnconfirmed) {
      const undo = document.createElement('button');
      undo.type = 'button';
      undo.className = 'queued-inline-btn danger';
      undo.textContent = item.reviewExceptions.refs.length + ' 处明文 · 撤销';
      undo.onclick = () => queuedBubbleActionHandler?.('restore-protection', item.id);
      meta.appendChild(undo);
    }
    if ((canSendQueued() || item.queueRequest) && (!item.serverQueued || (item.first && item.paused))) {
      const sendBtn = document.createElement('button');
      sendBtn.type = 'button';
      sendBtn.className = 'queued-inline-btn primary';
      sendBtn.textContent = item.queueRequest ? '重试入队' : isUnconfirmed ? '重试核对' : item.serverQueued ? '继续执行' : '立即发送';
      sendBtn.onclick = () => queuedBubbleActionHandler?.('send', item.id);
      meta.appendChild(sendBtn);
    }
    const editBtn = document.createElement('button');
    editBtn.type = 'button';
    editBtn.className = 'queued-inline-btn';
    editBtn.textContent = '编辑';
    editBtn.title = '原地编辑排队消息';
    editBtn.onclick = () => queuedBubbleActionHandler?.('edit', item.id);
    if (!isUnconfirmed) meta.appendChild(editBtn);

    const removeBtn = document.createElement('button');
    removeBtn.type = 'button';
    removeBtn.className = 'queued-inline-btn danger';
    removeBtn.textContent = '取消';
    removeBtn.title = '取消排队';
    removeBtn.onclick = () => queuedBubbleActionHandler?.('remove', item.id);
    if (!item.checkReceipt) meta.appendChild(removeBtn);
  }

  body.appendChild(bubble);
  footerRow.appendChild(meta);
  body.appendChild(footerRow);
  row.appendChild(body);
  row.appendChild(avatar);
  if (editArea) {
    requestAnimationFrame(() => {
      editArea.focus();
      const len = editArea.value.length;
      editArea.setSelectionRange(len, len);
    });
  }
  queueViews.set(row, { item, sendable: canSendQueued() });
  return row;
}

export function renderQueuedBubbles(forceScroll = false) {
  if (!el.messages) return;
  if (hasLaterMessages) {
    if (forceScroll) jumpToEdge(true);
    return;
  }
  const queue = getCurrentSessionQueue();
  const visible = queue.filter((item) => !item.hiddenInChat && (!item.serverQueued ||
    !state.current?.messages?.some(m => m.clientMessageId === item.id && m.dispatchStatus === 'accepted')));
  const existingRows = [...el.messages.querySelectorAll('.msg.is-queued')];
  // Queue mutations replace items. Unrelated composer updates can reuse every row.
  if (visible.length && visible.length === existingRows.length && existingRows.every((row, i) => {
    const view = queueViews.get(row);
    return view?.item === visible[i] && view.sendable === canSendQueued();
  })) {
    if (forceScroll) scrollToBottom(true);
    return;
  }
  // Never tear down an active inline edit textarea on unrelated SSE/composer refreshes.
  const hasActiveEdit = existingRows.some((n) => n.classList.contains('is-editing'));
  if (hasActiveEdit && existingRows.length === visible.length) {
    const unchanged = visible.every((item, idx) => {
      const row = existingRows[idx];
      const isSending = item.status === 'sending' || item.status === 'saving';
      const isEditing = Boolean(item.editing) && !isSending;
      return (
        row.dataset.qid === String(item.id || '') &&
        row.classList.contains('is-editing') === isEditing &&
        row.classList.contains('is-sending') === isSending
      );
    });
    if (unchanged) {
      if (forceScroll) scrollToBottom(true);
      return;
    }
  }
  const nearBottom = visible.length && !forceScroll && isNearBottom();
  existingRows.forEach((n) => n.remove());
  if (!visible.length) {
    const hasNormal = Boolean((state.current?.messages || []).length || state.running);
    el.empty.classList.toggle('hidden', hasNormal);
    return;
  }
  el.empty.classList.add('hidden');
  const frag = document.createDocumentFragment();
  visible.forEach((item, idx) => {
    frag.appendChild(createQueuedMessageElement(item, idx));
  });
  el.messages.appendChild(frag);
  if (forceScroll || nearBottom) scrollToBottom(true);
}

export function isNearBottom() {
  if (hasLaterMessages) return false;
  const gap = el.messages.scrollHeight - el.messages.scrollTop - el.messages.clientHeight;
  return gap < 120;
}

export function scrollToBottom(force = false) {
  if (force || isNearBottom()) {
    state.progScrollUntil = Date.now() + 180;
    el.messages.scrollTop = el.messages.scrollHeight;
  }
}

const INITIAL_RENDER_TAIL_COUNT = 28;
const RENDER_CHUNK_SIZE = 14;
const WINDOW_LIMIT = 56;
let firstIndex = 0;
let hasLaterMessages = false;

function formatUsageTokens(value) {
  const n = Number(value);
  if (!Number.isFinite(n) || n < 0) return '—';
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(n >= 10_000_000 ? 0 : 1)}M`;
  if (n >= 1_000) return `${(n / 1_000).toFixed(n >= 100_000 ? 0 : 1)}k`;
  return Math.round(n).toLocaleString('en-US');
}

function formatUsageDuration(value) {
  const n = Number(value);
  if (!Number.isFinite(n) || n < 0) return '—';
  if (n < 1000) return `${Math.round(n)}ms`;
  const seconds = n / 1000;
  if (seconds < 60) return `${seconds.toFixed(seconds >= 10 ? 0 : 1)}s`;
  const minutes = Math.floor(seconds / 60);
  const rest = Math.round(seconds % 60);
  return `${minutes}m${rest ? `${rest}s` : ''}`;
}

function usageNumber(usage, ...keys) {
  for (const key of keys) {
    const value = Number(usage?.[key]);
    if (Number.isFinite(value) && value >= 0) return value;
  }
  return null;
}

function previousAssistantUsage(message) {
  const messages = state.current?.messages || [];
  const index = messages.findIndex((item) => item?.id && item.id === message?.id);
  if (index < 0) return null;
  for (let i = index - 1; i >= 0; i--) {
    const candidate = messages[i];
    if (candidate?.role === 'assistant' && candidate?.usage && typeof candidate.usage === 'object') {
      return candidate.usage;
    }
  }
  return null;
}

function readCacheUsage(usage) {
  const inclusive = usageNumber(usage, 'cached_input_tokens', 'cachedInputTokens', 'cache_read_input_tokens');
  if (inclusive != null) return { cached: inclusive, separate: false };
  const separate = usageNumber(usage, 'cache_read_tokens', 'cacheReadTokens', 'cache_read');
  if (separate != null) return { cached: separate, separate: true };
  return { cached: null, separate: false };
}

function turnUsage(message) {
  const usage = message?.usage && typeof message.usage === 'object' ? message.usage : null;
  if (!usage) return null;
  const cacheInfo = readCacheUsage(usage);
  const directTurnUsage = usage?.usage_scope === 'turn' || usage?.scope === 'turn';
  if (directTurnUsage) {
    return {
      input: usageNumber(usage, 'input_tokens', 'inputTokens', 'input'),
      output: usageNumber(usage, 'output_tokens', 'outputTokens', 'output'),
      cached: cacheInfo.cached,
      cacheSeparate: cacheInfo.separate,
    };
  }
  const previous = previousAssistantUsage(message);
  const cumulativeInput = usageNumber(usage, 'input_tokens', 'inputTokens', 'input');
  const cumulativeOutput = usageNumber(usage, 'output_tokens', 'outputTokens', 'output');
  const previousInput = usageNumber(previous, 'input_tokens', 'inputTokens', 'input');
  const previousOutput = usageNumber(previous, 'output_tokens', 'outputTokens', 'output');
  const prevCacheInfo = previous ? readCacheUsage(previous) : { cached: null, separate: cacheInfo.separate };
  const delta = (current, prior) => {
    if (current == null) return null;
    if (prior == null || current < prior) return current;
    return current - prior;
  };
  return {
    input: delta(cumulativeInput, previousInput),
    output: delta(cumulativeOutput, previousOutput),
    cached: prevCacheInfo.separate === cacheInfo.separate ? delta(cacheInfo.cached, prevCacheInfo.cached) : cacheInfo.cached,
    cacheSeparate: cacheInfo.separate,
  };
}

function messageUsageFooter(m) {
  if (m.role !== 'assistant') return '';
  const usage = turnUsage(m);
  const useSessionFallback = state.backend !== 'pi';
  const model = String(m.model || (useSessionFallback && (state.current?.model || state.defaultModel)) || '')
    .split('/').pop() || '—';
  const effort = String(m.effort || (useSessionFallback && state.current?.effort) || '').trim();
  const input = usage?.input;
  const reasoning = state.backend === 'opencode' ? usageNumber(m.usage, 'reasoning_tokens') : null;
  const output = usage?.output != null ? usage.output + (reasoning || 0) : null;
  const cached = usage?.cached;
  const inputNumber = input == null ? NaN : Number(input);
  const cachedNumber = cached == null ? NaN : Number(cached);
  const cacheDenom = usage?.cacheSeparate && Number.isFinite(inputNumber) && Number.isFinite(cachedNumber)
    ? inputNumber + cachedNumber
    : inputNumber;
  const cacheRate = Number.isFinite(cacheDenom) && cacheDenom > 0 && Number.isFinite(cachedNumber)
    ? `${Math.max(0, Math.min(100, (cachedNumber / cacheDenom) * 100)).toFixed(1)}%`
    : '—';
  const hasFooterData = Boolean(
    m.model || m.effort || m.usage || m.durationMs != null || m.duration_ms != null
  );
  if (!hasFooterData) return '';
  const effortLabel = state.backend === 'pi' && effort && !m.selectionVerified ? '请求推理' : '推理';
  const parts = [
    `模型 ${model}`,
    `${effortLabel} ${effort || '—'}`,
    `输入 ${formatUsageTokens(input)}`,
    `输出 ${formatUsageTokens(output)}` + (reasoning > 0 ? `（含推理 ${formatUsageTokens(reasoning)}）` : ''),
    ...(state.backend === 'opencode' && m.usage?.usageKnown === false && m.usage.modelCalls > 0 ? ['用量未知'] : []),
    `缓存 ${cacheRate}`,
    `耗时 ${formatUsageDuration(m.durationMs ?? m.duration_ms)}`,
  ];
  return parts.join(' · ');
}

// Retain a row for virtual scrolling, but hide the empty placeholder before the first reply.
function hideEmptyAssistantRow(row, message, content) {
  const placeholder = String(message.id || '').startsWith('stream-') && (state.running || !message.steps?.length);
  const hasStatus = message.status === 'error' || message.status === 'cancelled';
  row.classList.toggle('hidden', Boolean(placeholder && !hasStatus && !content.trim() &&
    !message.questions?.length && !message.attachments?.length));
}

const rowSignatures = new WeakMap();
const expandedTexts = new Set();
let renderedSession;
let renderedRedactions;

function signature(m) {
  // Stream rows mutate in place and hold live question handlers. Never reuse them as history.
  if (!m.id || String(m.id).startsWith('stream-') || m.questions?.length) return null;
  return JSON.stringify([m, getTimeZone(), messageUsageFooter(m), isMessageRedactionExpired(m.createdAt)]);
}

function makeFold(content, container, key, title) {
  const toggle = document.createElement('button');
  toggle.className = 'fold-toggle';
  toggle.type = 'button';
  toggle.hidden = true;
  const apply = expanded => {
    toggle.setAttribute('aria-expanded', String(expanded));
    content.classList.toggle('fold-open', expanded);
    toggle.textContent = expanded ? '收起' : title;
  };
  apply(Boolean(key && expandedTexts.has(key)));
  toggle.onclick = () => {
    const expanded = !content.classList.contains('fold-open');
    if (key) {
      if (expanded) {
        expandedTexts.add(key);
        if (expandedTexts.size > 500) expandedTexts.delete(expandedTexts.values().next().value);
      }
      else expandedTexts.delete(key);
    }
    apply(expanded);
    if (!expanded && content.getBoundingClientRect().top < el.messages.getBoundingClientRect().top)
      content.scrollIntoView({ block: 'start' });
  };
  container.append(toggle);
  const observer = new ResizeObserver(() => {
    if (!content.isConnected) { observer.disconnect(); return; }
    const limit = key ? 320 : Math.min(innerHeight * .55, 480);
    const overflow = content.scrollHeight > limit + 1;
    toggle.hidden = !overflow;
    content.classList.toggle('fold-limited', overflow);
  });
  observer.observe(content);
}

function createMessageElement(m) {
  const isUser = m.role === 'user';
  const row = document.createElement('div');
  row.className = `msg ${isUser ? 'user' : 'assistant'}`;
  row.dataset.mid = m.id || '';
  rowSignatures.set(row, signature(m));

  const avatar = document.createElement('div');
  avatar.className = 'avatar';
  if (isUser) {
    avatar.textContent = '你';
  } else {
    avatar.innerHTML = ICON_SPARK;
  }

  const body = document.createElement('div');
  body.className = 'msg-body';

  const bubble = document.createElement('div');
  bubble.className = isUser ? 'bubble' : 'bubble md';

  if (Array.isArray(m.attachments) && m.attachments.length) {
    const attWrap = document.createElement('div');
    attWrap.className = 'msg-attachments';
    attWrap.innerHTML = m.attachments
      .map((a) => {
        if (!isUser && a.is_image) {
          return `<span class="md-img-card"><a href="${esc(fileUrl(a.path))}" target="_blank" rel="noopener noreferrer"><img src="${esc(fileUrl(a.path))}" alt="${esc(a.name)}" loading="lazy"></a><span class="md-img-bar"><span>${esc(a.name)}</span><a class="md-img-dl" href="${esc(fileUrl(a.path,true))}" download>下载原图</a></span></span>`;
        }
        const href = esc(fileUrl(a.path));
        if (a.is_image) {
          return `<a class="msg-att-img" href="${href}" target="_blank" rel="noopener noreferrer" title="${esc(a.name)}"><img src="${href}" alt="${esc(a.name)}" loading="lazy"></a>`;
        }
        return renderLocalFileControl(a.path, esc(a.name), formatBytes(a.size));
      })
      .join('');
    bubble.appendChild(attWrap);
  }

  let contentEl = bubble;
  let questionsWrap = null;
  if (isUser) {
    const textSpan = document.createElement('div');
    const masked = isMessageRedactionExpired(m.createdAt);
    textSpan.innerHTML = renderUserMessageHtml(m.content || '', state.currentRedactionMap, {
      masked,
      createdAt: m.createdAt,
    });
    textSpan.className = 'user-text';
    bubble.appendChild(textSpan);
    makeFold(textSpan, bubble, state.attachmentKey + ':' + m.id, `展开全文（${(m.content || '').length} 字）`);
    contentEl = textSpan;
  } else {
    const mdDiv = document.createElement('div');
    const isLiveStream = Boolean(state.running && String(m.id || '').startsWith('stream-'));
    const masked = !isLiveStream && isMessageRedactionExpired(m.createdAt);
    const displayContent = stripDuplicateQuestionBlocks(m.content || '', m.questions);
    mdDiv.innerHTML = renderMarkdown(displayContent, {
      isStreaming: isLiveStream,
      redactionMap: state.currentRedactionMap,
      maskCredentials: masked,
      createdAt: m.createdAt,
    });
    bubble.appendChild(mdDiv);
    if (!isLiveStream) {
      for (const pre of mdDiv.querySelectorAll('.code-block pre')) {
        makeFold(pre, pre.parentNode.querySelector('.code-head'), '', '展开代码');
      }
    }
    contentEl = mdDiv;
    if (m.status === 'error' || m.status === 'cancelled') {
      const status = document.createElement('div');
      status.className = 'msg-incomplete';
      status.textContent = m.status === 'cancelled' ? '已停止' : '未完成';
      if (m.error && !String(m.content || '').startsWith('执行失败：')) status.textContent += ` · ${m.error}`;
      bubble.appendChild(status);
    }
    questionsWrap = document.createElement('div');
    questionsWrap.className = 'questions-wrap';
    if (Array.isArray(m.questions) && m.questions.length) {
      mountQuestionCards(questionsWrap, m, { isLive: isLiveStream });
    }
    bubble.appendChild(questionsWrap);
    hideEmptyAssistantRow(row, m, displayContent);
  }

  const meta = document.createElement('div');
  meta.className = 'msg-meta';
  const backendLabel = BACKEND_LIST.find(([id]) => id === state.backend)?.[1] || 'oneUI';
  const metaText = document.createElement('span');
  metaText.textContent = `${isUser ? '你' : backendLabel} · ${fmtTime(m.createdAt)}`;
  const copyBtn = document.createElement('button');
  copyBtn.type = 'button';
  copyBtn.className = 'msg-copy-btn';
  copyBtn.title = '复制这条消息';
  copyBtn.innerHTML = `${ICON_COPY}<span>复制</span>`;
  copyBtn.onclick = async () => {
    try {
      await navigator.clipboard.writeText(resolveRedactedPlainText(m.content || '', state.currentRedactionMap));
      copyBtn.classList.add('copied');
      copyBtn.querySelector('span').textContent = '已复制';
      setTimeout(() => {
        copyBtn.classList.remove('copied');
        const sp = copyBtn.querySelector('span');
        if (sp) sp.textContent = '复制';
      }, 1500);
    } catch {
      toast('复制失败，请手动选中复制', 'error');
    }
  };
  meta.appendChild(metaText);
  meta.appendChild(copyBtn);

  body.appendChild(bubble);
  if (!isUser && m.steps?.length && !(state.running && m.id?.startsWith('stream-'))) {
    const trace = document.createElement('details');
    trace.className = 'turn-trace';
    const summary = document.createElement('summary');
    const failed = m.steps.filter(step => step.status === 'error').length;
    summary.textContent = `执行明细 · ${m.steps.length} 步${failed ? ` · ${failed} 项失败` : ''}`;
    trace.append(summary);
    trace.ontoggle = () => { if (trace.open) mountTrace(trace, m.steps); };
    trace.addEventListener('show-step', event => {
      trace.open = true;
      const list = mountTrace(trace, m.steps);
      list.classList.remove('only-errors');
      trace.querySelector('input').checked = false;
      const row = list.children[event.detail];
      if (row?.querySelector('details')) row.querySelector('details').open = true;
    });
    body.append(trace);
  }
  const footerRow = document.createElement('div');
  footerRow.className = 'msg-footer-row';
  const usageFooter = messageUsageFooter(m);
  if (usageFooter) {
    const footer = document.createElement('span');
    footer.className = 'msg-usage-footer';
    footer.textContent = usageFooter;
    footerRow.appendChild(footer);
  }
  footerRow.appendChild(meta);
  body.appendChild(footerRow);

  if (isUser) {
    row.appendChild(body);
    row.appendChild(avatar);
  } else {
    row.appendChild(avatar);
    row.appendChild(body);
  }

  return { row, bubble: contentEl, questionsWrap };
}

function mountMessageWindow(start, end) {
  const messages = state.current?.messages || [];
  const rows = [...el.messages.querySelectorAll('.msg[data-mid]')];
  const oldEnd = firstIndex + rows.length;
  const wasAway = hasLaterMessages;
  hasLaterMessages = end < messages.length;
  rows.forEach((row, offset) => {
    const index = firstIndex + offset;
    if (index < start || index >= end) row.remove();
  });
  if (hasLaterMessages && !wasAway) {
    el.messages.querySelectorAll('.is-queued').forEach((row) => row.remove());
    state.streamBubbleEl = state.streamQuestionsEl = null;
  }
  const before = document.createDocumentFragment();
  const after = document.createDocumentFragment();
  for (let index = start; index < end; index++) {
    if (index >= firstIndex && index < oldEnd) continue;
    const message = messages[index];
    const { row, bubble, questionsWrap } = createMessageElement(message);
    (index < firstIndex ? before : after).appendChild(row);
    if (index === messages.length - 1 && message.id?.startsWith('stream-')) {
      state.streamMsgRef = message;
      state.streamBubbleEl = bubble;
      state.streamQuestionsEl = questionsWrap;
      if (Array.isArray(message.questions) && message.questions.length) renderStreamingQuestions();
    }
  }
  firstIndex = start;
  el.messages.insertBefore(before, el.messages.querySelector('.msg'));
  el.messages.insertBefore(after, el.messages.querySelector('.is-queued'));
  if (wasAway && !hasLaterMessages) renderQueuedBubbles(false);
}

export function pageMessageWindow() {
  const count = state.current?.messages?.length || 0;
  if (!count || (!firstIndex && !hasLaterMessages)) return;
  const container = el.messages;
  const nearStart = firstIndex > 0 && container.scrollTop < 300;
  const nearEnd = hasLaterMessages && container.scrollHeight - container.scrollTop - container.clientHeight < 300;
  if (!nearStart && !nearEnd) return;
  const rows = container.querySelectorAll('.msg[data-mid]');
  const anchor = nearStart ? rows[0] : rows[rows.length - 1];
  if (!anchor) return;
  const top = anchor.getBoundingClientRect().top;
  const start = nearStart ? Math.max(0, firstIndex - RENDER_CHUNK_SIZE) : firstIndex;
  const end = Math.min(count, firstIndex + rows.length + (nearStart ? 0 : RENDER_CHUNK_SIZE));
  if (nearStart) mountMessageWindow(start, Math.min(end, start + WINDOW_LIMIT));
  else mountMessageWindow(Math.max(start, end - WINDOW_LIMIT), end);
  const delta = anchor.getBoundingClientRect().top - top;
  if (delta) container.scrollTop += delta;
}

export function jumpToMessage(messageId) {
  const messages = state.current?.messages || [];
  const index = messages.findIndex((message) => message.id === messageId);
  if (index < 0) return null;
  const rows = el.messages.querySelectorAll('.msg[data-mid]');
  if (index >= firstIndex && index < firstIndex + rows.length) return rows[index - firstIndex];
  const start = windowStart(index, messages.length);
  mountMessageWindow(start, Math.min(messages.length, start + INITIAL_RENDER_TAIL_COUNT));
  return el.messages.querySelectorAll('.msg[data-mid]')[index - start];
}

function windowStart(index, count) {
  return Math.max(0, Math.min(index - RENDER_CHUNK_SIZE, count - INITIAL_RENDER_TAIL_COUNT));
}

export function jumpToEdge(bottom) {
  const count = state.current?.messages?.length || 0;
  const jump = bottom ? hasLaterMessages : firstIndex > 0;
  if (jump) {
    const start = bottom ? Math.max(0, count - INITIAL_RENDER_TAIL_COUNT) : 0;
    mountMessageWindow(start, Math.min(count, start + INITIAL_RENDER_TAIL_COUNT));
  }
  el.messages.scrollTo({ top: bottom ? el.messages.scrollHeight : 0, behavior: jump ? 'instant' : 'smooth' });
}

function captureVisibleMessageAnchor() {
  const containerRect = el.messages.getBoundingClientRect();
  const nodes = el.messages.querySelectorAll('.msg');
  for (const node of nodes) {
    const rect = node.getBoundingClientRect();
    if (rect.bottom >= containerRect.top + 8) {
      return {
        mid: node.dataset.mid || '',
        viewportTop: rect.top,
      };
    }
  }
  return null;
}

export function renderMessages(forceScroll = true) {
  document.querySelector('.session-opening')?.remove();
  el.messages.removeAttribute('aria-busy');
  if (el.messages.inert) {
    el.messages.inert = false;
    el.messages.style.removeProperty('opacity');
  }
  if (state.streamThrottleTimer) {
    clearTimeout(state.streamThrottleTimer);
    state.streamThrottleTimer = null;
  }
  if (state.streamRafId) {
    cancelAnimationFrame(state.streamRafId);
    state.streamRafId = null;
  }
  state.streamPendingScroll = false;
  const nearBottom = forceScroll || isNearBottom();
  const preserveAnchor = !forceScroll && !nearBottom ? captureVisibleMessageAnchor() : null;
  const previousDraft = currentStreamMessage();

  const messages = state.current?.messages || [];
  const session = sessionCacheKey(state.backend, state.current?.id || '');
  const masks = JSON.stringify(state.currentRedactionMap);
  const reusable = renderedSession === session && masks === renderedRedactions;
  if (renderedSession !== session) el.messages.querySelectorAll('.is-queued').forEach(row => row.remove());
  renderedSession = session;
  renderedRedactions = masks;
  const anchorIndex = preserveAnchor?.mid ? messages.findIndex(m => m.id === preserveAnchor.mid) : -1;
  const rows = [...el.messages.querySelectorAll('.msg[data-mid]')];
  const keepWindow = reusable && !forceScroll && rows.length &&
    (anchorIndex >= firstIndex && anchorIndex < firstIndex + rows.length || nearBottom && !hasLaterMessages);
  const start = keepWindow ? Math.min(firstIndex, Math.max(0, messages.length - 1))
    : windowStart(anchorIndex >= 0 ? anchorIndex : messages.length, messages.length);
  const end = Math.min(messages.length, start + (keepWindow ? Math.min(WINDOW_LIMIT, Math.max(rows.length, INITIAL_RENDER_TAIL_COUNT)) : INITIAL_RENDER_TAIL_COUNT));
  firstIndex = nearBottom && end < messages.length ? Math.max(0, messages.length - INITIAL_RENDER_TAIL_COUNT) : start;
  const last = nearBottom ? messages.length : end;
  hasLaterMessages = last < messages.length;
  state.streamBubbleEl = state.streamQuestionsEl = null;
  state.streamMsgRef = previousDraft;
  const byId = new Map(rows.filter(row => row.dataset.mid).map(row => [row.dataset.mid, row]));
  const wanted = new Set(messages.slice(firstIndex, last).map(m => m.id));
  for (const row of rows) if (!reusable || !row.dataset.mid || !wanted.has(row.dataset.mid)) row.remove();
  if (hasLaterMessages) el.messages.querySelectorAll('.is-queued').forEach(row => row.remove());
  let cursor = el.messages.querySelector('.msg');
  for (let i = firstIndex; i < last; i++) {
    const m = messages[i];
    const old = reusable && byId.get(m.id);
    let row = old;
    if (!old || !rowSignatures.get(old) || rowSignatures.get(old) !== signature(m)) {
      const view = createMessageElement(m);
      row = view.row;
      if (old) {
        if (cursor === old) cursor = row;
        old.replaceWith(row);
      }
      if (i === messages.length - 1 && m.id?.startsWith('stream-')) {
        state.streamMsgRef = m;
        state.streamBubbleEl = view.bubble;
        state.streamQuestionsEl = view.questionsWrap;
      }
    }
    if (row !== cursor) el.messages.insertBefore(row, cursor);
    cursor = row.nextElementSibling;
  }
  el.empty.classList.toggle('hidden', Boolean(messages.length || state.running));
  if (state.running && state.current) ensureStreamingAssistantMsg();
  renderStreamingSteps();
  renderQueuedBubbles(false);
  if (anchorIndex >= 0) {
    const anchorEl = el.messages.querySelectorAll('.msg[data-mid]')[anchorIndex - firstIndex];
    if (!anchorEl) return;
    el.messages.scrollTop += anchorEl.getBoundingClientRect().top - preserveAnchor.viewportTop;
  } else {
    scrollToBottom(true);
  }
}

const streamViews = new WeakMap();

function renderStreamTail(bubble, content) {
  hideEmptyAssistantRow(bubble.closest('.msg'), state.streamMsgRef, content);
  const previous = streamViews.get(bubble);
  const result = renderStreamMarkdown(content, previous);
  let lastStable = result.reset ? null : previous.lastStable;
  while (bubble.lastChild && bubble.lastChild !== lastStable) bubble.lastChild.remove();
  if (result.frozen) {
    bubble.insertAdjacentHTML('beforeend', result.frozen);
    lastStable = bubble.lastChild;
  }
  bubble.insertAdjacentHTML('beforeend', result.tail);
  streamViews.set(bubble, { ...result, frozen: '', tail: '', lastStable });
}

function scheduleStreamRender(shouldScroll, immediate = false) {
  if (shouldScroll) state.streamPendingScroll = true;
  if (state.streamRafId) return;
  if (state.streamThrottleTimer) {
    if (!immediate) return;
    clearTimeout(state.streamThrottleTimer);
  }
  const enqueueFrame = () => {
    state.streamThrottleTimer = null;
    state.streamRafId = requestAnimationFrame(() => {
      state.streamRafId = null;
      const scrollNow = state.streamPendingScroll && isNearBottom();
      state.streamPendingScroll = false;
      if (!state.streamBubbleEl || !state.streamMsgRef) return;
      if (!el.messages.contains(state.streamBubbleEl)) return;
      const displayContent = stripDuplicateQuestionBlocks(state.streamMsgRef.content, state.streamMsgRef.questions);
      renderStreamTail(state.streamBubbleEl, displayContent);
      if (scrollNow) scrollToBottom(true);
    });
  };
  if (immediate) enqueueFrame();
  else state.streamThrottleTimer = setTimeout(enqueueFrame, 80);
}

export function currentStreamMessage() {
  const messages = state.current?.messages;
  return messages?.at(-1) === state.streamMsgRef ? state.streamMsgRef : null;
}

export function ensureStreamingAssistantMsg() {
  if (!state.current) return null;
  el.empty.classList.add('hidden');

  let msg = currentStreamMessage();
  let bubble = state.streamBubbleEl;

  if (!msg || msg.role !== 'assistant') {
    msg = {
      id: `stream-${Date.now()}`,
      role: 'assistant',
      content: '',
      steps: [],
      questions: [],
      createdAt: new Date().toISOString(),
    };
    state.current.messages.push(msg);
    state.streamMsgRef = msg;
  }
  if (!hasLaterMessages && (!bubble || !el.messages.contains(bubble))) {
    const created = createMessageElement(msg);
    const firstQueued = el.messages.querySelector('.msg.is-queued');
    if (firstQueued) {
      el.messages.insertBefore(created.row, firstQueued);
    } else {
      el.messages.appendChild(created.row);
    }
    bubble = created.bubble;
    state.streamBubbleEl = bubble;
    state.streamQuestionsEl = created.questionsWrap;
  }
  if (!Array.isArray(msg.steps)) msg.steps = [];
  if (!Array.isArray(msg.questions)) msg.questions = [];
  return msg;
}

export function renderStreamingQuestions() {
  if (!state.streamMsgRef || !state.streamQuestionsEl) return;
  mountQuestionCards(state.streamQuestionsEl, state.streamMsgRef, { isLive: state.running });
  if (state.streamBubbleEl) {
    const displayContent = stripDuplicateQuestionBlocks(state.streamMsgRef.content, state.streamMsgRef.questions);
    renderStreamTail(state.streamBubbleEl, displayContent);
  }
}

let detailsDraft = null;

function addStepFilter(list) {
  const label = document.createElement('label');
  label.className = 'step-filter';
  const box = document.createElement('input');
  box.type = 'checkbox';
  box.onchange = () => {
    list.classList.toggle('only-errors', box.checked);
    list.scrollTop = 0;
  };
  label.append(box, ' 仅失败');
  list.before(label);
}

function mountTrace(trace, steps) {
  const existing = trace.querySelector('ol');
  if (existing) return existing;
  const list = document.createElement('ol');
  list.append(...steps.map(stepRow));
  trace.append(list);
  addStepFilter(list);
  return list;
}

function stepRow(step, index) {
  const row = document.createElement('li');
  const status = step.status === 'done' ? 'done' : step.status === 'error' ? 'error'
    : step.status === 'running' ? 'running' : 'recorded';
  row.dataset.status = status;
  const badge = { done: '已完成', error: '失败', running: '执行中', recorded: '已记录' }[status];
  const duration = step.durationMs != null && step.durationMs !== '' && Number(step.durationMs) >= 0
    ? formatUsageDuration(step.durationMs) : '';
  row.innerHTML = `<span class="run-index" aria-hidden="true">${index + 1}</span>
    <div class="run-step-head"><strong>${esc(step.title || step.kind || '执行步骤')}</strong>
      ${duration ? `<span class="run-duration">${esc(duration)}</span>` : ''}
      <span class="run-step-status">${badge}</span>
    </div>`;
  if (step.detail) {
    const detail = document.createElement('div');
    detail.className = 'run-step-detail';
    detail.textContent = step.detail;
    const details = document.createElement('details');
    details.open = status === 'running' || status === 'error';
    const heading = document.createElement('summary');
    heading.append(row.querySelector('.run-step-head'));
    details.append(heading, detail);
    row.append(details);
  }
  return row;
}

// Snapshots replace steps and tool events replace the matching object in place.
let shownSteps = [];
function updateRunDetails(draft) {
  const dialog = el.runDetails;
  if (!dialog?.open) return;
  if (!draft || draft !== detailsDraft) {
    dialog.close();
    return;
  }
  const list = el.runDetailsList;
  const steps = draft.steps || [];
  const follow = list.scrollHeight - list.clientHeight - list.scrollTop < 24;
  if (el.runDetailsCount.textContent !== el.runCount.textContent) {
    el.runDetailsCount.textContent = el.runCount.textContent;
  }
  el.runDetailsEmpty.hidden = steps.length > 0;
  list.hidden = !steps.length;
  while (list.childElementCount > steps.length) list.lastElementChild.remove();
  steps.forEach((step, index) => {
    if (shownSteps[index] === step) return;
    const row = stepRow(step, index);
    const existing = list.children[index];
    if (existing) existing.replaceWith(row);
    else list.appendChild(row);
  });
  shownSteps = steps.slice();
  if (follow) list.scrollTop = list.scrollHeight;
}

export function bindRunDetails() {
  const dialog = el.runDetails;
  if (!dialog) return;
  addStepFilter(el.runDetailsList);
  el.liveSteps.addEventListener('click', () => {
    el.runDetailsList.classList.remove('only-errors');
    dialog.querySelector('.step-filter input').checked = false;
    const draft = currentStreamMessage();
    if (!state.running || !draft || dialog.open) return;
    detailsDraft = draft;
    shownSteps = [];
    el.runDetailsList.replaceChildren();
    dialog.showModal();
    updateRunDetails(draft);
  });
  dialog.addEventListener('click', (event) => {
    if (event.target === dialog) dialog.close();
  });
  dialog.addEventListener('close', () => {
    if (dialog.open) return;
    detailsDraft = null;
    shownSteps = [];
    el.runDetailsList.replaceChildren();
  });
}

// The header belongs to the active run, even when its message is outside the rendered window.
export function renderStreamingSteps() {
  const draft = state.running ? currentStreamMessage() : null;
  el.liveSteps.classList.toggle('hidden', !draft);
  if (!draft) {
    updateRunDetails(null);
    el.runCount.textContent = '';
    el.runActivity.textContent = '';
    return;
  }

  const steps = draft.steps || [];
  const latest = steps.at(-1);
  const label = String(state.runningLabel || '').trim();
  const title = String(latest?.title || '').trim();
  const line = String(latest?.detail || '').trim();
  const generic = /^(?:AGY|Codex|Hermes|Pi|OpenCode)\s*正在(?:思考|执行)/i.test(label);
  const detail = latest?.status === 'running' && line ? line
    : label && !generic ? label : line || label;
  const activity = [title, detail !== title ? detail : ''].filter(Boolean).join(' · ')
    .replace(/\s+/g, ' ') || '等待执行步骤…';
  const count = `已记录 ${steps.length} 步`;
  if (el.runCount.textContent !== count) el.runCount.textContent = count;
  if (el.runActivity.textContent !== activity) el.runActivity.textContent = activity;
  updateRunDetails(draft);
}

export function updateStreamingAssistant(text, replace = false, immediate = false) {
  const shouldScroll = isNearBottom();
  const msg = ensureStreamingAssistantMsg();
  if (!msg) return;
  msg.content = replace ? String(text ?? '') : `${msg.content}${String(text ?? '')}`;
  if (state.streamBubbleEl) scheduleStreamRender(shouldScroll, immediate);
}
