import path from 'node:path';

const BLOCKED_FILENAME_PATTERNS = [
  /^\.env(?:\.|$)/i,
  /\.(?:key|pem|p12|pfx|db|db-wal|db-shm|sqlite|sqlite3)$/i,
  /^id_(?:rsa|ed25519|ecdsa)/i,
  /htpasswd/i,
];

export function isSensitiveFile(realTarget) {
  const name = path.basename(realTarget);
  if (BLOCKED_FILENAME_PATTERNS.some((re) => re.test(name))) return true;
  const segments = realTarget.split(path.sep);
  if (segments.includes('.git') || segments.includes('node_modules')) return true;
  return false;
}
