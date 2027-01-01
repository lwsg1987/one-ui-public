#!/usr/bin/env node
import { preferences } from './lib/preferences.mjs';
import http from 'node:http';
import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import fssync from 'node:fs';
import path from 'node:path';
import { pipeline } from 'node:stream/promises';
import { fileURLToPath } from 'node:url';
import {
  BACKENDS,
  HttpError,
  MAX_UPLOAD_BYTES,
  ONE_UI_UPLOAD_DIR,
  UPLOAD_TTL_DAYS,
  backendOf,
  getHealth,
  getActiveTasks,
  getModels,
  getSessions,
  getSessionDetail,
  createSession,
  updateSession,
  deleteSession,
  discardEmptySession,
  sendMessage,
  uploadFile,
  cleanupOldUploads,
  handoffConversation,
  stopSession,
  respondToQuestion,
  steerSession,
  getUsage,
  subscribeSessionEvents,
  runAutoArchiveSweep,
  getAutoArchiveConfig,
  updateAutoArchiveConfig,
} from './lib/adapters.mjs';
import { CollabStoreError, createCollabStore, isValidCollabTaskId } from './lib/collab_store.mjs';
import { createCollabOrchestrator } from './lib/collab_orchestrator.mjs';
import { INLINE_PREVIEW_EXTS, TEXT_PREVIEW_EXTS, parseSandboxFile } from './lib/file_types.mjs';
import {
  WORKSPACE_DIR,
  isSessionRunning,
  markUiActivity,
  refreshDueGatewayUsage,
} from './lib/runners.mjs';
import { rebuildRunSnapshot } from './lib/run_store.mjs';
import {
  RUN_MODE,
  getDetachedActiveRun,
  initRunRegistry,
  shutdownRunRegistryWatchers,
} from './lib/run_registry.mjs';
import { modelAccess } from './lib/model_access.mjs';
import { ModelError } from './lib/model_endpoint.mjs';
import { stopTitleGenerator } from './lib/title_generator.mjs';
import { getSysinfo, invalidateSysinfoCache } from './lib/sysinfo.mjs';
import { getTokenStats, invalidateTokenStatsCache } from './lib/token_stats.mjs';
import { runtimeConfig, getUiTimeZoneSettings, isValidTimeZone, updateUiTimeZone } from './lib/config.mjs';
import { VaultError, getDefaultVault } from './lib/vault.mjs';
import { stopPrivacyFilter } from './lib/privacy_filter.mjs';
import { previewMessage, reviewSettings, saveReviewSettings } from './lib/redaction_review.mjs';
import {
  readRedactionRulesRaw,
  saveRedactionRulesText,
  testRedactionRulesText,
} from './lib/redaction.mjs';
import { isSensitiveFile } from './lib/file_policy.mjs';
import { createReadStore, validReadPatch } from './lib/read_state.mjs';
import { createMessageQueue } from './lib/message_queue.mjs';
import { APP_VERSION } from './lib/version.mjs';
import { getCliUpdates } from './lib/cli_updates.mjs';
import { checkLedgerFx, getHostStatus, requestLedger, stopHostStatus } from './lib/host_tools.mjs';

const ROOT = path.dirname(fileURLToPath(import.meta.url));
const PORT = Number(process.env.ONE_UI_PORT || 18216);
const HOST = process.env.ONE_UI_HOST || '127.0.0.1';
const MAX_BODY_BYTES = 10 * 1024 * 1024;
const MAX_DOWNLOAD_BYTES = 1024 ** 3;
const MAX_INLINE_IMAGE_BYTES = 50 * 1024 * 1024;
const MAX_PREVIEW_BYTES = 512 * 1024;
const SANDBOX_DIR = path.resolve(process.env.ONE_UI_SANDBOX_DIR || '/mnt/data');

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

const INTERNAL_DATA_DIR = path.join(ROOT, 'data');
const readStore = createReadStore(path.join(INTERNAL_DATA_DIR, 'session_reads.json'));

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

function sendJsonWithEtag(req, res, status, data) {
  if (res.headersSent || res.destroyed) return;
  const body = Buffer.from(JSON.stringify(data), 'utf8');
  const hash = crypto.createHash('sha1').update(body).digest('hex').slice(0, 16);
  const etag = `W/"${body.length.toString(16)}-${hash}"`;
  const headers = {
    ...SECURITY_HEADERS,
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'private, no-store',
    'ETag': etag,
  };
  if (status === 200 && etagMatches(req.headers['if-none-match'], etag)) {
    res.writeHead(304, headers);
    res.end();
    return;
  }
  headers['Content-Length'] = String(body.length);
  res.writeHead(status, headers);
  res.end(body);
}

async function readJsonBody(req) {
  const chunks = [];
  let total = 0;
  for await (const chunk of req) {
    total += chunk.length;
    if (total > MAX_BODY_BYTES) throw new HttpError(413, '请求体过大');
    chunks.push(chunk);
  }
  const raw = Buffer.concat(chunks).toString('utf8').trim();
  if (!raw) return {};
  try {
    return JSON.parse(raw);
  } catch {
    throw new HttpError(400, '请求体不是合法的 JSON');
  }
}

async function readBinaryBody(req, maxBytes) {
  const contentLength = Number(req.headers['content-length'] || 0);
  if (contentLength > maxBytes) {
    throw new HttpError(413, `单文件不能超过 ${Math.round(maxBytes / (1024 * 1024))}MB`);
  }
  const chunks = [];
  let total = 0;
  for await (const chunk of req) {
    total += chunk.length;
    if (total > maxBytes) {
      throw new HttpError(413, `单文件不能超过 ${Math.round(maxBytes / (1024 * 1024))}MB`);
    }
    chunks.push(chunk);
  }
  return Buffer.concat(chunks);
}

function checkWriteCsrf(req) {
  if (req.headers['x-requested-with'] !== 'one-ui') {
    throw new HttpError(403, '缺少有效的请求来源头（X-Requested-With）');
  }
}

const MAX_SSE_BUFFER_BYTES = 2 * 1024 * 1024;
const activeSseCleanups = new Set();
let shuttingDown = false;

