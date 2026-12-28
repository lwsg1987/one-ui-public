// Only a live view of the server snapshot. Split collections by session or agent
// so a stale tab cannot overwrite unrelated drafts and outstanding sends.
const collections = new Set(['oneui:composerDrafts:v1','oneui:lastSessionByBackend','oneui:backendDefaults','oneui:pendingSends:v1']);
const endpoint = '/api/preferences';
const headers = { 'X-Requested-With': 'one-ui', 'Content-Type': 'application/json' };
const inBrowser = typeof window !== 'undefined' && typeof document !== 'undefined' && /^https?:$/.test(globalThis.location?.protocol);
const records = new Map();
const dirty = new Map();
let inFlight;
let retry;
function banner(message) {
  if (!inBrowser) return;
  const bar = document.getElementById('save-warning') || document.createElement('div');
  bar.id = 'save-warning';
  bar.setAttribute('role','alert');
  bar.style.cssText = 'position:fixed;top:0;left:0;right:0;background:#982929;color:white;text-align:center;padding:8px;z-index:99999';
  bar.textContent = message;
  if (message) document.documentElement.append(bar);
  else bar.remove();
}
function entries(key, raw) {
  if (!collections.has(key)) return [[key, raw]];
  const value = JSON.parse(raw);
  return key === 'oneui:pendingSends:v1'
    ? value.map(item => [key+':'+item.id, JSON.stringify(item)])
    : Object.entries(value).map(([id, item]) => [key+':'+id, JSON.stringify(item)]);
}
async function patch(changes, migration=false) {
  const body = JSON.stringify({ changes, migration });
  const response = await fetch(endpoint, { method:'PATCH', headers, body, cache:'no-store',
    keepalive: body.length < 14000, signal: AbortSignal.timeout(10000) });
  const result = await response.json();
  if (!response.ok || !result.ok) throw new Error('写入服务器失败');
  return result;
}
async function migrate() {
  // Never clear keys belonging to another application or a changed source value.
  const keys = [...collections, 'oneui:settings','oneui:lastBackend','oneui:sidebarCollapsed',
    ...['pins','night','compact'].map(k=>'oneui:studio:'+k),
    ...['agy','codex','hermes','pi','opencode'].map(k=>'oneui:recentModels:v1:'+k)];
  for (const key of keys) {
    let old, value;
    try {
      old = key === 'oneui:pendingSends:v1' ? window.sessionStorage : window.localStorage;
      value = old.getItem(key);
    } catch { continue; }
    if (!value) continue;
    try {
      const items = entries(key, value);
      if (items.length) {
        const {imported,conflicts} = await patch(Object.fromEntries(items),true);
        for (const [k,v] of Object.entries(imported)) records.set(k,v);
        if (conflicts.length) banner('旧设备记录与服务器冲突，旧值已加密存档');
      }
      if (old.getItem(key) === value) old.removeItem(key);
    } catch { banner('部分旧数据未迁移，原记录已保留'); }
  }
  for (const key of ['oneui:sessionReadState:v1','oneui:sessionReadState:v2']) {
    try {
      const raw = window.localStorage.getItem(key);
      if (!raw) continue;
      const item = JSON.parse(raw);
      const readAt = { ...item.readAt, ...item.pending };
      const rows = Object.entries(readAt);
      for (let i=0; i<Math.max(rows.length,1); i+=1000) {
        const response = await fetch('/api/read-state', { method:'PATCH', headers, signal:AbortSignal.timeout(5000),
          body: JSON.stringify({ baselineAt:item.baselineAt, readAt:Object.fromEntries(rows.slice(i,i+1000)) }) });
        if (!response.ok) throw new Error();
      }
      if (window.localStorage.getItem(key) === raw) window.localStorage.removeItem(key);
    } catch { /* Retry the legacy import on a later visit. */ }
  }
}
if (inBrowser) {
  try {
    const res = await fetch(endpoint, { cache:'no-store', signal:AbortSignal.timeout(10000) });
    if (!res.ok) throw new Error('无法读取服务端偏好');
    for (const [k,v] of Object.entries(await res.json())) records.set(k,v);
    await migrate();
  } catch (err) {
    banner('服务器暂时不可用，正在重试…');
    setTimeout(() => location.reload(), 3500);
    throw err;
  }
}
export function flushPreferences() {
  if (!inBrowser || !dirty.size) return Promise.resolve();
  if (inFlight) return inFlight.then(flushPreferences);
  const batch = new Map(dirty);
  inFlight = patch(Object.fromEntries(batch)).then(() => {
    for (const [key,v] of batch) if (dirty.get(key) === v) dirty.delete(key);
    if (retry) { clearTimeout(retry); retry = null; banner(''); }
  }).catch(err => {
    banner('修改尚未保存，请保持页面开启，正在重试…');
    clearTimeout(retry);
    retry = setTimeout(() => flushPreferences().catch(()=>{}), 2500);
    throw err;
  }).finally(() => { inFlight = null; });
  return inFlight;
}
export const preferences = {
  getItem(key) {
    if (!collections.has(key)) return records.get(key) ?? null;
    const items = [...records].filter(([k]) => k.startsWith(key+':'))
      .map(([k,v]) => [k.slice(key.length+1),JSON.parse(v)]);
    return JSON.stringify(key === 'oneui:pendingSends:v1' ? items.map(([,v])=>v) : Object.fromEntries(items));
  },
  setItem(key, raw) {
    const next = new Map(entries(key,raw));
    if (collections.has(key)) {
      for (const k of records.keys()) if (k.startsWith(key+':') && !next.has(k)) next.set(k,null);
    }
    for (const [k,v] of next) {
      if (records.get(k) === v) continue;
      if (v === null) records.delete(k); else records.set(k,v);
      dirty.set(k,v);
    }
    if (!inFlight && !retry) queueMicrotask(() => flushPreferences().catch(()=>{}));
    else if (inFlight) inFlight.then(flushPreferences).catch(()=>{});
  },
};
