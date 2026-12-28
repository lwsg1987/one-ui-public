import fs from 'node:fs';
import { createHmac, randomBytes } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { atomicWriteJson } from './store.mjs';
import { VaultError, getDefaultVault } from './vault.mjs';
import { PLACEHOLDER_RE, previewRedaction, detectCredentials, loadRedactionRules, parseAndValidateRulesText } from './redaction.mjs';
import { scanPrivacyFilter } from './privacy_filter.mjs';

const settingsFile = fileURLToPath(new URL('../data/redaction-review.json', import.meta.url));
const MODES = ['off', 'local', 'ai'];

function bundled(file, count) {
  const rules = parseAndValidateRulesText(fs.readFileSync(new URL(file, import.meta.url), 'utf8'))
    .filter(r => r.enabled);
  if (rules.length !== count) throw new Error('内置凭据检测规则数量异常');
  return rules;
}
const strict = bundled('./review-strict.json', 8);
const candidates = bundled('./review-v5.json', 17);

export function reviewSettings() {
  try {
    const { mode } = JSON.parse(fs.readFileSync(settingsFile, 'utf8'));
    if (MODES.includes(mode)) return { mode };
  } catch (err) {
    if (err?.code === 'ENOENT') return { mode: 'off' };
  }
  throw new VaultError(500, '无法读取凭据复核设置，已中止发送');
}

export async function saveReviewSettings(mode) {
  if (!MODES.includes(mode)) throw new VaultError(400, '无效的凭据复核模式');
  await atomicWriteJson(settingsFile, { mode });
  return { mode };
}

function normalizeSpan(text, start, end) {
  const value = text.slice(start, end);
  start += value.length - value.trimStart().length;
  end -= value.length - value.trimEnd().length;
  const auth = /(?:^|\n|\\n)\s*Authorization\s*:\s*$/i.test(text.slice(Math.max(0, start - 48), start));
  if (auth) start += /^(?:Bearer|Basic)[ \t]+/i.exec(text.slice(start, end))?.[0].length || 0;
  const opening = text[start];
  const closing = { '"': '"', "'": "'", '“': '”', '‘': '’' }[opening];
  if (closing && (text[end - 1] === closing || text[end] === closing)) {
    start++;
    if (text[end - 1] === closing) end--;
  }
  return { start, end };
}

