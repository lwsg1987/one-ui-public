import { spawn } from 'node:child_process';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';
import { getHealth, getActiveTasks, HttpError } from './adapters.mjs';
import { getTokenStats } from './token_stats.mjs';

const python = (script, options = {}) => spawn('python3', [
  '-B', fileURLToPath(new URL(`./host_tools/${script}.py`, import.meta.url)),
], { stdio: ['pipe', 'pipe', 'ignore'], ...options });

let sampler;
let sampleIdle;
let sampleInFlight;
let recentSample;
let hostContext;
let nextContextAt = 0;

function sampleHost(context) {
  if (!sampler) {
    sampler = python('status');
    sampler.stdin.on('error', () => {});
  }
  clearTimeout(sampleIdle);
  const child = sampler;
  return new Promise((resolve, reject) => {
    const lines = createInterface({ input: child.stdout });
    const timer = setTimeout(() => failed(), 20000);
    function finish() {
      clearTimeout(timer);
      child.off('error', failed);
      lines.off('close', failed);
      lines.close();
    }
    function failed() {
      finish();
      child.kill();
      if (sampler === child) sampler = undefined;
      reject(new HttpError(503, '本机采样暂不可用'));
    }
    child.once('error', failed);
    lines.once('close', failed);
    lines.once('line', (line) => {
      let data;
      try {
        data = JSON.parse(line);
      } catch {
        return failed();
      }
      finish();
      sampleIdle = setTimeout(() => {
        if (sampler === child) sampler = undefined;
        child.stdin.end();
      }, 60000);
      sampleIdle.unref();
      resolve(data);
    });
    child.stdin.write(JSON.stringify(context) + '\n');
  });
}

async function sampleContext() {
  if (Date.now() >= nextContextAt) {
    const [health, today, week] = await Promise.all([
      getHealth(),
      getTokenStats({ range: 'today' }).catch(() => null),
      getTokenStats({ range: '7d' }).catch(() => null),
    ]);
    hostContext = { health, tokens: {
      ok: Boolean(today?.ok),
      today: today?.summary,
      week: week?.summary,
      by_backend: today?.byBackend,
    } };
    nextContextAt = Date.now() + 30000;
  }
  const tasks = getActiveTasks().map(({ backend, model, statusLabel }) => ({
    backend, model, statusLabel,
  }));
  return { ...hostContext, tasks };
}

export async function getHostStatus() {
  if (recentSample && Date.now() - recentSample.ts * 1000 < 1900) return recentSample;
  sampleInFlight ??= (async () => {
    const result = await sampleHost(await sampleContext());
    if (!result.ready) throw new HttpError(503, '暂未取得本机采样数据');
    recentSample = result;
    return result;
  })().finally(() => { sampleInFlight = undefined; });
  return sampleInFlight;
}

function ledgerRequest(method, route, payload) {
  return new Promise((resolve, reject) => {
    const child = python('ledger', { timeout: 95000 });
    const chunks = [];
    let size = 0;
    child.stdin.on('error', () => {});
    child.stdout.on('data', (chunk) => {
      size += chunk.length;
      if (size > 16 * 1024 * 1024) child.kill();
      else chunks.push(chunk);
    });
    const failed = () => reject(new HttpError(503, '订阅账本暂不可用'));
    child.once('error', failed);
    child.once('close', (code) => {
      if (code !== 0) return failed();
      try {
        resolve(JSON.parse(Buffer.concat(chunks).toString('utf8')));
      } catch {
        failed();
      }
    });
    child.stdin.end(JSON.stringify([method, route, payload]));
  });
}

let ledgerWrites = Promise.resolve();
let fxCheckAfter = 0;

export async function requestLedger(method, route, payload) {
  if (method === 'GET') return ledgerRequest(method, route, payload);
  const request = ledgerWrites.then(() => ledgerRequest(method, route, payload));
  ledgerWrites = request.catch(() => {});
  return request;
}

export function checkLedgerFx() {
  if (Date.now() < fxCheckAfter) return;
  fxCheckAfter = Date.now() + 15 * 60 * 1000;
  void ledgerRequest('GET', 'fx/fetch', {}).then(({ status, data }) => {
    if (status === 200 && data?.quote) return requestLedger('POST', 'fx/commit', data.quote);
  }).catch(() => {});
}

export function stopHostStatus() {
  clearTimeout(sampleIdle);
  sampler?.kill();
  sampler = undefined;
}
