import { el } from './dom.js';
import { state } from './state.js';
import { fmtTime } from './utils.js';

export function recordDiagnostic(input, context = {}) {
  const message = typeof input === 'string'
    ? input
    : String(input?.message || '发生未知错误');
  if (
    typeof input === 'string' &&
    state.lastDiagnostic &&
    (state.lastDiagnostic.message === message || message.includes(state.lastDiagnostic.message)) &&
    state.lastDiagnostic.endpoint
  ) {
    return;
  }
  state.lastDiagnostic = {
    time: new Date().toISOString(),
    message,
    status: input?.status ?? context.status ?? null,
    endpoint: input?.endpoint || context.endpoint || '',
    backend: context.backend || state.backend,
    sessionId: context.sessionId || state.current?.id || '',
    detail: input?.detail || context.detail || '',
  };
  el.diagnosticBtn.classList.remove('hidden');
}

export function diagnosticText(d = state.lastDiagnostic) {
  if (!d) return '暂无错误诊断记录';
  return [
    `时间：${fmtTime(d.time)}`,
    `智能体：${d.backend || '未知'}`,
    `会话：${d.sessionId || '无'}`,
    `接口：${d.endpoint || '无'}`,
    `HTTP：${d.status ?? '无'}`,
    '',
    `错误：${d.message}`,
    d.detail ? `\n详情：\n${d.detail}` : '',
  ].filter(Boolean).join('\n');
}

export function openDiagnosticModal(diagnostic = state.lastDiagnostic) {
  const d = diagnostic?.time ? diagnostic : state.lastDiagnostic;
  el.diagnosticBody.textContent = diagnosticText(d);
  el.diagnosticMeta.textContent = d?.time ? `错误记录 · ${fmtTime(d.time)}` : '暂无错误诊断记录';
  el.diagnosticModal.classList.remove('hidden');
  el.diagnosticCopy.focus({ preventScroll: true });
}

export function closeDiagnosticModal() {
  el.diagnosticModal.classList.add('hidden');
}

export function toast(msg, type = 'info', options = {}) {
  const error = type === 'error';
  if (error) recordDiagnostic(msg);
  const snapshot = error && state.lastDiagnostic;
  const wrap = el.toastWrap;
  for (const old of [...wrap.children]) {
    if (old.firstChild?.textContent === msg && !options.action) old.remove();
  }
  while (wrap.childElementCount >= 3) wrap.firstElementChild.remove();
  const node = document.createElement('div');
  node.className = 'toast ' + type;
  const label = document.createElement('span');
  label.textContent = msg;
  node.append(label);
  const button = (text, fn) => {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.textContent = text;
    btn.onclick = () => { node.remove(); fn?.(); };
    node.append(btn);
  };
  if (options.action) button(options.label, options.action);
  if (error) button('详情', () => openDiagnosticModal(snapshot));
  if (error || options.action) button('关闭');
  wrap.append(node);
  let timer;
  const resume = () => {
    clearTimeout(timer);
    if (!node.matches(':focus-within, :hover')) {
      timer = setTimeout(() => node.remove(), options.duration || (error ? 8000 : 3600));
    }
  };
  node.onmouseenter = () => clearTimeout(timer);
  node.onmouseleave = resume;
  node.addEventListener('focusin', () => clearTimeout(timer));
  node.addEventListener('focusout', () => queueMicrotask(resume));
  resume();
}
