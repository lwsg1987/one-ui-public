import { layout } from './layout.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { setTimeout as sleep } from 'node:timers/promises';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { BACKENDS } from '../backend/lib/backends/index.mjs';
test('resident set is fixed and independent of the former global mode',()=>{
  assert.deepEqual(Object.keys(BACKENDS).filter(k=>BACKENDS[k].resident),['agy','codex','pi','opencode']);
});

async function waitFor(read, predicate, message) {
  let last;
  for (let i=0;i<300;i++) {
    last = await read();
    if (predicate(last)) return last;
    await sleep(25);
  }
  throw new Error(message + ' ' + JSON.stringify(last));
}

async function fixture(t, setup) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'resident-'));
  const bin = path.join(dir, 'mock.mjs');
  const home = path.join(dir,'home');
  const overrides = { HOME:home, CODEX_HOME:path.join(home,'.codex'), ONE_UI_WORKSPACE:dir,
    ONE_UI_CODEX_RESIDENT:'1', ONE_UI_CODEX_TRANSPORT:'app-server', ONE_UI_RUN_MODE:'detached',
    ONE_UI_WORKER_LAUNCHER:'spawn', ONE_UI_MAX_RUNS:'6', CODEX_BIN:bin, ONE_UI_TITLE_API_BASE:'http://127.0.0.1:1',
    ONE_UI_CONFIG:path.join(dir,'unused.json'), ONE_UI_CODEX_ENV_FILE:'' };
  const old = {...process.env};
  Object.assign(process.env, overrides);
  const children = [];
  let registry;
  t.after(async () => {
    registry?.shutdownRunRegistryWatchers();
    for (const child of children) {
      if (child.exitCode == null && !child.signalCode) {
        const exit = once(child,'exit');
        child.kill();
        await exit;
      }
    }
    for (const key of Object.keys(overrides)) {
      if (old[key] === undefined) delete process.env[key];
      else process.env[key] = old[key];
    }
    await fs.rm(dir,{recursive:true,force:true});
  });
  await fs.writeFile(overrides.ONE_UI_CONFIG, JSON.stringify({autoTitleEnabled:false}));
  await fs.mkdir(overrides.CODEX_HOME, {recursive:true});
  await layout(dir);
  if (setup) await setup(dir,bin);
  else await fs.copyFile(new URL('fixtures/resident_fake.mjs',import.meta.url),bin);
  await fs.chmod(bin,0o700);
  const launch = () => {
    const child = spawn(process.execPath,['middleware/codex/lib/run_worker.mjs'], {
      cwd:dir,env:{
        ...overrides,PATH:path.dirname(process.execPath)+':/usr/bin:/bin',TZ:'Asia/Shanghai',
        GIT_ALLOW_PROTOCOL:'file', HTTPS_PROXY:'http://127.0.0.1:1', HTTP_PROXY:'http://127.0.0.1:1',
        NO_PROXY:'localhost,127.0.0.1',
      },
      stdio:['ignore','ignore','pipe'],
    });
    child.logs = '';
    child.stderr.on('data',chunk=>{child.logs+=chunk;});
    children.push(child);
    return child;
  };
  const load = name => import(path.join(dir,'lib',name+'.mjs'));
  const {createStoredSession,readStoredSession} = await load('store');
  const {readRunState} = await load('run_store');
  const {exchange} = await load('backends/index');
  const residentRequest = message=>exchange('codex',message);
  const api = await load('adapters');
  registry = await load('run_registry');
  await registry.initRunRegistry();
  const worker = launch();
  await waitFor(async()=>{
    if(worker.exitCode != null) throw new Error(worker.logs);
    return residentRequest({action:'owner',threadId:'unknown'}).catch(()=>null);
  },x=>x==='external','worker unavailable');
  const create = async (extra={}) => (await createStoredSession('codex',{model:'mock/demo-model-plus',...extra})).id;
  const send = async (id,text,extra={}) => (await api.sendMessage('codex',id,{text,...extra})).runId;
  const state = (id,status) => waitFor(()=>readRunState(id),s=>s?.status===status,'expected '+status);
  const question = id=>waitFor(()=>readRunState(id),s=>s?.questions?.length,'missing question');
  const stored = id=>readStoredSession('codex',id);
  const answer = (id,text)=>api.respondToQuestion('codex',id,{questionId:'q1',values:{p:[text]},text});
  const finish = id=>api.steerSession('codex',id,{text:'finish'});
  const logs = async ()=>(await fs.readFile(path.join(dir,'rpc.log'),'utf8')).trim().split('\n').map(JSON.parse);
  return {dir,worker,launch,registry,create,send,state,question,stored,answer,finish,api,logs,readRunState,residentRequest};
}

