import fs from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import path from 'node:path';
import { ROOT_DIR } from './config.mjs';
import { ModelError, modelProtocol, modelTextPayload, modelResponseText, normalizeEndpoint, requestModel } from './model_endpoint.mjs';
import { syncModel, modelConnectionEncoding } from './hindsight_sync.mjs';

const file = path.join(ROOT_DIR, 'data', 'model-access', 'connection.json');
export const hasSharedModel = () => existsSync(file);

function validModel(id) {
  return typeof id === 'string' && /^[A-Za-z0-9._:/@+~-]{1,256}$/.test(id);
}

function validKey(key) {
  return typeof key === 'string' && /^[!-~]{1,2048}$/.test(key) && !key.includes("'");
}

export async function readSharedModel() {
  try {
    const raw = await fs.readFile(file, 'utf8');
    const parsed = JSON.parse(raw);
    const config = parsed?.version === 1 ? modelConnectionEncoding().read(raw) : parsed;
    if (!validKey(config?.apiKey) || !validModel(config?.model)
        || normalizeEndpoint(config.baseUrl) !== config.baseUrl) throw new Error('Invalid settings');
    return { ...config, protocol: modelProtocol(config.protocol) };
  } catch (err) {
    if (err.code === 'ENOENT') return null;
    throw new ModelError(500, '无法读取已保存的模型配置');
  }
}

function publicSettings(config) {
  return { baseUrl: config?.baseUrl || '', model: config?.model || '', hasKey: !!config?.apiKey,
    protocol: modelProtocol(config?.protocol) };
}

export function createModelAccess({ read = readSharedModel, request = requestModel, apply } = {}) {
  const tickets = new Map();
  let saving = false;
  let revision = 0;
  async function refresh(input) {
    const version = revision;
    const baseUrl = normalizeEndpoint(input?.baseUrl);
    const protocol = modelProtocol(input?.protocol);
    const saved = await read();
    let apiKey = typeof input?.apiKey === 'string' ? input.apiKey.trim() : '';
    if (!apiKey && baseUrl === saved?.baseUrl) apiKey = saved.apiKey;
    if (!apiKey) throw new ModelError(400, '请为此端点填写 API Key');
    if (!validKey(apiKey)) {
      throw new ModelError(400, 'API Key 含无效字符或过长');
    }
    const result = await request({ baseUrl, apiKey });
    if (!Array.isArray(result?.data)) throw new ModelError(502, '模型列表格式不符合 OpenAI 接口规范');
    const models = [...new Set(result.data.map(item => item?.id).filter(id =>
      validModel(id)
        && !(apiKey.length >= 8 && id.includes(apiKey))))].sort();
    if (!models.length) throw new ModelError(422, '端点未返回可选模型，请检查 API Key 权限');
    if (models.length > 10000) throw new ModelError(502, '模型列表超过 10000 项，请缩小可访问的模型范围');
    if (saving || revision !== version) throw new ModelError(409, '设置已变化，请重新刷新');
    const ticket = randomUUID();
    if (tickets.size >= 16) tickets.delete(tickets.keys().next().value);
    tickets.set(ticket, { baseUrl, apiKey, models, protocol });
    setTimeout(() => tickets.delete(ticket), 5 * 60 * 1000).unref();
    return { baseUrl, ticket, models };
  }

  async function save(input) {
    if (saving) throw new ModelError(409, '正在同步模型，请稍候');
    const selection = tickets.get(input?.ticket);
    if (!selection || !selection.models.includes(input?.model)) {
      throw new ModelError(409, '请重新刷新并选择可用模型');
    }
    const { baseUrl, apiKey, protocol } = selection;
    const config = { baseUrl, apiKey, model: input.model, protocol };
    saving = true;
    try {
      // The listing may also include embedding-only or inaccessible models.
      const probe = await request(config, modelTextPayload(config, [{ role: 'user', content: 'Reply OK' }], 96));
      if (!modelResponseText(config, probe)) {
        const format = protocol === 'responses' ? 'Responses' : 'Chat Completions';
        throw new ModelError(422, '模型没有返回对话文本，请选择支持 ' + format + ' 的模型');
      }
      const changed = await apply(config);
      revision++;
      tickets.clear();
      return { ...publicSettings(config), changed };
    } catch (err) {
      if (err instanceof ModelError) throw err;
      throw new ModelError(500, '保存失败，请检查配置文件和服务权限');
    } finally { saving = false; }
  }
  return { get: async () => ({ ...publicSettings(await read()), saving }), refresh, save };
}

export const modelAccess = createModelAccess({
  apply: config => syncModel(config, { file }),
});
