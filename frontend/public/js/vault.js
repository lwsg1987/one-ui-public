import { api } from './api.js';
import { toast } from './diagnostics.js';
import { el } from './dom.js';
import { renderMessages } from './messages.js';
import { state } from './state.js';
import { esc, fmtTime } from './utils.js';

let activeTab = 'manual'; // 'manual' | 'temp' | 'audit'
let searchQuery = '';
let revealedValues = new Map(); // name -> plaintext
let editingName = null; // null = create mode, string = edit existing
let rulesViewOpen = false;
let cachedRulesTemplate = '';
let loadSeq = 0;
let modalSessionSeq = 0;

function isVaultModalOpen() {
  return Boolean(el.vaultModal && !el.vaultModal.classList.contains('hidden'));
}

function updateTabButtons() {
  if (!el.vaultTabs) return;
  el.vaultTabs.querySelectorAll('[data-vault-tab]').forEach((btn) => {
    const isActive = !rulesViewOpen && btn.dataset.vaultTab === activeTab;
    btn.classList.toggle('active', isActive);
    btn.setAttribute('aria-selected', isActive ? 'true' : 'false');
  });
  if (el.vaultRulesBtn) {
    el.vaultRulesBtn.classList.toggle('primary', rulesViewOpen);
  }
  const isAudit = activeTab === 'audit';
  if (el.vaultToolbar) el.vaultToolbar.classList.toggle('hidden', rulesViewOpen || isAudit);
  if (el.vaultCreateBtn) el.vaultCreateBtn.classList.toggle('hidden', !rulesViewOpen && activeTab !== 'manual');
  if (el.vaultList) el.vaultList.classList.toggle('hidden', rulesViewOpen);
  if (el.vaultRulesWrap) el.vaultRulesWrap.classList.toggle('hidden', !rulesViewOpen);
  if (el.vaultFormWrap && (rulesViewOpen || activeTab !== 'manual')) {
    el.vaultFormWrap.classList.add('hidden');
  }
}

function updateCountsUI(counts, tempLimit = 1000) {
  if (!counts) return;
  if (el.vaultManualCount) el.vaultManualCount.textContent = String(counts.manual ?? 0);
  if (el.vaultTempCount) el.vaultTempCount.textContent = `${counts.temp ?? 0}/${tempLimit}`;
}

function hideForm() {
  editingName = null;
  if (el.vaultFormWrap) el.vaultFormWrap.classList.add('hidden');
  if (el.vaultNameInput) {
    el.vaultNameInput.value = '';
    el.vaultNameInput.disabled = false;
  }
  if (el.vaultValueInput) el.vaultValueInput.value = '';
  if (el.vaultDescInput) el.vaultDescInput.value = '';
  if (el.vaultTagsInput) el.vaultTagsInput.value = '';
}

function showForm(existing = null) {
  if (!el.vaultFormWrap) return;
  rulesViewOpen = false;
  activeTab = 'manual';
  updateTabButtons();
  editingName = existing ? existing.name : null;
  if (el.vaultFormTitle) el.vaultFormTitle.textContent = existing ? `编辑凭据：${existing.name}` : '新增手工凭据';
  if (el.vaultNameInput) {
    el.vaultNameInput.value = existing ? existing.name : '';
    el.vaultNameInput.disabled = Boolean(existing);
  }
  if (el.vaultValueInput) el.vaultValueInput.value = existing?.value ?? '';
  if (el.vaultDescInput) el.vaultDescInput.value = existing?.description ?? '';
  if (el.vaultTagsInput) el.vaultTagsInput.value = existing?.tags ?? '';
  el.vaultFormWrap.classList.remove('hidden');
  if (existing) el.vaultValueInput?.focus();
  else el.vaultNameInput?.focus();
}

