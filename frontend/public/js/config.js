export const BACKEND_LIST = [
  ['agy', 'AGY'],
  ['codex', 'Codex'],
  ['hermes', 'Hermes'],
  ['pi', 'Pi'],
  ['opencode', 'OpenCode'],
];
export const VALID_BACKENDS = new Set(BACKEND_LIST.map(([id]) => id));

export const DEFAULT_THEME = 'agy-pink';
export const THEME_OPTIONS = [
  ['agy-pink', 'AGY 樱粉', '浅色卡片搭配樱粉气泡', '#ffffff'],
  ['agy-blue', 'AGY 晴蓝', '浅色卡片搭配晴空蓝气泡', '#ffffff'],
  ['agy-green', 'AGY 清绿', '浅色卡片搭配森系绿气泡', '#ffffff'],
  ['mint', '青绿工作台', '清爽、柔和，原版默认方案', '#f1f8f5'],
  ['ocean', '海洋蓝', '冷静、清晰，适合长时间使用', '#eef6fb'],
  ['lavender', '薰衣草紫', '柔和、轻盈，增加一点层次感', '#f5f0fc'],
  ['amber', '琥珀暖橙', '温暖、醒目，适合强调操作状态', '#fff5e8'],
];
const THEME_META_COLORS = Object.fromEntries(
  THEME_OPTIONS.map(([id, , , metaColor]) => [id, metaColor])
);

export function applyTheme(theme) {
  const selected = THEME_OPTIONS.some(([id]) => id === theme) ? theme : DEFAULT_THEME;
  document.documentElement.dataset.theme = selected;
  const metaTheme = document.querySelector('meta[name="theme-color"]');
  if (metaTheme) {
    metaTheme.setAttribute('content', document.documentElement.classList.contains('night') ? '#191c25' : THEME_META_COLORS[selected] || '#ffffff');
  }
}

export function filterBackends(settings) {
  const active = BACKEND_LIST.filter(([id]) => settings?.agents?.[id] !== false);
  return active.length ? active : [BACKEND_LIST[0]];
}

export function backendLabel(backend) {
  return BACKEND_LIST.find(([id]) => id === backend)?.[1] || backend;
}
