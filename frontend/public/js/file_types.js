export const INLINE_PREVIEW_EXTS = new Set(['.png', '.jpg', '.jpeg', '.gif', '.webp']);
export const TEXT_PREVIEW_EXTS = new Set([
  '.md', '.markdown', '.txt', '.log', '.json', '.csv', '.tsv',
  '.yaml', '.yml', '.toml', '.ini', '.conf', '.xml',
  '.py', '.js', '.mjs', '.cjs', '.ts', '.tsx', '.jsx',
  '.html', '.htm', '.css', '.scss', '.sh', '.bash', '.zsh',
  '.sql', '.go', '.rs', '.java', '.c', '.cpp', '.h', '.hpp',
]);

const SANDBOX_PREFIX = 'sandbox:/mnt/data/';
const DOWNLOAD_EXTS = new Set([
  '.pdf', '.docx', '.xlsx', '.pptx', '.odt', '.ods', '.odp', '.rtf',
  '.zip', '.tar', '.gz', '.bz2', '.xz', '.tgz', '.7z',
  '.mp3', '.wav', '.ogg', '.m4a', '.mp4', '.webm', '.mov',
]);

export function parseSandboxFile(source) {
  if (!source?.startsWith(SANDBOX_PREFIX)) return null;
  let relative;
  try {
    relative = decodeURIComponent(source.slice(SANDBOX_PREFIX.length));
  } catch {
    return null;
  }
  if (/[\\\x00-\x1f\x7f]/.test(relative) ||
      relative.split('/').some(part => !part || part.startsWith('.'))) return null;
  const ext = relative.match(/\.[a-z0-9]+$/i)?.[0].toLowerCase();
  const image = INLINE_PREVIEW_EXTS.has(ext);
  const text = TEXT_PREVIEW_EXTS.has(ext);
  if (!image && !text && !DOWNLOAD_EXTS.has(ext)) return null;
  return { relative, ext, image, text };
}
