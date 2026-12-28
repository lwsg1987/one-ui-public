export function parseSessionTimeMs(value) {
  const ts = Date.parse(value || '');
  return Number.isFinite(ts) ? ts : 0;
}

export const esc = (s) =>
  String(s ?? '').replace(/[&<>'"]/g, (c) => ({
    '&': '&amp;',
    '<': '&lt;',
    '>': '&gt;',
    "'": '&#39;',
    '"': '&quot;',
  }[c]));

let activeTimeZone = (() => {
  try {
    return Intl.DateTimeFormat().resolvedOptions().timeZone || 'Asia/Shanghai';
  } catch {
    return 'Asia/Shanghai';
  }
})();

export function isValidTimeZone(tz) {
  if (typeof tz !== 'string' || !tz.trim()) return false;
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: tz.trim() });
    return true;
  } catch {
    return false;
  }
}

export function getTimeZone() {
  return activeTimeZone;
}

let timeFormatter;

export function setActiveTimeZone(tz) {
  if (isValidTimeZone(tz) && activeTimeZone !== tz.trim()) {
    activeTimeZone = tz.trim();
    timeFormatter = undefined;
  }
  return activeTimeZone;
}

export function fmtTime(x) {
  try {
    timeFormatter ??= new Intl.DateTimeFormat('zh-CN', {
      timeZone: activeTimeZone,
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
    });
    return timeFormatter.format(new Date(x));
  } catch {
    return '';
  }
}

export function formatBytes(n) {
  const bytes = Number(n || 0);
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}

export function sessionCacheKey(backend, sid) {
  return `${backend}:${sid}`;
}
