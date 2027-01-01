import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { setTimeout as wait } from 'node:timers/promises';
import { createRequire } from 'node:module';
import fs from 'node:fs';
import { mutateStoredSession } from '../backend/lib/store.mjs';
if(process.cwd()!=='/app'||process.env.HOME!=='/home/test')throw Error('run via isolate');
const {chromium}=createRequire(import.meta.url)('/pw');
const env={...process.env,HERMES_BIN:'/app/tests/fixtures/hermes.mjs'};
const processes=['frontend','backend','ingress'].map(s=>spawn(process.execPath,[s+'/server.mjs'],{env,stdio:'inherit'}));
const browser=await chromium.launch({args:['--no-sandbox','--disable-dev-shm-usage']});
try{
 const base='http://127.0.0.1:8215';
 const api=async(path,body)=>{
  const res=await fetch(base+'/api/'+path,{method:body?'POST':'GET',headers:{'X-Requested-With':'one-ui','Content-Type':'application/json'},body:body?JSON.stringify(body):undefined});
  if(!res.ok) throw Error(path+' '+res.status+' '+(await res.text()).slice(0,200));
  return res.json();
 };
 for (const view of ['/', '/classic.html']) {
  const settingsPage=await browser.newPage();
  const requests=[];
  const connection={baseUrl:'https://models.example.org/v1',model:'test-model',hasKey:true};
  await settingsPage.route(/\/api\/settings\/model-access(?:\/refresh)?$/, async route=>{
   const method=route.request().method();
   const data=method==='GET'?connection:route.request().postDataJSON();
   requests.push({method,data});
   if(method==='PATCH') connection.protocol='responses';
   await route.fulfill({json:method==='POST'?
    {baseUrl:connection.baseUrl,ticket:'fake-ticket',models:['test-model']}:{...connection,changed:method==='PATCH'}});
  });
  await settingsPage.goto(base+view);
  await settingsPage.locator('#settingsBtn').click();
  await settingsPage.getByRole('button',{name:'模型接入',exact:true}).click();
  const format=settingsPage.locator('#modelProtocol');
  await settingsPage.waitForFunction(()=>!document.querySelector('#modelProtocol').disabled);
  assert.equal(await format.inputValue(),'chat');
  await settingsPage.locator('#modelRefresh').click();
  await settingsPage.waitForFunction(()=>!document.querySelector('#sharedModelSave').disabled);
  await format.selectOption('responses');
  assert.ok(await settingsPage.locator('#sharedModelSave').isDisabled());
  await settingsPage.locator('#modelRefresh').click();
  await settingsPage.locator('#sharedModelSave').click();
  await settingsPage.waitForFunction(()=>document.querySelector('#modelAccessStatus').textContent.includes('已保存'));
  assert.equal(await format.inputValue(),'responses');
  assert.deepEqual(requests.slice(1).map(({method,data})=>[method,data.protocol]),[
   ['POST','chat'],['POST','responses'],['PATCH',undefined],
  ]);
  await settingsPage.close();
 }
 const {session:{id}}=await api('hermes/sessions',{model:'default'});
 const key='oneui:composerDrafts:v1:hermes:'+id;
 const page=await browser.newPage();
 const errors=[];
 const check=p=>{
  p.setDefaultTimeout(7000);
  p.on('pageerror',e=>{errors.push(e.message);console.log('pageerror',e.message)});
  p.on('response',r=>{if(r.status()>=400&&r.url().includes('preferences'))errors.push(r.status());});
 };
 check(page);
 await page.goto(base+'/favicon.svg');
 await page.evaluate(()=>{
  localStorage.setItem('oneui:settings',JSON.stringify({theme:'mint'}));
  localStorage.setItem('oneui:studio:night','true');
  sessionStorage.setItem('oneui:pendingSends:v1','[]');
  localStorage.setItem('other-app','retain');
 });
 const until=async fn=>{for(let i=0;i<70;i++){if(await fn())return;await wait(100);}throw Error('browser condition timed out');};
 await page.goto(base+'/#hermes/'+id);
 await page.waitForFunction(()=>document.documentElement.dataset.theme==='mint');
 await page.waitForFunction(async id=>(await import('/js/state.js')).state.current?.id===id,id);
 await page.fill('#input','草稿跨设备测试');
 await until(async()=> (await api('preferences'))[key]?.includes('草稿跨设备测试'));
 assert.deepEqual(await page.evaluate(()=>[...Object.keys(localStorage),...Object.keys(sessionStorage)]),['other-app']);
 const other=await browser.newPage();
 check(other);
 await other.goto(base+'/favicon.svg');
 await other.evaluate(()=>localStorage.setItem('oneui:settings',JSON.stringify({theme:'ocean'})));
 await other.goto(base+'/classic.html');
 await other.waitForFunction(()=>document.querySelector('#input').value==='草稿跨设备测试');
 assert.deepEqual(await other.evaluate(()=>[localStorage.length,sessionStorage.length]),[0,0]);
 assert.equal(await other.evaluate(()=>document.documentElement.dataset.theme),'mint');
 assert.equal(await other.evaluate(()=>location.hash),'');
 await other.press('#input','Enter');
 await until(async()=> (await api('hermes/sessions/'+id)).messages.at(-1)?.status==='ok');
 await until(async()=>!(key in await api('preferences')));
 await other.reload();
 await other.waitForFunction(async()=>!!(await import('/js/state.js')).state.current);
 assert.equal(await other.inputValue('#input'),'');
 assert.deepEqual(await other.evaluate(()=>[localStorage.length,sessionStorage.length]),[0,0]);
 assert.ok(!fs.readFileSync('data/preferences/state.sqlite').includes(Buffer.from('草稿跨设备测试')));
 const third=await browser.newPage();
 check(third);
 await third.goto(base+'/');
 await third.waitForFunction(async id=>(await import('/js/state.js')).state.current?.id===id,id);
 await third.fill('#input','新草稿');
 await until(async()=> (await api('preferences'))[key]?.includes('新草稿'));
 await third.close();
 const filesPage = await browser.newPage();
 check(filesPage);
 const {session:{id: filesId}} = await api('hermes/sessions',{model:'default'});
 fs.writeFileSync('/mnt/data/example.wasm', 'wasm fixture');
 fs.writeFileSync('/mnt/data/sample.custom-format', 'generic fixture');
 fs.writeFileSync('/mnt/data/script.sh', 'echo test');
 const source = name => 'sandbox:/mnt/data/' + name;
 await mutateStoredSession('hermes', filesId, session => {
  session.messages.push({
   role:'assistant', id:'browser-files', createdAt: new Date().toISOString(),
   content: `[文件内容](${source('sample.custom-format')})\n\n[脚本内容](${source('script.sh')})`,
   attachments:[{path:source('example.wasm'),name:'example.wasm',is_image:false}],
  });
 });
 await filesPage.goto(base+'/#hermes/'+filesId);
 const checkDownload = async (button, filename, content) => {
  const started = filesPage.waitForEvent('download');
  await button.click();
  const download = await started;
  assert.equal(download.suggestedFilename(), filename);
  assert.equal(fs.readFileSync(await download.path(), 'utf8'), content);
 };
 const safeFile = filesPage.getByRole('link',{name:'文件内容'});
 await checkDownload(safeFile, 'sample.custom-format', 'generic fixture');
 const riskyFile = filesPage.locator('.msg-attachments a[data-risk-download]');
 const canceled = filesPage.waitForEvent('download', {timeout: 400}).then(
  () => false,
  error => { if (error.name !== 'TimeoutError') throw error; return true; }
 );
 filesPage.once('dialog', async dialog => {
  assert.match(dialog.message(), /example\.wasm/);
  await dialog.dismiss();
 });
 await riskyFile.click();
 assert.equal(await canceled, true);
 filesPage.once('dialog', dialog => dialog.accept());
 await checkDownload(riskyFile, 'example.wasm', 'wasm fixture');
 await filesPage.locator('.preview-trigger[data-path="sandbox:/mnt/data/script.sh"]').click();
 await filesPage.locator('#previewBody').getByText('echo test', {exact:true}).waitFor();
 filesPage.once('dialog', async dialog => {
  assert.match(dialog.message(), /script\.sh/);
  await dialog.accept();
 });
 await checkDownload(filesPage.locator('#previewDownload'), 'script.sh', 'echo test');
 await filesPage.close();
 await other.goto(base+'/stats.html');
 await wait(400);

 const report = {
  agy:{installed:'1.6.4',latest:'1.6.4'},
  codex:{installed:'0.180.0',latest:'0.179.0'},
  opencode:{installed:'1.19.6',latest:'2.6.7'},
 };
 const writeReport = () => fs.writeFileSync('data/cli-updates.json',JSON.stringify(report));
 assert.deepEqual((await api('cli-updates')).updates,[]);
 writeReport();
 await page.reload();
 const update = page.getByRole('dialog',{name:'本机 CLI 有新版本'});
 const confirm = update.getByRole('button',{name:'确认'});
 const checkbox = update.getByRole('checkbox',{name:'我知道了'});
 await update.waitFor();
 assert.deepEqual(await update.locator('li').allTextContents(),['OpenCode 1.19.6 → 2.6.7']);
 assert.equal(await confirm.isDisabled(),true);
 await update.getByRole('button',{name:'稍后'}).click();
 await page.reload();
 await checkbox.check();
 await page.reload();
 await update.waitFor();
 assert.equal(await checkbox.isChecked(),false);
 await checkbox.check();
 await confirm.click();
 await update.waitFor({state:'hidden'});
 assert.equal((await api('preferences'))['oneui:cliUpdateAck:opencode:2.6.7'],'true');

 const updatesLoaded = other.waitForResponse(r=>r.url()===base+'/api/cli-updates');
 await other.goto(base+'/classic.html');
 await updatesLoaded;
 await other.waitForFunction(async()=>!!(await import('/js/state.js')).state.current);
 assert.equal(await other.getByRole('dialog',{name:'本机 CLI 有新版本'}).count(),0);

 report.opencode.latest = '2.6.8';
 writeReport();
 await other.reload();
 const newer = other.getByRole('dialog',{name:'本机 CLI 有新版本'});
 await newer.waitFor();
 assert.deepEqual(await newer.locator('li').allTextContents(),['OpenCode 1.19.6 → 2.6.8']);
 assert.deepEqual(errors,[]);
 console.log('PASS browser migration / cross-device / send / reload / sandbox downloads / stats / CLI update acknowledgement');
}finally{await browser.close();for(const p of processes)p.kill();}