function syncRedactionMapAfterChange(name, value, removed = false) {
  if (!state.currentRedactionMap || !name) return;
  const key = name.toLowerCase();
  let touched = false;
  for (const existingKey of Object.keys(state.currentRedactionMap)) {
    if (existingKey.toLowerCase() === key) {
      if (removed) {
        delete state.currentRedactionMap[existingKey];
      } else if (typeof value === 'string') {
        state.currentRedactionMap[existingKey] = {
          ...state.currentRedactionMap[existingKey],
          value,
        };
      }
      touched = true;
    }
  }
  if (touched && state.current) {
    renderMessages(false);
  }
}

function renderAuditList(items) {
  if (!el.vaultList) return;
  if (!items.length) {
    el.vaultList.innerHTML = '<div class="vault-empty">暂无操作审计记录</div>';
    return;
  }
  const actionLabels = {
    create: '新增',
    update: '更新',
    delete: '删除',
    read: '读取',
    read_miss: '未命中',
    auto_redact: '自动脱敏',
    promote: '转正手工',
    import_legacy: '旧库导入',
  };
  el.vaultList.innerHTML = `
    <div class="vault-audit-list">
      ${items.map((it) => `
        <div class="vault-audit-row">
          <span class="vault-audit-ts">${esc(fmtTime(it.ts))}</span>
          <span class="vault-audit-actor">${esc(it.actor || 'ui')}</span>
          <span class="vault-audit-action">${esc(actionLabels[it.action] || it.action)}</span>
          <span class="vault-audit-name">${esc(it.name || '-')}</span>
          <span class="vault-audit-detail">${esc(it.detail || '')}</span>
        </div>
      `).join('')}
    </div>
  `;
}

function renderSecretItems(items, kind) {
  if (!el.vaultList) return;
  if (!items.length) {
    const emptyText = kind === 'temp'
      ? (searchQuery ? '没有匹配的临时脱敏凭据' : '暂无临时脱敏凭据（输入已保存的手工凭据或命中脱敏规则时，会自动归档于此，保留近 1000 条）')
      : (searchQuery ? '没有匹配的手工凭据' : '还没有手工录入的凭据，点击右上角「新增凭据」开始');
    el.vaultList.innerHTML = `<div class="vault-empty">${esc(emptyText)}</div>`;
    return;
  }

  el.vaultList.innerHTML = items.map((it) => {
    const revealed = revealedValues.has(it.name);
    const valPreview = revealed
      ? `<code class="vault-val-plain">${esc(revealedValues.get(it.name))}</code>`
      : '<span class="vault-val-masked">••••••••••••</span>';
    const tagsHtml = String(it.tags || '')
      .split(',')
      .map((t) => t.trim())
      .filter(Boolean)
      .map((t) => `<span class="vault-tag">${esc(t)}</span>`)
      .join('');
    const sourceBadge = it.kind === 'temp' && it.source_ref
      ? `<span class="vault-source" title="来源会话">${esc(it.source_ref)}</span>`
      : '';
    const promoteBtn = it.kind === 'temp'
      ? `<button class="preview-btn vault-act-btn" type="button" data-vault-action="promote" data-name="${esc(it.name)}" title="转存为永久手工凭据">转正</button>`
      : `<button class="preview-btn vault-act-btn" type="button" data-vault-action="edit" data-name="${esc(it.name)}">编辑</button>`;

    return `
      <div class="vault-card" data-name="${esc(it.name)}">
        <div class="vault-card-head">
          <div class="vault-card-title">
            <b class="vault-name">${esc(it.name)}</b>
            ${it.kind === 'temp' ? '<span class="vault-kind-pill temp">临时脱敏</span>' : '<span class="vault-kind-pill manual">手工</span>'}
            ${sourceBadge}
          </div>
          <div class="vault-card-actions">
            <button class="preview-btn vault-act-btn" type="button" data-vault-action="toggle" data-name="${esc(it.name)}">${revealed ? '隐藏' : '查看'}</button>
            <button class="preview-btn vault-act-btn" type="button" data-vault-action="copy" data-name="${esc(it.name)}">复制</button>
            ${promoteBtn}
            <button class="preview-btn vault-act-btn danger" type="button" data-vault-action="delete" data-name="${esc(it.name)}">删除</button>
          </div>
        </div>
        ${it.description ? `<div class="vault-desc">${esc(it.description)}</div>` : ''}
        <div class="vault-val-row">${valPreview}</div>
        <div class="vault-card-foot">
          <div class="vault-tags">${tagsHtml}</div>
          <span class="vault-time">${it.kind === 'temp' ? '最近使用' : '更新于'} ${esc(fmtTime(it.kind === 'temp' ? it.last_used_at : it.updated_at))}</span>
        </div>
      </div>
    `;
  }).join('');

  el.vaultList.querySelectorAll('[data-vault-action]').forEach((btn) => {
    btn.onclick = () => void handleItemAction(btn.dataset.vaultAction, btn.dataset.name, btn);
  });
}

