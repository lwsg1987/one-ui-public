import { api } from './api.js';
import { preferences } from './preferences.js';

const names = { agy: 'agy', codex: 'Codex', opencode: 'OpenCode' };
const ackKey = ({ id, latest }) => `oneui:cliUpdateAck:${id}:${latest}`;

export async function showCliUpdates() {
  let updates;
  try {
    ({ updates } = await api('/api/cli-updates', { signal: AbortSignal.timeout(5000) }));
  } catch {
    return;
  }
  const unseen = updates.filter(update => preferences.getItem(ackKey(update)) !== 'true');
  if (!unseen.length) return;

  const dialog = document.createElement('dialog');
  dialog.className = 'cli-update-dialog';
  dialog.setAttribute('aria-labelledby', 'cliUpdateTitle');
  dialog.innerHTML = `
    <h2 id="cliUpdateTitle">本机 CLI 有新版本</h2>
    <ul></ul>
    <form>
      <label><input type="checkbox" required> 我知道了</label>
      <p role="status" hidden></p>
      <footer>
        <button class="preview-btn" type="button">稍后</button>
        <button class="preview-btn" type="submit" disabled>确认</button>
      </footer>
    </form>`;
  const list = dialog.querySelector('ul');
  for (const { id, installed, latest } of unseen) {
    const item = document.createElement('li');
    item.textContent = `${names[id]} ${installed} → ${latest}`;
    list.append(item);
  }

  const form = dialog.querySelector('form');
  const checkbox = form.querySelector('input');
  const later = form.querySelector('button[type="button"]');
  const confirm = form.querySelector('button[type="submit"]');
  const status = form.querySelector('[role="status"]');
  checkbox.addEventListener('change', () => { confirm.disabled = !checkbox.checked; });
  later.addEventListener('click', () => dialog.close());
  dialog.addEventListener('close', () => dialog.remove(), { once: true });
  dialog.addEventListener('cancel', event => { if (checkbox.disabled) event.preventDefault(); });
  form.addEventListener('submit', async event => {
    event.preventDefault();
    if (!checkbox.checked || checkbox.disabled) return;
    checkbox.disabled = later.disabled = confirm.disabled = true;
    status.hidden = true;
    try {
      const changes = Object.fromEntries(unseen.map(update => [ackKey(update), 'true']));
      await api('/api/preferences', { method: 'PATCH', body: JSON.stringify({ changes }), signal: AbortSignal.timeout(8000) });
      dialog.close();
    } catch {
      status.textContent = '确认未保存，请重试。';
      status.hidden = false;
      checkbox.disabled = later.disabled = confirm.disabled = false;
    }
  });
  document.body.append(dialog);
  dialog.showModal();
}
