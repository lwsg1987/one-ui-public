import fssync from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { VaultError, getDefaultVault } from './vault.mjs';

const ROOT_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const DEFAULT_SECRETCTL_PATH = path.join(ROOT_DIR, 'bin', 'secretctl');

function resolveDefaultRulesPath() {
  if (process.env.ONE_UI_REDACTION_RULES_PATH) return process.env.ONE_UI_REDACTION_RULES_PATH;
  const vaultDir = process.env.ONE_UI_VAULT_DIR || path.join(ROOT_DIR, 'data', 'vault');
  return path.join(vaultDir, 'redaction_rules.json');
}

export const PLACEHOLDER_RE = /\boneui_(?:pwd|key|tok|sec)_[a-f0-9]{6,16}\b/gi;
export const VAULT_NOTE_MARKER = '[oneUI-vault]';
const VAULT_NOTE_STRIP_RE = /\n*\[oneUI-vault\][^\n]*$/gm;
const SINGLE_PLACEHOLDER_RE = /^oneui_(?:pwd|key|tok|sec)_[a-f0-9]{6,16}$/i;
export const DEFAULT_MIN_MANUAL_MATCH_LEN = 4;
const ALLOWED_CATEGORIES = new Set(['pwd', 'key', 'tok', 'sec']);
const ALLOWED_REGEX_FLAGS = new Set(['g', 'i', 'm', 's', 'u', 'd']);
const MAX_RULES_COUNT = 100;
const MAX_PATTERN_LEN = 512;

export const DEFAULT_REDACTION_RULES_TEMPLATE = [
  {
    id: 'api-sk-key',
    category: 'key',
    pattern: '\\bsk-[A-Za-z0-9_-]{16,}\\b',
    flags: 'g',
    group: 0,
    enabled: true,
  },
  {
    id: 'github-token',
    category: 'tok',
    pattern: '\\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{20,}\\b',
    flags: 'g',
    group: 0,
    enabled: true,
  },
  {
    id: 'cn-password-kv',
    category: 'pwd',
    pattern: '(?:密码|口令)[：:=\\s]+([^\\s，。；,;\\"\'\\n]{6,})',
    flags: 'g',
    group: 1,
    enabled: true,
  },
  {
    id: 'env-secret-kv',
    category: 'sec',
    pattern: '\\b(?:API_KEY|SECRET_KEY|ACCESS_TOKEN|PASSWORD)\\s*[:=]\\s*[\'\\"]?([^\\s\'\\"\\n]{6,})[\'\\"]?',
    flags: 'gi',
    group: 1,
    enabled: true,
  },
];

