import fssync from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
export class VaultError extends Error {
  constructor(status, message, code = 'VAULT_ERROR') {
    super(message);
    this.name = 'VaultError';
    this.status = status;
    this.code = code;
  }
}

const ROOT_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');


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
  { rules } = {}
) {
  const input = String(text ?? '');
  if (!input) return [];
  const activeRules = Array.isArray(rules) ? rules : loadRedactionRules();
  // Middleware only masks execution diagnostics. The API owns the vault.
  if (!activeRules.length) return [];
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
  const matches = detectCredentials(diagnosticText, { rules });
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

export function stripVaultPromptNote(text) {
  return String(text ?? '').replace(VAULT_NOTE_STRIP_RE, '').trimEnd();
}

