import { spawn } from 'node:child_process';
import { residentServer } from './codex_rpc.mjs';
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  BLOCKED_ENV_KEYS, CODEX_HOME, HOME_DIR, appendAttachmentNotes, buildChildEnv, execFileAsync, findBinary, isCliToken, sanitizeCliToken, validatePromptArgument,
} from './common.mjs';
import { formatGenericToolStep, shortenDisplayPath } from './tools.mjs';
import { dayStartMsInTimeZone, getBillingTimeZone, getCodexEnvFiles, getTimeZone, ROOT_DIR } from '../config.mjs';
import { loadEnvFileMap, splitCodexModel } from '../utils.mjs';
import {
  createAppServerRunner,
  getCodexTransport,
  isDefaultModeRequestUserInputEnabled,
} from './codex_app_server.mjs';
import { codexProviderConfig, codexWebSearchMode } from './codex_provider.mjs';

export { splitCodexModel, getCodexTransport, isDefaultModeRequestUserInputEnabled };

const metadata = {
  id: 'codex',
  label: 'Codex',
  stream: 'sse',
  defaultEfforts: ['low', 'medium', 'high', 'xhigh', 'max'],
  candidates: [
    process.env.CODEX_BIN,
    '/usr/local/bin/codex',
    path.join(HOME_DIR, '.local', 'bin', 'codex'),
    '/usr/bin/codex',
  ].filter(Boolean),
  cmdName: 'codex',
};

async function loadCodexEnvExtras() {
  const merged = Object.create(null);
  for (const filePath of getCodexEnvFiles()) {
    const entries = await loadEnvFileMap(filePath, { blockedKeys: BLOCKED_ENV_KEYS });
    Object.assign(merged, entries);
  }
  return merged;
}

export function createResidentCodex(bin) {
  return residentServer(bin, loadCodexEnvExtras, isDefaultModeRequestUserInputEnabled());
}

export async function checkCodexThreadLock(cliSessionId) {
  const sid = String(cliSessionId || '').trim();
  if (!sid || !/^[A-Za-z0-9_-]{8,128}$/.test(sid)) {
    return { locked: false };
  }
  const lockFile = path.join(CODEX_HOME, 'thread-writer-locks', `${sid}.lock`);
  let handle;
  try {
    handle = await fs.open(lockFile, 'r');
    const code = await new Promise((resolve, reject) => {
      const probe = spawn('flock', ['-s', '-n', '3'], { stdio: ['ignore', 'ignore', 'ignore', handle.fd] });
      const timer = setTimeout(() => probe.kill('SIGKILL'), 1500);
      probe.once('error', reject);
      probe.once('close', code => {
        clearTimeout(timer);
        resolve(code);
      });
    });
    if (code === 1) return { locked: true, lockFile };
    if (code === 0) return { locked: false };
    return { locked: 'unknown', lockFile, reason: 'Codex 写锁检测失败或超时' };
  } catch (err) {
    if (!handle && err.code === 'ENOENT') return { locked: false };
    return { locked: 'unknown', lockFile, reason: '无法读取或检测 Codex 写锁' };
  } finally {
    await handle?.close();
  }
}

const MAX_MODELS_RESPONSE_BYTES = 8 * 1024 * 1024;
const MAX_MODELS_PER_PROVIDER = 2000;

function stripTomlInlineComment(line) {
  let quote = '';
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (quote) {
      if (ch === '\\' && quote === '"') {
        i++;
      } else if (ch === quote) {
        quote = '';
      }
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
    } else if (ch === '#') {
      return line.slice(0, i).trim();
    }
  }
  return line.trim();
}

function tomlTopLevel(text) {
  const out = [];
  for (const rawLine of String(text || '').split(/\r?\n/)) {
    const cleaned = stripTomlInlineComment(rawLine);
    if (!cleaned) continue;
    if (cleaned.startsWith('[')) break;
    out.push(cleaned);
  }
  return out.join('\n');
}

function tomlStringValue(text, key) {
  const re = new RegExp(`^\\s*${key}\\s*=\\s*(?:"([^"]*)"|'([^']*)')`, 'm');
  const m = String(text || '').match(re);
  return m ? (m[1] ?? m[2] ?? '').trim() : '';
}