export function parseAndValidateRulesText(rawText) {
  const trimmed = String(rawText ?? '').trim();
  if (!trimmed) return [];
  let parsed;
  try {
    parsed = JSON.parse(trimmed);
  } catch (err) {
    throw new VaultError(400, `JSON 语法错误：${err?.message || '请检查括号、引号与逗号'}`, 'INVALID_REDACTION_RULES');
  }
  const list = Array.isArray(parsed) ? parsed : Array.isArray(parsed?.rules) ? parsed.rules : null;
  if (!list) {
    throw new VaultError(400, '规则必须是 JSON 数组 [...]（或 { "rules": [...] }）', 'INVALID_REDACTION_RULES');
  }
  if (list.length > MAX_RULES_COUNT) {
    throw new VaultError(400, `脱敏规则数量不能超过 ${MAX_RULES_COUNT} 条`, 'INVALID_REDACTION_RULES');
  }
  const normalized = [];
  for (let i = 0; i < list.length; i++) {
    const item = list[i];
    if (!item || typeof item !== 'object' || Array.isArray(item)) {
      throw new VaultError(400, `第 ${i + 1} 条规则必须是 JSON 对象`, 'INVALID_REDACTION_RULE');
    }
    const id = String(item.id || `rule-${i + 1}`).trim().slice(0, 64) || `rule-${i + 1}`;
    const cat = String(item.category || 'sec').trim().toLowerCase();
    if (!ALLOWED_CATEGORIES.has(cat)) {
      throw new VaultError(400, `第 ${i + 1} 条规则「${id}」的 category 无效（仅支持 pwd / key / tok / sec）`, 'INVALID_REDACTION_RULE');
    }
    if (typeof item.pattern !== 'string' || !item.pattern.trim()) {
      throw new VaultError(400, `第 ${i + 1} 条规则「${id}」缺少非空正则字符串 pattern`, 'INVALID_REDACTION_RULE');
    }
    if (item.pattern.length > MAX_PATTERN_LEN) {
      throw new VaultError(400, `第 ${i + 1} 条规则「${id}」的 pattern 超过 ${MAX_PATTERN_LEN} 字符`, 'INVALID_REDACTION_RULE');
    }
    const flagsRaw = item.flags === undefined ? 'g' : String(item.flags);
    const seenFlags = new Set();
    let cleanFlags = '';
    for (const ch of flagsRaw) {
      if (!ALLOWED_REGEX_FLAGS.has(ch)) {
        throw new VaultError(400, `第 ${i + 1} 条规则「${id}」包含不支持的正则标志 "${ch}"`, 'INVALID_REDACTION_RULE');
      }
      if (!seenFlags.has(ch)) {
        seenFlags.add(ch);
        cleanFlags += ch;
      }
    }
    if (!cleanFlags.includes('g')) cleanFlags = `g${cleanFlags}`;
    const group = item.group === undefined ? 0 : item.group;
    if (!Number.isInteger(group) || group < 0 || group > 16) {
      throw new VaultError(400, `第 ${i + 1} 条规则「${id}」的 group 必须是 0 ~ 16 的整数`, 'INVALID_REDACTION_RULE');
    }
    const enabled = item.enabled !== false;
    const ruleObj = { id, category: cat, pattern: item.pattern, flags: cleanFlags, group, enabled };
    // Compile-test every rule (even disabled ones) so saving never persists broken regexes.
    try {
      compileRule({ ...ruleObj, enabled: true });
    } catch (err) {
      throw new VaultError(400, err?.message || `第 ${i + 1} 条规则「${id}」正则编译失败`, 'INVALID_REDACTION_RULE');
    }
    normalized.push(ruleObj);
  }
  return normalized;
}

export function readRedactionRulesRaw(rulesPath = resolveDefaultRulesPath()) {
  const exists = Boolean(rulesPath && fssync.existsSync(rulesPath));
  let text = '';
  let count = 0;
  let enabledCount = 0;
  let parseError = '';
  if (exists) {
    text = fssync.readFileSync(rulesPath, 'utf8');
    try {
      const parsed = parseAndValidateRulesText(text);
      count = parsed.length;
      enabledCount = parsed.filter((r) => r.enabled !== false).length;
    } catch (err) {
      parseError = err?.message || '规则格式异常';
    }
  }
  return {
    ok: true,
    exists,
    path: rulesPath,
    text,
    count,
    enabledCount,
    parseError,
    template: JSON.stringify(DEFAULT_REDACTION_RULES_TEMPLATE, null, 2),
  };
}

export function saveRedactionRulesText(rawText, rulesPath = resolveDefaultRulesPath()) {
  const normalized = parseAndValidateRulesText(rawText);
  if (!normalized.length) {
    try {
      if (fssync.existsSync(rulesPath)) fssync.unlinkSync(rulesPath);
    } catch (err) {
      throw new VaultError(500, `清空脱敏规则文件失败：${err?.message || err}`, 'RULES_WRITE_FAILED');
    }
    return {
      ok: true,
      exists: false,
      text: '',
      count: 0,
      enabledCount: 0,
    };
  }
  const formatted = `${JSON.stringify(normalized, null, 2)}\n`;
  const dir = path.dirname(rulesPath);
  if (!fssync.existsSync(dir)) {
    fssync.mkdirSync(dir, { recursive: true, mode: 0o700 });
  }
  const tmp = `${rulesPath}.${process.pid}.${Date.now()}.tmp`;
  fssync.writeFileSync(tmp, formatted, { encoding: 'utf8', mode: 0o600 });
  try {
    fssync.chmodSync(tmp, 0o600);
  } catch {}
  fssync.renameSync(tmp, rulesPath);
  return {
    ok: true,
    exists: true,
    text: formatted,
    count: normalized.length,
    enabledCount: normalized.filter((r) => r.enabled !== false).length,
  };
}

