import { layout, withAgent } from './layout.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import os from 'node:os';
import fs from 'node:fs/promises';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { mergeNativeCodexSession } from '../backend/lib/adapters.mjs';
import { normalizeQuestionGroup } from '../backend/lib/questions.mjs';

const exec = promisify(execFile);

// Never invoke a native CLI, native history or a production gateway from this suite.
async function fixture(t) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'oneui-adapter-'));
  t.after(() => fs.rm(dir, { force: true, recursive: true }));
  await layout(dir);
  await fs.copyFile(new URL('../package.json', import.meta.url), path.join(dir, 'package.json'));
  const env = {
    HOME: dir, PATH: path.dirname(process.execPath) + ':/usr/bin:/bin', TZ: 'Asia/Shanghai',
    ONE_UI_WORKSPACE: dir, ONE_UI_WORKER_LAUNCHER: 'spawn', ONE_UI_TITLE_API_BASE: 'http://127.0.0.1:1',
    CODEX_BIN: path.join(dir, 'fake.mjs'), AGY_BIN: path.join(dir, 'fake.mjs'), HERMES_BIN: '/bin/false',
    HERMES_AGENT_DIR: dir, HERMES_HOME: dir,
  };
  const write = (file, content) => fs.writeFile(path.join(dir, file), content, { mode: 0o700 });
  const run = (script, extra = {}) => withAgent(dir,{ ...env,...extra },script.includes("sendMessage('codex'")?'codex':null,()=>exec(process.execPath, ['--input-type=module', '-e',
    "import assert from 'node:assert/strict'; import fs from 'node:fs/promises';\n" + script],
  { cwd: dir, env: { ...env, ...extra }, timeout: 12000 }));
  return { dir, env, run, write };
}

test('native history replays a synthetic Codex async question without local session dependencies', async t => {
  const { dir, run, write } = await fixture(t);
  await fs.mkdir(path.join(dir, 'sessions'));
  await write('sessions/example.jsonl', JSON.stringify({ type: 'event_msg', payload: {
    type: 'item_completed', item: { id: 'group', type: 'agentMessage', text: 'pick',
      questions: [{ title: 'choose', options: ['A', 'B'] }] },
  } }) + '\n');
  await run(`
    import { readNativeHistoryDetail } from './lib/native_history.mjs';
    const detail = await readNativeHistoryDetail('codex','example');
    const g = detail.messages[0].questions[0];
    assert.equal(g.items[0].title,'choose');
    assert.deepEqual(g.items[0].options.map(x=>x.label),['A','B']);
  `, { CODEX_HOME: dir });
});

test('secret groups mask legacy answers and mixed fields in snapshots', () => {
  const group = normalizeQuestionGroup({ id: 'q', items: [{ title: 'a' }, { title: 'b', isSecret: true }],
    answer: { text: 'sample-marker', values: { b: ['sample-marker'] } } });
  assert.equal(group.status, 'answered');
  assert.deepEqual(group.answer.values, {});
  assert.doesNotMatch(JSON.stringify(group), /sample-marker/);
});

test('AGY lists subscription models and rejects former API routes', async t => {
  const { run, write } = await fixture(t);
  await write('fake.mjs', `#!/usr/bin/env node
if (process.argv.slice(2).join(' ') !== 'models' || process.env.GEMINI_API_KEY) process.exit(3);
if (process.env.FAIL === 'sub') process.exit(1);
console.log('demo-model-2-high\\tDemo (High)');
`);
  await run(`
    import agy, { resolveAgySelection } from './middleware/agy/lib/backends/agy.mjs';
    import { steerSession } from './lib/adapters.mjs';
    const select = model => resolveAgySelection({ model, session: {}, getModels: agy.fetchModels });
    assert.deepEqual((await agy.fetchModels()).models.map(m => m.id), ['demo-model-2']);
    assert.equal((await select('')).modelArg, 'demo-model-2-high');
    await assert.rejects(select('gemini-api/demo-model-2'), { code: 'AGY_API_REMOVED' });
    process.env.FAIL = 'sub';
    await assert.rejects(agy.fetchModels(), { code: 'AGY_MODELS_UNAVAILABLE' });
    await assert.rejects(steerSession('agy','example123',{text:'demo'}),/不支持运行中插话/);
  `, { GEMINI_API_KEY: 'mock-key-must-not-reach-agy' });
});

