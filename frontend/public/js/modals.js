import { api } from './api.js';
import { toast } from './diagnostics.js';
import { el } from './dom.js';
import { riskyDownloadName } from './file_types.js';
import { fileDownloadTarget, fileUrl, renderMarkdown } from './markdown.js';
import { jumpToMessage } from './messages.js';
import { state } from './state.js';
import { esc, fmtTime, formatBytes } from './utils.js';

function matchMessage(message, query) {
  const fields = [{ text: String(message.content || '') }];
  for (const [index, step] of (message.steps || []).entries()) {
    fields.push({ text: [step.title, step.detail].filter(Boolean).join(' '), step: index });
  }
  for (const { text, step } of fields) {
    const at = text.toLocaleLowerCase().indexOf(query);
    if (at >= 0) return { step, snippet: messageSearchSnippet(text, at, query.length) };
  }
}

const SEARCH_PAGE_SIZE = 24;
let searchTimer;

export function scheduleMessageSearch() {
  clearTimeout(searchTimer);
  state.messageSearch.query = el.messageSearchInput.value;
  state.messageSearch.index = -1;
  el.messageSearchBody.hidden = false;
  CSS.highlights?.delete('oneui-match');
  if ((state.current?.messages?.length || 0) < 150) renderMessageSearchResults();
  else searchTimer = setTimeout(renderMessageSearchResults, 110);
}

function messageSearchSnippet(text, at, length) {
  const start = Math.max(0, at - 72);
  const end = Math.min(text.length, at + length + 108);
  return `${start > 0 ? '…' : ''}${text.slice(start, end)}${end < text.length ? '…' : ''}`;
}

export function renderMessageSearchResults() {
  clearTimeout(searchTimer);
  searchTimer = null;
  const query = state.messageSearch.query.trim().toLocaleLowerCase();
  const matches = [];
  if (query) {
    for (const message of state.current?.messages || []) {
      const match = matchMessage(message, query);
      if (!match) continue;
      matches.push({
        id: message.id, role: message.role, ...match,
        createdAt: message.createdAt,
      });
    }
  }
  state.messageSearch.matches = matches;
  if (state.messageSearch.index >= matches.length) state.messageSearch.index = Math.max(0, matches.length - 1);
  renderSearchPage();
}

function renderSearchPage() {
  const { query, matches, index } = state.messageSearch;
  const count = matches.length;
  el.messageSearchCount.textContent = `${count} 条结果${count && index >= 0 ? ` · 当前 ${state.messageSearch.index + 1}` : ''}`;
  el.messageSearchPrev.disabled = !count;
  el.messageSearchNext.disabled = !count;

  if (!count) {
    el.messageSearchBody.innerHTML = `<div class="search-empty">${query ? '没有找到匹配内容' : '输入关键词开始搜索当前会话'}</div>`;
    return;
  }

  const start = Math.floor(Math.max(0, index) / SEARCH_PAGE_SIZE) * SEARCH_PAGE_SIZE;
  const end = Math.min(start + SEARCH_PAGE_SIZE, count);
  const previous = start ? '<button type="button" class="search-result" data-page="prev">上一页</button>' : '';
  const next = end < count ? '<button type="button" class="search-result" data-page="next">下一页</button>' : '';
  el.messageSearchBody.innerHTML = previous + matches.slice(start, end).map((match, offset) => `
    <button class="search-result ${start + offset === index ? 'active' : ''}" type="button" data-search-mid="${esc(match.id)}" data-search-index="${start + offset}">
      <div class="search-result-head"><span>${match.step != null ? '执行步骤 ' + (match.step + 1) : match.role === 'user' ? '用户消息' : '助手消息'}</span><span>${esc(fmtTime(match.createdAt))}</span></div>
      <div class="search-result-snippet">${esc(match.snippet)}</div>
    </button>
  `).join('') + next;

  el.messageSearchBody.querySelectorAll('[data-page]').forEach((button) => {
    button.onclick = () => {
      if (searchTimer) return;
      state.messageSearch.index = button.dataset.page === 'prev' ? start - SEARCH_PAGE_SIZE : end;
      renderSearchPage();
      el.messageSearchBody.scrollTop = 0;
    };
  });

  el.messageSearchBody.querySelectorAll('[data-search-mid]').forEach((button) => {
    button.onclick = () => {
      if (searchTimer) return;
      state.messageSearch.index = Number(button.dataset.searchIndex || 0);
      el.messageSearchInput.focus({ preventScroll: true });
      scrollToMessage(button.dataset.searchMid);
      renderSearchPage();
    };
  });
}

