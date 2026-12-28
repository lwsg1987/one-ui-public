import { preferences } from './js/preferences.js';
(() => {
  const colors = {
    'agy-pink': '#ffffff',
    'agy-blue': '#ffffff',
    'agy-green': '#ffffff',
    mint: '#f1f8f5',
    ocean: '#eef6fb',
    lavender: '#f5f0fc',
    amber: '#fff5e8',
  };
  let theme = 'agy-pink';
  try {
    const saved = JSON.parse(preferences.getItem('oneui:settings') || '{}')?.theme;
    if (typeof saved === 'string' && Object.prototype.hasOwnProperty.call(colors, saved)) {
      theme = saved;
    }
  } catch {}
  document.documentElement.dataset.theme = theme;
  const night = preferences.getItem('oneui:studio:night') === 'true' && !location.pathname.endsWith('/classic.html');
  document.documentElement.classList.toggle('night', night);
  document.querySelector('meta[name="theme-color"]')?.setAttribute('content', night ? '#191c25' : colors[theme]);
})();