function writeSse(res, obj) {
  if (res.writableEnded || res.destroyed) return false;
  if (res.writableLength > MAX_SSE_BUFFER_BYTES) {
    res.destroy();
    return false;
  }
  try {
    res.write(`data: ${JSON.stringify(obj)}\n\n`);
    return true;
  } catch {
    return false;
  }
}

function streamSessionSse(backendName, sid, req, res) {
  backendOf(backendName);
  req.setTimeout?.(0);
  res.setTimeout?.(0);
  res.writeHead(200, {
    ...SECURITY_HEADERS,
    'Content-Type': 'text/event-stream; charset=utf-8',
    'Cache-Control': 'no-cache, no-store',
    Connection: 'keep-alive',
    'X-Accel-Buffering': 'no',
  });

  let closed = false;
  let unsubscribe = null;
  let heartbeat = null;

  const cleanup = () => {
    if (closed) return;
    closed = true;
    activeSseCleanups.delete(cleanup);
    if (heartbeat) clearInterval(heartbeat);
    if (unsubscribe) {
      try {
        unsubscribe();
      } catch {}
      unsubscribe = null;
    }
    if (!res.writableEnded && !res.destroyed) res.end();
  };

  activeSseCleanups.add(cleanup);
  req.on('close', cleanup);
  res.on('close', cleanup);

  unsubscribe = subscribeSessionEvents(backendName, sid, (ev) => {
    if (closed) return;
    if (!writeSse(res, ev)) {
      cleanup();
      return;
    }
    if (ev.type === 'done' || ev.type === 'idle' || (ev.type === 'snapshot' && ev.done)) {
      cleanup();
    }
  });

  if (!unsubscribe) {
    cleanup();
    return;
  }

  heartbeat = setInterval(() => {
    if (closed || res.writableEnded || res.destroyed) {
      cleanup();
      return;
    }
    try {
      res.write(': ping\n\n');
    } catch {
      cleanup();
    }
  }, 15_000);
}

async function streamCollabSse(taskId, req, res) {
  if (!isValidCollabTaskId(taskId)) {
    throw new HttpError(400, '非法的协作任务 ID');
  }
  if (!await collabOrchestrator.hasTask(taskId)) {
    throw new HttpError(404, '协作任务不存在');
  }

  req.setTimeout?.(0);
  res.setTimeout?.(0);
  res.writeHead(200, {
    ...SECURITY_HEADERS,
    'Content-Type': 'text/event-stream; charset=utf-8',
    'Cache-Control': 'no-cache, no-store',
    Connection: 'keep-alive',
    'X-Accel-Buffering': 'no',
  });

  let closed = false;
  let unsubscribe = null;
  let heartbeat = null;

  const cleanup = () => {
    if (closed) return;
    closed = true;
    activeSseCleanups.delete(cleanup);
    if (heartbeat) {
      clearInterval(heartbeat);
      heartbeat = null;
    }
    if (unsubscribe) {
      const fn = unsubscribe;
      unsubscribe = null;
      try { fn(); } catch {}
    }
    if (!res.writableEnded && !res.destroyed) res.end();
  };

  activeSseCleanups.add(cleanup);
  req.on('close', cleanup);
  res.on('close', cleanup);

  try {
    const unsub = collabOrchestrator.subscribeTaskEvents(taskId, (ev) => {
      if (closed) return;
      if (!writeSse(res, ev)) {
        cleanup();
        return;
      }
      if (ev.type === 'task_done' || ev.type === 'error' || (ev.type === 'snapshot' && ev.done)) {
        cleanup();
      }
    });
    if (closed) {
      try { unsub?.(); } catch {}
      return;
    }
    unsubscribe = unsub;
  } catch (err) {
    const safeMsg = err instanceof CollabStoreError || err instanceof HttpError
      ? err.message
      : '订阅协作事件失败，请稍后重试';
    writeSse(res, { type: 'error', message: safeMsg });
    cleanup();
    return;
  }

  heartbeat = setInterval(() => {
    if (closed || res.writableEnded || res.destroyed) {
      cleanup();
      return;
    }
    try {
      res.write(': ping\n\n');
    } catch {
      cleanup();
    }
  }, 15_000);
}

function mentionsSandboxFile(text, source, image) {
  if (!text?.includes(source)) return false;
  // A Markdown example (including an unfinished streaming fence) grants no file access.
  let fence = '';
  for (const line of text.split(/\r?\n/)) {
    if (fence) {
      const close = line.match(/^\s*(`{3,}|~{3,})\s*$/);
      if (close?.[1].startsWith(fence)) fence = '';
      continue;
    }
    const open = line.match(/^\s*(`{3,}|~{3,})/);
    if (open) {
      fence = open[1];
      continue;
    }
    if (!line.includes(source)) continue;
    const plain = line.replace(/(`+)[^`]*?\1/g, '\0');
    for (const match of plain.matchAll(/(!?)\[([^\]]*)\]\((sandbox:\/mnt\/data\/[^)\n]+)\)/g)) {
      if (match[3].trim() === source && (match[1] ? image : Boolean(match[2]))) return true;
    }
  }
  return false;
}

async function sessionReferencesFile(backend, sid, source, image) {
  const mentions = text => mentionsSandboxFile(text, source, image);
  const detail = await getSessionDetail(backend, sid, { prefetch: true });
  if (detail.messages.some(message => message.role === 'assistant' && (mentions(message.content) ||
    message.attachments?.some(a => a.path === source)))) return true;
  const run = getDetachedActiveRun(backend, sid);
  return run && mentions((await rebuildRunSnapshot(run.runId, run.state))?.snapshot.text);
}

function matchesImageHeader(ext, header) {
  if (ext === '.png') return header.toString('hex', 0, 8) === '89504e470d0a1a0a';
  if (ext === '.jpg' || ext === '.jpeg') return header.toString('hex', 0, 3) === 'ffd8ff';
  if (ext === '.gif') return ['GIF87a', 'GIF89a'].includes(header.toString('latin1', 0, 6));
  return ext === '.webp' && header.toString('latin1', 0, 4) === 'RIFF' && header.toString('latin1', 8, 12) === 'WEBP';
}