function scrollToMessage(messageId) {
  const node = jumpToMessage(messageId);
  if (!node) return;
  const { matches, index, query } = state.messageSearch;
  const match = matches[index];
  const trace = node.querySelector('.turn-trace');
  let target = node;
  if (match?.step != null && trace) {
    trace.dispatchEvent(new CustomEvent('show-step', { detail: match.step }));
    target = trace.querySelector('ol')?.children[match.step] || trace;
  }
  node.querySelector('.user-text + .fold-toggle[aria-expanded="false"]')?.click();
  el.messageSearchBody.hidden = true;
  const needle = query.trim().toLocaleLowerCase();
  const walk = document.createTreeWalker(target, NodeFilter.SHOW_TEXT);
  let range;
  CSS.highlights?.delete('oneui-match');
  while (walk.nextNode()) {
    const text = walk.currentNode;
    if (text.parentElement.closest('.redacted-cred,.redacted-code-cred,.fold-toggle')) continue;
    const offset = text.data.toLocaleLowerCase().indexOf(needle);
    if (offset < 0 || offset + needle.length > text.length) continue;
    text.parentElement.closest('.code-block')?.querySelector('.fold-toggle[aria-expanded="false"]')?.click();
    range = new Range();
    range.setStart(text, offset);
    range.setEnd(text, offset + needle.length);
    if (CSS.highlights) CSS.highlights.set('oneui-match', new Highlight(range));
    break;
  }
  target.scrollIntoView({ behavior: 'instant', block: 'center' });
  if (range) {
    const bounds = el.messages.getBoundingClientRect();
    const pos = range.getBoundingClientRect();
    el.messages.scrollTop += pos.top - bounds.top - bounds.height / 2;
  }
  target.classList.add('search-highlight');
  setTimeout(() => target.classList.remove('search-highlight'), 2000);
}

export function moveMessageSearch(step) {
  if (searchTimer) renderMessageSearchResults();
  const count = state.messageSearch.matches.length;
  if (!count) return;
  state.messageSearch.index = state.messageSearch.index < 0 ? (step > 0 ? 0 : count - 1)
    : (state.messageSearch.index + step + count) % count;
  const match = state.messageSearch.matches[state.messageSearch.index];
  scrollToMessage(match.id);
  renderSearchPage();
  el.messageSearchBody.querySelector('.active')?.scrollIntoView({ block: 'nearest' });
}

export function openMessageSearch() {
  state.messageSearch.index = -1;
  el.messageSearchBody.hidden = !state.messageSearch.query;
  el.messageSearchModal.classList.remove('hidden');
  el.messageSearchInput.value = state.messageSearch.query;
  renderMessageSearchResults();
  el.messageSearchInput.focus();
  el.messageSearchInput.select();
}

export function closeMessageSearch() {
  clearTimeout(searchTimer);
  searchTimer = null;
  CSS.highlights?.delete('oneui-match');
  if (el.messageSearchModal.contains(document.activeElement)) el.messageSearchBtn.focus();
  state.messageSearch.matches = [];
  el.messageSearchModal.classList.add('hidden');
}

const previewState = {
  path: '',
  content: '',
  ext: '',
  renderedMode: true,
};

