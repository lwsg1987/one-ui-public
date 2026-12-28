import { fileURLToPath } from 'node:url';
import path from 'node:path';

const MAX_FRAME = 4 * 1024 * 1024;

export function agyAcpSocketPath() {
  const configured = process.env.ONE_UI_AGY_ACP_SOCKET;
  if (configured && !path.isAbsolute(configured)) {
    throw new Error('ONE_UI_AGY_ACP_SOCKET 必须是绝对路径');
  }
  return configured || fileURLToPath(new URL('../../../data/agy-acp/bridge.sock', import.meta.url));
}

export function readJsonLines(stream, onMessage, onInvalid) {
  let chunks = [];
  let size = 0;
  let invalid = false;
  stream.on('data', (chunk) => {
    for (let start = 0; !invalid && start < chunk.length;) {
      const newline = chunk.indexOf(10, start);
      const end = newline < 0 ? chunk.length : newline;
      const part = chunk.subarray(start, end);
      chunks.push(part);
      size += part.length;
      if (size > MAX_FRAME) {
        invalid = true;
        onInvalid();
        return;
      }
      if (newline < 0) return;
      const line = Buffer.concat(chunks, size).toString('utf8').trim();
      chunks = [];
      size = 0;
      start = end + 1;
      if (!line) continue;
      let message;
      try {
        message = JSON.parse(line);
        if (!message || typeof message !== 'object' || Array.isArray(message)) throw new Error();
      } catch {
        invalid = true;
        onInvalid();
        return;
      }
      onMessage(message);
    }
  });
}

export function writeJsonLine(stream, message) {
  if (stream.destroyed || stream.writableEnded || !stream.writable) return false;
  const line = JSON.stringify(message) + '\n';
  if (Buffer.byteLength(line) + stream.writableLength > MAX_FRAME) return false;
  stream.write(line);
  return true;
}
