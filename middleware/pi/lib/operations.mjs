import { getDriver, checkBackendHealth, getRunTurn, resolveBinary } from './backends/index.mjs';
import { cleanExecutionError } from './redaction.mjs';
const agent = 'pi';
const driver = getDriver(agent);
async function operation({ method, data }) {
  const models = () => data.catalog ?? driver.fetchModels({});
  switch (method) {
    case 'health': return checkBackendHealth(agent);
    case 'binary': return resolveBinary(agent);
    case 'models': {
      const catalog = await driver.fetchModels({refresh:data?.refresh===true});
      return catalog;
    }
    case 'prepare': return {};
    case 'remove': return driver.removeSession(data);
    default: throw new Error('未支持的操作');
  }
}
export async function respond(request) {
  try { return JSON.stringify({ ok:true, value: await operation(request) }); }
  catch (e) {
    return JSON.stringify({ ok:false, status:e.status || 503, code:e.code, error:cleanExecutionError(e.message) });
  }
}
let input = '';
process.stdin.setEncoding('utf8');
for await (const chunk of process.stdin) {
  input += chunk;
  if (input.length > 16 * 1024 * 1024) process.exit(2);
}
process.stdout.write(await respond(JSON.parse(input)));
