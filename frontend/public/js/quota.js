import { api } from './api.js';
import { nextResourceSeq, isLatestResourceSeq } from './cache.js';
import { BACKEND_LIST } from './config.js';
import { el } from './dom.js';
import { state } from './state.js';
import { esc, fmtTime, getTimeZone } from './utils.js';

function quotaPct(bucket) {
  if (bucket?.percent != null && Number.isFinite(Number(bucket.percent))) {
    return Math.max(0, Math.min(100, Number(bucket.percent)));
  }
  if (bucket?.remaining != null && bucket?.limit && Number(bucket.limit) > 0) {
    return Math.max(0, Math.min(100, (Number(bucket.remaining) / Number(bucket.limit)) * 100));
  }
  return null;
}

function pctLevelClass(pct) {
  if (pct == null) return '';
  if (pct <= 15) return 'low';
  if (pct <= 35) return 'warn';
  return '';
}

function parseWallClockInTimeZone(year, month, day, hour, minute, timeZone) {
  const targetUtc = Date.UTC(year, month - 1, day, hour, minute, 0);
  const wallAsUtc = (ms) => {
    const parts = new Intl.DateTimeFormat('en-CA', {
      timeZone,
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
      hourCycle: 'h23',
    }).formatToParts(new Date(ms));
    const map = {};
    for (const p of parts) {
      if (p.type !== 'literal') map[p.type] = Number(p.value);
    }
    return Date.UTC(map.year, map.month - 1, map.day, map.hour === 24 ? 0 : map.hour, map.minute, map.second);
  };
  let candidate = targetUtc - (wallAsUtc(targetUtc) - targetUtc);
  candidate = targetUtc - (wallAsUtc(candidate) - candidate);
  return Number.isFinite(candidate) ? candidate : null;
}

function parseQuotaReset(value) {
  const raw = String(value || '').trim();
  if (!raw) return null;
  const direct = Date.parse(raw);
  if (Number.isFinite(direct)) return direct;

  const match = raw.match(/^(\d{1,2})[\/\-](\d{1,2})(?:\s+|T)(\d{1,2}):(\d{2})/);
  if (!match) return null;
  const tz = getTimeZone();
  const year = Number(new Intl.DateTimeFormat('en-US', { timeZone: tz, year: 'numeric' }).format(new Date()));
  return parseWallClockInTimeZone(year, Number(match[1]), Number(match[2]), Number(match[3]), Number(match[4]), tz);
}

function quotaWindowMs(bucket) {
  const label = String(bucket?.window || bucket?.label || '').toLowerCase();
  const days = label.match(/(\d+(?:\.\d+)?)\s*d(?:ays?)?\b/);
  if (days) return Number(days[1]) * 24 * 60 * 60 * 1000;
  const hours = label.match(/(\d+(?:\.\d+)?)\s*h(?:ours?|rs?)?\b/);
  if (hours) return Number(hours[1]) * 60 * 60 * 1000;
  const minutes = label.match(/(\d+(?:\.\d+)?)\s*m(?:in(?:utes?)?)?\b/);
  if (minutes) return Number(minutes[1]) * 60 * 1000;
  if (/weekly|week|周/.test(label)) return 7 * 24 * 60 * 60 * 1000;
  if (/monthly|month|月/.test(label)) return 30 * 24 * 60 * 60 * 1000;
  if (/daily|day|日/.test(label)) return 24 * 60 * 60 * 1000;
  return null;
}

function quotaResetMs(bucket) {
  const windowStart = parseQuotaReset(bucket?.window_start || '');
  const windowSeconds = Number(bucket?.window_seconds);
  if (windowStart && Number.isFinite(windowSeconds) && windowSeconds > 0) {
    return windowStart + windowSeconds * 1000;
  }
  return parseQuotaReset(bucket?.reset_iso || bucket?.reset_at || bucket?.resets_at || '');
}