function renderPreviewBody() {
  const isMd = previewState.ext === '.md' || previewState.ext === '.markdown';
  if (isMd && previewState.renderedMode) {
    el.previewBody.innerHTML = `<div class="md">${renderMarkdown(previewState.content, { includeOutgoingTray: false })}</div>`;
    el.previewToggleMode.textContent = '查看原文';
    return;
  }

  let displayText = previewState.content;
  if (previewState.ext === '.json' && previewState.renderedMode) {
    try {
      displayText = JSON.stringify(JSON.parse(previewState.content), null, 2);
    } catch {}
    el.previewToggleMode.textContent = '查看原文';
  } else if (isMd || previewState.ext === '.json') {
    el.previewToggleMode.textContent = isMd ? '渲染视图' : '格式化';
  }

  const pre = document.createElement('pre');
  pre.className = 'preview-raw';
  pre.textContent = displayText;
  el.previewBody.innerHTML = '';
  el.previewBody.appendChild(pre);
}

let previewSeq = 0;
let previewRequest;
function resetPreview() {
  previewRequest?.abort();
  previewRequest = null;
  Object.assign(previewState, { content: '', path: '', ext: '', renderedMode: true });
  el.previewCopy.disabled = true;
  el.previewCopy.textContent = '复制';
  el.previewToggleMode.classList.add('hidden');
  el.previewDownload.removeAttribute('href');
  delete el.previewDownload.dataset.riskDownload;
  delete el.previewDownload.dataset.riskName;
  return ++previewSeq;
}

export function closeFilePreview() {
  resetPreview();
  el.previewModal.classList.add('hidden');
  el.previewBody.innerHTML = '';
  el.previewNotice.classList.add('hidden');
}

export async function openFilePreview(filePath) {
  if (!filePath) return;
  const seq = resetPreview();
  previewRequest = new AbortController();
  const fallbackName = filePath.split('/').pop() || '文件预览';
  el.previewTitle.textContent = fallbackName;
  el.previewMeta.textContent = filePath;
  const { href, riskUrl } = fileDownloadTarget(filePath);
  el.previewDownload.href = href;
  if (riskUrl) el.previewDownload.dataset.riskDownload = riskUrl;
  el.previewToggleMode.classList.add('hidden');
  el.previewNotice.classList.add('hidden');
  el.previewBody.innerHTML = '<div class="preview-loading">正在加载预览内容…</div>';
  el.previewModal.classList.remove('hidden');

  try {
    const data = await api(fileUrl(filePath) + '&preview=1', {
      signal: AbortSignal.any([previewRequest.signal, AbortSignal.timeout(15000)]),
    });
    if (seq !== previewSeq) return;
    el.previewCopy.disabled = false;
    if (data.truncated) el.previewCopy.textContent = '复制预览部分';
    previewState.path = data.path || filePath;
    previewState.content = data.content || '';
    previewState.ext = String(data.ext || '').toLowerCase();
    previewState.renderedMode = true;

    el.previewTitle.textContent = data.name || fallbackName;
    el.previewMeta.textContent = `${formatBytes(data.size)} · ${previewState.path}`;

    if (data.truncated) {
      el.previewNotice.textContent = `文件较大（共 ${formatBytes(data.size)}），此处仅预览前 512 KB，完整内容请点击右上角「下载」。`;
      el.previewNotice.classList.remove('hidden');
    }

    const canToggle =
      previewState.ext === '.md' ||
      previewState.ext === '.markdown' ||
      previewState.ext === '.json';
    el.previewToggleMode.classList.toggle('hidden', !canToggle);
    renderPreviewBody();
  } catch (err) {
    if (seq !== previewSeq) return;
    el.previewCopy.disabled = true;
    el.previewBody.innerHTML = `<div class="preview-loading">预览失败：${esc(err.message)}</div>`;
  }
}

