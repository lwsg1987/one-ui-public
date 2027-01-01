import { readFile } from 'node:fs/promises';

export const cliUpdatesFile = new URL('../data/cli-updates.json', import.meta.url);
const engines = ['agy', 'codex', 'opencode'];
const versionPattern = /^v?(\d{1,9})\.(\d{1,9})\.(\d{1,9})(-[\w.-]+)?(?:\+[\w.-]+)?$/;

export function parseCliVersion(value) {
  const match = typeof value === 'string' && versionPattern.exec(value.trim());
  if (!match) return null;
  const numbers = match.slice(1, 4).map(Number);
  const prerelease = match[4] || '';
  return { text: numbers.join('.') + prerelease, numbers, prerelease };
}

export async function readCliUpdateReport() {
  try {
    return JSON.parse(await readFile(cliUpdatesFile, 'utf8')) ?? {};
  } catch (err) {
    if (err.code === 'ENOENT') return {};
    throw err;
  }
}

export async function getCliUpdates() {
  const report = await readCliUpdateReport();
  const updates = [];
  for (const id of engines) {
    const installed = parseCliVersion(report[id]?.installed);
    const latest = parseCliVersion(report[id]?.latest);
    if (!installed || !latest || latest.prerelease) continue;
    const firstDifference = latest.numbers.findIndex((value, i) => value !== installed.numbers[i]);
    const newer = firstDifference < 0 ? Boolean(installed.prerelease)
      : latest.numbers[firstDifference] > installed.numbers[firstDifference];
    if (newer) updates.push({ id, installed: installed.text, latest: latest.text });
  }
  return updates;
}