function findSecretCard(name) {
  if (!el.vaultList) return null;
  for (const card of el.vaultList.querySelectorAll('.vault-card')) {
    if (card.dataset.name === name) return card;
  }
  return null;
}

function updateCardRevealUI(name) {
  const card = findSecretCard(name);
  if (!card) return;
  const valRow = card.querySelector('.vault-val-row');
  const toggleBtn = card.querySelector('[data-vault-action="toggle"]');
  const revealed = revealedValues.has(name);
  if (valRow) {
    valRow.replaceChildren();
    if (revealed) {
      const code = document.createElement('code');
      code.className = 'vault-val-plain';
      code.textContent = revealedValues.get(name) ?? '';
      valRow.appendChild(code);
    } else {
      const masked = document.createElement('span');
      masked.className = 'vault-val-masked';
      masked.textContent = '••••••••••••';
      valRow.appendChild(masked);
    }
  }
  if (toggleBtn) {
    toggleBtn.textContent = revealed ? '隐藏' : '查看';
  }
}

async function handleItemAction(action, name, btnEl = null) {
  if (!name) return;
  const sessionSeq = modalSessionSeq;
  try {
    if (action === 'toggle') {
      if (revealedValues.has(name)) {
        revealedValues.delete(name);
        updateCardRevealUI(name);
        return;
      }
      if (btnEl) btnEl.disabled = true;
      try {
        const res = await api(`/api/vault/secrets/${encodeURIComponent(name)}`);
        if (sessionSeq !== modalSessionSeq || !isVaultModalOpen()) return;
        revealedValues.set(name, String(res.value ?? ''));
        updateCardRevealUI(name);
      } finally {
        if (btnEl) btnEl.disabled = false;
      }
      return;
    }

    if (action === 'copy') {
      let val = revealedValues.get(name);
      if (val === undefined) {
        const res = await api(`/api/vault/secrets/${encodeURIComponent(name)}`);
        if (sessionSeq !== modalSessionSeq) return;
        val = String(res.value ?? '');
      }
      await navigator.clipboard.writeText(val);
      toast(`已复制凭据「${name}」的值`, 'ok');
      return;
    }

    if (action === 'edit') {
      const res = await api(`/api/vault/secrets/${encodeURIComponent(name)}`);
      if (sessionSeq !== modalSessionSeq || !isVaultModalOpen()) return;
      showForm(res);
      return;
    }

    if (action === 'promote') {
      const suggested = window.prompt(`将临时脱敏凭据「${name}」转为永久手工凭据。\n可保持原名或输入新名称：`, name);
      if (suggested === null) return;
      const newName = suggested.trim() || name;
      await api(`/api/vault/secrets/${encodeURIComponent(name)}/promote`, {
        method: 'POST',
        body: JSON.stringify({ newName }),
      });
      revealedValues.delete(name);
      state.redactionHasRules = null;
      toast(`已转正为手工凭据「${newName}」`, 'ok');
      await loadVaultTab();
      return;
    }

    if (action === 'delete') {
      if (!window.confirm(`确定删除凭据「${name}」吗？删除后无法恢复。`)) return;
      await api(`/api/vault/secrets/${encodeURIComponent(name)}`, { method: 'DELETE' });
      revealedValues.delete(name);
      state.redactionHasRules = null;
      syncRedactionMapAfterChange(name, '', true);
      toast(`已删除凭据「${name}」`, 'ok');
      await loadVaultTab();
    }
  } catch (err) {
    toast(err.message || '操作失败', 'error');
  }
}

