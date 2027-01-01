import { api } from './api.js';
import { backendLabel } from './config.js';
import { toast } from './diagnostics.js';
import { riskyDownloadName } from './file_types.js';
import { renderMarkdown } from './markdown.js';
import { openFilePreviewByUrl } from './modals.js';
import { effortOptions } from './model_options.js';
import { loadModels, resolveBackendDefaults } from './models.js';
import { playNotificationSound } from './notify.js';
import { switchBackend, loadSession } from './sessions.js';
import { setDrawer } from './sidebar.js';
import { state, enabledBackendList } from './state.js';
import { esc, fmtTime, formatBytes } from './utils.js';

const DEFAULT_ORDER = ['opencode', 'codex', 'agy'];
const MIN_REVIEW_SLOTS = 1;
const MAX_REVIEW_SLOTS = 5;
const DRAG_MIME = 'application/x-oneui-collab-slot';

const collab = {
  mounted: false,
  activeTask: null,
  recentTask: null,
  currentBoardTask: null,
  settledTaskIds: new Set(),
  lastSeqByTask: new Map(),
  lastSseActivityAt: 0,
  eventSource: null,
  subscribedTaskId: '',
  reconnectTimer: null,
  reconnectAttempts: 0,
  timerId: null,
  pollId: null,
  activeFetchSeq: 0,
  stateEpoch: 0,
  boardRequestSeq: 0,
  requestedBoardTaskId: '',
  historyRequestSeq: 0,
  configLoadSeq: 0,
  configLoading: false,
  configLoadFailed: false,
  configCorruptMessage: '',
  submitting: false,
  addingSlot: false,
  configCache: null,
  workspaceDir: '',
  projects: [],
  draftDispatcher: null,
  draftReviewSlots: [],
  draftOperateSlot: null,
  draftAuditSlot: null,
  draftProjectDir: '',
  draftTimeoutSec: 1200,
  draftTimeoutEdited: false,
  draftMaxReworks: 1,
  draftDeliveryChannel: 'oneui',
  draftPrompt: '',
  modelLoadErrors: new Map(),
  modelReqSeqByBackend: new Map(),
  redactionSeq: 0,
  redactionConfirmedPrompt: '',
  questionDrafts: Object.create(null), // questionId -> { selected, custom }
  activeInteractionKey: '',
  submittingInteractions: new Set(), // `${taskId}:${interactionId}`
  expandedSteps: new Set(), // `${taskId}:${stepIndex}`
  proactivelyNotifiedTaskIds: new Set(),
  dismissedPushTaskIds: new Set(),
  exportState: {
    open: false,
    mode: 'markdown', // 'markdown' | 'deliverable'
    taskId: '',
    stepIndex: null,
    deliverableId: '',
    targetDir: '',
    filename: '项目方案.md',
    conflict: null,
    seq: 0,
    submitting: false,
  },
  dragSlotId: '',
  lastFocusedEl: null,
  dom: {},
};

function fmtDuration(ms) {
  const sec = Math.max(0, Math.floor((Number(ms) || 0) / 1000));
  const m = Math.floor(sec / 60);
  const s = sec % 60;
  return m > 0 ? `${m}分${String(s).padStart(2, '0')}秒` : `${s}秒`;
}

function computeStepElapsedMs(step, task = null, nowMs = Date.now()) {
  if (!step) return null;
  if (Number.isFinite(step.durationMs)) return Math.max(0, step.durationMs);
  const startedMs = Date.parse(step.startedAt || '');
  if (!Number.isFinite(startedMs)) return null;
  if (step.status === 'running') return Math.max(0, nowMs - startedMs);
  if (step.status === 'waiting_user') {
    const pausedAt = Date.parse(task?.pendingInteraction?.createdAt || '');
    const endMs = Number.isFinite(pausedAt) ? pausedAt : nowMs;
    return Math.max(0, endMs - startedMs);
  }
  const finishedMs = Date.parse(step.finishedAt || '');
  if (Number.isFinite(finishedMs)) return Math.max(0, finishedMs - startedMs);
  return null;
}

function formatStepTimerText(step, task = null, nowMs = Date.now()) {
  const ms = computeStepElapsedMs(step, task, nowMs);
  if (step?.status === 'waiting_user') {
    return ms !== null ? `⏸ 已用 ${fmtDuration(ms)}` : '⏸ 计时暂停';
  }
  if (ms === null) return '';
  return `⏱ ${fmtDuration(ms)}`;
}

function computeStageTimers(task, nowMs = Date.now()) {
  if (!task) return [];
  const steps = getTaskSteps(task);
  const pipe = task.pipeline;
  const stages = [];
  if (pipe?.dispatcher?.enabled) stages.push({ key: 'preflight', label: '预检' });
  if (!pipe || (pipe.reviewSlots || []).some((s) => s.enabled)) stages.push({ key: 'review', label: '评审' });
  if (pipe?.operateSlot?.enabled) stages.push({ key: 'operate', label: '操作' });
  if (pipe?.auditSlot?.enabled) stages.push({ key: 'audit', label: '回检' });
  const hasDispatchSteps = steps.some((s) => s && s.phase === 'dispatch');
  if (hasDispatchSteps || pipe?.dispatcher?.enabled) {
    stages.push({ key: 'dispatch', label: '调度' });
  }

  return stages.map((st) => {
    const matched = [];
    steps.forEach((s, idx) => {
      if (s && s.phase === st.key) matched.push({ step: s, idx });
    });
    let totalMs = 0;
    let hasTime = false;
    for (const { step } of matched) {
      const ms = computeStepElapsedMs(step, task, nowMs);
      if (ms !== null) {
        totalMs += ms;
        hasTime = true;
      }
    }
    let stateCls = '';
    let icon = '○';
    if (matched.some(({ step }) => step.status === 'waiting_user')) {
      stateCls = 'is-waiting';
      icon = '⏸';
    } else if (matched.some(({ step }) => step.status === 'running')) {
      stateCls = 'is-running';
      icon = '●';
    } else if (matched.length && matched.every(({ step }) => step.status === 'done')) {
      stateCls = 'is-done';
      icon = '✓';
    } else if (matched.some(({ step }) => ['error', 'timeout', 'interrupted'].includes(step.status))) {
      stateCls = 'is-error';
      icon = '!';
    }
    return {
      ...st,
      stateCls,
      icon,
      ms: hasTime ? totalMs : null,
      hasSteps: matched.length > 0,
      latestStepIdx: matched.length ? matched[matched.length - 1].idx : -1,
    };
  });
}

function formatStepBriefMarkdown(rawContent) {
  const raw = String(rawContent || '');
  if (!raw.trim()) return { text: '', condensed: false, totalChars: 0, collapsedCodeBlocks: 0 };

  let condensed = false;
  let collapsedCodeBlocks = 0;

  // 1) Strip raw collab-decision JSON control blocks (already surfaced cleanly via decision badge)
  let s = raw.replace(/(?:^|\r?\n)[ \t]*```collab-decision[ \t]*\r?\n[\s\S]*?(?:\r?\n[ \t]*```[ \t]*(?=\r?\n|$)|$)/gi, () => {
    condensed = true;
    return '\n';
  });

  // 2) Collapse large fenced code blocks (>= 4 lines or >= 160 chars) so group chat never dumps source code
  s = s.replace(/(?:^|\r?\n)[ \t]*(```|~~~)([^\n]*)\r?\n([\s\S]*?)(?:\r?\n[ \t]*\1[ \t]*(?=\r?\n|$)|$)/g, (full, _fence, langRaw, body) => {
    const lang = String(langRaw || '').trim().split(/\s+/)[0] || '代码';
    const lines = String(body || '').split(/\r?\n/);
    if (lines.length >= 4 || String(body || '').length >= 160) {
      condensed = true;
      collapsedCodeBlocks += 1;
      return `\n> \`[代码块已折叠 · ${lang} · 共 ${lines.length} 行，点击下方「展开完整内容」查看]\`\n`;
    }
    return full;
  });

  // 3) Trim excessive blank lines and cap to concise group chat preview (max 9 non-empty lines / 460 chars)
  s = s.replace(/\n{3,}/g, '\n\n').trim();
  const MAX_LINES = 9;
  const MAX_CHARS = 460;
  const lines = s.split(/\r?\n/);
  let outLines = [];
  let charCount = 0;
  let nonEmpty = 0;
  for (const line of lines) {
    const trimmed = line.trim();
    if (trimmed) nonEmpty += 1;
    if (nonEmpty > MAX_LINES || (charCount > 0 && charCount + line.length > MAX_CHARS)) {
      condensed = true;
      break;
    }
    outLines.push(line);
    charCount += line.length + 1;
  }
  let out = outLines.join('\n').trim();
  if (out.length > MAX_CHARS) {
    out = out.slice(0, MAX_CHARS).trimEnd();
    condensed = true;
  }
  if (!out && raw.trim()) {
    out = '> `本步完整内容已折叠，点击下方「展开完整内容」查看`';
    condensed = true;
  } else if (condensed && out.length < s.length) {
    out = `${out}\n\n…`;
  }

  return {
    text: out,
    condensed,
    totalChars: raw.length,
    collapsedCodeBlocks,
  };
}

function deliverableUrl(taskId, fileId, query = '') {
  return `/api/collab/tasks/${encodeURIComponent(taskId)}/deliverables/${encodeURIComponent(fileId)}${query ? `?${query}` : ''}`;
}

function deliveryChannelLabel(channel) {
  return channel === 'oneui' || !channel ? 'oneUI 主动发送' : String(channel);
}

function fmtTokens(usage) {
  if (!usage) return '';
  if (usage.known === false) return 'Token 未知';
  const total = Number(usage.total_tokens || 0);
  if (!Number.isFinite(total) || total <= 0) return '';
  const text = total >= 1000 ? `${(total / 1000).toFixed(1)}k` : String(total);
  return usage.partial ? `≥${text} tok` : `${text} tok`;
}

function statusBadgeText(status) {
  const map = {
    running: '运行中',
    waiting_user: '等待你确认',
    done: '已完成',
    partial_failed: '部分完成待重试',
    failed: '失败',
    cancelled: '已中止',
    interrupted: '已中断',
    pending: '等待中',
    timeout: '已超时',
    error: '失败',
  };
  return map[status] || status || '未知';
}

function phaseDisplayName(phase) {
  const map = {
    preflight: '预检',
    review: '评审',
    dispatch: '调度',
    operate: '操作开发',
    audit: '回检优化',
  };
  return map[phase] || phase || '执行';
}

function isTerminalStatus(status) {
  return ['done', 'partial_failed', 'failed', 'cancelled', 'interrupted'].includes(status);
}

function isActiveStatus(status) {
  return status === 'running' || status === 'waiting_user';
}

function getTaskSteps(task) {
  if (!task) return [];
  const raw = Array.isArray(task.steps) ? task.steps : (Array.isArray(task.rounds) ? task.rounds : []);
  return raw;
}

function resolveQuestionId(q, qIdx) {
  const raw = q && q.id !== undefined && q.id !== null && String(q.id).trim() !== ''
    ? String(q.id).trim()
    : `q${qIdx + 1}`;
  return ['__proto__', 'constructor', 'prototype'].includes(raw) ? `q${qIdx + 1}` : raw;
}

function interactionKeyOf(taskId, inter) {
  if (!taskId || !inter) return '';
  const id = inter.interactionId || inter.question?.id || inter.checkpoint || String(inter.stepIndex ?? '');
  return `${taskId}:${inter.kind || ''}:${id}`;
}

function rememberSettledTask(taskId) {
  if (!taskId) return;
  collab.settledTaskIds.add(taskId);
  if (collab.settledTaskIds.size > 200) {
    collab.settledTaskIds.delete(collab.settledTaskIds.values().next().value);
  }
}

function bumpStateEpoch() {
  collab.stateEpoch += 1;
}

function isBackendAvailable(backend) {
  return Boolean(backend && enabledBackendList().some(([id]) => id === backend));
}

function isSlotUsable(slot) {
  return Boolean(slot && slot.enabled && !slot.unavailable && isBackendAvailable(slot.backend));
}

function captureFocusForModal() {
  if (!collab.lastFocusedEl && document.activeElement instanceof HTMLElement) {
    collab.lastFocusedEl = document.activeElement;
  }
}

function restoreFocusIfAllClosed() {
  const anyOpen = [collab.dom.configModal, collab.dom.boardModal, collab.dom.historyModal]
    .some((m) => m && !m.classList.contains('hidden'));
  if (!anyOpen && collab.lastFocusedEl) {
    const target = collab.lastFocusedEl;
    collab.lastFocusedEl = null;
    if (target.isConnected) {
      try { target.focus({ preventScroll: true }); } catch {}
    }
  }
}

