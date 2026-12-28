import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createServer } from 'node:net';
import { setTimeout as sleep } from 'node:timers/promises';

const fixture = `#!/usr/bin/env node
import fs from 'node:fs';
const text = process.argv.at(-1);
fs.appendFileSync('deliveries', text.split('\\n')[0] + '\\n');
const emit = event => console.log(JSON.stringify(event));
emit({ type: 'text', text:'start' });
if (text.startsWith('wait')) await new Promise(r=>setTimeout(r, 1900));
if (text==='fail') process.exit(1);
emit({type:'result',text:'answer'});
`;

for (const mode of ['detached']) test('server queue without a browser: '+mode, { timeout: 45000 }, async t => {
  const cwd = await fs.mkdtemp(path.join(os.tmpdir(),'oneui-queue-'));
  const home = path.join(cwd,'home');
  await fs.mkdir(path.join(cwd,'data'));
  await fs.mkdir(home);
  for (const f of ['backend','middleware','package.json']) {
    await fs.cp(new URL('../'+f,import.meta.url),path.join(cwd,f),{recursive:true,verbatimSymlinks:true});
  }
  // The test layout is private to this API process and its fake drivers.
  const operations = path.join(cwd, 'middleware/hermes/lib/operations.mjs');
  await fs.writeFile(operations, (await fs.readFile(operations, 'utf8')).replace(
    "case 'prepare': {", `case 'prepare': {
      if (data.text === 'slow-prepare') {
        const fs = await import('node:fs/promises');
        await fs.writeFile('prepare-entered', '');
        for (let i = 0; i < 500; i++) {
          if (await fs.stat('prepare-release').catch(() => null)) break;
          await new Promise(resolve => setTimeout(resolve, 10));
        }
      }`));
  const driver = path.join(cwd, 'middleware/hermes/lib/backends/hermes.mjs');
  await fs.writeFile(driver, (await fs.readFile(driver, 'utf8')).replace(
    'async function buildCommand(context) {',
    `async function buildCommand(context) {
      if (context.run && context.text === 'fail-worker-setup') throw new Error('fixture initialization failed');`));
  const cli=path.join(cwd,'bot.mjs');
  await fs.writeFile(cli,fixture,{mode:0o700});
  const listener=createServer();
  listener.listen(0,'127.0.0.1');
  await once(listener,'listening');
  const {port}=listener.address();
  await new Promise(r=>listener.close(r));
  const base='http://127.0.0.1:'+port+'/api/hermes/sessions';
  let child;
  async function start() {
    child=spawn(process.execPath,['backend/server.mjs'],{cwd,env:{
      PATH:path.dirname(process.execPath)+':/usr/bin:/bin',HOME:home,TZ:'Asia/Shanghai',
      ONE_UI_HOST:'127.0.0.1',ONE_UI_PORT:String(port),ONE_UI_RUN_MODE:mode,
      ONE_UI_WORKER_LAUNCHER:'spawn',ONE_UI_WORKSPACE:cwd,ONE_UI_CODEX_ENV_FILE:'',
      ONE_UI_TITLE_ENV_FILES:'',HERMES_BIN:cli,AGY_BIN:'/bin/false',CODEX_BIN:'/bin/false',
    },stdio:['ignore','pipe','inherit']});
    await new Promise((resolve,reject)=>{
      child.stdout.on('data',s=>{if(s.toString().includes('listening on'))resolve()});
      child.once('exit',code=>reject(new Error('could not start: '+code)));
    });
  }
  async function stop(){
    if(child?.exitCode===null && !child.signalCode) {
      const exited=once(child,'exit');child.kill('SIGTERM');await exited;
    }
  }
  t.after(async()=>{await stop();await fs.rm(cwd,{recursive:true,force:true})});
  await start();
  async function req(url,body,method=body?'POST':'GET',status=200){
    const r=await fetch(base+url,{method,headers:{'Content-Type':'application/json','X-Requested-With':'one-ui'},body:body?JSON.stringify(body):undefined});
    const result=await r.json();
    assert.equal(r.status,status,JSON.stringify(result));
    return result;
  }
  const create=async()=>'/'+(await req('',{title:'queue test'},'POST',201)).session.id;
  const add=(id,rawText)=>({action:'add',id:'queue_id_'+id,rawText});
  const log=async()=> (await fs.readFile(path.join(cwd,'deliveries'),'utf8').catch(()=>'' )).trim().split('\n');
  const until=async fn=>{for(let i=0;i<120;i++){if(await fn())return; await sleep(80)}assert.fail('timeout: '+JSON.stringify(await log()))};
  const s=await create(), q=s+'/queue';
  await req(s+'/messages',{text:'wait-first',clientMessageId:'first_msg'},'POST',202);
  await until(async()=> (await log())[0]==='wait-first');
  await Promise.all([req(q,add(1,'alpha-test')),req(q,add(1,'alpha-test'))]);
  const two=await req(q,add(2,'beta'));
  assert.equal(two.items.length,2);
  assert.equal((await fs.readFile(path.join(cwd,'data/queue/messages.db'))).includes('alpha-test'),false);
  const edit={id:'queue_id_2',version:1,action:'edit'};
  await req(q,edit);
  await req(q,edit,'POST',409);
  await req(q,{...edit,version:2,action:'save-edit',rawText:'bravo'});
  await req(q,add(3,'cancelled'));
  await req(q,{action:'remove',id:'queue_id_3',version:1});
  await req(q,add(3,'cancelled'));
  if(mode==='detached'){await stop();await start()}
  // Read the fixture's log only. No UI, SSE connection, API polling or client dispatch.
  await until(async()=> (await log()).length>=3);
  assert.deepEqual(await log(),['wait-first','alpha-test','bravo']);
  await until(async()=>!(await req(s)).session.running);
  assert.equal((await req(q,add(1,'alpha-test'))).items.length,0);
  assert.equal((await req(s)).messages.filter(m=>m.role==='user').length,3);
  await req(s+'/messages',{text:'wait-stop'},'POST',202);
  await until(async()=> (await log()).includes('wait-stop'));
  await req(q,add(4,'after-stop'));
  await req(s+'/stop',{});
  await until(async()=>!(await req(s)).session.running);
  assert.ok((await req(q)).paused);
  assert.equal((await req(s+'/messages',{text:'replayed',clientMessageId:'first_msg'},'POST',202)).replayed,true);
  await req(s+'/messages',{text:'must not bypass',clientMessageId:'no_bypass'},'POST',409);
  assert.equal((await log()).includes('must not bypass'),false);
  await req(q,{action:'send',id:'queue_id_4',version:1});
  await until(async()=> (await log()).includes('after-stop') && !(await req(s)).session.running);
  await req(s+'/messages',{text:'fail'},'POST',202);
  await req(q,add(5,'after-error'));
  await until(async()=>Boolean((await req(q)).paused));
  assert.equal((await log()).includes('after-error'),false);
  await req(s,null,'DELETE');
  assert.deepEqual((await req(q)).items,[]);

  const preflight = await create();
  const sending = req(preflight+'/messages', { text: 'slow-prepare', clientMessageId: 'abort-me' }, 'POST', 409);
  void sending.catch(() => {});
  await until(async () => Boolean(await fs.stat(path.join(cwd, 'prepare-entered')).catch(() => null)));
  const stopped = await req(preflight + '/stop', {});
  assert.equal(stopped.stopped, true);
  await fs.writeFile(path.join(cwd, 'prepare-release'), '');
  await sending;
  assert.equal((await log()).includes('slow-prepare'), false);

  const setup = await create();
  const { runId } = await req(setup + '/messages', { text: 'fail-worker-setup' }, 'POST', 202);
  const runDir = path.join(cwd, 'data/runs', runId);
  const snapshot = async () => JSON.parse(await fs.readFile(path.join(runDir, 'state.json'), 'utf8'));
  await until(async () => ['error', 'done'].includes((await snapshot()).status));
  const state = await snapshot();
  assert.equal(state.status, 'error');
  assert.match(state.error, /fixture initialization failed/);
  const events = (await fs.readFile(path.join(runDir, 'events.jsonl'), 'utf8')).trim().split('\n').map(JSON.parse);
  assert.deepEqual(events.slice(-2).map(event => event.type), ['error', 'done']);
  assert.equal((await req(setup)).messages.at(-1).status, 'error');
});
