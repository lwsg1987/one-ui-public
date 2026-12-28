import net from 'node:net';
import path from 'node:path';
import { once } from 'node:events';
import { runPaths } from './run_store.mjs';

// One request and one acknowledgement per connection. Never spool answers to disk.
// Each run has its own private (0700) directory and a unique, single-use run ID.
const LIMIT = 1024 * 1024;
const TIMEOUT = 15_000;

function socketPath(runId) {
  const full = path.join(runPaths(runId).dir, 'control.sock');
  const rel = path.relative(process.cwd(), full);
  const target = Buffer.byteLength(rel) < Buffer.byteLength(full) ? rel : full;
  if (Buffer.byteLength(target) > 107) throw new Error('oneUI 控制通道路径过长');
  return target;
}

export async function listenForCommands(runId, run) {
  const sockets = new Set();
  const idle = new Set();
  const server = net.createServer((socket) => {
    sockets.add(socket);
    idle.add(socket);
    socket.once('close', () => { idle.delete(socket); sockets.delete(socket); });
    socket.on('error', () => socket.destroy());
    socket.setTimeout(TIMEOUT, () => socket.destroy());
    const chunks = [];
    let size = 0;
    socket.on('data', function read(chunk) {
      size += chunk.length;
      if (size > LIMIT) return socket.destroy();
      chunks.push(chunk);
      if (!chunk.includes(10)) return;
      socket.off('data', read);
      let cmd;
      try { cmd = JSON.parse(Buffer.concat(chunks).toString('utf8')); }
      catch { return socket.destroy(); }
      if (!['steer', 'respond_request'].includes(cmd?.action)) return socket.destroy();
      idle.delete(socket);
      const reply = ok => socket.end(ok ? 'ok' : 'no', () => socket.destroy());
      void run.sendControl(cmd).then(reply, () => reply(false));
    });
  });
  server.maxConnections = 12;
  server.listen(socketPath(runId));
  await once(server, 'listening');
  server.on('error', () => server.close());
  return () => new Promise(resolve => {
    const deadline = setTimeout(() => {
      for (const socket of sockets) socket.destroy();
    }, 1000);
    server.close(() => { clearTimeout(deadline); resolve(); });
    for (const socket of idle) socket.destroy();
  });
}

export function sendLiveCommand(runId, cmd) {
  const body = JSON.stringify(cmd) + '\n';
  if (Buffer.byteLength(body) > LIMIT) return Promise.resolve(false);
  return new Promise((resolve) => {
    const socket = net.createConnection(socketPath(runId));
    let reply = '';
    socket.setTimeout(TIMEOUT, () => socket.destroy());
    socket.once('connect', () => socket.write(body));
    socket.on('data', chunk => { reply += chunk; });
    socket.on('error', () => socket.destroy());
    socket.once('end', () => resolve(reply === 'ok'));
    socket.once('close', () => resolve(false));
  });
}