function ensureDom() {
  if (collab.dom.configModal) return;

  // 1. Topbar compact progress strip with stable reusable DOM
  const topbar = document.createElement('div');
  topbar.id = 'collabTopbar';
  topbar.className = 'collab-topbar hidden';
  topbar.setAttribute('role', 'status');
  topbar.setAttribute('aria-live', 'polite');
  topbar.innerHTML = `
    <div class="collab-topbar-left">
      <span class="collab-topbar-stage" data-tb="stage"></span>
      <span class="collab-topbar-bar" aria-hidden="true"><span class="collab-topbar-bar-fill" data-tb="fill" style="width:0%"></span></span>
      <span class="collab-topbar-dots" data-tb="dots"></span>
      <span class="collab-topbar-title" data-tb="title"></span>
    </div>
    <span class="collab-topbar-timer" data-tb="timer">0秒</span>
    <div class="collab-topbar-actions">
      <button class="collab-mini-btn primary" type="button" data-tb-btn="open">查看群聊</button>
      <button class="collab-mini-btn danger hidden" type="button" data-tb-btn="stop">中止</button>
      <button class="collab-mini-btn hidden" type="button" data-tb-btn="dismiss">关闭</button>
    </div>
  `;
  const chatHeader = document.querySelector('header.chat-header');
  const liveSteps = document.querySelector('#liveSteps');
  if (chatHeader) {
    if (liveSteps) chatHeader.insertBefore(topbar, liveSteps);
    else chatHeader.append(topbar);
  }

  topbar.addEventListener('click', async (e) => {
    const btn = e.target.closest('[data-tb-btn]');
    if (!btn) return;
    const task = collab.activeTask || collab.recentTask;
    if (!task) return;
    const act = btn.dataset.tbBtn;
    if (act === 'open') {
      void openBoardModal(task.id);
    } else if (act === 'stop') {
      void handleStopTask(task.id);
    } else if (act === 'dismiss') {
      const id = task.id;
      bumpStateEpoch();
      collab.recentTask = null;
      hideDeliveryPush(id);
      renderTopbar();
      try {
        await api(`/api/collab/active?taskId=${encodeURIComponent(id)}`, { method: 'DELETE' });
      } catch {}
    }
  });

  // 2. Config modal (V2: Dispatcher + Review + Operate + Audit)
  const configModal = document.createElement('div');
  configModal.id = 'collabConfigModal';
  configModal.className = 'preview-modal hidden';
  configModal.setAttribute('role', 'dialog');
  configModal.setAttribute('aria-modal', 'true');
  configModal.setAttribute('aria-labelledby', 'collabConfigTitle');
  configModal.innerHTML = `
    <div class="preview-backdrop" data-collab-close="config"></div>
    <div class="preview-dialog collab-config-dialog" tabindex="-1">
      <div class="preview-head">
        <div class="preview-title-wrap">
          <b id="collabConfigTitle">新建多智能体协作（预检 → 评审 → 操作 → 回检优化）</b>
          <small>自动记住全阶段配置 · 不限同一智能体复用 · 遇确认暂停等待选择</small>
        </div>
        <div class="preview-actions">
          <button id="collabOpenHistoryFromConfig" class="preview-btn" type="button">历史协作</button>
          <button class="icon-btn sm" type="button" data-collab-close="config" title="关闭 (Esc)" aria-label="关闭">
            <svg viewBox="0 0 24 24" width="15" height="15" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><path d="M18 6 6 18M6 6l12 12"/></svg>
          </button>
        </div>
      </div>
      <div class="collab-config-body">
        <div id="collabConfigStatusBanner" class="collab-redaction-alert hidden"></div>

        <section class="collab-section">
          <div class="collab-section-head">
            <b>默认项目目录与流程参数</b>
            <small>默认项目归属在此目录，支持任意绝对路径；不限制智能体工作范围与权限</small>
          </div>
          <div class="collab-dir-row">
            <select id="collabProjectSelect" class="collab-select" aria-label="选择默认目录"></select>
            <input id="collabProjectInput" class="collab-input" type="text" placeholder="输入默认项目目录（留空使用默认工作区）…" autocomplete="off" spellcheck="false" aria-label="默认项目路径">
            <label class="collab-timeout-wrap" title="单步超时时间（1-60 分钟）">
              <span>单步</span>
              <input id="collabTimeoutInput" type="number" min="1" max="60" step="0.5" value="20" aria-label="单步超时分钟数">
              <span>分</span>
            </label>
            <label class="collab-timeout-wrap" title="回检发现 P0 问题时允许打回操作阶段的最大返工次数">
              <span>返工</span>
              <select id="collabMaxReworksSelect" aria-label="最大返工次数">
                <option value="0">0次</option>
                <option value="1" selected>1次</option>
                <option value="2">2次</option>
              </select>
            </label>
            <label class="collab-timeout-wrap is-wide" title="最终产物主动发送通道（默认通过 oneUI 发送并支持导出）">
              <span>发送</span>
              <select id="collabDeliveryChannelSelect" aria-label="产物发送方式">
                <option value="oneui" selected>oneUI（默认）</option>
              </select>
            </label>
          </div>
        </section>

        <section class="collab-stage-box is-dispatcher">
          <div class="collab-section-head">
            <b>阶段 0 & 全程 · 调度员（预检提问 / 阶段交接 / 返工裁决）</b>
            <small>开工前一次性问完关键问题，后面全自动推进，并在异常或返工时协调把关</small>
          </div>
          <div id="collabDispatcherSlot"></div>
        </section>

        <section class="collab-stage-box">
          <div class="collab-section-head">
            <b>阶段 1 · 项目评审（优先级串行接力 · 低 → 高）</b>
            <small>允许查文件、联网、SSH 采集、脚本统计、隔离区测试；禁止直接开发或修改正式文件/系统配置</small>
          </div>
          <div id="collabSlotsList" class="collab-slots-list"></div>
          <div class="collab-add-row">
            <button id="collabAddSlotBtn" class="preview-btn" type="button">+ 添加评审槽位</button>
            <small id="collabSlotCountHint" class="collab-footer-hint"></small>
          </div>
        </section>

        <section class="collab-stage-box is-operate">
          <div class="collab-section-head">
            <b>阶段 2 · 操作阶段（具体开发、测试与产出交付物）</b>
            <small>按评审终稿与调度指令实际开发并验证，具备完全权限</small>
          </div>
          <div id="collabOperateSlot"></div>
        </section>

        <section class="collab-stage-box is-audit">
          <div class="collab-section-head">
            <b>阶段 3 · 回检优化阶段（独立回检、修复问题与优化验收）</b>
            <small>全面回检阶段 2 产物并直接优化验证；遇遗留 P0 可由调度员打回返工</small>
          </div>
          <div id="collabAuditSlot"></div>
        </section>

        <section class="collab-section">
          <div class="collab-section-head">
            <b>项目需求提示词</b>
            <small>必填 · 描述目标、期望效果与背景；如有未明确的细节，调度员会在预检阶段一次性向你确认</small>
          </div>
          <textarea id="collabPromptInput" class="collab-textarea" rows="5" placeholder="清晰描述要完成的项目需求、背景和预期交付物…"></textarea>
          <div id="collabRedactionAlert" class="collab-redaction-alert hidden"></div>
        </section>
      </div>
      <div class="collab-modal-footer">
        <span id="collabConfigFooterHint" class="collab-footer-hint">全阶段配置（调度员、评审顺序、操作、回检、模型与推理强度）均自动记住</span>
        <div class="collab-footer-btns">
          <button id="collabSaveConfigBtn" class="preview-btn" type="button" disabled>仅保存配置</button>
          <button id="collabStartBtn" class="preview-btn primary" type="button" disabled>开始全自动协作</button>
        </div>
      </div>
    </div>
  `;
  document.body.append(configModal);

  // 3. Group Chat Board modal
  const boardModal = document.createElement('div');
  boardModal.id = 'collabBoardModal';
  boardModal.className = 'preview-modal hidden';
  boardModal.setAttribute('role', 'dialog');
  boardModal.setAttribute('aria-modal', 'true');
  boardModal.setAttribute('aria-labelledby', 'collabBoardTitle');
  boardModal.innerHTML = `
    <div class="preview-backdrop" data-collab-close="board"></div>
    <div class="preview-dialog collab-board-dialog" tabindex="-1">
      <div class="preview-head">
        <div class="preview-title-wrap">
          <b id="collabBoardTitle">多智能体协作群聊</b>
          <small id="collabBoardSubtitle"></small>
        </div>
        <div class="preview-actions" id="collabBoardHeaderActions"></div>
      </div>
      <div id="collabBoardMetaStrip" class="collab-board-meta-strip"></div>
      <div id="collabExportBar" class="collab-export-bar hidden"></div>
      <div class="collab-board-layout">
        <div id="collabChatFeed" class="collab-chat-feed"></div>
        <aside id="collabRail" class="collab-rail" aria-label="阶段与步骤定位"></aside>
      </div>
    </div>
  `;
  document.body.append(boardModal);

  // 4. History modal
  const historyModal = document.createElement('div');
  historyModal.id = 'collabHistoryModal';
  historyModal.className = 'preview-modal hidden';
  historyModal.setAttribute('role', 'dialog');
  historyModal.setAttribute('aria-modal', 'true');
  historyModal.setAttribute('aria-labelledby', 'collabHistoryTitle');
  historyModal.innerHTML = `
    <div class="preview-backdrop" data-collab-close="history"></div>
    <div class="preview-dialog collab-history-dialog" tabindex="-1">
      <div class="preview-head">
        <div class="preview-title-wrap">
          <b id="collabHistoryTitle">历史多智能体协作</b>
          <small>各阶段完整过程、调度决策与产物均已独立落盘，随时回看、下载或续跑</small>
        </div>
        <div class="preview-actions">
          <button id="collabNewFromHistory" class="preview-btn primary" type="button">新建协作</button>
          <button class="icon-btn sm" type="button" data-collab-close="history" title="关闭 (Esc)" aria-label="关闭">
            <svg viewBox="0 0 24 24" width="15" height="15" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><path d="M18 6 6 18M6 6l12 12"/></svg>
          </button>
        </div>
      </div>
      <div id="collabHistoryList" class="collab-history-list"></div>
    </div>
  `;
  document.body.append(historyModal);

  // 5. Proactive oneUI Delivery Push Card (surfaces when a collab task completes while board is closed)
  const deliveryPush = document.createElement('aside');
  deliveryPush.id = 'collabDeliveryPush';
  deliveryPush.className = 'collab-delivery-push hidden';
  deliveryPush.setAttribute('role', 'region');
  deliveryPush.setAttribute('aria-label', '多智能体协作产物主动送达通知');
  document.body.append(deliveryPush);

  collab.dom = {
    topbar,
    deliveryPush,
    tbStage: topbar.querySelector('[data-tb="stage"]'),
    tbFill: topbar.querySelector('[data-tb="fill"]'),
    tbDots: topbar.querySelector('[data-tb="dots"]'),
    tbTitle: topbar.querySelector('[data-tb="title"]'),
    tbTimer: topbar.querySelector('[data-tb="timer"]'),
    tbOpen: topbar.querySelector('[data-tb-btn="open"]'),
    tbStop: topbar.querySelector('[data-tb-btn="stop"]'),
    tbDismiss: topbar.querySelector('[data-tb-btn="dismiss"]'),
    configModal,
    configDialog: configModal.querySelector('.collab-config-dialog'),
    configStatusBanner: configModal.querySelector('#collabConfigStatusBanner'),
    dispatcherWrap: configModal.querySelector('#collabDispatcherSlot'),
    operateWrap: configModal.querySelector('#collabOperateSlot'),
    auditWrap: configModal.querySelector('#collabAuditSlot'),
    boardModal,
    boardDialog: boardModal.querySelector('.collab-board-dialog'),
    historyModal,
    historyDialog: historyModal.querySelector('.collab-history-dialog'),
    projectSelect: configModal.querySelector('#collabProjectSelect'),
    projectInput: configModal.querySelector('#collabProjectInput'),
    timeoutInput: configModal.querySelector('#collabTimeoutInput'),
    maxReworksSelect: configModal.querySelector('#collabMaxReworksSelect'),
    deliveryChannelSelect: configModal.querySelector('#collabDeliveryChannelSelect'),
    slotsList: configModal.querySelector('#collabSlotsList'),
    addSlotBtn: configModal.querySelector('#collabAddSlotBtn'),
    slotCountHint: configModal.querySelector('#collabSlotCountHint'),
    promptInput: configModal.querySelector('#collabPromptInput'),
    redactionAlert: configModal.querySelector('#collabRedactionAlert'),
    saveConfigBtn: configModal.querySelector('#collabSaveConfigBtn'),
    startBtn: configModal.querySelector('#collabStartBtn'),
    boardTitle: boardModal.querySelector('#collabBoardTitle'),
    boardSubtitle: boardModal.querySelector('#collabBoardSubtitle'),
    boardHeaderActions: boardModal.querySelector('#collabBoardHeaderActions'),
    boardMetaStrip: boardModal.querySelector('#collabBoardMetaStrip'),
    exportBar: boardModal.querySelector('#collabExportBar'),
    chatFeed: boardModal.querySelector('#collabChatFeed'),
    rail: boardModal.querySelector('#collabRail'),
    historyList: historyModal.querySelector('#collabHistoryList'),
  };

  document.body.addEventListener('click', (e) => {
    const closeBtn = e.target.closest('[data-collab-close]');
    if (!closeBtn) return;
    const which = closeBtn.dataset.collabClose;
    if (which === 'config') closeConfigModal();
    else if (which === 'board') closeBoardModal();
    else if (which === 'history') closeHistoryModal();
  });

  document.addEventListener('keydown', (e) => {
    if (e.key !== 'Escape' || e.defaultPrevented || e.isComposing || e.keyCode === 229) return;
    if (document.querySelector('dialog[open]')) return;
    if (!document.querySelector('#previewModal')?.classList.contains('hidden')) return;
    if (!historyModal.classList.contains('hidden')) {
      e.preventDefault();
      e.stopPropagation();
      closeHistoryModal();
      return;
    }
    if (!configModal.classList.contains('hidden')) {
      e.preventDefault();
      e.stopPropagation();
      closeConfigModal();
      return;
    }
    if (!boardModal.classList.contains('hidden')) {
      e.preventDefault();
      e.stopPropagation();
      closeBoardModal();
    }
  });

  configModal.querySelector('#collabOpenHistoryFromConfig').onclick = () => {
    closeConfigModal();
    void openHistoryModal();
  };
  historyModal.querySelector('#collabNewFromHistory').onclick = () => {
    closeHistoryModal();
    void openConfigOrActive();
  };

  collab.dom.projectSelect.onchange = () => {
    collab.draftProjectDir = collab.dom.projectSelect.value;
    collab.dom.projectInput.value = collab.draftProjectDir;
    syncConfigButtons();
  };
  collab.dom.projectInput.oninput = () => {
    collab.draftProjectDir = collab.dom.projectInput.value.trim();
    const match = collab.projects.find((p) => p.path === collab.draftProjectDir);
    collab.dom.projectSelect.value = match ? match.path : '';
    syncConfigButtons();
  };
  collab.dom.timeoutInput.onchange = () => {
    const mins = Math.max(1, Math.min(60, Number(collab.dom.timeoutInput.value) || 20));
    collab.draftTimeoutSec = Math.max(60, Math.min(3600, Math.round(mins * 60)));
    collab.draftTimeoutEdited = true;
    collab.dom.timeoutInput.value = String(Number((collab.draftTimeoutSec / 60).toFixed(2)));
  };
  collab.dom.maxReworksSelect.onchange = () => {
    collab.draftMaxReworks = Math.max(0, Math.min(2, Number(collab.dom.maxReworksSelect.value) || 0));
  };
  if (collab.dom.deliveryChannelSelect) {
    collab.dom.deliveryChannelSelect.onchange = () => {
      collab.draftDeliveryChannel = collab.dom.deliveryChannelSelect.value || 'oneui';
    };
  }
  collab.dom.promptInput.oninput = () => {
    collab.draftPrompt = collab.dom.promptInput.value;
    collab.redactionSeq += 1;
    if (collab.redactionConfirmedPrompt !== collab.draftPrompt.trim()) {
      collab.redactionConfirmedPrompt = '';
    }
    collab.dom.redactionAlert.classList.add('hidden');
    syncConfigButtons();
  };
  collab.dom.addSlotBtn.onclick = () => void addDraftReviewSlot();
  collab.dom.saveConfigBtn.onclick = () => void saveDraftConfigOnly();
  collab.dom.startBtn.onclick = () => void submitStartCollab();

  collab.dom.chatFeed.addEventListener('click', async (e) => {
    const copyBtn = e.target.closest('.copy-btn');
    if (!copyBtn) return;
    const codeEl = copyBtn.closest('.code-block')?.querySelector('pre code');
    if (!codeEl) return;
    try {
      await navigator.clipboard.writeText(codeEl.textContent || '');
      copyBtn.textContent = '已复制';
      setTimeout(() => { copyBtn.textContent = '复制'; }, 1500);
    } catch {
      toast('复制失败，请手动选中复制', 'error');
    }
  });
}

function mountSidebarEntry() {
  const sidebar = document.querySelector('#sidebar');
  if (!sidebar) return;

  let wrap = sidebar.querySelector('.collab-entry-wrap');
  if (!wrap) {
    wrap = document.createElement('div');
    wrap.className = 'collab-entry-wrap';
    wrap.innerHTML = `
      <button id="collabEntryBtn" class="collab-entry-btn" type="button" title="发起或查看多智能体协作">
        <svg class="collab-ico" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
          <circle cx="6" cy="7" r="2.5"/><circle cx="18" cy="7" r="2.5"/><circle cx="12" cy="17.5" r="2.5"/>
          <path d="M8.4 7.7h7.2M7.4 9.2l3.4 6M16.6 9.2l-3.4 6"/>
        </svg>
        <span class="collab-entry-label">多智能体协作</span>
        <span id="collabEntryBadge" class="collab-entry-badge hidden"></span>
      </button>
      <button id="collabHistoryBtn" class="collab-history-icon-btn" type="button" title="查看历史多智能体协作" aria-label="查看历史多智能体协作">
        <svg viewBox="0 0 24 24" width="15" height="15" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
          <path d="M3 12a9 9 0 1 0 3-6.7L3 8"/><path d="M3 3v5h5"/><path d="M12 7v5l3 2"/>
        </svg>
      </button>
    `;
    collab.dom.entryWrap = wrap;
    collab.dom.entryBtn = wrap.querySelector('#collabEntryBtn');
    collab.dom.entryBadge = wrap.querySelector('#collabEntryBadge');
    collab.dom.historyBtn = wrap.querySelector('#collabHistoryBtn');
    collab.dom.entryBtn.onclick = () => {
      setDrawer(false);
      void openConfigOrActive();
    };
    collab.dom.historyBtn.onclick = () => {
      setDrawer(false);
      void openHistoryModal();
    };
  }

  const extraNew = sidebar.querySelector('.extra-new');
  const quickNewBar = sidebar.querySelector('.quick-new-bar');
  const newChatBtn = sidebar.querySelector('#newChat');
  const topControls = sidebar.querySelector('.sidebar-top-controls');

  if (extraNew) extraNew.after(wrap);
  else if (quickNewBar) quickNewBar.after(wrap);
  else if (newChatBtn) newChatBtn.after(wrap);
  else if (topControls) topControls.before(wrap);
  else sidebar.prepend(wrap);
}

function updateSidebarEntryState() {
  const btn = collab.dom.entryBtn;
  const badge = collab.dom.entryBadge;
  if (!btn || !badge) return;
  const task = collab.activeTask;
  btn.classList.remove('is-running', 'is-waiting');
  if (task && task.status === 'waiting_user') {
    btn.classList.add('is-waiting');
    btn.title = '多智能体协作等待你的确认选择 · 点击立即处理';
    badge.classList.remove('hidden');
    badge.innerHTML = `<span class="collab-pulse-dot" aria-hidden="true"></span><span>待确认</span>`;
  } else if (task && task.status === 'running') {
    const phaseName = phaseDisplayName(task.currentPhase);
    btn.classList.add('is-running');
    btn.title = `多智能体协作运行中（${phaseName}）· 点击查看群聊进度`;
    badge.classList.remove('hidden');
    badge.innerHTML = `<span class="collab-pulse-dot" aria-hidden="true"></span><span>${esc(phaseName)}</span>`;
  } else {
    btn.title = '新建多智能体协作（预检 → 评审 → 操作 → 回检优化）';
    badge.classList.add('hidden');
    badge.innerHTML = '';
  }
}

function updateTopbarTimerOnly() {
  const task = collab.activeTask || collab.recentTask;
  if (!task || !collab.dom.tbTimer) return;
  const nowMs = Date.now();
  const elapsedMs = isActiveStatus(task.status)
    ? Math.max(0, nowMs - Date.parse(task.startedAt || new Date(nowMs).toISOString()))
    : (Number.isFinite(task.durationMs) ? task.durationMs : 0);
  collab.dom.tbTimer.textContent = fmtDuration(elapsedMs);

  const stageTimers = computeStageTimers(task, nowMs);
  for (const st of stageTimers) {
    const el = collab.dom.tbDots?.querySelector(`[data-tb-stage-timer="${st.key}"]`);
    if (el) el.textContent = st.ms !== null ? fmtDuration(st.ms) : '';
  }
}

function renderTopbar() {
  const bar = collab.dom.topbar;
  if (!bar) return;
  const task = collab.activeTask || collab.recentTask;
  if (!task) {
    bar.classList.add('hidden');
    return;
  }

  bar.classList.remove('hidden', 'is-done', 'is-warn', 'is-error');
  const stagePills = computeStageTimers(task).filter((p) => p.key !== 'dispatch');
  const doneStages = stagePills.filter((p) => p.stateCls === 'is-done').length;
  const totalStages = stagePills.length || 1;
  let pct = Math.round((doneStages / totalStages) * 100);
  if (isActiveStatus(task.status)) {
    pct = Math.max(12, Math.min(95, Math.round(((doneStages + 0.45) / totalStages) * 100)));
  } else if (task.status === 'done') {
    pct = 100;
  }

  if (task.status === 'done') bar.classList.add('is-done');
  else if (task.status === 'waiting_user' || task.status === 'partial_failed' || task.status === 'interrupted' || task.status === 'cancelled') bar.classList.add('is-warn');
  else if (task.status === 'failed') bar.classList.add('is-error');

  const steps = getTaskSteps(task);
  const activeStep = steps.find((s) => s && (s.status === 'waiting_user' || s.status === 'running'));
  const delivCount = Array.isArray(task.deliverables) ? task.deliverables.length : 0;
  const stageText = task.status === 'waiting_user'
    ? '多智能体协作 · 等待你的确认选择'
    : task.status === 'running'
      ? `多智能体协作 · ${activeStep ? activeStep.label : phaseDisplayName(task.currentPhase)}`
      : task.status === 'done' && delivCount > 0
        ? `多智能体协作 · 已通过 oneUI 发送 ${delivCount} 项产物`
        : `多智能体协作 · ${statusBadgeText(task.status)}`;

  collab.dom.tbStage.textContent = stageText;
  collab.dom.tbFill.style.width = `${pct}%`;
  collab.dom.tbTitle.textContent = task.title || '';
  collab.dom.tbTitle.title = task.title || '';

  const chipsHtml = stagePills.map((p) => {
    const timeText = p.ms !== null ? fmtDuration(p.ms) : '';
    return `<span class="collab-node-chip ${p.stateCls}">${p.icon} ${esc(p.label)}<span class="collab-stage-time" data-tb-stage-timer="${esc(p.key)}">${esc(timeText)}</span></span>`;
  }).join('');
  if (collab.dom.tbDots.innerHTML !== chipsHtml) {
    collab.dom.tbDots.innerHTML = chipsHtml;
  }

  const active = isActiveStatus(task.status);
  collab.dom.tbOpen.textContent = task.status === 'waiting_user'
    ? '立即回复选择'
    : active
      ? '查看群聊'
      : delivCount > 0
        ? `查看/导出产物 (${delivCount})`
        : '查看交付结果';
  collab.dom.tbOpen.className = task.status === 'waiting_user' ? 'collab-mini-btn warn' : 'collab-mini-btn primary';
  collab.dom.tbStop.classList.toggle('hidden', !active);
  collab.dom.tbDismiss.classList.toggle('hidden', active);
  updateTopbarTimerOnly();
}

function ensureRunningTimers() {
  const active = isActiveStatus(collab.activeTask?.status) || isActiveStatus(collab.currentBoardTask?.status);
  if (active) {
    if (!collab.timerId) {
      collab.timerId = setInterval(() => {
        if (!isActiveStatus(collab.activeTask?.status) && !isActiveStatus(collab.currentBoardTask?.status)) {
          clearInterval(collab.timerId);
          collab.timerId = null;
          return;
        }
        updateTopbarTimerOnly();
        updateBoardElapsed();
      }, 1000);
    }
    if (!collab.pollId) {
      collab.pollId = setInterval(() => {
        if (!isActiveStatus(collab.activeTask?.status)) {
          clearInterval(collab.pollId);
          collab.pollId = null;
          return;
        }
        const sseBroken = !collab.eventSource || collab.eventSource.readyState !== EventSource.OPEN;
        const sseStale = collab.lastSseActivityAt > 0 && (Date.now() - collab.lastSseActivityAt > 30_000);
        if (sseBroken || sseStale) {
          void fetchActiveStatus({ subscribe: sseBroken });
        }
      }, 15_000);
    }
  } else {
    if (collab.timerId) { clearInterval(collab.timerId); collab.timerId = null; }
    if (collab.pollId) { clearInterval(collab.pollId); collab.pollId = null; }
  }
}