async function serveSandboxFile(method, params, res) {
  const source = params.get('path');
  const backend = params.get('backend');
  const sid = params.get('sid');
  const denied = new HttpError(403, '仅允许访问本会话中助手交付的文件');
  const file = parseSandboxFile(source);
  const preview = params.get('preview') === '1';
  if (!backend || !sid || !file || (preview && !file.text)) throw denied;
  if (!await sessionReferencesFile(backend, sid, source, file.image)) throw denied;

  const filePath = path.join(SANDBOX_DIR, file.relative);
  let handle;
  try {
    if (await fs.realpath(filePath) !== filePath) throw denied;
    const { O_RDONLY, O_NOFOLLOW, O_NONBLOCK } = fssync.constants;
    handle = await fs.open(filePath, O_RDONLY | O_NOFOLLOW | O_NONBLOCK);
    const stat = await handle.stat();
    if (!stat.isFile() || stat.nlink !== 1) throw denied;
    if (process.platform === 'linux' && await fs.readlink(`/proc/self/fd/${handle.fd}`) !== filePath) throw denied;
    if (stat.size > MAX_DOWNLOAD_BYTES) throw new HttpError(413, '文件超过 1 GiB 下载上限');
    if (preview) return await sendTextPreview(res, source, filePath, stat, handle);
    const forceDownload = !file.image || params.get('download') === '1';
    if (!forceDownload) {
      const header = Buffer.alloc(12);
      await handle.read(header, 0, header.length, 0);
      if (!matchesImageHeader(file.ext, header)) throw new HttpError(415, '图片格式不匹配');
    }
    return await sendFile(method, res, filePath, stat, forceDownload, handle);
  } catch (error) {
    if (error instanceof HttpError) throw error;
    throw new HttpError(404, '文件不存在');
  } finally {
    await handle?.close();
  }
}

async function serveWorkspaceOrUploadFile(method, rawPath, forceDownload, isPreview, res) {
  let trimmed = String(rawPath || '').trim();
  if (trimmed.startsWith('file://')) trimmed = trimmed.slice('file://'.length);
  if (!trimmed) throw new HttpError(400, '缺少文件路径');

  let realTarget;
  let stat;
  try {
    realTarget = await fs.realpath(trimmed);
    stat = await fs.stat(realTarget);
  } catch {
    throw new HttpError(404, '文件不存在');
  }

  if (!stat.isFile()) throw new HttpError(404, '文件不存在');
  if (!isPreview && stat.size > MAX_DOWNLOAD_BYTES) {
    throw new HttpError(413, '文件超过 1 GiB 下载上限');
  }

  let inUploadDir = false;
  try {
    const realUpload = await fs.realpath(ONE_UI_UPLOAD_DIR);
    inUploadDir = isPathInside(realTarget, realUpload);
  } catch {}

  if (!inUploadDir) {
    let realWorkspace = WORKSPACE_DIR;
    try {
      realWorkspace = await fs.realpath(WORKSPACE_DIR);
    } catch {}
    if (!isPathInside(realTarget, realWorkspace)) {
      throw new HttpError(403, '仅允许预览或下载工作区或上传目录内的文件');
    }
    if (isSensitiveFile(realTarget)) {
      throw new HttpError(403, '禁止访问敏感或内部配置文件');
    }
    let realInternalData = INTERNAL_DATA_DIR;
    try {
      realInternalData = await fs.realpath(INTERNAL_DATA_DIR);
    } catch {}
    if (isPathInside(realTarget, realInternalData)) {
      throw new HttpError(403, '禁止访问内部会话与备份目录');
    }
  }

  if (isPreview) {
    const ext = path.extname(realTarget).toLowerCase();
    if (!TEXT_PREVIEW_EXTS.has(ext)) {
      throw new HttpError(415, `暂不支持在线文本预览该格式（${ext || '未知'}），请直接下载`);
    }
    const handle = await fs.open(realTarget, 'r');
    try {
      return await sendTextPreview(res, realTarget, realTarget, stat, handle);
    } finally {
      await handle.close();
    }
  }

  return sendFile(method, res, realTarget, stat, forceDownload);
}

// Read the descriptor already validated by the caller. Never reopen a sandbox path.
async function sendTextPreview(res, displayPath, filePath, stat, handle) {
  const buf = Buffer.alloc(Math.min(stat.size, MAX_PREVIEW_BYTES));
  const { bytesRead } = await handle.read(buf, 0, buf.length, 0);
  return sendJson(res, 200, {
    ok: true,
    name: path.basename(filePath),
    path: displayPath,
    ext: path.extname(filePath).toLowerCase(),
    size: stat.size,
    truncated: stat.size > bytesRead,
    content: buf.toString('utf8', 0, bytesRead),
  });
}

async function sendFile(method, res, realTarget, stat, forceDownload, handle = null) {
  const ext = path.extname(realTarget).toLowerCase();
  const fileName = path.basename(realTarget);
  const mime = MIME_TYPES[ext] || 'application/octet-stream';
  const inlineOk = !forceDownload && INLINE_PREVIEW_EXTS.has(ext);
  if (inlineOk && stat.size > MAX_INLINE_IMAGE_BYTES) {
    throw new HttpError(413, '图片超过 50 MiB 在线显示上限，请直接下载');
  }
  const disposition = inlineOk
    ? `inline; filename*=UTF-8''${encodeURIComponent(fileName)}`
    : `attachment; filename*=UTF-8''${encodeURIComponent(fileName)}`;

  res.writeHead(200, {
    ...SECURITY_HEADERS,
    'Content-Type': handle && !inlineOk ? 'application/octet-stream' : mime,
    'Content-Length': String(stat.size),
    'Content-Disposition': disposition,
    'Cache-Control': handle ? 'private, no-store' : 'private, no-store',
  });

  if (method === 'HEAD' || stat.size === 0) {
    res.end();
    return;
  }

  const range = { start: 0, end: stat.size - 1 };
  try {
    await pipeline(handle ? handle.createReadStream(range) : fssync.createReadStream(realTarget, range), res);
  } catch {
    if (!res.destroyed) res.destroy();
  }
}

