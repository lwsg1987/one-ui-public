import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { setTimeout as wait } from 'node:timers/promises';
import { createRequire } from 'node:module';
import fs from 'node:fs';
import path from 'node:path';

if (process.cwd() !== '/app' || process.env.HOME !== '/home/test') throw Error('run via isolate');

const { chromium } = createRequire(import.meta.url)('/pw');
const demoProject = '/work/collab-demo';
const externalProject = '/tmp/ext-collab-proj';
fs.mkdirSync(demoProject, { recursive: true });
fs.mkdirSync(externalProject, { recursive: true });
fs.writeFileSync(path.join(demoProject, 'README.md'), '# Demo Project\n');

// Sandbox-local mock Hermes binary that exercises real V2 preflight ask_user + 3 stages + real product deliverable + brief/expandable chat
const v2HermesFixture = '/tmp/collab_v2_hermes.mjs';
fs.writeFileSync(v2HermesFixture, `#!/usr/bin/env node
import fs from 'node:fs';
const prompt = process.argv.at(-1) || '';
const emit = (ev) => console.log(JSON.stringify(ev));
emit({ type: 'text', text: 'working' });
const productFile = '/work/collab-demo/output-app.html';
let text = 'ok';
if (prompt.includes('阶段 0：调度员预检')) {
  text = [
    '预检完成，请主人确认部署方式：',
    '\`\`\`collab-decision',
    JSON.stringify({
      action: 'ask_user',
      summary: '预检需确认是否开启严格校验',
      briefing: '项目结构清晰，等待确认校验级别',
      questions: [{ id: 'strict', title: '是否启用严格校验？', options: ['启用严格校验（推荐）', '仅基础校验'] }],
    }),
    '\`\`\`',
  ].join('\\n');
} else if (prompt.includes('阶段 1：项目评审')) {
  text = prompt.includes('第 1/2 棒')
    ? '## 1. 需求拆解与核心目标\\n评审 V1 初稿：已采纳预检确认结论。'
    : '## 上一版评审与打分（评审对象：评审 V1）\\n- **综合评分**：93 / 100\\n## 完整项目方案（评审终稿）\\n评审 V2 终稿完整方案内容。\\n\`\`\`js\\n// 模拟大段代码块应被默认折叠\\nconst a = 1;\\nconst b = 2;\\nconst c = 3;\\nconst d = 4;\\nconsole.log(a + b + c + d);\\n\`\`\`';
} else if (prompt.includes('评审 → 操作')) {
  text = '放行开发。\\n\`\`\`collab-decision\\n{"action":"proceed","summary":"放行进入操作阶段","briefing":"按评审终稿执行开发"}\\n\`\`\`';
} else if (prompt.includes('阶段 2：具体操作开发与交付')) {
  fs.writeFileSync(productFile, '<!doctype html><html><body><h1>Collab Product Ready</h1></body></html>\\n', 'utf8');
  text = '# 操作开发交付报告\\n已完成全部开发与单元测试，产物路径：' + productFile;
} else if (prompt.includes('操作 → 回检优化')) {
  text = '放行回检。\\n\`\`\`collab-decision\\n{"action":"proceed","summary":"放行进入回检优化","briefing":"重点复查核心逻辑"}\\n\`\`\`';
} else if (prompt.includes('阶段 3：回检问题与优化验收')) {
  text = '# 回检优化报告\\n已全面回检并优化完成，回归测试通过。';
} else if (prompt.includes('验收与返工裁决')) {
  text = [
    '# 最终交付验收总览',
    '全流程验收通过！成品已通过 oneUI 主动发送。',
    '\`\`\`collab-decision',
    JSON.stringify({
      action: 'finish',
      summary: '终审验收通过',
      briefing: '可以上线',
      deliverables: [{ path: productFile, name: 'output-app.html', description: '最终交互式网页成品' }],
    }),
    '\`\`\`',
  ].join('\\n');
}
emit({ type: 'result', text });
`, { mode: 0o755 });

const env = { ...process.env, HERMES_BIN: v2HermesFixture };
const processes = ['frontend', 'backend', 'ingress'].map((s) =>
  spawn(process.execPath, [s + '/server.mjs'], { env, stdio: 'inherit' })
);

const until = async (fn, tries = 120) => {
  for (let i = 0; i < tries; i++) {
    if (await fn()) return;
    await wait(100);
  }
  throw new Error('collab browser condition timed out');
};

