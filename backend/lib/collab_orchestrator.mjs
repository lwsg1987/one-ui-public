import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import {
  CollabStoreError,
  DEFAULT_DELIVERY_CHANNEL,
  DEFAULT_MAX_REWORKS,
  DEFAULT_STEP_TIMEOUT_SEC,
  MAX_ALLOWED_REWORKS,
  MAX_REVIEW_SLOTS,
  MIN_REVIEW_SLOTS,
  createCollabTaskId,
  isValidCollabTaskId,
  normalizeDeliveryChannel,
  normalizeMaxReworks,
  normalizeStepTimeoutSec,
} from './collab_store.mjs';

const execFileAsync = promisify(execFile);

const TERMINAL_TASK_STATUSES = new Set(['done', 'partial_failed', 'failed', 'cancelled', 'interrupted']);
const BUSY_RETRY_INTERVAL_MS = 3000;
const BUSY_RETRY_MAX_WAIT_MS = 60_000;
const DELTA_BROADCAST_INTERVAL_MS = 120;
const STOP_CONFIRM_TIMEOUT_MS = 4000;
const STOP_CONFIRM_POLL_MS = 120;
const GIT_FINGERPRINT_MAX_FILES = 200;
const GIT_FINGERPRINT_MAX_BYTES = 2 * 1024 * 1024;

/* ==================== Review Score & Plan Extraction ==================== */