function tomlProviderSection(text, provider) {
  const lines = String(text || '').split(/\r?\n/);
  let inSection = false;
  const collected = [];
  for (const rawLine of lines) {
    const t = stripTomlInlineComment(rawLine);
    if (!t) continue;
    if (t.startsWith('[')) {
      if (inSection) break;
      const m = t.match(/^\[model_providers\.(?:"([^"]+)"|'([^']+)'|([A-Za-z0-9_-]+))\]$/);
      const id = m ? (m[1] || m[2] || m[3] || '').trim() : '';
      if (id === provider) inSection = true;
      continue;
    }
    if (inSection) collected.push(rawLine);
  }
  return collected.join('\n');
}

export function parseTomlModelProviders(text) {
  const providers = [];
  const lines = String(text || '').split(/\r?\n/);
  let current = null;
  for (const rawLine of lines) {
    const cleaned = stripTomlInlineComment(rawLine);
    if (!cleaned) continue;
    if (cleaned.startsWith('[')) {
      const m = cleaned.match(/^\[model_providers\.(?:"([^"]+)"|'([^']+)'|([A-Za-z0-9_-]+))\]$/);
      if (m) {
        const id = (m[1] || m[2] || m[3] || '').trim();
        current = id ? { id, lines: [] } : null;
        if (current) providers.push(current);
      } else {
        current = null;
      }
      continue;
    }
    if (current) current.lines.push(rawLine);
  }
  return providers.map(({ id, lines: sectionLines }) => {
    const section = sectionLines.join('\n');
    return {
      id,
      name: tomlStringValue(section, 'name'),
      baseUrl: tomlStringValue(section, 'base_url'),
      envKey: tomlStringValue(section, 'env_key'),
      bearerToken: tomlStringValue(section, 'experimental_bearer_token'),
    };
  });
}

function isLoopbackHost(hostname) {
  const h = String(hostname || '').toLowerCase().replace(/^\[|\]$/g, '');
  return h === 'localhost' || h === '127.0.0.1' || h === '::1';
}

function providerDisplayLabel(providerId, providerName = '') {
  if (providerId === 'openai') return 'ChatGPT 订阅';
  const cleanName = String(providerName || '').trim();
  if (cleanName && cleanName.length <= 24) return cleanName;
  return providerId;
}

function extractModelEfforts(rawModel, catalogEntry, providerId) {
  const field = codexProviderConfig(providerId)?.modelEffortsField;
  const candidates = [
    rawModel?.reasoning_efforts,
    typeof field === 'string' ? rawModel?.[field] : null,
    rawModel?.thinking_levels,
    Array.isArray(rawModel?.supported_reasoning_levels)
      ? rawModel.supported_reasoning_levels.map((x) => (typeof x === 'string' ? x : x?.effort))
      : null,
    catalogEntry?.efforts,
  ];
  for (const list of candidates) {
    if (!Array.isArray(list)) continue;
    const cleaned = [...new Set(list.map((x) => String(x || '').trim()).filter(Boolean))];
    if (cleaned.length) return cleaned;
  }
  return ['low', 'medium', 'high'];
}

async function readCatalogEntries(file) {
  const cfg = JSON.parse(await fs.readFile(file, 'utf8'));
  return Array.isArray(cfg?.models) ? cfg.models : [];
}

async function readCodexProfiles(codexHome, provider = '') {
  if (provider && !/^[A-Za-z0-9_-]+$/.test(provider)) return [];
  const script = fileURLToPath(new URL('./codex_profiles.py', import.meta.url));
  const { stdout } = await execFileAsync(
    '/usr/bin/python3', ['-I', script, codexHome, provider],
    { timeout: 5_000, maxBuffer: MAX_MODELS_RESPONSE_BYTES },
  ).catch(() => ({ stdout: '[]' }));
  return JSON.parse(stdout);
}

async function readProfileModelConfig(provider, model) {
  if (!provider) return null;
  const [profile] = await readCodexProfiles(CODEX_HOME, provider);
  if (!profile) return null;
  const models = profile.catalog ? await readCatalogEntries(profile.catalog).catch(() => []) : [];
  const entry = models.find((item) => item?.slug === model);
  const config = {
    ...profile.settings,
    model_providers: { [provider]: profile.provider },
  };
  const context = entry?.max_context_window ?? entry?.context_window;
  if (Number.isFinite(context)) {
    config.model_context_window = Math.min(config.model_context_window ?? context, context);
  }
  if (entry?.supports_reasoning_summary_parameter === false) config.model_reasoning_summary = 'none';
  const instructions = entry?.model_messages?.instructions_template ?? entry?.base_instructions;
  return {
    config,
    ...(typeof instructions === 'string' ? { baseInstructions: instructions } : {}),
  };
}

async function readCodexCatalogs(codexHome) {
  const catalogLists = new Map();
  const catalogMeta = new Map();
  const catalogDir = path.join(codexHome, 'model-catalogs');
  try {
    const files = await fs.readdir(catalogDir);
    for (const f of files.sort()) {
      if (!f.endsWith('.json')) continue;
      const provider = f.replace(/\.json$/, '');
      try {
        const visible = [];
        const bySlug = new Map();
        const models = await readCatalogEntries(path.join(catalogDir, f));
        for (let idx = 0; idx < models.length; idx++) {
          const m = models[idx];
          const slug = String(m?.slug || '').trim();
          if (!slug) continue;
          const efforts = (m.supported_reasoning_levels || [])
            .map((x) => (typeof x === 'string' ? x : x?.effort))
            .filter(Boolean);
          const displayName = String(m.display_name || slug).trim();
          bySlug.set(slug, {
            displayName,
            efforts: efforts.length ? efforts : null,
            order: idx,
          });
          visible.push({
            id: `${provider}/${slug}`,
            provider,
            model: slug,
            name: `${providerDisplayLabel(provider)} · ${displayName}`,
            backend: 'codex',
            efforts: efforts.length ? efforts : ['low', 'medium', 'high'],
          });
        }
        catalogLists.set(provider, visible);
        catalogMeta.set(provider, bySlug);
      } catch {}
    }
  } catch {}
  return { catalogLists, catalogMeta };
}

async function readBoundedJson(res, maxBytes = MAX_MODELS_RESPONSE_BYTES) {
  const contentLen = Number(res.headers?.get?.('content-length'));
  if (Number.isFinite(contentLen) && contentLen > maxBytes) {
    await res.body?.cancel?.();
    return null;
  }
  if (res.body?.getReader) {
    const reader = res.body.getReader();
    const chunks = [];
    let size = 0;
    try {
      for (;;) {
        const { value, done } = await reader.read();
        if (done) break;
        size += value.byteLength;
        if (size > maxBytes) {
          await reader.cancel();
          return null;
        }
        chunks.push(value);
      }
    } finally {
      reader.releaseLock();
    }
    return JSON.parse(Buffer.concat(chunks, size).toString('utf8'));
  }
  if (typeof res.text === 'function') {
    const text = await res.text();
    if (Buffer.byteLength(text, 'utf8') > maxBytes) return null;
    return JSON.parse(text);
  }
  return res.json();
}

async function buildProviderModelsRequest(provider, { envExtras, env = process.env, query = '' }) {
  const baseUrl = String(provider?.baseUrl || '').trim().replace(/\/+$/, '');
  if (!baseUrl) return null;

  let parsedUrl;
  try {
    parsedUrl = new URL(`${baseUrl}/models${query}`);
  } catch {
    return null;
  }
  if (parsedUrl.protocol !== 'https:' && parsedUrl.protocol !== 'http:') return null;

  const envKey = String(provider?.envKey || '').trim();
  const apiKey = (
    (envKey ? (env?.[envKey] || envExtras?.[envKey]) : '')
    || provider?.bearerToken
    || ''
  ).trim();
  if (envKey && !apiKey) return null;
  // Never transmit credentials in plaintext over non-loopback HTTP
  if (apiKey && parsedUrl.protocol === 'http:' && !isLoopbackHost(parsedUrl.hostname)) {
    return null;
  }

  const headers = {
    Accept: 'application/json',
    'User-Agent': 'one-ui-model-discovery',
  };
  if (apiKey) headers.Authorization = `Bearer ${apiKey}`;
  return { url: parsedUrl.toString(), headers };
}

async function probeProviderModels(provider, {
  envExtras, fetchImpl, catalogMeta, env = process.env, clientVersion = '',
}) {
  const query = clientVersion ? '?client_version=' + encodeURIComponent(clientVersion) : '';
  const req = await buildProviderModelsRequest(provider, { envExtras, env, query });
  if (!req) return null;

  const res = await fetchImpl(req.url, {
    headers: req.headers,
    signal: AbortSignal.timeout(clientVersion ? 5_000 : 8_000),
  });
  if (!res.ok) return null;

  const body = await readBoundedJson(res);
  if (!body || (clientVersion && !Array.isArray(body.models))) return null;
  const rawList = Array.isArray(body)
    ? body
    : Array.isArray(body?.data)
      ? body.data
      : Array.isArray(body?.models)
        ? body.models
        : [];
  if (!rawList.length) return null;

  const label = providerDisplayLabel(provider.id, provider.name);
  const catalogBySlug = catalogMeta.get(provider.id) || new Map();

  const items = [];
  for (let index = 0; index < rawList.length && items.length < MAX_MODELS_PER_PROVIDER; index++) {
    const raw = rawList[index];
    if (!raw || typeof raw !== 'object') continue;
    const slug = String(raw.id || raw.slug || '').trim();
    if (!slug) continue;
    const meta = catalogBySlug.get(slug);
    const displayName = String(raw.display_name || meta?.displayName || slug).trim();
    const created = Number(raw.created);
    items.push({
      id: `${provider.id}/${slug}`,
      provider: provider.id,
      model: slug,
      name: `${label} · ${displayName}`,
      backend: 'codex',
      efforts: extractModelEfforts(raw, meta, provider.id),
      _created: Number.isFinite(created) && created > 0 ? created : 0,
      _catalogOrder: meta ? meta.order : Number.MAX_SAFE_INTEGER,
      _apiOrder: index,
    });
  }

  if (!items.length) return null;

  const hasPositiveCreated = items.some((x) => x._created > 0);
  if (hasPositiveCreated) {
    items.sort((a, b) => {
      if (b._created !== a._created) return b._created - a._created;
      if (a._catalogOrder !== b._catalogOrder) return a._catalogOrder - b._catalogOrder;
      return b._apiOrder - a._apiOrder;
    });
  }

  return items.map(({ _created, _catalogOrder, _apiOrder, ...clean }) => clean);
}

function enrichModelsWithMetadata(httpItems, cliItems, providerLabel) {
  if (!Array.isArray(cliItems) || !cliItems.length) return httpItems;
  const cliBySlug = new Map();
  for (const item of cliItems) {
    if (item?.model) cliBySlug.set(item.model, item);
  }
  const prefix = `${providerLabel} · `;
  return httpItems.map((item) => {
    const meta = cliBySlug.get(item.model);
    if (!meta) return item;
    const hasCustomName = item.name && item.name !== `${prefix}${item.model}`;
    const hasDefaultEfforts =
      Array.isArray(item.efforts)
      && item.efforts.length === 3
      && item.efforts[0] === 'low'
      && item.efforts[1] === 'medium'
      && item.efforts[2] === 'high';
    return {
      ...item,
      name: hasCustomName ? item.name : (meta.name || item.name),
      efforts: hasDefaultEfforts && Array.isArray(meta.efforts) && meta.efforts.length
        ? meta.efforts
        : item.efforts,
    };
  });
}

function appendItems(target, items) {
  if (!Array.isArray(items)) return;
  for (const item of items) target.push(item);
}

async function probeNativeOpenAIModels(codexHome, { fetchImpl }) {
  let authData;
  try {
    authData = JSON.parse(await fs.readFile(path.join(codexHome, 'auth.json'), 'utf8'));
  } catch {
    return null;
  }
  const accessToken = String(authData?.tokens?.access_token || '').trim();
  const accountId = String(authData?.tokens?.account_id || '').trim();
  if (!accessToken) return null;

  const headers = {
    Accept: 'application/json',
    Authorization: `Bearer ${accessToken}`,
    'User-Agent': 'codex-cli/0.180.0',
  };
  if (accountId) headers['chatgpt-account-id'] = accountId;

  const res = await fetchImpl('https://chatgpt.com/backend-api/codex/models?client_version=0.180.0', {
    headers,
    signal: AbortSignal.timeout(8_000),
  });
  if (!res.ok) return null;

  const body = await readBoundedJson(res);
  const rawList = Array.isArray(body?.models) ? body.models : [];
  if (!rawList.length) return null;

  const items = [];
  for (let i = 0; i < rawList.length && items.length < MAX_MODELS_PER_PROVIDER; i++) {
    const raw = rawList[i];
    if (!raw || typeof raw !== 'object') continue;
    const slug = String(raw.slug || raw.id || '').trim();
    if (!slug) continue;
    const displayName = String(raw.display_name || slug).trim();
    items.push({
      id: `openai/${slug}`,
      provider: 'openai',
      model: slug,
      name: `ChatGPT 订阅 · ${displayName}`,
      backend: 'codex',
      efforts: extractModelEfforts(raw, null, 'openai'),
      defaultReasoningEffort: String(raw.default_reasoning_level || '').trim(),
    });
  }
  return items.length ? items : null;
}

async function probeCodexCliModels(providerId, providerName, {
  codexHome, envExtras, catalogMeta, refresh, configFile, requireCatalogCache,
}) {
  const safeId = String(providerId || '').trim();
  if (!/^[A-Za-z0-9_-]+$/.test(safeId)) return null;
  const bin = findBinary(metadata);
  if (!bin) return null;

  let temporaryHome;
  let rawList;
  try {
    if (configFile) {
      const stateDir = path.join(ROOT_DIR, 'data');
      await fs.mkdir(stateDir, { recursive: true, mode: 0o700 });
      temporaryHome = await fs.mkdtemp(path.join(stateDir, 'codex-models-'));
      // debug models does not accept --profile. Load the provider's config in
      // an isolated home so it gets its own upstream cache and authentication.
      await fs.writeFile(path.join(temporaryHome, 'config.toml'), await fs.readFile(configFile), { mode: 0o600 });
    }
    const home = temporaryHome ?? codexHome;
    const cache = path.join(home, 'models_cache.json');
    const { stdout } = await execFileAsync(bin, ['-c', `model_provider=${safeId}`, 'debug', 'models'], {
      env: { ...buildChildEnv(envExtras), CODEX_HOME: home },
      timeout: refresh ? 30_000 : 12_000,
      maxBuffer: MAX_MODELS_RESPONSE_BYTES,
    });
    const body = JSON.parse(stdout);
    rawList = Array.isArray(body?.models) ? body.models : Array.isArray(body) ? body : null;
    if (!rawList) return null;
    if (requireCatalogCache) {
      // Codex can return its bundled list on failure. An isolated provider
      // must create a cache. The native account can reuse its catalog on 304.
      const saved = await fs.readFile(cache, 'utf8').catch(() => '');
      if (!saved) return null;
      const cached = JSON.parse(saved).models;
      if (!Array.isArray(cached) || cached.length !== rawList.length ||
          cached.some((item, index) => item?.slug !== rawList[index]?.slug)) return null;
    }
  } finally {
    if (temporaryHome) await fs.rm(temporaryHome, { recursive: true, force: true });
  }

  const label = providerDisplayLabel(safeId, providerName);
  const catalogBySlug = catalogMeta?.get(safeId) || new Map();
  const items = [];
  for (let i = 0; i < rawList.length && items.length < MAX_MODELS_PER_PROVIDER; i++) {
    const raw = rawList[i];
    if (!raw || typeof raw !== 'object' || ['hide', 'hidden'].includes(raw.visibility)) continue;
    const slug = String(raw.slug || raw.id || '').trim();
    if (!slug) continue;
    const meta = catalogBySlug.get(slug);
    const displayName = String(raw.display_name || meta?.displayName || slug).trim();
    items.push({
      id: `${safeId}/${slug}`,
      provider: safeId,
      model: slug,
      name: `${label} · ${displayName}`,
      backend: 'codex',
      efforts: extractModelEfforts(raw, meta, safeId),
      defaultReasoningEffort: String(raw.default_reasoning_level || '').trim(),
    });
  }
  return items;
}

async function readCodexClientVersion() {
  const bin = findBinary(metadata);
  if (!bin) return '';
  try {
    const { stdout } = await execFileAsync(bin, ['--version'], { timeout: 2000, maxBuffer: 4096 });
    return stdout.match(/\b(\d+\.\d+\.\d+(?:-[A-Za-z0-9.-]+)?)\b/)?.[1] || '';
  } catch {
    return '';
  }
}

export async function fetchCodexModels(options = {}) {
  const codexHome = options.codexHome || CODEX_HOME;
  const fetchImpl = options.fetchImpl || globalThis.fetch;
  const env = options.env || process.env;
  const refresh = Boolean(options.refresh);
  const useCli = options.useCli ?? !options.fetchImpl;
  const cliOnly = useCli && refresh;
  const cliProbe = options.probeCliModels || probeCodexCliModels;
  const envExtras = options.envExtras ?? await loadCodexEnvExtras();

  let configTxt = '';
  try {
    configTxt = await fs.readFile(path.join(codexHome, 'config.toml'), 'utf8');
  } catch {}

  const topLevelTxt = tomlTopLevel(configTxt);
  const defaultProv = tomlStringValue(topLevelTxt, 'model_provider') || 'openai';
  const defaultMod = tomlStringValue(topLevelTxt, 'model');
  const configEffort = tomlStringValue(topLevelTxt, 'model_reasoning_effort');

  const rawProviders = parseTomlModelProviders(configTxt);
  const configuredProviders = defaultProv
    ? [
        ...rawProviders.filter((p) => p.id === defaultProv),
        ...rawProviders.filter((p) => p.id !== defaultProv),
      ]
    : rawProviders;

  const [{ catalogLists, catalogMeta }, profiles, clientVersion] = await Promise.all([
    readCodexCatalogs(codexHome),
    readCodexProfiles(codexHome),
    useCli && !cliOnly && configuredProviders.length
      ? options.clientVersion ?? (options.probeCliModels ? '0.180.0' : readCodexClientVersion())
      : '',
  ]);

  const cliPromises = useCli
    ? [
        cliProbe('openai', 'ChatGPT 订阅', {
          codexHome, envExtras, catalogMeta, refresh, requireCatalogCache: cliOnly,
        }),
        ...configuredProviders.map((provider) =>
          cliProbe(provider.id, provider.name, {
            codexHome, envExtras, catalogMeta, refresh, requireCatalogCache: cliOnly,
            configFile: cliOnly ? path.join(codexHome, 'config.toml') : undefined,
          })
        ),
      ]
    : [];

  const [cliSettled, httpSettled, profileModels] = await Promise.all([
    Promise.allSettled(cliPromises),
    Promise.allSettled([
      useCli
        ? Promise.resolve(null)
        : probeNativeOpenAIModels(codexHome, { fetchImpl }),
      ...(cliOnly ? [] : configuredProviders.map((provider) =>
        probeProviderModels(provider, { envExtras, fetchImpl, catalogMeta, env })
      )),
    ]),
    Promise.all(profiles.map(async ({ id, provider, catalog, file }) => {
      if (!catalog) {
        const models = await cliProbe(id, provider.name, {
          codexHome, envExtras, catalogMeta, refresh, configFile: file, requireCatalogCache: true,
        }).catch(() => null);
        if (refresh && !Array.isArray(models)) {
          throw new Error(`Codex 未能从 ${providerDisplayLabel(id, provider.name)} 刷新模型目录`);
        }
        return models ?? [];
      }
      const models = await readCatalogEntries(catalog).catch(() => []);
      const label = providerDisplayLabel(id, provider.name);
      return models.slice(0, MAX_MODELS_PER_PROVIDER)
        .filter((item) => isCliToken(item?.slug) && !['hide', 'hidden'].includes(item.visibility))
        .map((item) => ({
          id: id + '/' + item.slug,
          provider: id,
          model: item.slug,
          name: label + ' · ' + (item.display_name || item.slug),
          backend: 'codex',
          efforts: extractModelEfforts(item, null),
          defaultReasoningEffort: item.default_reasoning_level || '',
        }));
    })),
  ]);

  let nativeModels = useCli
    ? (cliSettled[0]?.status === 'fulfilled' ? cliSettled[0].value : null)
    : (httpSettled[0]?.status === 'fulfilled' ? httpSettled[0].value : null);

  if (useCli && !cliOnly && !nativeModels?.length) {
    nativeModels = await probeNativeOpenAIModels(codexHome, { fetchImpl }).catch(() => null);
  }

  const providerModels = new Array(configuredProviders.length).fill(null);
  if (cliOnly) {
    for (const [index, provider] of configuredProviders.entries()) {
      const result = cliSettled[index + 1];
      if (result?.status !== 'fulfilled' || !Array.isArray(result.value)) {
        throw new Error(`Codex 未能从 ${providerDisplayLabel(provider.id, provider.name)} 刷新模型目录`);
      }
      providerModels[index] = result.value;
    }
    if (defaultProv === 'openai' && !Array.isArray(nativeModels)) {
      throw new Error('Codex 未能从 ChatGPT 订阅刷新模型目录');
    }
  } else if (useCli) {
    await Promise.all(configuredProviders.map(async (provider, i) => {
      const cliList = cliSettled[i + 1]?.status === 'fulfilled' ? cliSettled[i + 1].value : null;
      const httpList = httpSettled[i + 1]?.status === 'fulfilled' ? httpSettled[i + 1].value : null;
      const hasCli = Array.isArray(cliList) && cliList.length > 0;
      const hasHttp = Array.isArray(httpList) && httpList.length > 0;

      // When the provider explicitly serves a Codex catalog, it defines the
      // model set for this transport. The local CLI can return a stale subset.
      const nativeCatalog = clientVersion && (hasCli || hasHttp)
        ? await probeProviderModels(provider, {
          envExtras, fetchImpl, catalogMeta, env, clientVersion,
        }).catch(() => null)
        : null;
      const upstream = nativeCatalog?.length ? nativeCatalog : httpList;
      if (upstream?.length) {
        providerModels[i] = enrichModelsWithMetadata(
          upstream, hasCli ? cliList : null, providerDisplayLabel(provider.id, provider.name),
        );
      }
    }));
  } else {
    for (let i = 0; i < configuredProviders.length; i++) {
      const probed = httpSettled[i + 1]?.status === 'fulfilled' ? httpSettled[i + 1].value : null;
      if (Array.isArray(probed) && probed.length) {
        providerModels[i] = probed;
      }
    }
  }

  const combined = [];

  if (defaultProv === 'openai' && Array.isArray(nativeModels) && nativeModels.length) {
    appendItems(combined, nativeModels);
  }

  for (let i = 0; i < configuredProviders.length; i++) {
    const provider = configuredProviders[i];
    const resolved = providerModels[i];
    const local = catalogLists.get(provider.id) || [];
    if (Array.isArray(resolved) && (cliOnly || resolved.length)) {
      appendItems(combined, resolved);
    } else if (local.length) {
      appendItems(combined, local);
    }
  }

  if (defaultProv !== 'openai' && Array.isArray(nativeModels) && nativeModels.length) {
    appendItems(combined, nativeModels);
  }

  for (const models of profileModels) appendItems(combined, models);

  const seen = new Set();
  const deduped = [];
  for (const item of combined) {
    if (!isCliToken(item.id) || !isCliToken(item.model) || seen.has(item.id)) continue;
    seen.add(item.id);
    deduped.push(item);
  }

  let defaultModel = deduped[0]?.id || '';
  let defaultEffort = configEffort || 'high';
  if (defaultProv && defaultMod && deduped.some((x) => x.id === `${defaultProv}/${defaultMod}`)) {
    defaultModel = `${defaultProv}/${defaultMod}`;
  }

  const defObj = deduped.find((x) => x.id === defaultModel) || deduped[0];
  return {
    backend: 'codex',
    models: deduped.map(({ id, name, backend, efforts }) => ({ id, name, backend, efforts })),
    _internalModels: deduped,
    defaultModel,
    defaultEffort: defObj?.efforts?.includes(defaultEffort) ? defaultEffort : defObj?.efforts?.[0] || 'high',
    efforts: defObj?.efforts || metadata.defaultEfforts,
    effortLabels: {},
  };
}

export async function readCodexModelDefaults(catalog, codexHome = CODEX_HOME) {
  let config;
  try {
    config = tomlTopLevel(await fs.readFile(path.join(codexHome, 'config.toml'), 'utf8'));
  } catch (err) {
    if (err?.code !== 'ENOENT') throw err;
    config = '';
  }
  const provider = tomlStringValue(config, 'model_provider') || 'openai';
  const model = tomlStringValue(config, 'model');
  const native = (catalog._internalModels || []).find((item) =>
    item.provider === provider && (!model || item.model === model));
  const defaultModel = model ? `${provider}/${model}` : native?.id || '';
  const defaultEffort = tomlStringValue(config, 'model_reasoning_effort')
    || native?.defaultReasoningEffort || native?.efforts?.[0] || '';
  return { defaultModel, defaultEffort };
}

function formatCodexResetTime(isoStr) {
  if (!isoStr) return '';
  try {
    const d = new Date(isoStr);
    if (Number.isNaN(d.getTime())) return '';
    return d.toLocaleString('zh-CN', {
      timeZone: getTimeZone(),
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      hour12: false,
    });
  } catch {
    return '';
  }
}

function formatOpenAIPlanLabel(planType) {
  const clean = String(planType || '').trim();
  if (!clean) return '';
  return clean.replace(/[_-]+/g, ' ').replace(/\b[a-z]/g, (ch) => ch.toUpperCase());
}

function buildOpenAIWindowBucket(win, { id, fallbackWindow, fallbackLabel, nowMs }) {
  if (!win || typeof win !== 'object') return null;
  const usedPercent = Number(win.used_percent);
  const percent = Number.isFinite(usedPercent)
    ? Math.max(0, Math.min(100, 100 - usedPercent))
    : null;
  const rawWindowSec = Number(win.limit_window_seconds);
  const windowSeconds = Number.isFinite(rawWindowSec) && rawWindowSec > 0 ? rawWindowSec : null;

  let windowKey = fallbackWindow;
  let label = fallbackLabel;
  if (windowSeconds === 7 * 24 * 60 * 60) {
    windowKey = 'weekly';
    label = '周';
  } else if (windowSeconds === 24 * 60 * 60) {
    windowKey = 'daily';
    label = '日';
  } else if (windowSeconds && windowSeconds % 3600 === 0) {
    const hours = windowSeconds / 3600;
    windowKey = `${hours}h`;
    label = `${hours}h`;
  }

  const resetAtSec = Number(win.reset_at);
  const resetAfterSec = Number(win.reset_after_seconds);
  let resetMs = null;
  if (Number.isFinite(resetAtSec) && resetAtSec > 0) {
    resetMs = resetAtSec * 1000;
  } else if (Number.isFinite(resetAfterSec) && resetAfterSec >= 0) {
    resetMs = nowMs + resetAfterSec * 1000;
  }

  const resetIso = resetMs ? new Date(resetMs).toISOString() : '';
  const windowStart = resetMs && windowSeconds
    ? new Date(resetMs - windowSeconds * 1000).toISOString()
    : '';

  return {
    id,
    window: windowKey,
    label,
    percent,
    window_start: windowStart,
    window_seconds: windowSeconds,
    reset_iso: resetIso,
    reset_bj: formatCodexResetTime(resetIso),
  };
}

async function fetchNativeOpenAIUsage({ codexHome, fetchImpl, model, nowMs }) {
  let authData;
  try {
    authData = JSON.parse(await fs.readFile(path.join(codexHome, 'auth.json'), 'utf8'));
  } catch {
    return {
      ok: false,
      backend: 'codex',
      provider: 'openai',
      error: '未找到可用的 OpenAI 订阅凭据，请先登录 Codex CLI',
      groups: [],
    };
  }

  const accessToken = String(authData?.tokens?.access_token || '').trim();
  const accountId = String(authData?.tokens?.account_id || '').trim();
  if (!accessToken) {
    return {
      ok: false,
      backend: 'codex',
      provider: 'openai',
      error: 'OpenAI 订阅凭据缺少 access_token，请重新登录 Codex CLI',
      groups: [],
    };
  }

  const headers = {
    Accept: 'application/json',
    Authorization: `Bearer ${accessToken}`,
    'User-Agent': 'codex-cli/0.180.0',
  };
  if (accountId) headers['chatgpt-account-id'] = accountId;

  const res = await fetchImpl('https://chatgpt.com/backend-api/wham/usage', {
    headers,
    signal: AbortSignal.timeout(12_000),
  });
  if (res.status === 401 || res.status === 403) {
    return {
      ok: false,
      backend: 'codex',
      provider: 'openai',
      error: 'OpenAI 订阅凭据已失效或无权限，请重新登录 Codex CLI',
      groups: [],
    };
  }
  if (!res.ok) {
    throw new Error(`OpenAI 额度接口返回 HTTP ${res.status}`);
  }

  const body = await readBoundedJson(res);
  const rateLimit = body?.rate_limit || {};
  const buckets = [
    buildOpenAIWindowBucket(rateLimit.primary_window, {
      id: 'openai-5h',
      fallbackWindow: '5h',
      fallbackLabel: '5h',
      nowMs,
    }),
    buildOpenAIWindowBucket(rateLimit.secondary_window, {
      id: 'openai-weekly',
      fallbackWindow: 'weekly',
      fallbackLabel: '周',
      nowMs,
    }),
  ].filter(Boolean);

  const planType = String(body?.plan_type || '').trim();
  const planLabel = formatOpenAIPlanLabel(planType);
  const shortName = planLabel ? `OpenAI ${planLabel}` : 'OpenAI';

  return {
    ok: buckets.length > 0,
    backend: 'codex',
    provider: 'openai',
    model,
    plan_name: planType || 'openai',
    fetched_at: new Date(nowMs).toISOString(),
    stale: false,
    error: buckets.length ? undefined : '未解析到 OpenAI 订阅额度信息',
    groups: buckets.length
      ? [{ name: shortName, short_name: shortName, buckets }]
      : [],
  };
}

export async function fetchCodexUsage(options = {}) {
  const codexHome = options.codexHome || CODEX_HOME;
  const fetchImpl = options.fetchImpl || globalThis.fetch;
  const env = options.env || process.env;
  const nowMs = Number.isFinite(options.nowMs) ? options.nowMs : Date.now();
  const envExtras = options.envExtras ?? await loadCodexEnvExtras();
  const configPath = path.join(codexHome, 'config.toml');
  let configText = '';
  try {
    configText = await fs.readFile(configPath, 'utf8');
  } catch {
    return { ok: false, backend: 'codex', error: '未找到 ~/.codex/config.toml' };
  }

  const topLevelText = tomlTopLevel(configText);
  const provider = tomlStringValue(topLevelText, 'model_provider') || 'openai';
  const model = tomlStringValue(topLevelText, 'model');

  if (provider === 'openai') {
    return fetchNativeOpenAIUsage({ codexHome, fetchImpl, model, nowMs });
  }

  const section = provider ? tomlProviderSection(configText, provider) : '';
  const baseUrl = tomlStringValue(section, 'base_url');
  const envKey = tomlStringValue(section, 'env_key');

  if (!provider || !baseUrl || !envKey) {
    return { ok: false, backend: 'codex', error: 'Codex provider 额度配置不完整' };
  }
  const apiKey = (env?.[envKey] || envExtras?.[envKey] || '').trim();
  if (!apiKey) {
    return { ok: false, backend: 'codex', error: `${envKey} 未配置，无法读取额度` };
  }

  let usageUrl;
  try {
    usageUrl = new URL(baseUrl);
  } catch {
    return { ok: false, backend: 'codex', error: '额度接口地址无效' };
  }
  if (usageUrl.username || usageUrl.password || usageUrl.search || usageUrl.hash ||
      (usageUrl.protocol !== 'https:' && !(usageUrl.protocol === 'http:' && isLoopbackHost(usageUrl.hostname)))) {
    return { ok: false, backend: 'codex', error: '额度接口需要 HTTPS 或本机 HTTP 地址' };
  }
  usageUrl.pathname = usageUrl.pathname.replace(/\/$/, '') + '/usage';
  const res = await fetchImpl(usageUrl.href, {
    redirect: 'error',
    headers: {
      Accept: 'application/json',
      Authorization: `Bearer ${apiKey}`,
      'User-Agent': 'one-ui-quota-monitor',
    },
    signal: AbortSignal.timeout(12_000),
  });
  if (!res.ok) {
    throw new Error(`额度接口返回 HTTP ${res.status}`);
  }
  const body = await readBoundedJson(res);
  if (!body || typeof body !== 'object') throw new Error('额度接口返回内容无效或超过上限');
  if (body.isValid === false) {
    return { ok: false, backend: 'codex', error: 'Codex 额度账户不可用或 Key 已失效' };
  }

  const sub = body.subscription || {};
  const num = (v) => (typeof v === 'number' && Number.isFinite(v) ? v : null);
  const dailyLimit = num(sub.daily_limit_usd);
  const dailyUsed = num(sub.daily_usage_usd);
  const weeklyLimit = num(sub.weekly_limit_usd);
  const weeklyUsed = num(sub.weekly_usage_usd);
  const dailyWindowStart = typeof sub.daily_window_start === 'string' && sub.daily_window_start
    ? sub.daily_window_start
    : new Date(dayStartMsInTimeZone(getBillingTimeZone(), 0)).toISOString();
  const weeklyWindowStart = typeof sub.weekly_window_start === 'string'
    ? sub.weekly_window_start
    : null;

  return {
    ok: true,
    backend: 'codex',
    provider,
    model,
    plan_name: typeof body.planName === 'string' ? body.planName : provider,
    unit: typeof body.unit === 'string' ? body.unit : 'USD',
    fetched_at: new Date(nowMs).toISOString(),
    stale: false,
    daily: {
      limit: dailyLimit,
      used: dailyUsed,
      remaining: dailyLimit !== null && dailyUsed !== null ? Math.max(0, dailyLimit - dailyUsed) : null,
      window_start: dailyWindowStart,
      window_seconds: 24 * 60 * 60,
    },
    weekly: {
      limit: weeklyLimit,
      used: weeklyUsed,
      remaining: weeklyLimit !== null && weeklyUsed !== null ? Math.max(0, weeklyLimit - weeklyUsed) : null,
      window_start: weeklyWindowStart,
      window_seconds: 7 * 24 * 60 * 60,
    },
  };
}

function emptyCodexTurnUsage() {
  return {
    input_tokens: 0,
    cached_input_tokens: 0,
    cache_write_input_tokens: 0,
    output_tokens: 0,
    reasoning_output_tokens: 0,
    total_tokens: 0,
    usage_scope: 'turn',
    usage_source: 'codex.last_token_usage',
    _count: 0,
    _lastSignature: '',
  };
}

function readCodexLastTokenUsage(ev) {
  const info = ev?.type === 'event_msg' && ev?.payload?.type === 'token_count'
    ? ev.payload.info
    : ev?.type === 'token_count'
      ? ev.info
      : null;
  const raw = info?.last_token_usage;
  if (!raw || typeof raw !== 'object') return null;
  const keys = ['input_tokens', 'cached_input_tokens', 'cache_write_input_tokens', 'output_tokens', 'reasoning_output_tokens', 'total_tokens'];
  const values = {};
  let found = false;
  for (const key of keys) {
    const n = Number(raw[key]);
    if (Number.isFinite(n) && n >= 0) {
      values[key] = n;
      found = true;
    }
  }
  return found ? values : null;
}

function addCodexLastTokenUsage(acc, raw) {
  if (!acc || !raw) return;
  const signature = [
    raw.input_tokens,
    raw.cached_input_tokens,
    raw.cache_write_input_tokens,
    raw.output_tokens,
    raw.reasoning_output_tokens,
    raw.total_tokens,
  ].join(':');
  // Codex can repeat the same token_count snapshot around a turn boundary.
  if (signature === acc._lastSignature) return;
  acc._lastSignature = signature;
  acc._count++;
  for (const key of ['input_tokens', 'cached_input_tokens', 'cache_write_input_tokens', 'output_tokens', 'reasoning_output_tokens', 'total_tokens']) {
    if (Number.isFinite(raw[key])) acc[key] += raw[key];
  }
}

function finalizeCodexTurnUsage(acc) {
  if (!acc || acc._count <= 0) return null;
  const { _count, _lastSignature, ...usage } = acc;
  return usage;
}

function isFork(session) {
  return Boolean(session.codexForkMessageId && session.cliSessionId);
}

async function buildCommand({ session, model, effort, text, attachments = [], cwd }) {
  const codexFork = isFork(session);
  const envExtras = await loadCodexEnvExtras();
  const rawModel = model || session.model ? sanitizeCliToken(model || session.model, '') : '';
  const { provider, model: modelSlug } = splitCodexModel(rawModel);
  const [profile] = provider ? await readCodexProfiles(CODEX_HOME, provider) : [];
  const safeEffort = sanitizeCliToken(effort || session.effort || profile?.settings.model_reasoning_effort || 'high', 'high');
  const imageAtts = attachments.filter((a) => a.is_image);
  const otherAtts = attachments.filter((a) => !a.is_image);
  const fullPrompt = appendAttachmentNotes(text, otherAtts);
  validatePromptArgument(fullPrompt);
  const hasThread = Boolean(session.cliSessionId);
  const cmdArgs = hasThread ? ['exec', codexFork ? 'fork' : 'resume'] : ['exec'];
  cmdArgs.push(
    '--json',
    '--skip-git-repo-check',
    '--dangerously-bypass-approvals-and-sandbox',
  );
  if (!session.codexInheritRoute) cmdArgs.push('--effort', safeEffort);
  if (profile) {
    cmdArgs.unshift('--profile', profile.id);
    if (modelSlug) cmdArgs.push('-m', modelSlug);
  } else if (provider) {
    cmdArgs.push('--web-search', codexWebSearchMode(provider), '-c', `model_provider=${provider}`);
    if (modelSlug) cmdArgs.push('-c', `model=${modelSlug}`, '-m', modelSlug);
  } else if (modelSlug) {
    cmdArgs.push('-m', modelSlug);
  }
  if (!hasThread) {
    cmdArgs.push('-C', cwd);
  }
  for (const img of imageAtts) {
    cmdArgs.push('-i', img.path);
  }
  // Terminate CLI option parsing so prompts starting with '-' are never parsed as flags.
  if (hasThread) {
    cmdArgs.push('--', sanitizeCliToken(session.cliSessionId), fullPrompt);
  } else {
    cmdArgs.push('--', fullPrompt);
  }
  const statusLabel = codexFork ? 'Codex 正在创建跨服务商分支…' : 'Codex 正在执行…';
  return { cmdArgs, envExtras, statusLabel };
}

function formatToolStep({ type, item }) {
  if (!item || (type !== 'item.started' && type !== 'item.completed')) return null;
  const done = type === 'item.completed';
  const key = item.id ? `codex:${item.id}` : undefined;
  const options = { key, state: done ? 'DONE' : 'ACTIVE' };
  let step;
  if (item.type === 'command_execution') {
    if (done) {
      const output = item.aggregated_output || '';
      options.output = Number.isFinite(Number(item.exit_code))
        ? `Command exited with code ${item.exit_code}.\nCommand output:\n${output}` : output;
    }
    step = formatGenericToolStep('command_execution', { command: item.command || '' }, options);
  } else if (item.type === 'mcp_tool_call') {
    if (done && item.result) options.output = typeof item.result === 'string' ? item.result : JSON.stringify(item.result);
    step = formatGenericToolStep('call_mcp_tool', {
      ServerName: item.server || '', ToolName: item.tool || item.name || 'tool', Arguments: item.arguments,
    }, options);
  } else if (done && item.type === 'file_change' && Array.isArray(item.changes)) {
    const paths = item.changes.map((change) => shortenDisplayPath(change.path)).filter(Boolean).slice(0, 4).join(', ');
    return { step: { key, kind: 'tool', title: '修改文件', detail: paths, status: 'done' } };
  } else {
    return null;
  }
  return { step, statusLabel: done ? 'Codex 正在思考…' : step.statusLabel };
}

function parseEvent(ev, { run, bindCliSessionId, turn }) {
  const lastTokenUsage = readCodexLastTokenUsage(ev);
  if (lastTokenUsage) addCodexLastTokenUsage(turn.tokens, lastTokenUsage);
  if (ev.type === 'thread.started' && ev.thread_id) {
    bindCliSessionId(ev.thread_id);
  } else if (ev.type === 'item.started') {
    if (ev.item?.type === 'reasoning') return { statusLabel: 'Codex 正在思考…' };
    return formatToolStep(ev);
  } else if (ev.type === 'item.completed' && ev.item && typeof ev.item === 'object') {
    const item = ev.item;
    if (item.type === 'agent_message' && typeof item.text === 'string' && item.text) {
      const chunk = run.text ? `\n\n${item.text}` : item.text;
      run.appendDelta(chunk);
    } else if (item.type === 'error' && item.severity !== 'warning') {
      turn.error = String(item.message || 'Codex 返回错误');
    } else {
      return formatToolStep(ev);
    }
  } else if (ev.type === 'turn.completed') {
    turn.completed = true;
    // This field is cumulative on some Codex CLI builds. Prefer the
    // per-call last_token_usage snapshots accumulated above.
    turn.usage = ev.usage;
  } else if (ev.type === 'error' || ev.type === 'turn.failed') {
    turn.error = String(ev.error?.message || ev.message || 'Codex 执行失败');
  }
}

function finalizeTurn({ turn, session, run, cliSessionId, error }) {
  turn.usage = finalizeCodexTurnUsage(turn.tokens) || turn.usage;
  if (isFork(session) && !run.cancelled && !error && cliSessionId === session.cliSessionId) {
    return 'Codex 未返回已完成的新分支，已保留原线程和模型。';
  }
  if (error && /already has an active writer|thread-store conflict/i.test(error)) {
    return '该 Codex 会话正被本机其他客户端（如 codex-ui / Telegram Bot / 终端）占用写锁，Codex 不允许同时写入同一会话。请等待对方完成或点击「新建对话」继续。';
  }
  return error;
}

function bindSession(stored, { session, cliSessionId }) {
  if (isFork(session)) {
    stored.codexBranchIds = [...new Set([...(stored.codexBranchIds || []), session.cliSessionId, cliSessionId])];
  } else if (cliSessionId) {
    stored.cliSessionId = cliSessionId;
  }
}

function commitSession(stored, { session, cliSessionId, turn, success, model, effort }) {
  if (!session.cliSessionId) {
    bindSession(stored, { session, cliSessionId });
    if (success && turn.completed) rememberCodexRoute(stored, cliSessionId, model || session.model, turn);
    return;
  }
  if (stored.cliSessionId !== session.cliSessionId) throw new Error('Codex 线程已变更，未覆盖当前绑定');
  if (isFork(session) && cliSessionId !== session.cliSessionId) bindSession(stored, { session, cliSessionId });
  if (!success || !turn.completed) return;
  if (isFork(session)) {
    stored.cliSessionId = cliSessionId;
    delete stored.nativeSync;
    const prompt = stored.messages.find((message) => message.id === session.codexForkMessageId);
    if (prompt) delete prompt.localOnly;
  }
  if (model) stored.model = model;
  if (effort) stored.effort = effort;
  rememberCodexRoute(stored, cliSessionId, model || session.model, turn);
}

function rememberCodexRoute(stored, threadId, model, turn) {
  const provider = turn.modelProvider || splitCodexModel(model).provider;
  if (threadId && provider) stored.codexRoute = { threadId, provider };
}

const runCodexAppServerTurn = createAppServerRunner({
  formatToolStep,
  addCodexLastTokenUsage,
  finalizeCodexTurnUsage,
  loadCodexEnvExtras,
  readProfileModelConfig,
  splitCodexModel,
  isFork,
});

export default {
  metadata,
  fetchModels: fetchCodexModels,
  readModelDefaults: readCodexModelDefaults,
  fetchUsage: fetchCodexUsage,
  buildCommand,
  createTurn: () => ({ tokens: emptyCodexTurnUsage(), completed: false }),
  parseEvent,
  parseStderr: (line) => !/^Reading additional input from stdin\./i.test(line),
  formatToolStep,
  finalizeTurn,
  bindSession,
  commitSession,
  get runTurn() {
    return getCodexTransport() === 'app-server' ? runCodexAppServerTurn : null;
  },
};
