const G = 1e9, MB = 1e6;
const WIN = 90;

/* ---------------- 格式化 ---------------- */
const n1 = (v) => (v == null ? '—' : (Math.round(v * 10) / 10).toFixed(1));
const n0 = (v) => (v == null ? '—' : Math.round(v).toLocaleString('en-US'));

function gb(bytes) {
  if (bytes == null) return '—';
  const g = bytes / G;
  return g >= 100 ? g.toFixed(0) : g.toFixed(1);
}
function size(bytes) {
  if (bytes == null) return '—';
  if (bytes >= G) return gb(bytes) + ' GB';
  if (bytes >= MB) return (bytes / MB).toFixed(0) + ' MB';
  return (bytes / 1024).toFixed(0) + ' KB';
}
function dur(sec) {
  if (!sec && sec !== 0) return '—';
  sec = Math.floor(sec);
  const d = Math.floor(sec / 86400), h = Math.floor((sec % 86400) / 3600), m = Math.floor((sec % 3600) / 60);
  if (d) return `${d} 天 ${h} 小时`;
  if (h) return `${h} 小时 ${m} 分`;
  return `${m} 分`;
}
const tone = (p) => (p >= 85 ? 'crit' : p >= 65 ? 'warn' : '');

/* ---------------- 折线 ---------------- */
function seriesPath(values, max, H) {
  const n = values.length;
  if (n < 1) return '';
  const step = 100 / (WIN - 1);
  const off = (WIN - n) * step;
  const top = H - 3;
  return values.map((v, i) => {
    const x = (off + i * step).toFixed(2);
    const y = (H - 2 - Math.min(1, Math.max(0, (v || 0) / max)) * (top - 2)).toFixed(2);
    return `${i ? 'L' : 'M'}${x},${y}`;
  }).join(' ');
}

function spark(layers, max) {
  const H = 44;
  const grid = `<line class="grid" x1="0" y1="${H * 0.5}" x2="100" y2="${H * 0.5}"></line>`;
  const body = layers.map(({ values, color, max: lmax, cls }) => {
    const d = seriesPath(values, lmax || max, H);
    if (!d) return '';
    return `<path d="${d} L100,${H} L0,${H} Z" fill="${color}1f" stroke="none"></path>
            <path class="area${cls ? ' ' + cls : ''}" d="${d}" stroke="${color}"></path>`;
  }).join('');
  return `<svg class="spark" viewBox="0 0 100 ${H}" preserveAspectRatio="none">${grid}${body}</svg>`;
}

/* ---------------- 卡片 ---------------- */
// CPU 卡片的两条线都用同一把绝对刻度 0-100（steal 换算出的是同一口径的百分比）
function sparkLayers(h) {
  const layers = [{ values: h.cpu || [], color: '#5b8cff' }];
  const st = h.steal || [];
  if (st.length) {
    layers.push({ values: st, color: '#be123c', cls: 'steal-line' });
  }
  return layers;
}

function cardCPU(d) {
  const c = d.cpu || {}, h = d.history || {};
  const pct = c.pct;
  const cores = (c.per_core || []).map((v) => {
    const t = v >= 85 ? 'crit' : '';
    const col = v >= 85 ? 'linear-gradient(90deg,#fb7185,#f97316)' : v >= 65 ? 'linear-gradient(90deg,#fbbf24,#f97316)' : '';
    return `<i title="核心 ${n1(v)}%"><b style="width:${Math.max(2, Math.min(100, v))}%${col ? ';background:' + col : ''}"></b></i>`;
  }).join('');
  return `
  <div class="card ${tone(pct)}">
    <div class="label"><span>CPU</span><span class="pill ${tone(pct) || 'ok'}">${pct == null ? '—' : n0(pct) + '%'}</span></div>
    <div class="big">${pct == null ? '—' : n0(pct)}<small>%</small>${
      c.steal == null ? '' : `<small class="steal" title="steal time：宿主机抢走的 CPU 时间">· steal ${n1(c.steal)}%</small>`}</div>
    <div class="sub2">${c.cores || '?'} 核${c.ghz ? ' · ' + c.ghz.toFixed(2) + ' GHz' : ''}</div>
    ${spark(sparkLayers(h), 100)}
    <div class="cores">${cores}</div>
  </div>`;
}