test('model catalogs reflect native default settings changed since discovery', async t => {
  const { dir, run, write } = await fixture(t);
  await fs.mkdir(path.join(dir, '.gemini', 'antigravity-cli'), { recursive: true });
  await fs.mkdir(path.join(dir, '.codex'), { recursive: true });
  await write('fake.mjs', `#!/usr/bin/env node
console.log('demo-model-2-high\\tDemo (High)');
console.log('demo-model-2-medium\\tDemo (Medium)');
`);
  await run(`
    import agy, { readAgyModelDefaults } from './middleware/agy/lib/backends/agy.mjs';
    import { readCodexModelDefaults } from './middleware/codex/lib/backends/codex.mjs';
    const catalog = await agy.fetchModels();
    await fs.writeFile('.gemini/antigravity-cli/settings.json', JSON.stringify({ model: 'Demo (Medium)' }));
    assert.deepEqual(await readAgyModelDefaults(catalog), { defaultModel: 'demo-model-2', defaultEffort: 'medium' });
    await fs.writeFile('.gemini/antigravity-cli/settings.json', JSON.stringify({ model: 'demo-model-2-high' }));
    assert.deepEqual(await readAgyModelDefaults(catalog), { defaultModel: 'demo-model-2', defaultEffort: 'high' });
    await fs.writeFile('.codex/config.toml', 'model_provider = "example"\\nmodel = "demo"\\nmodel_reasoning_effort = "medium"\\n');
    assert.deepEqual(await readCodexModelDefaults({}), { defaultModel: 'example/demo', defaultEffort: 'medium' });
  `);
});

test('Hermes uses gateway-only routes and keeps nested slugs identical in the worker', async t => {
  const { run } = await fixture(t);
  await run(`
    import hermes, {fetchHermesModels} from './middleware/hermes/lib/backends/hermes.mjs';
    const getModels = () => fetchHermesModels({gatewayFetch:async()=>({ok:true,
      providers:[{slug:'examplegw',models:['vendor/demo']}]})});
    const args = {model:'examplegw/vendor/demo',session:{},text:'hi',getModels};
    const built = await hermes.buildCommand(args);
    assert.deepEqual(built.selection,{provider:'examplegw',model:'vendor/demo'});
    assert.equal(built.cmdArgs[built.cmdArgs.indexOf('-m')+1],'vendor/demo');
    assert.equal(built.cmdArgs[built.cmdArgs.indexOf('--provider')+1],'examplegw');
    const worker = await hermes.buildCommand({...args,getModels:assert.fail,hermesSelection:built.selection});
    assert.deepEqual(worker.cmdArgs,built.cmdArgs);
    const resume = await hermes.buildCommand({...args,session:{cliSessionId:'sid'}});
    assert.deepEqual(resume.selection,built.selection);
    assert.ok(!resume.cmdArgs.includes('-m'));
    await assert.rejects(hermes.buildCommand({...args,model:'missing/vendor/demo'}),{code:'HERMES_UNKNOWN_ROUTE'});
  `);
});

