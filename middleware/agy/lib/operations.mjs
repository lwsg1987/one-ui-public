import { getAgyTransport } from './backends/agy_acp.mjs';
import { resolveAgySelection } from './backends/agy.mjs';
import { getDriver, checkBackendHealth, getRunTurn, resolveBinary } from './backends/index.mjs';
import { cleanExecutionError } from './redaction.mjs';
const agent = 'agy';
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
    case 'defaults': return driver.readModelDefaults(data);
    case 'usage': return driver.fetchUsage?.();
    case 'prepare': {
      if (getRunTurn(driver, { session:data.session })) return {};
      const context = { ...data, getModels: models };
      const built = await driver.buildCommand(context);
      await driver.prepareRun?.(context, built);
      return { prepared: Boolean(driver.prepareRun) };
    }
    case 'select': return resolveAgySelection({ ...data, getModels:models });
    case 'transport': return getAgyTransport(data);
    default: throw new Error('未支持的操作');
  }
}
export async function respond(request) {
  try { return JSON.stringify({ ok:true, value: await operation(request) }); }
  catch (e) {
    return JSON.stringify({ ok:false, status:e.status || 503, code:e.code, error:cleanExecutionError(e.message) });
  }
}