const base = 'http://127.0.0.1:8215';
await until(async () => {
  try {
    const r = await fetch(base + '/api/health');
    return r.ok;
  } catch {
    return false;
  }
});

const apiReq = async (p, opt = {}) => fetch(base + p, {
  ...opt,
  headers: { 'Content-Type': 'application/json', 'X-Requested-With': 'one-ui', ...(opt.headers || {}) },
});

// 0. API contract checks: SSE pre-validation (400/404), unrestricted existing directory accepted (201), nonexistent rejected (400), strict index checks (400), 20m default timeout
assert.equal((await apiReq('/api/collab/tasks/bad-id/events')).status, 400);
assert.equal((await apiReq('/api/collab/tasks/col_20261231_120000_00000000/events')).status, 404);
assert.equal((await apiReq('/api/hermes/sessions', { method: 'POST', body: JSON.stringify({ cwd: externalProject }) })).status, 201);
assert.equal((await apiReq('/api/hermes/sessions', { method: 'POST', body: JSON.stringify({ cwd: '/work/does-not-exist' }) })).status, 400);
assert.equal((await apiReq('/api/collab/tasks/bad-id/answer', { method: 'POST', body: '{}' })).status, 400);
assert.equal((await apiReq('/api/collab/tasks/col_20261231_120000_00000000/download?step=1abc')).status, 400);
assert.equal((await apiReq('/api/collab/tasks/col_20261231_120000_00000000/retry-round', { method: 'POST', body: JSON.stringify({ roundIndex: 0 }) })).status, 400);
assert.equal((await apiReq('/api/collab/tasks/col_20261231_120000_00000000/export', { method: 'POST', body: JSON.stringify({ stepIndex: -1 }) })).status, 400);
const initialCfg = await (await apiReq('/api/collab/config')).json();
assert.equal(initialCfg.limits.defaultStepTimeoutSec, 1200, 'default step timeout should be 20 minutes (1200s)');

const browser = await chromium.launch({ args: ['--no-sandbox', '--disable-dev-shm-usage'] });
const errors = [];

