import { api } from './api.js';
import { toast } from './diagnostics.js';

const route = '/api/settings/model-access';
const endpoint = document.getElementById('modelBaseUrl');
const protocol = document.getElementById('modelProtocol');
const key = document.getElementById('modelApiKey');
const refresh = document.getElementById('modelRefresh');
const select = document.getElementById('sharedModel');
const save = document.getElementById('sharedModelSave');
const status = document.getElementById('modelAccessStatus');

let seq = 0;
let saved = {};
let ticket = '';
let poll;

function message(text, error = false) {
  status.textContent = text;
  status.toggleAttribute('data-error', error);
}

function controls(locked = false) {
  const reuse = saved.hasKey && endpoint.value.trim().replace(/\/+$/, '') === saved.baseUrl;
  key.placeholder = reuse ? '已保存，留空沿用原密钥' : '输入此端点的 API Key';
  endpoint.disabled = protocol.disabled = key.disabled = locked;
  refresh.disabled = locked || !endpoint.value.trim() || (!key.value.trim() && !reuse);
  select.disabled = locked || !ticket;
  save.disabled = locked || !ticket || !select.value;
}

function invalidate() {
  ticket = '';
  select.replaceChildren(new Option('请先刷新模型列表', ''));
  message('刷新后选择一个对话模型');
  controls();
}

function showSaved(data) {
  saved = data;
  ticket = '';
  endpoint.value = saved.baseUrl;
  protocol.value = saved.protocol || 'chat';
  key.value = '';
  select.replaceChildren(new Option(saved.model || '请先刷新模型列表', saved.model));
  message(saved.model ? '已保存 · ' + saved.model : '尚未接入，保存后启用自动标题');
  controls();
}

async function load(id) {
  try {
    const data = await api(route);
    if (id !== seq) return;
    if (data.saving) {
      message('正在同步 Hindsight，请稍候…');
      poll = setTimeout(() => load(id), 2000);
    } else showSaved(data);
  } catch (err) {
    if (id === seq) message(err.message, true);
  }
}

export function openModelAccess() {
  if (!endpoint || !protocol) return;
  saved = {};
  endpoint.value = key.value = '';
  protocol.value = 'chat';
  invalidate();
  controls(true);
  message('正在读取设置…');
  endpoint.oninput = () => {
    key.value = '';
    invalidate();
  };
  key.oninput = invalidate;
  protocol.onchange = invalidate;
  select.onchange = () => controls();
  refresh.onclick = refreshModels;
  save.onclick = saveModel;
  return load(++seq);
}

export function closeModelAccess() {
  seq++;
  clearTimeout(poll);
  ticket = '';
  if (key) key.value = '';
}

async function refreshModels() {
  if (refresh.disabled) return;
  const id = ++seq;
  invalidate();
  controls(true);
  message('正在获取模型列表…');
  try {
    const data = await api(route + '/refresh', {
      method: 'POST', body: JSON.stringify({ baseUrl: endpoint.value.trim(), apiKey: key.value.trim(), protocol: protocol.value }),
    });
    if (id !== seq) return;
    endpoint.value = data.baseUrl;
    ticket = data.ticket;
    select.replaceChildren(new Option('请选择模型', ''), ...data.models.map(name => new Option(name, name)));
    if (saved.baseUrl === data.baseUrl && data.models.includes(saved.model)) select.value = saved.model;
    message('已获取 ' + data.models.length + ' 个模型，请在 5 分钟内选择并保存');
    controls();
    select.focus();
  } catch (err) {
    if (id === seq) {
      message(err.message, true);
      controls();
    }
  }
}

async function saveModel() {
  if (save.disabled || !ticket || !select.value) return;
  const id = ++seq;
  controls(true);
  message('正在测试模型并同步 Hindsight。重启后最多等待 3 分钟就绪，请勿重复保存。');
  try {
    const data = await api(route, { method: 'PATCH', body: JSON.stringify({ ticket, model: select.value }) });
    if (id === seq) showSaved(data);
    toast(data.changed ? '会话标题和 Hindsight 已同步' : '模型配置未变化', 'ok');
  } catch (err) {
    if (id === seq) {
      if (err.status === 409) invalidate();
      message(err.message, true);
      controls();
    }
    toast(err.message, 'error');
  }
}