export function testRedactionRulesText(rawText, sampleText, { vault = null } = {}) {
  const draftRules = parseAndValidateRulesText(rawText).filter((r) => r.enabled !== false);
  const input = String(sampleText ?? '');
  const targetVault = vault || getDefaultVault();
  const hits = detectCredentials(input, {
    rules: draftRules,
    vault: targetVault,
    includeManualVault: true,
  });
  let masked = '';
  let last = 0;
  for (const h of hits) {
    masked += input.slice(last, h.start) + `[已脱敏:${h.category}:${h.ruleId}]`;
    last = h.end;
  }
  masked += input.slice(last);
  return {
    ok: true,
    count: hits.length,
    hits: hits.map((h) => ({
      ruleId: h.ruleId,
      category: h.category,
      start: h.start,
      end: h.end,
      length: h.end - h.start,
      source: h.ruleId === 'vault:manual' ? `手工凭据(${h.secretName || 'manual'})` : `规则(${h.ruleId})`,
    })),
    maskedPreview: masked,
  };
}

function inferManualSecretCategory(meta) {
  const existing = String(meta?.category || '').trim().toLowerCase();
  if (existing === 'pwd' || existing === 'key' || existing === 'tok' || existing === 'sec') {
    return existing;
  }
  const hint = `${meta?.name || ''} ${meta?.tags || ''} ${meta?.description || ''}`.toLowerCase();
  if (/(?:api[_-]?key|apikey|access[_-]?key|secret[_-]?key|private[_-]?key|master[_-]?key|\bkey\b|密钥)/i.test(hint)) {
    return 'key';
  }
  if (/(?:\btoken\b|\btok\b|_token\b|\bjwt\b|\bbearer\b|令牌)/i.test(hint)) {
    return 'tok';
  }
  if (/(?:pass(?:word)?|\bpwd\b|basic[_-]?auth|\bauth\b|密码|口令)/i.test(hint)) {
    return 'pwd';
  }
  return 'sec';
}

function resolveManualVault({ rules, vault, includeManualVault } = {}) {
  if (includeManualVault === false || vault === false) return null;
  if (vault && typeof vault.listManualSecretsForRedaction === 'function') return vault;
  if (includeManualVault === true) return getDefaultVault();
  // When callers pass explicit rules without a vault (e.g. isolated unit tests), don't touch the host production vault.
  if (Array.isArray(rules)) return null;
  return getDefaultVault();
}

function collectManualVaultEntries(vault, minLength = DEFAULT_MIN_MANUAL_MATCH_LEN) {
  if (!vault || typeof vault.listManualSecretsForRedaction !== 'function') return [];
  const floor = Math.max(1, Number.isFinite(Number(minLength)) ? Math.trunc(Number(minLength)) : DEFAULT_MIN_MANUAL_MATCH_LEN);
  const raw = vault.listManualSecretsForRedaction() || [];
  const out = [];
  for (const item of raw) {
    const val = typeof item?.value === 'string' ? item.value : '';
    if (val.length < floor) continue;
    if (!val.trim()) continue;
    if (SINGLE_PLACEHOLDER_RE.test(val)) continue;
    out.push(item);
  }
  return out;
}

/**
 * Load configured credential detection rules.
 * - Missing rules file => intentionally unconfigured (returns [], zero interception).
 * - Existing but corrupted/invalid rules file => throws VaultError (fail-closed, never silently bypass).
 */
export function loadRedactionRules(rulesPath = resolveDefaultRulesPath()) {
  if (!rulesPath || !fssync.existsSync(rulesPath)) return [];
  let raw;
  try {
    raw = JSON.parse(fssync.readFileSync(rulesPath, 'utf8'));
  } catch (err) {
    throw new VaultError(500, `脱敏规则文件解析失败（已中止发送以防泄密）：${err?.message || 'JSON 格式错误'}`, 'INVALID_REDACTION_RULES');
  }
  const list = Array.isArray(raw) ? raw : Array.isArray(raw?.rules) ? raw.rules : null;
  if (!list) {
    throw new VaultError(500, '脱敏规则文件格式无效（应为规则数组或 { rules: [...] }）', 'INVALID_REDACTION_RULES');
  }
  return list.filter((r) => r && r.enabled !== false);
}