try {
  // 1. Check Classic view entry renders cleanly
  const classicPage = await browser.newPage();
  classicPage.on('pageerror', (e) => errors.push(`classic: ${e.message}`));
  await classicPage.goto(base + '/classic.html');
  await classicPage.waitForSelector('#collabEntryBtn');
  await classicPage.close();

  // 2. Check Studio view: V2 config persistence, redaction fail-closed, preflight ask_user interactive resume, full 3-stage completion, export & history
  const page = await browser.newPage();
  page.setDefaultTimeout(15000);
  page.on('pageerror', (e) => errors.push(`studio: ${e.message}`));
  await page.goto(base + '/');
  await page.waitForSelector('#collabEntryBtn');

  const orderOk = await page.evaluate(() => {
    const sidebar = document.querySelector('#sidebar');
    const children = [...sidebar.children];
    const quickIdx = children.findIndex((n) => n.classList.contains('quick-new-bar'));
    const collabIdx = children.findIndex((n) => n.classList.contains('collab-entry-wrap'));
    const searchIdx = children.findIndex((n) => n.classList.contains('sidebar-top-controls'));
    return quickIdx >= 0 && collabIdx > quickIdx && collabIdx < searchIdx;
  });
  assert.equal(orderOk, true, 'collab entry should sit directly below agent quick-new buttons');

  // Pre-seed full V2 config reusing hermes across dispatcher + 2 review slots + operate + audit + 90s timeout + maxReworks=2
  const seedRes = await apiReq('/api/collab/config', {
    method: 'PUT',
    body: JSON.stringify({
      projectDir: demoProject,
      roundTimeoutSec: 90,
      maxReworks: 2,
      dispatcher: { id: 'dispatcher', enabled: true, backend: 'hermes', model: 'default', effort: 'high' },
      reviewSlots: [
        { id: 'rev-a', enabled: true, backend: 'hermes', model: 'default', effort: 'low' },
        { id: 'rev-b', enabled: true, backend: 'hermes', model: 'default', effort: 'high' },
      ],
      operateSlot: { id: 'operate', enabled: true, backend: 'hermes', model: 'default', effort: 'high' },
      auditSlot: { id: 'audit', enabled: true, backend: 'hermes', model: 'default', effort: 'xhigh' },
    }),
  });
  assert.equal(seedRes.status, 200);

  await page.click('#collabEntryBtn');
  await page.waitForSelector('#collabConfigModal:not(.hidden)');
  await page.waitForFunction(() => document.querySelectorAll('#collabSlotsList .collab-slot-card').length === 2);
  assert.equal(await page.inputValue('#collabMaxReworksSelect'), '2');

  // Verify config modal body scrolls vertically without squishing stage boxes
  const cfgScroll = await page.evaluate(() => {
    const body = document.querySelector('.collab-config-body');
    const boxes = [...body.querySelectorAll(':scope > *')];
    return {
      overflowY: getComputedStyle(body).overflowY,
      scrollHeight: body.scrollHeight,
      clientHeight: body.clientHeight,
      allNonShrinking: boxes.every((el) => getComputedStyle(el).flexShrink === '0'),
    };
  });
  assert.equal(cfgScroll.overflowY, 'scroll');
  assert.equal(cfgScroll.allNonShrinking, true);
  assert.ok(cfgScroll.scrollHeight > cfgScroll.clientHeight, `config body should scroll vertically (${cfgScroll.scrollHeight} <= ${cfgScroll.clientHeight})`);

  // Reorder review slots up/down and save without touching timeout
  const cards = page.locator('#collabSlotsList .collab-slot-card');
  await cards.nth(1).locator('[data-slot-act="up"]').click();
  assert.equal(await cards.nth(0).locator('[data-slot-field="effort"]').inputValue(), 'high');
  assert.equal(await cards.nth(1).locator('[data-slot-field="effort"]').inputValue(), 'low');
  await cards.nth(0).locator('[data-slot-act="down"]').click();
  assert.equal(await cards.nth(0).locator('[data-slot-field="effort"]').inputValue(), 'low');
  assert.equal(await cards.nth(1).locator('[data-slot-field="effort"]').inputValue(), 'high');

  await page.click('#collabSaveConfigBtn');
  await wait(300);
  const cfgAfterSave = await (await apiReq('/api/collab/config')).json();
  assert.equal(cfgAfterSave.config.roundTimeoutSec, 90, 'unchanged timeoutSec must preserve exact 90s');
  assert.equal(cfgAfterSave.config.maxReworks, 2);

  // Reload page and confirm full V2 config persisted
  await page.reload();
  await page.waitForSelector('#collabEntryBtn');
  await page.click('#collabEntryBtn');
  await page.waitForSelector('#collabConfigModal:not(.hidden)');
  await page.waitForFunction(() => document.querySelectorAll('#collabSlotsList .collab-slot-card').length === 2);
  assert.equal(await page.inputValue('#collabProjectInput'), demoProject);
  assert.equal(await page.inputValue('#collabMaxReworksSelect'), '2');
  assert.equal(await page.locator('[data-single-stage="dispatcher"] [data-single-field="backend"]').inputValue(), 'hermes');
  assert.equal(await page.locator('[data-single-stage="operate"] [data-single-field="backend"]').inputValue(), 'hermes');
  assert.equal(await page.locator('[data-single-stage="audit"] [data-single-field="backend"]').inputValue(), 'hermes');

  // Fail-closed redaction preview check
  let previewShouldFail = true;
  await page.route('**/api/redaction/preview', async (route) => {
    if (previewShouldFail) {
      await route.fulfill({ status: 500, contentType: 'application/json', body: JSON.stringify({ error: '预检服务模拟故障' }) });
    } else {
      await route.continue();
    }
  });

  assert.equal(await page.isDisabled('#collabStartBtn'), true);
  await page.fill('#collabPromptInput', '为 demo 项目完成三阶段评审开发与回检优化');
  assert.equal(await page.isDisabled('#collabStartBtn'), false);
  await page.click('#collabStartBtn');
  await page.waitForSelector('#collabRedactionAlert:not(.hidden)');
  assert.match(await page.textContent('#collabRedactionAlert'), /凭据预检失败/);

  // Recover redaction preview and start pipeline
  previewShouldFail = false;
  await page.click('[data-redact-act="retry"]');
  await page.waitForSelector('#collabBoardModal:not(.hidden)');

  // Stage 0 Preflight must pause in waiting_user with interactive question card!
  await page.waitForSelector('#collabPendingQuestionCard', { timeout: 15000 });
  assert.match(await page.textContent('#collabTopbar'), /立即回复选择/);
  assert.match(await page.textContent('#collabPendingQuestionCard'), /是否启用严格校验/);

  // Click option and submit confirmation -> resumes Review (2 slots) -> Operate -> Audit -> Verdict -> Done!
  await page.click('[data-q-opt="启用严格校验（推荐）"]');
  await page.click('[data-q-submit="confirm"]');

  await until(async () => {
    const meta = await page.textContent('#collabBoardMetaStrip');
    return meta?.includes('已完成') && meta?.includes('8/8 步');
  }, 200);

  assert.match(await page.textContent('#collab-clar-0'), /启用严格校验（推荐）/);
  assert.match(await page.textContent('[data-step-body="2"]'), /评审 V2 终稿/);
  assert.match(await page.textContent('[data-step-body="2"]'), /代码块已折叠/);
  assert.match(await page.textContent('[data-step-body="2"]'), /展开完整内容/);
  // Toggle expand & collapse on step 2 (brief group chat view)
  await page.click('[data-step-toggle-expand="2"]');
  assert.match(await page.textContent('[data-step-body="2"]'), /console\.log\(a \+ b \+ c \+ d\)/);
  assert.match(await page.textContent('[data-step-body="2"]'), /收起为简略消息/);
  await page.click('[data-step-toggle-expand="2"]');
  assert.match(await page.textContent('[data-step-body="2"]'), /代码块已折叠/);

  assert.match(await page.textContent('[data-step-body="4"]'), /操作开发交付报告/);
  assert.match(await page.textContent('[data-step-body="6"]'), /回检优化报告/);
  assert.match(await page.textContent('[data-step-body="7"]'), /最终交付验收总览/);
  // Raw collab-decision JSON must be stripped from default concise chat view
  assert.doesNotMatch(await page.textContent('[data-step-body="7"]'), /"action"\s*:\s*"finish"/);
  assert.match(await page.textContent('#collabTopbar'), /已通过 oneUI 发送 1 项产物|已完成/);

  // Verify per-stage timers & per-step timers render cleanly
  for (const stageKey of ['preflight', 'review', 'operate', 'audit']) {
    const stageText = await page.textContent(`[data-stage-timer="${stageKey}"]`);
    assert.match(stageText || '', /\d+秒/, `stage timer ${stageKey} should display duration, got: ${stageText}`);
  }
  assert.match((await page.textContent('[data-step-timer="0"]')) || '', /⏱\s*\d+秒/);
  assert.match((await page.textContent('[data-rail-timer="0"]')) || '', /⏱\s*\d+秒/);
  assert.match((await page.textContent('[data-tb-stage-timer="review"]')) || '', /\d+秒/);

  // Verify proactive oneUI deliverables card renders with SHA-256, preview, download, and product export
  await page.waitForSelector('#collabDeliverablesCard');
  assert.match(await page.textContent('#collabDeliverablesCard'), /最终产物已通过 oneUI 主动发送/);
  assert.match(await page.textContent('#collabDeliverablesCard'), /output-app\.html/);
  assert.match(await page.textContent('#collabDeliverablesCard'), /SHA256/);

  // Native oneUI file preview modal opens cleanly on top of collab board & Esc closes preview only!
  await page.click('[data-deliv-preview="del-1"]');
  await page.waitForSelector('#previewModal:not(.hidden)');
  await until(async () => (await page.textContent('#previewBody'))?.includes('Collab Product Ready'), 50);
  await page.keyboard.press('Escape');
  await page.waitForSelector('#previewModal', { state: 'hidden' });
  assert.equal(await page.isVisible('#collabBoardModal'), true, 'Esc on preview modal must keep collab board open');

  // Verify deliverable download endpoint returns exact HTML with attachment disposition
  const activeJson = await (await apiReq('/api/collab/active')).json();
  const completedTaskId = activeJson.recent?.id;
  assert.ok(completedTaskId, 'completed task id should be available in /api/collab/active');
  const dlRes = await apiReq(`/api/collab/tasks/${completedTaskId}/deliverables/del-1?download=1`);
  assert.equal(dlRes.status, 200);
  assert.match(dlRes.headers.get('content-disposition') || '', /attachment/);
  assert.match(await dlRes.text(), /Collab Product Ready/);

  // Export actual HTML product deliverable to external directory + test conflict preserving .html ext
  await page.click('[data-deliv-export="del-1"]');
  await page.waitForSelector('#collabExportBar:not(.hidden)');
  await page.fill('#collabExportTargetDir', externalProject);
  await page.click('[data-exp-act="confirm"]');
  await until(() => fs.existsSync(path.join(externalProject, 'output-app.html')), 50);
  assert.match(fs.readFileSync(path.join(externalProject, 'output-app.html'), 'utf8'), /Collab Product Ready/);

  await page.click('[data-deliv-export="del-1"]');
  await page.waitForSelector('#collabExportBar:not(.hidden)');
  await page.fill('#collabExportTargetDir', externalProject);
  await page.click('[data-exp-act="confirm"]');
  await page.waitForSelector('.collab-export-conflict');
  await page.click('[data-exp-act="use-suggested"]');
  await until(() => fs.readdirSync(externalProject).filter((f) => f.startsWith('output-app_') && f.endsWith('.html')).length === 1, 50);

  // Verify group chat feed AND right timeline rail have explicit vertical scrollbars and step cards are NOT squished/clipped
  const boardScroll = await page.evaluate(() => {
    const feed = document.querySelector('#collabChatFeed');
    const rail = document.querySelector('#collabRail');
    const cards = [...feed.querySelectorAll('.collab-round-card')];
    return {
      overflowY: getComputedStyle(feed).overflowY,
      railOverflowY: getComputedStyle(rail).overflowY,
      scrollHeight: feed.scrollHeight,
      clientHeight: feed.clientHeight,
      cardCount: cards.length,
      allCardsUnshrunk: cards.every((c) => getComputedStyle(c).flexShrink === '0' && c.scrollHeight <= c.clientHeight + 2),
    };
  });
  assert.equal(boardScroll.overflowY, 'scroll');
  assert.equal(boardScroll.railOverflowY, 'scroll');
  assert.equal(boardScroll.allCardsUnshrunk, true);
  assert.ok(boardScroll.scrollHeight > boardScroll.clientHeight, `chat feed should scroll vertically (${boardScroll.scrollHeight} <= ${boardScroll.clientHeight})`);

  // Verify collaboration sessions are hidden from the main oneUI sidebar session list
  const hermesSessionsRes = await (await apiReq('/api/hermes/sessions')).json();
  assert.equal(
    (hermesSessionsRes.sessions || []).some((s) => /\[协作\s*·|【多智能体协作/.test(s.title || '') || s.hiddenInList || s.collabTaskId),
    false,
    'collab sessions must not appear in oneUI session list'
  );

  // Export final report -> writes 项目方案.md
  await page.click('[data-board-act="export"]');
  await page.waitForSelector('#collabExportBar:not(.hidden)');
  await page.click('[data-exp-act="confirm"]');
  await until(() => fs.existsSync(path.join(demoProject, '项目方案.md')), 50);

  // Select specific step (step 2 = review 2/2) and hit conflict -> must preserve selected step
  await page.click('[data-board-act="export"]');
  await page.waitForSelector('#collabExportBar:not(.hidden)');
  await page.selectOption('#collabExportVersion', '2');
  await page.click('[data-exp-act="confirm"]');
  await page.waitForSelector('.collab-export-conflict');
  assert.match(await page.textContent('.collab-export-conflict'), /评审 2\/2/);
  assert.equal(await page.inputValue('#collabExportVersion'), '2');
  await page.click('[data-exp-act="use-suggested"]');
  await until(() => fs.readdirSync(demoProject).filter((f) => f.startsWith('项目方案_') && f.endsWith('.md')).length === 1, 50);

  // Close board via Esc, reload to confirm proactive oneUI push card surfaces when board is closed, then reopen from history modal
  await page.keyboard.press('Escape');
  await page.waitForSelector('#collabBoardModal', { state: 'hidden' });
  await page.reload();
  await page.waitForSelector('#collabDeliveryPush:not(.hidden)', { timeout: 10000 });
  assert.match(await page.textContent('#collabDeliveryPush'), /output-app\.html/);
  await page.click('#collabDeliveryPush [data-push-act="dismiss"]');
  await page.waitForSelector('#collabDeliveryPush', { state: 'hidden' });

  await page.click('#collabHistoryBtn');
  await page.waitForSelector('#collabHistoryModal:not(.hidden)');
  assert.ok((await page.locator('.collab-history-row').count()) >= 1);
  await page.locator('.collab-history-row').first().click();
  await page.waitForSelector('#collabBoardModal:not(.hidden)');

  assert.deepEqual(errors, []);
  console.log('COLLAB_V2_BROWSER_E2E_OK');
} finally {
  await browser.close();
  for (const p of processes) p.kill('SIGTERM');
  await Promise.allSettled(processes.map((p) => new Promise((r) => p.once('exit', r))));
}
