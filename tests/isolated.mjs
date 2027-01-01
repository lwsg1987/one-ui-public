import fs from 'node:fs';
import { spawn, execFileSync } from 'node:child_process';
import { once } from 'node:events';
import { setTimeout as sleep } from 'node:timers/promises';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
if (process.cwd()!=='/app'||process.env.HOME!=='/home/test') throw new Error('run via isolate');
const residentAgents=['codex','agy','opencode','pi'];
const agents=[...residentAgents,'hermes'];
const runningCount=agents.length*3;
const firstBatchCount=agents.length*4;
const models=['mock/demo-model-plus','demo-model-1','mock/test','fixture/plain','default'];
const efforts=['high','low','default','off','default'];
const fixture=a=>'/app/tests/fixtures/'+a+'.mjs';
const run='/run/opencode-bridge';
fs.mkdirSync(run);
fs.writeFileSync(run+'/opencode.json',JSON.stringify({provider:{mock:{options:{baseURL:'http://127.0.0.1:1'},npm:'mock',models:{test:{name:'test',variants:{},limit:{output:100},modalities:{input:['text']}}}}}}));
fs.writeFileSync(run+'/mock.key','mock');
const env={...process.env,ONE_UI_AGY_TRANSPORT:'acp',AGY_BIN:fixture('agy'),CODEX_BIN:fixture('resident_fake'),HERMES_BIN:fixture('hermes'),PI_BIN:fixture('pi'),OC_BIN:fixture('opencode'),STATE_DIRECTORY:'/tmp',ONE_UI_CODEX_ENV_FILE:'',ONE_UI_TITLE_API_BASE:'http://127.0.0.1:1'};
const procs={};
const root='/tmp/pkg';
fs.mkdirSync(root);
for(const folder of ['backend','frontend','ingress','middleware','deploy','package.json'])
  fs.cpSync(folder,root+'/'+folder,{recursive:true,verbatimSymlinks:true});
