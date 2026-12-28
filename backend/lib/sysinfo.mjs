import fs from 'node:fs/promises';
import { getTimeZone } from './config.mjs';

let prevCpu = null;
let prevNet = null;
let cached = null;
let cachedAt = 0;

export function invalidateSysinfoCache() {
  cachedAt = 0;
}

function formatBytesGB(bytes) {
  const gb = bytes / (1024 ** 3);
  return gb >= 100 ? `${gb.toFixed(0)}G` : `${gb.toFixed(1)}G`;
}

async function readCpuSample() {
  const txt = await fs.readFile('/proc/stat', 'utf8');
  const line = txt.split('\n').find((l) => l.startsWith('cpu '));
  if (!line) return null;
  const parts = line.trim().split(/\s+/).slice(1).map(Number);
  const idle = (parts[3] || 0) + (parts[4] || 0);
  const total = parts.reduce((sum, n) => sum + (Number.isFinite(n) ? n : 0), 0);
  return { idle, total };
}

async function readMemInfo() {
  const txt = await fs.readFile('/proc/meminfo', 'utf8');
  const map = {};
  for (const line of txt.split('\n')) {
    const m = line.match(/^(\w+):\s+(\d+)\s+kB/);
    if (m) map[m[1]] = Number(m[2]) * 1024;
  }
  const total = map.MemTotal || 0;
  const avail = map.MemAvailable ?? (map.MemFree || 0);
  const used = Math.max(0, total - avail);
  const pct = total > 0 ? Math.round((used / total) * 100) : 0;
  return {
    ram_used: formatBytesGB(used),
    ram_total: formatBytesGB(total),
    ram_pct: pct,
  };
}

async function readDiskInfo() {
  const st = await fs.statfs('/');
  const total = Number(st.blocks) * Number(st.bsize);
  const avail = Number(st.bavail) * Number(st.bsize);
  const used = Math.max(0, total - avail);
  const pct = total > 0 ? Math.round((used / total) * 100) : 0;
  return {
    disk_used: formatBytesGB(used),
    disk_total: formatBytesGB(total),
    disk_pct: pct,
  };
}

async function readNetSample() {
  const txt = await fs.readFile('/proc/net/dev', 'utf8');
  let rx = 0;
  let tx = 0;
  for (const line of txt.split('\n').slice(2)) {
    const idx = line.indexOf(':');
    if (idx === -1) continue;
    const iface = line.slice(0, idx).trim();
    if (!iface || iface === 'lo' || iface.startsWith('veth') || iface.startsWith('docker') || iface.startsWith('br-')) {
      continue;
    }
    const cols = line.slice(idx + 1).trim().split(/\s+/).map(Number);
    if (cols.length >= 9) {
      rx += cols[0] || 0;
      tx += cols[8] || 0;
    }
  }
  return { rx, tx, ts: Date.now() };
}

function nowClock() {
  return new Date().toLocaleTimeString('zh-CN', {
    timeZone: getTimeZone(),
    hour12: false,
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
  });
}

export async function getSysinfo() {
  const now = Date.now();
  if (cached && now - cachedAt < 2000) {
    return cached;
  }

  const [cpuNow, mem, disk, netNow] = await Promise.all([
    readCpuSample(),
    readMemInfo(),
    readDiskInfo(),
    readNetSample(),
  ]);

  let cpuPct = cached?.cpu_pct ?? 0;
  if (cpuNow && prevCpu) {
    const dTotal = cpuNow.total - prevCpu.total;
    const dIdle = cpuNow.idle - prevCpu.idle;
    if (dTotal > 0) {
      cpuPct = Math.max(0, Math.min(100, Math.round(((dTotal - dIdle) / dTotal) * 100)));
    }
  }
  if (cpuNow) prevCpu = cpuNow;

  let upMbps = cached?.net_up_mbps ?? '0.0';
  let downMbps = cached?.net_down_mbps ?? '0.0';
  if (netNow && prevNet) {
    const dt = (netNow.ts - prevNet.ts) / 1000;
    if (dt > 0.2) {
      const up = Math.max(0, ((netNow.tx - prevNet.tx) * 8) / (dt * 1_000_000));
      const down = Math.max(0, ((netNow.rx - prevNet.rx) * 8) / (dt * 1_000_000));
      upMbps = up >= 10 ? up.toFixed(0) : up.toFixed(1);
      downMbps = down >= 10 ? down.toFixed(0) : down.toFixed(1);
    }
  }
  if (netNow) prevNet = netNow;

  cached = {
    ok: true,
    cpu_pct: cpuPct,
    ...mem,
    ...disk,
    net_up_mbps: upMbps,
    net_down_mbps: downMbps,
    updated_at: nowClock(),
  };
  cachedAt = now;
  return cached;
}

// Warm up baseline samples on startup so the first browser fetch has accurate CPU/NET deltas.
Promise.all([readCpuSample(), readNetSample()])
  .then(([cpu, net]) => {
    if (cpu && !prevCpu) prevCpu = cpu;
    if (net && !prevNet) prevNet = net;
  })
  .catch(() => {});