export async function loadVaultTab() {
  const seq = ++loadSeq;
  const sessionSeq = modalSessionSeq;
  updateTabButtons();
  if (el.vaultList) {
    el.vaultList.innerHTML = '<div class="vault-empty">正在加载…</div>';
  }
  try {
    const status = await api('/api/vault/status');
    if (seq !== loadSeq || sessionSeq !== modalSessionSeq || !isVaultModalOpen()) return;
    updateCountsUI(status?.counts, status?.tempLimit || 1000);

    if (activeTab === 'audit') {
      const auditRes = await api('/api/vault/audit?limit=120');
      if (seq !== loadSeq || sessionSeq !== modalSessionSeq || !isVaultModalOpen()) return;
      renderAuditList(auditRes.items || []);
      return;
    }

    const res = await api(
      `/api/vault/secrets?kind=${encodeURIComponent(activeTab)}&q=${encodeURIComponent(searchQuery)}`
    );
    if (seq !== loadSeq || sessionSeq !== modalSessionSeq || !isVaultModalOpen()) return;
    updateCountsUI(res.counts, res.tempLimit || 1000);
    renderSecretItems(res.items || [], activeTab);
  } catch (err) {
    if (seq === loadSeq && sessionSeq === modalSessionSeq && isVaultModalOpen() && el.vaultList) {
      el.vaultList.innerHTML = `<div class="vault-empty">加载失败：${esc(err.message || '未知错误')}</div>`;
    }
  }
}

export async function saveVaultForm() {
  const name = (el.vaultNameInput?.value || '').trim();
  const value = el.vaultValueInput?.value ?? '';
  const description = (el.vaultDescInput?.value || '').trim();
  const tags = (el.vaultTagsInput?.value || '').trim();
  if (!name) {
    toast('请输入凭据名称', 'error');
    el.vaultNameInput?.focus();
    return;
  }
  if (!value) {
    toast('请输入凭据值', 'error');
    el.vaultValueInput?.focus();
    return;
  }
  if (el.vaultSaveBtn) el.vaultSaveBtn.disabled = true;
  try {
    await api(`/api/vault/secrets/${encodeURIComponent(name)}`, {
      method: 'PUT',
      body: JSON.stringify({ value, description, tags, kind: 'manual' }),
    });
    revealedValues.delete(name);
    state.redactionHasRules = null;
    syncRedactionMapAfterChange(name, value, false);
    hideForm();
    toast(editingName ? `已更新凭据「${name}」` : `已保存手工凭据「${name}」`, 'ok');
    await loadVaultTab();
  } catch (err) {
    toast(`保存失败：${err.message}`, 'error');
  } finally {
    if (el.vaultSaveBtn) el.vaultSaveBtn.disabled = false;
  }
}