test('Hermes verifies provider, model, effort, reset and missing gateway snapshots before resuming', async t => {
  const { dir, write, env } = await fixture(t);
  await fs.mkdir(path.join(dir, 'hermes_cli'));
  await write('hermes_bootstrap.py', '');
  await write('hermes_cli/gateway_client.py', `
import os, json
from contextlib import asynccontextmanager
class GatewayClientError(Exception): pass
class Client:
    count = 0
    async def rpc(self, method, **kwargs):
        self.count += 1
        assert method == "session.resume"
        if self.count == 1:
            return dict(info=dict(provider="old", model="previous", reasoning_effort="low"))
        return dict(info=json.loads(os.environ["SNAPSHOT"]))
@asynccontextmanager
async def connect_gateway(**kwargs):
    yield Client()
`);
  await write('hermes_cli/gateway_mutations.py', `
class PreparedMutations:
    async def apply(self, client, sid, kind, payload):
        return {"status": "ok"}
    def acknowledge(self, *args): pass
`);
  const request = { session_id: 'sample', provider: 'new', model: 'vendor/demo', effort: 'max' };
  const expected = { provider: 'new', model: 'vendor/demo', reasoning_effort: 'max' };
  async function check(snapshot, req = request) {
    const src = "import sys,asyncio,json; sys.path.insert(0,'middleware/hermes/lib'); import hermes_policy_sync as h; print(json.dumps(asyncio.run(h._run(json.loads(sys.argv[1])))))";
    const { stdout } = await exec('python3', ['-I', '-B', '-c', src, JSON.stringify(req)],
      { cwd: dir, env: { ...env, SNAPSHOT: JSON.stringify(snapshot) }, timeout: 3000 });
    return JSON.parse(stdout);
  }
  assert.equal((await check(expected)).ok, true);
  for (const mismatch of [{provider:'old'}, {provider:''}, {model:'previous'}, {reasoning_effort:'low'}]) {
    const result = await check({...expected, ...mismatch});
    assert.equal(result.ok, false);
    assert.equal(result.partial, true);
  }
  assert.equal((await check({})).ok, false);
  const reset = { session_id:'sample', model:'default', effort:'default', default_model:'base',
    default_provider:'new', allow_model_reset:true, allow_effort_reset:true };
  assert.equal((await check({provider:'new',model:'base',reasoning_effort:''},reset)).ok,true);
  assert.equal((await check(expected,reset)).ok,false);
  const profiled = { ...reset, default_effort:'max' };
  assert.equal((await check({...expected,model:'base'},profiled)).ok,true);
  assert.equal((await check({...expected,model:'base',reasoning_effort:'low'},profiled)).ok,false);
});

for (const mode of ['detached']) {
  test('Codex ' + mode + ' confirms steering, rejects stale submissions and keeps secret responses off disk', async t => {
    const { run, write } = await fixture(t);
    await write('fake.mjs', `#!/usr/bin/env node
import readline from 'node:readline';
const send = obj => { if(obj.params)obj.params.threadId='examplethread'; console.log(JSON.stringify(obj)); };
const timer = setTimeout(()=>process.exit(2), 7500);
timer.unref();
let answered = false;
readline.createInterface({input:process.stdin}).on('line', line=>{
  const {id,method,params,result} = JSON.parse(line);
  if (method === 'initialize'||method==='thread/unsubscribe') send({id,result:{}});
  if (method === 'thread/start') send({id,result:{thread:{id:'examplethread'}}});
  if (method === 'turn/start') {
    send({id,result:{turn:{id:'t1'}}});
    send({id:900,method:'item/tool/requestUserInput',params:{itemId:'q1',turnId:'t1',
      questions:[{id:'p',question:'private input',isSecret:true}]}});
    send({method:'item/completed',params:{turnId:'t1',item:{type:'agentMessage', id:'q2',
      questions:[{id:'choice',title:'choose'}]}}});
  }
  if (id === 900) {
    answered = result.answers.p.answers[0] === 'synthetic-private-marker';
    send({method:'serverRequest/resolved',params:{requestId:900}});
  }
  if (method === 'turn/steer') {
    if (!answered || params.input[0].text !== 'accept') {
      send({id,error:{code:-32602,message:'example rejection'}});
      return;
    }
    send({id,result:{turnId:'t1'}});
    send({method:'turn/completed',params:{turn:{id:'t1',status:'completed'}}});
  }
});
`);
    await run(`
      import { createStoredSession, readStoredSession } from './lib/store.mjs';
      import { sendMessage, respondToQuestion, steerSession } from './lib/adapters.mjs';
      import { readRunState } from './lib/run_store.mjs';
      import { shutdownRunRegistryWatchers } from './lib/run_registry.mjs';
      const {id} = await createStoredSession('codex',{model:'test'});
      const {runId} = await sendMessage('codex',id,{text:'start'});
      const read = () => readRunState(runId);
      async function waitFor(fn) {
        for(let i=0;i<200;i++){
          if(await fn())return;
          await new Promise(resolve=>setTimeout(resolve,25));
        }
        throw Error('timed out waiting for fixture: '+JSON.stringify(await read()));
      }
      await waitFor(async()=> (await read())?.questions?.length===2);
      const text='synthetic-private-marker';
      const reply=()=>respondToQuestion('codex',id,{questionId:'q1',values:{p:[text]},text});
      assert.equal((await reply()).dispatchedLive,true);
      await assert.rejects(reply(),{status:409});
      await assert.rejects(steerSession('codex',id,{questionId:'q2',text:'reject'}),{status:409});
      assert.equal((await read()).questions[1].status,'pending');
      assert.equal((await steerSession('codex',id,{questionId:'q2',text:'accept'})).steered,true);
      await waitFor(async()=>runId ? (await read())?.status==='done' : !await read());
      const session = await readStoredSession('codex',id);
      const message = session.messages.at(-1);
      assert.equal(message.questions[0].answer.text,'已提交保密回答');
      assert.equal(message.questions[1].answer.text,'accept');
      await assert.rejects(reply(),{status:409});
      await assert.rejects(respondToQuestion('codex',id,{mode:'history',messageId:message.id,questionId:'q1', text}),{status:409});
      for (const file of await fs.readdir('data',{recursive:true})) {
        assert.ok(!file.endsWith('commands.jsonl') && !file.endsWith('control.sock'));
        if (/\\.jsonl?$/.test(file)) assert.ok(!(await fs.readFile('data/'+file,'utf8')).includes(text),file);
      }
      shutdownRunRegistryWatchers();
    `, {ONE_UI_RUN_MODE:mode});
  });
}