export async function openFilePreviewByUrl({
  name = '文件预览',
  displayPath = '',
  previewUrl = '',
  downloadUrl = '',
  risky = false,
} = {}) {
  if (!previewUrl) return;
  const seq = resetPreview();
  previewRequest = new AbortController();
  const fallbackName = String(name || displayPath.split('/').pop() || '文件预览');
  el.previewTitle.textContent = fallbackName;
  el.previewMeta.textContent = displayPath || fallbackName;
  if (downloadUrl) {
    if (risky) {
      el.previewDownload.href = '#';
      el.previewDownload.dataset.riskDownload = downloadUrl;
      el.previewDownload.dataset.riskName = fallbackName;
    } else {
      el.previewDownload.href = downloadUrl;
      delete el.previewDownload.dataset.riskDownload;
      delete el.previewDownload.dataset.riskName;
    }
  }
  el.previewToggleMode.classList.add('hidden');
  el.previewNotice.classList.add('hidden');
  el.previewBody.innerHTML = '<div class="preview-loading">正在加载预览内容…</div>';
  el.previewModal.classList.remove('hidden');

  try {
    const data = await api(previewUrl, {
      signal: AbortSignal.any([previewRequest.signal, AbortSignal.timeout(15000)]),
    });
    if (seq !== previewSeq) return;
    el.previewCopy.disabled = false;
    if (data.truncated) el.previewCopy.textContent = '复制预览部分';
    previewState.path = data.path || displayPath || fallbackName;
    previewState.content = data.content || '';
    previewState.ext = String(data.ext || '').toLowerCase();
    previewState.renderedMode = true;

    el.previewTitle.textContent = data.name || fallbackName;
    el.previewMeta.textContent = `${formatBytes(data.size)} · ${previewState.path}`;

    if (data.truncated) {
      el.previewNotice.textContent = `文件较大（共 ${formatBytes(data.size)}），此处仅预览前 512 KB，完整内容请点击右上角「下载」。`;
      el.previewNotice.classList.remove('hidden');
    }

    const canToggle =
      previewState.ext === '.md' ||
      previewState.ext === '.markdown' ||
      previewState.ext === '.json';
    el.previewToggleMode.classList.toggle('hidden', !canToggle);
    renderPreviewBody();
  } catch (err) {
    if (seq !== previewSeq) return;
    el.previewCopy.disabled = true;
    el.previewBody.innerHTML = `<div class="preview-loading">预览失败：${esc(err.message)}</div>`;
  }
}

function confirmRiskyDownload(event) {
  if (event.type === 'auxclick' && event.button !== 1) return;
  const link = event.target.closest?.('a[data-risk-download]');
  if (!link) return;
  event.preventDefault();
  const url = new URL(link.dataset.riskDownload, location.origin);
  const isApiFile = url.pathname === '/api/file';
  const isCollabDeliverable = /^\/api\/collab\/tasks\/[^/]+\/deliverables\/[^/]+$/.test(url.pathname);
  if (url.origin !== location.origin || (!isApiFile && !isCollabDeliverable) || url.searchParams.get('download') !== '1') return;
  const name = isApiFile
    ? riskyDownloadName(url.searchParams.get('path'))
    : riskyDownloadName(link.dataset.riskName || url.pathname);
  if (!name || !window.confirm(`「${name}」可能包含可执行代码、敏感数据或未知内容。确认来源可信后再打开。继续下载？`)) return;
  const download = document.createElement('a');
  download.href = url.href;
  download.download = '';
  download.click();
}

export function bindPreviewActions() {
  document.addEventListener('click', confirmRiskyDownload);
  document.addEventListener('auxclick', confirmRiskyDownload);
  el.previewBackdrop.onclick = closeFilePreview;
  el.previewClose.onclick = closeFilePreview;
  el.previewToggleMode.onclick = () => {
    previewState.renderedMode = !previewState.renderedMode;
    renderPreviewBody();
  };
  el.previewCopy.onclick = async () => {
    if (el.previewCopy.disabled || !previewState.path) return;
    try {
      await navigator.clipboard.writeText(previewState.content || '');
      toast('已复制文件内容', 'ok');
    } catch {
      toast('复制失败，请手动选中复制', 'error');
    }
  };
}