function extractReviewHeaderSection(markdown) {
  const text = String(markdown || '');
  const reviewMatch = text.match(/(?:^|\n)(#{1,3}\s*上一版评审与打分[^\n]*\n[\s\S]*?)(?=\n#{1,3}\s*(?:本棒核心改动摘要|完整项目方案)|$)/);
  if (reviewMatch) return reviewMatch[1];
  const beforePlan = text.split(/(?:^|\n)#{1,3}\s*完整项目方案/)[0];
  return beforePlan || '';
}

export function parseRoundReviewMeta(markdown) {
  const text = String(markdown || '');
  const reviewSection = extractReviewHeaderSection(text);

  let score = null;
  const scoreMatches = new Set();
  const scoreLineRe = /(?:^|\n)[^\n]{0,24}(?:综合评分|总分)[^\n]*$/gim;
  for (const lineMatch of reviewSection.matchAll(scoreLineRe)) {
    const line = lineMatch[0];
    if (/(?:综合评分|总分)[^0-9\n-]{0,16}-\s*\d/.test(line)) {
      scoreMatches.add('INVALID');
      continue;
    }
    const perLineRe = /(?:综合评分|总分)[^0-9\n-]{0,16}(\d{1,3})\s*(?:\/\s*100(?!\d)|分)/gi;
    for (const m of line.matchAll(perLineRe)) {
      const n = Number(m[1]);
      if (Number.isInteger(n) && n >= 0 && n <= 100) scoreMatches.add(n);
      else scoreMatches.add('INVALID');
    }
  }
  if (scoreMatches.size === 1 && !scoreMatches.has('INVALID')) {
    score = [...scoreMatches][0];
  }

  const subScores = {};
  for (const [key, label] of [
    ['requirement', '需求贴合'],
    ['accuracy', '现状准确'],
    ['architecture', '架构合理'],
    ['feasibility', '落地可行'],
  ]) {
    const m = reviewSection.match(new RegExp(`${label}[^0-9\\n-]{0,12}(\\d{1,2})\\s*(?:\\/\\s*25(?!\\d)|分)`));
    if (m) {
      const n = Number(m[1]);
      if (Number.isInteger(n) && n >= 0 && n <= 25) subScores[key] = n;
    }
  }

  let strategy = '';
  const hasPositiveRewrite = /(?<!不建议|无需|不必|不需要|不采用|不用|并非|不是|不进行|避免)推倒重(?:写|设计|构)/.test(reviewSection);
  const hasPositiveIncremental = /(?<!不建议|无需|不必|不需要|不采用|不是|不能仅做)(?:增量修正|增量修订|微调优化)/.test(reviewSection);
  if (hasPositiveRewrite && !hasPositiveIncremental) strategy = 'rewrite';
  else if (hasPositiveIncremental && !hasPositiveRewrite) strategy = 'incremental';

  let changeSummary = '';
  const summaryMatch = text.match(/(?:^|\n)#{1,3}\s*本棒核心改动摘要[^\n]*\n([\s\S]*?)(?=\n#{1,3}\s+|$)/);
  if (summaryMatch) {
    changeSummary = summaryMatch[1].trim().slice(0, 600);
  }

  return {
    score,
    subScores: Object.keys(subScores).length ? subScores : undefined,
    strategy: strategy || undefined,
    changeSummary,
  };
}

export function extractExportablePlan(markdown) {
  const text = String(markdown || '').trim();
  if (!text) return '';
  const m = text.match(/(?:^|\n)(#{1,3}\s*完整项目方案[^\n]*\n[\s\S]*)$/);
  if (m && m[1].trim().length >= 120) {
    return m[1].trim();
  }
  return text;
}

/* ==================== Dispatcher Structured Decision Parser ==================== */

function normalizeDispatcherQuestion(raw, idx, seenIds) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const title = String(raw.title || raw.question || raw.label || '').trim().slice(0, 400);
  if (!title) return null;
  const idRaw = String(raw.id ?? `q${idx + 1}`).trim();
  let id = /^[A-Za-z0-9_-]{1,40}$/.test(idRaw) && !['__proto__', 'constructor', 'prototype'].includes(idRaw)
    ? idRaw
    : `q${idx + 1}`;
  if (seenIds && seenIds.has(id)) {
    let n = 2;
    while (seenIds.has(`${id}_${n}`)) n += 1;
    id = `${id}_${n}`;
  }
  seenIds?.add(id);
  const rawOpts = Array.isArray(raw.options) ? raw.options : [];
  const options = rawOpts
    .map((o) => {
      if (typeof o === 'string') return { label: o.trim().slice(0, 200), description: '' };
      if (o && typeof o === 'object') {
        const label = String(o.label || o.value || '').trim().slice(0, 200);
        if (!label) return null;
        return { label, description: String(o.description || '').trim().slice(0, 300) };
      }
      return null;
    })
    .filter((o) => o && o.label)
    .slice(0, 8);
  const allowFreeText = raw.allowFreeText !== false;
  // Must have at least one answerable path (either options or free text)
  if (!allowFreeText && options.length === 0) return null;
  return {
    id,
    header: String(raw.header || '').trim().slice(0, 80),
    title,
    options,
    allowFreeText,
    multiSelect: Boolean(raw.multiSelect),
  };
}

export function parseDispatcherDecision(markdown) {
  const text = String(markdown || '');
  const dedicated = [];
  const generic = [];
  // Require closing ``` on its own line so inline ``` inside JSON string values cannot truncate the block
  for (const m of text.matchAll(/(?:^|\r?\n)[ \t]*```(collab-decision|json)[ \t]*\r?\n([\s\S]*?)\r?\n[ \t]*```[ \t]*(?=\r?\n|$)/gi)) {
    if (!m[2]) continue;
    if (String(m[1]).toLowerCase() === 'collab-decision') dedicated.push(m[2].trim());
    else generic.push(m[2].trim());
  }

  const parseBlock = (rawBlock) => {
    let obj;
    try {
      obj = JSON.parse(rawBlock);
    } catch {
      return null;
    }
    if (!obj || typeof obj !== 'object' || Array.isArray(obj)) return null;
    if (typeof obj.action !== 'string') return null;
    const rawAction = obj.action.trim().toLowerCase();
    if (!['proceed', 'ask_user', 'rework', 'finish'].includes(rawAction)) return null;
    const seenIds = new Set();
    const rawQuestions = Array.isArray(obj.questions) ? obj.questions : [];
    const questions = rawQuestions.slice(0, 8)
      .map((q, idx) => normalizeDispatcherQuestion(q, idx, seenIds))
      .filter(Boolean);
    const summary = String(obj.summary || '').trim().slice(0, 800);
    const briefing = String(obj.briefing || '').trim().slice(0, 12_000);
    const rawDeliverables = Array.isArray(obj.deliverables) ? obj.deliverables : [];
    const deliverables = rawDeliverables.slice(0, 20).map((item) => {
      if (typeof item === 'string' && item.trim()) {
        return { path: item.trim().slice(0, 600), name: '', description: '' };
      }
      if (item && typeof item === 'object' && typeof item.path === 'string' && item.path.trim()) {
        return {
          path: item.path.trim().slice(0, 600),
          name: typeof item.name === 'string' ? item.name.trim().slice(0, 160) : '',
          description: typeof item.description === 'string' ? item.description.trim().slice(0, 240) : '',
        };
      }
      return null;
    }).filter(Boolean);
    if (rawAction === 'ask_user' && (!questions.length || rawQuestions.length > 8)) {
      return {
        valid: false,
        action: 'ask_user_invalid',
        summary,
        briefing,
        questions,
        deliverables,
      };
    }
    return {
      valid: true,
      action: rawAction,
      summary,
      briefing,
      questions,
      deliverables,
    };
  };

  // Dedicated collab-decision block is authoritative: if the last one is malformed, do NOT fall back to an earlier example block!
  if (dedicated.length > 0) {
    const res = parseBlock(dedicated[dedicated.length - 1]);
    return res || { valid: false, action: 'proceed', summary: '', briefing: '', questions: [], deliverables: [] };
  }
  for (let i = generic.length - 1; i >= 0; i--) {
    const res = parseBlock(generic[i]);
    if (res) return res;
  }
  return { valid: false, action: 'proceed', summary: '', briefing: '', questions: [], deliverables: [] };
}

const IGNORED_EXTRACTED_BASENAMES = new Set([
  'review_方案.md', 'operate_交付报告.md', 'audit_回检优化报告.md', 'final_项目方案.md',
  'prompt_需求.md', 'briefing_preflight.md', 'briefing_operate.md', 'briefing_audit.md',
  'meta.json', 'events.jsonl', 'config.json',
]);

export function extractDeliverablePathsFromText(text) {
  const src = String(text || '');
  if (!src) return [];
  const found = [];
  const seen = new Set();
  const pushIfValid = (raw) => {
    const clean = String(raw || '').trim().replace(/[),.;:!?'"`\]】）》，。；：]+$/, '');
    if (!clean || clean.length < 4 || clean.length > 500) return;
    if (clean.includes('/data/collab/tasks/') || clean.includes('/.backups/')) return;
    const base = path.basename(clean);
    if (!base || IGNORED_EXTRACTED_BASENAMES.has(base) || /^step-\d+-/.test(base) || /^review_v\d+_/.test(base)) return;
    if (/\.(?:tmp|bak|lock|log)$/i.test(base)) return;
    if (seen.has(clean)) return;
    seen.add(clean);
    found.push({ path: clean, name: base, description: '' });
  };
  for (const m of src.matchAll(/sandbox:\/mnt\/data\/[^\s`'"<>()[\]，、；：。）】]+/g)) {
    pushIfValid(m[0]);
  }
  for (const m of src.matchAll(/(?:^|[\s(`'"\[：:（【，、])(\/(?:mnt\/data|root\/work|work|tmp|home|opt|srv|var\/www)\/[^\s`'"<>()[\],;，、：；。（）【】]+?\.[A-Za-z0-9]{1,10})(?=$|[\s)`'"\],;，、：；。）】])/gm)) {
    pushIfValid(m[1]);
  }
  return found.slice(0, 20);
}

/* ==================== Prompt Builders (Compact + File-Path Handoff) ==================== */

function formatClarificationsBlock(clarifications = []) {
  if (!Array.isArray(clarifications) || !clarifications.length) return '';
  const lines = ['【用户已确认（务必直接遵循，勿重复问）】'];
  for (const entry of clarifications) {
    for (const qa of entry.answers || []) {
      lines.push(`- ${String(qa.title || '').slice(0, 80)} → ${String(qa.answer || '').slice(0, 160)}`);
    }
  }
  return lines.join('\n');
}

function formatArtifactRef(label, { filePath = '', content = '', maxInline = 240 } = {}) {
  const text = String(content || '').trim();
  if (!filePath && !text) return '';
  if (filePath) {
    if (text && text.length <= maxInline) {
      return `【${label}】落盘文件：${filePath}\n${text}`;
    }
    return `【${label}】已完整落盘（${text ? `${text.length} 字` : '见文件'}），请直接读取全文：${filePath}`;
  }
  return `【${label}】\n${text.length > maxInline ? text.slice(0, maxInline) + '…' : text}`;
}

function formatPromptExcerpt(prompt, promptFilePath = '', maxInline = 420) {
  const text = String(prompt || '').trim();
  if (!promptFilePath || text.length <= maxInline) return text;
  return `${text.slice(0, maxInline)}…\n（完整原始需求见：${promptFilePath}）`;
}

const BRIEF_CHAT_RULE = '【群聊简略规范】严禁在聊天回复中粘贴大段代码或长篇全文！完整源码与详细方案直接落盘写文件，群聊回复仅发 150–400 字简略消息（结论/改动/验证/文件路径）。';

export function buildPreflightPrompt({ prompt, projectDir, hasReview, hasOperate, hasAudit }) {
  const phases = [
    hasReview ? '阶段1评审' : '',
    hasOperate ? '阶段2操作' : '',
    hasAudit ? '阶段3回检优化' : '',
  ].filter(Boolean).join('→');

  return [
    `【多智能体协作 · 阶段 0：调度员预检】默认目录：${projectDir}（仅只读摸底，严禁改文件/系统配置）；流水线：${phases}。`,
    `职责：快速只读摸底并一次性问完必须由用户拍板的关键问题，让后续全自动运行。${BRIEF_CHAT_RULE}`,
    '规则：1) 无致命歧义则输出 action:"proceed" 并在 briefing 写清规格要点；2) 仅关键路线/高风险缺口才输出 action:"ask_user" 汇总 questions（每题 2-4 选项，推荐项置顶）；3) 禁止调用交互反问工具，统一用末尾代码块输出。',
    '',
    '【用户需求】',
    prompt,
    '',
    '先写 3-5 行简短摸底结论，末尾附严格 JSON 代码块：',
    '```collab-decision',
    '{"action":"proceed 或 ask_user","summary":"一句话结论","briefing":"确认后的需求规格与切入点","questions":[{"id":"q1","title":"问题","options":["推荐项（推荐）","备选项"],"allowFreeText":true,"multiSelect":false}]}',
    '```',
  ].join('\n');
}

export function buildReviewPrompt({
  prompt,
  promptFilePath = '',
  projectDir,
  outputPlanPath = '',
  clarifications = [],
  preflightBriefing = '',
  preflightBriefingPath = '',
  reviewOrder,
  totalReviews,
  isEffectiveFirst,
  isFinalReview,
  previousStep,
  previousMarkdown,
  priorSummaries = [],
}) {
  const rules = [
    `【多智能体协作 · 阶段 1：项目评审】默认目录：${projectDir}（不限访问范围）。`,
    '允许：读查文件、联网收集资料、连接 SSH 收集远程信息、编写临时统计脚本、隔离区简单测试。',
    '禁止：严禁直接开发正式功能代码、严禁修改任何项目正式源码/配置文件、严禁修改系统配置或部署；只产出评审方案。仅遇无法自行决断的重大选项时可发起交互确认。',
    BRIEF_CHAT_RULE,
  ].join('\n');

  const clarBlock = formatClarificationsBlock(clarifications);
  const briefBlock = formatArtifactRef('预检简报', { filePath: preflightBriefingPath, content: preflightBriefing, maxInline: 240 });
  const planFileHint = outputPlanPath
    ? `请将完整《项目评审方案》直接写入文件 ${outputPlanPath}；聊天回复只发 150–400 字简略摘要（核心方案要点、风险及落盘路径），勿在聊天贴全文或源码。`
    : '聊天回复请保持精炼（给出核心架构、实施计划与风险要点，勿贴大段源码）。';

  if (isEffectiveFirst) {
    return [
      rules,
      `角色：评审第 ${reviewOrder}/${totalReviews} 棒（首发初稿）。${planFileHint}`,
      `【用户需求】\n${formatPromptExcerpt(prompt, promptFilePath)}`,
      clarBlock,
      briefBlock,
      '完整方案章节（落盘文件）：## 1. 需求拆解与核心目标 / ## 2. 现状调研与事实依据 / ## 3. 推荐技术方案与架构设计 / ## 4. 开发实施计划与验证标准 / ## 5. 风险点与边界 / ## 6. 待高优评审核查问题',
    ].filter(Boolean).join('\n\n');
  }

  const historyBlock = priorSummaries.length
    ? '【更早棒次】' + priorSummaries.map((item) =>
        `V${item.reviewOrder}(${item.backendLabel}${Number.isFinite(item.score) ? `,${item.score}分` : ''}${item.filePath ? `,${item.filePath}` : ''})`
      ).join('；')
    : '';

  const roleDesc = isFinalReview
    ? `角色：评审第 ${reviewOrder}/${totalReviews} 棒（最高优终审定稿）。请先读取上一版完整方案，独立核查源码事实、打分并修复 P0/P1；<70 分直接推倒重写。${planFileHint}`
    : `角色：评审第 ${reviewOrder}/${totalReviews} 棒（评分修订）。请先读取上一版完整方案，独立核查事实、打分并修订升级；<70 分直接推倒重写。${planFileHint}`;

  const prevRef = formatArtifactRef(
    `上一版评审 V${previousStep.reviewOrder}（${previousStep.backendLabel}${previousStep.model ? `/${previousStep.model}` : ''}）`,
    { filePath: previousStep.artifactPath || '', content: previousMarkdown, maxInline: 240 }
  );

  return [
    rules,
    roleDesc,
    `【用户需求】\n${formatPromptExcerpt(prompt, promptFilePath)}`,
    clarBlock,
    briefBlock,
    historyBlock,
    prevRef,
    [
      '群聊回复仅输出精简两段（完整自包含方案请写入上方指定落盘文件）：',
      `## 上一版评审与打分（评审对象：评审 V${previousStep.reviewOrder}）`,
      '- **综合评分**：XX / 100（需求贴合：XX/25，现状准确：XX/25，架构合理：XX/25，落地可行：XX/25）；P0/P1 结论与修订策略（增量修正/推倒重设计）',
      '## 本棒核心改动摘要（3–6条精炼要点 + 完整方案落盘路径）',
    ].join('\n'),
  ].filter(Boolean).join('\n\n');
}

export function buildDispatchCheckpointPrompt({
  checkpoint,
  prompt,
  promptFilePath = '',
  projectDir,
  clarifications = [],
  reviewPlan = '',
  reviewPlanPath = '',
  operateReport = '',
  operateReportPath = '',
  auditReport = '',
  auditReportPath = '',
  reworkCount = 0,
  maxReworks = DEFAULT_MAX_REWORKS,
  previousFailedNote = '',
}) {
  const clarBlock = formatClarificationsBlock(clarifications);
  const reqBlock = `【用户需求】\n${formatPromptExcerpt(prompt, promptFilePath)}`;

  if (checkpoint === 'review_to_operate') {
    return [
      `【多智能体协作 · 调度员交接：评审 → 操作】默认目录：${projectDir}（严禁改业务代码）。${BRIEF_CHAT_RULE}`,
      '请先读取阶段 1 评审终稿文件，核查是否具备开发条件并提炼精炼《开发执行任务书》写入 briefing。默认全自动放行（action:"proceed"），仅致命缺失才 ask_user。',
      reqBlock,
      clarBlock,
      previousFailedNote ? `【前序异常】${previousFailedNote}` : '',
      formatArtifactRef('阶段 1 评审终稿', { filePath: reviewPlanPath, content: reviewPlan, maxInline: 240 }) || '【阶段 1 评审终稿】无有效产出',
      '简短 2-4 行说明后附末尾代码块：\n```collab-decision\n{"action":"proceed","summary":"一句话结论","briefing":"给操作智能体的核心任务清单与验收要求","questions":[]}\n```',
    ].filter(Boolean).join('\n\n');
  }

  if (checkpoint === 'operate_to_audit') {
    return [
      `【多智能体协作 · 调度员交接：操作 → 回检优化】默认目录：${projectDir}（严禁改代码）。${BRIEF_CHAT_RULE}`,
      '请先读取阶段 2 操作交付报告，核查落地与测试依据，整理《回检重点关注清单》写入 briefing。默认全自动放行（action:"proceed"）。',
      reqBlock,
      clarBlock,
      previousFailedNote ? `【前序异常】${previousFailedNote}` : '',
      formatArtifactRef('阶段 2 操作交付报告', { filePath: operateReportPath, content: operateReport, maxInline: 240 }) || '【阶段 2 操作交付报告】无',
      '简短 2-4 行说明后附末尾代码块：\n```collab-decision\n{"action":"proceed","summary":"一句话结论","briefing":"给回检智能体的重点排查项与回归测试要求","questions":[]}\n```',
    ].filter(Boolean).join('\n\n');
  }

  const canRework = reworkCount < maxReworks;
  return [
    `【多智能体协作 · 调度员终审检查点：验收与返工裁决】默认目录：${projectDir}；已返工 ${reworkCount}/${maxReworks}。${BRIEF_CHAT_RULE}`,
    canRework
      ? '请读取操作交付报告与回检优化报告：达标则 action:"finish" 并输出简明《最终交付总览》；若回检仍遗留未修完的 P0 阻断问题则 action:"rework" 并在 briefing 写精确返工清单。'
      : '已达返工上限：请读取操作交付报告与回检报告，达标则 action:"finish" 并列明总结/风险，确需拍板才 action:"ask_user"。',
    '重要：若 action:"finish"，务必在末尾 JSON 的 deliverables 数组列出全部最终成品的绝对路径，系统将自动通过 oneUI 主动发送给用户并支持导出！',
    reqBlock,
    clarBlock,
    formatArtifactRef('阶段 2 操作交付报告', { filePath: operateReportPath, content: operateReport, maxInline: 200 }),
    formatArtifactRef('阶段 3 回检优化报告', { filePath: auditReportPath, content: auditReport, maxInline: 200 }),
    '输出 3-6 行简明验收总览后附末尾代码块：\n```collab-decision\n{"action":"finish","summary":"一句话裁决","briefing":"交付要点或返工清单","deliverables":[{"path":"/绝对路径/成品文件名","name":"成品文件名","description":"一句话说明"}],"questions":[]}\n```',
  ].filter(Boolean).join('\n\n');
}

export function buildOperatePrompt({
  prompt,
  projectDir,
  promptFilePath = '',
  reportOutputPath = '',
  clarifications = [],
  reviewPlan = '',
  reviewPlanPath = '',
  dispatcherBriefing = '',
  dispatcherBriefingPath = '',
  reworkRound = 0,
}) {
  const isRework = reworkRound > 0;
  return [
    `【多智能体协作 · 阶段 2：${isRework ? `操作开发返工（第 ${reworkRound} 轮）` : '具体操作开发与交付'}】默认目录：${projectDir}（完整开发测试权限，不限目录范围）。`,
    `请先读取下方落盘的评审方案与调度任务书，严格落地编码、测试与验证，把全部源码与成品落盘为文件。仅遇高风险/不可逆选项时暂停询问用户。${BRIEF_CHAT_RULE}`,
    reportOutputPath
      ? `如报告较长可将详细报告写入 ${reportOutputPath}；群聊回复仅输出 150–400 字简报：①成品绝对路径清单；②核心改动；③实测结果；④风险。`
      : '完成后在群聊仅输出简明《操作开发与交付报告》（勿贴源码）：①成品绝对路径清单；②核心改动；③实测结果；④风险。',
    `【用户需求】\n${formatPromptExcerpt(prompt, promptFilePath)}`,
    formatClarificationsBlock(clarifications),
    formatArtifactRef(isRework ? '调度员返工修复清单' : '调度员开发执行任务书', { filePath: dispatcherBriefingPath, content: dispatcherBriefing, maxInline: 260 }),
    formatArtifactRef('阶段 1 评审终稿', { filePath: reviewPlanPath, content: reviewPlan, maxInline: 240 }),
  ].filter(Boolean).join('\n\n');
}

export function buildAuditPrompt({
  prompt,
  projectDir,
  promptFilePath = '',
  reportOutputPath = '',
  clarifications = [],
  reviewPlan = '',
  reviewPlanPath = '',
  operateReport = '',
  operateReportPath = '',
  dispatcherBriefing = '',
  dispatcherBriefingPath = '',
  reworkRound = 0,
}) {
  const isReAudit = reworkRound > 0;
  return [
    `【多智能体协作 · 阶段 3：${isReAudit ? `回检复审与优化（第 ${reworkRound} 轮返工后）` : '回检问题与优化验收'}】默认目录：${projectDir}（完整读写测试权限，不限目录范围）。`,
    `请先读取下方落盘的评审方案与操作交付报告，严格回检代码与产物。发现问题直接动手修复优化并重跑回归测试；仅无法当场修完的重大缺陷才标「遗留 P0 需返工」。${BRIEF_CHAT_RULE}`,
    reportOutputPath
      ? `如报告较长可将详细报告写入 ${reportOutputPath}；群聊回复仅输出 150–400 字简报：①P0/P1/P2 问题与已修复项；②回归测试结果；③最终成品绝对路径；④验收结论。`
      : '完成后在群聊仅输出简明《回检优化与验收报告》（勿贴源码）：①问题与修复项；②回归测试证据；③最终成品绝对路径；④验收结论。',
    `【用户需求】\n${formatPromptExcerpt(prompt, promptFilePath)}`,
    formatClarificationsBlock(clarifications),
    formatArtifactRef('调度员回检重点关注清单', { filePath: dispatcherBriefingPath, content: dispatcherBriefing, maxInline: 260 }),
    formatArtifactRef('阶段 1 评审方案', { filePath: reviewPlanPath, content: reviewPlan, maxInline: 200 }),
    formatArtifactRef('阶段 2 操作交付报告', { filePath: operateReportPath, content: operateReport, maxInline: 240 }),
  ].filter(Boolean).join('\n\n');
}

/* ==================== Git Snapshot & Usage Helpers ==================== */

async function fingerprintFile(fullPath) {
  try {
    const lst = await fs.lstat(fullPath);
    if (lst.isSymbolicLink()) return `symlink:${await fs.readlink(fullPath)}`;
    if (!lst.isFile()) return `other:${lst.mode}`;
    if (lst.size > GIT_FINGERPRINT_MAX_BYTES) return `large:${lst.size}:${Math.trunc(lst.mtimeMs)}`;
    const buf = await fs.readFile(fullPath);
    const hash = crypto.createHash('sha1').update(buf).digest('hex').slice(0, 16);
    return `file:${lst.size}:${hash}`;
  } catch (err) {
    if (err?.code === 'ENOENT') return 'missing';
    return `err:${err?.code || 'io'}`;
  }
}

async function defaultGitStatusSnapshot(cwd) {
  let repoRoot = '';
  try {
    const { stdout: topOut } = await execFileAsync('git', ['rev-parse', '--show-toplevel'], {
      cwd,
      timeout: 4000,
      maxBuffer: 256 * 1024,
    });
    repoRoot = String(topOut || '').trim();
    if (!repoRoot) return { status: 'not_git', isGitRepo: false, entries: new Map() };
  } catch (err) {
    const stderr = String(err?.stderr || '');
    if (/not a git repository/i.test(stderr)) {
      return { status: 'not_git', isGitRepo: false, entries: new Map() };
    }
    return { status: 'error', isGitRepo: false, error: err?.message || 'git rev-parse 失败', entries: new Map() };
  }

  let head = '';
  try {
    const { stdout: headOut } = await execFileAsync('git', ['rev-parse', '--verify', 'HEAD'], {
      cwd: repoRoot,
      timeout: 3000,
      maxBuffer: 64 * 1024,
    });
    head = String(headOut || '').trim();
  } catch (err) {
    const stderr = String(err?.stderr || '');
    if (!/needed a single revision|unknown revision|ambiguous argument 'HEAD'/i.test(stderr)) {
      return { status: 'error', isGitRepo: true, error: err?.message || 'git rev-parse HEAD 失败', entries: new Map() };
    }
  }

  try {
    const { stdout } = await execFileAsync('git', ['status', '--porcelain=v1', '-z', '--untracked-files=all'], {
      cwd: repoRoot,
      timeout: 8000,
      maxBuffer: 4 * 1024 * 1024,
    });
    const entries = new Map();
    const parts = String(stdout || '').split('\0');
    let count = 0;
    let truncated = false;
    for (let i = 0; i < parts.length; i++) {
      const rec = parts[i];
      if (!rec || rec.length < 4) continue;
      const code = rec.slice(0, 2);
      const file = rec.slice(3);
      if (code[0] === 'R' || code[0] === 'C') i += 1;
      if (!file) continue;
      let fp = '';
      if (count < GIT_FINGERPRINT_MAX_FILES) {
        fp = await fingerprintFile(path.join(repoRoot, file));
        count += 1;
      } else {
        truncated = true;
      }
      entries.set(file, `${code}|${fp}`);
    }
    return { status: 'ok', isGitRepo: true, repoRoot, head, truncated, entries };
  } catch (err) {
    return { status: 'error', isGitRepo: true, error: err?.message || 'git status 失败', entries: new Map() };
  }
}

function diffGitSnapshots(before, after) {
  if (!after || after.status === 'error' || before?.status === 'error') {
    return {
      status: 'error',
      isGitRepo: Boolean(after?.isGitRepo || before?.isGitRepo),
      clean: false,
      error: after?.error || before?.error || 'Git 巡检失败',
      changedFiles: [],
    };
  }
  if (!after.isGitRepo) {
    return { status: 'not_git', isGitRepo: false, clean: true, changedFiles: [] };
  }
  const prev = before?.entries instanceof Map ? before.entries : new Map();
  const next = after.entries instanceof Map ? after.entries : new Map();
  const changed = [];
  if (typeof before?.head === 'string' && typeof after?.head === 'string' && before.head !== after.head) {
    changed.push(`HEAD ${before.head.slice(0, 7) || '(none)'} -> ${after.head.slice(0, 7) || '(none)'}`);
  }
  for (const [file, sig] of next.entries()) {
    if (prev.get(file) !== sig) {
      const code = String(sig).split('|')[0].trim() || 'M';
      changed.push(`${code} ${file}`);
    }
  }
  for (const [file] of prev.entries()) {
    if (!next.has(file)) changed.push(`- ${file}`);
  }
  if (changed.length === 0 && (before?.truncated || after?.truncated)) {
    return {
      status: 'error',
      isGitRepo: true,
      clean: false,
      error: `工作区变更文件数超过 ${GIT_FINGERPRINT_MAX_FILES} 指纹上限，无法完整确认零改动`,
      changedFiles: [],
    };
  }
  return {
    status: 'ok',
    isGitRepo: true,
    repoRoot: after.repoRoot || before?.repoRoot || '',
    clean: changed.length === 0,
    changedFiles: changed.slice(0, 50),
  };
}

function summarizeUsage(usage) {
  if (!usage || typeof usage !== 'object') return null;
  const pick = (...keys) => {
    for (const k of keys) {
      const n = Number(usage[k]);
      if (Number.isFinite(n) && n >= 0) return n;
    }
    return null;
  };
  const input = pick('input_tokens', 'inputTokens', 'prompt_tokens');
  const output = pick('output_tokens', 'outputTokens', 'completion_tokens');
  const cached = pick('cached_input_tokens', 'cache_read_tokens', 'cachedInputTokens');
  const reasoning = pick('reasoning_tokens', 'reasoning_output_tokens');
  const total = pick('total_tokens', 'totalTokens')
    ?? ((input !== null || output !== null) ? (input || 0) + (output || 0) : null);
  if (input === null && output === null && total === null) return null;
  return {
    input_tokens: input ?? 0,
    output_tokens: output ?? 0,
    cached_tokens: cached ?? 0,
    reasoning_tokens: reasoning ?? 0,
    total_tokens: total ?? ((input || 0) + (output || 0)),
  };
}

function sumTaskUsage(steps) {
  let input = 0;
  let output = 0;
  let cached = 0;
  let reasoning = 0;
  let total = 0;
  let knownCount = 0;
  let finishedCount = 0;
  for (const r of steps || []) {
    if (r.status === 'done' || r.status === 'timeout') finishedCount += 1;
    if (r.usage && Number.isFinite(r.usage.total_tokens)) {
      knownCount += 1;
      input += Number(r.usage.input_tokens || 0);
      output += Number(r.usage.output_tokens || 0);
      cached += Number(r.usage.cached_tokens || 0);
      reasoning += Number(r.usage.reasoning_tokens || 0);
      total += Number(r.usage.total_tokens || 0);
    }
  }
  return {
    known: knownCount > 0,
    partial: finishedCount > 0 && knownCount < finishedCount,
    input_tokens: input,
    output_tokens: output,
    cached_tokens: cached,
    reasoning_tokens: reasoning,
    total_tokens: total,
  };
}

function deriveTaskTitle(prompt) {
  const firstLine = String(prompt || '').replace(/\s+/g, ' ').trim();
  if (!firstLine) return '多智能体协作';
  return firstLine.length > 36 ? firstLine.slice(0, 36) + '…' : firstLine;
}

function sleepAbortable(ms, signal) {
  const duration = Math.max(0, Number(ms) || 0);
  if (duration === 0 || signal?.aborted) return Promise.resolve();
  return new Promise((resolve) => {
    const onAbort = () => {
      clearTimeout(timer);
      resolve();
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, duration);
    timer.unref?.();
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

function raceWithBudget(promise, budgetMs, signal, timeoutMessage, { isPaused = null } = {}) {
  const ms = Math.max(1, Number(budgetMs) || 1);
  if (signal?.aborted) {
    return Promise.reject(Object.assign(new Error('用户已中止协作任务'), { cancelled: true }));
  }
  return new Promise((resolve, reject) => {
    let done = false;
    let remaining = ms;
    let armedAt = Date.now();
    let timer = null;
    const finish = (ok, val) => {
      if (done) return;
      done = true;
      if (timer) clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
      if (ok) resolve(val);
      else reject(val);
    };
    const onAbort = () => finish(false, Object.assign(new Error('用户已中止协作任务'), { cancelled: true }));
    const schedule = () => {
      if (done) return;
      armedAt = Date.now();
      timer = setTimeout(() => {
        if (done) return;
        if (typeof isPaused === 'function' && isPaused()) {
          // Wait while user interaction timer is paused; poll gently without consuming budget
          timer = setTimeout(schedule, 500);
          timer.unref?.();
          return;
        }
        remaining = Math.max(0, remaining - (Date.now() - armedAt));
        if (remaining > 50) {
          schedule();
          return;
        }
        finish(false, Object.assign(new Error(timeoutMessage), { timedOut: true }));
      }, Math.min(remaining, typeof isPaused === 'function' ? 1000 : remaining));
      timer.unref?.();
    };
    schedule();
    signal?.addEventListener('abort', onAbort, { once: true });
    Promise.resolve(promise).then(
      (val) => finish(true, val),
      (err) => finish(false, err)
    );
  });
}

/* ==================== Orchestrator Factory ==================== */

export function createCollabOrchestrator({
  store,
  adapters,
  backendLabels = {},
  gitSnapshot = defaultGitStatusSnapshot,
  busyRetryIntervalMs = BUSY_RETRY_INTERVAL_MS,
  busyRetryMaxWaitMs = BUSY_RETRY_MAX_WAIT_MS,
  stopConfirmTimeoutMs = STOP_CONFIRM_TIMEOUT_MS,
} = {}) {
  const subscribersByTask = new Map();
  const taskEventSeq = new Map();
  const liveStates = new Map();
  const activeRunPromises = new Set();
  const inFlightLifecycleOps = new Set();
  let activeTaskId = '';
  let waitingTaskId = '';
  let recentCompletedTaskId = '';
  let shuttingDown = false;

  const trackLifecycleOp = (promise) => {
    inFlightLifecycleOps.add(promise);
    const cleanup = () => { inFlightLifecycleOps.delete(promise); };
    promise.then(cleanup, cleanup);
    return promise;
  };

  const labelOf = (backend) => backendLabels[backend] || adapters?.BACKENDS?.[backend]?.label || backend;

  function nextSeq(taskId) {
    const next = (taskEventSeq.get(taskId) || 0) + 1;
    taskEventSeq.set(taskId, next);
    return next;
  }

  function removeSubscriber(taskId, sub) {
    if (!sub || sub.closed) return;
    sub.closed = true;
    sub.buffer = [];
    const subs = subscribersByTask.get(taskId);
    if (subs) {
      subs.delete(sub);
      if (subs.size === 0) subscribersByTask.delete(taskId);
    }
  }

  function deliverToSubscriber(taskId, sub, stamped) {
    if (sub.closed) return;
    if (!sub.ready) {
      if (stamped.type === 'step_delta' || stamped.type === 'step_status') {
        const prevIdx = sub.buffer.findIndex((x) => x.type === stamped.type && x.stepIndex === stamped.stepIndex);
        if (prevIdx >= 0) {
          sub.buffer[prevIdx] = stamped;
          return;
        }
      }
      if (sub.buffer.length >= 64) {
        // Drop oldest replaceable delta/status/tool event to keep memory bounded
        const dropIdx = sub.buffer.findIndex((x) => x.type === 'step_delta' || x.type === 'step_status' || x.type === 'step_tool');
        if (dropIdx >= 0) sub.buffer.splice(dropIdx, 1);
        else sub.buffer.shift();
      }
      sub.buffer.push(stamped);
      return;
    }
    if (stamped.seq && stamped.seq <= sub.lastSeq) return;
    if (stamped.type === 'task_done') {
      if (sub.terminalSent) return;
      sub.terminalSent = true;
    }
    if (stamped.seq) sub.lastSeq = stamped.seq;
    try {
      sub.listener(stamped);
    } catch {
      removeSubscriber(taskId, sub);
      return;
    }
    if (stamped.type === 'task_done') {
      removeSubscriber(taskId, sub);
    }
  }

  function emitTaskEvent(taskId, event, { persist = true } = {}) {
    const stamped = { ...event, taskId, seq: nextSeq(taskId), ts: Date.now() };
    if (persist) {
      void store.appendTaskEvent(taskId, stamped).catch(() => {});
    }
    const subs = subscribersByTask.get(taskId);
    if (!subs || !subs.size) return;
    for (const sub of [...subs]) {
      deliverToSubscriber(taskId, sub, stamped);
    }
  }

  async function safeGitSnapshot(cwd) {
    try {
      const snap = await gitSnapshot(cwd);
      if (!snap || typeof snap !== 'object') {
        return { status: 'error', isGitRepo: false, error: 'Git 快照返回无效结果', entries: new Map() };
      }
      return {
        status: snap.status || (snap.isGitRepo ? 'ok' : 'not_git'),
        isGitRepo: Boolean(snap.isGitRepo),
        error: snap.error || '',
        entries: snap.entries instanceof Map ? snap.entries : new Map(),
      };
    } catch (err) {
      return { status: 'error', isGitRepo: false, error: err?.message || 'Git 巡检异常', entries: new Map() };
    }
  }

  async function buildFullTaskDetail(taskId) {
    const meta = await store.readTaskMeta(taskId);
    if (!meta) return null;
    const live = liveStates.get(taskId);
    const rawItems = Array.isArray(meta.steps) ? meta.steps : (Array.isArray(meta.rounds) ? meta.rounds : []);
    const steps = [];
    for (let i = 0; i < rawItems.length; i++) {
      const s = rawItems[i];
      let content = '';
      if (live && live.currentStepIndex === i && live.liveText) {
        content = live.liveText;
      } else if (s.artifactFile) {
        content = await store.readTaskMarkdown(taskId, s.artifactFile);
      }
      steps.push({
        ...s,
        content,
        toolSteps: live && live.currentStepIndex === i ? [...live.liveSteps] : (s.toolSteps || s.steps || []),
        statusLabel: live && live.currentStepIndex === i ? live.liveStatusLabel : (s.statusLabel || ''),
      });
    }
    const finalContent = meta.finalFile ? await store.readTaskMarkdown(taskId, meta.finalFile) : '';
    return {
      ...meta,
      steps,
      finalContent,
      usageSummary: sumTaskUsage(rawItems),
    };
  }

  async function hasTask(taskId) {
    if (!isValidCollabTaskId(taskId)) return false;
    return Boolean(await store.readTaskMeta(taskId).catch(() => null));
  }

  async function init() {
    const recovered = await store.recoverStaleLockAndTasks();
    if (recovered.length) {
      console.log(`[one-ui] collab recovered ${recovered.length} interrupted task(s): ${recovered.join(', ')}`);
    }
    // Check if there is a persisted waiting_user dispatcher task across restart
    const summaries = await store.listTaskSummaries(10).catch(() => []);
    const waiting = summaries.find((t) => t.status === 'waiting_user');
    if (waiting) waitingTaskId = waiting.id;
  }

  async function getConfigPayload() {
    const [cfgRes, workspace] = await Promise.all([
      store.readConfigResult(),
      store.listWorkspaceProjects(),
    ]);
    return {
      ok: true,
      config: cfgRes.config,
      configCorrupt: cfgRes.corrupt,
      configError: cfgRes.error || '',
      workspaceDir: workspace.workspaceDir,
      projects: workspace.projects,
      limits: {
        minReviewSlots: MIN_REVIEW_SLOTS,
        maxReviewSlots: MAX_REVIEW_SLOTS,
        defaultStepTimeoutSec: DEFAULT_STEP_TIMEOUT_SEC,
        defaultMaxReworks: DEFAULT_MAX_REWORKS,
        maxAllowedReworks: MAX_ALLOWED_REWORKS,
      },
    };
  }

  async function saveConfigPayload(body) {
    const saved = await store.saveConfig(body);
    return { ok: true, config: saved };
  }

  async function getActiveStatus() {
    const activeCandidateId = activeTaskId || waitingTaskId;
    if (activeCandidateId) {
      const meta = await store.readTaskMeta(activeCandidateId).catch(() => null);
      if (meta && ['running', 'waiting_user'].includes(meta.status)) {
        const live = liveStates.get(activeCandidateId);
        const items = Array.isArray(meta.steps) ? meta.steps : (meta.rounds || []);
        return {
          ok: true,
          active: {
            ...meta,
            liveStatusLabel: live?.liveStatusLabel || '',
            usageSummary: sumTaskUsage(items),
          },
          recent: null,
        };
      }
      if (waitingTaskId === activeCandidateId) waitingTaskId = '';
    }
    let lock = null;
    try { lock = await store.readActiveLock(); } catch {}
    if (lock?.taskId && !lock.stale) {
      const meta = await store.readTaskMeta(lock.taskId).catch(() => null);
      if (meta && ['running', 'waiting_user'].includes(meta.status)) {
        const items = Array.isArray(meta.steps) ? meta.steps : (meta.rounds || []);
        return { ok: true, active: { ...meta, usageSummary: sumTaskUsage(items) }, recent: null };
      }
    }
    let recent = null;
    if (recentCompletedTaskId) {
      const meta = await store.readTaskMeta(recentCompletedTaskId).catch(() => null);
      if (meta) {
        const items = Array.isArray(meta.steps) ? meta.steps : (meta.rounds || []);
        recent = { ...meta, usageSummary: sumTaskUsage(items) };
      }
    }
    return { ok: true, active: null, recent };
  }

  function dismissRecent(taskId = '') {
    if (!taskId || recentCompletedTaskId === taskId) recentCompletedTaskId = '';
    return { ok: true };
  }

  async function confirmSessionStopped(backend, sessionId, maxWaitMs = stopConfirmTimeoutMs) {
    let stopError = '';
    try {
      await raceWithBudget(adapters.stopSession(backend, sessionId), Math.min(3000, maxWaitMs), null, '停止请求超时');
    } catch (err) {
      stopError = err?.message || '调用停止接口失败';
    }
    if (typeof adapters.isSessionRunning !== 'function') {
      return { confirmed: !stopError, error: stopError };
    }
    const deadline = Date.now() + Math.max(200, maxWaitMs);
    while (Date.now() < deadline) {
      try {
        if (!adapters.isSessionRunning(backend, sessionId)) {
          return { confirmed: true, error: '' };
        }
      } catch (err) {
        return { confirmed: false, error: err?.message || '检查会话停止状态异常' };
      }
      await new Promise((r) => setTimeout(r, STOP_CONFIRM_POLL_MS));
    }
    let stillRunning = true;
    try {
      stillRunning = Boolean(adapters.isSessionRunning(backend, sessionId));
    } catch (err) {
      return { confirmed: false, error: err?.message || '最终检查会话停止状态异常' };
    }
    return {
      confirmed: !stillRunning,
      error: stillRunning ? (stopError || '等待超时后智能体会话仍在运行，未确认已停止') : stopError,
    };
  }

  async function ensureNoUnconfirmedZombieRuns() {
    if (typeof store.readUnconfirmedStops !== 'function') return;
    const list = await store.readUnconfirmedStops().catch(() => []);
    for (const item of list) {
      let runningNow = false;
      if (typeof adapters.isSessionRunning === 'function') {
        try {
          runningNow = Boolean(adapters.isSessionRunning(item.backend, item.sessionId));
        } catch {
          runningNow = true;
        }
      }
      if (runningNow) {
        const recheck = await confirmSessionStopped(item.backend, item.sessionId, 1500);
        if (!recheck.confirmed) {
          throw new CollabStoreError(409, `检测到未确认停止的遗留智能体会话（${item.backend}/${item.sessionId}），为防止并发操作项目已暂停启动，请稍后再试`, {
            code: 'COLLAB_UNCONFIRMED_STOP',
            backend: item.backend,
            sessionId: item.sessionId,
          });
        }
      }
      await store.clearUnconfirmedStop?.(item.backend, item.sessionId).catch(() => {});
    }
  }

  /* ==================== Single Agent Step Runner (with Native Pause-for-User Support) ==================== */

  async function executeAgentStep(task, stepIndex, promptText, live, { checkGit = false } = {}) {
    const step = task.steps[stepIndex];
    const stepStartedAt = Date.now();
    const timeoutMs = (task.roundTimeoutSec || DEFAULT_STEP_TIMEOUT_SEC) * 1000;
    let remainingBudgetMs = timeoutMs;
    let timerArmedAt = stepStartedAt;
    let timerPaused = false;
    let phaseTimer = null;

    const roundAbort = new AbortController();
    const currentRemainingMs = () => {
      if (timerPaused) return Math.max(1000, remainingBudgetMs);
      return Math.max(1, remainingBudgetMs - (Date.now() - timerArmedAt));
    };

    const baselineGit = checkGit ? await safeGitSnapshot(task.projectDir) : null;

    step.status = 'running';
    step.startedAt = new Date(stepStartedAt).toISOString();
    step.finishedAt = '';
    step.durationMs = null;
    step.error = '';
    step.warning = '';
    step.pendingQuestion = null;
    task.currentStepIndex = stepIndex;
    task.currentPhase = step.phase;
    task.status = 'running';
    task.pendingInteraction = null;
    task.updatedAt = step.startedAt;

    live.currentStepIndex = stepIndex;
    live.liveText = '';
    live.liveSteps = [];
    live.liveStatusLabel = `${step.backendLabel} 准备中…`;
    live.activeBackend = step.backend;
    live.activeSessionId = '';
    live.abortStep = () => roundAbort.abort();
    live.onNativeQuestionAnswered = null;

    await store.writeTaskMeta(task.id, task);
    emitTaskEvent(task.id, {
      type: 'step_start',
      stepIndex,
      step: { ...step, content: '', toolSteps: [] },
      currentPhase: task.currentPhase,
    });

    const shortTitle = task.title.slice(0, 16);
    const sessionTitle = `[协作 · ${shortTitle}] ${step.label}`;
    let sessionId = '';
    let stopUnconfirmed = false;
    let stopConfirmError = '';

    try {
      if (live.cancelled || shuttingDown) {
        throw Object.assign(new Error('用户已中止协作任务'), { cancelled: true });
      }
      const created = await raceWithBudget(
        adapters.createSession(step.backend, {
          title: sessionTitle,
          model: step.model,
          effort: step.effort,
          cwd: task.projectDir,
          hiddenInList: true,
          collabTaskId: task.id,
        }),
        currentRemainingMs(),
        roundAbort.signal,
        `创建智能体会话超过 ${task.roundTimeoutSec} 秒时限`
      );
      sessionId = created?.session?.id || '';
      if (!sessionId) throw new Error('未能创建智能体会话');
      step.sessionId = sessionId;
      live.activeSessionId = sessionId;
      await store.writeTaskMeta(task.id, task);
      emitTaskEvent(task.id, {
        type: 'step_session',
        stepIndex,
        backend: step.backend,
        sessionId,
      });

      let settled = false;
      let sendStarted = false;
      let sendDispatched = false;
      let stopping = false;
      let timedOut = false;
      let lastError = '';
      let doneFinalText = null;
      let lastUsage = null;
      let explicitCompleted = false;
      let unsubscribe = null;
      let deltaTimer = null;
      let dirtyDelta = false;
      let settlePromise;
      const runPromise = new Promise((resolve) => { settlePromise = resolve; });

      const flushDelta = () => {
        if (deltaTimer) {
          clearTimeout(deltaTimer);
          deltaTimer = null;
        }
        if (!dirtyDelta || settled) return;
        dirtyDelta = false;
        emitTaskEvent(task.id, {
          type: 'step_delta',
          stepIndex,
          text: live.liveText,
        }, { persist: false });
      };

      const scheduleDelta = () => {
        dirtyDelta = true;
        if (deltaTimer) return;
        deltaTimer = setTimeout(flushDelta, DELTA_BROADCAST_INTERVAL_MS);
        deltaTimer.unref?.();
      };

      const detachSubscription = () => {
        if (unsubscribe) {
          const fn = unsubscribe;
          unsubscribe = null;
          try { fn(); } catch {}
        }
      };

      const disarmPhaseTimer = () => {
        if (phaseTimer) {
          clearTimeout(phaseTimer);
          phaseTimer = null;
        }
      };

      const triggerStopAndFinish = (reasonStatus, reasonError, statusLabel) => {
        if (settled || stopping) return;
        stopping = true;
        disarmPhaseTimer();
        if (statusLabel) {
          live.liveStatusLabel = statusLabel;
          emitTaskEvent(task.id, { type: 'step_status', stepIndex, statusLabel });
        }
        void (async () => {
          try {
            const stopped = await confirmSessionStopped(step.backend, sessionId, stopConfirmTimeoutMs);
            if (!stopped.confirmed) {
              stopUnconfirmed = true;
              stopConfirmError = stopped.error;
            }
          } catch (err) {
            stopUnconfirmed = true;
            stopConfirmError = err?.message || '确认停止过程异常';
          } finally {
            finishRun(reasonStatus, reasonError);
          }
        })();
      };

      const armPhaseTimer = () => {
        disarmPhaseTimer();
        if (settled || stopping || timerPaused) return;
        timerArmedAt = Date.now();
        const ms = Math.max(1, remainingBudgetMs);
        phaseTimer = setTimeout(() => {
          if (settled || stopping || timerPaused) return;
          timedOut = true;
          triggerStopAndFinish(
            'timeout',
            `单步执行超过 ${task.roundTimeoutSec} 秒时限`,
            `本步超过 ${task.roundTimeoutSec}s 时限，正在停止并确认状态…`
          );
        }, ms);
        phaseTimer.unref?.();
      };

      const pauseForUserQuestion = (question) => {
        if (settled || stopping) return;
        if (!question || question.mode !== 'request' || question.status !== 'pending' || !question.isBlocking) return;
        if (step.pendingQuestion?.id === question.id && task.status === 'waiting_user') return;

        // Pause timeout clock preserving real remaining budget (no artificial inflation)
        if (!timerPaused) {
          remainingBudgetMs = Math.max(1000, remainingBudgetMs - (Date.now() - timerArmedAt));
          timerPaused = true;
          disarmPhaseTimer();
        }
        const interactionId = `int-${crypto.randomBytes(6).toString('hex')}`;
        step.status = 'waiting_user';
        step.pendingQuestion = question;
        step.statusLabel = '等待你确认选择…';
        live.liveStatusLabel = '等待你确认选择…';
        task.status = 'waiting_user';
        task.pendingInteraction = {
          interactionId,
          kind: 'native_question',
          stepIndex,
          backend: step.backend,
          sessionId,
          question,
          createdAt: new Date().toISOString(),
        };
        live.activeQuestion = {
          interactionId,
          questionId: question.id,
          stepIndex,
          backend: step.backend,
          sessionId,
          submitting: false,
          consumed: false,
        };
        task.updatedAt = new Date().toISOString();
        void store.writeTaskMeta(task.id, task).catch(() => {});
        emitTaskEvent(task.id, {
          type: 'waiting_user',
          stepIndex,
          interactionId,
          interaction: task.pendingInteraction,
        });
      };

      const resumeAfterQuestionAnswered = (clarification = null, answeredInteractionId = '') => {
        const activeIntId = answeredInteractionId || task.pendingInteraction?.interactionId || live.activeQuestion?.interactionId || '';
        if (live.activeQuestion && (!answeredInteractionId || live.activeQuestion.interactionId === answeredInteractionId)) {
          live.activeQuestion.consumed = true;
          live.activeQuestion.submitting = false;
        }
        if (clarification) {
          task.userClarifications = Array.isArray(task.userClarifications) ? task.userClarifications : [];
          task.userClarifications.push(clarification);
        }
        if (!timerPaused && task.status !== 'waiting_user') {
          if (clarification) void store.writeTaskMeta(task.id, task).catch(() => {});
          return;
        }
        timerPaused = false;
        step.status = 'running';
        step.pendingQuestion = null;
        step.statusLabel = `已收到你的选择，${step.backendLabel} 继续执行…`;
        live.liveStatusLabel = step.statusLabel;
        task.status = 'running';
        task.pendingInteraction = null;
        task.updatedAt = new Date().toISOString();
        void store.writeTaskMeta(task.id, task).catch(() => {});
        armPhaseTimer();
        emitTaskEvent(task.id, {
          type: 'user_answered',
          stepIndex,
          interactionId: activeIntId,
          statusLabel: step.statusLabel,
          ...(clarification ? { clarification } : {}),
        });
      };

      live.onNativeQuestionAnswered = resumeAfterQuestionAnswered;

      const finishRun = (status, errMsg = '') => {
        if (settled) return;
        settled = true;
        disarmPhaseTimer();
        if (deltaTimer) {
          clearTimeout(deltaTimer);
          deltaTimer = null;
        }
        detachSubscription();
        settlePromise({ status, error: errMsg || lastError });
      };

      const onSessionEvent = (ev) => {
        if (settled || !ev || typeof ev !== 'object') return;
        // Ignore stale terminal/idle events emitted before we initiate sendMessage for this step
        if (!sendStarted && (ev.type === 'idle' || ev.type === 'done' || (ev.type === 'snapshot' && ev.done))) return;

        if (ev.type === 'snapshot') {
          if (typeof ev.text === 'string') {
            live.liveText = ev.text;
            scheduleDelta();
          }
          if (Array.isArray(ev.steps)) live.liveSteps = ev.steps.slice(0, 150);
          if (ev.statusLabel && !timerPaused) live.liveStatusLabel = ev.statusLabel;
          if (Array.isArray(ev.questions)) {
            const pendingQ = ev.questions.find((q) => q?.mode === 'request' && q?.status === 'pending' && q?.isBlocking);
            if (pendingQ) {
              pauseForUserQuestion(pendingQ);
            } else if (step.pendingQuestion) {
              const curQ = ev.questions.find((q) => q?.id === step.pendingQuestion?.id);
              if (!curQ || curQ.status !== 'pending') {
                resumeAfterQuestionAnswered();
              }
            }
          }
          if (ev.done) {
            flushDelta();
            if (stopping) return; // Let single confirmSessionStopped flow settle the run
            if (live.cancelled || shuttingDown) return finishRun('cancelled', '用户已中止');
            if (timedOut) return finishRun('timeout', `单步执行超过 ${task.roundTimeoutSec} 秒时限`);
            if (ev.error) return finishRun('error', ev.error);
            explicitCompleted = true;
            return finishRun('done', '');
          }
          return;
        }
        if (ev.type === 'delta' && typeof ev.text === 'string') {
          live.liveText += ev.text;
          scheduleDelta();
          return;
        }
        if (ev.type === 'text_replace' && typeof ev.text === 'string') {
          live.liveText = ev.text;
          scheduleDelta();
          return;
        }
        if (ev.type === 'step' && ev.step) {
          const idx = ev.step.key ? live.liveSteps.findIndex((s) => s.key === ev.step.key) : -1;
          if (idx >= 0) live.liveSteps[idx] = ev.step;
          else if (live.liveSteps.length < 150) live.liveSteps.push(ev.step);
          if (ev.statusLabel && !timerPaused) live.liveStatusLabel = ev.statusLabel;
          emitTaskEvent(task.id, {
            type: 'step_tool',
            stepIndex,
            toolStep: ev.step,
            statusLabel: live.liveStatusLabel,
          });
          return;
        }
        if (ev.type === 'status' && ev.label) {
          if (!timerPaused) {
            live.liveStatusLabel = ev.label;
            emitTaskEvent(task.id, { type: 'step_status', stepIndex, statusLabel: ev.label });
          }
          return;
        }
        if (ev.type === 'question' && ev.question) {
          if (ev.question.mode === 'request' && ev.question.status === 'pending' && ev.question.isBlocking) {
            pauseForUserQuestion(ev.question);
          } else if (ev.question.status && ev.question.status !== 'pending' && step.pendingQuestion?.id === ev.question.id) {
            resumeAfterQuestionAnswered();
          }
          return;
        }
        if (ev.type === 'error') {
          lastError = String(ev.message || '执行失败');
          return;
        }
        if (ev.type === 'done') {
          if (typeof ev.finalText === 'string') {
            doneFinalText = ev.finalText;
            live.liveText = ev.finalText;
          }
          if (ev.usage) lastUsage = ev.usage;
          flushDelta();
          if (stopping) return; // Record final evidence only; stop confirmation owns settlement
          if (live.cancelled || shuttingDown) return finishRun('cancelled', '用户已中止');
          if (timedOut) return finishRun('timeout', `单步执行超过 ${task.roundTimeoutSec} 秒时限`);
          if (ev.status === 'error' || ev.error) return finishRun('error', ev.error || lastError || '执行失败');
          if (ev.status === 'cancelled') return finishRun('cancelled', '本步被取消');
          explicitCompleted = true;
          return finishRun('done', '');
        }
        if (ev.type === 'idle') {
          if (!sendDispatched || stopping) return;
          flushDelta();
          finishRun('idle', '');
        }
      };

      const attachSubscription = () => {
        if (settled || unsubscribe) return;
        const unsub = adapters.subscribeSessionEvents(step.backend, sessionId, onSessionEvent);
        if (settled) {
          try { unsub?.(); } catch {}
          return;
        }
        unsubscribe = typeof unsub === 'function' ? unsub : null;
      };

      attachSubscription();

      const waitDeadline = Date.now() + Math.min(currentRemainingMs(), busyRetryMaxWaitMs);
      while (true) {
        if (settled) break;
        if (live.cancelled || shuttingDown) {
          detachSubscription();
          throw Object.assign(new Error('用户已中止协作任务'), { cancelled: true });
        }
        if (currentRemainingMs() <= 1 && !timerPaused) {
          detachSubscription();
          throw Object.assign(new Error(`单步等待发送超过 ${task.roundTimeoutSec} 秒时限`), { timedOut: true });
        }
        try {
          sendStarted = true;
          await raceWithBudget(
            adapters.sendMessage(step.backend, sessionId, {
              text: promptText,
              model: step.model || undefined,
              effort: step.effort || undefined,
            }),
            currentRemainingMs(),
            roundAbort.signal,
            `发送消息给 ${step.backendLabel} 超过 ${task.roundTimeoutSec} 秒时限`,
            { isPaused: () => timerPaused }
          );
          sendDispatched = true;
          break;
        } catch (err) {
          sendStarted = false;
          if (err?.cancelled || err?.timedOut || live.cancelled || shuttingDown) {
            detachSubscription();
            throw err;
          }
          const code = err?.details?.code || err?.code;
          const isConcurrencyBusy = code === 'MAX_RUNS_EXCEEDED'
            || (err?.status === 429 && /同时运行的任务过多|满载|MAX_RUNS_EXCEEDED/i.test(String(err?.message || '')));
          const remainWait = Math.min(waitDeadline - Date.now(), currentRemainingMs());
          if (isConcurrencyBusy && remainWait > 0) {
            live.liveStatusLabel = `${step.backendLabel} 并发名额已满，等待空闲中…`;
            emitTaskEvent(task.id, { type: 'step_status', stepIndex, statusLabel: live.liveStatusLabel });
            await sleepAbortable(Math.min(busyRetryIntervalMs, remainWait), roundAbort.signal);
            if (Date.now() >= waitDeadline) {
              detachSubscription();
              throw err;
            }
            continue;
          }
          detachSubscription();
          throw err;
        }
      }

      if (!settled && !unsubscribe) attachSubscription();
      if (!settled && !unsubscribe) finishRun('idle', '');

      const onRoundAbort = () => {
        if (settled) return;
        triggerStopAndFinish('cancelled', '用户已中止', '正在中止并确认停止…');
      };
      roundAbort.signal.addEventListener('abort', onRoundAbort, { once: true });

      if (!settled) armPhaseTimer();
      const runOutcome = await runPromise;
      disarmPhaseTimer();
      roundAbort.signal.removeEventListener('abort', onRoundAbort);

      // Reconcile authoritative persisted assistant reply
      let authoritativeText = doneFinalText;
      let finalUsage = lastUsage;
      let finalSteps = [...live.liveSteps];
      let detailAssistantStatus = '';
      let detailAssistantError = '';
      try {
        const detail = await raceWithBudget(
          adapters.getSessionDetail(step.backend, sessionId, { prefetch: true }),
          5000,
          null,
          '读取会话终态详情超时'
        );
        const lastAssistant = [...(detail?.messages || [])].reverse().find((m) => m.role === 'assistant');
        if (lastAssistant) {
          detailAssistantStatus = String(lastAssistant.status || '');
          detailAssistantError = String(lastAssistant.error || '');
          if (typeof lastAssistant.content === 'string') authoritativeText = lastAssistant.content;
          if (!finalUsage && lastAssistant.usage) finalUsage = lastAssistant.usage;
          if (!finalSteps.length && Array.isArray(lastAssistant.steps)) finalSteps = lastAssistant.steps.slice(0, 150);
        }
      } catch {}

      const finalText = authoritativeText !== null && authoritativeText !== undefined
        ? authoritativeText
        : live.liveText;

      if (checkGit) {
        step.gitCheck = diffGitSnapshots(baselineGit, await safeGitSnapshot(task.projectDir));
      }

      // Compute terminal status in a single unified pass AFTER async git snapshot completes
      let resolvedStatus = 'error';
      let resolvedError = runOutcome.error || detailAssistantError || '';
      if (stopUnconfirmed) {
        resolvedStatus = 'interrupted';
        resolvedError = `${resolvedError ? resolvedError + '；' : ''}未确认底层智能体已停止：${stopConfirmError}`;
      } else if (live.cancelled || shuttingDown) {
        resolvedStatus = shuttingDown && !live.cancelled ? 'interrupted' : 'cancelled';
        resolvedError = shuttingDown && !live.cancelled ? '服务正在关闭' : '用户已中止';
      } else if (timedOut || runOutcome.status === 'timeout') {
        resolvedStatus = 'timeout';
        resolvedError = resolvedError || `单步执行超过 ${task.roundTimeoutSec} 秒时限`;
      } else if (runOutcome.status === 'error' || detailAssistantStatus === 'error') {
        resolvedStatus = 'error';
        resolvedError = resolvedError || '执行失败';
      } else if (runOutcome.status === 'cancelled' || detailAssistantStatus === 'cancelled') {
        resolvedStatus = 'cancelled';
        resolvedError = resolvedError || '本步被取消';
      } else if ((explicitCompleted || detailAssistantStatus === 'ok') && finalText.trim()) {
        resolvedStatus = 'done';
        resolvedError = '';
      } else {
        resolvedStatus = 'error';
        resolvedError = resolvedError || '智能体未返回有效完成结果';
      }

      const finishedAt = Date.now();
      step.finishedAt = new Date(finishedAt).toISOString();
      step.durationMs = Math.max(0, finishedAt - stepStartedAt);
      step.usage = summarizeUsage(finalUsage);
      step.toolSteps = finalSteps;
      step.pendingQuestion = null;
      task.pendingInteraction = null;

      if (resolvedStatus === 'done') {
        const saved = await store.writeStepMarkdown(task.id, stepIndex, step.kind, step.backend, finalText, { partial: false });
        step.artifactFile = saved.filename;
        step.artifactPath = saved.filePath;
        step.status = 'done';
        step.statusLabel = '已完成';
        step.error = '';

        if (step.phase === 'review' && !step.isEffectiveFirst) {
          const parsed = parseRoundReviewMeta(finalText);
          step.score = parsed.score;
          step.subScores = parsed.subScores;
          step.strategy = parsed.strategy;
          step.changeSummary = parsed.changeSummary;
        }
        if (step.phase === 'preflight' || step.phase === 'dispatch') {
          step.decision = parseDispatcherDecision(finalText);
        }
      } else {
        if (finalText && finalText.trim()) {
          const saved = await store.writeStepMarkdown(task.id, stepIndex, step.kind, step.backend, finalText, { partial: true });
          step.artifactFile = saved.filename;
          step.artifactPath = saved.filePath;
        }
        step.status = resolvedStatus;
        step.error = resolvedError;
        step.statusLabel = resolvedStatus === 'timeout'
          ? '已超时'
          : resolvedStatus === 'cancelled'
            ? '已中止'
            : resolvedStatus === 'interrupted'
              ? '未确认停止'
              : '执行失败';
      }
    } catch (err) {
      if (sessionId && (err?.timedOut || err?.cancelled || live.cancelled || shuttingDown)) {
        const stopped = await confirmSessionStopped(step.backend, sessionId, stopConfirmTimeoutMs);
        if (!stopped.confirmed) {
          stopUnconfirmed = true;
          stopConfirmError = stopped.error;
        }
      }
      const finishedAt = Date.now();
      step.finishedAt = new Date(finishedAt).toISOString();
      step.durationMs = Math.max(0, finishedAt - stepStartedAt);
      step.pendingQuestion = null;
      task.pendingInteraction = null;
      if (stopUnconfirmed) {
        step.status = 'interrupted';
        step.statusLabel = '未确认停止';
        step.error = `${err?.message || '本步中止'}；未确认停止：${stopConfirmError}`;
      } else if (live.cancelled || err?.cancelled) {
        step.status = 'cancelled';
        step.statusLabel = '已中止';
        step.error = '用户已中止';
      } else if (err?.timedOut) {
        step.status = 'timeout';
        step.statusLabel = '已超时';
        step.error = err.message || `单步执行超过 ${task.roundTimeoutSec} 秒时限`;
      } else {
        step.status = 'error';
        step.statusLabel = '执行失败';
        step.error = err?.message || '本步执行异常';
      }
      if (checkGit) {
        step.gitCheck = diffGitSnapshots(baselineGit, await safeGitSnapshot(task.projectDir));
      }
    } finally {
      live.abortStep = null;
      live.onNativeQuestionAnswered = null;
      live.activeQuestion = null;
      live.activeBackend = '';
      live.activeSessionId = '';
    }

    if (stopUnconfirmed) {
      live.abortSequenceReason = `步骤「${step.label}」停止未确认（${stopConfirmError}），已中断后续流程以防并发重叠`;
      if (sessionId && typeof store.recordUnconfirmedStop === 'function') {
        await store.recordUnconfirmedStop({ backend: step.backend, sessionId, taskId: task.id }).catch(() => {});
      }
    }

    task.updatedAt = new Date().toISOString();
    await store.writeTaskMeta(task.id, task);
    const contentForEvent = step.artifactFile
      ? await store.readTaskMarkdown(task.id, step.artifactFile)
      : live.liveText;

    emitTaskEvent(task.id, {
      type: 'step_done',
      stepIndex,
      step: { ...step, content: contentForEvent },
      finalStepIndex: task.finalStepIndex,
      usageSummary: sumTaskUsage(task.steps),
    });

    return {
      ok: step.status === 'done',
      step,
      content: contentForEvent,
    };
  }

  function makeStepRecord({ phase, kind, label, slot, reviewOrder = null, reworkRound = 0, isEffectiveFirst = false }) {
    return {
      id: `st-${Date.now().toString(36)}-${crypto.randomBytes(2).toString('hex')}`,
      phase,
      kind,
      label,
      backend: slot.backend,
      backendLabel: labelOf(slot.backend),
      model: slot.model || '',
      effort: slot.effort || '',
      reviewOrder,
      reworkRound,
      isEffectiveFirst,
      status: 'pending',
      statusLabel: '排队中',
      sessionId: '',
      artifactFile: '',
      artifactPath: '',
      score: null,
      subScores: undefined,
      strategy: undefined,
      changeSummary: '',
      decision: null,
      gitCheck: null,
      usage: null,
      toolSteps: [],
      pendingQuestion: null,
      startedAt: '',
      finishedAt: '',
      durationMs: null,
      error: '',
      warning: '',
    };
  }

  /* ==================== Pipeline State Machine Driver ==================== */

  async function runPipeline(task) {
    const live = {
      currentStepIndex: -1,
      liveText: '',
      liveSteps: [],
      liveStatusLabel: '正在初始化流水线…',
      cancelled: false,
      abortSequenceReason: '',
      activeBackend: '',
      activeSessionId: '',
      abortStep: null,
      onNativeQuestionAnswered: null,
      activeQuestion: null,
      promise: null,
    };
    liveStates.set(task.id, live);
    activeTaskId = task.id;
    if (waitingTaskId === task.id) waitingTaskId = '';

    let lockReleased = false;
    const releaseLockOnce = async () => {
      if (lockReleased) return;
      lockReleased = true;
      await store.releaseActiveLock(task.id).catch((err) => {
        console.error(`[one-ui] collab releaseActiveLock error (${task.id}):`, err?.message || err);
      });
      liveStates.delete(task.id);
      if (activeTaskId === task.id) activeTaskId = '';
    };

    const appendAndRunStep = async (stepSpec, promptText, opts = {}) => {
      const idx = task.steps.length;
      task.steps.push(makeStepRecord(stepSpec));
      return executeAgentStep(task, idx, promptText, live, opts);
    };

    const pauseForDispatcherQuestions = async ({ stepIndex, checkpoint, checkpointLabel, summary, questions, currentCursor, nextCursor }) => {
      const interactionId = `int-${crypto.randomBytes(6).toString('hex')}`;
      const effectiveQuestions = Array.isArray(questions) && questions.length
        ? questions
        : [{
            id: 'confirm_continue',
            header: '调度确认',
            title: summary || '调度员提示需要你确认后再继续，请补充指令或选择按推荐继续：',
            options: [{ label: '按推荐方案继续推进', description: '' }],
            allowFreeText: true,
            multiSelect: false,
          }];
      let pausedCommitted = false;
      await store.withTaskLock(task.id, async () => {
        // Re-check cancel/shutdown inside lock so concurrent stopTask is never lost
        if (live.cancelled || shuttingDown || live.abortSequenceReason) return;
        const nowIso = new Date().toISOString();
        task.status = 'waiting_user';
        task.currentStepIndex = -1;
        // Keep cursor on CURRENT checkpoint; only advance to resumeCursor AFTER user submits answer!
        if (currentCursor) task.cursor = currentCursor;
        task.pendingInteraction = {
          interactionId,
          kind: 'dispatcher_questions',
          stepIndex,
          checkpoint,
          checkpointLabel,
          summary: summary || '调度员在推进前需要你确认以下关键问题：',
          questions: effectiveQuestions,
          resumeCursor: nextCursor,
          createdAt: nowIso,
        };
        task.updatedAt = nowIso;
        // Release active.lock BEFORE exposing waiting_user in meta.json so immediate submitUserAnswer never races on active.lock
        await releaseLockOnce();
        waitingTaskId = task.id;
        await store.writeTaskMeta(task.id, task);
        pausedCommitted = true;
      });
      if (!pausedCommitted) return false;
      emitTaskEvent(task.id, {
        type: 'waiting_user',
        stepIndex,
        interactionId,
        interaction: task.pendingInteraction,
        status: 'waiting_user',
      });
      return true;
    };

    const shouldAbortLoop = () => Boolean(live.cancelled || shuttingDown || live.abortSequenceReason);
    const taskArtifactPath = (filename) => (filename ? path.join(store.taskDir(task.id), filename) : '');
    const persistBriefingIfLong = async (filename, text) => {
      const clean = String(text || '').trim();
      if (!clean) return '';
      const saved = await store.writeNamedArtifact(task.id, filename, clean);
      return saved.filename;
    };
    const readOptionalDiskReport = async (filename) => {
      if (!filename) return '';
      const text = await store.readTaskMarkdown(task.id, filename).catch(() => '');
      return String(text || '').trim();
    };
    const collectAndStageDeliverables = async (targetTask) => {
      if (typeof store.stageTaskDeliverables !== 'function') return [];
      const stepsList = Array.isArray(targetTask.steps) ? targetTask.steps : [];

      // 1) Explicit deliverables declared by dispatcher verdict (authoritative when valid files exist)
      const explicitCandidates = [];
      const latestVerdict = [...stepsList].reverse().find((s) => s && s.kind === 'dispatch_verdict' && s.status === 'done');
      if (Array.isArray(latestVerdict?.decision?.deliverables)) {
        for (const item of latestVerdict.decision.deliverables) {
          if (item?.path) explicitCandidates.push({ ...item, kind: 'product' });
        }
      }

      let staged = [];
      if (explicitCandidates.length > 0) {
        staged = await store.stageTaskDeliverables(targetTask.id, explicitCandidates, {
          projectDir: targetTask.projectDir,
          fallbackReportFile: '',
          deliveryChannel: targetTask.deliveryChannel || DEFAULT_DELIVERY_CHANNEL,
        });
      }

      // 2) Fallback discovery when dispatcher omitted deliverables or none resolved to real files
      if (staged.length === 0) {
        const fallbackCandidates = [];
        const reportFiles = [
          targetTask.auditReportFile,
          targetTask.operateReportFile,
          targetTask.finalFile,
        ].filter(Boolean);
        for (const rf of reportFiles) {
          const text = await store.readTaskMarkdown(targetTask.id, rf).catch(() => '');
          for (const item of extractDeliverablePathsFromText(text)) {
            fallbackCandidates.push({ ...item, kind: 'product' });
          }
        }
        for (const s of [...stepsList].reverse()) {
          if (!s || s.status !== 'done' || !s.artifactFile) continue;
          if (!['audit', 'operate', 'dispatch'].includes(s.phase)) continue;
          const text = await store.readTaskMarkdown(targetTask.id, s.artifactFile).catch(() => '');
          for (const item of extractDeliverablePathsFromText(text)) {
            fallbackCandidates.push({ ...item, kind: 'product' });
          }
        }
        for (const s of [...stepsList].reverse()) {
          if (!s || !['operate', 'audit'].includes(s.phase) || !s.gitCheck?.repoRoot) continue;
          for (const line of s.gitCheck.changedFiles || []) {
            const m = String(line || '').match(/^(?:\?\?|A|M|AM|MM)\s+(.+)$/);
            if (!m || !m[1]) continue;
            const full = path.join(s.gitCheck.repoRoot, m[1].trim());
            fallbackCandidates.push({ path: full, name: path.basename(full), kind: 'product', description: `${s.label || '阶段'}产出文件` });
          }
        }
        staged = await store.stageTaskDeliverables(targetTask.id, fallbackCandidates, {
          projectDir: targetTask.projectDir,
          fallbackReportFile: targetTask.finalFile || '',
          deliveryChannel: targetTask.deliveryChannel || DEFAULT_DELIVERY_CHANNEL,
        });
      }

      targetTask.deliverables = staged;
      targetTask.delivery = {
        channel: normalizeDeliveryChannel(targetTask.deliveryChannel, DEFAULT_DELIVERY_CHANNEL),
        status: staged.length > 0 ? 'delivered' : 'none',
        deliveredAt: new Date().toISOString(),
        count: staged.length,
      };
      return staged;
    };
    let promptFilePath = '';
    if (String(task.prompt || '').length > 420) {
      const pSaved = await store.writeNamedArtifact(task.id, 'prompt_需求.md', task.prompt);
      promptFilePath = pSaved.filePath;
    }

    try {
      const cfg = task.pipeline;
      const hasDispatcher = Boolean(cfg.dispatcher?.enabled && cfg.dispatcher?.backend);
      const reviewSlots = Array.isArray(cfg.reviewSlots) ? cfg.reviewSlots.filter((s) => s.enabled && s.backend) : [];
      const hasReview = reviewSlots.length > 0;
      const hasOperate = Boolean(cfg.operateSlot?.enabled && cfg.operateSlot?.backend);
      const hasAudit = Boolean(cfg.auditSlot?.enabled && cfg.auditSlot?.backend);

      while (!shouldAbortLoop()) {
        const cur = task.cursor || { stage: 'preflight', reviewIndex: 0 };

        /* ----- Stage 0: Dispatcher Preflight ----- */
        if (cur.stage === 'preflight') {
          if (!hasDispatcher) {
            task.cursor = { stage: hasReview ? 'review' : (hasOperate ? 'operate' : (hasAudit ? 'audit' : 'complete')), reviewIndex: 0 };
            await store.writeTaskMeta(task.id, task);
            continue;
          }
          task.currentPhase = 'preflight';
          const prePrompt = buildPreflightPrompt({
            prompt: task.prompt,
            projectDir: task.projectDir,
            hasReview,
            hasOperate,
            hasAudit,
          });
          const res = await appendAndRunStep(
            { phase: 'preflight', kind: 'preflight', label: '阶段 0 · 调度员预检', slot: cfg.dispatcher },
            prePrompt,
            { checkGit: true }
          );
          if (shouldAbortLoop()) break;

          const nextStage = hasReview ? 'review' : (hasOperate ? 'operate' : (hasAudit ? 'audit' : 'complete'));
          const decision = res.ok ? (res.step.decision || parseDispatcherDecision(res.content)) : { valid: false, action: 'proceed' };
          if (res.ok && decision.briefing) {
            task.context.preflightBriefing = decision.briefing;
            task.context.preflightBriefingFile = await persistBriefingIfLong('briefing_preflight.md', decision.briefing);
          }
          if (res.ok && (decision.action === 'ask_user' || decision.action === 'ask_user_invalid')) {
            const paused = await pauseForDispatcherQuestions({
              stepIndex: task.steps.length - 1,
              checkpoint: 'preflight',
              checkpointLabel: '阶段 0 · 调度员预检确认',
              summary: decision.summary || '请一次性确认以下关键细节，确认后后续流程将全自动推进：',
              questions: decision.questions,
              currentCursor: { stage: 'preflight', reviewIndex: 0 },
              nextCursor: { stage: nextStage, reviewIndex: 0 },
            });
            if (paused) return;
            break;
          }
          if (!res.ok) {
            res.step.warning = '调度员预检失败，已自动降级为携带原始需求直接进入后续阶段';
            await store.writeTaskMeta(task.id, task);
          }
          task.cursor = { stage: nextStage, reviewIndex: 0 };
          await store.writeTaskMeta(task.id, task);
          continue;
        }

        /* ----- Stage 1: Multi-Agent Priority Serial Review ----- */
        if (cur.stage === 'review') {
          if (!hasReview || cur.reviewIndex >= reviewSlots.length) {
            task.cursor = { stage: 'dispatch_review_to_operate' };
            await store.writeTaskMeta(task.id, task);
            continue;
          }
          task.currentPhase = 'review';
          const rIdx = cur.reviewIndex;
          const slot = reviewSlots[rIdx];
          const reviewOrder = rIdx + 1;
          const totalReviews = reviewSlots.length;

          const prevDoneReviews = task.steps.filter((s) => s.phase === 'review' && s.status === 'done' && s.artifactFile);
          const previousStep = prevDoneReviews.at(-1) || null;
          const isEffectiveFirst = !previousStep;
          const isFinalReview = rIdx === totalReviews - 1;

          const prevFile = previousStep ? (previousStep.fullPlanFile || previousStep.artifactFile) : '';
          const previousMarkdown = prevFile
            ? await store.readTaskMarkdown(task.id, prevFile)
            : '';
          const priorSummaries = prevDoneReviews.slice(0, -1).map((s) => ({
            reviewOrder: s.reviewOrder,
            backendLabel: s.backendLabel,
            model: s.model,
            score: s.score,
            changeSummary: s.changeSummary || '',
            filePath: taskArtifactPath(s.fullPlanFile || s.artifactFile),
          }));

          const roleLabel = totalReviews === 1
            ? '阶段 1 · 项目评审方案'
            : reviewOrder === 1
              ? `阶段 1 · 评审 1/${totalReviews}（首发初稿）`
              : isFinalReview
                ? `阶段 1 · 评审 ${reviewOrder}/${totalReviews}（最高优终审）`
                : `阶段 1 · 评审 ${reviewOrder}/${totalReviews}（评分修订）`;

          const targetPlanFile = `review_v${reviewOrder}_方案.md`;
          const outputPlanPath = taskArtifactPath(targetPlanFile);

          const promptText = buildReviewPrompt({
            prompt: task.prompt,
            promptFilePath,
            projectDir: task.projectDir,
            outputPlanPath,
            clarifications: task.userClarifications || [],
            preflightBriefing: task.context.preflightBriefing || '',
            preflightBriefingPath: taskArtifactPath(task.context.preflightBriefingFile),
            reviewOrder,
            totalReviews,
            isEffectiveFirst,
            isFinalReview,
            previousStep: previousStep
              ? { ...previousStep, artifactPath: taskArtifactPath(prevFile) }
              : null,
            previousMarkdown,
            priorSummaries,
          });

          const res = await appendAndRunStep(
            { phase: 'review', kind: `review_${reviewOrder}`, label: roleLabel, slot, reviewOrder, isEffectiveFirst },
            promptText,
            { checkGit: true }
          );
          if (shouldAbortLoop()) break;

          if (res.ok) {
            const diskPlan = await readOptionalDiskReport(targetPlanFile);
            const cleanPlan = diskPlan.length >= 120 ? diskPlan : extractExportablePlan(res.content);
            if (diskPlan.length >= 120) res.step.fullPlanFile = targetPlanFile;
            const revSaved = await store.writeNamedArtifact(task.id, 'review_方案.md', cleanPlan);
            task.reviewPlanFile = revSaved.filename;
            const finSaved = await store.writeFinalMarkdown(task.id, cleanPlan);
            task.finalFile = finSaved.filename;
            task.finalStepIndex = task.steps.length - 1;
          }

          task.cursor = { stage: 'review', reviewIndex: rIdx + 1 };
          await store.writeTaskMeta(task.id, task);
          continue;
        }

        /* ----- Checkpoint 1: Dispatcher Review -> Operate ----- */
        if (cur.stage === 'dispatch_review_to_operate') {
          const reviewPlan = task.reviewPlanFile ? await store.readTaskMarkdown(task.id, task.reviewPlanFile) : '';
          const reviewFailedAll = hasReview && !reviewPlan;

          if (!hasOperate) {
            if (reviewFailedAll && !hasAudit) {
              task.cursor = { stage: 'review', reviewIndex: 0 };
              task.status = 'partial_failed';
              task.error = '评审阶段所有参与智能体均未产出有效方案，支持断点重试';
              await store.writeTaskMeta(task.id, task);
              break;
            }
            task.cursor = { stage: hasAudit ? 'audit' : 'complete' };
            await store.writeTaskMeta(task.id, task);
            continue;
          }

          if (!hasDispatcher) {
            if (reviewFailedAll) {
              task.cursor = { stage: 'review', reviewIndex: 0 };
              task.status = 'partial_failed';
              task.error = '评审阶段所有参与智能体均未产出有效方案，无法自动进入操作阶段，支持断点重试';
              await store.writeTaskMeta(task.id, task);
              break;
            }
            task.cursor = { stage: 'operate' };
            await store.writeTaskMeta(task.id, task);
            continue;
          }

          task.currentPhase = 'dispatch';
          const cpPrompt = buildDispatchCheckpointPrompt({
            checkpoint: 'review_to_operate',
            prompt: task.prompt,
            promptFilePath,
            projectDir: task.projectDir,
            clarifications: task.userClarifications || [],
            reviewPlan,
            reviewPlanPath: taskArtifactPath(task.reviewPlanFile),
            previousFailedNote: reviewFailedAll ? '评审阶段全部失败，未产出评审方案。' : '',
          });
          const res = await appendAndRunStep(
            { phase: 'dispatch', kind: 'dispatch_r2o', label: '调度员交接 · 评审 → 操作', slot: cfg.dispatcher },
            cpPrompt,
            { checkGit: false }
          );
          if (shouldAbortLoop()) break;

          const decision = res.ok ? (res.step.decision || parseDispatcherDecision(res.content)) : { valid: false, action: 'invalid' };
          if (res.ok && decision.briefing) {
            task.context.operateBriefing = decision.briefing;
            task.context.operateBriefingFile = await persistBriefingIfLong('briefing_operate.md', decision.briefing);
          }

          if (res.ok && (decision.action === 'ask_user' || decision.action === 'ask_user_invalid')) {
            const paused = await pauseForDispatcherQuestions({
              stepIndex: task.steps.length - 1,
              checkpoint: 'review_to_operate',
              checkpointLabel: '调度员交接确认（评审 → 操作）',
              summary: decision.summary || '进入开发操作前需要你确认：',
              questions: decision.questions,
              currentCursor: { stage: 'dispatch_review_to_operate' },
              nextCursor: { stage: 'operate' },
            });
            if (paused) return;
            break;
          }
          if (reviewFailedAll && (!res.ok || !decision.valid || decision.action !== 'proceed')) {
            task.cursor = { stage: 'review', reviewIndex: 0 };
            task.status = 'partial_failed';
            task.error = '评审阶段全部失败且调度员未有效放行，已停止自动进入操作阶段，支持重试评审';
            await store.writeTaskMeta(task.id, task);
            break;
          }
          task.cursor = { stage: 'operate' };
          await store.writeTaskMeta(task.id, task);
          continue;
        }

        /* ----- Stage 2: Operate (Concrete Implementation & Testing) ----- */
        if (cur.stage === 'operate') {
          if (!hasOperate) {
            task.cursor = { stage: hasAudit ? 'audit' : 'complete' };
            await store.writeTaskMeta(task.id, task);
            continue;
          }
          // Idempotency recovery: if current reworkRound's operate step already completed on disk, reuse its artifact instead of re-executing side-effectful code!
          const existingOp = [...task.steps].reverse().find(
            (s) => s.phase === 'operate' && (s.reworkRound || 0) === task.reworkCount && s.status === 'done' && s.artifactFile
          );
          if (existingOp) {
            const existingContent = await store.readTaskMarkdown(task.id, existingOp.artifactFile);
            if (existingContent.trim()) {
              const saved = await store.writeNamedArtifact(task.id, 'operate_交付报告.md', existingContent);
              task.operateReportFile = saved.filename;
              const finSaved = await store.writeFinalMarkdown(task.id, existingContent);
              task.finalFile = finSaved.filename;
              task.finalStepIndex = task.steps.indexOf(existingOp);
              task.cursor = { stage: 'dispatch_operate_to_audit' };
              await store.writeTaskMeta(task.id, task);
              continue;
            }
          }
          task.currentPhase = 'operate';
          const reviewPlan = task.reviewPlanFile ? await store.readTaskMarkdown(task.id, task.reviewPlanFile) : '';
          const isRework = task.reworkCount > 0;
          const opLabel = isRework
            ? `阶段 2 · 操作返工（第 ${task.reworkCount} 轮）`
            : '阶段 2 · 操作开发与交付';
          const opBriefText = isRework
            ? (task.context.reworkBriefing || '')
            : (task.context.operateBriefing || task.context.preflightBriefing || '');
          const opBriefFile = isRework
            ? task.context.reworkBriefingFile
            : (task.context.operateBriefingFile || task.context.preflightBriefingFile);
          const opReportTargetFile = isRework ? `operate_rework_${task.reworkCount}_详细报告.md` : 'operate_详细报告.md';
          const opPrompt = buildOperatePrompt({
            prompt: task.prompt,
            promptFilePath,
            projectDir: task.projectDir,
            reportOutputPath: taskArtifactPath(opReportTargetFile),
            clarifications: task.userClarifications || [],
            reviewPlan,
            reviewPlanPath: taskArtifactPath(task.reviewPlanFile),
            dispatcherBriefing: opBriefText,
            dispatcherBriefingPath: taskArtifactPath(opBriefFile),
            reworkRound: task.reworkCount,
          });
          const res = await appendAndRunStep(
            { phase: 'operate', kind: isRework ? `operate_rework_${task.reworkCount}` : 'operate', label: opLabel, slot: cfg.operateSlot, reworkRound: task.reworkCount },
            opPrompt,
            { checkGit: true }
          );
          if (shouldAbortLoop()) break;

          if (res.ok) {
            const diskReport = await readOptionalDiskReport(opReportTargetFile);
            const fullReport = diskReport.length > res.content.length ? diskReport : res.content;
            const saved = await store.writeNamedArtifact(task.id, 'operate_交付报告.md', fullReport);
            task.operateReportFile = saved.filename;
            const finSaved = await store.writeFinalMarkdown(task.id, fullReport);
            task.finalFile = finSaved.filename;
            task.finalStepIndex = task.steps.length - 1;
            task.cursor = { stage: 'dispatch_operate_to_audit' };
            await store.writeTaskMeta(task.id, task);
            continue;
          } else {
            task.cursor = { stage: 'operate' };
            task.status = 'partial_failed';
            task.error = `操作阶段执行未完成（${res.step.error || '执行失败'}），已保留前面产物，支持一键重试本阶段`;
            await store.writeTaskMeta(task.id, task);
            break;
          }
        }

        /* ----- Checkpoint 2: Dispatcher Operate -> Audit ----- */
        if (cur.stage === 'dispatch_operate_to_audit') {
          if (!hasAudit) {
            task.cursor = { stage: hasDispatcher ? 'dispatch_audit_verdict' : 'complete' };
            await store.writeTaskMeta(task.id, task);
            continue;
          }
          if (!hasDispatcher) {
            task.cursor = { stage: 'audit' };
            await store.writeTaskMeta(task.id, task);
            continue;
          }
          task.currentPhase = 'dispatch';
          const operateReport = task.operateReportFile ? await store.readTaskMarkdown(task.id, task.operateReportFile) : '';
          const cpPrompt = buildDispatchCheckpointPrompt({
            checkpoint: 'operate_to_audit',
            prompt: task.prompt,
            promptFilePath,
            projectDir: task.projectDir,
            clarifications: task.userClarifications || [],
            operateReport,
            operateReportPath: taskArtifactPath(task.operateReportFile),
          });
          const res = await appendAndRunStep(
            { phase: 'dispatch', kind: 'dispatch_o2a', label: '调度员交接 · 操作 → 回检', slot: cfg.dispatcher, reworkRound: task.reworkCount },
            cpPrompt,
            { checkGit: false }
          );
          if (shouldAbortLoop()) break;

          const decision = res.ok ? (res.step.decision || parseDispatcherDecision(res.content)) : { valid: false, action: 'proceed' };
          if (res.ok && decision.briefing) {
            task.context.auditBriefing = decision.briefing;
            task.context.auditBriefingFile = await persistBriefingIfLong('briefing_audit.md', decision.briefing);
          }

          if (res.ok && (decision.action === 'ask_user' || decision.action === 'ask_user_invalid')) {
            const paused = await pauseForDispatcherQuestions({
              stepIndex: task.steps.length - 1,
              checkpoint: 'operate_to_audit',
              checkpointLabel: '调度员交接确认（操作 → 回检）',
              summary: decision.summary || '进入回检优化前需要你确认：',
              questions: decision.questions,
              currentCursor: { stage: 'dispatch_operate_to_audit' },
              nextCursor: { stage: 'audit' },
            });
            if (paused) return;
            break;
          }
          task.cursor = { stage: 'audit' };
          await store.writeTaskMeta(task.id, task);
          continue;
        }

        /* ----- Stage 3: Audit & Optimize ----- */
        if (cur.stage === 'audit') {
          if (!hasAudit) {
            task.cursor = { stage: 'complete' };
            await store.writeTaskMeta(task.id, task);
            continue;
          }
          const existingAudit = [...task.steps].reverse().find(
            (s) => s.phase === 'audit' && (s.reworkRound || 0) === task.reworkCount && s.status === 'done' && s.artifactFile
          );
          if (existingAudit) {
            const existingContent = await store.readTaskMarkdown(task.id, existingAudit.artifactFile);
            if (existingContent.trim()) {
              const saved = await store.writeNamedArtifact(task.id, 'audit_回检优化报告.md', existingContent);
              task.auditReportFile = saved.filename;
              const finSaved = await store.writeFinalMarkdown(task.id, existingContent);
              task.finalFile = finSaved.filename;
              task.finalStepIndex = task.steps.indexOf(existingAudit);
              task.cursor = { stage: hasDispatcher ? 'dispatch_audit_verdict' : 'complete' };
              await store.writeTaskMeta(task.id, task);
              continue;
            }
          }
          task.currentPhase = 'audit';
          const reviewPlan = task.reviewPlanFile ? await store.readTaskMarkdown(task.id, task.reviewPlanFile) : '';
          const operateReport = task.operateReportFile ? await store.readTaskMarkdown(task.id, task.operateReportFile) : '';
          const isReAudit = task.reworkCount > 0;
          const audLabel = isReAudit
            ? `阶段 3 · 复检优化（第 ${task.reworkCount} 轮返工后）`
            : '阶段 3 · 回检问题与优化';
          const audReportTargetFile = isReAudit ? `audit_rework_${task.reworkCount}_详细报告.md` : 'audit_详细报告.md';
          const audPrompt = buildAuditPrompt({
            prompt: task.prompt,
            promptFilePath,
            projectDir: task.projectDir,
            reportOutputPath: taskArtifactPath(audReportTargetFile),
            clarifications: task.userClarifications || [],
            reviewPlan,
            reviewPlanPath: taskArtifactPath(task.reviewPlanFile),
            operateReport,
            operateReportPath: taskArtifactPath(task.operateReportFile),
            dispatcherBriefing: task.context.auditBriefing || task.context.preflightBriefing || '',
            dispatcherBriefingPath: taskArtifactPath(task.context.auditBriefingFile || task.context.preflightBriefingFile),
            reworkRound: task.reworkCount,
          });
          const res = await appendAndRunStep(
            { phase: 'audit', kind: isReAudit ? `audit_rework_${task.reworkCount}` : 'audit', label: audLabel, slot: cfg.auditSlot, reworkRound: task.reworkCount },
            audPrompt,
            { checkGit: true }
          );
          if (shouldAbortLoop()) break;

          if (res.ok) {
            const diskReport = await readOptionalDiskReport(audReportTargetFile);
            const fullReport = diskReport.length > res.content.length ? diskReport : res.content;
            const saved = await store.writeNamedArtifact(task.id, 'audit_回检优化报告.md', fullReport);
            task.auditReportFile = saved.filename;
            const finSaved = await store.writeFinalMarkdown(task.id, fullReport);
            task.finalFile = finSaved.filename;
            task.finalStepIndex = task.steps.length - 1;
            task.cursor = { stage: hasDispatcher ? 'dispatch_audit_verdict' : 'complete' };
            await store.writeTaskMeta(task.id, task);
            continue;
          } else {
            task.cursor = { stage: 'audit' };
            task.status = 'partial_failed';
            task.error = `回检优化阶段未完成（${res.step.error || '执行失败'}），已保留前面产物，支持一键重试本阶段`;
            await store.writeTaskMeta(task.id, task);
            break;
          }
        }

        /* ----- Checkpoint 3: Dispatcher Final Verdict / Rework Loop ----- */
        if (cur.stage === 'dispatch_audit_verdict') {
          if (!hasDispatcher) {
            task.cursor = { stage: 'complete' };
            await store.writeTaskMeta(task.id, task);
            continue;
          }
          task.currentPhase = 'dispatch';
          const operateReport = task.operateReportFile ? await store.readTaskMarkdown(task.id, task.operateReportFile) : '';
          const auditReport = task.auditReportFile ? await store.readTaskMarkdown(task.id, task.auditReportFile) : '';
          const cpPrompt = buildDispatchCheckpointPrompt({
            checkpoint: 'audit_verdict',
            prompt: task.prompt,
            promptFilePath,
            projectDir: task.projectDir,
            clarifications: task.userClarifications || [],
            operateReport,
            operateReportPath: taskArtifactPath(task.operateReportFile),
            auditReport,
            auditReportPath: taskArtifactPath(task.auditReportFile),
            reworkCount: task.reworkCount,
            maxReworks: task.maxReworks,
          });
          const res = await appendAndRunStep(
            { phase: 'dispatch', kind: 'dispatch_verdict', label: '调度员终审验收', slot: cfg.dispatcher, reworkRound: task.reworkCount },
            cpPrompt,
            { checkGit: false }
          );
          if (shouldAbortLoop()) break;

          if (!res.ok) {
            task.cursor = { stage: 'dispatch_audit_verdict' };
            task.status = 'partial_failed';
            task.error = `调度员终审验收失败（${res.step.error || '执行失败'}），已保留操作与回检交付产物，支持重试终审或直接采纳交付`;
            await store.writeTaskMeta(task.id, task);
            break;
          }

          const decision = res.step.decision || parseDispatcherDecision(res.content);
          if (decision.action === 'rework') {
            if (hasOperate && task.reworkCount < task.maxReworks) {
              task.reworkCount += 1;
              task.context.reworkBriefing = decision.briefing || decision.summary || auditReport;
              task.context.reworkBriefingFile = await persistBriefingIfLong(`briefing_rework_${task.reworkCount}.md`, task.context.reworkBriefing);
              task.cursor = { stage: 'operate' };
              await store.writeTaskMeta(task.id, task);
              continue;
            }
            // Rework requested when rework limit reached or operate disabled: pause for explicit user decision (never falsely mark done!)
            const paused = await pauseForDispatcherQuestions({
              stepIndex: task.steps.length - 1,
              checkpoint: 'audit_verdict',
              checkpointLabel: '调度员终审裁决（已达返工上限）',
              summary: decision.summary || `调度员建议返工，但已达最大返工次数（${task.reworkCount}/${task.maxReworks}）或未启用操作阶段，请确认是否直接交付或手工介入：`,
              questions: [{
                id: 'rework_limit_choice',
                header: '验收裁决',
                title: '回检仍存在建议返工项，已达自动返工上限，请选择处理方式：',
                options: [
                  { label: '接受当前产物并结束交付', description: '保留最新回检与操作报告作为交付结果' },
                  { label: '暂不验收（稍后人工处理）', description: '结束自动流水线并保留全部中间产物' },
                ],
                allowFreeText: true,
                multiSelect: false,
              }],
              currentCursor: { stage: 'dispatch_audit_verdict' },
              nextCursor: { stage: 'complete' },
            });
            if (paused) return;
            break;
          }
          if (decision.action === 'ask_user' || decision.action === 'ask_user_invalid') {
            const paused = await pauseForDispatcherQuestions({
              stepIndex: task.steps.length - 1,
              checkpoint: 'audit_verdict',
              checkpointLabel: '调度员终审确认',
              summary: decision.summary || '回检后存在需要你拍板的事项：',
              questions: decision.questions,
              currentCursor: { stage: 'dispatch_audit_verdict' },
              nextCursor: { stage: 'complete' },
            });
            if (paused) return;
            break;
          }
          const finSaved = await store.writeFinalMarkdown(task.id, res.content);
          task.finalFile = finSaved.filename;
          task.finalStepIndex = task.steps.length - 1;
          task.cursor = { stage: 'complete' };
          await store.writeTaskMeta(task.id, task);
          continue;
        }

        /* ----- Complete ----- */
        break;
      }

      const nowMs = Date.now();
      const nowIso = new Date(nowMs).toISOString();
      const hasBusinessArtifact = Boolean(
        (hasAudit && task.auditReportFile)
        || (hasOperate && task.operateReportFile)
        || (hasReview && task.reviewPlanFile)
      );
      const anyDone = task.steps.some((s) => s.status === 'done');
      if (live.abortSequenceReason) {
        task.status = 'interrupted';
        task.error = live.abortSequenceReason;
      } else if (live.cancelled) {
        task.status = 'cancelled';
        task.error = '任务已被用户手动中止';
      } else if (shuttingDown) {
        task.status = 'interrupted';
        task.error = '服务正在关闭，已保留已完成步骤产物';
      } else if (task.status === 'partial_failed') {
        // Already set by failed stage with retry cursor preserved
      } else if (task.cursor?.stage === 'complete' && hasBusinessArtifact) {
        task.status = 'done';
        task.error = '';
      } else if (anyDone) {
        task.status = 'partial_failed';
        task.error = task.error || '业务阶段未能全部产出有效交付物，已保留前序记录，支持断点重试';
      } else {
        task.status = 'failed';
        task.error = '所有参与智能体均未成功产出结果';
      }

      task.currentStepIndex = -1;
      task.pendingInteraction = null;
      task.finishedAt = nowIso;
      task.updatedAt = nowIso;
      task.durationMs = Math.max(0, nowMs - Date.parse(task.startedAt || nowIso));

      if (task.status === 'done' || (task.status === 'partial_failed' && hasBusinessArtifact)) {
        try {
          await collectAndStageDeliverables(task);
        } catch (stageErr) {
          console.warn(`[one-ui] collab stageTaskDeliverables (${task.id}) failed:`, stageErr?.message || stageErr);
        }
      }

      await store.withTaskLock(task.id, async () => {
        await releaseLockOnce();
        await store.writeTaskMeta(task.id, task);
      });

      recentCompletedTaskId = task.id;
      emitTaskEvent(task.id, {
        type: 'task_done',
        status: task.status,
        error: task.error,
        durationMs: task.durationMs,
        finalFile: task.finalFile || '',
        finalStepIndex: task.finalStepIndex ?? -1,
        deliverables: Array.isArray(task.deliverables) ? task.deliverables : [],
        delivery: task.delivery || null,
        usageSummary: sumTaskUsage(task.steps),
      });
    } catch (fatalErr) {
      const nowMs = Date.now();
      const nowIso = new Date(nowMs).toISOString();
      const fatalStatus = shuttingDown ? 'interrupted' : 'failed';
      const fatalMsg = `协作编排异常终止：${fatalErr?.message || '未知错误'}`;
      task.status = fatalStatus;
      task.error = fatalMsg;
      task.currentStepIndex = -1;
      task.pendingInteraction = null;
      task.finishedAt = nowIso;
      task.updatedAt = nowIso;
      task.durationMs = Math.max(0, nowMs - Date.parse(task.startedAt || nowIso));
      for (const s of task.steps || []) {
        if (s.status === 'running' || s.status === 'waiting_user') {
          s.status = fatalStatus;
          s.statusLabel = fatalStatus === 'interrupted' ? '已中断' : '执行失败';
          s.error = s.error || fatalMsg;
          s.finishedAt = nowIso;
        }
      }
      await store.withTaskLock(task.id, async () => {
        await releaseLockOnce();
        await store.writeTaskMeta(task.id, task).catch(() => {});
      }).catch(() => releaseLockOnce());

      recentCompletedTaskId = task.id;
      emitTaskEvent(task.id, {
        type: 'task_done',
        status: task.status,
        error: task.error,
        durationMs: task.durationMs,
        finalFile: task.finalFile || '',
        finalStepIndex: task.finalStepIndex ?? -1,
        usageSummary: sumTaskUsage(task.steps || []),
      });
    } finally {
      await releaseLockOnce();
    }
  }

  function launchPipeline(task) {
    const p = runPipeline(task);
    const live = liveStates.get(task.id);
    if (live) live.promise = p;
    activeRunPromises.add(p);
    const cleanup = () => { activeRunPromises.delete(p); };
    p.then(cleanup, cleanup);
    return p;
  }

  /* ==================== Public Task Lifecycle APIs ==================== */

  async function startTask(payload = {}) {
    return trackLifecycleOp((async () => {
      if (shuttingDown) {
        throw new CollabStoreError(503, '服务正在关闭，暂时无法启动新的协作任务');
      }
      if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
        throw new CollabStoreError(400, '请求体必须是 JSON 对象');
      }
      const prompt = typeof payload.prompt === 'string' ? payload.prompt.trim() : '';
      if (!prompt) throw new CollabStoreError(400, '项目需求提示词不能为空');
      if (prompt.length > 50_000) throw new CollabStoreError(400, '项目需求提示词过长（上限 50000 字符）');

      const normalizedConfig = await store.normalizeConfig(payload, { requireActivePipeline: true });
      const dirIdentity = typeof store.statProjectDirIdentity === 'function'
        ? await store.statProjectDirIdentity(normalizedConfig.projectDir)
        : null;
      await ensureNoUnconfirmedZombieRuns();
      if (shuttingDown) throw new CollabStoreError(503, '服务正在关闭，暂时无法启动新的协作任务');

      const taskId = createCollabTaskId();
      await store.acquireActiveLock(taskId);

      const startedAt = new Date().toISOString();
      const task = {
        id: taskId,
        version: 2,
        title: deriveTaskTitle(prompt),
        prompt,
        projectDir: normalizedConfig.projectDir,
        projectDirIdentity: dirIdentity,
        roundTimeoutSec: normalizedConfig.roundTimeoutSec,
        maxReworks: normalizedConfig.maxReworks,
        deliveryChannel: normalizedConfig.deliveryChannel || DEFAULT_DELIVERY_CHANNEL,
        reworkCount: 0,
        pipeline: {
          dispatcher: normalizedConfig.dispatcher,
          reviewSlots: normalizedConfig.reviewSlots,
          operateSlot: normalizedConfig.operateSlot,
          auditSlot: normalizedConfig.auditSlot,
        },
        status: 'running',
        currentPhase: normalizedConfig.dispatcher?.enabled ? 'preflight' : 'review',
        currentStepIndex: -1,
        cursor: { stage: 'preflight', reviewIndex: 0 },
        context: {
          preflightBriefing: '',
          operateBriefing: '',
          auditBriefing: '',
          reworkBriefing: '',
        },
        userClarifications: [],
        pendingInteraction: null,
        reviewPlanFile: '',
        operateReportFile: '',
        auditReportFile: '',
        finalFile: '',
        finalStepIndex: -1,
        deliverables: [],
        delivery: null,
        error: '',
        startedAt,
        finishedAt: '',
        updatedAt: startedAt,
        durationMs: null,
        steps: [],
      };

      let savedConfig;
      try {
        if (shuttingDown) throw new CollabStoreError(503, '服务正在关闭，暂时无法启动新的协作任务');
        await store.writeTaskMeta(taskId, task);
        savedConfig = await store.saveConfig(null, { normalized: normalizedConfig });
      } catch (err) {
        await store.releaseActiveLock(taskId).catch(() => {});
        throw err;
      }

      launchPipeline(task);
      return { ok: true, task, config: savedConfig };
    })());
  }

  async function submitUserAnswer(taskId, payload = {}) {
    return trackLifecycleOp((async () => {
      if (shuttingDown) throw new CollabStoreError(503, '服务正在关闭，请稍后继续');
      if (!isValidCollabTaskId(taskId)) throw new CollabStoreError(400, '非法的协作任务 ID');
      if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
        throw new CollabStoreError(400, '回答请求体必须是 JSON 对象');
      }

      const metaPre = await store.readTaskMeta(taskId);
      if (!metaPre) throw new CollabStoreError(404, '协作任务不存在');
      if (metaPre.status !== 'waiting_user' || !metaPre.pendingInteraction) {
        throw new CollabStoreError(409, '当前任务没有待确认的问题');
      }

      // Channel A: live native agent blocking question (in-flight session)
      if (metaPre.pendingInteraction.kind === 'native_question') {
        const live = liveStates.get(taskId);
        const inter = metaPre.pendingInteraction;
        if (!live || typeof live.onNativeQuestionAnswered !== 'function' || !live.activeQuestion) {
          // Auto-recover orphaned native_question into interrupted so user can immediately breakpoint-retry!
          await store.withTaskLock(taskId, async () => {
            const latest = await store.readTaskMeta(taskId);
            if (latest && latest.status === 'waiting_user' && latest.pendingInteraction?.kind === 'native_question' && !liveStates.has(taskId)) {
              const nowIso = new Date().toISOString();
              latest.status = 'interrupted';
              latest.error = '底层智能体会话已失效，已回收为中断状态，可直接点击断点重试';
              latest.pendingInteraction = null;
              latest.currentStepIndex = -1;
              latest.finishedAt = nowIso;
              latest.updatedAt = nowIso;
              for (const s of latest.steps || []) {
                if (s.status === 'waiting_user' || s.status === 'running') {
                  s.status = 'interrupted';
                  s.statusLabel = '已中断';
                  s.error = '底层智能体会话已失效';
                  s.pendingQuestion = null;
                  s.finishedAt = nowIso;
                }
              }
              await store.writeTaskMeta(taskId, latest);
            }
          });
          throw new CollabStoreError(409, '底层智能体会话已失效，任务已切换为中断状态，可直接点击「从断点重试继续」');
        }

        const qRef = live.activeQuestion;
        const reqInteractionId = typeof payload.interactionId === 'string' ? payload.interactionId.trim() : '';
        if (reqInteractionId && qRef.interactionId && reqInteractionId !== qRef.interactionId) {
          throw new CollabStoreError(409, '交互确认标识已过期，请刷新看板查看最新问题');
        }
        const questionId = String(payload.questionId || inter.question?.id || '').trim();
        if (!questionId || questionId !== qRef.questionId) {
          throw new CollabStoreError(409, '问题标识不匹配或已过期');
        }
        if (qRef.consumed) throw new CollabStoreError(409, '该问题已完成提交');
        if (qRef.submitting) throw new CollabStoreError(409, '回答正在提交中，请勿重复点击');

        const values = payload.values && typeof payload.values === 'object' && !Array.isArray(payload.values)
          ? payload.values
          : {};
        const text = typeof payload.text === 'string' ? payload.text.trim() : '';
        if (!text && !Object.keys(values).length) {
          throw new CollabStoreError(400, '请先选择选项或输入回复内容');
        }

        qRef.submitting = true;
        try {
          await adapters.respondToQuestion(qRef.backend, qRef.sessionId, { questionId, values, text });
        } catch (err) {
          qRef.submitting = false;
          throw err;
        }

        // Re-verify live & question identity after async RPC so stale/stopped sessions never crash
        if (liveStates.get(taskId) !== live || live.activeQuestion !== qRef || qRef.consumed) {
          return { ok: true, kind: 'native_question', resumed: false };
        }
        const items = Array.isArray(inter.question?.items) ? inter.question.items : [];
        const answers = items.map((q, idx) => {
          const val = values[q.id];
          const ans = Array.isArray(val) ? val.map((x) => String(x || '').trim()).filter(Boolean).join('，') : String(val || '').trim();
          return ans ? { id: q.id || `q${idx + 1}`, title: q.title || q.header || `问题 ${idx + 1}`, answer: ans } : null;
        }).filter(Boolean);
        if (!answers.length && text) {
          answers.push({ id: questionId, title: items[0]?.title || '阶段交互确认', answer: text });
        }
        const stepLabel = metaPre.steps?.[inter.stepIndex]?.label || '阶段执行';
        if (typeof live.onNativeQuestionAnswered === 'function') {
          live.onNativeQuestionAnswered({
            interactionId: qRef.interactionId,
            checkpoint: `native_${inter.stepIndex}`,
            checkpointLabel: `阶段中交互确认（${stepLabel}）`,
            summary: '',
            answers,
            answeredAt: new Date().toISOString(),
          }, qRef.interactionId);
        }
        return { ok: true, kind: 'native_question', resumed: true };
      }

      // Channel B: dispatcher checkpoint questions (preflight / checkpoint ask_user)
      return store.withTaskLock(taskId, async () => {
        if (shuttingDown) throw new CollabStoreError(503, '服务正在关闭，请稍后继续');
        const task = await store.readTaskMeta(taskId);
        if (!task) throw new CollabStoreError(404, '协作任务不存在');
        if (task.status !== 'waiting_user' || task.pendingInteraction?.kind !== 'dispatcher_questions') {
          throw new CollabStoreError(409, '当前没有待回答的调度确认问题');
        }
        const inter = task.pendingInteraction;
        const reqInteractionId = typeof payload.interactionId === 'string' ? payload.interactionId.trim() : '';
        if (reqInteractionId && inter.interactionId && reqInteractionId !== inter.interactionId) {
          throw new CollabStoreError(409, '交互确认标识已过期，请刷新看板查看最新问题');
        }

        const skip = payload.skip === true;
        const rawAnswers = payload.answers && typeof payload.answers === 'object' ? payload.answers : {};
        const freeNote = typeof payload.note === 'string' ? payload.note.trim() : '';
        const formatted = [];
        for (const q of inter.questions || []) {
          const val = rawAnswers[q.id];
          let ansStr = Array.isArray(val) ? val.map((x) => String(x || '').trim()).filter(Boolean).join('，') : String(val || '').trim();
          if (!ansStr && skip) {
            ansStr = q.options?.[0]?.label ? `${q.options[0].label}（用户选择按推荐默认继续）` : '由智能体按最佳实践自主决定';
          }
          if (ansStr) formatted.push({ id: q.id, title: q.title, answer: ansStr });
        }
        if (freeNote) {
          formatted.push({ id: 'extra_note', title: '用户补充说明', answer: freeNote });
        }
        if (!formatted.length && !skip) {
          throw new CollabStoreError(400, '请至少回答问题，或点击「按推荐默认继续」');
        }

        const verifiedDir = await store.validateProjectDir(task.projectDir, { allowEmpty: false });
        await ensureNoUnconfirmedZombieRuns();
        if (shuttingDown) throw new CollabStoreError(503, '服务正在关闭，请稍后继续');

        await store.acquireActiveLock(taskId);
        try {
          if (shuttingDown) throw new CollabStoreError(503, '服务正在关闭，请稍后继续');
          task.projectDir = verifiedDir;
          task.userClarifications = Array.isArray(task.userClarifications) ? task.userClarifications : [];
          task.userClarifications.push({
            interactionId: inter.interactionId || '',
            checkpoint: inter.checkpoint,
            checkpointLabel: inter.checkpointLabel,
            summary: inter.summary,
            answers: formatted,
            answeredAt: new Date().toISOString(),
          });
          // Only advance cursor to resumeCursor AFTER user confirms!
          if (inter.resumeCursor && typeof inter.resumeCursor === 'object') {
            task.cursor = inter.resumeCursor;
          }
          task.pendingInteraction = null;
          task.status = 'running';
          task.error = '';
          task.updatedAt = new Date().toISOString();
          await store.writeTaskMeta(taskId, task);
        } catch (err) {
          await store.releaseActiveLock(taskId).catch(() => {});
          throw err;
        }

        if (waitingTaskId === taskId) waitingTaskId = '';
        emitTaskEvent(taskId, {
          type: 'user_answered',
          interactionId: inter.interactionId || '',
          checkpoint: inter.checkpoint,
          clarification: task.userClarifications.at(-1),
        });
        launchPipeline(task);
        return { ok: true, kind: 'dispatcher_questions', resumed: true, task };
      });
    })());
  }

  async function retryRound(taskId) {
    return trackLifecycleOp((async () => {
      if (shuttingDown) {
        throw new CollabStoreError(503, '服务正在关闭，暂时无法重试协作任务');
      }
      if (!isValidCollabTaskId(taskId)) throw new CollabStoreError(400, '非法的协作任务 ID');

      return store.withTaskLock(taskId, async () => {
        if (shuttingDown) throw new CollabStoreError(503, '服务正在关闭，暂时无法重试协作任务');
        const task = await store.readTaskMeta(taskId);
        if (!task) throw new CollabStoreError(404, '协作任务不存在');
        if (task.status === 'running') throw new CollabStoreError(409, '该任务正在运行中');
        if (task.status === 'waiting_user') throw new CollabStoreError(409, '任务正在等待你提交确认选择，请直接回答问题');
        if (task.status === 'done') throw new CollabStoreError(409, '该任务已完成，如需重新执行请新建协作');
        if (!['partial_failed', 'interrupted', 'cancelled', 'failed'].includes(task.status)) {
          throw new CollabStoreError(409, `当前任务状态（${task.status}）不支持断点重试`);
        }
        if (!task.pipeline) throw new CollabStoreError(400, '旧版 V1 任务不支持 V2 流水线续跑');

        const verifiedDir = await store.validateProjectDir(task.projectDir, { allowEmpty: false });
        await ensureNoUnconfirmedZombieRuns();
        if (shuttingDown) throw new CollabStoreError(503, '服务正在关闭，暂时无法重试协作任务');

        await store.acquireActiveLock(taskId);
        try {
          if (shuttingDown) throw new CollabStoreError(503, '服务正在关闭，暂时无法重试协作任务');
          task.projectDir = verifiedDir;
          task.status = 'running';
          task.error = '';
          task.finishedAt = '';
          task.pendingInteraction = null;
          task.updatedAt = new Date().toISOString();
          if (!task.cursor || task.cursor.stage === 'complete') {
            const lastStep = (task.steps || []).at(-1);
            if (lastStep && lastStep.status !== 'done') {
              if (lastStep.phase === 'review') {
                task.cursor = { stage: 'review', reviewIndex: Math.max(0, (lastStep.reviewOrder || 1) - 1) };
              } else if (lastStep.phase === 'operate') {
                task.cursor = { stage: 'operate' };
              } else if (lastStep.phase === 'audit') {
                task.cursor = { stage: 'audit' };
              } else if (lastStep.kind === 'dispatch_verdict') {
                task.cursor = { stage: 'dispatch_audit_verdict' };
              } else if (lastStep.kind === 'dispatch_o2a') {
                task.cursor = { stage: 'dispatch_operate_to_audit' };
              } else if (lastStep.kind === 'dispatch_r2o') {
                task.cursor = { stage: 'dispatch_review_to_operate' };
              } else {
                task.cursor = { stage: 'preflight', reviewIndex: 0 };
              }
            } else {
              task.cursor = { stage: 'preflight', reviewIndex: 0 };
            }
          }
          await store.writeTaskMeta(taskId, task);
        } catch (err) {
          await store.releaseActiveLock(taskId).catch(() => {});
          throw err;
        }

        launchPipeline(task);
        return { ok: true, task };
      });
    })());
  }

  async function acceptLatestAsFinal(taskId, { stepIndex = null, roundIndex = null } = {}) {
    if (!isValidCollabTaskId(taskId)) throw new CollabStoreError(400, '非法的协作任务 ID');

    return store.withTaskLock(taskId, async () => {
      const task = await store.readTaskMeta(taskId);
      if (!task) throw new CollabStoreError(404, '协作任务不存在');
      if (task.status === 'running' || liveStates.has(taskId) || task.pendingInteraction?.kind === 'native_question') {
        throw new CollabStoreError(409, '任务仍有活动会话在运行或阻塞等待中，请先中止任务后再采纳终稿');
      }

      const items = Array.isArray(task.steps) ? task.steps : (task.rounds || []);
      const hasExplicit = (stepIndex !== null && stepIndex !== undefined) || (roundIndex !== null && roundIndex !== undefined);
      let idx;
      if (hasExplicit) {
        idx = (stepIndex !== null && stepIndex !== undefined) ? stepIndex : roundIndex;
        if (!Number.isSafeInteger(idx) || idx < 0 || idx >= items.length) {
          throw new CollabStoreError(400, '指定的步骤索引超出范围');
        }
        if (items[idx]?.status !== 'done' || !items[idx]?.artifactFile) {
          throw new CollabStoreError(409, '指定步骤未完成或无可用产物');
        }
      } else {
        idx = Number.isInteger(task.finalStepIndex) && items[task.finalStepIndex]?.status === 'done' && items[task.finalStepIndex]?.artifactFile
          ? task.finalStepIndex
          : -1;
        if (idx < 0) {
          for (let i = items.length - 1; i >= 0; i--) {
            if (items[i]?.status === 'done' && items[i]?.artifactFile) {
              idx = i;
              break;
            }
          }
        }
        if (idx < 0) throw new CollabStoreError(409, '该任务没有已完成的产物可设为终稿');
      }

      const md = await store.readTaskMarkdown(taskId, items[idx].artifactFile);
      const saved = await store.writeFinalMarkdown(taskId, items[idx].phase === 'review' ? extractExportablePlan(md) : md);
      const nowIso = new Date().toISOString();
      task.finalFile = saved.filename;
      task.finalStepIndex = idx;
      task.status = 'done';
      task.pendingInteraction = null;
      task.error = '';
      task.finishedAt = task.finishedAt || nowIso;
      task.updatedAt = nowIso;
      if (typeof store.stageTaskDeliverables === 'function') {
        try {
          const candidates = [];
          for (const item of extractDeliverablePathsFromText(md)) {
            candidates.push({ ...item, kind: 'product' });
          }
          task.deliverables = await store.stageTaskDeliverables(taskId, candidates, {
            projectDir: task.projectDir,
            fallbackReportFile: task.finalFile,
            deliveryChannel: task.deliveryChannel || DEFAULT_DELIVERY_CHANNEL,
          });
          task.delivery = {
            channel: normalizeDeliveryChannel(task.deliveryChannel, DEFAULT_DELIVERY_CHANNEL),
            status: task.deliverables.length > 0 ? 'delivered' : 'none',
            deliveredAt: nowIso,
            count: task.deliverables.length,
          };
        } catch {}
      }
      await store.writeTaskMeta(taskId, task);
      if (waitingTaskId === taskId) waitingTaskId = '';
      recentCompletedTaskId = taskId;
      emitTaskEvent(taskId, {
        type: 'task_done',
        status: 'done',
        error: '',
        durationMs: task.durationMs,
        finalFile: task.finalFile,
        finalStepIndex: task.finalStepIndex,
        deliverables: Array.isArray(task.deliverables) ? task.deliverables : [],
        delivery: task.delivery || null,
        usageSummary: sumTaskUsage(items),
      });
      return { ok: true, task: await buildFullTaskDetail(taskId) };
    });
  }

  async function stopTask(taskId) {
    if (!isValidCollabTaskId(taskId)) throw new CollabStoreError(400, '非法的协作任务 ID');
    const stopLive = (live) => {
      live.cancelled = true;
      live.liveStatusLabel = '正在中止并确认停止…';
      if (typeof live.abortStep === 'function') {
        live.abortStep();
      } else if (live.activeBackend && live.activeSessionId) {
        void adapters.stopSession(live.activeBackend, live.activeSessionId).catch(() => {});
      }
      return { ok: true, stopped: true };
    };

    const fastLive = liveStates.get(taskId);
    if (fastLive) return stopLive(fastLive);

    // Synchronize via task lock to avoid races with pauseForDispatcherQuestions / submitUserAnswer Channel B
    return store.withTaskLock(taskId, async () => {
      const liveNow = liveStates.get(taskId);
      if (liveNow) return stopLive(liveNow);

      const meta = await store.readTaskMeta(taskId);
      if (!meta) throw new CollabStoreError(404, '协作任务不存在');
      if (meta.status === 'waiting_user') {
        const nowIso = new Date().toISOString();
        meta.status = 'cancelled';
        meta.error = '任务已在等待确认期间被用户中止';
        meta.pendingInteraction = null;
        meta.currentStepIndex = -1;
        meta.finishedAt = nowIso;
        meta.updatedAt = nowIso;
        for (const s of meta.steps || []) {
          if (s.status === 'waiting_user' || s.status === 'running') {
            s.status = 'cancelled';
            s.statusLabel = '已中止';
            s.pendingQuestion = null;
            s.finishedAt = nowIso;
          }
        }
        await store.writeTaskMeta(taskId, meta);
        if (waitingTaskId === taskId) waitingTaskId = '';
        recentCompletedTaskId = taskId;
        emitTaskEvent(taskId, {
          type: 'task_done',
          status: 'cancelled',
          error: meta.error,
          durationMs: meta.durationMs,
          finalFile: meta.finalFile || '',
          finalStepIndex: meta.finalStepIndex ?? -1,
          usageSummary: sumTaskUsage(meta.steps || []),
        });
        return { ok: true, stopped: true, status: 'cancelled' };
      }
      return { ok: true, stopped: false, status: meta.status };
    });
  }

  function subscribeTaskEvents(taskId, listener) {
    if (!isValidCollabTaskId(taskId)) throw new CollabStoreError(400, '非法的协作任务 ID');
    let subs = subscribersByTask.get(taskId);
    if (!subs) {
      subs = new Set();
      subscribersByTask.set(taskId, subs);
    }
    const sub = {
      listener,
      ready: false,
      closed: false,
      terminalSent: false,
      lastSeq: 0,
      buffer: [],
    };
    subs.add(sub);

    const snapshotSeq = taskEventSeq.get(taskId) || 0;
    void buildFullTaskDetail(taskId)
      .then((detail) => {
        if (sub.closed) return;
        if (!detail) {
          try { sub.listener({ type: 'error', taskId, message: '协作任务不存在' }); } catch {}
          removeSubscriber(taskId, sub);
          return;
        }
        const terminal = TERMINAL_TASK_STATUSES.has(detail.status);
        sub.ready = true;
        sub.lastSeq = snapshotSeq;
        if (terminal) sub.terminalSent = true;
        try {
          sub.listener({
            type: 'snapshot',
            taskId,
            seq: snapshotSeq,
            task: detail,
            done: terminal,
          });
        } catch {
          removeSubscriber(taskId, sub);
          return;
        }
        if (terminal) {
          removeSubscriber(taskId, sub);
          return;
        }
        const pending = sub.buffer.splice(0);
        for (const ev of pending) {
          if (sub.closed) break;
          deliverToSubscriber(taskId, sub, ev);
        }
      })
      .catch(() => {
        removeSubscriber(taskId, sub);
      });

    return () => removeSubscriber(taskId, sub);
  }

  async function shutdown() {
    shuttingDown = true;
    const stopPromises = [];
    for (const live of liveStates.values()) {
      if (typeof live.abortStep === 'function') {
        live.abortStep();
      } else if (live.activeBackend && live.activeSessionId) {
        stopPromises.push(Promise.resolve(adapters.stopSession(live.activeBackend, live.activeSessionId)).catch(() => {}));
      }
    }
    const deadline = Date.now() + 6000;
    while ((inFlightLifecycleOps.size > 0 || activeRunPromises.size > 0 || stopPromises.length > 0) && Date.now() < deadline) {
      const batch = [...inFlightLifecycleOps, ...activeRunPromises, ...stopPromises.splice(0)];
      if (!batch.length) break;
      await Promise.race([
        Promise.allSettled(batch),
        new Promise((r) => setTimeout(r, Math.max(50, deadline - Date.now()))),
      ]);
      // Re-abort any pipeline that launched right as shutdown began
      for (const live of liveStates.values()) {
        if (!live.cancelled && typeof live.abortStep === 'function') live.abortStep();
      }
    }
  }

  return {
    init,
    hasTask,
    getConfigPayload,
    saveConfigPayload,
    getActiveStatus,
    dismissRecent,
    listTasks: (limit) => store.listTaskSummaries(limit),
    getTaskDetail: buildFullTaskDetail,
    startTask,
    submitUserAnswer,
    retryRound,
    acceptLatestAsFinal,
    stopTask,
    exportTask: (taskId, opts) => store.exportMarkdownToProject(taskId, opts),
    openDeliverable: (taskId, fileId) => store.openStagedDeliverable(taskId, fileId),
    exportDeliverable: (taskId, fileId, opts) => store.exportDeliverableToProject(taskId, fileId, opts),
    readDownloadMarkdown: async (taskId, { stepIndex = null, roundIndex = null } = {}) => {
      const meta = await store.readTaskMeta(taskId);
      if (!meta) throw new CollabStoreError(404, '协作任务不存在');
      const items = Array.isArray(meta.steps) ? meta.steps : (meta.rounds || []);
      const hasExplicit = (stepIndex !== null && stepIndex !== undefined) || (roundIndex !== null && roundIndex !== undefined);
      if (hasExplicit) {
        const idx = (stepIndex !== null && stepIndex !== undefined) ? stepIndex : roundIndex;
        if (!Number.isSafeInteger(idx) || idx < 0 || idx >= items.length) {
          throw new CollabStoreError(400, '指定的步骤索引超出范围');
        }
        const s = items[idx];
        if (!s?.artifactFile) {
          throw new CollabStoreError(404, '指定步骤尚未生成可下载产物');
        }
        const safeLabel = String(s.label || `步骤${idx + 1}`).replace(/[^\w\u4e00-\u9fa5-]+/g, '_').slice(0, 40);
        return {
          filename: `${safeLabel}_${s.backend}.md`,
          content: await store.readTaskMarkdown(taskId, s.artifactFile),
        };
      }
      if (!meta.finalFile) throw new CollabStoreError(404, '该任务尚未生成可下载方案');
      return {
        filename: '项目方案.md',
        content: await store.readTaskMarkdown(taskId, meta.finalFile),
      };
    },
    subscribeTaskEvents,
    shutdown,
    _debugSubscriberCount: (taskId) => (taskId ? (subscribersByTask.get(taskId)?.size || 0) : subscribersByTask.size),
  };
}
