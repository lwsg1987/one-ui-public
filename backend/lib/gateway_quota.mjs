import fs from 'node:fs/promises';

export const GATEWAY_QUOTA_BACKENDS = new Set(process.env.ONE_UI_GATEWAY_QUOTAS_URL ? ['pi', 'opencode'] : []);
export const GATEWAY_ACTIVE_TTL_MS = 5 * 60_000;
export const GATEWAY_IDLE_TTL_MS = 60 * 60_000;
export const GATEWAY_ACTIVE_WINDOW_MS = 10 * 60_000;

const WINDOW_LABELS = new Map([
  ['5 hours', '5h'],
  ['7 days', '7d'],
  ['24 hours', '24h'],
  ['1 day', '1d'],
  ['1 hour', '1h'],
  ['30 days', '30d'],
]);

function clampPct(value) {
  const num = Number(value);
  if (!Number.isFinite(num)) return null;
  return Math.max(0, Math.min(100, num));
}

function shortWindowName(raw) {
  const text = String(raw || '').trim();
  if (!text) return '';
  const mapped = WINDOW_LABELS.get(text.toLowerCase());
  if (mapped) return mapped;
  const h = text.match(/^(\d+(?:\.\d+)?)\s*hours?$/i);
  if (h) return `${h[1]}h`;
  const d = text.match(/^(\d+(?:\.\d+)?)\s*days?$/i);
  if (d) return `${d[1]}d`;
  const m = text.match(/^(\d+(?:\.\d+)?)\s*minutes?$/i);
  if (m) return `${m[1]}m`;
  return text;
}

function providerLabel(item) {
  return String(item?.name || item?.provider || '未知').trim();
}

export function parseGatewayQuotasPayload(backendId, payload, { nowMs = Date.now() } = {}) {
  const rows = Array.isArray(payload?.data) ? payload.data : [];
  const subscriptions = [];
  const balances = [];
  const errors = [];
  const seenBalances = new Set();

  for (const item of rows) {
    if (!item || typeof item !== 'object') continue;
    const provider = String(item.provider || '').trim();
    const name = providerLabel(item);

    if (item.error) {
      errors.push({
        provider,
        name,
        error: String(item.error).replace(/\s+/g, ' ').trim().slice(0, 120),
      });
      continue;
    }

    const windows = Array.isArray(item.windows) ? item.windows : [];
    if (windows.length > 0) {
      for (const w of windows) {
        if (!w || typeof w !== 'object') continue;
        const remaining = w.remaining != null
          ? clampPct(w.remaining)
          : (w.used != null ? clampPct(100 - Number(w.used)) : null);
        subscriptions.push({
          provider,
          name,
          window: shortWindowName(w.name),
          remaining,
          used: w.used != null && Number.isFinite(Number(w.used)) ? clampPct(w.used) : null,
          display: w.display ? String(w.display).trim() : null,
          reset_iso: w.resetsAt ? String(w.resetsAt).trim() : null,
        });
      }
      continue;
    }

    if (item.balance != null && String(item.balance).trim() !== '') {
      const balance = String(item.balance).trim();
      const dedupeKey = `${provider.toLowerCase()}|${balance}`;
      if (seenBalances.has(dedupeKey)) continue;
      seenBalances.add(dedupeKey);
      balances.push({ provider, name, balance });
    }
  }

  return {
    ok: true,
    backend: backendId,
    kind: 'gateway',
    subscriptions,
    balances,
    errors,
    fetchedAt: new Date(nowMs).toISOString(),
  };
}

export async function fetchGatewayUsage(backendId, { fetchImpl = fetch, keyPath, url = process.env.ONE_UI_GATEWAY_QUOTAS_URL } = {}) {
  const file = keyPath || (backendId === 'pi' ? process.env.ONE_UI_PI_GATEWAY_KEY_FILE : process.env.ONE_UI_OPENCODE_GATEWAY_KEY_FILE);
  if (!file) {
    return {
      ok: false,
      backend: backendId,
      kind: 'gateway',
      error: '不支持的 网关额度后端',
      subscriptions: [],
      balances: [],
      errors: [],
    };
  }

  let key = '';
  try {
    key = (await fs.readFile(file, 'utf8')).trim();
  } catch {
    return {
      ok: false,
      backend: backendId,
      kind: 'gateway',
      error: '未找到 网关密钥 文件',
      subscriptions: [],
      balances: [],
      errors: [],
    };
  }
  if (!key) {
    return {
      ok: false,
      backend: backendId,
      kind: 'gateway',
      error: '网关密钥 为空',
      subscriptions: [],
      balances: [],
      errors: [],
    };
  }

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 8000);
  try {
    const resp = await fetchImpl(url, {
      method: 'GET',
      redirect: 'error',
      headers: { Authorization: `Bearer ${key}` },
      signal: controller.signal,
    });
    if (!resp.ok) {
      throw new Error(`网关额度接口返回 HTTP ${resp.status}`);
    }
    const payload = await resp.json();
    return parseGatewayQuotasPayload(backendId, payload);
  } finally {
    clearTimeout(timer);
  }
}