test('shared worker isolates IDs, cancellation, RPC answers, resume, forks and shutdown', async t => {
  const f = await fixture(t);
  const duplicate = f.launch();
  assert.equal((await once(duplicate,'exit'))[0],1);
  const [a,b,c] = await Promise.all([f.create(),f.create(),f.create()]);
  const ids = await Promise.all([a,b,c].map((sid,i)=>f.send(sid,'ask-'+i)));
  const runs = await Promise.all(ids.map(f.question));
  assert.equal(new Set(runs.map(s=>s.cliSessionId)).size,3);
  for (const run of runs) {
    assert.equal(run.launchMode,'codex-resident');
    assert.equal(run.workerPid,f.worker.pid);
    assert.equal(run.cliPid,null);
  }
  await assert.rejects(f.send(a,'busy'),{status:409});
  f.registry.shutdownRunRegistryWatchers();
  await f.registry.initRunRegistry();
  assert.equal(f.registry.getDetachedActiveRun('codex',b).state.workerPid,f.worker.pid);
  assert.equal((await f.api.stopSession('codex',a)).stopped,true);
  await f.state(ids[0],'cancelled');
  assert.equal((await f.readRunState(ids[1])).status,'running');
  await Promise.all([f.answer(b,'ask-1'),f.answer(c,'ask-2')]);
  await Promise.all([f.finish(b),f.finish(c)]);
  await Promise.all(ids.slice(1).map(id=>f.state(id,'done')));
  assert.equal((await f.stored(b)).messages.at(-1).content,'ask-1');
  assert.equal((await f.stored(c)).messages.at(-1).content,'ask-2');
  const thread = runs[1].cliSessionId;
  const resumed = await f.state(await f.send(b,'next'),'done');
  assert.equal(resumed.cliSessionId,thread);
  await assert.rejects(f.send(b,'switch',{model:'other/model'}),{status:409});
  const fork = await f.state(await f.send(b,'switch',{model:'other/model',codexSwitch:thread+':mock:other'}),'done');
  assert.notEqual(fork.cliSessionId,thread);
  const logs = await f.logs();
  assert.equal(new Set(logs.map(l=>l.pid)).size,1);
  for (const method of ['initialize','thread/resume','thread/fork','turn/interrupt']) {
    assert.equal(logs.filter(l=>l.method===method).length,1,method);
  }
  assert.equal(logs.find(l=>l.method==='turn/interrupt').threadId,runs[0].cliSessionId);
  const current = await f.send(c,'ask-again');
  await f.question(current);
  const end = once(f.worker,'exit');
  f.worker.kill();
  assert.equal((await end)[0],0);
  await f.state(current,'cancelled');
  await assert.rejects(f.send(c,'offline'),/启动独立任务进程失败|常驻|中间件不可用/);
  assert.equal((await f.stored(c)).messages.some(m=>m.content==='offline'),false);
});

test('shared CLI loss fails in-flight runs once and reinitializes on next send', async t=>{
  const f = await fixture(t);
  const a = await f.create(), b = await f.create();
  const inflight = await f.send(a,'ask-a');
  await f.question(inflight);
  const trigger = await f.send(b,'crash');
  await Promise.all([inflight,trigger].map(id=>f.state(id,'error')));
  await f.state(await f.send(await f.create(),'fresh'),'done');
  const log = await f.logs();
  assert.equal(new Set(log.map(l=>l.pid)).size,2);
  assert.equal(log.filter(l=>l.method==='turn/start').length,3);
  assert.equal((await f.stored(a)).messages.length,2);
});