export async function openRulesEditor() {
  if (!el.vaultRulesWrap) return;
  if (rulesViewOpen) {
    closeRulesEditor();
    return;
  }
  const sessionSeq = modalSessionSeq;
  hideForm();
  rulesViewOpen = true;
  updateTabButtons();
  if (el.vaultRulesTestResult) {
    el.vaultRulesTestResult.classList.add('hidden');
    el.vaultRulesTestResult.textContent = '';
  }
  if (el.vaultRulesInput) {
    el.vaultRulesInput.disabled = true;
    el.vaultRulesInput.value = '正在加载规则…';
  }
  try {
    const res = await api('/api/vault/redaction-rules');
    if (sessionSeq !== modalSessionSeq || !isVaultModalOpen() || !rulesViewOpen) return;
    cachedRulesTemplate = String(res.template || '');
    if (el.vaultRulesInput) {
      el.vaultRulesInput.value = String(res.text || '');
      el.vaultRulesInput.disabled = false;
      el.vaultRulesInput.focus();
    }
    if (el.vaultRulesMeta) {
      el.vaultRulesMeta.textContent = res.parseError
        ? `当前规则文件存在格式异常：${res.parseError}`
        : res.count > 0
          ? `当前已保存 ${res.count} 条正则规则（启用 ${res.enabledCount} 条），与手工凭据值共同生效`
          : '当前未配置正则规则，仅按「我的凭据」中的手工凭据值脱敏；可点「填入常用示例」快速开始';
    }
  } catch (err) {
    if (el.vaultRulesInput) {
      el.vaultRulesInput.disabled = false;
      el.vaultRulesInput.value = '';
    }
    toast(`加载脱敏规则失败：${err.message}`, 'error');
  }
}

export function closeRulesEditor() {
  if (!rulesViewOpen) return;
  rulesViewOpen = false;
  updateTabButtons();
}

export async function saveRulesEditor() {
  if (!el.vaultRulesInput) return;
  const rawText = el.vaultRulesInput.value;
  if (el.vaultRulesSaveBtn) el.vaultRulesSaveBtn.disabled = true;
  try {
    const res = await api('/api/vault/redaction-rules', {
      method: 'PUT',
      body: JSON.stringify({ text: rawText }),
    });
    state.redactionHasRules = null;
    if (el.vaultRulesInput) el.vaultRulesInput.value = String(res.text || '');
    if (el.vaultRulesMeta) {
      el.vaultRulesMeta.textContent =
        res.count > 0
          ? `已保存 ${res.count} 条正则规则（启用 ${res.enabledCount} 条），与手工凭据值共同生效`
          : '已清空正则规则，当前仅按「我的凭据」中的手工凭据值脱敏';
    }
    toast(res.count > 0 ? `脱敏规则已保存（${res.enabledCount} 条生效）` : '已清空正则规则（手工凭据值检测仍生效）', 'ok');
  } catch (err) {
    toast(`保存失败：${err.message}`, 'error');
  } finally {
    if (el.vaultRulesSaveBtn) el.vaultRulesSaveBtn.disabled = false;
  }
}

export async function testRulesEditor() {
  if (!el.vaultRulesTestInput || !el.vaultRulesTestResult) return;
  const sampleText = el.vaultRulesTestInput.value;
  if (!sampleText.trim()) {
    toast('请先输入要试测的文本', 'error');
    el.vaultRulesTestInput.focus();
    return;
  }
  const rulesText = el.vaultRulesInput?.value || '';
  if (el.vaultRulesTestBtn) el.vaultRulesTestBtn.disabled = true;
  try {
    const res = await api('/api/vault/redaction-rules/test', {
      method: 'POST',
      body: JSON.stringify({ rulesText, sampleText }),
    });
    el.vaultRulesTestResult.classList.remove('hidden', 'is-error', 'is-hit', 'is-empty');
    if (res.count > 0) {
      el.vaultRulesTestResult.classList.add('is-hit');
      const sources = [...new Set((res.hits || []).map((h) => h.source))].join('、');
      el.vaultRulesTestResult.innerHTML =
        `<div><b>命中 ${res.count} 处</b>（${esc(sources)}）</div>` +
        `<div class="vault-rules-preview">${esc(res.maskedPreview)}</div>`;
    } else {
      el.vaultRulesTestResult.classList.add('is-empty');
      el.vaultRulesTestResult.textContent = '未命中任何正则规则或手工凭据值';
    }
  } catch (err) {
    el.vaultRulesTestResult.classList.remove('hidden', 'is-hit', 'is-empty');
    el.vaultRulesTestResult.classList.add('is-error');
    el.vaultRulesTestResult.textContent = `规则校验失败：${err.message}`;
  } finally {
    if (el.vaultRulesTestBtn) el.vaultRulesTestBtn.disabled = false;
  }
}

