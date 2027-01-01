import { nextResourceSeq, isLatestResourceSeq } from './cache.js';
import { el } from './dom.js';
import { startQuotaTimeTicker, startQuotaAutoRefresh } from './quota.js';
import { pollSessionsRunning } from './sidebar.js';
import { refreshRunningTasks } from './tasks.js';

function sysLevelClass(pct) {
  const n = Number(pct);
  if (!Number.isFinite(n)) return '';
  if (n >= 85) return 'high';
  if (n >= 60) return 'warn';
  return '';
}

function clampPct(pct) {
  const n = Number(pct);
  if (!Number.isFinite(n)) return 0;
  return Math.max(0, Math.min(100, n));
}

function ensureSysinfoDom() {
  if (!el.sysinfoBar || el.sysinfoBar.dataset.ready === '1') return;
  el.sysinfoBar.dataset.ready = '1';
  el.sysinfoBar.innerHTML = `
    <span class="sys-metric" data-k="cpu">
      <span class="sys-label">CPU</span>
      <span class="sys-track"><span class="sys-fill"></span></span>
      <span class="sys-val">--</span>
    </span>
    <span class="sys-sep"></span>
    <span class="sys-metric" data-k="ram">
      <span class="sys-label">RAM</span>
      <span class="sys-track"><span class="sys-fill"></span></span>
      <span class="sys-val">--</span>
    </span>
    <span class="sys-sep"></span>
    <span class="sys-metric" data-k="disk">
      <span class="sys-label">DISK</span>
      <span class="sys-track"><span class="sys-fill"></span></span>
      <span class="sys-val">--</span>
    </span>
    <span class="sys-sep"></span>
    <span class="sys-net" data-k="net">
      <span class="sys-label">NET</span>
      <b data-net="up">↑0.0</b><span>/</span><b data-net="down">↓0.0</b><span>M</span>
    </span>
  `;
}

function updateSysMetric(key, pct, text, title) {
  const node = el.sysinfoBar.querySelector(`.sys-metric[data-k="${key}"]`);
  if (!node) return;
  const lvl = sysLevelClass(pct);
  node.className = `sys-metric${lvl ? ` ${lvl}` : ''}`;
  node.title = title;
  const fill = node.querySelector('.sys-fill');
  if (fill) {
    const w = clampPct(pct);
    fill.style.width = `${w}%`;
    fill.style.minWidth = w > 0 ? '2px' : '0';
  }
  const val = node.querySelector('.sys-val');
  if (val) val.textContent = text;
}

function renderSysinfo(d) {
  if (!el.sysinfoBar || !d || !d.ok) return;
  ensureSysinfoDom();

  const cpuPct = clampPct(d.cpu_pct);
  const ramPct = clampPct(d.ram_pct);
  const diskPct = clampPct(d.disk_pct);

  el.sysinfoBar.title = `本机实时状态（更新时间 ${d.updated_at || '--'}）\nCPU: ${cpuPct}%\nRAM: ${d.ram_used}/${d.ram_total} (${ramPct}%)\nDISK: ${d.disk_used}/${d.disk_total} (${diskPct}%)\nNET: ↑${d.net_up_mbps} / ↓${d.net_down_mbps} Mbps`;

  updateSysMetric('cpu', cpuPct, `${cpuPct}%`, `CPU 使用率 ${cpuPct}%`);
  updateSysMetric('ram', ramPct, `${d.ram_used}/${d.ram_total}`, `内存 ${d.ram_used} / ${d.ram_total} (${ramPct}%)`);
  updateSysMetric('disk', diskPct, `${diskPct}%`, `磁盘 ${d.disk_used} / ${d.disk_total} (${diskPct}%)`);

  const netUp = el.sysinfoBar.querySelector('[data-net="up"]');
  const netDown = el.sysinfoBar.querySelector('[data-net="down"]');
  if (netUp) netUp.textContent = `↑${d.net_up_mbps}`;
  if (netDown) netDown.textContent = `↓${d.net_down_mbps}`;
}

let sysinfoTimer = null;
let loading = false;

export async function loadSysinfo(background = false) {
  if (document.hidden || (background && loading)) return;
  const seq = nextResourceSeq('sysinfo');
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 4500);
  loading = true;
  try {
    const response = await fetch('/api/sysinfo', {
      headers: { 'X-Requested-With': 'one-ui' }, signal: controller.signal,
    });
    if (!response.ok) throw new Error('监控不可用');
    const data = await response.json();
    if (!isLatestResourceSeq('sysinfo', seq)) return;
    if (!data?.ok || controller.signal.aborted) throw new Error('监控数据无效');
    el.sysinfoBar.classList.remove('is-stale');
    renderSysinfo(data);
  } catch {
    if (!isLatestResourceSeq('sysinfo', seq) || !el.sysinfoBar) return;
    const bar = el.sysinfoBar;
    bar.classList.add('is-stale');
    if (!bar.querySelector('.sys-metric')) bar.textContent = bar.title = '监控暂不可用';
    else bar.title = bar.title.replace('本机实时状态', '刷新失败，数据已过期');
  } finally {
    clearTimeout(timer);
    if (isLatestResourceSeq('sysinfo', seq)) loading = false;
  }
}

export function startSysinfoPolling() {
  void loadSysinfo();
  void refreshRunningTasks();
  startQuotaTimeTicker();
  startQuotaAutoRefresh();
  if (sysinfoTimer) clearInterval(sysinfoTimer);
  let tick = 0;
  sysinfoTimer = setInterval(() => {
    if (document.hidden) return;
    tick++;
    void loadSysinfo(true);
    void refreshRunningTasks(true);
    if (tick % 8 === 0) void pollSessionsRunning();
  }, 2500);
}
