#!/usr/bin/env node
import http from 'node:http';
import fs from 'node:fs';
const cfg=JSON.parse(fs.readFileSync(process.env.OPENCODE_CONFIG));
const provider=cfg.provider.mock;
provider.models.test.api={id:'test',npm:provider.npm};
let i=0;
const port=+process.argv[process.argv.indexOf('--port')+1];
http.createServer(async(req,res)=>{
  const url=req.url;
  let body='';
  for await (const c of req) body+=c;
  const send=d=>res.end(JSON.stringify(d));
  if(url==='/global/health')return send({healthy:true,version:'fake'});
  if(url==='/provider')return send({connected:['mock'],all:[{...provider,id:'mock'}]});
  if(url==='/event'){res.writeHead(200,{'Content-Type':'text/event-stream'});return res.flushHeaders();}
  if(url==='/session')return send({id:'ses_'+(++i),title:'test',time:{}});
  if(url.endsWith('/message')){
    if(body.includes('hold')) while(!fs.existsSync('/tmp/release')) await new Promise(r=>setTimeout(r,80));
    return send({info:{id:'response',sessionID:url.split('/')[2],role:'assistant',providerID:'mock',modelID:'test'},parts:[{type:'text',text:'success'}]});
  }
  send({});
}).listen(port,'127.0.0.1',()=>console.log('http://127.0.0.1:'+port));
