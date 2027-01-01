import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { getDriver, checkBackendHealth, resolveBinary } from './backends/index.mjs';
import { cleanExecutionError } from './redaction.mjs';

const agent = 'pi';
const driver = getDriver(agent);

async function operation({ method, data }) {
  switch (method) {
    case 'health': return checkBackendHealth(agent);
    case 'binary': return resolveBinary(agent);
    case 'models': return driver.fetchModels({ refresh: data?.refresh === true });
    case 'prepare': return {};
    case 'remove': return driver.removeSession(data);
    case 'compact': return driver.compactSession(data?.sid, data);
    case 'stats': return driver.getSessionStats(data?.sid);
    case 'commands': return driver.getCommands();
    case 'export_html': return driver.exportHtml(data?.sid, data?.outputPath);
    default: throw new Error('未支持的操作');
  }
}

export async function respond(request) {
  try { return JSON.stringify({ ok: true, value: await operation(request) }); }
  catch (e) {
    return JSON.stringify({ ok: false, status: e.status || 503, code: e.code, error: cleanExecutionError(e.message) });
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  let input = '';
  process.stdin.setEncoding('utf8');
  for await (const chunk of process.stdin) {
    input += chunk;
    if (input.length > 16 * 1024 * 1024) process.exit(2);
  }
  process.stdout.write(await respond(JSON.parse(input)));
}
