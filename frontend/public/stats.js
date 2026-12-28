import { preferences } from './js/preferences.js';
const $ = (s) => document.querySelector(s);

const esc = (s) =>
  String(s ?? '').replace(/[&<>'"]/g, (c) => ({
    '&': '&amp;',
    '<': '&lt;',
    '>': '&gt;',
    "'": '&#39;',
    '"': '&quot;',
  }[c]));

let activeTimeZone = (() => {
  try {
    const raw = preferences.getItem('oneui:settings');
    const parsed = raw ? JSON.parse(raw) : null;
    if (typeof parsed?.timeZone === 'string' && parsed.timeZone.trim()) {
      new Intl.DateTimeFormat('en-US', { timeZone: parsed.timeZone.trim() });
      return parsed.timeZone.trim();
    }
  } catch {}
  try {
    return Intl.DateTimeFormat().resolvedOptions().timeZone || 'Asia/Shanghai';
  } catch {
    return 'Asia/Shanghai';
  }
})();

function fmtTime(x, timeZone = activeTimeZone) {
  try {
    return new Date(x).toLocaleString('zh-CN', {
      timeZone,
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
    });
  } catch {
    return '';
  }
}

function fmtTokens(n) {
  const num = Number(n || 0);
  if (!Number.isFinite(num) || num <= 0) return '0';
  if (num >= 1_000_000_000) return `${(num / 1_000_000_000).toFixed(2)}B`;
  if (num >= 1_000_000) return `${(num / 1_000_000).toFixed(2)}M`;
  if (num >= 10_000) return `${(num / 1_000).toFixed(1)}K`;
  return Math.round(num).toLocaleString('zh-CN');
}

function hitColorClass(rate) {
  const r = Number(rate || 0);
  if (r >= 70) return 'hit-high';
  if (r >= 30) return 'hit-mid';
  return '';
}

const el = {
  updatedAt: $('#statsUpdatedAt'),
  rangeTabs: $('#statsRangeTabs'),
  backendTabs: $('#statsBackendTabs'),
  refresh: $('#statsRefresh'),
  body: $('#statsBody'),
};

const params = new URLSearchParams(location.search);
const state = {
  range: ['today', '7d', '30d', 'all'].includes(params.get('range')) ? params.get('range') : '7d',
  backend: params.get('backend') || 'all',
  reqSeq: 0,
  controller: null,
};

function syncTabsUi() {
  el.rangeTabs.querySelectorAll('button').forEach((b) => {
    b.classList.toggle('active', b.dataset.range === state.range);
    b.setAttribute('aria-pressed', String(b.dataset.range === state.range));
  });
  el.backendTabs.querySelectorAll('button').forEach((b) => {
    b.classList.toggle('active', b.dataset.backend === state.backend);
    b.setAttribute('aria-pressed', String(b.dataset.backend === state.backend));
  });
  try {
    const next = new URLSearchParams({ range: state.range, backend: state.backend }).toString();
    history.replaceState(null, '', `?${next}`);
  } catch {}
}

