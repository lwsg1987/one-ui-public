import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { once } from 'node:events';
import { randomBytes } from 'node:crypto';
import { mkdtemp, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

test('OpenCode uses authenticated loopback HTTP, streams and resumes without a CLI', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'oneui-opencode-'));
  const file = join(dir, 'http.token');
  const token = randomBytes(32).toString('base64url');
  await writeFile(file, token, { mode: 0o600 });
  const model = 'local/a/b';
  const sid = 'ses_test';
  let creations = 0;
  const server = http.createServer(async (req,res) => {
    if (req.headers.authorization !== 'Bearer ' + token) return res.writeHead(401).end();
    if (req.url === '/health') return res.end(JSON.stringify({healthy:true,models:1}));
    if (req.url === '/models') return res.end(JSON.stringify([{id:model,name:'B',efforts:['high']}]));
    if (req.url === '/sessions') {
      creations++;
      return res.end(JSON.stringify({id:sid}));
    }
    if (req.url !== '/sessions/' + sid + '/stream') return res.writeHead(404).end();
    let raw = '';
    for await (const chunk of req) raw += chunk;
    const body = JSON.parse(raw);
    assert.match(body.turnId, /^[a-f0-9-]{36}$/);
    assert.deepEqual(body, {turnId:body.turnId, model, text:'hello',effort:'high'});
    res.write(JSON.stringify({type:'status',data:'thinking'})+'\n');
    res.write(JSON.stringify({type:'tool',data:{key:'call_1',tool:'bash',status:'running',title:'ls -la',input:{command:'ls -la'}}})+'\n');
    res.write(JSON.stringify({type:'tool',data:{key:'call_1',tool:'bash',status:'completed',title:'ls -la',input:{command:'ls -la'},output:'README.md',exit:0,durationMs:42}})+'\n');
    res.write(JSON.stringify({type:'tool',data:{key:'call_2',tool:'read',status:'error',title:'missing.txt',input:{filePath:'/workspace/demo/missing.txt'},output:'ENOENT',durationMs:12}})+'\n');
    res.write(JSON.stringify({type:'delta',data:'ok'})+'\n');
    res.end(JSON.stringify({type:'done',data:{session:sid,role:'assistant',model,text:'ok',modelCalls:1,tokens:{input:8,output:1,reasoning:12}}})+'\n');
  });
  server.listen(0,'127.0.0.1');
  await once(server,'listening');
  t.after(async()=>{server.close(); await rm(dir,{recursive:true,force:true});});
  process.env.ONE_UI_OPENCODE_PORT = String(server.address().port);
  process.env.ONE_UI_OPENCODE_TOKEN_FILE = file;
  const { getDriver, checkBackendHealth, resolveBinary } = await import('../middleware/opencode/lib/backends/index.mjs');
  const driver = getDriver('opencode');
  assert.equal(resolveBinary('opencode'), null);
  assert.equal((await checkBackendHealth('opencode')).ok, true);
  const session = { id:'local', messages:[] };
  const args = { session, model, effort:'high', attachments:[], getModels:driver.fetchModels };
  assert.equal((await driver.validateSelection(args)).model,model);
  await assert.rejects(driver.validateSelection({...args,effort:'bad'}), {code:'OPENCODE_SELECTION'});
  for (let i=0; i<2; i++) {
    const turn = {};
    const steps = [];
    const statuses = [];
    const run = {
      text:'', setStopHandler(){},
      setStatus(s){statuses.push(s);},
      addStep(step){steps.push(step);},
      appendDelta(s){this.text+=s;},
    };
    const finished = Promise.withResolvers();
    await driver.runTurn({...args, turn,run,text:'hello',bindCliSessionId(id){session.cliSessionId=id;}},
      {onFinalize:finished.resolve});
    assert.equal(await finished.promise,0);
    assert.equal(turn.usage.input_tokens,8);
    assert.equal(turn.usage.reasoning_tokens,12);
    assert.equal(turn.usage.modelCalls,1);
    assert.equal(run.text,'ok');
    assert.equal(steps.length,3);
    assert.equal(steps[0].key,'oc:call_1');
    assert.equal(steps[0].status,'running');
    assert.equal(steps[0].title,'执行命令');
    assert.equal(steps[1].key,'oc:call_1');
    assert.equal(steps[1].status,'done');
    assert.equal(steps[1].durationMs,42);
    assert.match(steps[1].detail,/退出码 0/);
    assert.equal(steps[2].key,'oc:call_2');
    assert.equal(steps[2].status,'error');
    assert.equal(steps[2].title,'读取文件');
    assert.ok(statuses.includes('OpenCode 正在生成…'));
  }
  assert.equal(creations,1);
  await writeFile(file,randomBytes(32).toString('base64url'));
  assert.equal((await checkBackendHealth('opencode')).ok,false);
});