test('unconfirmed interrupt drains after sibling finishes and cannot kill shared worker', async t=>{
  const f = await fixture(t);
  const a = await f.create(), b = await f.create();
  const sibling = await f.send(a,'ask-a');
  await f.question(sibling);
  const stuck = await f.send(b,'stuck');
  await waitFor(()=>f.logs(),log=>log.filter(l=>l.method==='turn/start').length===2,'stuck not started');
  await f.api.stopSession('codex',b);
  assert.match((await f.state(stuck,'error')).error,/未确认中断/);
  await sleep(1100);
  await f.answer(a,'ask-a');
  await f.finish(a);
  await f.state(sibling,'done');
  assert.equal(f.worker.exitCode,null);
});

// Opt in with an absolute path to Codex. Uses a fresh HOME, no credentials,
// and a loopback-only Responses fixture. No model provider account is needed.
test('native Codex: overlapping turns, warm resume, writer lock and interrupt', {
  skip: !process.env.ONE_UI_TEST_CODEX_BIN,
}, async t => {
  const http = await import('node:http');
  const native = process.env.ONE_UI_TEST_CODEX_BIN;
  assert.match(native,/^\/[a-zA-Z0-9_./-]+$/);
  const received = [];
  const upstream = http.createServer(async (req,res)=>{
    if (req.method!=='POST' || !req.url.endsWith('/responses')) {
      res.writeHead(404).end();
      return;
    }
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const body = JSON.parse(Buffer.concat(chunks));
    const input = JSON.stringify(body.input);
    const marker = [...input.matchAll(/test-marker-[abc]/g)].at(-1)?.[0];
    received.push({marker,first:input.includes('test-marker-a'),second:input.includes('test-marker-b')});
    const id = 'resp_' + received.length;
    res.writeHead(200,{'Content-Type':'text/event-stream','Cache-Control':'no-cache'});
    const event = (type,params)=>res.write('event: '+type+'\ndata: '+JSON.stringify({type,...params})+'\n\n');
    event('response.created',{response:{id,status:'in_progress'}});
    if (marker==='test-marker-b') return;
    await sleep(120);
    const item = {id:'msg_'+id,type:'message',role:'assistant',content:[{type:'output_text',text:'result '+marker}]};
    event('response.output_item.added',{output_index:0,item:{...item,content:[]}});
    event('response.output_text.delta',{output_index:0,content_index:0,item_id:item.id,delta:item.content[0].text});
    event('response.output_item.done',{output_index:0,item});
    event('response.completed',{response:{id,status:'completed',output:[item],
      usage:{input_tokens:10,output_tokens:4,total_tokens:14}}});
    res.end();
  });
  upstream.listen(0,'127.0.0.1');
  await once(upstream,'listening');
  t.after(()=>{upstream.closeAllConnections();upstream.close();});
  const base = 'http://127.0.0.1:' + upstream.address().port + '/v1';
  const f = await fixture(t,async (dir,bin)=>{
    const config = 'model_providers.mock={name="mock",base_url="'+base+'",wire_api="responses",request_max_retries=0,stream_max_retries=0}';
    await fs.writeFile(bin,[
      '#!/bin/sh',
      'echo $$ >> starts',
      'exec '+native+' "$@" -c \'model_provider="mock"\' -c \''+config+'\'',
    ].join('\n'));
  });
  const [a,b] = await Promise.all([f.create(),f.create()]);
  const firstB = await f.send(b,'test-marker-b');
  await waitFor(()=>received,x=>x.some(r=>r.second),'missing first B request');
  const firstA = await f.send(a,'test-marker-a');
  const done = await f.state(firstA,'done');
  assert.equal((await f.readRunState(firstB)).status,'running');
  assert.equal((await f.stored(a)).messages.at(-1).content,'result test-marker-a');
  const threadId = done.cliSessionId;
  const {checkCodexThreadLock} = await import(path.join(f.dir,'middleware/codex/lib/backends/codex.mjs'));
  assert.equal((await checkCodexThreadLock(threadId)).locked,true);
  assert.equal(await f.residentRequest({action:'owner',threadId}),'idle');
  const nextA = await f.send(a,'test-marker-c');
  assert.equal((await f.state(nextA,'done')).cliSessionId,threadId);
  await f.api.stopSession('codex',b);
  await f.state(firstB,'cancelled');
  assert.equal((await f.stored(a)).messages.at(-1).content,'result test-marker-c');
  assert.deepEqual(received.map(r=>[r.marker,r.first,r.second]),[
    ['test-marker-b',false,true],['test-marker-a',true,false],['test-marker-c',true,false],
  ]);
  assert.equal((await fs.readFile(path.join(f.dir,'starts'),'utf8')).trim().split('\n').length,1);
  const end = once(f.worker,'exit');
  f.worker.kill();
  assert.equal((await end)[0],0);
  assert.equal((await checkCodexThreadLock(threadId)).locked,false);
});