function compileRule(rule) {
  if (!rule || rule.enabled === false) return null;
  if (typeof rule.detect === 'function') {
    return {
      id: String(rule.id || 'custom'),
      category: String(rule.category || 'sec'),
      detect: rule.detect,
    };
  }
  const ensureGD = (rawFlags) => {
    let f = typeof rawFlags === 'string' ? rawFlags : 'g';
    if (!f.includes('g')) f += 'g';
    if (!f.includes('d')) f += 'd';
    return f;
  };
  if (rule.pattern instanceof RegExp) {
    return {
      id: String(rule.id || 'regex'),
      category: String(rule.category || 'sec'),
      regex: new RegExp(rule.pattern.source, ensureGD(rule.pattern.flags)),
      group: Number.isInteger(rule.group) ? rule.group : 0,
    };
  }
  if (typeof rule.pattern === 'string' && rule.pattern) {
    try {
      return {
        id: String(rule.id || 'regex'),
        category: String(rule.category || 'sec'),
        regex: new RegExp(rule.pattern, ensureGD(rule.flags)),
        group: Number.isInteger(rule.group) ? rule.group : 0,
      };
    } catch (err) {
      throw new VaultError(500, `脱敏规则「${rule.id || 'regex'}」正则编译失败：${err?.message || err}`, 'INVALID_REDACTION_RULE');
    }
  }
  return null;
}

/**
 * Run configured detection rules + manual vault value matching on user input text.
 * Returns non-overlapping sorted spans: [{ start, end, value, category, ruleId, secretName? }].
 */
export function detectCredentials(
  text,
  { rules, vault, includeManualVault, minManualLength = DEFAULT_MIN_MANUAL_MATCH_LEN } = {}
) {
  const input = String(text ?? '');
  if (!input) return [];
  const activeRules = Array.isArray(rules) ? rules : loadRedactionRules();
  const targetVault = resolveManualVault({ rules, vault, includeManualVault });
  const manualEntries = collectManualVaultEntries(targetVault, minManualLength);
  if (!activeRules.length && !manualEntries.length) return [];

  const matches = [];
  for (const rawRule of activeRules) {
    const compiled = compileRule(rawRule);
    if (!compiled) continue;

    if (compiled.detect) {
      try {
        const found = compiled.detect(input) || [];
        for (const item of found) {
          if (
            item &&
            Number.isInteger(item.start) &&
            Number.isInteger(item.end) &&
            item.end > item.start &&
            item.start >= 0 &&
            item.end <= input.length
          ) {
            const value = typeof item.value === 'string' ? item.value : input.slice(item.start, item.end);
            if (!value) continue;
            matches.push({
              start: item.start,
              end: item.end,
              value,
              category: String(item.category || compiled.category || 'sec'),
              ruleId: String(item.ruleId || compiled.id || 'custom'),
            });
          }
        }
      } catch {}
      continue;
    }

    const re = compiled.regex;
    re.lastIndex = 0;
    let m;
    while ((m = re.exec(input)) !== null) {
      if (!m[0]) {
        re.lastIndex += 1;
        continue;
      }
      const groupIdx = compiled.group;
      const value = groupIdx > 0 ? m[groupIdx] : m[0];
      if (!value) continue;
      const span = m.indices?.[groupIdx];
      if (!span || !Number.isInteger(span[0]) || !Number.isInteger(span[1]) || span[1] <= span[0]) {
        continue;
      }
      const [start, end] = span;
      // Never re-redact an existing oneUI placeholder token.
      if (SINGLE_PLACEHOLDER_RE.test(value)) continue;
      matches.push({
        start,
        end,
        value,
        category: compiled.category,
        ruleId: compiled.id,
      });
    }
  }

  // Exact value matching against manually entered vault secrets (sorted longest-first).
  if (manualEntries.length) {
    // Collect existing placeholder spans so a short manual secret can never corrupt an already-redacted placeholder token.
    const placeholderSpans = [];
    if (input.toLowerCase().includes('oneui_')) {
      PLACEHOLDER_RE.lastIndex = 0;
      let pm;
      while ((pm = PLACEHOLDER_RE.exec(input)) !== null) {
        placeholderSpans.push([pm.index, pm.index + pm[0].length]);
      }
    }
    const overlapsPlaceholder = (s, e) => placeholderSpans.some(([ps, pe]) => s < pe && e > ps);

    for (const entry of manualEntries) {
      const needle = entry.value;
      const category = inferManualSecretCategory(entry);
      let pos = 0;
      while (pos <= input.length - needle.length) {
        const idx = input.indexOf(needle, pos);
        if (idx === -1) break;
        const end = idx + needle.length;
        if (!overlapsPlaceholder(idx, end)) {
          matches.push({
            start: idx,
            end,
            value: needle,
            category,
            ruleId: 'vault:manual',
            secretName: entry.name,
          });
        }
        pos = end;
      }
    }
  }

  if (!matches.length) return [];

  // Sort by earliest start, then longest span first, and merge overlapping spans so partial plaintext can never leak.
  matches.sort((a, b) => a.start - b.start || b.end - a.end);
  const merged = [];
  for (const item of matches) {
    const prev = merged.at(-1);
    if (!prev || item.start >= prev.end) {
      merged.push({ ...item });
    } else if (item.end > prev.end) {
      prev.end = item.end;
      prev.value = input.slice(prev.start, prev.end);
      delete prev.secretName;
    }
  }
  return merged;
}

