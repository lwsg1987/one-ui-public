import https from 'node:https';
import dns from 'node:dns';
import { BlockList, isIP } from 'node:net';

export class ModelError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

// Only connect to public HTTPS destinations. Check the addresses used by the
// socket itself so a second DNS lookup cannot change the approved destination.
const excluded = new BlockList();
for (const [ip, bits] of [
  ['0.0.0.0', 8], ['10.0.0.0', 8], ['100.64.0.0', 10], ['127.0.0.0', 8],
  ['169.254.0.0', 16], ['172.16.0.0', 12], ['192.0.0.0', 24], ['192.168.0.0', 16],
  ['198.18.0.0', 15], ['224.0.0.0', 3],
]) excluded.addSubnet(ip, bits);
const globalV6 = new BlockList();
globalV6.addSubnet('2000::', 3, 'ipv6');
excluded.addSubnet('2002::', 16, 'ipv6');
excluded.addSubnet('2001::', 32, 'ipv6');

function allowed(ip, family) {
  return family === 4 ? !excluded.check(ip) :
    globalV6.check(ip, 'ipv6') && !excluded.check(ip, 'ipv6');
}

function lookup(host, options, done) {
  dns.lookup(host, { ...options, all: true }, (err, addresses) => {
    if (err) return done(err);
    if (!addresses.length || !addresses.every(a => allowed(a.address, a.family))) {
      return done(new ModelError(400, '模型端点必须指向公网地址'));
    }
    if (options.all) return done(null, addresses);
    done(null, addresses[0].address, addresses[0].family);
  });
}

export function normalizeEndpoint(value) {
  const raw = typeof value === 'string' ? value.trim() : '';
  let url;
  try { url = new URL(raw); } catch {}
  if (!url || raw.length > 1024 || !/^https:\/\//i.test(raw) || /[\s\\?#]/.test(raw)
      || raw.includes("'") || url.username || url.password) {
    throw new ModelError(400, '请填写 HTTPS 模型端点，不含账号、密码、查询参数或片段');
  }
  const host = url.hostname.replace(/^\[|\]$/g, '');
  if ((isIP(host) && !allowed(host, isIP(host))) || /(^|\.)localhost\.?$/i.test(host)) {
    throw new ModelError(400, '模型端点必须指向公网地址');
  }
  const prefix = url.pathname.replace(/\/+$/, '').replace(/\/(models|chat\/completions)$/i, '').replace(/\/+$/, '');
  return url.origin + (prefix || '/v1');
}

export function requestModel({ baseUrl, apiKey }, body = null, { timeoutMs } = {}) {
  const route = body ? 'chat/completions' : 'models';
  return new Promise((resolve, reject) => {
    const fail = err => reject(err instanceof ModelError ? err :
      new ModelError(502, err?.name === 'AbortError' ? '模型接口请求超时' : '无法访问模型接口，请检查端点和证书'));
    const req = https.request(normalizeEndpoint(baseUrl) + '/' + route, {
      method: body ? 'POST' : 'GET',
      agent: false, lookup,
      headers: { Authorization: 'Bearer ' + apiKey, Accept: 'application/json',
        ...(body && { 'Content-Type': 'application/json' }) },
      signal: AbortSignal.timeout(timeoutMs ?? (body ? 25000 : 12000)),
    }, async res => {
      try {
        if (res.statusCode !== 200) {
          res.destroy();
          const hint = [401, 403].includes(res.statusCode) ? '，请检查 API Key 和模型权限' : '';
          throw new ModelError(502, '模型接口 /' + route + ' 返回 HTTP ' + res.statusCode + hint);
        }
        let size = 0;
        const chunks = [];
        for await (const chunk of res) {
          size += chunk.length;
          if (size > 4 * 1024 * 1024) throw new ModelError(502, '模型接口响应过大');
          chunks.push(chunk);
        }
        try { resolve(JSON.parse(Buffer.concat(chunks).toString())); }
        catch { throw new ModelError(502, '模型接口未返回有效 JSON，请检查端点路径'); }
      } catch (err) { fail(err); }
    });
    req.on('error', fail);
    req.end(body ? JSON.stringify(body) : undefined);
  });
}