async function handleRequest(req, res) {
  let pathname = '/';
  let searchParams;

  if (shuttingDown) {
    return sendJson(res, 503, { error: '服务正在关闭，请稍后重试' });
  }

  try {
    try {
      const url = new URL(req.url || '/', 'http://localhost');
      pathname = url.pathname;
      searchParams = url.searchParams;
    } catch {
      throw new HttpError(400, '非法的请求 URL');
    }

    if (pathname === '/api/preferences') {
      if (req.method === 'GET') return sendJson(res, 200, preferences.snapshot());
      if (req.method !== 'PATCH') throw new HttpError(405, '请求方式无效');
      checkWriteCsrf(req);
      return sendJson(res, 200, preferences.update(await readJsonBody(req)));
    }

    if (req.method === 'GET' && pathname === '/api/health') {
      return sendJson(res, 200, await getHealth());
    }

    if (pathname.startsWith('/api/')) {
      markUiActivity();
    }

    if (req.method === 'GET' && pathname === '/api/cli-updates') {
      return sendJson(res, 200, { updates: await getCliUpdates() });
    }

    if (req.method === 'GET' && pathname === '/api/tasks') {
      return sendJson(res, 200, { ok: true, tasks: getActiveTasks(), readRevision: readStore.revision, queueRevision: messageQueue.revision });
    }

    if (pathname === '/api/read-state' && req.method === 'GET') {
      return sendJson(res, 200, await readStore.sync());
    }
    if (pathname === '/api/read-state' && req.method === 'PATCH') {
      checkWriteCsrf(req);
      const patch = await readJsonBody(req);
      if (!validReadPatch(patch)) throw new HttpError(400, '无效的会话已读记录');
      return sendJson(res, 200, await readStore.sync(patch));
    }

    if (req.method === 'GET' && pathname === '/api/sysinfo') {
      return sendJson(res, 200, await getSysinfo());
    }

    if (req.method === 'GET' && pathname === '/api/host-status') {
      return sendJson(res, 200, await getHostStatus());
    }

    if (pathname.startsWith('/api/ledger/')) {
      const route = pathname.slice('/api/ledger/'.length);
      if (['fx/auto', 'fx/fetch', 'fx/commit'].includes(route)) {
        return sendJson(res, 404, { error: '账本接口不存在' });
      }
      const method = req.method;
      if (!['GET', 'POST', 'PATCH', 'DELETE'].includes(method)) {
        return sendJson(res, 405, { error: 'Method Not Allowed' });
      }
      if (method !== 'GET') checkWriteCsrf(req);
      const payload = (method === 'POST' || method === 'PATCH') ? await readJsonBody(req) : {};
      const { status, data } = await requestLedger(method, route, payload);
      if (route === 'export.csv' && status === 200) {
        res.writeHead(200, {
          ...SECURITY_HEADERS,
          'Content-Type': 'text/csv; charset=utf-8',
          'Content-Disposition': 'attachment; filename="costwatch.csv"',
          'Cache-Control': 'no-store',
        });
        res.end(data);
        return;
      }
      return sendJson(res, status, data);
    }

    if (req.method === 'GET' && pathname === '/api/token-stats') {
      const backend = searchParams.get('backend') || 'all';
      if (backend !== 'all') backendOf(backend);
      return sendJson(
        res,
        200,
        await getTokenStats({
          range: searchParams.get('range') || '7d',
          backend,
          refresh: searchParams.get('refresh') === '1',
        })
      );
    }

    if (pathname === '/api/settings/model-access' || pathname === '/api/settings/model-access/refresh') {
      checkWriteCsrf(req);
      if (runtimeConfig.hindsightModelSync !== true) {
        throw new HttpError(403, '此实例尚未启用 Hindsight 模型同步');
      }
      if (pathname.endsWith('/refresh')) {
        if (req.method === 'POST') return sendJson(res, 200, await modelAccess.refresh(await readJsonBody(req)));
      } else {
        if (req.method === 'GET') return sendJson(res, 200, await modelAccess.get());
        if (req.method === 'PATCH') return sendJson(res, 200, await modelAccess.save(await readJsonBody(req)));
      }
      return sendJson(res, 405, { error: 'Method Not Allowed' });
    }

    if (req.method === 'GET' && pathname === '/api/settings/auto-archive') {
      return sendJson(res, 200, { ok: true, ...(await getAutoArchiveConfig()) });
    }

    if (req.method === 'PATCH' && pathname === '/api/settings/auto-archive') {
      checkWriteCsrf(req);
      return sendJson(res, 200, await updateAutoArchiveConfig(await readJsonBody(req)));
    }

    if (req.method === 'GET' && pathname === '/api/settings/timezone') {
      return sendJson(res, 200, { ok: true, ...getUiTimeZoneSettings() });
    }

    if (req.method === 'PATCH' && pathname === '/api/settings/timezone') {
      checkWriteCsrf(req);
      const body = await readJsonBody(req);
      if (
        !body ||
        typeof body !== 'object' ||
        Array.isArray(body) ||
        !Object.hasOwn(body, 'timeZone') ||
        typeof body.timeZone !== 'string'
      ) {
        throw new HttpError(400, 'timeZone 必须为字符串');
      }
      const rawTz = body.timeZone.trim();
      if (rawTz.length > 128 || (rawTz && !isValidTimeZone(rawTz))) {
        throw new HttpError(400, `无效的 IANA 时区标识：${rawTz.slice(0, 60)}`);
      }
      const saved = await updateUiTimeZone(rawTz);
      invalidateSysinfoCache();
      invalidateTokenStatsCache();
      return sendJson(res, 200, { ok: true, ...saved });
    }

    if (req.method === 'POST' && pathname === '/api/handoff') {
      checkWriteCsrf(req);
      return sendJson(res, 201, await handoffConversation(await readJsonBody(req)));
    }

    if (pathname === '/api/collab' || pathname.startsWith('/api/collab/')) {
      if (req.method !== 'GET' && req.method !== 'HEAD') checkWriteCsrf(req);

      if (pathname === '/api/collab/config') {
        if (req.method === 'GET') return sendJson(res, 200, await collabOrchestrator.getConfigPayload());
        if (req.method === 'PUT') return sendJson(res, 200, await collabOrchestrator.saveConfigPayload(await readJsonBody(req)));
        return sendJson(res, 405, { error: 'Method Not Allowed' });
      }
      if (pathname === '/api/collab/active') {
        if (req.method === 'GET') return sendJson(res, 200, await collabOrchestrator.getActiveStatus());
        if (req.method === 'DELETE') return sendJson(res, 200, collabOrchestrator.dismissRecent(searchParams.get('taskId') || ''));
        return sendJson(res, 405, { error: 'Method Not Allowed' });
      }
      if (pathname === '/api/collab/tasks') {
        if (req.method === 'GET') {
          const limit = Number(searchParams.get('limit') || 40);
          return sendJson(res, 200, { ok: true, tasks: await collabOrchestrator.listTasks(limit) });
        }
        if (req.method === 'POST') {
          return sendJson(res, 202, await collabOrchestrator.startTask(await readJsonBody(req)));
        }
        return sendJson(res, 405, { error: 'Method Not Allowed' });
      }

      const delivMatch = pathname.match(/^\/api\/collab\/tasks\/([^/]+)\/deliverables\/([^/]+)(?:\/(export))?$/);
      if (delivMatch) {
        let taskId;
        let fileId;
        try {
          taskId = decodeURIComponent(delivMatch[1]);
          fileId = decodeURIComponent(delivMatch[2]);
        } catch {
          throw new HttpError(400, '非法的产物路径编码');
        }
        const delivSub = delivMatch[3] || '';
        if (delivSub === 'export') {
          if (req.method !== 'POST') return sendJson(res, 405, { error: 'Method Not Allowed' });
          const body = await readJsonBody(req);
          if (Object.hasOwn(body || {}, 'overwrite') && body.overwrite !== undefined && typeof body.overwrite !== 'boolean') {
            throw new HttpError(400, 'overwrite 必须为布尔值');
          }
          return sendJson(res, 200, await collabOrchestrator.exportDeliverable(taskId, fileId, {
            filename: typeof body?.filename === 'string' && body.filename.trim() ? body.filename.trim() : '',
            targetDir: typeof body?.targetDir === 'string' && body.targetDir.trim() ? body.targetDir.trim() : '',
            overwrite: body?.overwrite === true,
          }));
        }
        if (req.method === 'GET' || req.method === 'HEAD') {
          const opened = await collabOrchestrator.openDeliverable(taskId, fileId);
          try {
            const isPreview = searchParams.get('preview') === '1';
            if (isPreview) {
              if (!TEXT_PREVIEW_EXTS.has(opened.deliverable.ext)) {
                throw new HttpError(415, `暂不支持在线文本预览该格式（${opened.deliverable.ext || '未知'}），请直接下载`);
              }
              return await sendTextPreview(
                res,
                opened.deliverable.sandboxUri || opened.deliverable.name,
                opened.filePath,
                opened.stat,
                opened.handle
              );
            }
            const forceDownload = !opened.deliverable.isImage || searchParams.get('download') === '1';
            if (!forceDownload) {
              const header = Buffer.alloc(12);
              await opened.handle.read(header, 0, header.length, 0);
              if (!matchesImageHeader(opened.deliverable.ext, header)) {
                throw new HttpError(415, '图片格式不匹配');
              }
            }
            return await sendFile(req.method, res, opened.filePath, opened.stat, forceDownload, opened.handle);
          } finally {
            await opened.handle?.close().catch(() => {});
          }
        }
        return sendJson(res, 405, { error: 'Method Not Allowed' });
      }

      const collabMatch = pathname.match(/^\/api\/collab\/tasks\/([^/]+)(?:\/(events|stop|answer|retry-round|accept-final|export|download))?$/);
      if (collabMatch) {
        let taskId;
        try {
          taskId = decodeURIComponent(collabMatch[1]);
        } catch {
          throw new HttpError(400, '非法的协作任务 ID 编码');
        }
        const sub = collabMatch[2] || '';
        if (!sub && req.method === 'GET') {
          const detail = await collabOrchestrator.getTaskDetail(taskId);
          if (!detail) throw new HttpError(404, '协作任务不存在');
          return sendJson(res, 200, { ok: true, task: detail });
        }
        if (sub === 'events' && req.method === 'GET') {
          return await streamCollabSse(taskId, req, res);
        }
        if (sub === 'stop' && req.method === 'POST') {
          return sendJson(res, 200, await collabOrchestrator.stopTask(taskId));
        }
        if (sub === 'answer' && req.method === 'POST') {
          return sendJson(res, 200, await collabOrchestrator.submitUserAnswer(taskId, await readJsonBody(req)));
        }
        if (sub === 'retry-round' && req.method === 'POST') {
          const body = await readJsonBody(req);
          if (body && typeof body === 'object' && (body.roundIndex !== undefined || body.stepIndex !== undefined)) {
            throw new HttpError(400, 'V2 流水线按当前断点自动续跑，不再接受指定轮次/步骤索引参数');
          }
          return sendJson(res, 202, await collabOrchestrator.retryRound(taskId));
        }
        const parseStrictBodyStepIndex = (body) => {
          if (!body || typeof body !== 'object') return null;
          const hasStep = Object.hasOwn(body, 'stepIndex') && body.stepIndex !== undefined && body.stepIndex !== null;
          const hasRound = Object.hasOwn(body, 'roundIndex') && body.roundIndex !== undefined && body.roundIndex !== null;
          if (hasStep && (!Number.isSafeInteger(body.stepIndex) || body.stepIndex < 0)) {
            throw new HttpError(400, 'stepIndex 必须为非负整数');
          }
          if (hasRound && (!Number.isSafeInteger(body.roundIndex) || body.roundIndex < 0)) {
            throw new HttpError(400, 'roundIndex 必须为非负整数');
          }
          if (hasStep && hasRound && body.stepIndex !== body.roundIndex) {
            throw new HttpError(400, 'stepIndex 与 roundIndex 参数冲突');
          }
          return hasStep ? body.stepIndex : (hasRound ? body.roundIndex : null);
        };
        if (sub === 'accept-final' && req.method === 'POST') {
          const body = await readJsonBody(req);
          const stepIndex = parseStrictBodyStepIndex(body);
          return sendJson(res, 200, await collabOrchestrator.acceptLatestAsFinal(taskId, { stepIndex }));
        }
        if (sub === 'export' && req.method === 'POST') {
          const body = await readJsonBody(req);
          if (Object.hasOwn(body || {}, 'overwrite') && body.overwrite !== undefined && typeof body.overwrite !== 'boolean') {
            throw new HttpError(400, 'overwrite 必须为布尔值');
          }
          const stepIndex = parseStrictBodyStepIndex(body);
          return sendJson(res, 200, await collabOrchestrator.exportTask(taskId, {
            filename: typeof body?.filename === 'string' && body.filename.trim() ? body.filename.trim() : '项目方案.md',
            overwrite: body?.overwrite === true,
            stepIndex,
          }));
        }
        if (sub === 'download' && req.method === 'GET') {
          const rawStep = searchParams.get('step');
          const rawRound = searchParams.get('round');
          const parseQueryIdx = (v, name) => {
            if (v === null || v === '') return null;
            if (!/^\d+$/.test(v)) throw new HttpError(400, `${name} 参数必须为非负整数`);
            const n = Number(v);
            if (!Number.isSafeInteger(n)) throw new HttpError(400, `${name} 参数超出范围`);
            return n;
          };
          const sIdx = parseQueryIdx(rawStep, 'step');
          const rIdx = parseQueryIdx(rawRound, 'round');
          if (sIdx !== null && rIdx !== null && sIdx !== rIdx) {
            throw new HttpError(400, 'step 与 round 参数冲突');
          }
          const stepIndex = sIdx !== null ? sIdx : rIdx;
          const { filename, content } = await collabOrchestrator.readDownloadMarkdown(taskId, { stepIndex });
          const encoded = encodeURIComponent(filename);
          res.writeHead(200, {
            ...SECURITY_HEADERS,
            'Content-Type': 'text/markdown; charset=utf-8',
            'Content-Disposition': `attachment; filename="plan.md"; filename*=UTF-8''${encoded}`,
            'Cache-Control': 'no-store',
          });
          res.end(content);
          return;
        }
        return sendJson(res, 405, { error: 'Method Not Allowed' });
      }
      return sendJson(res, 404, { error: 'Not Found' });
    }

    if (pathname === '/api/settings/redaction-review') {
      checkWriteCsrf(req);
      if (/^Bearer\s/i.test(req.headers.authorization || '')) throw new HttpError(403, '凭据复核仅可由面板设置');
      if (req.method === 'GET') return sendJson(res, 200, reviewSettings());
      if (req.method === 'PATCH') return sendJson(res, 200, await saveReviewSettings((await readJsonBody(req))?.mode));
      return sendJson(res, 405, { error: 'Method Not Allowed' });
    }

    if (req.method === 'POST' && pathname === '/api/redaction/preview') {
      checkWriteCsrf(req);
      const body = await readJsonBody(req);
      return sendJson(res, 200, await previewMessage(typeof body?.text === 'string' ? body.text.trim() : '', {
        vault: getDefaultVault(), scope: body?.scope,
      }));
    }

    if (pathname === '/api/vault' || pathname.startsWith('/api/vault/')) {
      const vault = getDefaultVault();
      const authHeader = String(req.headers.authorization || '');
      const hasBearer = authHeader.toLowerCase().startsWith('bearer ');
      let actor = 'ui';
      if (hasBearer) {
        const token = authHeader.slice(7).trim();
        if (!vault.verifyAgentToken(token)) {
          throw new HttpError(403, '无效的密码本访问令牌');
        }
        if (req.method !== 'GET' && req.method !== 'HEAD') {
          throw new HttpError(403, 'Agent 只读令牌禁止写入或删除凭据');
        }
        actor = 'agent';
      } else if (req.method !== 'GET' && req.method !== 'HEAD') {
        checkWriteCsrf(req);
      }

      if (req.method === 'GET' && pathname === '/api/vault/status') {
        return sendJson(res, 200, vault.getStatus());
      }
      if (req.method === 'GET' && pathname === '/api/vault/audit') {
        if (hasBearer) throw new HttpError(403, 'Agent 令牌无权查看审计日志');
        const limit = Number(searchParams.get('limit') || 100);
        return sendJson(res, 200, vault.listAudit({ limit }));
      }
      if (req.method === 'GET' && pathname === '/api/vault/redaction-rules') {
        if (hasBearer) throw new HttpError(403, 'Agent 令牌无权访问脱敏规则配置');
        return sendJson(res, 200, readRedactionRulesRaw());
      }
      if (req.method === 'PUT' && pathname === '/api/vault/redaction-rules') {
        if (hasBearer) throw new HttpError(403, 'Agent 令牌无权修改脱敏规则配置');
        const body = await readJsonBody(req);
        const text = typeof body?.text === 'string' ? body.text : '';
        return sendJson(res, 200, saveRedactionRulesText(text));
      }
      if (req.method === 'POST' && pathname === '/api/vault/redaction-rules/test') {
        if (hasBearer) throw new HttpError(403, 'Agent 令牌无权测试脱敏规则');
        const body = await readJsonBody(req);
        const rulesText = typeof body?.rulesText === 'string' ? body.rulesText : '';
        const sampleText = typeof body?.sampleText === 'string' ? body.sampleText : '';
        return sendJson(res, 200, testRedactionRulesText(rulesText, sampleText, { vault }));
      }
      if (req.method === 'GET' && pathname === '/api/vault/secrets') {
        const q = searchParams.get('q') || '';
        const kind = searchParams.get('kind') || 'all';
        const limit = Number(searchParams.get('limit') || 1500);
        return sendJson(res, 200, vault.listSecrets({ q, kind, limit }));
      }
      if (req.method === 'POST' && pathname === '/api/vault/import-legacy') {
        const body = await readJsonBody(req);
        return sendJson(
          res,
          200,
          vault.importLegacySecretsd({
            overwrite: Boolean(body?.overwrite),
            actor: 'ui:import-legacy',
          })
        );
      }

      const secretMatch = pathname.match(/^\/api\/vault\/secrets\/([^/]+)(?:\/(meta|promote))?$/);
      if (secretMatch) {
        let secretName;
        try {
          secretName = decodeURIComponent(secretMatch[1]);
        } catch {
          throw new HttpError(400, '非法的凭据名称编码');
        }
        const sub = secretMatch[2] || '';
        if (req.method === 'GET' && sub === 'meta') {
          return sendJson(res, 200, vault.getSecretMeta(secretName));
        }
        if (req.method === 'GET' && !sub) {
          return sendJson(res, 200, vault.getSecret(secretName, { actor }));
        }
        if (req.method === 'PUT' && !sub) {
          const body = await readJsonBody(req);
          return sendJson(
            res,
            200,
            vault.putSecret(
              secretName,
              {
                value: body?.value,
                description: body?.description,
                tags: body?.tags,
                kind: body?.kind || 'manual',
                category: body?.category || '',
              },
              { actor }
            )
          );
        }
        if (req.method === 'POST' && sub === 'promote') {
          const body = await readJsonBody(req);
          return sendJson(
            res,
            200,
            vault.promoteTempSecret(
              secretName,
              {
                newName: body?.newName || '',
                description: Object.hasOwn(body || {}, 'description') ? body.description : null,
                tags: Object.hasOwn(body || {}, 'tags') ? body.tags : null,
              },
              { actor }
            )
          );
        }
        if (req.method === 'DELETE' && !sub) {
          return sendJson(res, 200, vault.deleteSecret(secretName, { actor }));
        }
        return sendJson(res, 405, { error: 'Method Not Allowed' });
      }
      return sendJson(res, 404, { error: 'Not Found' });
    }

    if ((req.method === 'GET' || req.method === 'HEAD') && pathname === '/api/file') {
      if (searchParams.get('path')?.startsWith('sandbox:')) {
        return await serveSandboxFile(req.method, searchParams, res);
      }
      return await serveWorkspaceOrUploadFile(
        req.method,
        searchParams.get('path'),
        searchParams.get('download') === '1',
        searchParams.get('preview') === '1',
        res
      );
    }

    const apiMatch = pathname.match(
      /^\/api\/([^/]+)\/(?:(models|usage|upload)|sessions(?:\/([^/]+)(?:\/(messages|queue|events|stop|empty|steer|questions\/respond))?)?)$/
    );

    if (apiMatch) {
      const backendName = apiMatch[1];
      const single = apiMatch[2];
      let sid;
      if (apiMatch[3]) {
        try {
          sid = decodeURIComponent(apiMatch[3]);
        } catch {
          throw new HttpError(400, '非法的会话 ID 编码');
        }
      }
      const tail = apiMatch[4];
      backendOf(backendName);

      if (req.method === 'POST' || req.method === 'PATCH' || req.method === 'DELETE') {
        checkWriteCsrf(req);
      }

      if (sid && tail === 'queue') {
        if (req.method === 'GET') return sendJson(res, 200, await messageQueue.get(backendName, sid));
        if (req.method === 'POST') return sendJson(res, 200, await messageQueue.change(backendName, sid, await readJsonBody(req)));
      }
      if (req.method === 'GET' && single === 'models') {
        return sendJson(res, 200, await getModels(backendName, searchParams.get('refresh') === '1'));
      }
      if (req.method === 'PATCH' && single === 'models') {
        res.setHeader('Allow', 'GET');
        throw new HttpError(405, 'CLI 的全局默认只读，请通过会话或发送参数选择模型和推理档位');
      }
      if (req.method === 'GET' && single === 'usage') {
        return sendJson(res, 200, await getUsage(backendName, searchParams.get('refresh') === '1'));
      }
      if (req.method === 'POST' && single === 'upload') {
        let filename = 'upload.bin';
        const rawHeader = req.headers['x-filename'];
        if (typeof rawHeader === 'string' && rawHeader.trim()) {
          try {
            filename = decodeURIComponent(rawHeader.trim());
          } catch {
            filename = rawHeader.trim();
          }
        }
        const buf = await readBinaryBody(req, MAX_UPLOAD_BYTES);
        return sendJson(res, 200, await uploadFile(backendName, filename, buf));
      }
      if (req.method === 'GET' && !single && !sid) {
        return sendJsonWithEtag(req, res, 200, await getSessions(backendName, {
          includeArchived: searchParams.get('includeArchived') === '1',
        }));
      }
      if (req.method === 'POST' && !single && !sid) {
        return sendJson(res, 201, await createSession(backendName, await readJsonBody(req)));
      }
      if (req.method === 'GET' && sid && !tail) {
        return sendJson(res, 200, await getSessionDetail(backendName, sid, {
          prefetch: searchParams.get('prefetch') === '1',
        }));
      }
      if (req.method === 'PATCH' && sid && !tail) {
        const payload = await readJsonBody(req);
        const update = () => updateSession(backendName, sid, payload);
        return sendJson(res, 200, payload?.archived === true
          ? await messageQueue.control(backendName, sid, 'archive', update) : await update());
      }
      if (req.method === 'DELETE' && sid && tail === 'empty') {
        return sendJson(res, 200, await discardEmptySession(backendName, sid, searchParams.get('updatedAt')));
      }
      if (req.method === 'DELETE' && sid && !tail) {
        return sendJson(res, 200, await messageQueue.control(backendName, sid, 'delete', () => deleteSession(backendName, sid)));
      }
      if (req.method === 'POST' && sid && tail === 'messages') {
        const payload = await readJsonBody(req);
        return sendJson(res, 202, await messageQueue.submit(backendName, sid, payload));
      }
      if (req.method === 'POST' && sid && tail === 'stop') {
        return sendJson(res, 200, await messageQueue.control(backendName, sid, 'stop', () => stopSession(backendName, sid)));
      }
      if (req.method === 'POST' && sid && tail === 'questions/respond') {
        return sendJson(res, 200, await respondToQuestion(backendName, sid, await readJsonBody(req)));
      }
      if (req.method === 'POST' && sid && tail === 'steer') {
        return sendJson(res, 200, await steerSession(backendName, sid, await readJsonBody(req)));
      }
      if (req.method === 'GET' && sid && tail === 'events') {
        return streamSessionSse(backendName, sid, req, res);
      }

      return sendJson(res, 405, { error: 'Method Not Allowed' });
    }



    return sendJson(res, 404, { error: 'Not Found' });
  } catch (err) {
    const isHttpErr = err instanceof HttpError || err instanceof VaultError || err instanceof ModelError || err instanceof CollabStoreError;
    const status = isHttpErr ? err.status : 500;
    const rawMessage = err?.message || 'oneUI middleware error';
    if (status >= 500) {
      console.error(`[one-ui] ${req.method} ${pathname} -> ${status}:`, rawMessage);
    }
    const publicMessage = status >= 500 && !isHttpErr ? '服务器内部错误，请查看服务端日志' : rawMessage;
    return sendJson(res, status, {
      error: publicMessage,
      code: (err instanceof HttpError || err instanceof CollabStoreError) ? err.details?.code : undefined,
      codexSwitch: err instanceof HttpError ? err.details?.codexSwitch : undefined,
      ...(err instanceof CollabStoreError && err.details ? { details: err.details } : {}),
    });
  }
}