function quotaResetIso(bucket) {
  const ms = quotaResetMs(bucket);
  return ms ? new Date(ms).toISOString() : (bucket?.reset_iso || bucket?.reset_at || bucket?.resets_at || '');
}

function quotaTimePct(bucket, nowMs = Date.now()) {
  const windowStart = parseQuotaReset(bucket?.window_start || '');
  const windowSeconds = Number(bucket?.window_seconds);
  if (windowStart && Number.isFinite(windowSeconds) && windowSeconds > 0) {
    return Math.max(0, Math.min(100, ((windowStart + windowSeconds * 1000 - nowMs) / (windowSeconds * 1000)) * 100));
  }
  const resetMs = quotaResetMs(bucket);
  const windowMs = quotaWindowMs(bucket);
  if (!resetMs || !windowMs) return null;
  return Math.max(0, Math.min(100, ((resetMs - nowMs) / windowMs) * 100));
}

function quotaResetText(value) {
  const ms = typeof value === 'number' ? value : parseQuotaReset(value);
  if (!ms) return '';
  return new Date(ms).toLocaleString('zh-CN', {
    timeZone: getTimeZone(),
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
  });
}

function updateQuotaTimeMarkers() {
  document.querySelectorAll('.qtime-marker[data-reset-iso]').forEach((marker) => {
    const bucket = {
      reset_iso: marker.dataset.resetIso,
      window_start: marker.dataset.windowStart,
      window_seconds: Number(marker.dataset.windowSeconds),
      window: marker.dataset.window,
      label: marker.dataset.label,
    };
    const pct = quotaTimePct(bucket);
    if (pct == null) {
      marker.classList.add('hidden');
      return;
    }
    const resetMs = quotaResetMs(bucket);
    marker.classList.remove('hidden');
    marker.style.left = `${pct}%`;
    marker.title = `时间进度：剩余 ${pct.toFixed(1)}% · 重置 ${resetMs ? quotaResetText(resetMs) : fmtTime(bucket.reset_iso)}`;
    marker.setAttribute('aria-label', marker.title);
  });
}

const GATEWAY_AUTO_BACKENDS = new Set(['pi', 'opencode']);
const GATEWAY_AUTO_REFRESH_MS = 5 * 60_000;
const quotaLoadedAtByBackend = new Map();
let quotaAutoTimer = null;
let quotaVisibilityBound = false;

function compactDisplayAmount(raw) {
  if (!raw) return '';
  return String(raw)
    .replace(/\s*\/\s*/g, '/')
    .replace(/\.00(?=$|\/|\s)/g, '');
}

function maybeRefreshActiveGatewayQuota() {
  if (document.hidden) return;
  const backend = state.backend;
  if (!GATEWAY_AUTO_BACKENDS.has(backend)) return;
  const lastAt = quotaLoadedAtByBackend.get(backend) || 0;
  if ((Date.now() - lastAt) >= GATEWAY_AUTO_REFRESH_MS) {
    void loadQuota(false, backend);
  }
}

export function startQuotaAutoRefresh() {
  if (quotaAutoTimer) clearInterval(quotaAutoTimer);
  quotaAutoTimer = setInterval(maybeRefreshActiveGatewayQuota, 30_000);
  if (!quotaVisibilityBound) {
    quotaVisibilityBound = true;
    document.addEventListener('visibilitychange', maybeRefreshActiveGatewayQuota);
  }
}

export function startQuotaTimeTicker() {
  updateQuotaTimeMarkers();
  if (state.quotaTimeTimer) clearInterval(state.quotaTimeTimer);
  state.quotaTimeTimer = setInterval(updateQuotaTimeMarkers, 15_000);
}

