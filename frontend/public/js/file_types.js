export const INLINE_PREVIEW_EXTS = new Set(['.png', '.jpg', '.jpeg', '.gif', '.webp']);
export const TEXT_PREVIEW_EXTS = new Set([
  '.md', '.markdown', '.txt', '.log', '.json', '.csv', '.tsv',
  '.yaml', '.yml', '.toml', '.ini', '.conf', '.xml',
  '.py', '.js', '.mjs', '.cjs', '.ts', '.tsx', '.jsx',
  '.html', '.htm', '.css', '.scss', '.sh', '.bash', '.zsh',
  '.sql', '.go', '.rs', '.java', '.c', '.cpp', '.h', '.hpp',
]);

const SANDBOX_PREFIX = 'sandbox:/mnt/data/';

export function parseSandboxFile(source) {
  if (!source?.startsWith(SANDBOX_PREFIX)) return null;
  let relative;
  try {
    relative = decodeURIComponent(source.slice(SANDBOX_PREFIX.length));
  } catch {
    return null;
  }
  if (/[\\\x00-\x1f\x7f]/.test(relative) ||
      relative.split('/').some(part => !part || part === '.' || part === '..')) return null;
  const ext = relative.match(/\.[a-z0-9]+$/i)?.[0].toLowerCase();
  const image = INLINE_PREVIEW_EXTS.has(ext);
  const text = TEXT_PREVIEW_EXTS.has(ext);
  return { relative, ext, image, text };
}

// Advisory only. These names never determine whether a file can be delivered.
const RISKY_DOWNLOAD_EXTS = new Set([
  'exe', 'com', 'scr', 'msi', 'msp', 'dll', 'sys', 'ocx', 'cpl', 'elf', 'so', 'dylib',
  'app', 'appimage', 'bin', 'run', 'dmg', 'pkg', 'deb', 'rpm', 'apk', 'ipa', 'wasm', 'jar', 'class',
  'bat', 'cmd', 'ps1', 'psm1', 'psd1', 'sh', 'bash', 'zsh', 'fish', 'ksh', 'command',
  'js', 'mjs', 'cjs', 'py', 'pyw', 'pl', 'rb', 'php', 'lua', 'vbs', 'vbe', 'wsf',
  'wsh', 'hta', 'reg', 'inf', 'lnk', 'url', 'desktop', 'scf', 'html', 'htm', 'svg',
  'svgz', 'mhtml', 'docm', 'dotm', 'xlsm', 'xlam', 'xlsb', 'pptm', 'ppam',
  'zip', 'rar', '7z', 'tar', 'gz', 'bz2', 'xz', 'zst', 'tgz', 'iso', 'img',
  'key', 'pem', 'p12', 'pfx', 'env', 'db', 'sqlite', 'sqlite3',
]);

export function riskyDownloadName(filePath) {
  if (!filePath) return '';
  const name = (parseSandboxFile(filePath)?.relative || filePath).split('/').pop();
  if (!name) return '';
  const ext = name.replace(/[.\s]+$/, '').match(/\.([^.]+)$/)?.[1].toLowerCase();
  if (!ext || name.startsWith('.') || /(?:^|[.-])\.env(?:\.|$)|id_(?:rsa|ed25519|ecdsa)|htpasswd|[\u202a-\u202e\u2066-\u2069]/i.test(name) ||
      RISKY_DOWNLOAD_EXTS.has(ext)) return name;
  return '';
}
