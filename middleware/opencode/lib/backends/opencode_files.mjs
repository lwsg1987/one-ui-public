import fs from 'node:fs/promises';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { ROOT_DIR } from '../config.mjs';
import { WORKSPACE_DIR } from './common.mjs';
import { INLINE_PREVIEW_EXTS, parseSandboxFile } from '../file_types.mjs';
import { isSensitiveFile } from '../file_policy.mjs';

const sandbox = path.resolve(process.env.ONE_UI_SANDBOX_DIR || '/mnt/data');
const uploads = path.join(ROOT_DIR, 'data', 'uploads');
const mimeExt = new Map(Object.entries({
  'image/png': '.png', 'image/jpeg': '.jpg', 'image/webp': '.webp', 'image/gif': '.gif',
  'text/plain': '.txt', 'text/markdown': '.md', 'text/csv': '.csv', 'application/json': '.json',
  'application/pdf': '.pdf', 'application/zip': '.zip',
}));
const inside = (dir, target) => target.startsWith(dir + path.sep);
const maxInline = 16 * 1024 * 1024;
const maxDeliveryBytes = 1024 ** 3;

function fileInfo(file, name, size, mime) {
  return { path: file, name, size, mime: mime || undefined, is_image: INLINE_PREVIEW_EXTS.has(path.extname(name).toLowerCase()) };
}

async function saveData(file) {
  const comma = file.url.indexOf(',');
  if (comma < 5 || comma > 160) return null;
  const match = /^data:([\w.+-]+\/[\w.+-]+)(?:;charset=[\w-]+)?;base64$/i.exec(file.url.slice(0, comma));
  if (!match) return null;
  const mime = match[1].toLowerCase();
  const encoded = file.url.slice(comma + 1);
  if (encoded.length > Math.ceil(maxInline / 3) * 4 || /[^a-zA-Z0-9+/=]/.test(encoded)) return null;
  const data = Buffer.from(encoded, 'base64');
  if (!data.length || data.length > maxInline || data.toString('base64') !== encoded) return null;
  const raw = path.basename(file.filename || '').normalize('NFC');
  const safeName = raw.replace(/[^\p{L}\p{N}._-]+/gu, '_');
  const fallback = 'OpenCode' + (mimeExt.get(mime) || '.bin');
  const originalName = safeName && safeName !== '.' && safeName !== '..' ? safeName : fallback;
  const suffix = path.extname(originalName);
  const name = [...originalName.slice(0, originalName.length - suffix.length)].slice(0, 36).join('') + [...suffix].slice(0, 16).join('');
  const ext = path.extname(name).toLowerCase();
  const isImage = INLINE_PREVIEW_EXTS.has(ext) && (ext === '.jpeg' ? '.jpg' : ext) === mimeExt.get(mime);
  await fs.mkdir(uploads, { recursive: true, mode: 0o700 });
  if (await fs.realpath(uploads) !== uploads) return null;
  const dest = path.join(uploads, 'oc-' + randomUUID() + '-' + name);
  await fs.writeFile(dest, data, { flag: 'wx', mode: 0o600 });
  return { ...fileInfo(dest, name, data.length, mime), is_image: isImage };
}

async function localFile(file) {
  let src = file.url;
  if (src.startsWith('file:///')) src = fileURLToPath(src);
  const parsed = parseSandboxFile(src);
  if (parsed) src = path.join(sandbox, parsed.relative);
  if (!path.isAbsolute(src) || path.resolve(src) !== src) return null;
  let href = src;
  if (inside(sandbox, src)) {
    href = 'sandbox:/mnt/data/' + path.relative(sandbox, src).split('/').map(encodeURIComponent).join('/').replaceAll('(', '%28').replaceAll(')', '%29');
    if (!parseSandboxFile(href)) return null;
  } else if (!inside(WORKSPACE_DIR, src) || inside(path.join(ROOT_DIR, 'data'), src) || isSensitiveFile(src)) return null;
  const stat = await fs.lstat(src);
  if (!stat.isFile() || stat.nlink !== 1 || stat.size > maxDeliveryBytes || await fs.realpath(src) !== src) return null;
  return fileInfo(href, path.basename(src), stat.size, file.mime);
}

export async function receiveFiles(files, text) {
  const attachments = [];
  const seen = new Set();
  let rejected = 0;
  if (!Array.isArray(files)) return { attachments, rejected };
  for (const file of files.slice(0, 16)) {
    if (!file || typeof file.url !== 'string') { rejected++; continue; }
    if (seen.has(file.url)) continue;
    seen.add(file.url);
    try {
      const record = file.url.startsWith('data:') ? await saveData(file) : await localFile(file);
      if (!record) { rejected++; continue; }
      if (text.includes('](' + record.path + ')') || attachments.some(a => a.path === record.path)) continue;
      attachments.push(record);
    } catch { rejected++; }
  }
  return { attachments, rejected };
}

// A Markdown link is not permission to read or publish a file outside the roots.
// For an original path, only consider a same-name export in this turn's directory.
async function deliveryPath(url, turnId) {
  const direct = await localFile({ url }).catch(() => null);
  if (direct) return direct.path;
  if (url.startsWith('sandbox:') || !/^[a-f0-9-]{36}$/.test(turnId)) return null;
  // Never substitute a different export for a broken link inside an allowed root.
  let original = url;
  if (url.startsWith('file:///')) {
    try { original = fileURLToPath(url); } catch { return null; }
  }
  if (inside(WORKSPACE_DIR, original) || inside(sandbox, original) ||
      path.resolve(original) !== original || isSensitiveFile(original)) return null;
  const name = path.basename(original);
  if (!name || name.startsWith('.') || isSensitiveFile(name)) return null;
  const copy = 'sandbox:/mnt/data/oneui-' + turnId + '/' + encodeURIComponent(name);
  return (await localFile({ url: copy }).catch(() => null))?.path;
}

export async function prepareDelivery(text, turnId) {
  if (!text.includes('](')) return text;
  const lines = text.split('\n');
  let fence = '', failed = false, count = 0;
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const marker = line.match(/^\s*(`{3,}|~{3,})/);
    if (marker) {
      if (!fence) fence = marker[1];
      else if (marker[1].startsWith(fence)) fence = '';
      continue;
    }
    if (fence || !line.includes('](')) continue;
    const links = /`[^`]*`|(!?)\[([^\[\]\n]{1,512})\]\(((?:file:\/\/|sandbox:)?\/(?!\/)[^)\n]{1,4096})\)/g;
    let result = '', offset = 0;
    for (const match of line.matchAll(links)) {
      const [all, image, label, url] = match;
      if (!url) continue;
      if (++count > 32) break;
      const href = await deliveryPath(url, turnId);
      result += line.slice(offset, match.index);
      if (href && !/[()\s]/.test(href)) {
        result += image + '[' + label + '](' + href + ')';
      } else {
        failed = true;
        result += label + '（未交付，原路径 `' + url.replaceAll('`', '%60') + '`）';
      }
      offset = match.index + all.length;
    }
    if (offset) lines[i] = result + line.slice(offset);
    if (count > 32) break;
  }
  if (failed) lines.push('', '**oneUI 提示**：标为“未交付”的文件无法预览或下载。请检查路径和文件大小，或授权 OpenCode 将普通文件复制到交付目录后重发。');
  return lines.join('\n');
}
