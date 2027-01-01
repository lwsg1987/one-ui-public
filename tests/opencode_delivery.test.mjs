import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, rm, writeFile, symlink, link, truncate } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { renderMarkdown } from '../frontend/public/js/markdown.js';

test('OpenCode uses only verified exports for original paths in Markdown', async t => {
  const dir = await mkdtemp(path.join(tmpdir(), 'oneui-oc-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const workspace = process.env.ONE_UI_WORKSPACE = path.join(dir, 'work');
  const sandbox = process.env.ONE_UI_SANDBOX_DIR = path.join(dir, 'exports');
  const { prepareDelivery, receiveFiles } = await import('../middleware/opencode/lib/backends/opencode_files.mjs');
  const turn = randomUUID();
  const folder = path.join(sandbox, 'oneui-' + turn);
  await mkdir(folder, { recursive: true });
  await mkdir(workspace);
  const name = 'oneui_frontend_ui_audit_report.md';
  const original = path.join(dir, name);
  const message = '[下载 ' + name + '](' + original + ')';
  await writeFile(original, 'original');
  assert.match(await prepareDelivery(message, turn), /未交付/);
  const copy = path.join(folder, name);
  await writeFile(copy, 'copy');
  const url = 'sandbox:/mnt/data/oneui-' + turn + '/' + name;
  const delivered = await prepareDelivery(message, turn);
  assert.equal(delivered, message.replace(original, url));
  assert.match(renderMarkdown(delivered), /preview-trigger.*download=1/);
  assert.match(await prepareDelivery(message, randomUUID()), /未交付/);
  assert.equal(await prepareDelivery(delivered, turn), delivered);
  assert.equal(await prepareDelivery(message.replace(original, copy), turn), delivered);
  assert.equal((await receiveFiles([{url:copy}], delivered)).attachments.length, 0);
  const normal = path.join(workspace, name);
  await writeFile(normal, 'ok');
  const mixed = ['[报告](' + normal + ')', '[外链](https://example.org/a.md)',
    '`' + message + '`', '```md', message, '```', '~~~', message, '~~~'].join('\n');
  assert.equal(await prepareDelivery(mixed, turn), mixed);
  for (const name of ['opendesign.wasm', 'build.custom-format', 'README', '.env', '测试 (1).wasm']) {
    const file = path.join(folder, name);
    await writeFile(file, 'arbitrary export');
    const encoded = encodeURIComponent(name).replaceAll('(', '%28').replaceAll(')', '%29');
    const source = 'sandbox:/mnt/data/oneui-' + turn + '/' + encoded;
    const message = '[下载](' + source + ')';
    assert.equal(await prepareDelivery(message, turn), message);
    assert.match(renderMarkdown(message), /api\/file/);
    const { attachments, rejected } = await receiveFiles([{url: source}], '');
    assert.equal(rejected, 0);
    assert.equal(attachments[0].name, name);
  }
  const largeFile = path.join(folder, 'large.zip');
  const largeLink = '[下载](sandbox:/mnt/data/oneui-' + turn + '/large.zip)';
  await writeFile(largeFile, '');
  await truncate(largeFile, 1024 ** 3);
  assert.equal(await prepareDelivery(largeLink, turn), largeLink);
  assert.equal((await receiveFiles([{url: largeFile}], '')).attachments[0].size, 1024 ** 3);
  await truncate(largeFile, 1024 ** 3 + 1);
  assert.match(await prepareDelivery(largeLink, turn), /未交付/);
  assert.equal((await receiveFiles([{url: largeFile}], '')).rejected, 1);
  for (const file of ['secret.pem', 'sym.md', 'hard.md', 'other.md']) {
    const dest = path.join(folder, file);
    if (file === 'sym.md') await symlink(original, dest);
    else if (file === 'hard.md') await link(original, dest);
    else if (file !== 'other.md') await writeFile(dest, 'test');
    const result = await prepareDelivery('[下载](/outside-workspace/' + file + ')', turn);
    assert.match(result, /未交付/);
    assert.doesNotMatch(renderMarkdown(result), /preview-trigger|download=1/);
  }
});
