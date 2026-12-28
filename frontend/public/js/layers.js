import { el } from './dom.js';

// Classic and Studio share the same modal markup. Keep non-modal search outside the focus trap.
const selector = '.preview-modal:not(#messageSearchModal)';
const stack = [];
let lastFocus;
const visible = node => node?.isConnected && !node.closest('[inert],.hidden') && node.getClientRects().length;
const controls = layer => [...layer.querySelectorAll('button:not(:disabled),a[href],input:not(:disabled),select:not(:disabled),textarea:not(:disabled),[tabindex="0"]')].filter(visible);
function focusFirst(layer) {
  const first = controls(layer)[0];
  (first || layer).focus({ preventScroll: true });
}

export function bindLayers() {
  const dialogs = [...document.querySelectorAll(selector)];
  const drawer = el.sidebar;
  const main = document.querySelector('.main');
  const top = () => stack.at(-1)?.layer || (drawer.classList.contains('open') ? drawer : null);
  const update = () => {
    const active = document.activeElement;
    let restore;
    for (let i = stack.length - 1; i >= 0; i--) {
      if (stack[i].layer.classList.contains('hidden')) {
        if (i === stack.length - 1) restore = stack[i].opener;
        stack.splice(i, 1);
      }
    }
    for (const layer of dialogs) {
      if (layer.classList.contains('hidden') || stack.some(item => item.layer === layer)) continue;
      const opener = layer.contains(active) ? lastFocus : active;
      stack.push({ layer, opener });
    }
    const layer = top();
    el.app.inert = stack.length > 0;
    main.inert = drawer.classList.contains('open');
    el.messageSearchModal.inert = Boolean(layer);
    if (layer && !el.messageSearchModal.classList.contains('hidden')) el.messageSearchClose.click();
    dialogs.forEach(d => {
      d.inert = !d.classList.contains('hidden') && d !== layer;
      d.style.zIndex = d === layer ? '55' : '';
    });
    if (restore && visible(restore) && (!layer || layer.contains(restore))) restore.focus({ preventScroll: true });
    else if (layer && !layer.contains(document.activeElement)) focusFirst(layer);
    else if (restore && !layer && !visible(active)) el.input.focus({ preventScroll: true });
  };
  const observer = new MutationObserver(update);
  for (const d of [...dialogs, drawer]) observer.observe(d, { attributes: true, attributeFilter: ['class'] });
  document.addEventListener('focusin', e => {
    if (e.target.closest(selector) && !e.target.closest(selector).contains(e.relatedTarget)) lastFocus = e.relatedTarget;
  }, true);
  document.addEventListener('keydown', e => {
    if (document.querySelector('dialog[open]') || e.isComposing || e.keyCode === 229) return;
    const layer = top();
    if (!layer) return;
    if ((e.ctrlKey || e.metaKey) && ['b','f','k'].includes(e.key.toLowerCase())) {
      if (layer !== drawer || e.key.toLowerCase() === 'f') e.stopPropagation();
      return;
    }
    if (e.key === 'Escape' && layer === drawer && !document.body.classList.contains('studio')) {
      e.preventDefault();
      e.stopPropagation();
      el.closeDrawer.click();
      return;
    }
    if (e.key === 'Escape' && !e.defaultPrevented && layer !== drawer) {
      e.preventDefault();
      e.stopPropagation();
      layer.querySelector('.preview-backdrop').click();
      return;
    }
    if (e.key !== 'Tab') return;
    const list = controls(layer);
    const at = list.indexOf(document.activeElement);
    if (at < 0 || (e.shiftKey ? at === 0 : at === list.length - 1)) {
      e.preventDefault();
      (e.shiftKey ? list.at(-1) : list[0])?.focus();
    }
  }, true);
  const bar = document.querySelector('.topbar');
  new ResizeObserver(() => {
    el.toastWrap.style.setProperty('--bar-bottom', Math.ceil(bar.getBoundingClientRect().bottom) + 'px');
  }).observe(bar);
}
