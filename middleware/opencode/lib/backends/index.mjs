import opencode from './opencode.mjs';
import { findBinary, RunnerError } from './common.mjs';

function bindSession(stored, { cliSessionId }) {
  if (cliSessionId) stored.cliSessionId = cliSessionId;
}

const drivers = new Map([opencode].map((driver) => [
  driver.metadata.id,
  { bindSession, commitSession: bindSession, ...driver },
]));

export const BACKENDS = Object.fromEntries([...drivers].map(([id, driver]) => [id, driver.metadata]));

export function getDriver(id) {
  const driver = drivers.get(id);
  if (!driver) throw new RunnerError(400, 'INVALID_BACKEND', `未知后端：${id}`);
  return driver;
}

export function resolveBinary(backendId) {
  const metadata = drivers.get(backendId)?.metadata;
  return metadata?.transport === 'http' ? null : findBinary(metadata);
}

export async function checkBackendHealth(backendId) {
  const driver = getDriver(backendId);
  if (driver.checkHealth) return driver.checkHealth();
  const { metadata } = driver;
  const started = Date.now();
  const bin = resolveBinary(backendId);
  if (!bin) {
    return {
      id: metadata.id,
      label: metadata.label,
      stream: 'sse',
      ok: false,
      error: `本机未检测到 ${metadata.label} CLI（${metadata.cmdName}）`,
      latencyMs: Date.now() - started,
    };
  }
  return {
    id: metadata.id,
    label: metadata.label,
    stream: 'sse',
    ok: true,
    bin,
    latencyMs: Date.now() - started,
  };
}

export function getRunTurn(driver, context) {
  return driver.getRunTurn ? driver.getRunTurn(context) : driver.runTurn;
}