function cardMem(d) {
  const m = d.mem || {}, h = d.history || {};
  const pct = m.pct;
  return `
  <div class="card ${tone(pct)}">
    <div class="label"><span>内存</span><span class="pill ${tone(pct) || 'ok'}">${pct == null ? '—' : n0(pct) + '%'}</span></div>
    <div class="big">${gb(m.used)}<small>/ ${gb(m.total)} GB</small></div>
    <div class="sub2">可用 ${gb(m.avail)} GB · 缓存 ${gb(m.cache)} GB</div>
    ${spark([{ values: h.mem || [], color: '#34d399' }], 100)}
    <div class="legend"><span>Swap <b>${gb(m.swap_used)} / ${gb(m.swap_total)} GB</b></span>
      <span>${m.swap_pct ? n0(m.swap_pct) + '%' : '未启用'}</span></div>
  </div>`;
}

function cardDisk(d) {
  const k = d.disk || {}, h = d.history || {}, io = k.io || {};
  const pct = k.pct;
  // 折线画本地盘读写速度
  const peak = Math.max(1e6, ...(h.dread || []), ...(h.dwrite || []));
  // 折线下方：除根分区与 /boot 之外的挂载（存储盒等）
  const others = (k.mounts || []).filter((mt) => mt.path !== '/' && !/^\/boot(\/|$)/.test(mt.path));
  const mounts = others.slice(0, 3).map((mt) =>
    `<div><code>${esc(mt.path)}</code><span>${netSize(mt.used)} / ${netSize(mt.total)} · ${n0(mt.pct)}%</span></div>`).join('');
  return `
  <div class="card ${tone(pct)}">
    <div class="label"><span>磁盘 <i class="dev">读/写</i></span>
      <span class="pill ${tone(pct) || 'ok'}">${pct == null ? '—' : n0(pct) + '%'}</span></div>
    <div class="io">
      <div class="io-item"><b class="r">${netRate(io.read)}</b></div>
      <div class="io-item"><b class="w">${netRate(io.write)}</b></div>
    </div>
    <div class="sub2">容量 ${gb(k.used)} / ${gb(k.total)} GB · 可用 ${gb(k.free)} G</div>
    ${spark([{ values: h.dread || [], color: '#6366f1' }, { values: h.dwrite || [], color: '#f59e0b' }], peak)}
    ${mounts ? `<div class="mounts">${mounts}</div>` : ''}
  </div>`;
}

/* 网络专用：只有 K / M / G / T，不出现 B（十进制，1 K = 1000） */
const nfmt = (v, big) => (v >= 100 || big ? v.toFixed(big || 0) : v.toFixed(1));
function netRate(bps) {
  if (bps == null) return '—';
  if (bps >= 1e12) return (bps / 1e12).toFixed(2) + ' T/s';
  if (bps >= 1e9) return (bps / 1e9).toFixed(2) + ' G/s';
  if (bps >= 1e6) return nfmt(bps / 1e6) + ' M/s';
  return nfmt(bps / 1e3) + ' K/s';
}
function netSize(b) {
  if (b == null) return '—';
  if (b >= 1e12) return (b / 1e12).toFixed(2) + ' T';
  if (b >= 1e9) return nfmt(b / 1e9) + ' G';
  if (b >= 1e6) return nfmt(b / 1e6) + ' M';
  return (b / 1e3).toFixed(0) + ' K';
}