function updateBoardElapsed() {
  const task = collab.currentBoardTask;
  if (!task || collab.dom.boardModal.classList.contains('hidden')) return;
  const nowMs = Date.now();

  const elapsedEl = collab.dom.boardMetaStrip?.querySelector('[data-collab-elapsed]');
  if (elapsedEl && isActiveStatus(task.status)) {
    const ms = Math.max(0, nowMs - Date.parse(task.startedAt || new Date(nowMs).toISOString()));
    elapsedEl.textContent = `总耗时 ${fmtDuration(ms)}`;
  }

  const stageTimers = computeStageTimers(task, nowMs);
  for (const st of stageTimers) {
    const el = collab.dom.boardMetaStrip?.querySelector(`[data-stage-timer="${st.key}"]`);
    if (el) el.textContent = st.ms !== null ? fmtDuration(st.ms) : '--';
  }

  const steps = getTaskSteps(task);
  steps.forEach((step, idx) => {
    if (!step || (step.status !== 'running' && step.status !== 'waiting_user')) return;
    const text = formatStepTimerText(step, task, nowMs);
    const stepEl = collab.dom.chatFeed?.querySelector(`[data-step-timer="${idx}"]`);
    if (stepEl && text) stepEl.textContent = text;
    const railEl = collab.dom.rail?.querySelector(`[data-rail-timer="${idx}"]`);
    if (railEl && text) railEl.textContent = text;
  });
}

function hideDeliveryPush(taskId = '') {
  if (taskId) collab.dismissedPushTaskIds.add(taskId);
  const el = collab.dom.deliveryPush;
  if (!el) return;
  el.classList.add('hidden');
  el.innerHTML = '';
}

function renderDeliveryPush(task) {
  const box = collab.dom.deliveryPush;
  if (!box) return;
  const deliverables = Array.isArray(task?.deliverables) ? task.deliverables : [];
  if (!task || task.status !== 'done' || !deliverables.length || collab.dismissedPushTaskIds.has(task.id)) {
    box.classList.add('hidden');
    box.innerHTML = '';
    return;
  }
  const boardShowingThis = !collab.dom.boardModal.classList.contains('hidden') && collab.currentBoardTask?.id === task.id;
  if (boardShowingThis) {
    box.classList.add('hidden');
    return;
  }

  box.classList.remove('hidden');
  const shown = deliverables.slice(0, 4);
  const moreCount = deliverables.length - shown.length;
  box.innerHTML = `
    <div class="collab-push-head">
      <div>
        <b>📦 产物已通过 oneUI 主动送达</b>
        <small>${esc(task.title || '多智能体协作')} · 共 ${deliverables.length} 项</small>
      </div>
      <button class="icon-btn sm" type="button" data-push-act="dismiss" title="关闭提示" aria-label="关闭">
        <svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><path d="M18 6 6 18M6 6l12 12"/></svg>
      </button>
    </div>
    <div class="collab-push-list">
      ${shown.map((d) => {
        const dlUrl = deliverableUrl(task.id, d.id, 'download=1');
        const risky = Boolean(riskyDownloadName(d.name));
        const dlAttrs = risky
          ? `href="#" download data-risk-download="${esc(dlUrl)}" data-risk-name="${esc(d.name)}"`
          : `href="${esc(dlUrl)}" download`;
        return `
          <div class="collab-push-item">
            <div class="collab-push-item-meta">
              <b title="${esc(d.name)}">${esc(d.name)}</b>
              <small>${esc(formatBytes(d.size))}${d.description ? ` · ${esc(d.description)}` : ''}</small>
            </div>
            <div class="collab-push-item-acts">
              ${d.isTextPreviewable ? `<button class="collab-mini-btn" type="button" data-push-preview="${esc(d.id)}">预览</button>` : ''}
              <a class="collab-mini-btn primary" ${dlAttrs}>下载</a>
              <button class="collab-mini-btn" type="button" data-push-export="${esc(d.id)}">导出</button>
            </div>
          </div>
        `;
      }).join('')}
      ${moreCount > 0 ? `<div class="collab-push-more">还有 ${moreCount} 项产物，点击下方查看全部</div>` : ''}
    </div>
    <div class="collab-push-foot">
      <button class="collab-mini-btn primary" type="button" data-push-act="open-board">打开协作交付卡片</button>
      <button class="collab-mini-btn" type="button" data-push-act="dismiss">稍后查看</button>
    </div>
  `;

  box.querySelectorAll('[data-push-act="dismiss"]').forEach((btn) => {
    btn.onclick = () => hideDeliveryPush(task.id);
  });
  box.querySelector('[data-push-act="open-board"]')?.addEventListener('click', () => {
    hideDeliveryPush(task.id);
    void openBoardModal(task.id, { scrollToDeliverables: true });
  });
  box.querySelectorAll('[data-push-preview]').forEach((btn) => {
    btn.onclick = () => {
      const d = deliverables.find((item) => item.id === btn.dataset.pushPreview);
      if (!d) return;
      void openDeliverablePreview(task.id, d);
    };
  });
  box.querySelectorAll('[data-push-export]').forEach((btn) => {
    btn.onclick = async () => {
      const d = deliverables.find((item) => item.id === btn.dataset.pushExport);
      if (!d) return;
      hideDeliveryPush(task.id);
      await openBoardModal(task.id, { openExportDeliverableId: d.id });
    };
  });
}

function openDeliverablePreview(taskId, deliv) {
  if (!taskId || !deliv) return;
  return openFilePreviewByUrl({
    name: deliv.name,
    displayPath: deliv.sandboxUri || deliv.sourcePath || deliv.name,
    previewUrl: deliverableUrl(taskId, deliv.id, 'preview=1'),
    downloadUrl: deliverableUrl(taskId, deliv.id, 'download=1'),
    risky: Boolean(riskyDownloadName(deliv.name)),
  });
}

function triggerProactiveDelivery(task, { playSound = false } = {}) {
  const deliverables = Array.isArray(task?.deliverables) ? task.deliverables : [];
  if (!task || task.status !== 'done' || !deliverables.length) return;
  const alreadyNotified = collab.proactivelyNotifiedTaskIds.has(task.id);
  if (!alreadyNotified) {
    collab.proactivelyNotifiedTaskIds.add(task.id);
    if (playSound) playNotificationSound();
  }
  const boardShowingThis = !collab.dom.boardModal.classList.contains('hidden') && collab.currentBoardTask?.id === task.id;
  if (boardShowingThis) {
    requestAnimationFrame(() => {
      collab.dom.chatFeed?.querySelector('#collabDeliverablesCard')?.scrollIntoView({ behavior: 'smooth', block: 'end' });
    });
  } else {
    renderDeliveryPush(task);
  }
}

async function refreshOpenBoardTask(taskId) {
  if (!taskId || collab.dom.boardModal.classList.contains('hidden') || collab.requestedBoardTaskId !== taskId) return;
  const reqSeq = ++collab.boardRequestSeq;
  try {
    const res = await api(`/api/collab/tasks/${encodeURIComponent(taskId)}`);
    if (reqSeq !== collab.boardRequestSeq || collab.requestedBoardTaskId !== taskId || collab.dom.boardModal.classList.contains('hidden')) return;
    if (res.task) {
      collab.currentBoardTask = res.task;
      renderBoardFull();
    }
  } catch {}
}

async function fetchActiveStatus({ subscribe = true } = {}) {
  const mySeq = ++collab.activeFetchSeq;
  const myEpoch = collab.stateEpoch;
  try {
    const res = await api('/api/collab/active');
    if (mySeq !== collab.activeFetchSeq || myEpoch !== collab.stateEpoch) return;

    const incomingActive = res.active && !collab.settledTaskIds.has(res.active.id) ? res.active : null;
    const incomingRecent = res.recent || null;

    collab.activeTask = incomingActive;
    collab.recentTask = incomingActive ? null : incomingRecent;
    updateSidebarEntryState();
    renderTopbar();
    ensureRunningTimers();
    if (!incomingActive && incomingRecent?.status === 'done' && Array.isArray(incomingRecent.deliverables) && incomingRecent.deliverables.length) {
      renderDeliveryPush(incomingRecent);
    } else if (incomingActive) {
      hideDeliveryPush();
    }

    // Sync open board if task changed state or finished while SSE was disconnected
    const openTask = collab.currentBoardTask;
    if (openTask && !collab.dom.boardModal.classList.contains('hidden') && collab.requestedBoardTaskId === openTask.id) {
      const matched = (incomingActive && incomingActive.id === openTask.id)
        ? incomingActive
        : ((incomingRecent && incomingRecent.id === openTask.id) ? incomingRecent : null);
      if (matched && (matched.status !== openTask.status || matched.updatedAt !== openTask.updatedAt)) {
        void refreshOpenBoardTask(openTask.id);
      } else if (!matched && isActiveStatus(openTask.status)) {
        void refreshOpenBoardTask(openTask.id);
      }
    }

    if (subscribe && collab.activeTask?.id) {
      const broken = !collab.eventSource || collab.eventSource.readyState === EventSource.CLOSED;
      if (collab.subscribedTaskId !== collab.activeTask.id || broken) {
        subscribeTaskSse(collab.activeTask.id);
      }
    }
  } catch {}
}

function closeTaskSse({ resetAttempts = true } = {}) {
  if (collab.reconnectTimer) {
    clearTimeout(collab.reconnectTimer);
    collab.reconnectTimer = null;
  }
  if (collab.eventSource) {
    try { collab.eventSource.close(); } catch {}
    collab.eventSource = null;
  }
  collab.subscribedTaskId = '';
  if (resetAttempts) collab.reconnectAttempts = 0;
}

function scheduleSseReconnect(taskId) {
  if (collab.reconnectTimer || !taskId || collab.settledTaskIds.has(taskId)) return;
  const delay = Math.min(15_000, 1500 * Math.pow(2, collab.reconnectAttempts));
  collab.reconnectAttempts += 1;
  collab.reconnectTimer = setTimeout(() => {
    collab.reconnectTimer = null;
    if (collab.activeTask?.id === taskId && isActiveStatus(collab.activeTask.status)) {
      subscribeTaskSse(taskId, { preserveBackoff: true });
    }
  }, delay);
}

function subscribeTaskSse(taskId, { preserveBackoff = false } = {}) {
  if (!taskId || collab.settledTaskIds.has(taskId)) return;
  const existingAlive = collab.subscribedTaskId === taskId
    && collab.eventSource
    && collab.eventSource.readyState !== EventSource.CLOSED;
  if (existingAlive) return;

  const switchingTask = collab.subscribedTaskId && collab.subscribedTaskId !== taskId;
  closeTaskSse({ resetAttempts: !preserveBackoff || switchingTask });
  collab.subscribedTaskId = taskId;
  collab.lastSseActivityAt = Date.now();
  const es = new EventSource(`/api/collab/tasks/${encodeURIComponent(taskId)}/events`);
  collab.eventSource = es;

  es.onopen = () => {
    if (collab.eventSource === es) {
      collab.reconnectAttempts = 0;
      collab.lastSseActivityAt = Date.now();
    }
  };

  es.onmessage = (e) => {
    if (collab.eventSource !== es) return;
    collab.lastSseActivityAt = Date.now();
    let ev;
    try { ev = JSON.parse(e.data); } catch { return; }
    applyCollabEvent(ev);
  };

  es.onerror = () => {
    if (collab.eventSource !== es) return;
    const current = collab.currentBoardTask?.id === taskId ? collab.currentBoardTask : collab.activeTask;
    if (collab.settledTaskIds.has(taskId) || (current && isTerminalStatus(current.status))) {
      closeTaskSse({ resetAttempts: true });
      return;
    }
    if (es.readyState === EventSource.CLOSED) {
      try { es.close(); } catch {}
      collab.eventSource = null;
      collab.subscribedTaskId = '';
      scheduleSseReconnect(taskId);
    }
  };
}

function applyCollabEvent(ev) {
  if (!ev || typeof ev !== 'object') return;
  const evTaskId = ev.taskId || ev.task?.id || '';
  const prevSeq = evTaskId ? (collab.lastSeqByTask.get(evTaskId) || 0) : 0;

  if (ev.type === 'snapshot' && ev.task) {
    const task = ev.task;
    // Ignore stale snapshots older than already-applied event seq
    if (Number.isInteger(ev.seq) && ev.seq < prevSeq) return;
    // Do not revive a settled terminal task from an equal-or-older snapshot
    if (collab.settledTaskIds.has(task.id) && isActiveStatus(task.status) && (!Number.isInteger(ev.seq) || ev.seq <= prevSeq)) {
      return;
    }
    if (Number.isInteger(ev.seq)) collab.lastSeqByTask.set(task.id, Math.max(prevSeq, ev.seq));

    bumpStateEpoch();
    if (isActiveStatus(task.status)) {
      collab.settledTaskIds.delete(task.id);
      collab.activeTask = task;
      collab.recentTask = null;
    } else {
      rememberSettledTask(task.id);
      if (collab.activeTask?.id === task.id) collab.activeTask = null;
      collab.recentTask = task;
    }
    if (task.status === 'waiting_user' && task.pendingInteraction) {
      const nextKey = interactionKeyOf(task.id, task.pendingInteraction);
      if (nextKey !== collab.activeInteractionKey) {
        collab.activeInteractionKey = nextKey;
        collab.questionDrafts = Object.create(null);
      }
    } else if (collab.activeInteractionKey.startsWith(`${task.id}:`)) {
      collab.activeInteractionKey = '';
      collab.questionDrafts = Object.create(null);
    }
    if (!collab.dom.boardModal.classList.contains('hidden') && collab.requestedBoardTaskId === task.id) {
      collab.currentBoardTask = task;
      renderBoardFull();
    }
    updateSidebarEntryState();
    renderTopbar();
    ensureRunningTimers();
    if (ev.done) closeTaskSse({ resetAttempts: true });
    return;
  }

  if (evTaskId && Number.isInteger(ev.seq)) {
    if (ev.seq <= prevSeq) return;
    collab.lastSeqByTask.set(evTaskId, ev.seq);
  }

  const targets = [];
  if (collab.activeTask?.id === ev.taskId) targets.push(collab.activeTask);
  if (collab.currentBoardTask?.id === ev.taskId && collab.currentBoardTask !== collab.activeTask) {
    targets.push(collab.currentBoardTask);
  }
  if (!targets.length) return;

  if (ev.type !== 'step_delta') bumpStateEpoch();

  let needsResync = false;
  let waitingKeyChanged = false;

  for (const task of targets) {
    if (!Array.isArray(task.steps)) task.steps = [];
    const idx = Number.isInteger(ev.stepIndex) ? ev.stepIndex : -1;
    if (idx > task.steps.length) needsResync = true;

    if (ev.type === 'step_start' && idx >= 0 && ev.step) {
      task.steps[idx] = { ...ev.step, content: '', toolSteps: [] };
      task.currentStepIndex = idx;
      task.currentPhase = ev.currentPhase || ev.step.phase || task.currentPhase;
      task.status = 'running';
      task.pendingInteraction = null;
    } else if (ev.type === 'step_session' && task.steps[idx]) {
      task.steps[idx].sessionId = ev.sessionId || '';
    } else if (ev.type === 'step_status' && task.steps[idx]) {
      task.steps[idx].statusLabel = ev.statusLabel || '';
    } else if (ev.type === 'step_tool' && task.steps[idx] && ev.toolStep) {
      if (!Array.isArray(task.steps[idx].toolSteps)) task.steps[idx].toolSteps = [];
      const pos = ev.toolStep.key ? task.steps[idx].toolSteps.findIndex((s) => s.key === ev.toolStep.key) : -1;
      if (pos >= 0) task.steps[idx].toolSteps[pos] = ev.toolStep;
      else task.steps[idx].toolSteps.push(ev.toolStep);
      if (ev.statusLabel) task.steps[idx].statusLabel = ev.statusLabel;
    } else if (ev.type === 'step_delta' && task.steps[idx]) {
      task.steps[idx].content = typeof ev.text === 'string' ? ev.text : '';
    } else if (ev.type === 'waiting_user' && ev.interaction) {
      const nextKey = interactionKeyOf(task.id, ev.interaction);
      if (nextKey !== collab.activeInteractionKey) waitingKeyChanged = true;
      task.status = 'waiting_user';
      task.pendingInteraction = ev.interaction;
      if (idx >= 0 && task.steps[idx] && ev.interaction.kind === 'native_question') {
        task.steps[idx].status = 'waiting_user';
        task.steps[idx].statusLabel = '等待你确认选择…';
      }
    } else if (ev.type === 'user_answered') {
      const currentIntId = task.pendingInteraction?.interactionId || '';
      const evIntId = ev.interactionId || ev.clarification?.interactionId || '';
      // Ignore stale user_answered for a previous interaction when a newer interaction is already pending
      if (currentIntId && evIntId && currentIntId !== evIntId) continue;
      task.status = 'running';
      task.pendingInteraction = null;
      if (ev.clarification) {
        if (!Array.isArray(task.userClarifications)) task.userClarifications = [];
        const dup = task.userClarifications.some((c) =>
          (ev.clarification.interactionId && c.interactionId === ev.clarification.interactionId)
          || (c.answeredAt && c.answeredAt === ev.clarification.answeredAt && c.checkpoint === ev.clarification.checkpoint)
        );
        if (!dup) task.userClarifications.push(ev.clarification);
      }
      if (idx >= 0 && task.steps[idx]) {
        task.steps[idx].status = 'running';
        task.steps[idx].statusLabel = ev.statusLabel || '继续执行中…';
      }
    } else if (ev.type === 'step_done' && idx >= 0 && ev.step) {
      task.steps[idx] = { ...task.steps[idx], ...ev.step };
      if (Number.isInteger(ev.finalStepIndex)) task.finalStepIndex = ev.finalStepIndex;
      if (ev.usageSummary) task.usageSummary = ev.usageSummary;
    } else if (ev.type === 'task_done') {
      task.status = ev.status || task.status;
      task.error = ev.error || '';
      task.durationMs = ev.durationMs ?? task.durationMs;
      task.finalFile = ev.finalFile || task.finalFile;
      if (Array.isArray(ev.deliverables)) task.deliverables = ev.deliverables;
      if (ev.delivery) task.delivery = ev.delivery;
      if (Number.isInteger(ev.finalStepIndex)) task.finalStepIndex = ev.finalStepIndex;
      if (ev.usageSummary) task.usageSummary = ev.usageSummary;
      task.pendingInteraction = null;
      task.currentStepIndex = -1;
    }
  }

  if (ev.type === 'waiting_user' && ev.interaction) {
    const nextKey = interactionKeyOf(ev.taskId, ev.interaction);
    if (waitingKeyChanged || nextKey !== collab.activeInteractionKey) {
      collab.activeInteractionKey = nextKey;
      collab.questionDrafts = Object.create(null);
      toast('多智能体协作需要你的确认选择，请打开群聊查看', 'info');
    }
  } else if (ev.type === 'user_answered') {
    const curIntId = collab.currentBoardTask?.pendingInteraction?.interactionId || collab.activeTask?.pendingInteraction?.interactionId || '';
    const evIntId = ev.interactionId || ev.clarification?.interactionId || '';
    if (!curIntId || !evIntId || curIntId === evIntId) {
      collab.activeInteractionKey = '';
      collab.questionDrafts = Object.create(null);
    }
  } else if (ev.type === 'task_done') {
    rememberSettledTask(ev.taskId);
    const settled = collab.currentBoardTask?.id === ev.taskId ? collab.currentBoardTask : collab.activeTask;
    if (collab.activeTask?.id === ev.taskId) collab.activeTask = null;
    if (settled) collab.recentTask = settled;
    collab.activeInteractionKey = '';
    closeTaskSse({ resetAttempts: true });
    const delivCount = Array.isArray(ev.deliverables) ? ev.deliverables.length : (Array.isArray(settled?.deliverables) ? settled.deliverables.length : 0);
    if (ev.status === 'done') {
      toast(
        delivCount > 0
          ? `多智能体协作完成！已通过 oneUI 主动发送 ${delivCount} 项产物`
          : '多智能体三阶段协作全部完成！',
        'ok'
      );
    } else if (ev.status === 'partial_failed') toast('部分阶段未完成，已保留前序产物并支持断点重试', 'info');
    else if (ev.status === 'interrupted') toast('协作任务已中断，已保留已完成步骤产物', 'info');
    else if (ev.status === 'cancelled') toast('已中止多智能体协作任务', 'info');
  }

  if (needsResync && ev.taskId) {
    void refreshOpenBoardTask(ev.taskId);
  }

  if (ev.type !== 'step_delta' && ev.type !== 'step_tool') {
    updateSidebarEntryState();
    renderTopbar();
    ensureRunningTimers();
  }

  if (!collab.dom.boardModal.classList.contains('hidden') && collab.currentBoardTask?.id === ev.taskId) {
    if (ev.type === 'step_delta') {
      patchBoardStepBody(ev.stepIndex);
    } else if (ev.type === 'step_tool' || ev.type === 'step_status') {
      patchBoardStepTools(ev.stepIndex);
    } else {
      renderBoardFull();
      if (ev.type === 'waiting_user') {
        collab.dom.chatFeed.querySelector('#collabPendingQuestionCard')?.scrollIntoView({ behavior: 'smooth', block: 'end' });
      }
    }
  }

  if (ev.type === 'task_done' && ev.status === 'done') {
    const settled = collab.currentBoardTask?.id === ev.taskId ? collab.currentBoardTask : collab.recentTask;
    if (settled) triggerProactiveDelivery(settled, { playSound: true });
  }
}