test('Codex app-server reconciles text, records one send per client ID, and requires route evidence', async t => {
  const { dir, write, run } = await fixture(t);
  await write('custom-codex.env', 'ONE_UI_FIXTURE_COLOR=blue\n');
  await write('fake.mjs', [
    '#!/usr/bin/env node',
    "if (process.env.ONE_UI_FIXTURE_COLOR !== 'blue' || !process.env.PATH.includes('fixture-bin')) process.exit(14);",
    "import { createInterface } from 'node:readline';",
    "const emit = data => console.log(JSON.stringify(data));",
    "const event = (method, params) => emit({ method, params:{...params,threadId:'fixture-thread',turnId:'t1'} });",
    "const reader = createInterface({ input: process.stdin });",
    "reader.on('line', line => {",
    "  const {id,method,params} = JSON.parse(line);",
    "  if (method === 'initialize'||method==='thread/unsubscribe') emit({id,result:{}});",
    "  if (method === 'thread/start') emit({id,result:{thread:{id:'fixture-thread'},modelProvider:'openai'}});",
    "  if (method === 'turn/start') {",
    "    emit({id,result:{turn:{id:'t1'}}});",
    "    event('item/agentMessage/delta',{itemId:'a',delta:'pre'});",
    "    event('item/completed',{item:{id:'a',type:'agentMessage',text:'final'}});",
    "    if (params.input[0].text === 'complete') {",
    "      event('turn/completed',{turn:{id:'t1',status:'completed'}});",
    "    } else { reader.close(); process.stdin.destroy(); }",
    "  }",
    "});",
  ].join('\n'));
  for (const mode of ['detached']) {
    await run(`
      import { createStoredSession, readStoredSession } from './lib/store.mjs';
      import { sendMessage, getSessionDetail } from './lib/adapters.mjs';
      import { rebuildRunSnapshot } from './lib/run_store.mjs';
      import { shutdownRunRegistryWatchers } from './lib/run_registry.mjs';
      const unsupported = await createStoredSession('codex', {
        model: 'openai/example', cliSessionId: 'unverified-existing',
      });
      await assert.rejects(sendMessage('codex', unsupported.id, {text:'test', model:'other/example'}),
        error => error.details?.code === 'CODEX_UNKNOWN_SOURCE');
      assert.equal((await readStoredSession('codex', unsupported.id)).messages.length, 0);
      for (const text of ['complete', 'interrupted']) {
        const { id } = await createStoredSession('codex', {model:'openai/example'});
        const payload = { text, clientMessageId: 'req-' + text };
        const accepted = await sendMessage('codex', id, payload);
        const retry = await sendMessage('codex', id, payload);
        assert.equal(retry.replayed, true);
        assert.equal(retry.runId, accepted.runId);
        if (accepted.runId) {
          let snapshot;
          for(let i=0;i<150;i++){
            snapshot = (await rebuildRunSnapshot(accepted.runId)).snapshot;
            if (snapshot.done) break;
            await new Promise(resolve => setTimeout(resolve, 20));
          }
          assert.equal(snapshot.done, true);
          assert.equal(snapshot.text, 'final');
        }
        const stored = await readStoredSession('codex', id);
        assert.equal(stored.messages.length, 2);
        assert.equal(stored.messages.at(-1).content, 'final');
        assert.equal(stored.messages.at(-1).status, text === 'complete' ? 'ok' : 'error');
        assert.equal((await getSessionDetail('codex', id)).messages[0].dispatchStatus, 'accepted');
        if (text === 'complete') assert.deepEqual(stored.codexRoute, {threadId:'fixture-thread',provider:'openai'});
      }
      shutdownRunRegistryWatchers();
    `, {
      ONE_UI_RUN_MODE: mode,
      ONE_UI_CODEX_ENV_FILE: './custom-codex.env',
      ONE_UI_EXTRA_PATH: path.join(dir,'fixture-bin'),
    });
  }
});