function quotaTrackHtml(pct, cls, bucket) {
  const resetIso = quotaResetIso(bucket);
  const timePct = quotaTimePct(bucket);
  const marker = resetIso && timePct != null
    ? `<span class="qtime-marker" data-reset-iso="${esc(resetIso)}" data-window-start="${esc(bucket?.window_start || '')}" data-window-seconds="${Number(bucket?.window_seconds || 0)}" data-window="${esc(bucket?.window || bucket?.label || '')}" data-label="${esc(bucket?.label || bucket?.window || '')}" style="left:${timePct}%" aria-label="时间进度"></span>`
    : '';
  return `<div class="qtrack" title="额度剩余 ${pct == null ? '—' : `${pct.toFixed(1)}%`}；竖条表示距离重置的剩余时间"><div class="qfill ${cls}" style="width:${pct ?? 0}%"></div>${marker}</div>`;
}

function renderGatewayQuota(data) {
  const subs = Array.isArray(data.subscriptions) ? data.subscriptions : [];
  const balances = Array.isArray(data.balances) ? data.balances : [];
  const errors = Array.isArray(data.errors) ? data.errors : [];

  if (!subs.length && !balances.length && !errors.length) {
    el.quotaBody.innerHTML = '<span>暂无网关额度数据</span>';
    return;
  }

  const subHtml = subs
    .map((s) => {
      const pct = s.remaining != null && Number.isFinite(Number(s.remaining))
        ? Math.max(0, Math.min(100, Number(s.remaining)))
        : null;
      const cls = pctLevelClass(pct);
      const bucket = {
        window: s.window,
        label: s.window,
        reset_iso: s.reset_iso || '',
      };
      const resetMs = quotaResetMs(bucket);
      const resetText = resetMs ? quotaResetText(resetMs) : '';
      const display = compactDisplayAmount(s.display);
      const meta = [display, resetText].filter(Boolean).join(' · ');
      return `
        <div class="qrow qgateway-row">
          <div class="qtop qgateway-top">
            <span>${esc(s.name)}${s.window ? ` · ${esc(s.window)}` : ''}</span>
            <b class="${cls}">${pct == null ? '—' : `${pct.toFixed(1)}%`}</b>
          </div>
          ${quotaTrackHtml(pct, cls, bucket)}
          ${meta ? `<div class="qsub qgateway-sub"><span>${esc(display ? '已用/上限' : '重置')}</span><span>${esc(meta)}</span></div>` : ''}
        </div>`;
    })
    .join('');

  const balHtml = balances.length
    ? `<div class="qgateway-balances">${balances
        .map((b) => {
          const name = esc(b.name);
          const balance = esc(String(b.balance ?? '').replace(/\p{Sc}/gu, '').trim());
          return `<div class="qgateway-bal" title="${name} 剩余 ${balance}"><span>${name}</span><b>${balance}</b></div>`;
        })
        .join('')}</div>`
    : '';

  const errHtml = errors.length
    ? `<div class="qnote qgateway-note">${errors.map((e) => `${esc(e.name)}：读取失败`).join('；')}</div>`
    : '';

  const staleHtml = data.stale
    ? `<div class="qnote qgateway-note">使用缓存额度：${esc(data.error || '上游暂不可达')}</div>`
    : '';

  el.quotaBody.innerHTML = `<div class="qgateway">${subHtml}${balHtml}${errHtml}${staleHtml}</div>`;
}

