import { esc } from './utils.js';

export const PLACEHOLDER_RE = /\boneui_(?:pwd|key|tok|sec)_[a-f0-9]{6,16}\b/gi;
export const REDACTION_MASK_AGE_MS = 10 * 60 * 1000;
const INCOMPLETE_TAIL_RE = /(?:^|[^A-Za-z0-9_])(o(?:n(?:e(?:u(?:i(?:_(?:p(?:w(?:d(?:_[a-f0-9]{0,7})?)?)?|k(?:e(?:y(?:_[a-f0-9]{0,7})?)?)?|t(?:o(?:k(?:_[a-f0-9]{0,7})?)?)?|s(?:e(?:c(?:_[a-f0-9]{0,7})?)?)?)?)?)?)?)?)?)$/i;
const VAULT_NOTE_STRIP_RE = /\n*\[oneUI-vault\][^\n]*$/gm;

function unwrapRedactionInput(redactionMap, opts = {}) {
  if (redactionMap && typeof redactionMap === 'object' && redactionMap.__redactionCtx) {
    return {
      map: redactionMap.map || null,
      masked: Boolean(opts.masked ?? redactionMap.masked),
      createdAt: opts.createdAt ?? redactionMap.createdAt ?? '',
    };
  }
  return {
    map: redactionMap || null,
    masked: Boolean(opts.masked),
    createdAt: opts.createdAt ?? '',
  };
}

function normalizeRedactionMap(redactionMap) {
  const { map: source } = unwrapRedactionInput(redactionMap);
  const out = Object.create(null);
  if (!source || typeof source !== 'object') return out;
  for (const [k, entry] of Object.entries(source)) {
    if (!k) continue;
    const val = typeof entry === 'string' ? entry : entry?.value;
    if (typeof val !== 'string') continue;
    out[k.toLowerCase()] = {
      name: typeof entry === 'object' && entry?.name ? String(entry.name) : k,
      value: val,
      category: typeof entry === 'object' && entry?.category ? String(entry.category) : '',
    };
  }
  return out;
}

export function parseCreatedAtMs(createdAt) {
  if (typeof createdAt === 'number' && Number.isFinite(createdAt) && createdAt > 0) return createdAt;
  if (typeof createdAt === 'string' && createdAt.trim()) {
    const ms = Date.parse(createdAt);
    if (Number.isFinite(ms) && ms > 0) return ms;
  }
  return null;
}

export function isMessageRedactionExpired(createdAt, nowMs = Date.now()) {
  const ts = parseCreatedAtMs(createdAt);
  if (ts === null) return true;
  return nowMs - ts >= REDACTION_MASK_AGE_MS;
}

export function getRedactionEntry(varName, redactionMap) {
  if (!varName) return null;
  const map = normalizeRedactionMap(redactionMap);
  return map[String(varName).toLowerCase()] || null;
}

export function stripVaultNoteForDisplay(text) {
  return String(text ?? '').replace(VAULT_NOTE_STRIP_RE, '').trimEnd();
}

/**
 * During SSE streaming, hold back a trailing incomplete placeholder prefix (e.g. "oneui_pwd_a7")
 * for a few characters so raw placeholder fragments never flicker on screen.
 */
export function trimIncompletePlaceholderTail(text, isStreaming = false, redactionMap = null) {
  const s = String(text ?? '');
  if (!isStreaming || !s) return s;
  const map = normalizeRedactionMap(redactionMap);
  if (!Object.keys(map).length) return s;
  const m = s.match(INCOMPLETE_TAIL_RE);
  if (!m) return s;
  const frag = m[1];
  // Only hold back once prefix clearly starts looking like "oneui_" (at least "oneui").
  if (frag.length < 5 || !'oneui_'.startsWith(frag.slice(0, Math.min(frag.length, 6)).toLowerCase())) {
    return s;
  }
  return s.slice(0, s.length - frag.length);
}

/**
 * Resolve all known placeholders to clean plaintext (for copy-to-clipboard without badges).
 */
export function resolveRedactedPlainText(text, redactionMap = null) {
  const clean = stripVaultNoteForDisplay(text);
  const map = normalizeRedactionMap(redactionMap);
  if (!Object.keys(map).length || !clean.toLowerCase().includes('oneui_')) return clean;
  PLACEHOLDER_RE.lastIndex = 0;
  return clean.replace(PLACEHOLDER_RE, (token) => {
    const hit = map[token.toLowerCase()];
    return hit ? hit.value : token;
  });
}

/**
 * Decorate already-HTML-escaped text with restored plaintext + green "已脱敏" badge,
 * or "****" click-to-reveal mask once the message is older than 10 minutes.
 * In code blocks, uses a CSS ::after badge so codeEl.textContent stays 100% pure plaintext on copy.
 */