function cardNet(d) {
  const n = d.net || {}, h = d.history || {};
  const peak = Math.max(1e6, ...(h.rx || []), ...(h.tx || []));
  const links = (n.ifaces || []).map((i) =>
    `<div><code>${i.name}</code><span>↓ ${netRate(i.rx)} · ↑ ${netRate(i.tx)}</span></div>`).join('');
  return `
  <div class="card">
    <div class="label"><span>网络</span><span class="pill">实时</span></div>
    <div class="big">↓ ${netRate(n.rx)}</div>
    <div class="sub2">↑ ${netRate(n.tx)} · 累计 ↓${netSize(n.rx_total)} / ↑${netSize(n.tx_total)}</div>
    ${spark([{ values: h.rx || [], color: '#38bdf8' }, { values: h.tx || [], color: '#f472b6' }], peak)}
    ${links ? `<div class="mounts">${links}</div>` : ''}
  </div>`;
}

/* ---------------- token / 记忆 ---------------- */
function tok(n) {
  if (n == null) return '—';
  if (n >= 1e9) return (n / 1e9).toFixed(2) + 'B';
  if (n >= 1e6) return (n / 1e6).toFixed(n >= 1e7 ? 1 : 2) + 'M';
  if (n >= 1e3) return Math.round(n / 1e3) + 'K';
  return String(n);
}
const int = (n) => (n == null ? '—' : Number(n).toLocaleString('en-US'));
const hhmm = (iso) => {
  if (!iso) return '—';
  const d = new Date(iso);
  if (isNaN(d)) return '—';
  return `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
};

import { BACKEND_LIST } from '../js/config.js';
const BACKEND_COLOR = { agy: '#8878e8', codex: '#4c88ec', hermes: '#df944c', pi: '#d94862', opencode: '#16a085' };
const BACKEND_SHORT = Object.fromEntries(BACKEND_LIST);

function cardOneUI(d) {
  const ou = d.oneui || {};
  const t = ou.tokens || {};
  const backends = ou.backends || [];
  const tasks = ou.tasks || [];
  const totalB = backends.length;
  const okB = backends.filter((b) => b.ok).length;
  const pillCls = !ou.ok ? 'crit' : !totalB ? 'warn' : (okB === totalB ? 'ok' : 'warn');
  const pillTxt = !ou.ok ? '离线' : !totalB ? '暂无数据' : `后端 ${okB}/${totalB} 在线`;

  if (!t.ok && !t.today) {
    const cap = !ou.ok
      ? esc(ou.error || 'oneUI 接口不可达（127.0.0.1:8215）')
      : '等待 Token 统计数据…';
    return `<div class="card wide">
      <div class="label"><span>oneUI 用量与后端</span><span class="pill ${pillCls}">${pillTxt}</span></div>
      <div class="big">—</div>
      <div class="sub2">${cap}</div></div>`;
  }

  const today = t.today || {};
  const week = t.week || {};
  const order = new Map(BACKEND_LIST.map(([id], i) => [id, i]));
  const rows = [...(t.by_backend || [])].sort((a,b) => (order.get(a.id) ?? 99) - (order.get(b.id) ?? 99));
  const hit = today.cacheHitRate != null
    ? Number(today.cacheHitRate).toFixed(1)
    : (today.totalInput ? (100 * (today.cacheRead || 0) / today.totalInput).toFixed(1) : null);

  const segs = rows.map(row => {
    const id = row.id;
    const color = Object.hasOwn(BACKEND_COLOR, id) ? BACKEND_COLOR[id] : '#8993a6';
    const label = esc(Object.hasOwn(BACKEND_SHORT, id) ? BACKEND_SHORT[id] : row.label || id);
    const pct = Math.max(0, Number(row.sharePct || 0));
    return pct > 0 ? `<b style="width:${pct}%;background:${color}" title="${label} ${pct}%"></b>` : '';
  }).join('');

  const items = rows.map(row => {
    const id = row.id;
    const color = Object.hasOwn(BACKEND_COLOR, id) ? BACKEND_COLOR[id] : '#8993a6';
    const label = esc(Object.hasOwn(BACKEND_SHORT, id) ? BACKEND_SHORT[id] : row.label || id);
    const val = row.totalTokens || 0;
    const pct = row.sharePct != null ? `${Math.round(row.sharePct)}%` : '0%';
    return `<span><i class="bdot" style="background:${color}"></i>${label} <b>${tok(val)}</b> (${pct})</span>`;
  }).join('');

  let pcap = '';
  if (tasks.length) {
    const t0 = tasks[0];
    const who = BACKEND_SHORT[t0.backend] || t0.backend || '';
    const extra = tasks.length > 1 ? ` 等 ${tasks.length} 个任务` : '';
    pcap = `活跃：${esc(who)}${t0.model ? ' · ' + esc(t0.model) : ''}${t0.statusLabel ? ' · ' + esc(t0.statusLabel) : ''}${extra}`;
  } else if (ou.ok) {
    pcap = `${esc(ou.version || 'oneUI')} · ${esc(ou.mode || 'standalone-native')} · 当前空闲`;
  } else {
    pcap = `oneUI 暂不可达${t.stale ? '（显示缓存统计）' : ''}`;
  }

  return `
  <div class="card wide">
    <div class="label"><span>oneUI 用量与后端${t.stale ? '（缓存）' : ''}</span>
      <span class="pill ${pillCls}">${pillTxt}</span></div>
    <div class="big">${tok(today.totalTokens)}<small>今日 Token</small></div>
    <div class="sub2">本周 ${tok(week.totalTokens)} · 今日 ${int(today.calls)} 次调用 · ${int(today.sessions)} 会话 · 缓存命中 ${hit == null ? '—' : hit + '%'}</div>
    <div class="sbar">${segs}</div>
    <div class="legend blegend">${items || '暂无数据'}</div>
    <div class="pcap">${pcap}</div>
  </div>`;
}

function cardHindsight(d) {
  const hb = d.hindsight || {};
  if (!hb.ok && !hb.memories) {
    return `<div class="card wide">
      <div class="label"><span>Hindsight 记忆库</span><span class="pill crit">无响应</span></div>
      <div class="big">—</div>
      <div class="sub2">${esc(hb.error || '接口不可达')}</div></div>`;
  }
  const pending = hb.pending_consolidation || 0;
  const prog = hb.progress || {};
  const busy = (hb.state || '') !== '空闲';
  const pct = prog.total ? Math.min(100, 100 * (prog.processed || 0) / prog.total) : (busy ? 8 : 0);
  const stage = (hb.state_detail || '').split('·').pop().trim();   // "合并中"
  const progress_caption = prog.total
    ? `本轮 ${int(prog.processed || 0)}/${int(prog.total)}（${Math.round(pct)}%）· ${esc(stage || hb.state || '')}`
    : (busy ? `${esc(hb.state_detail || '本轮操作进行中')} · 暂无进度数据` : '当前空闲 · 无进行中任务');
  const stale = hb.ok ? '' : '（缓存值）';
  return `
  <div class="card wide">
    <div class="label"><span>Hindsight 记忆库${stale}</span>
      <span class="pill ${hb.ok ? (busy ? 'ok' : '') : 'crit'}">${esc(hb.state || '—')}</span></div>
    <div class="big">${int(hb.memories)}<small>条记忆</small></div>
    <div class="sub2">文档 ${int(hb.documents)} · 观察 ${int(hb.observations)} · bank ${esc(hb.bank || '?')}</div>
    <div class="kv">
      <span>待归并 <b>${int(pending)}</b></span>
      <span>失败 <b>${int(hb.failed_consolidation || 0)}</b></span>
      <span>上次归并 <b>${hhmm(hb.last_consolidated_at)}</b></span>
    </div>
    <div class="pbar ${(hb.failed_consolidation || 0) > 0 ? 'warn' : ''}"><b style="width:${pct}%"></b></div>
    <div class="pcap">${progress_caption}</div>
  </div>`;
}

/* ---------------- 服务 ---------------- */
const GROUP_NAME = { oneui: 'oneUI · 后端状态', hindsight: 'Hindsight', infra: '基础设施' };

function renderServices(list) {
  const order = ['oneui', 'hindsight', 'infra'];
  const groups = {};
  (list || []).forEach((s) => (groups[s.group] = groups[s.group] || []).push(s));
  let html = '';
  for (const g of order) {
    if (!groups[g]) continue;
    html += `<div class="grouphead">${GROUP_NAME[g] || g}</div>`;
    for (const s of groups[g]) {
      const lat = s.latency != null ? `${n0(s.latency)} ms` : '';
      const up = s.uptime ? `运行 ${s.uptime}` : '';
      const tail = [lat, up].filter(Boolean).join(' · ');
      html += `<div class="svc ${s.up ? '' : 'down'}">
        <div class="dot"></div>
        <div class="svc-body">
          <div class="svc-name"><span>${esc(s.name)}</span><span>${s.up ? '正常' : '异常'}</span></div>
          <div class="svc-detail">${esc(s.detail || '')}${tail ? ' · ' + esc(tail) : ''}</div>
        </div></div>`;
    }
  }
  return html;
}

/* ---------------- 进程表 ---------------- */
function renderProcTable(tbody, rows, kind) {
  const peak = Math.max(1, ...rows.map((r) => (kind === 'cpu' ? r.cpu : r.rss)));
  tbody.innerHTML = rows.map((r, i) => {
    const hot = kind === 'cpu' ? (r.cpu >= 80 ? 'hotter' : r.cpu >= 30 ? 'hot' : '')
                              : (r.rss >= 8e8 ? 'hotter' : r.rss >= 3e8 ? 'hot' : '');
    const main = kind === 'cpu'
      ? `${n1(r.cpu)}%`
      : `${size(r.rss)}`;
    const side = kind === 'cpu' ? size(r.rss) : `${n1(r.cpu)}%`;
    const bar = kind === 'cpu' ? r.cpu : r.rss;
    return `<tr>
      <td class="idx">${i + 1}</td>
      <td><div class="pname"><b>${esc(r.name)}<span class="tagme">${r.pid}</span></b>
        <small>${esc(r.user)}</small></div></td>
      <td class="n ${hot}">${main}<div class="bar"><b style="width:${Math.min(100, 100 * bar / peak)}%"></b></div></td>
      <td class="n">${side}</td>
    </tr>`;
  }).join('') || '<tr><td colspan="4" class="idx">采样中…</td></tr>';
}

function esc(s) {
  return String(s == null ? '' : s).replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
}

/* ---------------- 主循环 ---------------- */
export function mount(root, dialog) {
  const $ = (selector) => root.querySelector(selector);
  return async function refresh() {
    try {
      const response = await fetch('/api/host-status', { cache: 'no-store', signal: AbortSignal.timeout(25000) });
      const d = await response.json();
      if (!response.ok || !d.ready) throw new Error(d.error || '读取失败');
      if (!dialog.open) return;
      $('#live').textContent = '实时';
      $('#live').classList.remove('dead');
      $('#hostline').textContent = `${d.host.host} · ${d.host.os} · 内核 ${d.host.kernel} · ${d.host.cores} 核`;
      $('#uptime').textContent = '已运行 ' + dur(d.host.uptime);
      $('#clock').textContent = d.wall.slice(11);
      $('#foot-ts').textContent = `最后更新 ${d.wall.slice(11)}（北京时间）`;

      $('#cards').innerHTML = cardCPU(d) + cardMem(d) + cardDisk(d) + cardNet(d)
        + cardOneUI(d) + cardHindsight(d);
      $('#services').innerHTML = renderServices(d.services);
      renderProcTable($('#cpu-table tbody'), d.procs?.cpu || [], 'cpu');
      renderProcTable($('#mem-table tbody'), d.procs?.mem || [], 'mem');
    } catch (error) {
      $('#live').classList.add('dead');
      $('#live').textContent = error.message || '读取失败';
      const placeholder = $('#cards .skeleton');
      if (placeholder) placeholder.textContent = '读取失败，正在重试…';
    }
  };
}