test('Hermes preflight remains reserved while slow and failed sends preserve concurrent edits', async t => {
  const { run } = await fixture(t);
  await run(`
    import { createStoredSession, readStoredSession } from './lib/store.mjs';
    import { sendMessage, updateSession } from './lib/adapters.mjs';
    import { getDriver } from './lib/backends/index.mjs';
    import { RunnerError } from './lib/backends/common.mjs';
    import { isDetachedSessionRunning, reconcileRuns, shutdownRunRegistryWatchers } from './lib/run_registry.mjs';
    import { listAllRunStates, readRunState, writeRunState } from './lib/run_store.mjs';
    const { id } = await createStoredSession('hermes', {cliSessionId:'fixture',model:'default',effort:'low'});
    // Emulate a slow Hermes gateway at its new IPC boundary.
    const ops='middleware/hermes/lib/operations.mjs';
    const source=await fs.readFile(ops,'utf8');
    await fs.writeFile(ops,source.replace("case 'prepare': {", "case 'prepare': { await (await import('node:fs/promises')).writeFile('entered',''); while(!(await import('node:fs')).existsSync('gate')) await new Promise(r=>setTimeout(r,15)); throw Object.assign(Error('fixture timeout'),{status:504,code:'HERMES_POLICY_SYNC_TIMEOUT'});"));
    const sending = sendMessage('hermes', id, { text:'message', effort:'medium', clientMessageId:'fixture-message' });
    const rejected = assert.rejects(sending, {status:504});
    while(!(await import('node:fs')).existsSync('entered')) await new Promise(r=>setTimeout(r,15));
    const reserved = (await listAllRunStates()).find(run => run.sid === id);
    const slow = Date.now() - 21000;
    await writeRunState(reserved.runId, {...reserved, startedAt:slow, launchStartedAt:slow});
    await reconcileRuns();
    assert.equal((await readRunState(reserved.runId)).status, 'preflight');
    assert.equal(isDetachedSessionRunning('hermes', id), true);
    await updateSession('hermes', id, {effort:'medium'});
    await assert.rejects(sendMessage('hermes', id, {text:'message', clientMessageId:'fixture-message'}),
      error => error.details?.code === 'SEND_PENDING');
    await fs.writeFile('gate','');
    await rejected;
    const saved = await readStoredSession('hermes', id);
    assert.equal(saved.effort, 'medium');
    assert.deepEqual(saved.messages, []);
    shutdownRunRegistryWatchers();
  `, { ONE_UI_RUN_MODE: 'detached' });
});

test('recovery reuses committed turns and keeps pending questions as expired', async t => {
  const { run } = await fixture(t);
  await run(`
    import { createStoredSession, mutateStoredSession, readStoredSession } from './lib/store.mjs';
    import { reconcileRuns } from './lib/run_registry.mjs';
    import { appendRunEventLine, createRunId, rebuildRunSnapshot, writeRunState } from './lib/run_store.mjs';
    for (const committed of [true, false]) {
      const { id } = await createStoredSession('codex', { model:'openai/test' });
      const runId = createRunId();
      await writeRunState(runId, {runId,backend:'codex',sid:id,status:'running',startedAt:Date.now()-61000});
      if (committed) {
        await mutateStoredSession('codex', id, s => s.messages.push({
          id:'msg-run-'+runId, role:'assistant', status:'ok', content:'complete',
        }));
        await appendRunEventLine(runId, {type:'done',seq:1,error:'',finalText:'complete'});
      } else {
        await appendRunEventLine(runId, {type:'question',seq:1,question:{
          id:'q',mode:'request',status:'pending',items:[{id:'pick',title:'Which one?'}],
        }});
      }
      await reconcileRuns();
      await reconcileRuns();
      const saved = await readStoredSession('codex', id);
      const result = await rebuildRunSnapshot(runId);
      assert.equal(saved.messages.length, 1);
      assert.equal(result.state.status, committed ? 'done' : 'error');
      if (committed) {
        assert.equal(saved.messages[0].status,'ok');
        assert.equal(result.snapshot.text,'complete');
        assert.equal(result.lastSeq,1);
      } else {
        assert.equal(saved.messages[0].questions[0].status,'expired');
        assert.equal(result.snapshot.questions[0].status,'expired');
      }
    }
  `, { ONE_UI_RUN_MODE: 'detached' });
});

