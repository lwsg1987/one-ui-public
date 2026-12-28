import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
const root=path.resolve(import.meta.dirname,'..');
for (const folder of ['ingress','frontend','backend',...['agy','codex','opencode','hermes','pi'].map(a=>'middleware/'+a)]) {
  test(folder+' imports no other component',()=>{
    const dir=path.join(root,folder);
    for(const file of fs.readdirSync(dir,{recursive:true})){
      if(!/\.[cm]?js$/.test(file)||file.startsWith('data/'))continue;
      const full=path.join(dir,file);
      const code=fs.readFileSync(full,'utf8');
      for(const [,mod] of code.matchAll(/(?:from\s*|import\s*(?:\(\s*)?|require\(\s*)['"](\.[^'"]+)['"]/g)){
        const src=fs.realpathSync(path.resolve(path.dirname(full),mod));
        assert.ok(src.startsWith(dir+'/'),file+' references '+mod);
      }
      if(folder==='frontend')assert.doesNotMatch(code,/(?:localStorage|sessionStorage)\s*\.\s*setItem|indexedDB\.open|document\.cookie\s*=/);
    }
  });
}

test('independently packaged workers carry identical shared execution code', () => {
  const agents = ['agy', 'codex', 'hermes', 'opencode', 'pi'];
  for (const name of ['runners', 'file_lock', 'questions', 'live_control']) {
    const read = agent => fs.readFileSync(path.join(root, 'middleware', agent, 'lib', name + '.mjs'), 'utf8');
    const reference = read(agents[0]);
    for (const agent of agents.slice(1)) assert.equal(read(agent), reference, agent + '/' + name);
  }
});
