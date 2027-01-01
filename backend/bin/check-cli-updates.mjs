import { execFile } from 'node:child_process';
import { mkdir, mkdtemp, rename, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { cliUpdatesFile, parseCliVersion, readCliUpdateReport } from '../lib/cli_updates.mjs';

const exec = promisify(execFile);
const arch = { x64: 'amd64', arm64: 'arm64' }[process.arch];
const agyManifest = process.env.ONE_UI_AGY_UPDATE_MANIFEST_BASE_URL;
const reportDir = fileURLToPath(new URL('.', cliUpdatesFile));

async function fetchVersion(url, field = 'version') {
  const response = await fetch(url, {
    headers: { Accept: 'application/json' },
    signal: AbortSignal.timeout(10_000),
  });
  if (!response.ok) throw new Error(`HTTP ${response.status}`);
  return (await response.json())[field];
}

async function binaryVersion(binary, workspace, prefix) {
  const { stdout } = await exec(binary, ['--version'], {
    cwd: workspace,
    env: {
      HOME: workspace,
      XDG_CONFIG_HOME: join(workspace, 'config'),
      XDG_CACHE_HOME: join(workspace, 'cache'),
      XDG_DATA_HOME: join(workspace, 'data'),
      XDG_STATE_HOME: join(workspace, 'state'),
      PATH: process.env.PATH || ['/usr/bin', '/bin'].join(delimiter),
      LANG: 'C.UTF-8',
    },
    timeout: 8_000,
    maxBuffer: 16 * 1024,
  });
  const version = stdout.trim();
  return prefix && version.startsWith(prefix) ? version.slice(prefix.length) : version;
}

async function check(read, id, label, { stable = false } = {}) {
  try {
    const version = parseCliVersion(await read());
    if (!version || (stable && version.prerelease)) throw new Error('unexpected version');
    return version.text;
  } catch (err) {
    const reason = err.code || err.cause?.code || err.name;
    console.warn(`[cli-updates] ${id}: ${label} unavailable (${reason})`);
    return null;
  }
}

async function main() {
  await mkdir(reportDir, { recursive: true, mode: 0o700 });
  const previous = await readCliUpdateReport();
  const workspace = await mkdtemp(join(tmpdir(), 'oneui-cli-updates-'));
  const pending = await mkdtemp(join(reportDir, '.cli-updates-'));
  try {
    const sources = {
      agy: [() => binaryVersion(process.env.AGY_BIN || 'agy', workspace),
        () => agyManifest ? fetchVersion(`${agyManifest.replace(/\/+$/, '')}/manifests/linux_${arch}.json`) : null],
      codex: [() => binaryVersion(process.env.CODEX_BIN || 'codex', workspace, 'codex-cli '), () => fetchVersion('https://registry.npmjs.org/@openai%2fcodex/latest')],
      opencode: [() => binaryVersion(process.env.OC_BIN || 'opencode', workspace, 'opencode v'),
        () => fetchVersion('https://api.github.com/repos/anomalyco/opencode/releases/latest', 'tag_name')],
    };
    const results = await Promise.all(Object.entries(sources).map(async ([id, [readLocal, readRemote]]) => {
      const [installed, remote] = await Promise.all([
        check(readLocal, id, 'installed version'),
        check(readRemote, id, 'release source', { stable: true }),
      ]);
      return { id, installed, remote, latest: remote ?? previous[id]?.latest ?? null };
    }));
    const report = Object.fromEntries(results.map(({ id, installed, latest }) => [id, { installed, latest }]));
    const file = join(pending, 'report.json');
    await writeFile(file, JSON.stringify(report) + '\n', { mode: 0o600 });
    await rename(file, cliUpdatesFile);
    for (const { id, installed, remote, latest } of results) {
      console.log(`[cli-updates] ${id}: installed=${installed ?? 'unknown'} latest=${latest ?? 'unknown'}${!remote && latest ? ' (cached)' : ''}`);
    }
    if (results.every(({ installed, remote }) => !installed || !remote)) process.exitCode = 1;
  } finally {
    await Promise.all([workspace, pending].map(dir => rm(dir, { recursive: true, force: true })));
  }
}

await main();
