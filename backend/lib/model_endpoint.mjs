import http from 'node:http';
import https from 'node:https';
import dns from 'node:dns';
import { BlockList, isIP } from 'node:net';
import { runtimeConfig } from './config.mjs';

export class ModelError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

// Public endpoints require HTTPS. Check the addresses used by the socket itself
// so a second DNS lookup cannot change the approved destination.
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

const localV4 = new BlockList();
for (const [ip, bits] of [['10.0.0.0', 8], ['127.0.0.0', 8], ['172.16.0.0', 12], ['192.168.0.0', 16]]) {
  localV4.addSubnet(ip, bits);
}
const localV6 = new BlockList();
localV6.addAddress('::1', 'ipv6');
localV6.addSubnet('fc00::', 7, 'ipv6');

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

function parseEndpoint(value) {
  const raw = typeof value === 'string' ? value.trim() : '';
  let url;
  try { url = new URL(raw); } catch {}
  if (!url || raw.length > 1024 || !/^https?:\/\//i.test(raw) || /[\s\\?#]/.test(raw)
      || raw.includes("'") || url.username || url.password) {
    throw new ModelError(400, '请填写 HTTP(S) 模型端点，不含账号、密码、查询参数或片段');
  }
  const host = url.hostname.replace(/^\[|\]$/g, '');
  const prefix = url.pathname.replace(/\/+$/, '').replace(/\/(models|chat\/completions|responses)$/i, '').replace(/\/+$/, '');
  return { url, host, family: isIP(host), baseUrl: url.origin + (prefix || '/v1') };
}

export function normalizeEndpoint(value, { localEndpoints = runtimeConfig.modelLocalEndpoints } = {}) {
  const { url, host, family, baseUrl } = parseEndpoint(value);
  const isLocal = family === 4 ? localV4.check(host) : family === 6 && localV6.check(host, 'ipv6');
  // Exact configured base only (scheme, literal IP, port, path), not a subnet or a port wildcard.
  if (isLocal && Array.isArray(localEndpoints) && localEndpoints.some(entry => {
    try { return parseEndpoint(entry).baseUrl === baseUrl; } catch { return false; }
  })) return baseUrl;
  if ((family && !allowed(host, family)) || /(^|\.)localhost\.?$/i.test(host)) {
    throw new ModelError(400, '本地模型端点必须使用服务端允许的 IP、端口和路径');
  }
  if (url.protocol !== 'https:') throw new ModelError(400, '公网模型端点必须使用 HTTPS');
  return baseUrl;
}

export function modelProtocol(value = 'chat') {
  if (value !== 'chat' && value !== 'responses') {
    throw new ModelError(400, '请选择 Chat Completions 或 Responses 接口格式');
  }
  return value;
}

export function modelTextPayload({ model, protocol }, messages, maxTokens) {
  return modelProtocol(protocol) === 'responses'
    ? { model, input: messages, max_output_tokens: Math.max(maxTokens, 1024), store: false }
    : { model, messages, max_tokens: maxTokens };
}

export function modelResponseText({ protocol }, body) {
  if (modelProtocol(protocol) === 'responses') {
    if ((body?.status && body.status !== 'completed') || !Array.isArray(body?.output)) return '';
    return body.output.filter(item => item?.type === 'message' && item.role === 'assistant' && Array.isArray(item.content))
      .flatMap(item => item.content)
      .map(part => part?.type === 'output_text' && typeof part.text === 'string' ? part.text : '')
      .join('').trim();
  }
  const content = body?.choices?.[0]?.message?.content;
  if (typeof content === 'string') return content.trim();
  return Array.isArray(content) ? content.map(part => typeof part === 'string' ? part :
    typeof part?.text === 'string' ? part.text : '').join('').trim() : '';
}

export function requestModel({ baseUrl, apiKey, protocol }, body = null, { timeoutMs, localEndpoints } = {}) {
  const route = !body ? 'models' : modelProtocol(protocol) === 'responses' ? 'responses' : 'chat/completions';
  return new Promise((resolve, reject) => {
    const endpoint = normalizeEndpoint(baseUrl, { localEndpoints });
    const secure = endpoint.startsWith('https:');
    const fail = err => reject(err instanceof ModelError ? err :
      new ModelError(502, err?.name === 'AbortError' ? '模型接口请求超时' :
        secure ? '无法访问模型接口，请检查端点和证书' : '无法访问本地模型接口，请检查 IP、端口和服务状态'));
    const req = (secure ? https : http).request(endpoint + '/' + route, {
      method: body ? 'POST' : 'GET',
      agent: false,
      ...(secure && { lookup }),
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