export function openVaultModal() {
  if (!el.vaultModal) return;
  modalSessionSeq++;
  rulesViewOpen = false;
  revealedValues.clear();
  hideForm();
  el.vaultModal.classList.remove('hidden');
  void loadVaultTab();
}

export function closeVaultModal() {
  if (!el.vaultModal) return;
  modalSessionSeq++;
  rulesViewOpen = false;
  revealedValues.clear();
  hideForm();
  if (el.vaultList) el.vaultList.replaceChildren();
  el.vaultModal.classList.add('hidden');
}

export function bindVaultEvents() {
  if (el.vaultBtn) el.vaultBtn.onclick = openVaultModal;
  if (el.vaultClose) el.vaultClose.onclick = closeVaultModal;
  if (el.vaultBackdrop) el.vaultBackdrop.onclick = closeVaultModal;
  if (el.vaultCreateBtn) el.vaultCreateBtn.onclick = () => showForm(null);
  if (el.vaultRulesBtn) el.vaultRulesBtn.onclick = () => void openRulesEditor();
  if (el.vaultCancelBtn) el.vaultCancelBtn.onclick = hideForm;
  if (el.vaultSaveBtn) el.vaultSaveBtn.onclick = () => void saveVaultForm();
  if (el.vaultRulesCancelBtn) el.vaultRulesCancelBtn.onclick = closeRulesEditor;
  if (el.vaultRulesSaveBtn) el.vaultRulesSaveBtn.onclick = () => void saveRulesEditor();
  if (el.vaultRulesTestBtn) el.vaultRulesTestBtn.onclick = () => void testRulesEditor();
  if (el.vaultRulesTestInput) {
    el.vaultRulesTestInput.addEventListener('keydown', (e) => {
      if (e.key === 'Enter') {
        e.preventDefault();
        void testRulesEditor();
      }
    });
  }
  if (el.vaultRulesTemplateBtn) {
    el.vaultRulesTemplateBtn.onclick = () => {
      if (!el.vaultRulesInput || !cachedRulesTemplate) return;
      if (el.vaultRulesInput.value.trim() && !window.confirm('当前输入框已有内容，确定用常用示例模板替换吗？')) return;
      el.vaultRulesInput.value = cachedRulesTemplate;
      el.vaultRulesInput.focus();
    };
  }
  if (el.vaultRulesFormatBtn) {
    el.vaultRulesFormatBtn.onclick = () => {
      if (!el.vaultRulesInput) return;
      const raw = el.vaultRulesInput.value.trim();
      if (!raw) return;
      try {
        el.vaultRulesInput.value = JSON.stringify(JSON.parse(raw), null, 2);
        toast('JSON 已格式化', 'ok');
      } catch (err) {
        toast(`JSON 语法有误：${err.message}`, 'error');
      }
    };
  }
  if (el.vaultRulesClearBtn) {
    el.vaultRulesClearBtn.onclick = () => {
      if (!el.vaultRulesInput) return;
      el.vaultRulesInput.value = '';
      el.vaultRulesInput.focus();
    };
  }

  if (el.vaultTabs) {
    el.vaultTabs.querySelectorAll('[data-vault-tab]').forEach((btn) => {
      btn.onclick = () => {
        rulesViewOpen = false;
        activeTab = btn.dataset.vaultTab || 'manual';
        revealedValues.clear();
        hideForm();
        void loadVaultTab();
      };
    });
  }
  if (el.vaultSearch) {
    let searchTimer = null;
    el.vaultSearch.addEventListener('input', () => {
      searchQuery = el.vaultSearch.value.trim();
      if (searchTimer) clearTimeout(searchTimer);
      searchTimer = setTimeout(() => void loadVaultTab(), 160);
    });
  }
}

let previewTimer = null;
let previewSeq = 0;
let draftReview = null;