export function maskExecutionCredentials(text) {
  let rules = DEFAULT_REDACTION_RULES_TEMPLATE;
  try {
    rules = [...rules, ...loadRedactionRules()];
  } catch {}
  const diagnosticText = text.replace(/(\bBearer\s+)[^\s"',;]+/gi, '$1[已隐藏]')
    .replace(/(\b[A-Z0-9_]+_(?:API_KEY|TOKEN|SECRET|PASSWORD)\s*[:=]\s*)("[^"]*"|'[^']*'|[^\s,;]+)/gi, '$1[已隐藏]');
  const matches = detectCredentials(diagnosticText, { rules, includeManualVault: false });
  let cleaned = diagnosticText;
  for (const { start, end } of matches.reverse()) cleaned = cleaned.slice(0, start) + '[已隐藏]' + cleaned.slice(end);
  return cleaned;
}

export function cleanExecutionError(value) {
  const text = stripVaultPromptNote(String(value || ''))
    .replace(/\x1b\[[0-?]*[ -/]*[@-~]/g, '')
    .replace(/[\u0000-\u001f\u007f]+/g, ' ')
    .trim();
  try {
    const cleaned = maskExecutionCredentials(text);
    return cleaned.length > 360 ? cleaned.slice(0, 360) + '…' : cleaned;
  } catch {
    return '执行失败，无法安全显示错误详情';
  }
}

export function previewRedaction(
  text,
  { rules, vault, includeManualVault, minManualLength = DEFAULT_MIN_MANUAL_MATCH_LEN } = {}
) {
  const activeRules = Array.isArray(rules) ? rules : loadRedactionRules();
  const targetVault = resolveManualVault({ rules, vault, includeManualVault });
  const manualEntries = collectManualVaultEntries(targetVault, minManualLength);
  const hasRules = activeRules.length > 0 || manualEntries.length > 0;
  if (!hasRules) {
    return { hasRules: false, count: 0, categories: [] };
  }
  const hits = detectCredentials(text, {
    rules: activeRules,
    vault: targetVault,
    includeManualVault: Boolean(targetVault),
    minManualLength,
  });
  return {
    hasRules: true,
    count: hits.length,
    categories: [...new Set(hits.map((h) => h.category))],
  };
}

export function buildVaultPromptNote(newPlaceholders, { secretctlPath = DEFAULT_SECRETCTL_PATH } = {}) {
  const names = [...new Set((Array.isArray(newPlaceholders) ? newPlaceholders : []).filter(Boolean))];
  if (!names.length) return '';
  return (
    `\n\n${VAULT_NOTE_MARKER} 以下凭据占位符已加密存入本机密码本：${names.join(', ')}。` +
    `如需在命令或配置文件中使用真实值，请通过 ${secretctlPath} run 或 ${secretctlPath} render 黑盒取用，严禁打印明文；对话回复中直接保留占位符即可。`
  );
}

export function stripVaultPromptNote(text) {
  return String(text ?? '').replace(VAULT_NOTE_STRIP_RE, '').trimEnd();
}

export function extractPlaceholderNames(text) {
  const s = String(text ?? '');
  if (!s || !s.toLowerCase().includes('oneui_')) return [];
  const found = new Set();
  PLACEHOLDER_RE.lastIndex = 0;
  let m;
  while ((m = PLACEHOLDER_RE.exec(s)) !== null) {
    found.add(m[0].toLowerCase());
  }
  return [...found];
}

/**
 * One-shot, immutable input redaction before dispatch to a CLI backend.
 * - When no rules match: returns original text untouched (zero bytes added, zero cache impact).
 * - When credentials match: persists to vault (temp partition, 1000-item rolling retention),
 *   replaces spans with deterministic placeholder names, and appends a fixed vault note ONLY
 *   to the CLI prompt when new placeholders appear for the first time in this session.
 */
export function redactTextForSend(
  text,
  {
    backend = '',
    sid = '',
    rules,
    knownPlaceholders = [],
    vault = null,
    includeManualVault = true,
    minManualLength = DEFAULT_MIN_MANUAL_MATCH_LEN,
    secretctlPath = DEFAULT_SECRETCTL_PATH,
  } = {}
) {
  const raw = String(text ?? '');
  const targetVault = vault || getDefaultVault();
  const hits = detectCredentials(raw, {
    rules,
    vault: targetVault,
    includeManualVault,
    minManualLength,
  });
  if (!hits.length) {
    return {
      changed: false,
      displayText: raw,
      cliText: raw,
      allPlaceholders: [],
      newPlaceholders: [],
      map: Object.create(null),
    };
  }

  const knownSet = new Set((Array.isArray(knownPlaceholders) ? knownPlaceholders : []).map((x) => String(x).toLowerCase()));
  const sourceRef = backend && sid ? `${backend}:${sid}` : backend || sid || 'one-ui';

  let out = '';
  let lastIdx = 0;
  const allNames = [];
  const newNames = [];
  const seenInTurn = new Set();
  const map = Object.create(null);

  for (const hit of hits) {
    const isManualMatch = hit.ruleId === 'vault:manual' && hit.secretName;
    const stored = targetVault.upsertTempSecret(
      {
        value: hit.value,
        category: hit.category,
        description: isManualMatch ? `命中手工凭据：${hit.secretName}` : `对话自动脱敏 (${hit.category})`,
        sourceRef,
        tags: isManualMatch ? 'auto-redacted,manual-match' : 'auto-redacted',
      },
      { actor: `redact:${backend || 'ui'}` }
    );
    const placeholder = stored.name;
    out += raw.slice(lastIdx, hit.start) + placeholder;
    lastIdx = hit.end;

    if (!seenInTurn.has(placeholder)) {
      seenInTurn.add(placeholder);
      allNames.push(placeholder);
      if (!knownSet.has(placeholder.toLowerCase())) {
        newNames.push(placeholder);
      }
      map[placeholder] = {
        name: placeholder,
        kind: stored.kind,
        category: stored.category,
        value: hit.value,
      };
    }
  }
  out += raw.slice(lastIdx);

  const note = buildVaultPromptNote(newNames, { secretctlPath });
  return {
    changed: true,
    displayText: out,
    cliText: note ? `${out}${note}` : out,
    allPlaceholders: allNames,
    newPlaceholders: newNames,
    map,
  };
}

/**
 * Build the placeholder -> plaintext map for a session's visible messages.
 * Works identically for local sessions, nativeSync histories, Codex forks, and cross-agent handoffs.
 */
export function collectSessionRedactionMap(session, messages = [], { vault = null } = {}) {
  const names = new Set();
  if (Array.isArray(session?.redactionPlaceholders)) {
    for (const item of session.redactionPlaceholders) {
      if (typeof item === 'string' && item.trim()) names.add(item.trim().toLowerCase());
    }
  }
  for (const m of Array.isArray(messages) ? messages : []) {
    if (!m || typeof m.content !== 'string') continue;
    for (const n of extractPlaceholderNames(m.content)) {
      names.add(n);
    }
  }
  if (!names.size) return {};
  const targetVault = vault || getDefaultVault();
  // Restrict automatic chat-text resolution to temp-redacted placeholders (and promoted entries with oneui_* names).
  const safeNames = [...names].filter((n) => /^oneui_(?:pwd|key|tok|sec)_[a-f0-9]{6,16}$/i.test(n));
  if (!safeNames.length) return {};
  return targetVault.getSecretsByNames(safeNames, { actor: 'ui:render', recordAudit: false, touch: false });
}
