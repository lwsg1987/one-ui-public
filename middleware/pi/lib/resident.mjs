import net from 'node:net';
import fs from 'node:fs/promises';
import { once } from 'node:events';
import path from 'node:path';
import { ROOT_DIR } from './config.mjs';
import { withFileLock } from './file_lock.mjs';

const dir = path.join(ROOT_DIR, 'data', 'pi-worker');
const endpoint = path.join(dir, 'worker.sock');

// Private, single-request socket. Dispatch accepts a reserved run ID and claim token only.
export function residentRequest(message, timeout = 4000) {
  return new Promise((resolve, reject) => {
    const socket = net.createConnection(endpoint);
    let reply = '';
    socket.setTimeout(timeout, () => socket.destroy());
    socket.once('connect', () => socket.write(JSON.stringify(message) + '\n'));
    socket.on('data', chunk => {
      reply += chunk;
      if (reply.length > 256) socket.destroy();
    });
    socket.once('error', reject);
    socket.once('end', () => resolve(reply));
    socket.once('close', () => reject(new Error('pi 常驻 worker 无响应')));
  });
}

export async function listenResident(handler) {
  if (Buffer.byteLength(endpoint) > 107) throw new Error('pi worker socket 路径过长');
  await fs.mkdir(dir, { recursive: true, mode: 0o700 });
  const stat = await fs.lstat(dir);
  if (!stat.isDirectory() || stat.uid !== process.getuid() || (stat.mode & 0o077)) {
    throw new Error('pi worker 需要当前用户独占的 0700 目录');
  }
  return withFileLock(path.join(dir, 'startup.lock'), async () => {
    try {
      await residentRequest({ action: 'ping' }, 1000);
      throw new Error('pi worker 已在运行');
    } catch (err) {
      if (err.code === 'ECONNREFUSED' && (await fs.lstat(endpoint)).isSocket()) await fs.unlink(endpoint);
      else if (err.code !== 'ENOENT') throw err;
    }
    const sockets = new Set();
    const server = net.createServer(socket => {
      sockets.add(socket);
      socket.once('close', () => sockets.delete(socket));
      socket.on('error', () => socket.destroy());
      socket.setTimeout(5000, () => socket.destroy());
      socket.setEncoding('utf8');
      let line = '';
      socket.on('data', function read(chunk) {
        line += chunk;
        if (line.length > 16 * 1024 * 1024) return socket.destroy();
        if (!line.includes('\n')) return;
        socket.off('data', read);
        socket.setTimeout(48000);
        let msg;
        try { msg = JSON.parse(line); } catch { return socket.destroy(); }
        if (msg?.action === 'ping') return socket.end('ok');
        if (msg?.method === 'compact') socket.setTimeout(135_000);
        void handler(msg).then(reply => socket.end(reply), () => socket.end('error'));
      });
    });
    server.maxConnections = 64;
    server.listen(endpoint);
    await once(server, 'listening');
    server.on('error', err => {
      console.error('[one-ui-worker] resident listener error:', err.code || err.name);
      server.close();
      for (const socket of sockets) socket.destroy();
    });
    await fs.chmod(endpoint, 0o600);
    return { close() {
      server.close();
      for (const socket of sockets) socket.destroy();
    } };
  });
}