/* ==================== Config Modal Logic (V2) ==================== */

async function openConfigOrActive() {
  await fetchActiveStatus({ subscribe: true });
  if (collab.activeTask && isActiveStatus(collab.activeTask.status)) {
    await openBoardModal(collab.activeTask.id);
    return;
  }
  await openConfigModal();
}

function makeDefaultSingleSlot(id, preferredBackend) {
  const enabled = enabledBackendList().map(([b]) => b);
  const backend = enabled.includes(preferredBackend) ? preferredBackend : (enabled[0] || '');
  const resolved = backend ? resolveBackendDefaults(backend, state.modelsByBackend.get(backend)) : { model: '', effort: '' };
  return {
    id,
    enabled: Boolean(backend),
    backend,
    model: resolved.model || '',
    effort: resolved.effort || '',
    unavailable: !backend,
    backendVersion: 0,
  };
}

function defaultReviewSlotsFromEnabled() {
  const enabled = enabledBackendList().map(([id]) => id);
  if (!enabled.length) return [];
  const ordered = [
    ...DEFAULT_ORDER.filter((id) => enabled.includes(id)),
    ...enabled.filter((id) => !DEFAULT_ORDER.includes(id)),
  ].slice(0, 3);
  return ordered.map((backend, idx) => {
    const resolved = resolveBackendDefaults(backend, state.modelsByBackend.get(backend));
    return {
      id: `rev-${idx + 1}`,
      enabled: true,
      priority: idx + 1,
      backend,
      model: resolved.model || '',
      effort: resolved.effort || '',
      unavailable: false,
      backendVersion: 0,
    };
  });
}

async function ensureBackendModelsLoaded(backends, { force = false } = {}) {
  const unique = [...new Set(backends.filter(Boolean))];
  await Promise.all(unique.map(async (b) => {
    if (!force && state.modelsByBackend.has(b)) {
      collab.modelLoadErrors.delete(b);
      return;
    }
    const reqSeq = (collab.modelReqSeqByBackend.get(b) || 0) + 1;
    collab.modelReqSeqByBackend.set(b, reqSeq);
    try {
      await loadModels(b, { refresh: force });
      if (collab.modelReqSeqByBackend.get(b) === reqSeq) {
        collab.modelLoadErrors.delete(b);
      }
    } catch (err) {
      if (collab.modelReqSeqByBackend.get(b) === reqSeq) {
        collab.modelLoadErrors.set(b, err?.message || '模型清单加载失败');
      }
    }
  }));
}

function renderConfigBanner() {
  const banner = collab.dom.configStatusBanner;
  if (!banner) return;
  if (collab.configLoadFailed) {
    banner.classList.remove('hidden');
    banner.innerHTML = `
      <div><b>加载配置失败：</b>${esc(collab.configCorruptMessage || '请检查后端服务状态后重试')}</div>
      <div class="collab-redaction-actions">
        <button class="collab-mini-btn primary" type="button" data-cfg-act="retry">重新加载配置</button>
      </div>
    `;
    banner.querySelector('[data-cfg-act="retry"]').onclick = () => void openConfigModal();
    return;
  }
  if (collab.configCorruptMessage) {
    banner.classList.remove('hidden');
    banner.innerHTML = `<div><b>⚠ 配置文件告警：</b>${esc(collab.configCorruptMessage)}</div>`;
    return;
  }
  banner.classList.add('hidden');
  banner.innerHTML = '';
}

function hydrateSlotFromSaved(saved, fallbackId, preferredBackend) {
  if (!saved || !saved.backend) return makeDefaultSingleSlot(fallbackId, preferredBackend);
  return {
    id: saved.id || fallbackId,
    enabled: saved.enabled !== false,
    backend: saved.backend,
    model: saved.model || '',
    effort: saved.effort || '',
    unavailable: Boolean(saved.unavailable || !isBackendAvailable(saved.backend)),
    backendVersion: 0,
  };
}

async function openConfigModal() {
  ensureDom();
  captureFocusForModal();
  const reqSeq = ++collab.configLoadSeq;
  collab.configLoading = true;
  collab.configLoadFailed = false;
  collab.configCorruptMessage = '';
  collab.submitting = false;
  collab.redactionSeq += 1;
  collab.redactionConfirmedPrompt = '';

  collab.dom.configModal.classList.remove('hidden');
  collab.dom.redactionAlert.classList.add('hidden');
  collab.dom.configStatusBanner.classList.add('hidden');
  collab.dom.slotsList.innerHTML = '<div class="collab-round-placeholder">正在加载上次保存的协作配置与模型清单…</div>';
  collab.dom.dispatcherWrap.innerHTML = '';
  collab.dom.operateWrap.innerHTML = '';
  collab.dom.auditWrap.innerHTML = '';
  collab.dom.projectSelect.innerHTML = '<option value="">加载中…</option>';
  collab.dom.projectInput.value = '';
  collab.dom.promptInput.value = collab.draftPrompt;
  syncConfigButtons();

  try {
    const data = await api('/api/collab/config');
    if (reqSeq !== collab.configLoadSeq || collab.dom.configModal.classList.contains('hidden')) return;

    const cfg = data.config || null;
    collab.configCache = cfg;
    collab.configCorruptMessage = data.configCorrupt ? (data.configError || '配置文件损坏') : '';
    collab.workspaceDir = data.workspaceDir || state.workspaceDir || '';
    collab.projects = Array.isArray(data.projects) ? data.projects : [];

    if (cfg) {
      collab.draftDispatcher = hydrateSlotFromSaved(cfg.dispatcher, 'dispatcher', 'agy');
      collab.draftReviewSlots = Array.isArray(cfg.reviewSlots)
        ? cfg.reviewSlots.map((s, idx) => ({
            id: s.id || `rev-${idx + 1}`,
            enabled: s.enabled !== false,
            priority: idx + 1,
            backend: s.backend,
            model: s.model || '',
            effort: s.effort || '',
            unavailable: Boolean(s.unavailable || !isBackendAvailable(s.backend)),
            backendVersion: 0,
          }))
        : defaultReviewSlotsFromEnabled();
      collab.draftOperateSlot = hydrateSlotFromSaved(cfg.operateSlot, 'operate', 'codex');
      collab.draftAuditSlot = hydrateSlotFromSaved(cfg.auditSlot, 'audit', 'agy');
      collab.draftProjectDir = cfg.projectDir || collab.workspaceDir;
      collab.draftTimeoutSec = Number(cfg.roundTimeoutSec) || 1200;
      collab.draftMaxReworks = Number.isInteger(cfg.maxReworks) ? cfg.maxReworks : 1;
      collab.draftDeliveryChannel = cfg.deliveryChannel || 'oneui';
      collab.draftTimeoutEdited = false;
    } else {
      collab.draftDispatcher = makeDefaultSingleSlot('dispatcher', 'agy');
      collab.draftReviewSlots = defaultReviewSlotsFromEnabled();
      collab.draftOperateSlot = makeDefaultSingleSlot('operate', 'codex');
      collab.draftAuditSlot = makeDefaultSingleSlot('audit', 'agy');
      collab.draftProjectDir = collab.workspaceDir;
      collab.draftTimeoutSec = 1200;
      collab.draftMaxReworks = 1;
      collab.draftDeliveryChannel = 'oneui';
      collab.draftTimeoutEdited = false;
    }

    const allSlots = [
      collab.draftDispatcher,
      ...collab.draftReviewSlots,
      collab.draftOperateSlot,
      collab.draftAuditSlot,
    ].filter(Boolean);

    await ensureBackendModelsLoaded([
      ...enabledBackendList().map(([id]) => id),
      ...allSlots.filter((s) => !s.unavailable).map((s) => s.backend),
    ]);
    if (reqSeq !== collab.configLoadSeq || collab.dom.configModal.classList.contains('hidden')) return;

    for (const slot of allSlots) {
      if (!slot.model && !slot.unavailable && state.modelsByBackend.has(slot.backend)) {
        const resolved = resolveBackendDefaults(slot.backend, state.modelsByBackend.get(slot.backend));
        slot.model = resolved.model || '';
        if (!slot.effort) slot.effort = resolved.effort || '';
      }
    }

    collab.configLoading = false;
    renderConfigBanner();
    renderProjectPicker();
    collab.dom.timeoutInput.value = String(Number((collab.draftTimeoutSec / 60).toFixed(2)));
    collab.dom.maxReworksSelect.value = String(collab.draftMaxReworks);
    if (collab.dom.deliveryChannelSelect) {
      collab.dom.deliveryChannelSelect.value = collab.draftDeliveryChannel || 'oneui';
    }
    collab.dom.promptInput.value = collab.draftPrompt;
    renderAllConfigSlots();
    syncConfigButtons();
    collab.dom.promptInput.focus();
  } catch (err) {
    if (reqSeq !== collab.configLoadSeq) return;
    collab.configLoading = false;
    collab.configLoadFailed = true;
    collab.configCorruptMessage = err?.message || '加载失败';
    collab.dom.slotsList.innerHTML = '';
    renderConfigBanner();
    syncConfigButtons();
    toast(`加载协作配置失败：${err.message}`, 'error');
  }
}

function closeConfigModal() {
  collab.configLoadSeq += 1;
  collab.configLoading = false;
  collab.dom.configModal?.classList.add('hidden');
  restoreFocusIfAllClosed();
}

function renderProjectPicker() {
  const select = collab.dom.projectSelect;
  const input = collab.dom.projectInput;
  const options = ['<option value="">快捷选择工作区目录…</option>'];
  for (const p of collab.projects) {
    const label = p.isRoot ? `${p.name}（默认目录）` : p.name;
    options.push(`<option value="${esc(p.path)}">${esc(label)}</option>`);
  }
  select.innerHTML = options.join('');
  const exact = collab.projects.some((p) => p.path === collab.draftProjectDir);
  select.value = exact ? collab.draftProjectDir : '';
  input.value = collab.draftProjectDir || '';
}

function resolveSlotModelAndEffort(slot) {
  const modelsPayload = state.modelsByBackend.get(slot.backend);
  const models = Array.isArray(modelsPayload?.models) ? modelsPayload.models : [];
  const loadError = collab.modelLoadErrors.get(slot.backend) || '';
  const hasModels = models.length > 0;
  const resolved = resolveBackendDefaults(slot.backend, modelsPayload);
  const modelInCatalog = hasModels && Boolean(slot.model) && models.some((m) => m.id === slot.model);
  const missingModel = hasModels && Boolean(slot.model) && !modelInCatalog;
  const effectiveModelId = hasModels
    ? (modelInCatalog ? slot.model : (resolved.model || models[0]?.id || ''))
    : (slot.model || '');
  const selectedModelObj = models.find((m) => m.id === effectiveModelId);
  const effortInfo = hasModels
    ? effortOptions(selectedModelObj, slot.effort || resolved.effort, {
        efforts: Array.isArray(modelsPayload?.efforts) ? modelsPayload.efforts : [],
        defaultEffort: modelsPayload?.defaultEffort || 'high',
      })
    : { list: [slot.effort || 'high'], target: slot.effort || 'high' };
  return {
    models,
    hasModels,
    loadError,
    missingModel,
    effectiveModelId,
    effortInfo,
    effortLabels: modelsPayload?.effortLabels || {},
  };
}

function renderSingleStageSlot(containerEl, slot, { roleBadge, fieldPrefix }) {
  if (!containerEl || !slot) return;
  const enabledBackends = enabledBackendList();
  const unavailable = Boolean(slot.unavailable || !isBackendAvailable(slot.backend));
  const { models, hasModels, loadError, missingModel, effectiveModelId, effortInfo, effortLabels } = resolveSlotModelAndEffort(slot);

  const warnings = [];
  if (slot.enabled && unavailable) {
    warnings.push(`智能体「${esc(backendLabel(slot.backend))}」不可用，请切换智能体或关闭本阶段`);
  } else if (slot.enabled && loadError) {
    warnings.push(`模型目录加载失败（${esc(loadError)}） <button class="collab-mini-btn" type="button" data-single-act="retry-models">重试</button>`);
  } else if (slot.enabled && missingModel) {
    warnings.push(`上次记忆的模型「${esc(slot.model)}」不在当前目录中，已暂用默认模型`);
  }

  const backendOptions = [...enabledBackends];
  if (slot.backend && !backendOptions.some(([id]) => id === slot.backend)) {
    backendOptions.push([slot.backend, `${backendLabel(slot.backend)}（不可用）`]);
  }

  const modelOptionsHtml = hasModels
    ? models.map((m) => `<option value="${esc(m.id)}" ${m.id === effectiveModelId ? 'selected' : ''}>${esc(m.name || m.id)}</option>`).join('')
    : `<option value="${esc(slot.model || '')}">${esc(loadError ? '模型加载失败' : (slot.model || '无可用模型'))}</option>`;

  const effortOptionsHtml = effortInfo.list.map((lv) => {
    const label = effortLabels[lv] ? `${lv} (${effortLabels[lv]})` : lv;
    return `<option value="${esc(lv)}" ${lv === effortInfo.target ? 'selected' : ''}>${esc(label)}</option>`;
  }).join('');

  containerEl.innerHTML = `
    <div class="collab-slot-card ${slot.enabled && !unavailable ? '' : 'is-disabled'}" data-single-stage="${esc(fieldPrefix)}">
      <div class="collab-slot-head">
        <div class="collab-slot-head-left">
          <label style="display:inline-flex;align-items:center;gap:6px;cursor:pointer;font-size:12.5px">
            <input type="checkbox" data-single-field="enabled" ${slot.enabled ? 'checked' : ''}>
            <span>启用</span>
          </label>
          <span class="collab-slot-role">${esc(roleBadge)}</span>
        </div>
      </div>
      <div class="collab-slot-grid">
        <select class="collab-select" data-single-field="backend" aria-label="${esc(roleBadge)}智能体">
          ${backendOptions.map(([id, label]) => `<option value="${esc(id)}" ${id === slot.backend ? 'selected' : ''}>${esc(label)}</option>`).join('')}
        </select>
        <select class="collab-select" data-single-field="model" aria-label="${esc(roleBadge)}模型" ${!hasModels ? 'disabled' : ''}>
          ${modelOptionsHtml}
        </select>
        <select class="collab-select" data-single-field="effort" aria-label="${esc(roleBadge)}推理强度" ${!hasModels ? 'disabled' : ''}>
          ${effortOptionsHtml}
        </select>
      </div>
      ${warnings.map((w) => `<div class="collab-slot-warn">${w}</div>`).join('')}
    </div>
  `;

  const stageDraftKey = fieldPrefix === 'dispatcher'
    ? 'draftDispatcher'
    : fieldPrefix === 'operate'
      ? 'draftOperateSlot'
      : 'draftAuditSlot';

  containerEl.querySelector('[data-single-field="enabled"]').onchange = (e) => {
    slot.enabled = e.target.checked;
    renderSingleStageSlot(containerEl, slot, { roleBadge, fieldPrefix });
    syncConfigButtons();
  };
  containerEl.querySelector('[data-single-field="backend"]').onchange = async (e) => {
    const nextBackend = e.target.value;
    const myConfigSeq = collab.configLoadSeq;
    slot.backend = nextBackend;
    slot.unavailable = !isBackendAvailable(nextBackend);
    slot.backendVersion = (slot.backendVersion || 0) + 1;
    const myVer = slot.backendVersion;
    renderSingleStageSlot(containerEl, slot, { roleBadge, fieldPrefix });
    syncConfigButtons();

    await ensureBackendModelsLoaded([nextBackend]);
    if (
      myConfigSeq !== collab.configLoadSeq
      || collab.dom.configModal.classList.contains('hidden')
      || collab[stageDraftKey] !== slot
      || slot.backend !== nextBackend
      || slot.backendVersion !== myVer
    ) return;
    const resolved = resolveBackendDefaults(nextBackend, state.modelsByBackend.get(nextBackend));
    slot.model = resolved.model || '';
    slot.effort = resolved.effort || '';
    renderSingleStageSlot(containerEl, slot, { roleBadge, fieldPrefix });
    syncConfigButtons();
  };
  containerEl.querySelector('[data-single-field="model"]').onchange = (e) => {
    slot.model = e.target.value;
    const { effortInfo: nextEff } = resolveSlotModelAndEffort(slot);
    slot.effort = nextEff.target;
    renderSingleStageSlot(containerEl, slot, { roleBadge, fieldPrefix });
    syncConfigButtons();
  };
  containerEl.querySelector('[data-single-field="effort"]').onchange = (e) => {
    slot.effort = e.target.value;
  };
  containerEl.querySelector('[data-single-act="retry-models"]')?.addEventListener('click', async () => {
    const myConfigSeq = collab.configLoadSeq;
    await ensureBackendModelsLoaded([slot.backend], { force: true });
    if (myConfigSeq !== collab.configLoadSeq || collab.dom.configModal.classList.contains('hidden')) return;
    renderAllConfigSlots();
    syncConfigButtons();
  });
}