const server = http.createServer((req, res) => {
  handleRequest(req, res).catch((err) => {
    console.error('[one-ui] unhandled request error:', err);
    if (!res.headersSent && !res.destroyed) {
      sendJson(res, 500, { error: '服务器内部错误' });
    } else if (!res.destroyed) {
      res.destroy();
    }
  });
});

let shutdownPromise = null;
const shutdown = (signal, exitCode = 0) => {
  if (shutdownPromise) return shutdownPromise;
  shuttingDown = true;
  const queueShutdown = messageQueue?.shutdown();
  const collabShutdown = collabOrchestrator?.shutdown();
  console.log(`[one-ui] received ${signal}, shutting down...`);
  stopTitleGenerator();
  stopPrivacyFilter();
  stopHostStatus();
  for (const cleanup of [...activeSseCleanups]) {
    try {
      cleanup();
    } catch {}
  }

  const hardTimer = setTimeout(() => {
    console.warn('[one-ui] forced exit after shutdown timeout');
    process.exit(exitCode);
  }, 6000);
  hardTimer.unref();

  const closeServer = new Promise((resolve) => {
    try {
      server.close(() => resolve());
    } catch {
      resolve();
    }
  });

  const runShutdown = Promise.resolve().then(shutdownRunRegistryWatchers);

  shutdownPromise = Promise.allSettled([
    closeServer,
    queueShutdown,
    collabShutdown,
    runShutdown,
  ]).finally(() => {
    clearTimeout(hardTimer);
    process.exit(exitCode);
  });
  return shutdownPromise;
};