function modelMatches(text, offsets, regular) {
  if (!offsets.length) return [];
  const last = offsets.reduce((max, [,end]) => Math.max(max, end), 0);
  const placeholders = [...text.slice(0, last).matchAll(new RegExp(PLACEHOLDER_RE))].map(match => ({
    start: match.index, end: match.index + match[0].length,
  }));
  const matches = [];
  let index = 0;
  function add(left, right) {
    if (left >= right) return;
    const part = normalizeSpan(text, left, right);
    if (part.start >= part.end) return;
    let first = index;
    while (first < regular.length && regular[first].end <= part.start) first++;
    const hit = regular[first];
    const known = hit?.start < part.end ? hit : undefined;
    if (known && part.start < known.start &&
        /^["'“‘]?(?:[a-z_][\w-]{0,80}|密码|口令|密钥|令牌)["'”’]?[ \t]*[:=：][ \t]*["'“‘]?$/i
          .test(text.slice(part.start, known.start))) part.start = known.start;
    const before = text.slice(Math.max(0, part.start - 64), part.start);
    const category = known?.category ||
      (/(?:密码|口令|password|passwd)(?:[ \t]*(?:是|为|is))?[ \t:=："'“‘]*$/i.test(before) ? 'pwd' : 'sec');
    matches.push({ ...part, category, ruleId: known?.ruleId || 'privacy-filter' });
  }
  for (const [start, end] of [...offsets].sort((a, b) => a[0] - b[0])) {
    while (index < regular.length && regular[index].end <= start) index++;
    // The model can join credentials on consecutive lines. Keep the line
    // breaks in the draft and let the user review each occurrence separately.
    for (const line of text.slice(start, end).matchAll(/[^\r\n]+/g)) {
      let cursor = start + line.index;
      const lineEnd = cursor + line[0].length;
      for (const p of placeholders) {
        if (p.end <= cursor) continue;
        if (p.start >= lineEnd) break;
        add(cursor, p.start);
        cursor = p.end;
      }
      add(cursor, lineEnd);
    }
  }
  return matches;
}

async function inspect(text, mode, vault, rules, scan) {
  const local = [...rules, ...strict];
  const hard = detectCredentials(text, { rules: local, vault, includeManualVault: true });
  if (mode !== 'ai') return { local, hard, pending: [] };

  const regular = detectCredentials(text, { rules: candidates, vault: false });
  let result = null;
  try { result = await scan(text); } catch {}
  const suggested = modelMatches(text, result?.spans || [], regular);
  // Use the same span merger as the final vault pass. A broader model span
  // can extend a regex hit so only masking part of a credential is avoided.
  const matches = detectCredentials(text, {
    rules: [{ id: 'privacy-review', detect: () => [...regular, ...suggested] }], vault: false,
  });
  const pending = [];
  let i = 0;
  for (const c of matches) {
    while (i < hard.length && hard[i].end <= c.start) i++;
    let coveredUntil = c.start;
    for (let j = i; j < hard.length && hard[j].start <= coveredUntil && coveredUntil < c.end; j++) {
      coveredUntil = Math.max(coveredUntil, hard[j].end);
    }
    if (coveredUntil < c.end) pending.push({ ...c, partial: i < hard.length && hard[i].start < c.end });
  }
  const modelScan = result ? (result.limited ? 'limited' : 'ready') : 'unavailable';
  return { local, hard, pending, modelScan };
}

// Bind each selectable occurrence to its draft and idempotent send. Never store
// plaintext or use client-supplied offsets to remove a match.
const previewKey = randomBytes(32);
function signer(text, scope, offset = 0) {
  const { backend, sid, clientMessageId } = scope || {};
  if (![backend, sid, clientMessageId].every(v => typeof v === 'string' && /^[\w-]{1,80}$/.test(v))) return null;
  const draft = createHmac('sha256', previewKey)
    .update(JSON.stringify([backend, sid, clientMessageId])).update(text.slice(offset), 'utf16le').digest();
  return c => createHmac('sha256', draft)
    .update(JSON.stringify([c.start - offset, c.end - offset, c.ruleId])).digest('base64url');
}

function withoutExceptions(text, pending, scope, exceptions) {
  if (!Array.isArray(exceptions?.refs) || !exceptions.refs.length) return pending;
  const length = exceptions.length;
  if (!Number.isSafeInteger(length) || length < 1 || length > text.length) return pending;
  const offset = text.length - length;
  // Revise-and-resend prepends the previous message to the unmodified draft.
  if (offset && !text.endsWith('\n\n【补充修正】\n', offset)) return pending;
  const sign = signer(text, scope, offset);
  if (!sign) return pending;
  const refs = new Set(exceptions.refs.filter(ref => typeof ref === 'string' && ref.length === 43));
  return pending.filter(c => c.partial || c.start < offset || !refs.has(sign(c)));
}

export async function previewMessage(text, {
  mode = reviewSettings().mode, vault = getDefaultVault(), rules = loadRedactionRules(),
  scope, scan = scanPrivacyFilter,
} = {}) {
  if (mode === 'off') return previewRedaction(text, { rules, vault, includeManualVault: true });
  const { hard, pending, modelScan } = await inspect(text, mode, vault, rules, scan);
  const sign = pending.length && signer(text, scope);
  return {
    hasRules: true,
    count: hard.length, categories: [...new Set(hard.map(h => h.category))],
    ...(mode === 'ai' ? { pending: pending.length, modelScan } : {}),
    ...(sign ? { choices: pending.filter(c => !c.partial).map(c => ({
      start: c.start, end: c.end, category: c.category, ref: sign(c),
    })) } : {}),
  };
}

export async function rulesForSend(text, {
  mode = reviewSettings().mode, maskAll = false, vault = getDefaultVault(),
  rules = loadRedactionRules(), scope, exceptions, scan = scanPrivacyFilter,
} = {}) {
  if (mode === 'off') return maskAll ? [...rules, ...strict, ...candidates] : rules;
  if (mode === 'local') return maskAll ? [...rules, ...strict, ...candidates] : [...rules, ...strict];
  const { local, pending, modelScan } = await inspect(text, mode, vault, rules, scan);
  if (modelScan !== 'ready') {
    throw new VaultError(503, modelScan === 'limited'
      ? 'AI 隐私复核未覆盖全文，请缩短消息或调整隐私复核设置后重试'
      : 'AI 隐私复核暂不可用，请重试或调整隐私复核设置', 'PRIVACY_REVIEW_INCOMPLETE');
  }
  const remaining = maskAll ? pending : withoutExceptions(text, pending, scope, exceptions);
  return [...local, { id: 'privacy-review', detect: input => input === text ? remaining : [] }];
}
