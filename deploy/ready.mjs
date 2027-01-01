import net from 'node:net';
import { setTimeout as wait } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
const id=process.argv[2];
if (!['codex','agy','opencode','pi'].includes(id)) throw Error('invalid service');
const file=fileURLToPath(new URL('../data/'+id+'-worker/worker.sock',import.meta.url));
async function health() {
  return new Promise(resolve=>{
    const socket=net.createConnection(file);
    let line='';
    socket.setTimeout(4000,()=>socket.destroy());
    socket.setEncoding('utf8');
    socket.once('connect',()=>socket.write('{"action":"rpc","method":"health","data":{}}\n'));
    socket.on('data',part=>{line+=part;if(line.length>16384)socket.destroy();});
    socket.on('error',()=>socket.destroy());
    socket.on('close',()=>{try{resolve(JSON.parse(line)?.value?.ok===true);}catch{resolve(false);}});
  });
}
for(const end=Date.now()+25000;Date.now()<end;) {
  if(await health()) process.exit(0);
  await wait(250);
}
throw Error(id+' readiness timeout');