test('external lock rejects a send before dispatch and preserves the old session', {
  skip:process.platform!=='linux',
},async t=>{
  const f = await fixture(t);
  const threadId = 'external-test-thread';
  const lockDir = path.join(f.dir,'home/.codex/thread-writer-locks');
  await fs.mkdir(lockDir,{recursive:true});
  const holder = spawn('flock',[path.join(lockDir,threadId+'.lock'),'/bin/sh','-c','echo ready; read line']);
  try {
    await once(holder.stdout,'data');
    const sid = await f.create({cliSessionId:threadId});
    await assert.rejects(f.send(sid,'locked'),err=>err.status===409 && /其他客户端/.test(err.message));
    assert.equal((await f.stored(sid)).messages.length,0);
    assert.equal((await f.logs()).some(r=>r.method==='turn/start'),false);
  } finally {
    const exit = once(holder,'exit');
    holder.stdin.end('\n');
    await exit;
  }
});

test('worker crash is reconciled, stale socket is reclaimed, and prior sends are not replayed',async t=>{
  const f = await fixture(t);
  const sid = await f.create();
  const run = await f.send(sid,'ask-a');
  await f.question(run);
  const end = once(f.worker,'exit');
  f.worker.kill('SIGKILL');
  await end;
  await f.registry.reconcileRuns();
  await f.state(run,'error');
  const next = f.launch();
  await waitFor(()=>f.residentRequest({action:'owner',threadId:'unknown'}).catch(()=>null),
    r=>r==='external','replacement unavailable');
  const done = await f.state(await f.send(sid,'recovered'),'done');
  assert.equal(done.workerPid,next.pid);
  assert.equal((await f.logs()).filter(l=>l.method==='turn/start').length,2);
});

test('three concurrent sessions reuse both processes across three rounds and enforce the run limit', async t => {
  const f = await fixture(t);
  const ids = await Promise.all(Array.from({length:3}, () => f.create()));
  let threads;
  for (let round = 0; round < 3; round++) {
    const prompt = i => 'ask-' + round + '-' + i;
    const runs = await Promise.all(ids.map((sid,i) => f.send(sid,prompt(i))));
    const active = await Promise.all(runs.map(f.question));
    const current = active.map(s => s.cliSessionId);
    if (round === 0) {
      threads = current;
      assert.equal(new Set(threads).size,3);
      const overflow = await f.create();
      await assert.rejects(f.send(overflow,'overflow'), {status:429});
    } else {
      assert.deepEqual(current,threads);
    }
    assert.ok(active.every(s => s.workerPid === f.worker.pid));
    await Promise.all(ids.map((sid,i) => f.answer(sid,prompt(i))));
    await Promise.all(ids.map(f.finish));
    await Promise.all(runs.map(id => f.state(id,'done')));
    for (const [i,sid] of ids.entries()) {
      assert.equal((await f.stored(sid)).messages.at(-1).content,prompt(i));
    }
  }
  const log = await f.logs();
  assert.equal(new Set(log.map(e => e.pid)).size,1);
  assert.equal(log.filter(e => e.method === 'initialize').length,1);
  assert.equal(log.filter(e => e.method === 'turn/start').length,9);
  assert.equal(log.filter(e => e.method === 'thread/resume').length,6);
});

test('resident only exposes answerable questions and preserves the original RPC ID', async t => {
  const f = await fixture(t);
  const sid = await f.create();
  const id = await f.send(sid, 'ask-limits');
  const start = await waitFor(() => f.readRunState(id), state => state?.questions?.length === 24, 'missing visible groups');
  assert.equal(start.questions[0].id, 'q1');
  const rejected = await waitFor(
    async () => (await fs.readFile(path.join(f.dir, 'rejected-questions'), 'utf8').catch(() => '')).trim().split('\n'),
    ids => ids.length === 3, 'duplicate or over-limit requests were not rejected',
  );
  assert.equal(new Set(rejected).size, 3);
  await f.answer(sid, 'ask-limits');
  await f.finish(sid);
  const terminal = await f.state(id, 'done');
  assert.equal(terminal.questions[0].status, 'answered');
});