function renderAllConfigSlots() {
  renderSingleStageSlot(collab.dom.dispatcherWrap, collab.draftDispatcher, { roleBadge: '调度员 · 预检与协调', fieldPrefix: 'dispatcher' });
  renderDraftReviewSlots();
  renderSingleStageSlot(collab.dom.operateWrap, collab.draftOperateSlot, { roleBadge: '操作开发 · 全权限交付', fieldPrefix: 'operate' });
  renderSingleStageSlot(collab.dom.auditWrap, collab.draftAuditSlot, { roleBadge: '回检优化 · 复查与改进', fieldPrefix: 'audit' });
}

function renderDraftReviewSlots() {
  const listEl = collab.dom.slotsList;
  const enabledBackends = enabledBackendList();
  const activeIndices = collab.draftReviewSlots
    .map((s, idx) => (isSlotUsable(s) ? idx : -1))
    .filter((idx) => idx >= 0);
  const lastActiveIdx = activeIndices.at(-1) ?? -1;

  if (!collab.draftReviewSlots.length) {
    listEl.innerHTML = '<div class="collab-round-placeholder">暂无评审槽位，可点击下方「+ 添加评审槽位」添加，或直接运行操作/回检阶段。</div>';
    collab.dom.addSlotBtn.disabled = collab.addingSlot || enabledBackends.length === 0;
    collab.dom.slotCountHint.textContent = `已启用 0 个评审槽位（最多 ${MAX_REVIEW_SLOTS} 个）`;
    return;
  }

  listEl.innerHTML = collab.draftReviewSlots.map((slot, idx) => {
    const unavailable = Boolean(slot.unavailable || !isBackendAvailable(slot.backend));
    const { models, hasModels, loadError, missingModel, effectiveModelId, effortInfo, effortLabels } = resolveSlotModelAndEffort(slot);

    const warnings = [];
    if (slot.enabled && unavailable) {
      warnings.push(`智能体「${esc(backendLabel(slot.backend))}」当前不可用，请取消勾选或切换其他智能体`);
    } else if (slot.enabled && loadError) {
      warnings.push(`模型目录加载失败（${esc(loadError)}） <button class="collab-mini-btn" type="button" data-slot-act="retry-models">重试</button>`);
    } else if (slot.enabled && missingModel) {
      warnings.push(`上次记忆的模型「${esc(slot.model)}」不在当前目录中，已暂用默认模型`);
    }

    const activePos = activeIndices.indexOf(idx);
    const roleText = unavailable
      ? '不可用'
      : !slot.enabled
        ? '已停用'
        : activeIndices.length === 1
          ? '单节点评审方案'
          : activePos === 0
            ? `评审 1/${activeIndices.length} · 首发初稿`
            : idx === lastActiveIdx
              ? `评审 ${activeIndices.length}/${activeIndices.length} · 最高优终审`
              : `评审 ${activePos + 1}/${activeIndices.length} · 评分修订`;

    const backendOptions = [...enabledBackends];
    if (!backendOptions.some(([id]) => id === slot.backend)) {
      backendOptions.push([slot.backend, `${backendLabel(slot.backend)}（不可用）`]);
    }

    const modelOptionsHtml = hasModels
      ? models.map((m) => `<option value="${esc(m.id)}" ${m.id === effectiveModelId ? 'selected' : ''}>${esc(m.name || m.id)}</option>`).join('')
      : `<option value="${esc(slot.model || '')}">${esc(loadError ? '模型加载失败' : (slot.model || '无可用模型'))}</option>`;

    const effortOptionsHtml = effortInfo.list.map((lv) => {
      const label = effortLabels[lv] ? `${lv} (${effortLabels[lv]})` : lv;
      return `<option value="${esc(lv)}" ${lv === effortInfo.target ? 'selected' : ''}>${esc(label)}</option>`;
    }).join('');

    return `
      <div class="collab-slot-card ${slot.enabled && !unavailable ? '' : 'is-disabled'} ${idx === lastActiveIdx ? 'is-final-slot' : ''}" data-slot-id="${esc(slot.id)}" draggable="true">
        <div class="collab-slot-head">
          <div class="collab-slot-head-left">
            <span class="collab-drag-handle" title="拖拽调整优先级顺序">⋮⋮</span>
            <label style="display:inline-flex;align-items:center;gap:6px;cursor:pointer;font-size:12.5px">
              <input type="checkbox" data-slot-field="enabled" ${slot.enabled ? 'checked' : ''}>
              <span>启用</span>
            </label>
            <span class="collab-slot-role">${esc(roleText)}</span>
          </div>
          <div class="collab-slot-controls">
            <button class="collab-icon-sm" type="button" data-slot-act="up" ${idx === 0 ? 'disabled' : ''} title="上移（降低优先级 / 更早发言）" aria-label="上移">↑</button>
            <button class="collab-icon-sm" type="button" data-slot-act="down" ${idx === collab.draftReviewSlots.length - 1 ? 'disabled' : ''} title="下移（提高优先级 / 更晚把关）" aria-label="下移">↓</button>
            <button class="collab-icon-sm danger" type="button" data-slot-act="remove" title="移除评审槽位" aria-label="移除槽位">×</button>
          </div>
        </div>
        <div class="collab-slot-grid">
          <select class="collab-select" data-slot-field="backend" aria-label="选择评审智能体">
            ${backendOptions.map(([id, label]) => `<option value="${esc(id)}" ${id === slot.backend ? 'selected' : ''}>${esc(label)}</option>`).join('')}
          </select>
          <select class="collab-select" data-slot-field="model" aria-label="选择评审模型" ${!hasModels ? 'disabled' : ''}>
            ${modelOptionsHtml}
          </select>
          <select class="collab-select" data-slot-field="effort" aria-label="选择评审推理强度" ${!hasModels ? 'disabled' : ''}>
            ${effortOptionsHtml}
          </select>
        </div>
        ${warnings.map((w) => `<div class="collab-slot-warn">${w}</div>`).join('')}
      </div>
    `;
  }).join('');

  listEl.querySelectorAll('.collab-slot-card').forEach((card) => {
    const slotId = card.dataset.slotId;
    const findSlot = () => collab.draftReviewSlots.find((s) => s.id === slotId);
    const findIndex = () => collab.draftReviewSlots.findIndex((s) => s.id === slotId);

    card.querySelector('[data-slot-field="enabled"]').onchange = (e) => {
      const slot = findSlot();
      if (!slot) return;
      slot.enabled = e.target.checked;
      renderDraftReviewSlots();
      syncConfigButtons();
    };
    card.querySelector('[data-slot-field="backend"]').onchange = async (e) => {
      const slot = findSlot();
      if (!slot) return;
      const myConfigSeq = collab.configLoadSeq;
      const nextBackend = e.target.value;
      slot.backend = nextBackend;
      slot.unavailable = !isBackendAvailable(nextBackend);
      slot.backendVersion = (slot.backendVersion || 0) + 1;
      const myVer = slot.backendVersion;
      renderDraftReviewSlots();
      syncConfigButtons();

      await ensureBackendModelsLoaded([nextBackend]);
      if (myConfigSeq !== collab.configLoadSeq || collab.dom.configModal.classList.contains('hidden')) return;
      const latestSlot = findSlot();
      if (!latestSlot || latestSlot !== slot || latestSlot.backend !== nextBackend || latestSlot.backendVersion !== myVer) return;
      const resolved = resolveBackendDefaults(nextBackend, state.modelsByBackend.get(nextBackend));
      latestSlot.model = resolved.model || '';
      latestSlot.effort = resolved.effort || '';
      renderDraftReviewSlots();
      syncConfigButtons();
    };
    card.querySelector('[data-slot-field="model"]').onchange = (e) => {
      const slot = findSlot();
      if (!slot) return;
      slot.model = e.target.value;
      const { effortInfo } = resolveSlotModelAndEffort(slot);
      slot.effort = effortInfo.target;
      renderDraftReviewSlots();
      syncConfigButtons();
    };
    card.querySelector('[data-slot-field="effort"]').onchange = (e) => {
      const slot = findSlot();
      if (!slot) return;
      slot.effort = e.target.value;
    };
    card.querySelector('[data-slot-act="retry-models"]')?.addEventListener('click', async () => {
      const slot = findSlot();
      if (!slot) return;
      const myConfigSeq = collab.configLoadSeq;
      await ensureBackendModelsLoaded([slot.backend], { force: true });
      if (myConfigSeq !== collab.configLoadSeq || collab.dom.configModal.classList.contains('hidden')) return;
      renderAllConfigSlots();
      syncConfigButtons();
    });
    card.querySelector('[data-slot-act="up"]').onclick = () => moveDraftSlotById(slotId, -1);
    card.querySelector('[data-slot-act="down"]').onclick = () => moveDraftSlotById(slotId, 1);
    card.querySelector('[data-slot-act="remove"]').onclick = () => {
      const idx = findIndex();
      if (idx < 0) return;
      collab.draftReviewSlots.splice(idx, 1);
      renumberDraftReviewSlots();
      renderDraftReviewSlots();
      syncConfigButtons();
    };

    card.ondragstart = (e) => {
      collab.dragSlotId = slotId;
      e.dataTransfer.effectAllowed = 'move';
      try { e.dataTransfer.setData(DRAG_MIME, slotId); } catch {}
    };
    card.ondragend = () => {
      collab.dragSlotId = '';
      listEl.querySelectorAll('.is-drag-over').forEach((n) => n.classList.remove('is-drag-over'));
    };
    card.ondragover = (e) => {
      if (!collab.dragSlotId && !Array.from(e.dataTransfer?.types || []).includes(DRAG_MIME)) return;
      e.preventDefault();
      card.classList.add('is-drag-over');
    };
    card.ondragleave = () => card.classList.remove('is-drag-over');
    card.ondrop = (e) => {
      e.preventDefault();
      card.classList.remove('is-drag-over');
      const sourceId = collab.dragSlotId || e.dataTransfer?.getData(DRAG_MIME) || '';
      collab.dragSlotId = '';
      if (!sourceId || sourceId === slotId) return;
      const fromIdx = collab.draftReviewSlots.findIndex((s) => s.id === sourceId);
      const toIdx = findIndex();
      if (fromIdx < 0 || toIdx < 0 || fromIdx === toIdx) return;
      const [item] = collab.draftReviewSlots.splice(fromIdx, 1);
      if (!item) return;
      collab.draftReviewSlots.splice(toIdx, 0, item);
      renumberDraftReviewSlots();
      renderDraftReviewSlots();
    };
  });

  collab.dom.addSlotBtn.disabled = collab.addingSlot || collab.draftReviewSlots.length >= MAX_REVIEW_SLOTS || enabledBackends.length === 0;
  collab.dom.slotCountHint.textContent = `已启用 ${activeIndices.length}/${collab.draftReviewSlots.length} 个评审槽位（最多 ${MAX_REVIEW_SLOTS} 个，可重复选同一智能体）`;
}

function renumberDraftReviewSlots() {
  collab.draftReviewSlots.forEach((s, i) => { s.priority = i + 1; });
}

function moveDraftSlotById(slotId, delta) {
  const idx = collab.draftReviewSlots.findIndex((s) => s.id === slotId);
  const target = idx + delta;
  if (idx < 0 || target < 0 || target >= collab.draftReviewSlots.length) return;
  const [item] = collab.draftReviewSlots.splice(idx, 1);
  collab.draftReviewSlots.splice(target, 0, item);
  renumberDraftReviewSlots();
  renderDraftReviewSlots();
}

async function addDraftReviewSlot() {
  if (collab.addingSlot || collab.draftReviewSlots.length >= MAX_REVIEW_SLOTS) return;
  const enabled = enabledBackendList().map(([id]) => id);
  if (!enabled.length) return;
  const myConfigSeq = collab.configLoadSeq;
  collab.addingSlot = true;
  collab.dom.addSlotBtn.disabled = true;
  try {
    const used = new Set(collab.draftReviewSlots.map((s) => s.backend));
    const pick = enabled.find((id) => !used.has(id)) || enabled[0];
    await ensureBackendModelsLoaded([pick]);
    if (myConfigSeq !== collab.configLoadSeq || collab.dom.configModal.classList.contains('hidden')) return;
    if (collab.draftReviewSlots.length >= MAX_REVIEW_SLOTS) return;
    const resolved = resolveBackendDefaults(pick, state.modelsByBackend.get(pick));
    collab.draftReviewSlots.push({
      id: `rev-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`,
      enabled: true,
      priority: collab.draftReviewSlots.length + 1,
      backend: pick,
      model: resolved.model || '',
      effort: resolved.effort || '',
      unavailable: false,
      backendVersion: 0,
    });
    renumberDraftReviewSlots();
    renderDraftReviewSlots();
    syncConfigButtons();
  } finally {
    collab.addingSlot = false;
    collab.dom.addSlotBtn.disabled = collab.draftReviewSlots.length >= MAX_REVIEW_SLOTS || enabledBackendList().length === 0;
  }
}

function serializeSlot(s, idx = null) {
  const { hasModels, effectiveModelId, effortInfo } = resolveSlotModelAndEffort(s);
  return {
    id: s.id || (idx !== null ? `rev-${idx + 1}` : 'slot'),
    enabled: Boolean(s.enabled),
    ...(idx !== null ? { priority: idx + 1 } : {}),
    backend: s.backend,
    model: hasModels ? effectiveModelId : (s.model || ''),
    effort: hasModels ? effortInfo.target : (s.effort || ''),
  };
}

function buildNormalizedDraftPayload() {
  const timeoutSec = collab.draftTimeoutEdited
    ? Math.max(60, Math.min(3600, Math.round((Number(collab.dom.timeoutInput.value) || 20) * 60)))
    : Math.max(60, Math.min(3600, Math.round(Number(collab.draftTimeoutSec) || 1200)));
  return {
    projectDir: (collab.dom.projectInput.value || collab.draftProjectDir || collab.workspaceDir).trim(),
    roundTimeoutSec: timeoutSec,
    maxReworks: Math.max(0, Math.min(2, Number(collab.dom.maxReworksSelect.value) || 0)),
    deliveryChannel: collab.dom.deliveryChannelSelect?.value || collab.draftDeliveryChannel || 'oneui',
    dispatcher: serializeSlot(collab.draftDispatcher),
    reviewSlots: collab.draftReviewSlots.slice(0, MAX_REVIEW_SLOTS).map((s, idx) => serializeSlot(s, idx)),
    operateSlot: serializeSlot(collab.draftOperateSlot),
    auditSlot: serializeSlot(collab.draftAuditSlot),
  };
}

function hasAnyInvalidEnabledSlot() {
  const all = [
    collab.draftDispatcher,
    ...collab.draftReviewSlots,
    collab.draftOperateSlot,
    collab.draftAuditSlot,
  ].filter(Boolean);
  return all.some((s) => s.enabled && (s.unavailable || !isBackendAvailable(s.backend)));
}

function syncConfigButtons() {
  const locked = collab.configLoading || collab.configLoadFailed || collab.submitting;
  const usableReviews = collab.draftReviewSlots.filter((s) => isSlotUsable(s)).length;
  const usableOperate = isSlotUsable(collab.draftOperateSlot);
  const usableAudit = isSlotUsable(collab.draftAuditSlot);
  const hasAnyPhase = usableReviews >= MIN_REVIEW_SLOTS || usableOperate || usableAudit;
  const invalidEnabled = hasAnyInvalidEnabledSlot();
  const hasPrompt = Boolean((collab.dom.promptInput?.value || '').trim());

  const saveDisabled = locked || invalidEnabled;
  const startDisabled = locked || !hasAnyPhase || invalidEnabled || !hasPrompt;
  if (collab.dom.saveConfigBtn) collab.dom.saveConfigBtn.disabled = saveDisabled;
  if (collab.dom.startBtn) collab.dom.startBtn.disabled = startDisabled;
}

async function saveDraftConfigOnly() {
  if (collab.configLoading || collab.configLoadFailed || collab.submitting) return;
  const payload = buildNormalizedDraftPayload();
  collab.submitting = true;
  syncConfigButtons();
  try {
    const res = await api('/api/collab/config', {
      method: 'PUT',
      body: JSON.stringify(payload),
    });
    collab.configCache = res.config;
    collab.draftTimeoutSec = res.config?.roundTimeoutSec || payload.roundTimeoutSec;
    collab.draftTimeoutEdited = false;
    collab.configCorruptMessage = '';
    renderConfigBanner();
    toast('已记住全部阶段、调度员、模型与推理强度配置', 'ok');
  } catch (err) {
    toast(`保存配置失败：${err.message}`, 'error');
  } finally {
    collab.submitting = false;
    syncConfigButtons();
  }
}

async function submitStartCollab() {
  if (collab.submitting || collab.configLoading || collab.configLoadFailed) return;
  const promptSnapshot = (collab.dom.promptInput.value || '').trim();
  if (!promptSnapshot) return;

  collab.submitting = true;
  syncConfigButtons();

  try {
    if (collab.redactionConfirmedPrompt !== promptSnapshot) {
      const myRedactSeq = ++collab.redactionSeq;
      let preview;
      try {
        preview = await api('/api/redaction/preview', {
          method: 'POST',
          body: JSON.stringify({ text: promptSnapshot }),
        });
        const validCount = preview && typeof preview === 'object' && Number.isSafeInteger(preview.count) && preview.count >= 0;
        const validPending = preview?.pending === undefined || (Number.isSafeInteger(preview.pending) && preview.pending >= 0);
        if (!validCount || !validPending) {
          throw new Error('凭据预检返回格式异常');
        }
      } catch (err) {
        if (myRedactSeq !== collab.redactionSeq || (collab.dom.promptInput.value || '').trim() !== promptSnapshot) return;
        const alertEl = collab.dom.redactionAlert;
        alertEl.classList.remove('hidden');
        alertEl.innerHTML = `
          <div><b>发送前凭据预检失败：</b>${esc(err?.message || '预检接口不可用')}，已暂停启动以避免敏感信息泄露。</div>
          <div class="collab-redaction-actions">
            <button class="collab-mini-btn primary" type="button" data-redact-act="retry">重试预检</button>
            <button class="collab-mini-btn danger" type="button" data-redact-act="force">我已自查无敏感信息，仍要启动</button>
          </div>
        `;
        alertEl.querySelector('[data-redact-act="retry"]').onclick = () => {
          alertEl.classList.add('hidden');
          void submitStartCollab();
        };
        alertEl.querySelector('[data-redact-act="force"]').onclick = () => {
          if ((collab.dom.promptInput.value || '').trim() !== promptSnapshot) return;
          collab.redactionConfirmedPrompt = promptSnapshot;
          alertEl.classList.add('hidden');
          void submitStartCollab();
        };
        return;
      }

      if (myRedactSeq !== collab.redactionSeq || (collab.dom.promptInput.value || '').trim() !== promptSnapshot) return;
      const hitCount = preview.count + (preview.pending || 0);
      const cats = Array.isArray(preview.categories) && preview.categories.length ? `（${preview.categories.join('、')}）` : '';
      if (hitCount > 0) {
        const alertEl = collab.dom.redactionAlert;
        alertEl.classList.remove('hidden');
        alertEl.innerHTML = `
          <div><b>发送前凭据保护提示：</b>检测到 ${hitCount} 处疑似敏感凭据${esc(cats)}，需求提示词将会依次发送给各阶段智能体。</div>
          <div class="collab-redaction-actions">
            <button class="collab-mini-btn primary" type="button" data-redact-act="continue">确认本段原文无敏感信息，继续启动</button>
            <button class="collab-mini-btn" type="button" data-redact-act="edit">返回修改提示词</button>
          </div>
        `;
        alertEl.querySelector('[data-redact-act="continue"]').onclick = () => {
          if ((collab.dom.promptInput.value || '').trim() !== promptSnapshot) return;
          collab.redactionConfirmedPrompt = promptSnapshot;
          alertEl.classList.add('hidden');
          void submitStartCollab();
        };
        alertEl.querySelector('[data-redact-act="edit"]').onclick = () => {
          alertEl.classList.add('hidden');
          collab.dom.promptInput.focus();
        };
        return;
      }
    }

    const cfg = buildNormalizedDraftPayload();
    const res = await api('/api/collab/tasks', {
      method: 'POST',
      body: JSON.stringify({ ...cfg, prompt: promptSnapshot }),
    });
    bumpStateEpoch();
    collab.settledTaskIds.delete(res.task.id);
    collab.configCache = res.config || collab.configCache;
    collab.draftPrompt = '';
    collab.dom.promptInput.value = '';
    collab.redactionConfirmedPrompt = '';
    collab.activeTask = res.task;
    collab.recentTask = null;
    closeConfigModal();
    updateSidebarEntryState();
    renderTopbar();
    ensureRunningTimers();
    subscribeTaskSse(res.task.id);
    await openBoardModal(res.task.id);
  } catch (err) {
    if (err.status === 409 && err.code === 'COLLAB_BUSY' && err.details?.activeTaskId) {
      toast('当前已有协作任务在运行，已为你切换到实时群聊', 'info');
      closeConfigModal();
      await openBoardModal(err.details.activeTaskId);
      return;
    }
    toast(`启动协作失败：${err.message}`, 'error');
  } finally {
    collab.submitting = false;
    syncConfigButtons();
  }
}

