import { spawn } from 'node:child_process';
import { createHmac, randomBytes } from 'node:crypto';
import { existsSync } from 'node:fs';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';

const directory = fileURLToPath(new URL('../data/privacy-filter/', import.meta.url));
const script = fileURLToPath(new URL('./privacy_filter.py', import.meta.url));
const startupTimeoutMs = 30_000;
const requestTimeoutMs = 62_000;
const maxChars = 32_768;
const maxPending = 4;
const cacheKey = randomBytes(32);
const cache = new Map();
const inFlight = new Map();
const requests = new Map();
let worker;
let startupTimer;
let serial = 0;
let active;
let retryAt = 0;

function stop(child, delay = 0) {
  if (worker !== child) return;
  worker = undefined;
  clearTimeout(startupTimer);
  startupTimer = undefined;
  active = undefined;
  retryAt = Date.now() + delay;
  child.stdin.destroy();
  child.kill();
  for (const request of requests.values()) {
    clearTimeout(request.timer);
    request.done(null);
  }
  requests.clear();
}

export function stopPrivacyFilter() {
  if (worker) stop(worker);
}

function launch() {
  const python = directory + 'venv/bin/python3';
  const model = directory + 'model';
  if (!existsSync(python) || !existsSync(model + '/onnx/model_q4.onnx_data')) return;
  const child = spawn(python, ['-I', script, model, '--ready'], {
    stdio: ['pipe', 'pipe', 'ignore'],
    env: { LANG: 'C.UTF-8', TOKENIZERS_PARALLELISM: 'false', OPENBLAS_NUM_THREADS: '1', OMP_NUM_THREADS: '2' },
  });
  worker = child;
  const failed = () => stop(child, 2000);
  startupTimer = setTimeout(failed, startupTimeoutMs);
  child.once('error', failed);
  child.once('exit', failed);
  child.stdin.on('error', failed);
  child.stdout.on('error', failed);
  createInterface({ input: child.stdout, crlfDelay: Infinity }).on('line', (line) => {
    if (worker !== child) return;
    let result;
    try { result = JSON.parse(line); } catch {}
    if (startupTimer !== undefined) {
      if (result?.ready !== true) return failed();
      clearTimeout(startupTimer);
      startupTimer = undefined;
      for (const [id, request] of requests) {
        startRequestTimer(child, id, request);
      }
      dispatch();
      return;
    }
    const request = requests.get(result?.id);
    if (!request || result.id !== active) return failed();
    active = undefined;
    requests.delete(result.id);
    clearTimeout(request.timer);
    const valid = Array.isArray(result.spans) && result.spans.length <= 4096 &&
      typeof result.limited === 'boolean' && result.spans.every(span =>
        Array.isArray(span) && span.length === 2 && span.every(Number.isSafeInteger) &&
        span[0] >= 0 && span[1] > span[0] && span[1] <= request.length);
    request.done(valid ? { spans: result.spans, limited: result.limited } : null);
    dispatch();
  });
  return child;
}

function startRequestTimer(child, id, request) {
  request.deadline = Date.now() + requestTimeoutMs;
  request.timer = setTimeout(() => {
    if (active === id) {
      stop(child, 2000);
    } else {
      requests.delete(id);
      request.done(null);
    }
  }, requestTimeoutMs);
}

function dispatch() {
  if (!worker || startupTimer !== undefined || active !== undefined || !requests.size) return;
  const [id, request] = requests.entries().next().value;
  active = id;
  const budget = (request.deadline - Date.now()) / 1000;
  worker.stdin.write(JSON.stringify({ id, text: request.text, budget }) + '\n');
  delete request.text;
}

function scan(text) {
  if (Date.now() < retryAt || requests.size >= maxPending) return null;
  const child = worker || launch();
  if (!child) return null;
  return new Promise(done => {
    const id = ++serial;
    const request = { done, length: text.length, text };
    requests.set(id, request);
    if (startupTimer === undefined) startRequestTimer(child, id, request);
    dispatch();
  });
}

export async function scanPrivacyFilter(text) {
  if (!text) return { spans: [], limited: false };
  const key = createHmac('sha256', cacheKey).update(text, 'utf16le').digest('base64url');
  const prior = cache.get(key);
  if (prior?.until > Date.now()) return prior.result;
  const running = inFlight.get(key);
  if (running) return running;
  const prefix = text.slice(0, maxChars);
  const pending = scan(prefix);
  if (!pending) return null;
  const result = pending.then(answer => {
    if (!answer) return null;
    const value = { spans: answer.spans, limited: answer.limited || text.length > prefix.length };
    if (!value.limited) {
      if (cache.size >= 128) cache.delete(cache.keys().next().value);
      cache.set(key, { until: Date.now() + 60_000, result: value });
    }
    return value;
  }).finally(() => inFlight.delete(key));
  inFlight.set(key, result);
  return result;
}