test('resident: async answer survives an acknowledgement and completion in the same read', async t => {
  const f = await fixture(t);
  const sid = await f.create();
  const id = await f.send(sid, 'async-choice');
  await f.question(id);
  await f.api.steerSession('codex', sid, { questionId: 'choice', text: 'yes' });
  const terminal = await f.state(id, 'done');
  assert.equal(terminal.questions[0].status, 'answered');
  const stored = (await f.stored(sid)).messages.at(-1);
  assert.equal(stored.questions[0].status, 'answered');
  assert.equal(stored.questions[0].answer.text, 'yes');
});

test('resident: resuming the same thread waits for unsubscribe without blocking other threads', async t => {
  const f = await fixture(t);
  const sid = await f.create();
  const first = await f.state(await f.send(sid, 'slow-release'), 'done');
  const second = await f.send(sid, 'reuse');
  const other = await f.send(await f.create(), 'other');
  await f.state(other, 'done');
  const result = await waitFor(() => f.readRunState(second), s => s?.finishedAt, 'resume stalled');
  assert.equal(result.status, 'done', result.error);
  assert.equal(result.cliSessionId, first.cliSessionId);
});

test('resident: thread closure does not retire healthy sessions or refuse new ones', async t => {
  const f = await fixture(t);
  const sid = await f.create();
  const live = await f.send(sid, 'ask-live');
  await f.question(live);
  await f.state(await f.send(await f.create(), 'close-one'), 'error');
  const id = await f.send(await f.create(), 'new');
  const result = await waitFor(() => f.readRunState(id), s => s?.finishedAt, 'new send stalled');
  assert.equal(result.status, 'done', result.error);
  await f.answer(sid, 'ask-live');
  await f.finish(sid);
  await f.state(live, 'done');
  assert.equal(new Set((await f.logs()).map(x => x.pid)).size, 1);
});

test('resident: cancel during turn/start waits for the right turn ID', async t => {
  const f = await fixture(t);
  const sid = await f.create();
  const id = await f.send(sid, 'late-start');
  await waitFor(f.logs, log => log.some(x => x.method === 'turn/start'), 'not started');
  await f.api.stopSession('codex', sid);
  const result = await f.state(id, 'cancelled');
  const interrupts = (await f.logs()).filter(x => x.method === 'turn/interrupt');
  assert.deepEqual(interrupts.map(x => x.threadId), [result.cliSessionId]);
});

test('resident: oversized UTF-8 delta fails only the affected turn', async t => {
  const f = await fixture(t);
  const sid = await f.create();
  const live = await f.send(sid, 'ask-live');
  await f.question(live);
  const id = await f.send(await f.create(), 'oversize');
  const result = await waitFor(() => f.readRunState(id), s => s?.finishedAt, 'oversize event stalled');
  assert.equal(result.status, 'error');
  assert.match(result.error, /4MB/);
  await f.answer(sid, 'ask-live');
  await f.finish(sid);
  await f.state(live, 'done');
});

test('resident: burst deltas retain exact text and event order with bounded log writes', async t => {
  const f = await fixture(t);
  const sid = await f.create();
  const started = performance.now();
  const id = await f.send(sid, 'burst');
  const result = await f.state(id, 'done');
  const elapsed = Math.round(performance.now() - started);
  const log = await fs.readFile(path.join(f.dir,'data','runs',id,'events.jsonl'),'utf8');
  const events = log.trim().split('\n').map(JSON.parse);
  const deltas = events.filter(e => e.type === 'delta');
  const expected = 'burst' + Array.from({length:2000}, (_,i) => i + '界').join('');
  assert.equal(deltas.map(e => e.text).join(''), expected);
  assert.equal((await f.stored(sid)).messages.at(-1).content, expected);
  assert.equal(events.at(-1).type, 'done');
  assert.equal(events.length, result.lastSeq);
  assert.ok(events.every((e,i) => e.seq === i + 1));
  t.diagnostic(JSON.stringify({ elapsed, bytes: Buffer.byteLength(log), deltas: deltas.length }));
  assert.ok(deltas.length < 100);
});

