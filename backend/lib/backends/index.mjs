// API-side protocol clients. No middleware modules are loaded in this process.
import net from 'node:net';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { RunnerError } from './common.mjs';

export const BACKENDS = Object.freeze({
  agy:{ id:'agy', label:'AGY', resident:true },
  codex:{ id:'codex', label:'Codex', resident:true },
  hermes:{ id:'hermes', label:'Hermes' },
  pi:{ id:'pi', label:'Pi', resident:true },
  opencode:{ id:'opencode', label:'OpenCode', resident:true, transport:'http' },
});
function metadata(agent) {
  if (!Object.hasOwn(BACKENDS,agent)) throw new RunnerError(400,'INVALID_BACKEND','未知智能体');
  return BACKENDS[agent];
}
export function executable(agent, name='run_worker') {
  metadata(agent);
  return fileURLToPath(new URL('../../../middleware/'+agent+'/lib/'+name+'.mjs', import.meta.url));
}
export function exchange(agent, message, timeout=45000) {
  const resident = metadata(agent).resident;
  const payload = JSON.stringify(message)+'\n';
  if (Buffer.byteLength(payload)>16*1024*1024) throw new RunnerError(413,'TOO_LARGE','请求过大');
  return new Promise((resolve,reject) => {
    const child = resident ? null : spawn(process.execPath, [executable(agent,'operations')],
      { detached: true, stdio: ['pipe','pipe','ignore'] });
    const input = child?.stdin ?? net.createConnection(fileURLToPath(
      new URL('../../../data/'+agent+'-worker/worker.sock', import.meta.url)));
    const output = child?.stdout ?? input;
    let finished = false;
    let deadline;
    const fail = () => {
      if (finished) return;
      finished = true;
      clearTimeout(deadline);
      input.destroy();
      if (child) {
        output.destroy();
        if (child.pid) {
          try { process.kill(-child.pid, 'SIGKILL'); } catch {}
        }
      }
      reject(new RunnerError(503,agent.toUpperCase()+'_UNAVAILABLE',metadata(agent).label+' 中间件不可用'));
    };
    let response = '';
    child?.once('error',fail);
    input.once('error',fail);
    output.setEncoding('utf8');
    output.on('data',chunk => {
      response += chunk;
      if (response.length>16*1024*1024) fail();
    });
    output.once('error', fail);
    output.once('end', () => {
      if (finished) return;
      if (!response) return fail();
      finished = true;
      clearTimeout(deadline);
      resolve(response);
    });
    output.once('close', fail);
    deadline = setTimeout(fail, timeout);
    if (resident) input.once('connect', () => input.write(payload));
    else input.end(payload);
  });
}
export async function rpc(agent,method,data={}) {
  const timeout = method === 'health' ? 6000 : method === 'compact' ? 130_000 : 45000;
  const reply = await exchange(agent,{ action:'rpc', method, data },timeout);
  let result;
  try { result = JSON.parse(reply); } catch {}
  if (!result?.ok) throw new RunnerError(result?.status || 503, result?.code || 'ADAPTER_ERROR',
    result?.error || metadata(agent).label+' 中间件响应异常');
  return result.value;
}
export function getDriver(id) {
  return { metadata:metadata(id),
    readModelDefaults: ['agy','codex'].includes(id) ? data=>rpc(id,'defaults',data) : undefined,
    fetchModels: options => rpc(id,'models',options),
    fetchUsage: ['agy','codex'].includes(id) ? () => rpc(id,'usage') : undefined,
    removeSession: id==='pi' ? sid => rpc(id,'remove',sid) : undefined,
    validateSelection: id==='opencode' ? async ({getModels,session,...data}) =>
      rpc(id,'validate',{ ...data, session:{model:session.model, effort:session.effort,
        cliSessionId:session.cliSessionId, messages:session.messages.map(({role,status})=>({role,status}))},
        catalog:await getModels() }) : undefined,
  };
}
export const resolveBinary = agent => rpc(agent,'binary');
export async function checkBackendHealth(id) {
  try { return await rpc(id,'health'); }
  catch(err) { return { id,label:metadata(id).label,stream:'sse',ok:false,error:err.message }; }
}
