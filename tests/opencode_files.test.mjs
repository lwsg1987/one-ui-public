import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, cp, rm, readFile, writeFile, symlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

test('OpenCode delivery handles explicit native files and keeps local access boundaries', async t => {
  const dir = await mkdtemp(path.join(tmpdir(), 'oc-files-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const root = path.join(dir, 'app');
  await mkdir(root);
  for (const item of ['middleware/opencode','package.json']) {
    await cp(new URL('../' + item, import.meta.url), path.join(root,item), {recursive:true});
  }
  process.env.ONE_UI_WORKSPACE = dir;
  process.env.ONE_UI_SANDBOX_DIR = path.join(dir, 'exports');
  await mkdir(process.env.ONE_UI_SANDBOX_DIR);
  const { receiveFiles } = await import(pathToFileURL(path.join(root,'middleware/opencode/lib/backends/opencode_files.mjs')));
  const report = path.join(dir, '文 档.txt');
  const sandbox = path.join(dir, 'exports', '交付.txt');
  await writeFile(report,'workspace');
  await writeFile(sandbox,'scoped');
  await writeFile(path.join(dir,'.env'),'test');
  await symlink(report,path.join(dir,'link.txt'));
  const file = {filename:'结果.txt',url:'data:text/plain;base64,'+Buffer.from('投递结果').toString('base64')};
  const { attachments, rejected } = await receiveFiles([
    {url:pathToFileURL(report).href},{url:sandbox},file,file,
    {url:path.join(dir,'.env')},{url:path.join(dir,'link.txt')},
    {url:'https://example.invalid/private.txt'},{url:'file:///outside.txt'},
    {url:'data:text/plain;base64,invalid?'}, { ...file,url:'data:text/plain;base64,YQ==',filename:'.env' },
  ],'');
  assert.equal(rejected,5);
  assert.equal(attachments.length,4);
  assert.equal(attachments[0].path,report);
  assert.equal(attachments[1].path,'sandbox:/mnt/data/'+encodeURIComponent('交付.txt'));
  assert.equal(attachments[2].name,'结果.txt');
  assert.equal(await readFile(attachments[2].path,'utf8'),'投递结果');
  assert.equal(attachments[3].name,'.env');
  assert.equal(await readFile(attachments[3].path,'utf8'),'a');
  assert.equal((await receiveFiles([{url:report}], '[下载]('+report+')')).attachments.length,0);
});
