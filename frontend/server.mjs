#!/usr/bin/env node
import http from 'node:http';
import fs from 'node:fs/promises';
import fssync from 'node:fs';
import path from 'node:path';
import { pipeline } from 'node:stream/promises';
import { fileURLToPath } from 'node:url';
const ROOT = path.dirname(fileURLToPath(import.meta.url));
const PUBLIC = path.join(ROOT, 'public');
const PUBLIC_REAL = fssync.realpathSync(PUBLIC);
const MIME_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.ico': 'image/x-icon',
  '.json': 'application/json; charset=utf-8',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
  '.pdf': 'application/pdf',
  '.txt': 'text/plain; charset=utf-8',
  '.md': 'text/markdown; charset=utf-8',
};

const SECURITY_HEADERS = {
  'X-Content-Type-Options': 'nosniff',
  'X-Frame-Options': 'SAMEORIGIN',
  'Referrer-Policy': 'same-origin',
  'Permissions-Policy': 'camera=(), microphone=(), geolocation=()',
  'Content-Security-Policy': [
    "default-src 'self'",
    "script-src 'self'",
    "connect-src 'self'",
    "img-src 'self' https: data:",
    "style-src 'self' 'unsafe-inline'",
    "font-src 'self' data:",
    "frame-ancestors 'self'",
    "base-uri 'self'",
    "form-action 'self'",
  ].join('; '),
};

function isPathInside(target, root) {
  return target === root || target.startsWith(root + path.sep);
}

function etagMatches(ifNoneMatch, etag) {
  if (!ifNoneMatch || !etag) return false;
  const raw = String(ifNoneMatch).trim();
  if (raw === '*') return true;
  const norm = (v) => String(v).trim().replace(/^W\//i, '');
  const target = norm(etag);
  return raw.split(',').some((part) => norm(part) === target);
}

function sendJson(res, status, data) {
  if (res.headersSent || res.destroyed) return;
  res.writeHead(status, {
    ...SECURITY_HEADERS,
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
  });
  res.end(JSON.stringify(data));
}

async function serveStatic(req, method, pathname, res) {
  let decoded;
  try {
    decoded = decodeURIComponent(pathname);
  } catch {
    return sendJson(res, 400, { error: '非法的请求路径' });
  }

  const normalized = decoded === '/' ? '/index.html' : decoded;
  const requested = normalized === '/favicon.ico' ? '/favicon.svg' : normalized;
  const candidate = path.resolve(PUBLIC_REAL, '.' + requested);

  if (candidate !== PUBLIC_REAL && !candidate.startsWith(PUBLIC_REAL + path.sep)) {
    return sendJson(res, 403, { error: 'Forbidden' });
  }

  let realTarget;
  let stat;
  try {
    realTarget = await fs.realpath(candidate);
    if (realTarget !== PUBLIC_REAL && !realTarget.startsWith(PUBLIC_REAL + path.sep)) {
      return sendJson(res, 403, { error: 'Forbidden' });
    }
    stat = await fs.stat(realTarget);
  } catch {
    return sendJson(res, 404, { error: '静态文件不存在' });
  }

  if (!stat.isFile()) return sendJson(res, 404, { error: '静态文件不存在' });

  const ext = path.extname(realTarget).toLowerCase();
  const revalidate = ext === '.html' || ext === '.js';
  const etag = `W/"${stat.size.toString(16)}-${Math.trunc(stat.mtimeMs).toString(16)}"`;
  const lastModified = stat.mtime.toUTCString();
  const headers = {
    ...SECURITY_HEADERS,
    'Content-Type': MIME_TYPES[ext] || 'application/octet-stream',
    'Cache-Control': revalidate ? 'no-cache' : 'public, max-age=300',
    'ETag': etag,
    'Last-Modified': lastModified,
  };

  const inm = req.headers['if-none-match'];
  const ims = req.headers['if-modified-since'];
  const notModified = inm
    ? etagMatches(inm, etag)
    : Boolean(ims && Date.parse(ims) >= Math.floor(stat.mtimeMs / 1000) * 1000);
  if (notModified) {
    res.writeHead(304, headers);
    res.end();
    return;
  }

  headers['Content-Length'] = String(stat.size);
  res.writeHead(200, headers);

  if (method === 'HEAD') {
    res.end();
    return;
  }

  try {
    await pipeline(fssync.createReadStream(realTarget), res);
  } catch {
    if (!res.destroyed) res.destroy();
  }
}

http.createServer(async (req, res) => {
  try {
    const pathname = new URL(req.url, 'http://localhost').pathname;
    if (!['GET','HEAD'].includes(req.method)) return sendJson(res, 405, {});
    await serveStatic(req, req.method, pathname, res);
  } catch { sendJson(res, 400, { error: '无效请求' }); }
}).listen(Number(process.env.ONE_UI_FRONT_PORT || 18217), process.env.ONE_UI_FRONT_HOST || '127.0.0.1');
