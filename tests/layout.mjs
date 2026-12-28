import fs from 'node:fs/promises';
import path from 'node:path';
export async function layout(dir) {
  for(const name of ['backend','middleware','package.json']){
    await fs.cp(new URL('../'+name,import.meta.url),path.join(dir,name),{recursive:true,verbatimSymlinks:true});
  }
  await fs.mkdir(path.join(dir,'data'),{recursive:true});
  for(const name of ['lib','bin','server.mjs']) await fs.symlink('backend/'+name,path.join(dir,name));
}
import {spawn} from 'node:child_process';
import {once} from 'node:events';
import {setTimeout as wait} from 'node:timers/promises';
import {pathToFileURL} from 'node:url';
export async function withAgent(dir,env,agent,fn) {
  if (!agent) return fn();
  const child=spawn(process.execPath,['middleware/'+agent+'/lib/run_worker.mjs'],{cwd:dir,env,stdio:'inherit'});
  const {exchange}=await import(pathToFileURL(path.join(dir,'backend/lib/backends/index.mjs')));
  try {
    for(let i=0;i<120;i++){
      if (child.exitCode!==null)throw Error('middleware exited '+child.exitCode);
      if ((await exchange(agent,{action:'rpc',method:'binary'},1000).catch(()=>'' )).includes('"ok":true'))return await fn();
      await wait(30);
    }
    throw Error('middleware startup timeout');
  } finally {
    if(child.exitCode===null && !child.signalCode){const done=once(child,'exit');child.kill();await done;}
  }
}