fs.mkdirSync(root+'/data');
fs.symlinkSync('/app/config',root+'/config');
process.chdir(root);
const systemd=process.argv.includes('--transient');
if(systemd){
  // Simulate the launcher only. No bus, host systemd or service units are accessible here.
  fs.mkdirSync('/tmp/tools');
  fs.copyFileSync('/app/tests/fixtures/transient.mjs','/tmp/tools/systemd-run');
  fs.writeFileSync('/tmp/tools/systemctl','#!/bin/sh\nexit 3\n',{mode:0o700});
  Object.assign(env,{PATH:'/tmp/tools:'+env.PATH,ONE_UI_WORKER_LAUNCHER:'systemd',ONE_UI_NO_SYSTEMD:'0'});
}
const start=a=>procs[a]=spawn(process.execPath,[agents.includes(a)?'middleware/'+a+'/lib/run_worker.mjs':a+'/server.mjs'],{env,stdio:'inherit',detached:true});
const stop=async a=>{
  const p=procs[a]; if(!p||p.exitCode!==null||p.signalCode)return;
  const closed=once(p,'exit');p.kill();
  await Promise.race([closed,sleep(4500,null,{ref:false}).then(()=>{throw Error('stop timeout '+a)})]);
};
async function until(check,label,ms=15000) {
  let result;
  for(const end=Date.now()+ms;Date.now()<end;){
    result=await check(); if(result)return result;await sleep(100);
  }
  throw Error('timeout '+label);
}
const base='http://127.0.0.1:8215';
async function api(path,body,method=body?'POST':'GET') {
  const r=await fetch(base+'/api/'+path,{method,headers:{'X-Requested-With':'one-ui','Content-Type':'application/json'},body:body?JSON.stringify(body):undefined,signal:AbortSignal.timeout(20000)});
  const value=await r.json();
  if(!r.ok)throw Error(path+': '+r.status+' '+JSON.stringify(value));
  return value;
}
const ready=()=>until(()=>api('preferences').catch(()=>false),'web');
const runs=()=>fs.readdirSync('data/runs').flatMap(id=>{
  try{return [JSON.parse(fs.readFileSync('data/runs/'+id+'/state.json'))]}catch{return []}
});
function dump(){console.log(runs().map(s=>[s.backend,s.status,s.error?.slice(0,150),s.lastSeq]));}
async function create(a){
  const i=agents.indexOf(a);
  const settings={model:models[i],effort:efforts[i]};
  const {session}=await api(a+'/sessions',settings);
  return {a,sid:session.id,key:a+'/sessions/'+session.id,settings};
}
async function send(x,text){
  return api(x.key+'/messages',{...x.settings,text,clientMessageId:randomUUID()});
}
try{
  for(const a of ['frontend','backend','ingress',...residentAgents])start(a);
  await ready();
  await until(()=>fs.existsSync(run+'/http.token'),'bridge');
  for(const a of residentAgents)execFileSync(process.execPath,['deploy/ready.mjs',a],{env,timeout:12000});
  const health=await api('health');
  console.log('health',health.backends.map(x=>[x.id,x.ok,x.error]));
  assert.ok(health.backends.every(x=>x.ok));
  const changes={'oneui:settings':'{"theme":"mint"}','oneui:composerDrafts:v1:agy:fixture':'{"text":"draft-secret"}'};
  await api('preferences',{changes},'PATCH');
  assert.deepEqual(await api('preferences'),changes);
  const chats=[];
  for(const a of agents) {
    const list=await Promise.all([1,2,3,4].map(()=>create(a)));
    const results=await Promise.all(list.map(x=>send(x,'hold')));
    console.log(a,results.map(x=>x.queued?'queued':x.accepted?'accepted':'error'));
    assert.equal(results.filter(x=>x.queued).length,1);
    chats.push(...list);
  }
  await until(()=>runs().length===runningCount&&runs().every(x=>x.status==='running'&&x.lastSeq>0),'active jobs');
  const before=runs().map(x=>x.workerPid);
  for(const a of agents){
    const jobs=runs().filter(row=>row.backend===a);
    assert.equal(jobs.length,3);
    assert.equal(new Set(jobs.map(row=>row.workerPid)).size,procs[a]?1:3);
    assert.ok(jobs.every(row=>row.launchMode===(procs[a]?a+'-resident':systemd?'systemd':'spawn')));
  }
  for(const a of ['frontend','backend']) {
    const sse=await fetch(base+'/api/'+chats.find(c=>runs().some(t=>t.sid===c.sid)).key+'/events');
    assert.equal(sse.status,200);
    const stream=sse.body.getReader();
    assert.ok(!(await stream.read()).done);
    await stop(a);
    if (a==='frontend') {
      assert.equal((await fetch(base)).status,502);
      assert.deepEqual(await api('preferences'),changes);
      assert.equal((await api('tasks')).tasks.length,runningCount);
      assert.equal((await fetch('http://127.0.0.1:18216/')).status,404);
    } else {
      assert.equal((await fetch(base)).status,200);
      assert.equal((await fetch('http://127.0.0.1:18217/api/health')).status,404);
    }
    await stream.cancel().catch(()=>{});
    start(a);await ready();
    await until(async()=> (await fetch(base)).ok, 'static page');
    assert.deepEqual(await api('preferences'),changes);
    assert.deepEqual(runs().map(x=>x.workerPid),before);
    assert.equal(runs().filter(x=>x.status==='running').length,runningCount);
    console.log(a,'restart ok');
  }
  fs.writeFileSync('/tmp/release','ok');
  await until(()=>runs().length===firstBatchCount && runs().every(s=>s.status==='done'),'all completed',20000);
  for (const x of chats) {
    const {messages}=await api(x.key);
    assert.deepEqual(messages.map(m=>m.role),['user','assistant']);
    assert.equal((await api(x.key+'/queue')).items.length,0);
  }
  console.log(`${firstBatchCount} tasks delivered exactly once`);
  fs.unlinkSync('/tmp/release');
  const siblings=await Promise.all(agents.map(a=>create(a)));
  await Promise.all(siblings.map(x=>send(x,'hold')));
  await until(()=>runs().filter(x=>x.status==='running'&&x.lastSeq>0).length===agents.length,'active siblings');
  for(const a of residentAgents) {
    const peers=runs().filter(x=>x.backend!==a && x.status==='running');
    await stop(a);
    start(a);
    await until(async()=> (await api('health')).backends.find(x=>x.id===a).ok,'restart '+a);
    for(const p of peers)assert.ok(runs().some(x=>x.runId===p.runId&&x.workerPid===p.workerPid&&x.status==='running'));
    console.log(a,'restart isolated');
  }
  fs.writeFileSync('/tmp/release','ok');
  await until(()=>runs().filter(x=>x.status==='done').length===firstBatchCount+1,'Hermes survived');
  for(const a of residentAgents)await send(await create(a),'go');
  await until(()=>runs().filter(x=>x.status==='done').length===firstBatchCount+agents.length,'new resident jobs');
  // A broken adapter cannot bring down the API or another agent on a cold start.
  for(const a of agents){
    if(procs[a])await stop(a);
    const module='middleware/'+a+'/lib/backends/'+a+'.mjs';
    const original=fs.readFileSync(module);
    fs.writeFileSync(module,'invalid fixture syntax [');
    await stop('backend');start('backend');await ready();
    const state=await api('health');
    assert.equal(state.backends.find(row=>row.id===a).ok,false);
    const others=agents.filter(b=>b!==a);
    const prior=runs().length;
    const priorDone=runs().filter(x=>x.status==='done').length;
    for(const b of others)assert.equal((await send(await create(b),'go')).accepted,true);
    await until(()=>{const current=runs();return current.length===prior+others.length&&current.filter(x=>x.status==='done').length===priorDone+others.length;},'siblings after '+a);
    fs.writeFileSync(module,original);
    if(procs[a])start(a);
    await until(async()=> (await api('health')).backends.every(x=>x.ok),'restore '+a);
    console.log(a,'unavailable: all '+others.length+' siblings completed');
  }
  console.log('PASS',systemd?'transient launcher simulation':'spawn');
} catch(e){dump();throw e;}
finally{await Promise.allSettled(Object.keys(procs).map(stop));}