/* ==================== Group Chat Board Logic (V2) ==================== */

function resetBoardChrome(loadingMessage = '正在加载协作群聊与各阶段产物…') {
  collab.dom.boardTitle.textContent = '加载中…';
  collab.dom.boardSubtitle.textContent = '';
  collab.dom.boardHeaderActions.innerHTML = `
    <button class="icon-btn sm" type="button" data-collab-close="board" title="关闭 (Esc)" aria-label="关闭">
      <svg viewBox="0 0 24 24" width="15" height="15" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><path d="M18 6 6 18M6 6l12 12"/></svg>
    </button>
  `;
  collab.dom.boardMetaStrip.innerHTML = '';
  collab.dom.exportBar.classList.add('hidden');
  collab.dom.exportBar.innerHTML = '';
  collab.dom.rail.innerHTML = '';
  collab.dom.chatFeed.innerHTML = `<div class="collab-round-placeholder">${esc(loadingMessage)}</div>`;
}

async function openBoardModal(taskId, { scrollToDeliverables = false, openExportDeliverableId = '' } = {}) {
  ensureDom();
  captureFocusForModal();
  hideDeliveryPush();
  const reqSeq = ++collab.boardRequestSeq;
  collab.requestedBoardTaskId = taskId;
  collab.currentBoardTask = null;
  collab.activeInteractionKey = '';
  collab.questionDrafts = Object.create(null);
  collab.exportState = { open: false, mode: 'markdown', taskId, stepIndex: null, deliverableId: '', targetDir: '', filename: '项目方案.md', conflict: null, seq: collab.exportState.seq + 1, submitting: false };

  collab.dom.boardModal.classList.remove('hidden');
  resetBoardChrome();
  collab.dom.boardDialog?.focus?.({ preventScroll: true });

  try {
    const res = await api(`/api/collab/tasks/${encodeURIComponent(taskId)}`);
    if (reqSeq !== collab.boardRequestSeq || collab.requestedBoardTaskId !== taskId || collab.dom.boardModal.classList.contains('hidden')) return;
    collab.currentBoardTask = res.task;
    if (openExportDeliverableId) {
      const targetDeliv = (res.task.deliverables || []).find((d) => d.id === openExportDeliverableId);
      if (targetDeliv) {
        collab.exportState = {
          open: true,
          mode: 'deliverable',
          taskId,
          stepIndex: null,
          deliverableId: targetDeliv.id,
          targetDir: res.task.projectDir || '',
          filename: targetDeliv.name || 'deliverable',
          conflict: null,
          seq: collab.exportState.seq + 1,
          submitting: false,
        };
      }
    }
    renderBoardFull();
    if (isActiveStatus(res.task.status)) {
      subscribeTaskSse(taskId);
      ensureRunningTimers();
    } else if (scrollToDeliverables) {
      requestAnimationFrame(() => {
        collab.dom.chatFeed?.querySelector('#collabDeliverablesCard')?.scrollIntoView({ behavior: 'smooth', block: 'end' });
      });
    }
  } catch (err) {
    if (reqSeq !== collab.boardRequestSeq || collab.requestedBoardTaskId !== taskId) return;
    collab.dom.boardTitle.textContent = '加载失败';
    collab.dom.chatFeed.innerHTML = `<div class="collab-round-alert is-error">加载协作任务失败：${esc(err.message)}</div>`;
  }
}

function closeBoardModal() {
  collab.boardRequestSeq += 1;
  collab.requestedBoardTaskId = '';
  collab.currentBoardTask = null;
  collab.activeInteractionKey = '';
  collab.exportState = { open: false, mode: 'markdown', taskId: '', stepIndex: null, deliverableId: '', targetDir: '', filename: '项目方案.md', conflict: null, seq: collab.exportState.seq + 1, submitting: false };
  collab.dom.boardModal?.classList.add('hidden');
  restoreFocusIfAllClosed();
}

async function handleStopTask(taskId) {
  try {
    await api(`/api/collab/tasks/${encodeURIComponent(taskId)}/stop`, { method: 'POST', body: '{}' });
    toast('已发送中止指令，正在确认停止并保留已完成产物…', 'info');
  } catch (err) {
    toast(`中止任务失败：${err.message}`, 'error');
  }
}

async function handleRetryTask(taskId) {
  const reqSeq = collab.boardRequestSeq;
  try {
    const res = await api(`/api/collab/tasks/${encodeURIComponent(taskId)}/retry-round`, {
      method: 'POST',
      body: '{}',
    });
    bumpStateEpoch();
    collab.settledTaskIds.delete(taskId);
    collab.activeTask = res.task;
    collab.recentTask = null;
    updateSidebarEntryState();
    renderTopbar();
    ensureRunningTimers();
    subscribeTaskSse(taskId);
    if (reqSeq === collab.boardRequestSeq && collab.requestedBoardTaskId === taskId) {
      collab.currentBoardTask = res.task;
      renderBoardFull();
    }
    toast('已从断点继续重试，前序已完成产物已完整保留', 'info');
  } catch (err) {
    toast(`重试失败：${err.message}`, 'error');
  }
}

async function handleAcceptFinal(taskId) {
  const reqSeq = collab.boardRequestSeq;
  try {
    const res = await api(`/api/collab/tasks/${encodeURIComponent(taskId)}/accept-final`, {
      method: 'POST',
      body: '{}',
    });
    bumpStateEpoch();
    rememberSettledTask(taskId);
    collab.recentTask = res.task;
    renderTopbar();
    if (reqSeq === collab.boardRequestSeq && collab.requestedBoardTaskId === taskId) {
      collab.currentBoardTask = res.task;
      renderBoardFull();
    }
    toast('已采用最近一份完成产物作为最终结果', 'ok');
  } catch (err) {
    toast(`操作失败：${err.message}`, 'error');
  }
}

function describeExportVersion(task, stepIndex) {
  if (!Number.isInteger(stepIndex)) return '最终交付报告（项目方案.md）';
  const s = getTaskSteps(task)[stepIndex];
  return s?.label || `步骤 ${stepIndex + 1}`;
}

function openDeliverableExportBar(task, deliverableId) {
  const deliv = (task?.deliverables || []).find((d) => d.id === deliverableId);
  if (!task || !deliv) return;
  collab.exportState = {
    open: true,
    mode: 'deliverable',
    taskId: task.id,
    stepIndex: null,
    deliverableId: deliv.id,
    targetDir: task.projectDir || '',
    filename: deliv.name || 'deliverable',
    conflict: null,
    seq: collab.exportState.seq + 1,
    submitting: false,
  };
  renderExportBar();
  collab.dom.exportBar?.scrollIntoView?.({ behavior: 'smooth', block: 'nearest' });
}

function renderExportBar() {
  const bar = collab.dom.exportBar;
  const task = collab.currentBoardTask;
  const es = collab.exportState;
  if (!es.open || !task || es.taskId !== task.id) {
    bar.classList.add('hidden');
    bar.innerHTML = '';
    return;
  }
  bar.classList.remove('hidden');

  if (es.mode === 'deliverable') {
    const deliverables = Array.isArray(task.deliverables) ? task.deliverables : [];
    const currentDeliv = deliverables.find((d) => d.id === es.deliverableId) || deliverables[0];
    if (!currentDeliv) {
      es.open = false;
      bar.classList.add('hidden');
      bar.innerHTML = '';
      return;
    }
    es.deliverableId = currentDeliv.id;
    const delivOptions = deliverables.map((d) =>
      `<option value="${esc(d.id)}" ${d.id === currentDeliv.id ? 'selected' : ''}>${esc(d.name)} (${esc(formatBytes(d.size))})</option>`
    ).join('');
    const conflict = es.conflict && es.conflict.taskId === task.id ? es.conflict : null;
    const conflictHtml = conflict
      ? `
        <div class="collab-export-conflict">
          <span>⚠ 目标目录已存在同名文件：<b>${esc(conflict.filename)}</b>（产物：<b>${esc(currentDeliv.name)}</b>）</span>
          <button class="collab-mini-btn primary" type="button" data-exp-act="use-suggested">改存为 ${esc(conflict.suggestedFilename)}</button>
          <button class="collab-mini-btn danger" type="button" data-exp-act="overwrite">确认覆盖原文件</button>
        </div>
      `
      : '';
    bar.innerHTML = `
      <span>导出成品：</span>
      <select id="collabExportDeliverableSelect" class="collab-select">${delivOptions}</select>
      <input id="collabExportTargetDir" class="collab-input is-dir" type="text" value="${esc(es.targetDir || task.projectDir || '')}" placeholder="目标目录（默认项目目录）">
      <input id="collabExportFilename" class="collab-input" type="text" value="${esc(es.filename || currentDeliv.name)}" placeholder="保存文件名">
      <button class="collab-mini-btn primary" type="button" data-exp-act="confirm">导出成品</button>
      <button class="collab-mini-btn" type="button" data-exp-act="cancel">取消</button>
      ${conflictHtml}
    `;

    const delivSelect = bar.querySelector('#collabExportDeliverableSelect');
    const dirInput = bar.querySelector('#collabExportTargetDir');
    const filenameInput = bar.querySelector('#collabExportFilename');

    delivSelect.onchange = () => {
      const next = deliverables.find((d) => d.id === delivSelect.value);
      es.deliverableId = next?.id || '';
      es.filename = next?.name || '';
      es.conflict = null;
      es.seq += 1;
      es.submitting = false;
      renderExportBar();
    };
    dirInput.oninput = () => {
      es.targetDir = dirInput.value;
      es.seq += 1;
      es.submitting = false;
      if (es.conflict) { es.conflict = null; renderExportBar(); }
    };
    filenameInput.oninput = () => {
      es.filename = filenameInput.value;
      es.seq += 1;
      es.submitting = false;
      if (es.conflict) { es.conflict = null; renderExportBar(); }
    };

    const doExportDeliverable = async ({ filenameOverride = null, overwrite = false } = {}) => {
      if (es.submitting) return;
      const reqTaskId = task.id;
      const reqSeq = collab.boardRequestSeq;
      const myExpSeq = ++es.seq;
      const myRef = es;
      const fileId = delivSelect.value || currentDeliv.id;
      const filename = String(filenameOverride ?? filenameInput.value ?? currentDeliv.name).trim() || currentDeliv.name;
      const targetDir = String(dirInput.value || task.projectDir || '').trim();
      es.filename = filename;
      es.targetDir = targetDir;
      es.submitting = true;
      try {
        const res = await api(`/api/collab/tasks/${encodeURIComponent(reqTaskId)}/deliverables/${encodeURIComponent(fileId)}/export`, {
          method: 'POST',
          body: JSON.stringify({ filename, targetDir, overwrite: overwrite === true }),
        });
        if (reqSeq !== collab.boardRequestSeq || collab.requestedBoardTaskId !== reqTaskId || collab.exportState !== myRef || myExpSeq !== myRef.seq) return;
        collab.exportState = { open: false, mode: 'markdown', taskId: reqTaskId, stepIndex: null, deliverableId: '', targetDir: '', filename: '项目方案.md', conflict: null, seq: myExpSeq + 1, submitting: false };
        renderExportBar();
        toast(`成品已导出至 ${res.path}`, 'ok');
      } catch (err) {
        if (reqSeq !== collab.boardRequestSeq || collab.requestedBoardTaskId !== reqTaskId || collab.exportState !== myRef || myExpSeq !== myRef.seq) return;
        myRef.submitting = false;
        if (err.status === 409 && err.code === 'FILE_EXISTS') {
          myRef.conflict = {
            taskId: reqTaskId,
            deliverableId: fileId,
            filename,
            suggestedFilename: err.details?.suggestedFilename || `export_${filename}`,
          };
          renderExportBar();
          return;
        }
        toast(`导出成品失败：${err.message}`, 'error');
      }
    };

    bar.querySelector('[data-exp-act="confirm"]').onclick = () => void doExportDeliverable();
    bar.querySelector('[data-exp-act="cancel"]').onclick = () => {
      es.open = false; es.conflict = null; es.seq += 1; es.submitting = false; renderExportBar();
    };
    bar.querySelector('[data-exp-act="use-suggested"]')?.addEventListener('click', () => {
      if (!conflict) return;
      void doExportDeliverable({ filenameOverride: conflict.suggestedFilename, overwrite: false });
    });
    bar.querySelector('[data-exp-act="overwrite"]')?.addEventListener('click', () => {
      if (!conflict) return;
      void doExportDeliverable({ filenameOverride: conflict.filename, overwrite: true });
    });
    return;
  }

  const steps = getTaskSteps(task);
  const doneItems = steps
    .map((s, idx) => ({ s, idx }))
    .filter(({ s }) => s.status === 'done' && s.artifactFile);
  const selectedVal = Number.isInteger(es.stepIndex) ? String(es.stepIndex) : 'final';

  const versionOptions = [
    `<option value="final" ${selectedVal === 'final' ? 'selected' : ''}>最终交付报告（项目方案.md）</option>`,
    ...doneItems.map(({ s, idx }) => {
      const val = String(idx);
      return `<option value="${esc(val)}" ${selectedVal === val ? 'selected' : ''}>${esc(s.label || `步骤 ${idx + 1}`)} · ${esc(s.backendLabel || backendLabel(s.backend))}</option>`;
    }),
  ].join('');

  const conflict = es.conflict && es.conflict.taskId === task.id ? es.conflict : null;
  const conflictHtml = conflict
    ? `
      <div class="collab-export-conflict">
        <span>⚠ 目标目录已存在同名文件：<b>${esc(conflict.filename)}</b>（待写入版本：<b>${esc(describeExportVersion(task, conflict.stepIndex))}</b>）</span>
        <button class="collab-mini-btn primary" type="button" data-exp-act="use-suggested">改存为 ${esc(conflict.suggestedFilename)}</button>
        <button class="collab-mini-btn danger" type="button" data-exp-act="overwrite">确认覆盖原文件</button>
      </div>
    `
    : '';

  bar.innerHTML = `
    <span>导出报告到 <b>${esc(task.projectDir)}</b>：</span>
    <select id="collabExportVersion" class="collab-select">${versionOptions}</select>
    <input id="collabExportFilename" class="collab-input" type="text" value="${esc(es.filename || '项目方案.md')}" placeholder="项目方案.md">
    <button class="collab-mini-btn primary" type="button" data-exp-act="confirm">写入目录</button>
    <button class="collab-mini-btn" type="button" data-exp-act="cancel">取消</button>
    ${conflictHtml}
  `;

  const versionSelect = bar.querySelector('#collabExportVersion');
  const filenameInput = bar.querySelector('#collabExportFilename');
  versionSelect.onchange = () => {
    es.stepIndex = versionSelect.value === 'final' ? null : Number(versionSelect.value);
    es.conflict = null;
    es.seq += 1;
    es.submitting = false;
    renderExportBar();
  };
  filenameInput.oninput = () => {
    es.filename = filenameInput.value;
    es.seq += 1;
    es.submitting = false;
    if (es.conflict) {
      es.conflict = null;
      renderExportBar();
    }
  };

  const doExport = async ({ filenameOverride = null, stepIndexOverride = undefined, overwrite = false } = {}) => {
    if (es.submitting) return;
    const reqTaskId = task.id;
    const reqSeq = collab.boardRequestSeq;
    const myExpSeq = ++es.seq;
    const myExportStateRef = es;
    const filename = String(filenameOverride ?? filenameInput.value ?? '项目方案.md').trim() || '项目方案.md';
    const stepIndex = stepIndexOverride !== undefined
      ? stepIndexOverride
      : (versionSelect.value === 'final' ? null : Number(versionSelect.value));
    es.filename = filename;
    es.stepIndex = stepIndex;
    es.submitting = true;

    try {
      const res = await api(`/api/collab/tasks/${encodeURIComponent(reqTaskId)}/export`, {
        method: 'POST',
        body: JSON.stringify({ filename, overwrite: overwrite === true, stepIndex }),
      });
      if (
        reqSeq !== collab.boardRequestSeq
        || collab.requestedBoardTaskId !== reqTaskId
        || collab.exportState !== myExportStateRef
        || myExpSeq !== myExportStateRef.seq
      ) return;
      collab.exportState = { open: false, mode: 'markdown', taskId: reqTaskId, stepIndex: null, deliverableId: '', targetDir: '', filename: '项目方案.md', conflict: null, seq: myExpSeq + 1, submitting: false };
      renderExportBar();
      toast(`已导出至 ${res.path}`, 'ok');
    } catch (err) {
      if (
        reqSeq !== collab.boardRequestSeq
        || collab.requestedBoardTaskId !== reqTaskId
        || collab.exportState !== myExportStateRef
        || myExpSeq !== myExportStateRef.seq
      ) return;
      myExportStateRef.submitting = false;
      if (err.status === 409 && err.code === 'FILE_EXISTS') {
        myExportStateRef.conflict = {
          taskId: reqTaskId,
          stepIndex,
          filename,
          suggestedFilename: err.details?.suggestedFilename || '项目方案_new.md',
        };
        renderExportBar();
        return;
      }
      toast(`导出失败：${err.message}`, 'error');
    }
  };

  bar.querySelector('[data-exp-act="confirm"]').onclick = () => void doExport();
  bar.querySelector('[data-exp-act="cancel"]').onclick = () => {
    es.open = false;
    es.conflict = null;
    es.seq += 1;
    es.submitting = false;
    renderExportBar();
  };
  bar.querySelector('[data-exp-act="use-suggested"]')?.addEventListener('click', () => {
    if (!conflict) return;
    void doExport({ filenameOverride: conflict.suggestedFilename, stepIndexOverride: conflict.stepIndex, overwrite: false });
  });
  bar.querySelector('[data-exp-act="overwrite"]')?.addEventListener('click', () => {
    if (!conflict) return;
    void doExport({ filenameOverride: conflict.filename, stepIndexOverride: conflict.stepIndex, overwrite: true });
  });
}

