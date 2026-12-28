#!/usr/bin/env node
import { spawn } from 'node:child_process';
import assert from 'node:assert/strict';
const args=process.argv.slice(2);
const opt=p=>args.find(s=>s.startsWith(p)).slice(p.length);
assert.match(opt('--unit='),/^one-ui-run-[\w-]+\.service$/);
assert.ok(args.includes('--property=Slice=one-ui-runs.slice'));
assert.ok(args.includes('--property=KillMode=control-group'));
const env={};
for(const item of args.filter(x=>x.startsWith('--setenv='))){
  const [name,...v]=item.slice(9).split('=');
  env[name]=v.join('=');
}
const [node,script,id]=args.slice(args.indexOf('--')+1);
assert.match(script,/^\/tmp\/pkg\/middleware\/(pi|hermes)\/lib\/run_worker\.mjs$/);
spawn(node,[script,id],{env,detached:true,cwd:opt('--working-directory='),stdio:'ignore'}).unref();