test('oneUI keeps the native Codex suffix after a multi-item reply', () => {
  const messages = (pairs) => pairs.map(([role, content]) => ({role, content}));
  const local = { messages: messages([['user','prompt'], ['assistant','first\n\nsecond']]) };
  const native = { messages: messages([
    ['user','prompt'], ['assistant','first'], ['assistant','second'],
    ['user','later'], ['assistant','reply'],
  ]) };
  const first = mergeNativeCodexSession(local, native);
  assert.equal(first.appendedCount, 2);
  assert.equal(mergeNativeCodexSession(first.session, native).changed, false);
  native.messages[2].role = 'user';
  assert.equal(mergeNativeCodexSession(local, native).skippedReason, 'unaligned');
});

test('Codex usage falls back to snapshots per turn without counting overlap twice', async t => {
  const { dir, run, write } = await fixture(t);
  const timestamp = new Date().toISOString();
  const count = (amount) => ({
    type:'event_msg', payload:{type:'token_count', info:{
      last_token_usage:{input_tokens:27,cached_input_tokens:7,output_tokens:8},
      total_token_usage:{input_tokens:27*amount,cached_input_tokens:7*amount,output_tokens:8*amount},
    }},
  });
  const start = {type:'turn_context',payload:{model:'test'}};
  const detail = {type:'token_usage_record',payload:{response_id:'r1',
    usage:{input_tokens:27,cached_input_tokens:7,output_tokens:8}}};
  const dirName = 'sessions';
  await fs.mkdir(path.join(dir,dirName));
  await write(dirName + '/test.jsonl', [start,count(1),count(1),detail,start,count(2),count(2),start,count(1)]
    .map(event => JSON.stringify({...event,timestamp})).join('\n'));
  await run(`
    import { getTokenStats } from './lib/token_stats.mjs';
    const stats = await getTokenStats({range:'all',backend:'codex',refresh:true});
    assert.equal(stats.summary.totalTokens,105);
    assert.equal(stats.summary.cacheRead,21);
    assert.ok(stats.notes.some(note=>note.includes('token_count')));
  `, { CODEX_HOME: dir });
});

test('ledger preserves a renewal anchor and assigns forecasts to the displayed Beijing month', async t => {
  const { dir, env } = await fixture(t);
  await exec('python3', ['-B', '-c', [
    "import sys",
    "from datetime import date",
    "sys.path.insert(0, 'lib/host_tools')",
    "import ledger_store as store",
    "store.today = lambda: date(2028, 1, 1)",
    "store.init_db()",
    "item = store.create_item(dict(name='month end', amount=1, cycle='monthly', renewal_date='2028-01-31'))",
    "assert store.advance_renewal(item['id'])['renewal_date'] == '2028-02-29'",
    "assert store.advance_renewal(item['id'])['renewal_date'] == '2028-03-31'",
    "annual = store.create_item(dict(name='calendar', amount=10, cycle='yearly', renewal_date='2028-01-31', renew_time='20:00', renew_tz='America/Los_Angeles'))",
    "assert annual['renew_bj_date'] == '2028-02-01'",
    "assert [m['cny'] for m in store.summary()['calendar'][:3]] == [0, 10, 1]",
  ].join('\n')], { cwd:dir, env, timeout:5000 });
});