function fmtUsd(v, matched = true, allowPartial = false) {
  const n = Number(v || 0);
  if (!matched && (!allowPartial || !Number.isFinite(n) || n <= 0)) return '—';
  const prefix = !matched && allowPartial ? '≈' : '';
  if (!Number.isFinite(n) || n <= 0) return '$0';
  if (n < 0.001) return `${prefix}<$0.001`;
  if (n < 1) return `${prefix}$${n.toFixed(3)}`;
  if (n < 100) return `${prefix}$${n.toFixed(2)}`;
  return `${prefix}$${n.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
}

function fmtPriceHint(p) {
  if (!p || !p.matched) return '暂无官方标准价';
  if (p.input === 0 && p.output === 0) return `${p.label}（免费）`;
  return `${p.label} 官价 ($/1M): 入 $${p.input} · 缓 $${p.cacheRead} · 出 $${p.output}`;
}

const narrowStats = matchMedia('(max-width:640px)');
let currentStats;
narrowStats.addEventListener('change', () => {
  if (currentStats) renderTokenStats(currentStats);
});

function renderTokenStats(data) {
  currentStats = data;
  if (typeof data.timeZone === 'string' && data.timeZone.trim()) {
    try {
      new Intl.DateTimeFormat('en-US', { timeZone: data.timeZone.trim() });
      activeTimeZone = data.timeZone.trim();
    } catch {}
  }
  const s = data.summary || {};
  const outShare = s.totalTokens > 0 ? ((s.outputTokens / s.totalTokens) * 100).toFixed(1) : '0.0';
  el.updatedAt.textContent = `原生引擎实时聚合 · 按官方标准价折算 · 更新于 ${fmtTime(data.generatedAt)} (${activeTimeZone})`;

  const unmatchedList = Array.isArray(s.unmatchedModels) ? s.unmatchedModels : [];
  const unmatchedCount = Number.isFinite(Number(s.unmatchedModelCount))
    ? Number(s.unmatchedModelCount)
    : unmatchedList.length;
  const costSub = s.pricingMatched === false && unmatchedCount > 0
    ? `缓存省下 ${fmtUsd(s.cacheSavedUsd)} · ${unmatchedCount} 个未计价`
    : `缓存命中省下 ${fmtUsd(s.cacheSavedUsd)}`;
  const notesHtml = Array.isArray(data.notes) && data.notes.length
    ? `<div class="stats-panel" style="padding:12px 16px;font-size:12.5px;color:var(--muted)">${data.notes.map((n) => `<div>• ${esc(n)}</div>`).join('')}</div>`
    : '';

  const kpiHtml = `
    <div class="kpi-grid kpi-5">
      <div class="kpi-card kpi-cost">
        <div class="kpi-label">官价估算成本</div>
        <div class="kpi-value" title="${unmatchedList.length ? esc(`未匹配模型：${unmatchedList.join('、')}`) : '按官方标准价估算'}">${fmtUsd(s.costUsd, s.pricingMatched !== false, true)}</div>
        <div class="kpi-sub">${esc(costSub)}</div>
      </div>
      <div class="kpi-card">
        <div class="kpi-label">总 Token 用量</div>
        <div class="kpi-value" title="${Math.round(s.totalTokens || 0).toLocaleString('zh-CN')}">${fmtTokens(s.totalTokens)}</div>
        <div class="kpi-sub">新输入 ${fmtTokens(s.freshInput)} · 缓存 ${fmtTokens(s.cacheRead)}</div>
      </div>
      <div class="kpi-card">
        <div class="kpi-label">缓存命中率</div>
        <div class="kpi-value ${hitColorClass(s.cacheHitRate)}">${Number(s.cacheHitRate || 0).toFixed(1)}%</div>
        <div class="kpi-bar"><span style="width:${Math.min(100, Math.max(0, Number(s.cacheHitRate || 0)))}%"></span></div>
        <div class="kpi-sub">命中 ${fmtTokens(s.cacheRead)} / 输入 ${fmtTokens(s.totalInput)}</div>
      </div>
      <div class="kpi-card">
        <div class="kpi-label">输出 Token</div>
        <div class="kpi-value" title="${Math.round(s.outputTokens || 0).toLocaleString('zh-CN')}">${fmtTokens(s.outputTokens)}</div>
        <div class="kpi-sub">占总用量 ${outShare}%</div>
      </div>
      <div class="kpi-card">
        <div class="kpi-label">模型调用次数</div>
        <div class="kpi-value">${Number(s.calls || 0).toLocaleString('zh-CN')}</div>
        <div class="kpi-sub">覆盖 ${Number(s.sessions || 0).toLocaleString('zh-CN')} 个会话</div>
      </div>
    </div>
  `;

  const backends = data.byBackend || [];
  if (el.backendTabs.children.length === 1) {
    for (const { id, label } of backends) {
      const button = document.createElement('button');
      button.type = 'button';
      button.dataset.backend = id;
      button.textContent = label;
      el.backendTabs.appendChild(button);
    }
    syncTabsUi();
  }
  const stackSegs = backends
    .filter((b) => b.sharePct > 0)
    .map((b) => `<div class="stack-seg ${b.id}" style="width:${Math.max(1.5, b.sharePct)}%" title="${esc(b.label)}：${fmtTokens(b.totalTokens)} (${b.sharePct}%) · 官价 ${fmtUsd(b.costUsd, b.pricingMatched !== false)}"></div>`)
    .join('');

  const backendCardsHtml = `
    <div class="stats-panel">
      <div class="stats-panel-head">
        <h3>智能体用量与成本占比</h3>
        <small>点击卡片可快速筛选对应智能体</small>
      </div>
      <div class="stack-bar">${stackSegs || '<div style="width:100%;background:var(--surface)"></div>'}</div>
      <div class="backend-cards">
        ${backends
          .map(
            (b) => `
          <button type="button" aria-pressed="${state.backend === b.id}" class="bcard ${state.backend === b.id ? 'selected' : ''}" data-pick-backend="${b.id}">
            <div class="bcard-top">
              <span class="bcard-name"><i class="bdot ${b.id}"></i>${esc(b.label)}</span>
              <span class="bcard-cost" title="${b.pricingMatched === false ? '该智能体包含未匹配官方价格的模型，已按已匹配模型汇总' : '按官方标准价估算'}">${fmtUsd(b.costUsd, b.pricingMatched !== false, true)}</span>
            </div>
            <div class="bcard-num">${fmtTokens(b.totalTokens)} <small class="bcard-share">${b.sharePct.toFixed(1)}%</small></div>
            <div class="bcard-meta">
              <span>命中率 ${b.cacheHitRate.toFixed(1)}%</span>
              <span>${b.calls.toLocaleString('zh-CN')} 次 · ${b.sessions} 会话</span>
            </div>
          </button>`
          )
          .join('')}
      </div>
    </div>
  `;

  const models = data.byModel || [];
  const modelsHtml = `
    <div class="stats-panel">
      <div class="stats-panel-head">
        <h3>模型使用比例与官价估算</h3>
        <small>按总 Token 消耗降序（Top ${models.length}，悬停成本可看官方单价）</small>
      </div>
      ${
        models.length
          ? `<div class="model-list">
              ${models
                .map(
                  (m) => `
                <div class="model-row">
                  <div class="model-row-top">
                    <div class="model-row-name">
                      <span class="btag ${m.backend}">${esc(m.backendLabel)}</span>
                      <span title="${esc(m.model)}">${esc(m.model)}</span>
                    </div>
                    <div class="model-row-nums">
                      <b class="cost-val" title="${esc(fmtPriceHint(m.pricing))}">${fmtUsd(m.costUsd, m.pricing?.matched !== false)}</b>
                      <b>${fmtTokens(m.totalTokens)}</b>
                      <span>${m.sharePct.toFixed(1)}%</span>
                      <span>命中 ${m.cacheHitRate.toFixed(1)}%</span>
                      <span>${m.calls.toLocaleString('zh-CN')} 次</span>
                    </div>
                  </div>
                  <div class="model-track"><span class="model-fill ${m.backend}" style="width:${Math.max(1, m.sharePct)}%"></span></div>
                </div>`
                )
                .join('')}
            </div>`
          : '<div class="preview-loading" style="padding:20px">当前时间范围暂无模型调用记录</div>'
      }
    </div>
  `;

  const details = data.details || [];
  const detailsHtml = `
    <div class="stats-panel">
      <div class="stats-panel-head">
        <h3>使用明细</h3>
        <small>按会话 × 模型汇总，最近 ${details.length} 条</small>
      </div>
      ${
        details.length
          ? narrowStats.matches ? '<div class="mobile-usage"></div>' : `<div class="stats-table-wrap">
              <table class="stats-table">
                <thead>
                  <tr>
                    <th>最近时间</th>
                    <th>智能体</th>
                    <th>会话</th>
                    <th>模型</th>
                    <th class="num">调用</th>
                    <th class="num">新输入</th>
                    <th class="num">缓存命中</th>
                    <th class="num">缓存写入</th>
                    <th class="num">输出</th>
                    <th class="num">命中率</th>
                    <th class="num">合计</th>
                    <th class="num">官价成本</th>
                  </tr>
                </thead>
                <tbody>
                  ${details
                    .map(
                      (d) => `
                    <tr>
                      <td>${fmtTime(d.time)}</td>
                      <td><span class="btag ${d.backend}">${esc(d.backendLabel)}</span></td>
                      <td class="title-cell" title="${esc(d.title)}">${esc(d.title)}</td>
                      <td class="model-cell" title="${esc(d.model)}">${esc(d.model)}</td>
                      <td class="num">${d.calls.toLocaleString('zh-CN')}</td>
                      <td class="num">${fmtTokens(d.freshInput)}</td>
                      <td class="num">${fmtTokens(d.cacheRead)}</td>
                            <td class="num">${fmtTokens(d.cacheWrite)}</td>
                      <td class="num">${fmtTokens(d.outputTokens)}</td>
                      <td class="num">${d.cacheHitRate.toFixed(1)}%</td>
                      <td class="num"><b>${fmtTokens(d.totalTokens)}</b></td>
                      <td class="num cost-val"><b>${fmtUsd(d.costUsd, d.pricingMatched)}</b></td>
                    </tr>`
                    )
                    .join('')}
                </tbody>
              </table>
            </div>`
          : '<div class="preview-loading" style="padding:20px">当前筛选条件下暂无明细数据</div>'
      }
    </div>
  `;

  const focusId = document.activeElement?.dataset?.pickBackend;
  el.body.innerHTML = kpiHtml + notesHtml + backendCardsHtml + modelsHtml + detailsHtml;

  const mobile = el.body.querySelector('.mobile-usage');
  if (mobile) {
    const more = document.createElement('button');
    more.type = 'button';
    more.className = 'preview-btn';
    let shown = 0;
    function appendBatch() {
      const end = Math.min(details.length, shown + 20);
      const previouslyShown = shown;
      for (; shown < end; shown++) {
        const d = details[shown];
        const entry = document.createElement('details');
        const head = document.createElement('summary');
        for (const value of [d.title || '未命名会话', d.backendLabel + ' · ' + d.model,
          fmtTokens(d.totalTokens) + ' Token · ' + fmtUsd(d.costUsd, d.pricingMatched)]) {
          const line = document.createElement('span');
          line.textContent = value;
          head.append(line);
        }
        entry.append(head);
        for (const [label,value] of [
          ['最近时间', fmtTime(d.time)], ['调用', d.calls.toLocaleString('zh-CN')],
          ['新输入', fmtTokens(d.freshInput)], ['缓存命中', fmtTokens(d.cacheRead)],
          ['缓存写入', fmtTokens(d.cacheWrite)], ['输出', fmtTokens(d.outputTokens)],
          ['命中率', d.cacheHitRate.toFixed(1) + '%'],
        ]) {
          const line = document.createElement('div');
          line.textContent = label + '  ' + value;
          entry.append(line);
        }
        mobile.insertBefore(entry, more);
      }
      more.textContent = '加载更多 · 剩余 ' + (details.length - shown) + ' 条';
      more.hidden = shown === details.length;
      if (previouslyShown) mobile.children[previouslyShown].querySelector('summary').focus();
    }
    mobile.append(more);
    more.onclick = appendBatch;
    appendBatch();
  }
  el.body.querySelectorAll('.bcard[data-pick-backend]').forEach((card) => {
    if (focusId === card.dataset.pickBackend) card.focus({ preventScroll: true });
    card.onclick = () => {
      const picked = card.dataset.pickBackend;
      state.backend = state.backend === picked ? 'all' : picked;
      syncTabsUi();
      void loadStats(false);
    };
  });
}

async function loadStats(forceRefresh = false) {
  const seq = ++state.reqSeq;
  if (state.controller) {
    try {
      state.controller.abort();
    } catch {}
  }
  const controller = new AbortController();
  state.controller = controller;
  el.refresh.classList.add('spinning');
  if (!el.body.querySelector('.kpi-grid')) {
    el.body.innerHTML = '<div class="preview-loading">正在汇总智能体 Token 用量…</div>';
  }
  try {
    const query = { range: state.range, backend: state.backend };
    if (forceRefresh) query.refresh = '1';
    const qs = new URLSearchParams(query).toString();
    const res = await fetch(`/api/token-stats?${qs}`, {
      headers: { Accept: 'application/json' },
      signal: controller.signal,
    });
    const data = await res.json();
    if (seq !== state.reqSeq) return;
    if (!res.ok || !data?.ok) {
      throw new Error(data?.error || `HTTP ${res.status}`);
    }
    renderTokenStats(data);
  } catch (err) {
    if (err?.name === 'AbortError' || seq !== state.reqSeq) return;
    currentStats = null;
    el.body.innerHTML = `<div class="preview-loading">加载统计失败：${esc(err.message)}</div>`;
  } finally {
    if (seq === state.reqSeq) {
      if (state.controller === controller) state.controller = null;
      el.refresh.classList.remove('spinning');
    }
  }
}

el.rangeTabs.querySelectorAll('button').forEach((btn) => {
  btn.onclick = () => {
    state.range = btn.dataset.range;
    syncTabsUi();
    void loadStats(false);
  };
});

el.backendTabs.onclick = (event) => {
  const button = event.target.closest('button[data-backend]');
  if (!button) return;
  state.backend = button.dataset.backend;
  syncTabsUi();
  void loadStats(false);
};

el.refresh.onclick = () => void loadStats(true);

syncTabsUi();
void loadStats(false);