function renderStepToolsHtml(step) {
  const list = Array.isArray(step.toolSteps) ? step.toolSteps : (Array.isArray(step.steps) ? step.steps : []);
  if (!list.length && step.status !== 'running') return '';
  const summary = step.status === 'running'
    ? `${step.statusLabel || '执行中…'}（已执行 ${list.length} 步工具调用）`
    : `查看工具执行明细（${list.length} 步）`;
  const listHtml = list.map((st) => `
    <li><b>${esc(st.title || st.kind || '工具')}</b>${st.detail ? ` — <code>${esc(String(st.detail).slice(0, 140))}</code>` : ''}</li>
  `).join('');
  return `
    <details class="collab-round-steps">
      <summary>${esc(summary)}</summary>
      ${listHtml ? `<ol class="collab-steps-list">${listHtml}</ol>` : ''}
    </details>
  `;
}

function renderGitBadgeHtml(step) {
  const gitCheck = step.gitCheck;
  if (!gitCheck) return '';
  if (gitCheck.status === 'error') {
    return `<span class="collab-pill is-warn" title="${esc(gitCheck.error || 'Git 巡检异常')}">⚠ Git 巡检失败</span>`;
  }
  if (!gitCheck.isGitRepo) return '';
  const count = (gitCheck.changedFiles || []).length;
  const files = (gitCheck.changedFiles || []).join('\n');
  if (step.phase === 'operate' || step.phase === 'audit') {
    return count > 0
      ? `<span class="collab-pill is-accent" title="${esc('本阶段变更文件：\n' + files)}">📝 变更 ${esc(String(count))} 处</span>`
      : '<span class="collab-pill" title="Git 巡检：默认目录无文件变动">无目录变更</span>';
  }
  if (gitCheck.clean) {
    return '<span class="collab-pill is-ok" title="Git 巡检：本步执行前后工作区无新增改动">✓ 项目零改动</span>';
  }
  return `<span class="collab-pill is-warn" title="${esc('评审阶段检测到文件变动：\n' + files)}">⚠ 变动 ${esc(String(count))} 处</span>`;
}

function renderDecisionBadgeHtml(decision) {
  if (!decision || !decision.valid) return '';
  const map = {
    proceed: ['is-ok', '→ 放行推进'],
    ask_user: ['is-warn', '? 需用户确认'],
    rework: ['is-warn', '↺ 打回返工'],
    finish: ['is-ok', '★ 终审验收'],
  };
  const [cls, text] = map[decision.action] || ['', decision.action];
  return `<span class="collab-pill ${cls}" title="${esc(decision.summary || '')}">${esc(text)}</span>`;
}

function renderStepBodyInnerHtml(task, step, idx) {
  if (!step.content) {
    return `<div class="collab-round-placeholder">${esc(step.statusLabel || '智能体正在执行…')}</div>`;
  }
  const expandKey = `${task.id}:${idx}`;
  const isExpanded = collab.expandedSteps.has(expandKey);
  const brief = formatStepBriefMarkdown(step.content);
  if (!brief.condensed) {
    return renderMarkdown(step.content, { isStreaming: step.status === 'running', includeOutgoingTray: false });
  }
  const mdToRender = isExpanded ? step.content : brief.text;
  const rendered = renderMarkdown(mdToRender, { isStreaming: step.status === 'running', includeOutgoingTray: false });
  const extraHint = brief.collapsedCodeBlocks > 0
    ? `，已折叠 ${brief.collapsedCodeBlocks} 段大代码块`
    : '';
  const toggleBar = `
    <div class="collab-brief-toggle-bar">
      <span>${isExpanded ? `正在查看完整内容（约 ${brief.totalChars} 字）` : `群聊已精简展示（完整内容约 ${brief.totalChars} 字${extraHint}）`}</span>
      <button class="collab-mini-btn" type="button" data-step-toggle-expand="${idx}">${isExpanded ? '收起为简略消息' : '展开完整内容'}</button>
    </div>
  `;
  return `${rendered}${toggleBar}`;
}

function renderDeliverablesCardHtml(task) {
  const deliverables = Array.isArray(task?.deliverables) ? task.deliverables : [];
  if (!deliverables.length) return '';
  const channelText = deliveryChannelLabel(task.delivery?.channel || task.deliveryChannel);
  const deliveredTime = task.delivery?.deliveredAt ? fmtTime(task.delivery.deliveredAt) : '';

  const rowsHtml = deliverables.map((d) => {
    const dlUrl = deliverableUrl(task.id, d.id, 'download=1');
    const inlineUrl = deliverableUrl(task.id, d.id);
    const riskyName = riskyDownloadName(d.name);
    const dlAttrs = riskyName
      ? `href="#" download data-risk-download="${esc(dlUrl)}" data-risk-name="${esc(d.name)}"`
      : `href="${esc(dlUrl)}" download`;
    const kindBadge = d.kind === 'report'
      ? '<span class="collab-pill">交付报告</span>'
      : '<span class="collab-pill is-ok">最终产品</span>';
    const thumbHtml = d.isImage
      ? `<a class="collab-deliverable-thumb" href="${esc(inlineUrl)}" target="_blank" rel="noopener noreferrer"><img src="${esc(inlineUrl)}" alt="${esc(d.name)}" loading="lazy"></a>`
      : '';
    return `
      <div class="collab-deliverable-row" data-deliverable-id="${esc(d.id)}">
        ${thumbHtml}
        <div class="collab-deliverable-meta">
          <div class="collab-deliverable-title-row">
            <b title="${esc(d.sourcePath || d.name)}">${esc(d.name)}</b>
            ${kindBadge}
            <span class="collab-pill">${esc(formatBytes(d.size))}</span>
            ${d.sha256 ? `<span class="collab-pill collab-mono" title="SHA-256: ${esc(d.sha256)}">SHA256 ${esc(d.sha256.slice(0, 10))}</span>` : ''}
          </div>
          ${d.description ? `<div class="collab-deliverable-desc">${esc(d.description)}</div>` : ''}
          <div class="collab-deliverable-path">
            <span>发送通道：oneUI</span>
            ${riskyName ? '<span class="collab-deliverable-risk">· 含可执行/网页或压缩格式，下载时将弹出安全确认</span>' : ''}
          </div>
        </div>
        <div class="collab-deliverable-actions">
          ${d.isTextPreviewable ? `<button class="collab-mini-btn" type="button" data-deliv-preview="${esc(d.id)}">预览</button>` : ''}
          <a class="collab-mini-btn primary" ${dlAttrs}>下载</a>
          <button class="collab-mini-btn" type="button" data-deliv-export="${esc(d.id)}">导出到目录</button>
        </div>
      </div>
    `;
  }).join('');

  return `
    <section class="collab-deliverables-card" id="collabDeliverablesCard">
      <div class="collab-deliverables-head">
        <div class="collab-deliverables-head-main">
          <b>📦 最终产物已通过 oneUI 主动发送（${deliverables.length} 项）</b>
          <span class="collab-pill is-ok">${esc(channelText)}</span>
          ${deliveredTime ? `<small>${esc(deliveredTime)} · 已完成 SHA-256 校验</small>` : ''}
        </div>
        ${deliverables.length > 1 ? '<button class="collab-mini-btn primary" type="button" data-deliv-export-all="1">全部导出到目录</button>' : ''}
      </div>
      <div class="collab-deliverables-list">${rowsHtml}</div>
    </section>
  `;
}

function renderStepCardHtml(task, step, idx) {
  const isFinal = idx === (task.finalStepIndex ?? task.finalRoundIndex) && step.status === 'done';
  const phase = step.phase || 'review';
  const label = step.label || `第 ${idx + 1} 棒`;
  const scoreBadge = Number.isFinite(step.score)
    ? `<span class="collab-score-badge ${step.score < 70 ? 'is-low' : step.score >= 85 ? 'is-high' : ''}">评分 ${esc(String(step.score))}/100</span>`
    : '';
  const timerText = formatStepTimerText(step, task);
  const timerCls = step.status === 'running'
    ? 'is-accent is-live'
    : step.status === 'waiting_user'
      ? 'is-warn'
      : '';
  const durationBadge = timerText
    ? `<span class="collab-pill collab-step-timer ${timerCls}" data-step-timer="${idx}">${esc(timerText)}</span>`
    : '';
  const tokenText = fmtTokens(step.usage);
  const tokenBadge = tokenText ? `<span class="collab-pill">${esc(tokenText)}</span>` : '';
  const statusPillCls = step.status === 'done' ? 'is-ok'
    : step.status === 'waiting_user' ? 'is-warn'
      : step.status === 'running' ? 'is-accent'
        : (step.status === 'error' || step.status === 'timeout' || step.status === 'interrupted') ? 'is-danger'
          : '';

  const actions = [];
  if (step.content) {
    actions.push(`<button class="collab-mini-btn" type="button" data-step-copy="${idx}">复制本版</button>`);
  }
  if (step.artifactFile) {
    actions.push(`<a class="collab-mini-btn" href="/api/collab/tasks/${encodeURIComponent(task.id)}/download?step=${idx}" download>下载本版</a>`);
  }
  if (step.sessionId) {
    actions.push(`<button class="collab-mini-btn" type="button" data-step-open-session="${idx}">查看原会话</button>`);
  }

  const warnHtml = step.warning ? `<div class="collab-round-alert is-warn">⚠ ${esc(step.warning)}</div>` : '';
  const errHtml = step.error ? `<div class="collab-round-alert is-error">✕ ${esc(step.error)}</div>` : '';
  const bodyHtml = renderStepBodyInnerHtml(task, step, idx);

  const cardClasses = [
    'collab-round-card',
    step.status === 'running' ? 'is-running' : '',
    step.status === 'waiting_user' ? 'is-waiting' : '',
    isFinal ? 'is-final' : '',
    (step.status === 'error' || step.status === 'timeout' || step.status === 'interrupted') ? 'is-error' : '',
  ].filter(Boolean).join(' ');

  return `
    <article class="${cardClasses}" id="collab-step-${idx}" data-step-card="${idx}">
      <div class="collab-round-head">
        <div class="collab-round-head-main">
          <span class="collab-round-badge phase-${esc(phase)}">${esc(label)}</span>
          <span class="collab-round-agent">${esc(step.backendLabel || backendLabel(step.backend))}</span>
          <span class="collab-round-model">${esc([step.model || '默认模型', step.effort].filter(Boolean).join(' · '))}</span>
          <span class="collab-pill ${statusPillCls}">${esc(statusBadgeText(step.status))}</span>
          ${renderDecisionBadgeHtml(step.decision)}
          ${scoreBadge}
          ${durationBadge}
          ${tokenBadge}
          ${renderGitBadgeHtml(step)}
          ${isFinal ? '<span class="collab-pill is-ok">★ 最终交付</span>' : ''}
        </div>
        <div class="collab-round-actions">${actions.join('')}</div>
      </div>
      <div data-step-tools="${idx}">${renderStepToolsHtml(step)}</div>
      ${warnHtml}
      ${errHtml}
      <div class="collab-round-body" data-step-body="${idx}">${bodyHtml}</div>
    </article>
  `;
}

function renderPendingInteractionHtml(task) {
  const inter = task.pendingInteraction;
  if (task.status !== 'waiting_user' || !inter) return '';

  const isNative = inter.kind === 'native_question';
  const items = isNative
    ? (Array.isArray(inter.question?.items) ? inter.question.items : [])
    : (Array.isArray(inter.questions) ? inter.questions : []);

  const title = isNative
    ? `⏸ ${backendLabel(inter.backend)} 正在等待你的确认选择（超时计时已暂停）`
    : `⏸ ${inter.checkpointLabel || '调度员预检'} · 请一次性确认以下问题`;

  const interKey = interactionKeyOf(task.id, inter);
  const isSubmittingThis = collab.submittingInteractions.has(interKey);

  const itemsHtml = items.map((q, qIdx) => {
    const qId = resolveQuestionId(q, qIdx);
    const draft = collab.questionDrafts[qId] || { selected: [], custom: '' };
    const opts = Array.isArray(q.options) ? q.options : [];
    const optsHtml = opts.length
      ? `<div class="collab-q-options">${opts.map((opt) => {
          const lbl = typeof opt === 'string' ? opt : (opt.label || '');
          const desc = typeof opt === 'object' && opt.description ? ` — ${opt.description}` : '';
          const selected = draft.selected.includes(lbl);
          return `<button type="button" class="collab-q-opt ${selected ? 'is-selected' : ''}" data-q-id="${esc(qId)}" data-q-opt="${esc(lbl)}" data-q-multi="${q.multiSelect ? '1' : '0'}">${esc(lbl)}${esc(desc)}</button>`;
        }).join('')}</div>`
      : '';
    const freeHtml = q.allowFreeText !== false
      ? `<input type="text" class="collab-input" data-q-custom="${esc(qId)}" value="${esc(draft.custom || '')}" placeholder="${opts.length ? '或输入自定义说明/补充…' : '请输入你的回复…'}">`
      : '';
    return `
      <div class="collab-q-item" data-q-box="${esc(qId)}">
        <div class="collab-q-title">${esc(q.header ? `[${q.header}] ${q.title}` : q.title)}</div>
        ${optsHtml}
        ${freeHtml}
      </div>
    `;
  }).join('');

  return `
    <section class="collab-question-card" id="collabPendingQuestionCard">
      <div class="collab-question-head">
        <b>${esc(title)}</b>
        <span class="collab-pill is-warn">${isSubmittingThis ? '提交中…' : '等待中'}</span>
      </div>
      ${inter.summary ? `<p class="collab-question-summary">${esc(inter.summary)}</p>` : ''}
      ${itemsHtml}
      ${!isNative ? `<input type="text" id="collabExtraAnswerNote" class="collab-input" placeholder="额外补充说明（可选）…">` : ''}
      <div class="collab-q-actions">
        ${!isNative ? `<button class="collab-mini-btn" type="button" data-q-submit="skip" ${isSubmittingThis ? 'disabled' : ''}>按推荐默认全自动继续</button>` : ''}
        <button class="collab-mini-btn primary" type="button" data-q-submit="confirm" ${isSubmittingThis ? 'disabled' : ''}>${isNative ? '提交回答并恢复执行' : '提交确认并继续全自动流程'}</button>
      </div>
    </section>
  `;
}

function bindPendingInteractionEvents(task) {
  const card = collab.dom.chatFeed.querySelector('#collabPendingQuestionCard');
  const inter = task.pendingInteraction;
  if (!card || !inter) return;

  const interKey = interactionKeyOf(task.id, inter);

  card.querySelectorAll('[data-q-opt]').forEach((btn) => {
    btn.onclick = () => {
      const qId = btn.dataset.qId;
      const opt = btn.dataset.qOpt;
      const multi = btn.dataset.qMulti === '1';
      if (!collab.questionDrafts[qId]) collab.questionDrafts[qId] = { selected: [], custom: '' };
      const cur = collab.questionDrafts[qId].selected;
      if (multi) {
        const idx = cur.indexOf(opt);
        if (idx >= 0) cur.splice(idx, 1);
        else cur.push(opt);
      } else {
        collab.questionDrafts[qId].selected = cur[0] === opt ? [] : [opt];
      }
      card.querySelectorAll(`[data-q-opt][data-q-id="${CSS.escape(qId)}"]`).forEach((b) => {
        b.classList.toggle('is-selected', collab.questionDrafts[qId].selected.includes(b.dataset.qOpt));
      });
    };
  });

  card.querySelectorAll('[data-q-custom]').forEach((inp) => {
    inp.oninput = () => {
      const qId = inp.dataset.qCustom;
      if (!collab.questionDrafts[qId]) collab.questionDrafts[qId] = { selected: [], custom: '' };
      collab.questionDrafts[qId].custom = inp.value;
    };
  });

  const submitAnswer = async (skip = false) => {
    if (collab.submittingInteractions.has(interKey)) return;

    const reqTaskId = task.id;
    const myBoardSeq = collab.boardRequestSeq;
    const myEpoch = collab.stateEpoch;
    let body;
    if (inter.kind === 'native_question') {
      const values = Object.create(null);
      const textParts = [];
      const qItems = Array.isArray(inter.question?.items) ? inter.question.items : [];
      qItems.forEach((q, qIdx) => {
        const qId = resolveQuestionId(q, qIdx);
        const d = collab.questionDrafts[qId] || { selected: [], custom: '' };
        const list = [...d.selected];
        if (d.custom && d.custom.trim()) list.push(d.custom.trim());
        if (list.length) {
          values[qId] = list;
          textParts.push(list.join('，'));
        }
      });
      if (!textParts.length) {
        toast('请先选择选项或输入你的回复内容', 'info');
        return;
      }
      body = {
        interactionId: inter.interactionId || '',
        questionId: inter.question.id,
        values: { ...values },
        text: textParts.join('\n'),
      };
    } else {
      const answers = Object.create(null);
      const qItems = Array.isArray(inter.questions) ? inter.questions : [];
      let answeredCount = 0;
      qItems.forEach((q, qIdx) => {
        const qId = resolveQuestionId(q, qIdx);
        const d = collab.questionDrafts[qId] || { selected: [], custom: '' };
        const list = [...d.selected];
        if (d.custom && d.custom.trim()) list.push(d.custom.trim());
        if (list.length) {
          answers[qId] = list;
          answeredCount += 1;
        }
      });
      const note = (card.querySelector('#collabExtraAnswerNote')?.value || '').trim();
      if (!skip && answeredCount === 0 && !note) {
        toast('请至少回答问题，或点击「按推荐默认全自动继续」', 'info');
        return;
      }
      body = {
        interactionId: inter.interactionId || '',
        skip,
        answers: { ...answers },
        note,
      };
    }

    collab.submittingInteractions.add(interKey);
    card.querySelectorAll('[data-q-submit]').forEach((b) => { b.disabled = true; });
    try {
      const res = await api(`/api/collab/tasks/${encodeURIComponent(reqTaskId)}/answer`, {
        method: 'POST',
        body: JSON.stringify(body),
      });
      // Guard against task switching or board closing while answer RPC was in flight
      if (collab.activeTask?.id === reqTaskId || (!collab.activeTask && myEpoch === collab.stateEpoch)) {
        bumpStateEpoch();
        if (res.task) {
          collab.activeTask = res.task;
          collab.recentTask = null;
        } else if (collab.activeTask?.id === reqTaskId) {
          collab.activeTask.status = 'running';
          collab.activeTask.pendingInteraction = null;
        }
        updateSidebarEntryState();
        renderTopbar();
        ensureRunningTimers();
        subscribeTaskSse(reqTaskId);
      }
      if (myBoardSeq === collab.boardRequestSeq && collab.requestedBoardTaskId === reqTaskId && !collab.dom.boardModal.classList.contains('hidden')) {
        if (collab.activeInteractionKey === interKey) {
          collab.activeInteractionKey = '';
          collab.questionDrafts = Object.create(null);
        }
        if (res.task) {
          collab.currentBoardTask = res.task;
        } else if (collab.currentBoardTask?.id === reqTaskId) {
          collab.currentBoardTask.status = 'running';
          collab.currentBoardTask.pendingInteraction = null;
        }
        renderBoardFull();
      }
      toast('已提交确认，流水线继续全自动推进', 'ok');
    } catch (err) {
      toast(`提交回答失败：${err.message}`, 'error');
      if (myBoardSeq === collab.boardRequestSeq && collab.requestedBoardTaskId === reqTaskId) {
        card.querySelectorAll('[data-q-submit]').forEach((b) => { b.disabled = false; });
      }
    } finally {
      collab.submittingInteractions.delete(interKey);
    }
  };

  card.querySelector('[data-q-submit="confirm"]')?.addEventListener('click', () => void submitAnswer(false));
  card.querySelector('[data-q-submit="skip"]')?.addEventListener('click', () => void submitAnswer(true));
}