test('composer keeps an uncertain queued send across a reload and retries with the same ID', async t => {
  const { dir, env } = await fixture(t);
  await fs.cp(new URL('../frontend/public/js', import.meta.url), path.join(dir, 'public/js'), { recursive: true });
  const script = `
    import assert from 'node:assert/strict';
    import vm from 'node:vm';
    import fs from 'node:fs/promises';
    const storage = new Map();
    globalThis.sessionStorage = {getItem:key=>storage.get(key), setItem:(key,value)=>storage.set(key,value)};
    const {state} = await import('./public/js/state.js');
    const storageModule = await import('./public/js/storage.js');
    const message = {id:'fixture-queued', text:'queued text', rawText:'queued text', status:'pending'};
    const key = 'hermes:fixture';
    state.backend = 'hermes'; state.current = { id:'fixture', messages:[] };
    state.queuedMessagesBySession.set(key,[message]); state.pendingAutoDrainSessions.add(key);
    let accepted = false;
    let dispatchAction;
    let calls = [];
    let answerCalls = 0;
    message.onAccepted = () => answerCalls++;
    const el = {input:{value:''},model:{value:'default'},effort:{value:'low'}};
    const source = await fs.readFile('./public/js/composer.js','utf8');
    const module = new vm.SourceTextModule(source);
    const mocks = {
      ...storageModule, state, el,
      sessionCacheKey:(backend,sid)=>backend+':'+sid,
      pauseQueueAutoDrain:key=>state.pendingAutoDrainSessions.delete(key),
      setRunning:running=>state.running=running,
      setQueuedBubbleActionHandler:fn=>{dispatchAction=fn},
      syncSessionState:async()=>{state.running=false;state.current.messages=[];return {messages:[]}},
      api:async(_route,opt)=>{
        calls.push(JSON.parse(opt.body));
        if (!accepted) throw Object.assign(new Error('simulated timeout'),{status:504});
        return { accepted:true,replayed:true };
      },
    };
    await module.link(id=>{
      const start = source.lastIndexOf('import ',source.indexOf("from '"+id+"'"));
      const list = source.slice(start, source.indexOf("from '"+id+"'")).split('{')[1].split('}')[0];
      const names = list.split(',').map(x=>x.trim()).filter(Boolean);
      return new vm.SyntheticModule(names, function(){
        for (const name of names) this.setExport(name,mocks[name] || (()=>{}));
      });
    });
    await module.evaluate();
    const until = async (predicate)=>{
      for(let i=0;i<50;i++){
        if(predicate()) return;
        await new Promise(resolve=>setTimeout(resolve,10));
      }
      assert.fail('queue did not settle');
    };
    module.namespace.drainNextQueuedMessage('hermes','fixture');
    await until(()=>state.queuedMessagesBySession.get(key)[0].status==='unconfirmed');
    assert.equal(answerCalls,0);
    const afterReload = await import('./public/js/storage.js?reloaded');
    state.queuedMessagesBySession = afterReload.loadPendingSendQueues();
    assert.equal(state.queuedMessagesBySession.get(key)[0].text,message.text);
    state.queuedMessagesBySession.get(key)[0].onAccepted = message.onAccepted;
    accepted = true;
    dispatchAction('send',message.id);
    await until(()=>!state.queuedMessagesBySession.has(key));
    assert.equal(answerCalls,1);
    assert.equal(calls.length,2);
    assert.equal(calls[0].clientMessageId,calls[1].clientMessageId);
    assert.equal(storageModule.loadPendingSendQueues().size,0);

    globalThis.document = { querySelector: () => null };
    globalThis.window = { matchMedia: () => ({ matches: false }) };
    const {el: dom} = await import('./public/js/dom.js');
    const {renderModels} = await import('./public/js/models.js');
    dom.model = {options:[],value:'',dispatchEvent(){}};
    dom.effort = {options:[],value:'high'};
    dom.compactModel = {};
    state.backend = 'agy';
    state.models = [{id:'fixture',name:'Subscription model'}];
    state.defaultModel = 'fixture';
    state.agyUnavailable = [];
    renderModels('gemini-api/fixture','high');
    assert.equal(dom.model.value,'');
    assert.equal(state.agySelectionRequired,true);
    renderModels('fixture','high');
    assert.equal(dom.model.value,'fixture');
    assert.equal(state.agySelectionRequired,false);
  `;
  await exec(process.execPath, ['--experimental-vm-modules','--input-type=module','-e',script],
    { cwd:dir, env, timeout:5000 });
});