function isCurrent(draft) {
  return draft && draft.scope.backend === state.backend && draft.scope.sid === state.current?.id &&
    draft.text === el.input.value;
}

export function composerReviewChoice() {
  if (!isCurrent(draftReview) || !draftReview.refs.size) return {};
  return {
    clientMessageId: draftReview.scope.clientMessageId,
    reviewExceptions: { length: draftReview.text.trim().length, refs: [...draftReview.refs] },
  };
}

export function clearComposerRedactionHint() {
  clearTimeout(previewTimer);
  previewTimer = null;
  previewSeq++;
  draftReview = null;
  if (el.composerRedactionHint) {
    el.composerRedactionHint.classList.add('hidden');
    el.composerRedactionHint.replaceChildren();
  }
}

function showPreview(res, draft) {
  const hint = el.composerRedactionHint;
  const choices = res.choices || [];
  if (res.modelScan === 'unavailable' || res.modelScan === 'limited') {
    const status = document.createElement('span');
    status.textContent = res.modelScan === 'limited' ? '部分正文由本地规则检测' : '本地模型暂不可用，凭据规则继续检测';
    hint.append(status);
  }
  const fixed = res.count + (res.pending || 0) - choices.length;
  if (fixed) {
    const status = document.createElement('span');
    status.textContent = fixed + ' 处匹配受保护规则 · 自动脱敏';
    hint.append(status);
  }
  const names = { pwd: '密码', key: '密钥', tok: '令牌' };
  const offset = draft.text.length - draft.text.trimStart().length;
  choices.forEach(({ start, end, category, ref }, index) => {
    const row = document.createElement('div');
    row.className = 'review-choice';
    const locate = document.createElement('button');
    locate.type = 'button';
    const name = '疑似' + (names[category] || '凭据') + (choices.length > 1 ? ' ' + (index + 1) : '');
    locate.textContent = name;
    locate.title = '在输入框中选中此处';
    locate.onclick = () => {
      if (!isCurrent(draft)) return;
      el.input.focus();
      el.input.setSelectionRange(offset + start, offset + end);
    };
    const status = document.createElement('span');
    const toggle = document.createElement('button');
    toggle.type = 'button';
    toggle.className = 'review-toggle';
    function update() {
      const plain = draft.refs.has(ref);
      row.classList.toggle('is-plain', plain);
      status.textContent = plain ? '本次明文发送' : '默认脱敏';
      toggle.textContent = plain ? '撤销' : '这不是敏感凭据';
      toggle.title = plain ? '恢复默认保护' : '仅本次将此处原文发给智能体并写入会话';
      toggle.setAttribute('aria-label', toggle.textContent + '（' + name + '）');
    }
    toggle.onclick = () => {
      if (!isCurrent(draft) || draft !== draftReview) return;
      if (!draft.refs.delete(ref)) draft.refs.add(ref);
      update();
    };
    update();
    row.append(locate, status, toggle);
    hint.append(row);
  });
  hint.classList.toggle('hidden', !hint.childElementCount);
}

export function scheduleComposerRedactionPreview() {
  if (!el.composerRedactionHint || !el.input) return;
  clearComposerRedactionHint();
  const text = el.input.value;
  if (!text.trim()) return;
  const seq = previewSeq;
  previewTimer = setTimeout(async () => {
    previewTimer = null;
    const scope = {
      backend: state.backend, sid: state.current?.id,
      clientMessageId: Array.from(crypto.getRandomValues(new Uint8Array(16)), b => b.toString(16).padStart(2, '0')).join(''),
    };
    const draft = { text, scope, refs: new Set() };
    try {
      const res = await api('/api/redaction/preview', {
        method: 'POST', body: JSON.stringify({ text, scope }),
      });
      if (seq !== previewSeq || !isCurrent(draft)) return;
      state.redactionHasRules = res.hasRules;
      draftReview = draft;
      showPreview(res, draft);
    } catch {
      if (seq === previewSeq) clearComposerRedactionHint();
    }
  }, 320);
}
