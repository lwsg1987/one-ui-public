import { recordDiagnostic } from './diagnostics.js';

export async function api(path, opt = {}) {
  const res = await fetch(path, {
    ...opt,
    headers: {
      'Content-Type': 'application/json',
      'X-Requested-With': 'one-ui',
      ...(opt.headers || {}),
    },
  });
  const text = await res.text();
  let json;
  try {
    json = text ? JSON.parse(text) : {};
  } catch {
    const err = new Error(`请求失败 HTTP ${res.status}：网关返回非 JSON 内容`);
    err.status = res.status;
    err.endpoint = path;
    recordDiagnostic(err, { endpoint: path });
    throw err;
  }
  if (!res.ok) {
    const err = new Error(json.error || `请求失败 HTTP ${res.status}`);
    err.status = res.status;
    err.code = json?.code;
    if (json?.details && typeof json.details === 'object') {
      err.details = json.details;
    }
    err.endpoint = path;
    if (res.status === 409 && json.codexSwitch) {
      err.codexSwitch = json.codexSwitch;
      throw err;
    }
    err.detail = json && typeof json === 'object' ? JSON.stringify(json, null, 2) : '';
    recordDiagnostic(err, { endpoint: path });
    throw err;
  }
  return json;
}
