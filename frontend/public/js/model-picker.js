import { sessionList } from './cache.js';
import { $, el } from './dom.js';
import { effortOptions, modelCatalog } from './model_options.js';
import { selectModel } from './models.js';
import { state } from './state.js';
import { getRecentModels } from './storage.js';

function choice(label, current, onSelect) {
  const button = document.createElement('button');
  button.type = 'button';
  button.textContent = label;
  if (current) button.setAttribute('aria-current', 'true');
  button.onclick = onSelect;
  return button;
}

const MAX_FILTERED_RESULTS = 200;
const PAGE_SIZE = 80;

function matchesQuery(item, terms) {
  const haystack = `${item.provider || ''} ${item.name || ''} ${item.id || ''}`.toLowerCase();
  return terms.every((term) => haystack.includes(term));
}

function emptyNotice(text) {
  const div = document.createElement('div');
  div.className = 'picker-empty';
  div.textContent = text;
  return div;
}

export function initModelPicker(dialog) {
  if (!dialog?.showModal) return;
  const trigger = $('#modelTrigger');
  const heading = $('#modelHeading');
  const back = $('#modelBack');
  const search = $('#modelSearch');
  const choices = $('#modelChoices');
  const recents = $('#modelRecents');
  const history = $('#modelHistory');
  let catalog;
  let source;
  let activeGroup = null;
  let activeGroupIndex = 0;

  function syncTrigger() {
    if (source !== state.models) {
      source = state.models;
      catalog = modelCatalog(source, state.backend);
    }
    const refreshing = Boolean(state.refreshingBackends?.has(state.backend));
    const current = catalog.byId.get(el.model.value);
    trigger.disabled = refreshing || !catalog.byId.size;
    trigger.setAttribute('aria-busy', refreshing ? 'true' : 'false');
    $('#modelProvider').textContent = current?.provider || '';
    const name = current?.name || (catalog.byId.size ? '请选择可用渠道' : '无可用模型');
    $('#modelName').textContent = name;
    trigger.title = refreshing ? '正在同步智能体模型清单，请稍候…'
      : state.backend === 'pi' && !catalog.byId.size ? '请在 Pi CLI 登录模型供应商，然后刷新模型列表'
      : current ? `${current.provider} · ${name}` : name;
    if (!refreshing && state.backend === 'opencode' && current) {
      const selected = source.find(item => item.id === current.id);
      if (selected?.limit?.output) {
        trigger.title += ` · 输出上限 ${selected.limit.output.toLocaleString('zh-CN')} Token`;
        if (selected.declaredOutput > selected.limit.output) {
          trigger.title += `（模型声明 ${selected.declaredOutput.toLocaleString('zh-CN')}）`;
        }
      }
    }
    trigger.setAttribute('aria-label', `选择模型：${trigger.title}`);
  }

  function position() {
    if (!dialog.open) return;
    const rect = trigger.getBoundingClientRect();
    dialog.style.setProperty('--center', `${rect.left + rect.width / 2}px`);
    dialog.style.setProperty('--available', `${Math.max(0, rect.top - 16)}px`);
  }

  function setChoiceNodes(title, nodes, { focusIndex = -1, showHistory = false } = {}) {
    heading.textContent = title;
    choices.replaceChildren(...nodes);
    choices.scrollTop = 0;
    if (history) history.hidden = !showHistory || !recents.childElementCount;
    if (focusIndex >= 0) {
      nodes[focusIndex]?.focus?.();
    }
  }

  function renderFilteredList(title, items, { includeProvider = false, showHistory = false } = {}) {
    const visible = items.slice(0, MAX_FILTERED_RESULTS);
    const nodes = visible.map((item) => {
      const label = includeProvider ? `${item.provider} · ${item.name}` : item.name;
      const button = choice(label, item.id === el.model.value, () => selectModel(item.id));
      button.title = item.id;
      return button;
    });
    if (!nodes.length) {
      nodes.push(emptyNotice('没有匹配的模型'));
    } else if (items.length > MAX_FILTERED_RESULTS) {
      const hint = document.createElement('div');
      hint.className = 'picker-hint';
      hint.textContent = `已显示前 ${MAX_FILTERED_RESULTS} / ${items.length} 个匹配项，请继续输入缩小范围`;
      nodes.push(hint);
    }
    setChoiceNodes(title, nodes, { showHistory });
  }

  function renderCurrentView({ focusSearch = false, focusIndex = -1 } = {}) {
    const rawQuery = String(search?.value || '').trim().toLowerCase();
    const terms = rawQuery ? rawQuery.split(/\s+/).filter(Boolean) : [];

    if (activeGroup) {
      back.hidden = state.backend === 'agy';
      back.onclick = () => {
        if (search) search.value = '';
        showProviders(activeGroupIndex);
      };
      if (terms.length) {
        const filtered = activeGroup.items.filter((item) => matchesQuery(item, terms));
        renderFilteredList(`${activeGroup.provider}（${filtered.length}）`, filtered);
      } else {
        const items = activeGroup.items.slice();
        const pos = items.findIndex(item => item.id === el.model.value);
        if (pos >= PAGE_SIZE) items.unshift(...items.splice(pos, 1));
        const more = document.createElement('button');
        more.className = 'picker-more';
        let offset = 0;
        const append = () => {
          more.remove();
          const batch = items.slice(offset, offset + PAGE_SIZE).map(({ id, name }) => {
            const button = choice(name, id === el.model.value, () => selectModel(id));
            button.title = id;
            return button;
          });
          choices.append(...batch);
          offset += batch.length;
          if (offset < items.length) {
            more.textContent = `加载更多 · 剩余 ${items.length - offset} 项`;
            choices.append(more);
          }
          return batch[0];
        };
        more.onclick = () => append()?.focus();
        setChoiceNodes(activeGroup.provider, []);
        append();
      }
    } else if (terms.length) {
      back.hidden = true;
      const allItems = catalog.groups.flatMap((group) => group.items);
      const filtered = allItems.filter((item) => matchesQuery(item, terms));
      renderFilteredList(`搜索结果（${filtered.length}）`, filtered, { includeProvider: true, showHistory: false });
    } else {
      back.hidden = true;
      const buttons = catalog.groups.map((group, groupIndex) => {
        const active = group.items.some((item) => item.id === el.model.value);
        const button = choice(group.provider, active, () => {
          if (search) search.value = '';
          showModels(group, groupIndex);
        });
        const count = document.createElement('small');
        count.textContent = `${group.items.length} 款  ›`;
        button.append(count);
        return button;
      });
      setChoiceNodes('模型供应商', buttons, {
        focusIndex: focusSearch ? -1 : focusIndex,
        showHistory: true,
      });
    }

    if (focusSearch && search) {
      search.focus({ preventScroll: true });
    }
  }

  function showModels(group, index) {
    activeGroup = group;
    activeGroupIndex = index;
    if (search) search.placeholder = `筛选 ${group.provider} 的模型…`;
    renderCurrentView({ focusSearch: Boolean(search) });
  }

  function showProviders(index = 0) {
    activeGroup = null;
    if (search) search.placeholder = '筛选模型或供应商…';
    renderCurrentView({ focusSearch: Boolean(search), focusIndex: index });
  }

  function showRecent() {
    recents.replaceChildren();
    const sessions = sessionList(state.backend, false);
    for (const recent of getRecentModels(state.backend, sessions, catalog.byId)) {
      const model = catalog.byId.get(recent.id);
      const { target } = effortOptions(model, recent.effort, state);
      const active = model.id === el.model.value && target === el.effort.value;
      recents.append(choice(`${model.provider} · ${model.name} · ${target}`, active, () => selectModel(model.id, target)));
    }
    if (history) history.hidden = !recents.childElementCount;
    recents.scrollTop = 0;
  }

  if (search) {
    search.addEventListener('input', () => renderCurrentView({ focusSearch: false }));
  }

  trigger.onclick = () => {
    if (state.refreshingBackends?.has(state.backend)) return;
    if (search) search.value = '';
    showRecent();
    dialog.showModal();
    position();
    if (state.backend === 'agy' && catalog.groups.length === 1) showModels(catalog.groups[0], 0);
    else showProviders();
    trigger.setAttribute('aria-expanded', 'true');
  };
  $('#modelClose').onclick = () => dialog.close();
  dialog.onkeydown = (event) => {
    event.stopPropagation();
    if (event.isComposing) return;
    const inSearch = event.target === search;
    if (event.key === 'Escape' && inSearch && search.value) {
      search.value = '';
      renderCurrentView({ focusSearch: true });
      event.preventDefault();
      return;
    }
    if (event.key === 'Enter' && inSearch) {
      const firstBtn = choices.querySelector('button');
      if (firstBtn) {
        firstBtn.click();
        event.preventDefault();
      }
      return;
    }
    if (event.key === 'ArrowLeft' && !inSearch && !back.hidden) {
      back.click();
    } else if (event.key === 'ArrowRight' && !inSearch && back.hidden && choices.contains(event.target)) {
      event.target.click();
    } else if (event.key === 'ArrowUp' || event.key === 'ArrowDown') {
      const buttons = [
        ...(search ? [search] : []),
        ...choices.querySelectorAll('button'),
        ...(history?.hidden ? [] : recents.querySelectorAll('button')),
      ];
      const index = buttons.indexOf(document.activeElement);
      const step = event.key === 'ArrowUp' ? -1 : 1;
      const next = buttons[(index + step + buttons.length) % buttons.length];
      if (step === 1 && next?.classList.contains('picker-more')) next.click();
      else next?.focus();
    } else return;
    event.preventDefault();
  };
  dialog.onclick = (event) => {
    if (event.target !== dialog) return;
    const rect = dialog.getBoundingClientRect();
    if (event.clientX < rect.left || event.clientX > rect.right || event.clientY < rect.top || event.clientY > rect.bottom) dialog.close();
  };
  dialog.onclose = () => {
    trigger.setAttribute('aria-expanded', 'false');
    trigger.focus({ preventScroll: true });
  };
  window.addEventListener('resize', position);
  el.model.addEventListener('modelsrendered', () => {
    if (dialog.open) dialog.close();
    syncTrigger();
  });
  el.model.addEventListener('modelsrefreshstate', syncTrigger);
  syncTrigger();
  el.model.classList.add('hidden');
  el.compactModel.classList.add('hidden');
  trigger.classList.remove('hidden');
}
