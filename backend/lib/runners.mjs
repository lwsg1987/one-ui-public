import { WORKSPACE_DIR, RunnerError } from './backends/common.mjs';
import { BACKENDS, getDriver, rpc, resolveBinary } from './backends/index.mjs';

export { BACKENDS, WORKSPACE_DIR, RunnerError, resolveBinary };
export { checkBackendHealth } from './backends/index.mjs';
export { sanitizeCliToken } from './backends/common.mjs';
export { splitCodexModel } from './utils.mjs';
export const checkCodexThreadLock = id => rpc('codex','lock',id);
export const PER_AGENT_LIMIT = 3;

const modelsCache = new Map();
const modelsInflight = new Map();

function refreshModelsInBackground(backendId, force = false) {
  const existing = modelsInflight.get(backendId);
  if (existing && (!force || existing.force)) return existing.promise;

  const start = async () => {
    const prev = modelsCache.get(backendId);
    try {
      const data = await getDriver(backendId).fetchModels({ refresh: Boolean(force) });
      modelsCache.set(backendId, { data, expiresAt: Date.now() + 5 * 60_000 });
      return data;
    } catch (err) {
      if (!force && prev?.data) {
        // Back off 15s on background refresh error to avoid retry storms
        modelsCache.set(backendId, { data: prev.data, expiresAt: Date.now() + 15_000 });
        return prev.data;
      }
      throw err;
    }
  };

  const entry = { force: Boolean(force), promise: null };
  const req = (existing ? existing.promise.catch(() => {}).then(start) : start()).finally(() => {
    if (modelsInflight.get(backendId) === entry) {
      modelsInflight.delete(backendId);
    }
  });
  entry.promise = req;
  modelsInflight.set(backendId, entry);
  return req;
}

export async function fetchNativeModels(backendId, force = false) {
  const now = Date.now();
  const hit = modelsCache.get(backendId);
  if (!force && hit) {
    if (hit.expiresAt > now) {
      return hit.data;
    }
    void refreshModelsInBackground(backendId, false).catch(() => {});
    return hit.data;
  }

  return refreshModelsInBackground(backendId, Boolean(force));
}

/* ==================== Native Usage / Quota ==================== */
const usageCache = new Map();
const usageInflight = new Map();

function refreshUsageInBackground(backendId) {
  const existing = usageInflight.get(backendId);
  if (existing) return existing;
  const req = (async () => {
    const hit = usageCache.get(backendId);
    try {
      const result = await getDriver(backendId).fetchUsage();
      const lastGood = result.ok ? result : hit?.lastGood || null;
      usageCache.set(backendId, { result, lastGood, expiresAt: Date.now() + 60_000 });
      return result;
    } catch (err) {
      const msg = err?.message || '读取额度失败';
      const fallback = hit?.lastGood
        ? { ...hit.lastGood, stale: true, error: msg }
        : { ok: false, backend: backendId, error: msg, groups: [] };
      usageCache.set(backendId, {
        result: fallback,
        lastGood: hit?.lastGood || null,
        expiresAt: Date.now() + 15_000,
      });
      return fallback;
    }
  })().finally(() => {
    if (usageInflight.get(backendId) === req) {
      usageInflight.delete(backendId);
    }
  });
  usageInflight.set(backendId, req);
  return req;
}

export async function fetchNativeUsage(backendId, force = false) {
  const driver = getDriver(backendId);
  if (!driver.fetchUsage) {
    return {
      ok: false,
      backend: backendId,
      unsupported: true,
      error: `${driver.metadata.label} 暂未提供统一额度接口`,
      groups: [],
    };
  }

  const now = Date.now();
  const hit = usageCache.get(backendId);
  if (!force && hit) {
    if (hit.expiresAt > now) {
      return hit.result;
    }
    void refreshUsageInBackground(backendId).catch(() => {});
    return hit.result?.ok ? hit.result : (hit.lastGood ? { ...hit.lastGood, stale: true } : hit.result);
  }

  return refreshUsageInBackground(backendId);
}

// Read-only view of the run registry. The API never executes turns.
const runSettledListeners = new Set();
const deletedRunCliIdListeners = new Set();
let externalRunInspector = null;

export function registerExternalRunInspector(inspector) {
  externalRunInspector = inspector || null;
}

export function onRunSettled(listener) {
  if (typeof listener === 'function') runSettledListeners.add(listener);
  return () => runSettledListeners.delete(listener);
}

export function onDeletedRunCliId(listener) {
  if (typeof listener === 'function') deletedRunCliIdListeners.add(listener);
  return () => deletedRunCliIdListeners.delete(listener);
}

export function notifyRunSettled(backend, sid) {
  for (const fn of runSettledListeners) {
    try {
      fn(backend, sid);
    } catch {}
  }
}

export function notifyDeletedRunCliId(backend, cid) {
  if (!cid) return;
  for (const fn of deletedRunCliIdListeners) {
    try {
      fn(backend, cid);
    } catch {}
  }
}

export function isSessionRunning(backend, sid) {
  return Boolean(externalRunInspector?.isSessionRunning(backend,sid));
}
export function getActiveCliSessionIds(backend) {
  return externalRunInspector?.getActiveCliSessionIds(backend) ?? new Set();
}
export function getPendingNewRuns(backend) {
  return externalRunInspector?.getPendingNewRuns(backend) ?? [];
}
export function listActiveTasks() {
  return (externalRunInspector?.listActiveTasks() ?? []).sort((a,b)=>String(b.updatedAt).localeCompare(String(a.updatedAt)));
}