test('resident: immediate follow-up rechecks disk when the registry missed a watch event', async t => {
  const f = await fixture(t);
  const sid = await f.create();
  const run = await f.send(sid, 'ask-stale');
  await f.question(run);
  const entry = f.registry.getDetachedActiveRun('codex',sid);
  entry.watcher?.close();
  clearInterval(entry.poller);
  await waitFor(() => entry.pumping, busy => !busy, 'watcher still updating');
  const { sendLiveCommand } = await import(path.join(f.dir,'lib/live_control.mjs'));
  assert.equal(await sendLiveCommand(run, {
    action: 'respond_request', questionId: 'q1', text: 'ask-stale', values: {p:['ask-stale']},
  }), true);
  assert.equal(await sendLiveCommand(run, {action:'steer', text:'finish'}), true);
  await f.state(run, 'done');
  assert.equal(f.registry.isDetachedSessionRunning('codex',sid), true);
  await f.state(await f.send(sid, 'next'), 'done');
  assert.equal((await f.stored(sid)).messages.at(-1).content, 'next');
});

test('resident: an idle control connection cannot delay the terminal commit', async t => {
  const f = await fixture(t);
  const sid = await f.create();
  const id = await f.send(sid, 'ask-idle');
  await f.question(id);
  const { createConnection } = await import('node:net');
  const socket = createConnection(path.join(f.dir,'data/runs',id,'control.sock'));
  socket.on('error', () => {});
  try {
    await once(socket,'connect');
    await f.answer(sid,'ask-idle');
    await f.finish(sid);
    await f.state(id,'done');
  } finally {
    socket.destroy();
  }
});

test('resident: cancelling a waiter leaves shared initialization intact', { timeout: 2000 }, async () => {
  const { ActiveRun } = await import('../middleware/codex/lib/runners.mjs');
  const { createAppServerRunner } = await import('../middleware/codex/lib/backends/codex_app_server.mjs');
  const run = new ActiveRun('codex', 'test-waiter');
  const pending = Promise.withResolvers();
  run.codexServer = { open: () => pending.promise };
  const execute = createAppServerRunner({
    isFork: () => false,
    splitCodexModel: () => ({ provider:'mock', model:'model' }),
  });
  const exits = [];
  const result = execute({session:{id:run.sid}, run, turn:{}}, {
    onFinalize: async code => exits.push(code),
  });
  run.stop();
  await result;
  assert.deepEqual(exits,[0]);
  pending.resolve({ attach() { assert.fail('cancelled waiter attached to the shared CLI'); } });
  await sleep(10);
  assert.deepEqual(exits,[0]);
});

test('resident queue resumes the same thread offline and pauses before a provider switch', async t => {
  const f = await fixture(t);
  const { createMessageQueue } = await import(path.join(f.dir, 'lib/message_queue.mjs'));
  const queue = createMessageQueue();
  try {
    const sid = await f.create();
    const turn = await f.send(sid, 'ask-initial');
    const first = await f.question(turn);
    const add = (id, model = 'mock/demo-model-plus') => queue.change('codex', sid, { action: 'add', id, rawText: id, model });
    await add('queued_one');
    await add('queued_two');
    await add('cross_provider', 'other/model');
    await f.answer(sid, 'ask-initial');
    await f.finish(sid);
    await waitFor(() => queue.get('codex', sid), q => q.paused === '需确认模型切换', 'provider confirmation');
    const session = await f.stored(sid);
    assert.equal(session.cliSessionId, first.cliSessionId);
    assert.deepEqual(session.messages.filter(m => m.role === 'user').map(m => m.content),
      ['ask-initial', 'queued_one', 'queued_two']);
    assert.equal((await f.logs()).filter(l => l.method === 'thread/fork').length, 0);
    await assert.rejects(queue.change('codex', sid, { action: 'send', id: 'cross_provider', version: 1 }),
      err => err.status === 409 && Boolean(err.details.codexSwitch));
  } finally {
    await queue.shutdown();
  }
});