function renderQuota(data) {
  const backendLabel = BACKEND_LIST.find(([id]) => id === state.backend)?.[1] || '';
  el.quotaTitle.textContent = `${backendLabel} · 额度`;

  if (!data?.ok) {
    el.quotaBody.innerHTML = `<span>${esc(data?.error || '额度暂不可用')}</span>`;
    return;
  }

  if (data.kind === 'gateway') {
    renderGatewayQuota(data);
    return;
  }

  if (Array.isArray(data.groups)) {
    const rows = data.groups.flatMap((g) =>
      (g.buckets || []).map((b) => ({ group: g, bucket: b }))
    );
    if (!rows.length) {
      el.quotaBody.innerHTML = '<span>暂无额度数据</span>';
      return;
    }
    el.quotaBody.innerHTML = rows
      .map(({ group, bucket }) => {
        const pct = quotaPct(bucket);
        const cls = pctLevelClass(pct);
        const raw = bucket.window_start || bucket.reset_iso || bucket.reset_at || bucket.resets_at || '';
        const absolute = /(?:Z|[+-]\d{2}:?\d{2})$/i.test(raw) ? quotaResetMs(bucket) : null;
        const resetText = absolute ? quotaResetText(absolute) : bucket.reset_bj || bucket.reset_in || raw || '暂不可用';
        const resetLabel = absolute ? `重置 (${getTimeZone()})` : bucket.reset_bj ? '重置 (北京时间)'
          : bucket.reset_in ? '距重置' : '重置';
        return `
          <div class="qrow">
            <div class="qtop">
              <span>${esc(group.short_name || group.name)} · ${esc(bucket.label || bucket.window || '')}</span>
              <b class="${cls}">${pct == null ? '—' : `${pct.toFixed(1)}%`}</b>
            </div>
            ${quotaTrackHtml(pct, cls, bucket)}
            ${resetText ? `<div class="qsub"><span>${esc(resetLabel)}</span><span>${esc(resetText)}</span></div>` : ''}
          </div>`;
      })
      .join('');
    return;
  }

  if (data.daily || data.weekly) {
    const unit = data.unit === 'USD' ? '$' : '';
    const items = [
      ['日额度', data.daily],
      ['周额度', data.weekly],
    ].filter(([, b]) => b);

    const rowsHtml = items
      .map(([label, b]) => {
        const pct = quotaPct(b);
        const cls = pctLevelClass(pct);
        const detail =
          b.remaining != null && b.limit != null
            ? `${unit}${Number(b.remaining).toFixed(2)} / ${unit}${Number(b.limit).toFixed(2)}`
            : '';
        const bucket = {
          ...b,
          label: label === '日额度' ? 'daily' : 'weekly',
          window: label === '日额度' ? 'daily' : 'weekly',
        };
        const resetMs = quotaResetMs(bucket);
        const resetText = resetMs ? quotaResetText(resetMs) : '';
        return `
          <div class="qrow">
            <div class="qtop">
              <span>${esc(data.plan_name ? `${data.plan_name} · ${label}` : label)}</span>
              <b class="${cls}">${pct == null ? '—' : `${pct.toFixed(1)}%`}</b>
            </div>
            ${quotaTrackHtml(pct, cls, bucket)}
            ${detail || resetText ? `<div class="qsub"><span>剩余 / 上限</span><span>${esc(detail)}${resetText ? ` · 重置 ${esc(resetText)}` : ''}</span></div>` : ''}
          </div>`;
      })
      .join('');

    const staleHtml = data.stale
      ? `<div class="qnote">使用缓存额度：${esc(data.error || '上游暂不可达')}</div>`
      : '';
    el.quotaBody.innerHTML = rowsHtml + staleHtml;
    return;
  }

  el.quotaBody.innerHTML = '<span>暂无额度数据</span>';
}

export async function loadQuota(force = false, backend = state.backend) {
  if (force) el.quotaRefresh.classList.add('spinning');
  const seqKey = `quota:${backend}`;
  const seq = nextResourceSeq(seqKey);
  if (!force && state.quotaByBackend.has(backend) && backend === state.backend) {
    renderQuota(state.quotaByBackend.get(backend));
  }
  try {
    const qs = force ? '?refresh=1' : '';
    const data = await api(`/api/${backend}/usage${qs}`);
    if (!isLatestResourceSeq(seqKey, seq)) return;
    quotaLoadedAtByBackend.set(backend, Date.now());
    state.quotaByBackend.set(backend, data);
    if (backend !== state.backend) return;
    renderQuota(data);
  } catch (err) {
    if (!isLatestResourceSeq(seqKey, seq)) return;
    if (backend !== state.backend) return;
    if (!state.quotaByBackend.has(backend)) {
      renderQuota({ ok: false, error: err.message });
    }
  } finally {
    if (force) el.quotaRefresh.classList.remove('spinning');
  }
}