export function decorateEscapedRedactions(escapedText, redactionMap = null, opts = {}) {
  const s = String(escapedText ?? '');
  const { masked, createdAt } = unwrapRedactionInput(redactionMap, opts);
  const inCodeBlock = Boolean(opts.inCodeBlock);
  const map = normalizeRedactionMap(redactionMap);
  if (!Object.keys(map).length || !s.toLowerCase().includes('oneui_')) return s;
  const tsMs = parseCreatedAtMs(createdAt);
  const tsAttr = tsMs ? ` data-created-at="${tsMs}"` : '';

  PLACEHOLDER_RE.lastIndex = 0;
  return s.replace(PLACEHOLDER_RE, (token) => {
    const hit = map[token.toLowerCase()];
    if (!hit) return token;
    const safeVar = esc(hit.name);
    if (masked) {
      if (inCodeBlock) {
        return `<span class="redacted-code-cred is-masked" role="button" tabindex="0" data-var="${safeVar}"${tsAttr} title="超过 10 分钟已自动隐藏，点击查看">****</span>`;
      }
      return `<span class="redacted-cred is-masked" role="button" tabindex="0" data-var="${safeVar}"${tsAttr} title="超过 10 分钟已自动隐藏，点击查看（变量名：${safeVar}）"><span class="redacted-cred-val">****</span><span class="redacted-cred-badge" aria-label="点击查看">查看</span></span>`;
    }
    const safeVal = esc(hit.value);
    if (inCodeBlock) {
      return `<span class="redacted-code-cred" data-var="${safeVar}"${tsAttr} title="变量名：${safeVar}（已脱敏，复制为纯净明文）">${safeVal}</span>`;
    }
    return `<span class="redacted-cred" data-var="${safeVar}"${tsAttr} title="变量名：${safeVar}（已脱敏，模型仅见占位符）"><span class="redacted-cred-val">${safeVal}</span><span class="redacted-cred-badge" aria-label="已脱敏">已脱敏</span></span>`;
  });
}

export function renderUserMessageHtml(rawText, redactionMap = null, opts = {}) {
  const clean = stripVaultNoteForDisplay(rawText);
  const escaped = esc(clean);
  const decorated = decorateEscapedRedactions(escaped, redactionMap, {
    inCodeBlock: false,
    masked: Boolean(opts.masked),
    createdAt: opts.createdAt ?? '',
  });
  return decorated.replace(/\n/g, '<br>');
}

function applyMaskedDomState(node) {
  if (!node) return;
  const varName = node.dataset?.var || '';
  node.classList.add('is-masked');
  node.classList.remove('is-manual-revealed');
  node.setAttribute('role', 'button');
  node.setAttribute('tabindex', '0');
  if (node.classList.contains('redacted-code-cred')) {
    node.textContent = '****';
    node.title = '超过 10 分钟已自动隐藏，点击查看';
    return;
  }
  const valEl = node.querySelector('.redacted-cred-val');
  const badgeEl = node.querySelector('.redacted-cred-badge');
  if (valEl) valEl.textContent = '****';
  if (badgeEl) {
    badgeEl.textContent = '查看';
    badgeEl.setAttribute('aria-label', '点击查看');
  }
  node.title = `超过 10 分钟已自动隐藏，点击查看（变量名：${varName}）`;
}

function applyRevealedDomState(node, plaintext) {
  if (!node) return;
  const varName = node.dataset?.var || '';
  node.classList.remove('is-masked');
  node.classList.add('is-manual-revealed');
  node.setAttribute('role', 'button');
  node.setAttribute('tabindex', '0');
  if (node.classList.contains('redacted-code-cred')) {
    node.textContent = plaintext;
    node.title = `变量名：${varName}（已展开，再次点击隐藏）`;
    return;
  }
  const valEl = node.querySelector('.redacted-cred-val');
  const badgeEl = node.querySelector('.redacted-cred-badge');
  if (valEl) valEl.textContent = plaintext;
  if (badgeEl) {
    badgeEl.textContent = '隐藏';
    badgeEl.setAttribute('aria-label', '点击隐藏');
  }
  node.title = `变量名：${varName}（已展开，再次点击隐藏）`;
}

export function toggleRedactedElement(node, redactionMap) {
  if (!node) return false;
  const varName = node.dataset?.var || '';
  if (!varName) return false;
  if (node.classList.contains('is-masked')) {
    const entry = getRedactionEntry(varName, redactionMap);
    if (!entry) return false;
    applyRevealedDomState(node, entry.value);
    return true;
  }
  if (
    node.classList.contains('is-manual-revealed') ||
    isMessageRedactionExpired(Number(node.dataset?.createdAt || 0))
  ) {
    applyMaskedDomState(node);
    return true;
  }
  return false;
}

export function maskExpiredRedactedElements(containerEl, nowMs = Date.now()) {
  if (!containerEl) return 0;
  let maskedCount = 0;
  const nodes = containerEl.querySelectorAll('.redacted-cred[data-created-at], .redacted-code-cred[data-created-at]');
  for (const node of nodes) {
    if (node.classList.contains('is-masked') || node.classList.contains('is-manual-revealed')) continue;
    const ts = Number(node.dataset.createdAt || 0);
    if (ts > 0 && nowMs - ts >= REDACTION_MASK_AGE_MS) {
      applyMaskedDomState(node);
      maskedCount++;
    }
  }
  return maskedCount;
}