function renderClarificationsHtml(task) {
  const list = Array.isArray(task.userClarifications) ? task.userClarifications : [];
  if (!list.length) return '';
  return list.map((c, idx) => `
    <section class="collab-prompt-card is-user-answer" id="collab-clar-${idx}">
      <div class="collab-prompt-card-head">
        <b>✓ 你的确认回复 · ${esc(c.checkpointLabel || c.checkpoint || '预检')}</b>
        <span>${esc(fmtTime(c.answeredAt))}</span>
      </div>
      <div class="collab-prompt-text">${(c.answers || []).map((a) => `· ${esc(a.title)} → ${esc(a.answer)}`).join('\n')}</div>
    </section>
  `).join('');
}

function bindStepBodyExpandButton(stepIndex) {
  const task = collab.currentBoardTask;
  const bodyEl = collab.dom.chatFeed?.querySelector(`[data-step-body="${stepIndex}"]`);
  if (!task || !bodyEl) return;
  bodyEl.querySelector(`[data-step-toggle-expand="${stepIndex}"]`)?.addEventListener('click', () => {
    const key = `${task.id}:${stepIndex}`;
    if (collab.expandedSteps.has(key)) collab.expandedSteps.delete(key);
    else collab.expandedSteps.add(key);
    patchBoardStepBody(stepIndex);
  });
}

function patchBoardStepBody(stepIndex) {
  const task = collab.currentBoardTask;
  const step = getTaskSteps(task)[stepIndex];
  const bodyEl = collab.dom.chatFeed?.querySelector(`[data-step-body="${stepIndex}"]`);
  if (!step || !bodyEl) return;
  bodyEl.innerHTML = renderStepBodyInnerHtml(task, step, stepIndex);
  bindStepBodyExpandButton(stepIndex);
}

function patchBoardStepTools(stepIndex) {
  const task = collab.currentBoardTask;
  const step = getTaskSteps(task)[stepIndex];
  const wrap = collab.dom.chatFeed?.querySelector(`[data-step-tools="${stepIndex}"]`);
  if (!step || !wrap) return;
  const wasOpen = Boolean(wrap.querySelector('details')?.open);
  wrap.innerHTML = renderStepToolsHtml(step);
  if (wasOpen) {
    const details = wrap.querySelector('details');
    if (details) details.open = true;
  }
}

function renderBoardFull() {
  const task = collab.currentBoardTask;
  if (!task || task.id !== collab.requestedBoardTaskId) return;

  const steps = getTaskSteps(task);
  collab.dom.boardTitle.textContent = task.title || '多智能体协作群聊';
  collab.dom.boardSubtitle.textContent = `默认目录：${task.projectDir} · 创建于 ${fmtTime(task.startedAt)}`;

  const hasFinal = Boolean(task.finalFile);
  const deliverables = Array.isArray(task.deliverables) ? task.deliverables : [];
  const active = isActiveStatus(task.status);
  const actions = [];
  if (active) {
    actions.push(`<button class="preview-btn danger" type="button" data-board-act="stop">中止任务</button>`);
  } else {
    if (deliverables.length > 0) {
      actions.push(`<button class="preview-btn primary" type="button" data-board-act="export-deliverable">导出产物 (${deliverables.length})</button>`);
    }
    if (hasFinal) {
      actions.push(`<a class="preview-btn ${deliverables.length ? '' : 'primary'}" href="/api/collab/tasks/${encodeURIComponent(task.id)}/download" download>下载最终报告.md</a>`);
      actions.push(`<button class="preview-btn" type="button" data-board-act="export">导出报告</button>`);
    }
    actions.push(`<button class="preview-btn" type="button" data-board-act="new">新建协作</button>`);
  }
  actions.push(`<button class="preview-btn" type="button" data-board-act="history">历史</button>`);
  actions.push(`
    <button class="icon-btn sm" type="button" data-collab-close="board" title="关闭 (Esc)" aria-label="关闭">
      <svg viewBox="0 0 24 24" width="15" height="15" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><path d="M18 6 6 18M6 6l12 12"/></svg>
    </button>
  `);
  collab.dom.boardHeaderActions.innerHTML = actions.join('');

  collab.dom.boardHeaderActions.querySelector('[data-board-act="stop"]')?.addEventListener('click', () => void handleStopTask(task.id));
  collab.dom.boardHeaderActions.querySelector('[data-board-act="export-deliverable"]')?.addEventListener('click', () => {
    if (!deliverables.length) return;
    if (collab.exportState.open && collab.exportState.mode === 'deliverable' && collab.exportState.taskId === task.id) {
      collab.exportState.open = false;
      renderExportBar();
      return;
    }
    openDeliverableExportBar(task, deliverables[0].id);
  });
  collab.dom.boardHeaderActions.querySelector('[data-board-act="export"]')?.addEventListener('click', () => {
    const opening = !collab.exportState.open || collab.exportState.mode !== 'markdown' || collab.exportState.taskId !== task.id;
    collab.exportState = { open: opening, mode: 'markdown', taskId: task.id, stepIndex: null, deliverableId: '', targetDir: '', filename: '项目方案.md', conflict: null, seq: collab.exportState.seq + 1, submitting: false };
    renderExportBar();
  });
  collab.dom.boardHeaderActions.querySelector('[data-board-act="new"]')?.addEventListener('click', () => {
    closeBoardModal();
    void openConfigOrActive();
  });
  collab.dom.boardHeaderActions.querySelector('[data-board-act="history"]')?.addEventListener('click', () => {
    closeBoardModal();
    void openHistoryModal();
  });

  const elapsedMs = active
    ? Math.max(0, Date.now() - Date.parse(task.startedAt || new Date().toISOString()))
    : (Number.isFinite(task.durationMs) ? task.durationMs : 0);
  const doneCount = steps.filter((s) => s && s.status === 'done').length;
  const tokStr = fmtTokens(task.usageSummary);
  const statusCls = task.status === 'done' ? 'is-ok'
    : task.status === 'waiting_user' ? 'is-warn'
      : task.status === 'running' ? 'is-accent'
        : (task.status === 'partial_failed' || task.status === 'interrupted' || task.status === 'cancelled') ? 'is-warn'
          : 'is-danger';

  const stageTimers = computeStageTimers(task);
  const stageTimersHtml = stageTimers.map((st) => `
    <button class="collab-stage-timer-pill ${st.stateCls}" type="button" data-stage-jump="${st.latestStepIdx}" ${st.latestStepIdx < 0 ? 'disabled' : ''} title="${esc(st.label)}阶段累计耗时">
      <span class="collab-stage-icon">${st.icon}</span>
      <span>${esc(st.label)}</span>
      <span class="collab-stage-clock" data-stage-timer="${esc(st.key)}">${esc(st.ms !== null ? fmtDuration(st.ms) : '--')}</span>
    </button>
  `).join('');

  collab.dom.boardMetaStrip.innerHTML = `
    <div class="collab-meta-pills">
      <span class="collab-pill ${statusCls}">${esc(statusBadgeText(task.status))}</span>
      <span class="collab-pill">已完成 ${doneCount}/${steps.length} 步</span>
      ${task.reworkCount > 0 ? `<span class="collab-pill is-warn">已返工 ${task.reworkCount} 轮</span>` : ''}
      <span class="collab-pill" data-collab-elapsed>总耗时 ${esc(fmtDuration(elapsedMs))}</span>
      ${tokStr ? `<span class="collab-pill">${esc(tokStr)}</span>` : ''}
    </div>
    <div class="collab-stage-timers" aria-label="各阶段耗时计时器">${stageTimersHtml}</div>
  `;

  collab.dom.boardMetaStrip.querySelectorAll('[data-stage-jump]').forEach((btn) => {
    const idx = Number(btn.dataset.stageJump);
    if (!Number.isInteger(idx) || idx < 0) return;
    btn.onclick = () => {
      collab.dom.chatFeed?.querySelector(`#collab-step-${idx}`)?.scrollIntoView({ behavior: 'smooth', block: 'start' });
    };
  });

  renderExportBar();

  const stepsHtml = steps.map((s, idx) => (s ? renderStepCardHtml(task, s, idx) : '')).join('');
  const pendingHtml = renderPendingInteractionHtml(task);
  const deliverablesHtml = renderDeliverablesCardHtml(task);
  const canRetry = ['partial_failed', 'interrupted', 'cancelled', 'failed'].includes(task.status) && !collab.activeTask && Boolean(task.pipeline);
  const canAcceptPrev = task.status !== 'done' && !active && doneCount > 0;
  const recoveryHtml = (canRetry || canAcceptPrev)
    ? `
      <div class="collab-recovery-bar">
        <p>${esc(task.error || '流水线未全部跑完，已完成阶段产物已落盘，可直接断点续跑或采纳已有产物。')}</p>
        <div class="collab-recovery-actions">
          ${canRetry ? '<button class="collab-mini-btn primary" type="button" data-collab-recover="retry">从断点重试继续</button>' : ''}
          ${canAcceptPrev ? '<button class="collab-mini-btn" type="button" data-collab-recover="accept">采纳最近产物为最终交付</button>' : ''}
        </div>
      </div>
    `
    : '';

  collab.dom.chatFeed.innerHTML = `
    <section class="collab-prompt-card" id="collab-prompt-top">
      <div class="collab-prompt-card-head">
        <b>用户需求提示词</b>
        <span>默认目录：${esc(task.projectDir)}</span>
      </div>
      <div class="collab-prompt-text">${esc(task.prompt || '')}</div>
    </section>
    ${renderClarificationsHtml(task)}
    ${stepsHtml}
    ${pendingHtml}
    ${deliverablesHtml}
    ${recoveryHtml}
  `;

  bindPendingInteractionEvents(task);

  steps.forEach((s, idx) => {
    if (s) bindStepBodyExpandButton(idx);
  });

  collab.dom.chatFeed.querySelectorAll('[data-deliv-preview]').forEach((btn) => {
    btn.onclick = () => {
      const d = deliverables.find((item) => item.id === btn.dataset.delivPreview);
      if (!d) return;
      void openDeliverablePreview(task.id, d);
    };
  });
  collab.dom.chatFeed.querySelectorAll('[data-deliv-export]').forEach((btn) => {
    btn.onclick = () => openDeliverableExportBar(task, btn.dataset.delivExport);
  });
  collab.dom.chatFeed.querySelector('[data-deliv-export-all]')?.addEventListener('click', async () => {
    if (!deliverables.length) return;
    let exportedCount = 0;
    const conflicts = [];
    for (const d of deliverables) {
      try {
        await api(`/api/collab/tasks/${encodeURIComponent(task.id)}/deliverables/${encodeURIComponent(d.id)}/export`, {
          method: 'POST',
          body: JSON.stringify({ filename: d.name, targetDir: task.projectDir, overwrite: false }),
        });
        exportedCount += 1;
      } catch (err) {
        if (err.status === 409 && err.code === 'FILE_EXISTS') conflicts.push(d);
        else toast(`导出 ${d.name} 失败：${err.message}`, 'error');
      }
    }
    if (exportedCount > 0) toast(`已导出 ${exportedCount} 项产物到 ${task.projectDir}`, 'ok');
    if (conflicts.length > 0) {
      toast(`${conflicts.length} 项产物与目标目录同名，请在上方导出栏确认覆盖或改名`, 'info');
      openDeliverableExportBar(task, conflicts[0].id);
    }
  });

  collab.dom.chatFeed.querySelectorAll('[data-step-copy]').forEach((btn) => {
    btn.onclick = async () => {
      const idx = Number(btn.dataset.stepCopy);
      const md = steps[idx]?.content || '';
      try {
        await navigator.clipboard.writeText(md);
        toast('已复制本步完整内容', 'ok');
      } catch {
        toast('复制失败', 'error');
      }
    };
  });
  collab.dom.chatFeed.querySelectorAll('[data-step-open-session]').forEach((btn) => {
    btn.onclick = async () => {
      const idx = Number(btn.dataset.stepOpenSession);
      const s = steps[idx];
      if (!s?.sessionId) return;
      closeBoardModal();
      if (s.backend !== state.backend) {
        await switchBackend(s.backend, { targetSessionId: s.sessionId });
      } else {
        await loadSession(s.sessionId);
      }
    };
  });
  collab.dom.chatFeed.querySelector('[data-collab-recover="retry"]')?.addEventListener('click', () => void handleRetryTask(task.id));
  collab.dom.chatFeed.querySelector('[data-collab-recover="accept"]')?.addEventListener('click', () => void handleAcceptFinal(task.id));

  collab.dom.rail.innerHTML = `
    <div class="collab-rail-title">流水线时间线</div>
    <button class="collab-rail-item" type="button" data-jump-target="collab-prompt-top">
      <b>原始需求</b>
      <small>${esc(task.title || '')}</small>
    </button>
    ${steps.map((s, idx) => {
      if (!s) return '';
      const rTime = formatStepTimerText(s, task);
      return `
        <button class="collab-rail-item" type="button" data-jump-target="collab-step-${idx}">
          <b>
            <span>${esc(s.label || `步骤 ${idx + 1}`)}</span>
            <span>${Number.isFinite(s.score) ? `${esc(String(s.score))}分` : esc(statusBadgeText(s.status))}</span>
          </b>
          <small class="collab-rail-sub">
            <span>${esc([s.backendLabel || backendLabel(s.backend), s.model || '默认模型', s.effort].filter(Boolean).join(' · '))}</span>
            ${rTime ? `<span class="collab-rail-timer" data-rail-timer="${idx}">${esc(rTime)}</span>` : ''}
          </small>
        </button>
      `;
    }).join('')}
    ${deliverables.length > 0 ? `
      <button class="collab-rail-item is-deliverables" type="button" data-jump-target="collabDeliverablesCard">
        <b><span>📦 最终产物交付</span><span>${deliverables.length}项</span></b>
        <small>已通过 oneUI 发送 · 支持导出</small>
      </button>
    ` : ''}
    ${task.status === 'waiting_user' ? `
      <button class="collab-rail-item" type="button" data-jump-target="collabPendingQuestionCard" style="border-color:var(--warn)">
        <b style="color:var(--warn)">⏸ 等待你确认选择</b>
        <small>点击直达回答卡片</small>
      </button>
    ` : ''}
  `;

  collab.dom.rail.querySelectorAll('[data-jump-target]').forEach((btn) => {
    btn.onclick = () => {
      const target = collab.dom.chatFeed.querySelector(`#${btn.dataset.jumpTarget}`);
      target?.scrollIntoView({ behavior: 'smooth', block: 'start' });
    };
  });
}

/* ==================== History Modal Logic ==================== */

async function openHistoryModal() {
  ensureDom();
  captureFocusForModal();
  const reqSeq = ++collab.historyRequestSeq;
  collab.dom.historyModal.classList.remove('hidden');
  collab.dom.historyDialog?.focus?.({ preventScroll: true });
  collab.dom.historyList.innerHTML = '<div class="collab-round-placeholder">正在加载历史协作记录…</div>';
  try {
    const res = await api('/api/collab/tasks?limit=40');
    if (reqSeq !== collab.historyRequestSeq || collab.dom.historyModal.classList.contains('hidden')) return;
    const tasks = Array.isArray(res.tasks) ? res.tasks : [];
    if (!tasks.length) {
      collab.dom.historyList.innerHTML = '<div class="collab-round-placeholder">还没有多智能体协作记录，点击右上角「新建协作」发起第一轮吧。</div>';
      return;
    }
    collab.dom.historyList.innerHTML = tasks.map((t) => {
      const statusCls = t.status === 'done' ? 'is-ok'
        : t.status === 'waiting_user' ? 'is-warn'
          : t.status === 'running' ? 'is-accent'
            : (t.status === 'partial_failed' || t.status === 'interrupted' || t.status === 'cancelled') ? 'is-warn'
              : 'is-danger';
      return `
        <div class="collab-history-row" data-history-id="${esc(t.id)}">
          <div class="collab-history-main">
            <div class="collab-history-title">${esc(t.title || '多智能体协作')}</div>
            <div class="collab-history-sub">
              <span>${esc(`${t.completedSteps ?? 0}/${t.totalSteps ?? 0} 步`)}</span>
              <span>${esc(t.projectDir || '')}</span>
              <span>${esc(fmtTime(t.startedAt))}</span>
              ${Number.isFinite(t.durationMs) ? `<span>${esc(fmtDuration(t.durationMs))}</span>` : ''}
            </div>
          </div>
          <div style="display:flex;align-items:center;gap:6px;flex:none">
            ${Number.isFinite(t.lastScore) ? `<span class="collab-score-badge">${esc(String(t.lastScore))}/100</span>` : ''}
            <span class="collab-pill ${statusCls}">${esc(statusBadgeText(t.status))}</span>
          </div>
        </div>
      `;
    }).join('');

    collab.dom.historyList.querySelectorAll('[data-history-id]').forEach((row) => {
      row.onclick = () => {
        const id = row.dataset.historyId;
        closeHistoryModal();
        void openBoardModal(id);
      };
    });
  } catch (err) {
    if (reqSeq !== collab.historyRequestSeq || collab.dom.historyModal.classList.contains('hidden')) return;
    collab.dom.historyList.innerHTML = `<div class="collab-round-alert is-error">加载历史失败：${esc(err.message)}</div>`;
  }
}

function closeHistoryModal() {
  collab.historyRequestSeq += 1;
  collab.dom.historyModal?.classList.add('hidden');
  restoreFocusIfAllClosed();
}

/* ==================== Bootstrap ==================== */

export function placeCollabSidebarEntry() {
  mountSidebarEntry();
  updateSidebarEntryState();
}

export function initCollab() {
  if (collab.mounted) return;
  collab.mounted = true;
  ensureDom();
  mountSidebarEntry();
  setTimeout(placeCollabSidebarEntry, 0);
  void fetchActiveStatus({ subscribe: true });

  document.addEventListener('visibilitychange', () => {
    if (!document.hidden) void fetchActiveStatus({ subscribe: true });
  });
  window.addEventListener('online', () => {
    void fetchActiveStatus({ subscribe: true });
  });
}