process.on('uncaughtException', (err) => {
  console.error('[one-ui] uncaughtException:', err);
  void shutdown('uncaughtException', 1);
});

process.on('unhandledRejection', (reason) => {
  console.error('[one-ui] unhandledRejection:', reason);
});

process.on('SIGTERM', () => void shutdown('SIGTERM', 0));
process.on('SIGINT', () => void shutdown('SIGINT', 0));

// Gentle periodic cleanup of expired files in one-ui's own upload directory
const CLEANUP_INTERVAL_MS = 6 * 60 * 60 * 1000;
const AUTO_ARCHIVE_INTERVAL_MS = 30 * 60 * 1000;
const runAutoArchive = async () => {
  if (shuttingDown) return;
  try {
    const results = await runAutoArchiveSweep();
    const archived = results.reduce((sum, item) => sum + Number(item.archived || 0), 0);
    if (archived > 0) {
      const limit = results[0]?.maxSessions;
      console.log(`[one-ui] auto archive: archived ${archived} session(s) exceeding limit of ${limit ?? 200}`);
    }
  } catch (err) {
    console.warn('[one-ui] auto archive skipped:', err?.message || err);
  }
};
setTimeout(() => void runAutoArchive(), 30_000).unref();
setInterval(() => void runAutoArchive(), AUTO_ARCHIVE_INTERVAL_MS).unref();
const runUploadCleanup = async () => {
  if (shuttingDown) return;
  try {
    const res = await cleanupOldUploads(UPLOAD_TTL_DAYS);
    if (res.removed > 0) {
      console.log(`[one-ui] upload cleanup: removed ${res.removed}/${res.scanned} expired file(s) (TTL ${UPLOAD_TTL_DAYS}d)`);
    }
  } catch (err) {
    console.warn('[one-ui] upload cleanup skipped:', err?.message || err);
  }
};
setTimeout(() => void runUploadCleanup(), 30_000).unref();
setInterval(() => void runUploadCleanup(), CLEANUP_INTERVAL_MS).unref();

function refreshConfiguredLedgerFx() {
  if (!shuttingDown && fssync.existsSync(path.join(INTERNAL_DATA_DIR, 'costwatch.db'))) checkLedgerFx();
}
setTimeout(refreshConfiguredLedgerFx, 30_000).unref();
setInterval(refreshConfiguredLedgerFx, 15 * 60 * 1000).unref();

const runGatewayQuotaRefresh = () => {
  if (!shuttingDown) void refreshDueGatewayUsage().catch(() => {});
};
setTimeout(runGatewayQuotaRefresh, 15_000).unref();
setInterval(runGatewayQuotaRefresh, 5 * 60 * 1000).unref();


let messageQueue;
const collabStore = createCollabStore({
  workspaceDir: WORKSPACE_DIR,
  validBackends: new Set(Object.keys(BACKENDS)),
  sandboxRoot: SANDBOX_DIR,
});
const collabOrchestrator = createCollabOrchestrator({
  store: collabStore,
  adapters: {
    BACKENDS,
    createSession,
    sendMessage,
    stopSession,
    respondToQuestion,
    getSessionDetail,
    subscribeSessionEvents,
    isSessionRunning,
  },
});
await initRunRegistry();
await collabOrchestrator.init();
messageQueue = createMessageQueue();

server.listen(PORT, HOST, () => {
  console.log(`[one-ui] standalone v${APP_VERSION} (${RUN_MODE}) listening on http://${HOST}:${PORT}`);
});
