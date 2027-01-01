import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {
  createCollabStore,
  CollabStoreError,
} from '../backend/lib/collab_store.mjs';
import {
  createCollabOrchestrator,
  parseDispatcherDecision,
  parseRoundReviewMeta,
  extractExportablePlan,
  extractDeliverablePathsFromText,
} from '../backend/lib/collab_orchestrator.mjs';

function createMockAdapters(handler, overrides = {}) {
  let seq = 0;
  const sessions = new Map();
  const subscribers = new Map();
  const running = new Set();
  const handlerErrors = [];

  const emitTo = (key, ev) => {
    const subs = subscribers.get(key);
    if (!subs) return;
    for (const fn of [...subs]) fn(ev);
  };

  return {
    BACKENDS: {
      opencode: { id: 'opencode', label: 'OpenCode' },
      codex: { id: 'codex', label: 'Codex' },
      agy: { id: 'agy', label: 'AGY' },
      hermes: { id: 'hermes', label: 'Hermes' },
    },
    sessions,
    running,
    handlerErrors,
    isSessionRunning(backend, sid) {
      if (overrides.isSessionRunning) return overrides.isSessionRunning(backend, sid, running);
      return running.has(`${backend}:${sid}`);
    },
    async createSession(backend, payload) {
      if (overrides.createSession) return overrides.createSession(backend, payload);
      const id = `sess-${++seq}`;
      const record = {
        id,
        backend,
        title: payload.title,
        model: payload.model,
        effort: payload.effort,
        cwd: payload.cwd,
        messages: [],
      };
      sessions.set(`${backend}:${id}`, record);
      return { backend, session: record };
    },
    async sendMessage(backend, sid, payload) {
      if (overrides.beforeSend) await overrides.beforeSend(backend, sid, payload);
      const key = `${backend}:${sid}`;
      const record = sessions.get(key);
      record.messages.push({ role: 'user', content: payload.text, model: payload.model, effort: payload.effort });
      running.add(key);

      const runHandler = async () => {
        try {
          await handler({
            backend,
            sid,
            payload,
            record,
            key,
            emit: (ev) => {
              if (ev.type === 'done') running.delete(key);
              emitTo(key, ev);
            },
          });
        } catch (err) {
          running.delete(key);
          handlerErrors.push(err);
        }
      };

      if (overrides.syncEmit) {
        await runHandler();
      } else {
        queueMicrotask(() => { void runHandler(); });
      }
      return { accepted: true, sessionId: sid, backend };
    },
    async stopSession(backend, sid) {
      if (overrides.stopSession) return overrides.stopSession(backend, sid, { sessions, running, emitTo });
      const key = `${backend}:${sid}`;
      const record = sessions.get(key);
      if (record) record.stopped = true;
      running.delete(key);
      emitTo(key, { type: 'done', status: 'cancelled', finalText: record?.partialText || '' });
      return { stopped: true };
    },
    async respondToQuestion(backend, sid, answer) {
      if (overrides.respondToQuestion) return overrides.respondToQuestion(backend, sid, answer);
      const key = `${backend}:${sid}`;
      const record = sessions.get(key);
      if (record) {
        record.questionAnswers = record.questionAnswers || [];
        record.questionAnswers.push(answer);
      }
      if (record?.onQuestionAnswered) record.onQuestionAnswered(answer);
      return { ok: true };
    },
    async getSessionDetail(backend, sid) {
      if (overrides.getSessionDetail) return overrides.getSessionDetail(backend, sid, sessions);
      const record = sessions.get(`${backend}:${sid}`);
      return { session: record, messages: record?.messages || [] };
    },
    subscribeSessionEvents(backend, sid, onEvent) {
      const key = `${backend}:${sid}`;
      let subs = subscribers.get(key);
      if (!subs) {
        subs = new Set();
        subscribers.set(key, subs);
      }
      subs.add(onEvent);
      return () => subs.delete(onEvent);
    },
  };
}

async function waitForTaskState(orch, taskId, predicate, timeoutMs = 4000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const [detail, active] = await Promise.all([
      orch.getTaskDetail(taskId),
      orch.getActiveStatus(),
    ]);
    if (detail && predicate(detail, active)) return detail;
    await new Promise((r) => setTimeout(r, 20));
  }
  const latest = await orch.getTaskDetail(taskId).catch(() => null);
  throw new Error(`task ${taskId} did not reach expected state within ${timeoutMs}ms (last status=${latest?.status})`);
}

async function waitForTaskTerminal(orch, taskId, timeoutMs = 4000) {
  return waitForTaskState(
    orch,
    taskId,
    (detail, active) => !['running', 'waiting_user'].includes(detail.status) && active.active?.id !== taskId,
    timeoutMs
  );
}

test('collab parsers handle dispatcher decisions, ask_user validation, invalid JSON fallback, and scoped review scores', () => {
  const askUserMd = [
    '预检摸底完成，需要用户拍板两项：',
    '```collab-decision',
    JSON.stringify({
      action: 'ask_user',
      summary: '需确认数据库和上线窗口',
      briefing: '项目为 Node.js 服务',
      questions: [
        { id: 'db', title: '选择数据库？', options: ['SQLite（推荐）', 'PostgreSQL'] },
        { id: 'deploy', title: '是否自动重启服务？', options: [{ label: '否（推荐）', description: '先隔离验证' }, { label: '是' }] },
      ],
    }),
    '```',
  ].join('\n');

  const d1 = parseDispatcherDecision(askUserMd);
  assert.equal(d1.valid, true);
  assert.equal(d1.action, 'ask_user');
  assert.equal(d1.questions.length, 2);
  assert.equal(d1.questions[0].options[0].label, 'SQLite（推荐）');
  assert.equal(d1.questions[1].options[0].description, '先隔离验证');

  // Inline ``` inside a JSON string value must NOT prematurely close the collab-decision block
  const inlineBackticksMd = [
    '预检结论：清晰。',
    '```collab-decision',
    JSON.stringify({
      action: 'proceed',
      summary: '需求明确',
      briefing: '仅返回纯 HTML，不含 ``` 围栏或解释。',
      questions: [],
    }, null, 2),
    '```',
  ].join('\n');
  const dInline = parseDispatcherDecision(inlineBackticksMd);
  assert.equal(dInline.valid, true);
  assert.equal(dInline.action, 'proceed');
  assert.match(dInline.briefing, /不含 ``` 围栏/);

  // ask_user without valid questions must NOT silently coerce to valid proceed
  const d2 = parseDispatcherDecision('```json\n{"action":"ask_user","summary":"空问题","questions":[]}\n```');
  assert.equal(d2.valid, false);
  assert.equal(d2.action, 'ask_user_invalid');

  // Malformed trailing collab-decision must NOT fall back to an earlier example block
  const dFallback = parseDispatcherDecision([
    '示例：\n```collab-decision\n{"action":"proceed","summary":"旧示例"}\n```',
    '最终裁决：\n```collab-decision\n{broken json\n```',
  ].join('\n'));
  assert.equal(dFallback.valid, false);

  // Invalid JSON falls back gracefully (valid: false)
  const d3 = parseDispatcherDecision('```collab-decision\n{broken json\n```');
  assert.equal(d3.valid, false);

  // Review parser: scoped to review header, rejects negative/conflicting scores, respects negations
  const goodReview = [
    '## 上一版评审与打分（评审对象：评审 V1）',
    '- **综合评分**：88 / 100（需求贴合：23/25，现状准确：22/25，架构合理：21/25，落地可行：22/25）',
    '- **P0/P1 缺陷清单与修订策略**：无需推倒重写，采用增量修正，补充路径校验。',
    '',
    '## 本棒核心改动摘要',
    '- 修复导出路径穿越漏洞',
    '- 补充断线重连快照回放',
    '',
    '## 完整项目方案（评审终稿）',
    '### 1. 架构设计',
    '综合评分：12 / 100（正文示例不应干扰评分）。',
    '这是完整可落地的详细方案正文，包含后端存储、状态机、接口契约、前端交互与测试计划。'.repeat(4),
  ].join('\n');

  const parsed = parseRoundReviewMeta(goodReview);
  assert.equal(parsed.score, 88);
  assert.deepEqual(parsed.subScores, { requirement: 23, accuracy: 22, architecture: 21, feasibility: 22 });
  assert.equal(parsed.strategy, 'incremental');
  assert.match(parsed.changeSummary, /修复导出路径穿越漏洞/);
  const plan = extractExportablePlan(goodReview);
  assert.match(plan, /^## 完整项目方案（评审终稿）/);
  assert.doesNotMatch(plan, /上一版评审与打分/);

  assert.equal(parseRoundReviewMeta('## 上一版评审与打分\n- 综合评分：-5 / 100').score, null);
  assert.equal(parseRoundReviewMeta('## 上一版评审与打分\n- 综合评分：85 / 1000').score, null);
  assert.equal(parseRoundReviewMeta('## 上一版评审与打分\n- 综合评分：90 / 100，总分：60 / 100').score, null);
  assert.equal(parseRoundReviewMeta('## 上一版评审与打分\n- 综合评分：60 / 100\n- 总分：90 / 100').score, null);
  assert.equal(parseRoundReviewMeta('## 上一版评审与打分\n- 修订策略：不建议推倒重写。').strategy, undefined);
  assert.equal(parseRoundReviewMeta('## 上一版评审与打分\n- 修订策略：直接推倒重设计。').strategy, 'rewrite');
});

test('collab store V2 supports unrestricted dirs, V1->V2 migration, same-agent reuse, strict export, and restart-safe waiting_user', async () => {
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'oneui-collab-store-v2-'));
  const ws = path.join(tmp, 'work');
  const externalDir = path.join(tmp, 'external-host-dir');
  const outsideFile = path.join(tmp, 'outside.md');
  const dataRoot = path.join(tmp, 'collab-data');
  await fs.mkdir(ws, { recursive: true });
  await fs.mkdir(externalDir, { recursive: true });
  await fs.writeFile(outsideFile, 'DO NOT OVERWRITE', 'utf8');

  try {
    const store = createCollabStore({
      rootDir: dataRoot,
      workspaceDir: ws,
      sandboxRoot: path.join(tmp, 'sandbox'),
      validBackends: new Set(['opencode', 'codex', 'agy', 'hermes']),
    });

    // Unrestricted directory: accepts existing directory outside workspace, defaults empty to workspace, rejects non-existent
    assert.equal(await store.validateProjectDir(''), await fs.realpath(ws));
    assert.equal(await store.validateProjectDir(externalDir), await fs.realpath(externalDir));
    await assert.rejects(
      () => store.validateProjectDir(path.join(tmp, 'no-such-dir')),
      (err) => err instanceof CollabStoreError && err.status === 400
    );

    // Corrupt V2 config (missing reviewSlots or empty {}) MUST report corrupt: true instead of migrating as V1
    await fs.mkdir(dataRoot, { recursive: true });
    await fs.writeFile(path.join(dataRoot, 'config.json'), JSON.stringify({ version: 2, reviewSlots: null }), 'utf8');
    assert.equal((await store.readConfigResult()).corrupt, true);
    await fs.writeFile(path.join(dataRoot, 'config.json'), '{}', 'utf8');
    assert.equal((await store.readConfigResult()).corrupt, true);

    // V1 with all disabled slots MUST NOT re-enable disabled agents during V1 -> V2 migration
    await fs.writeFile(path.join(dataRoot, 'config.json'), JSON.stringify({
      version: 1,
      projectDir: ws,
      slots: [{ id: 's1', enabled: false, backend: 'agy', model: 'm2', effort: 'high' }],
    }), 'utf8');
    const migratedDisabled = await store.readConfig();
    assert.equal(migratedDisabled.dispatcher.enabled, false);
    assert.equal(migratedDisabled.operateSlot.enabled, false);
    assert.equal(migratedDisabled.auditSlot.enabled, false);

    // V1 -> V2 config migration on read with enabled slot
    await fs.writeFile(path.join(dataRoot, 'config.json'), JSON.stringify({
      version: 1,
      projectDir: ws,
      roundTimeoutSec: 180,
      slots: [
        { id: 's1', enabled: true, backend: 'opencode', model: 'm1', effort: 'low' },
        { id: 's2', enabled: true, backend: 'agy', model: 'm2', effort: 'xhigh' },
      ],
    }), 'utf8');
    const migrated = await store.readConfig();
    assert.equal(migrated.version, 2);
    assert.equal(migrated.roundTimeoutSec, 180);
    assert.equal(migrated.dispatcher.backend, 'agy');
    assert.equal(migrated.reviewSlots.length, 2);
    assert.equal(migrated.operateSlot.enabled, true);
    assert.equal(migrated.auditSlot.enabled, true);

    // Save full V2 config allowing same agent across dispatcher + review + operate + audit
    const saved = await store.saveConfig({
      projectDir: externalDir,
      roundTimeoutSec: 90,
      maxReworks: 2,
      dispatcher: { id: 'dispatcher', enabled: true, backend: 'agy', model: 'demo-model-1', effort: 'high' },
      reviewSlots: [
        { id: 'r1', enabled: true, backend: 'agy', model: 'demo-model-2', effort: 'low' },
        { id: 'r2', enabled: true, backend: 'agy', model: 'demo-model-3', effort: 'xhigh' },
      ],
      operateSlot: { id: 'operate', enabled: true, backend: 'agy', model: 'demo-model-4', effort: 'high' },
      auditSlot: { id: 'audit', enabled: true, backend: 'agy', model: 'demo-model-5', effort: 'xhigh' },
    });
    assert.equal(saved.roundTimeoutSec, 90);
    assert.equal(saved.maxReworks, 2);
    const reloaded = await store.readConfig();
    assert.equal(reloaded.projectDir, await fs.realpath(externalDir));
    assert.equal(reloaded.dispatcher.model, 'demo-model-1');
    assert.equal(reloaded.operateSlot.model, 'demo-model-4');
    assert.equal(reloaded.auditSlot.model, 'demo-model-5');
    assert.deepEqual(reloaded.reviewSlots.map((s) => [s.backend, s.model, s.effort]), [
      ['agy', 'demo-model-2', 'low'],
      ['agy', 'demo-model-3', 'xhigh'],
    ]);

    // Corrupt active.lock must throw instead of silent takeover
    await fs.writeFile(path.join(dataRoot, 'active.lock'), '{corrupt', 'utf8');
    await assert.rejects(
      () => store.acquireActiveLock('col_20261231_120100_11223344'),
      (err) => err instanceof CollabStoreError && err.details?.code === 'COLLAB_LOCK_CORRUPT'
    );
    await fs.unlink(path.join(dataRoot, 'active.lock'));

    // Restart recovery: dispatcher_questions waiting_user MUST be preserved, while dead running & dead native_question are marked interrupted
    const dispWaitId = 'col_20261231_120001_aaaa1111';
    const nativeWaitId = 'col_20261231_120002_bbbb2222';
    const staleRunId = 'col_20261231_120003_cccc3333';
    await store.writeTaskMeta(dispWaitId, {
      id: dispWaitId,
      status: 'waiting_user',
      projectDir: externalDir,
      pendingInteraction: { kind: 'dispatcher_questions', checkpoint: 'preflight', questions: [{ id: 'q1', title: '确认？' }] },
      steps: [{ status: 'done' }],
    });
    await store.writeTaskMeta(nativeWaitId, {
      id: nativeWaitId,
      status: 'waiting_user',
      projectDir: externalDir,
      pendingInteraction: { kind: 'native_question', stepIndex: 0 },
      steps: [{ status: 'waiting_user' }],
    });
    await store.writeTaskMeta(staleRunId, {
      id: staleRunId,
      status: 'running',
      projectDir: externalDir,
      steps: [{ status: 'running' }],
    });
    await fs.writeFile(path.join(store.taskDir(staleRunId), 'events.jsonl'), '{"type":"broken_tail', 'utf8');
    await fs.writeFile(
      path.join(dataRoot, 'active.lock'),
      JSON.stringify({ taskId: staleRunId, pid: 999999, startTicks: '1', startedAt: new Date().toISOString() }),
      'utf8'
    );

    const recovered = await store.recoverStaleLockAndTasks();
    assert.ok(recovered.includes(staleRunId));
    assert.ok(recovered.includes(nativeWaitId));
    assert.ok(!recovered.includes(dispWaitId));
    assert.equal((await store.readTaskMeta(dispWaitId)).status, 'waiting_user');
    assert.equal((await store.readTaskMeta(nativeWaitId)).status, 'interrupted');
    assert.equal((await store.readTaskMeta(staleRunId)).status, 'interrupted');

    // JSONL tail repair works
    await store.appendTaskEvent(staleRunId, { type: 'after_repair', ok: true });
    const parsedEvents = await store.readTaskEvents(staleRunId);
    assert.equal(parsedEvents.length, 1);
    assert.equal(parsedEvents[0].type, 'after_repair');

    // Explicit export: strict boolean overwrite, no-clobber atomic link, symlink blocked
    const finalSaved = await store.writeFinalMarkdown(staleRunId, '# 最终交付报告\n\n内容 A');
    await store.writeTaskMeta(staleRunId, {
      ...(await store.readTaskMeta(staleRunId)),
      finalFile: finalSaved.filename,
    });
    await assert.rejects(
      () => store.exportMarkdownToProject(staleRunId, { filename: '项目方案.md', overwrite: 'false' }),
      (err) => err instanceof CollabStoreError && err.status === 400
    );
    // Explicit invalid stepIndex must fail with 400 (NEVER silently fall back to finalFile)
    await assert.rejects(
      () => store.exportMarkdownToProject(staleRunId, { filename: 'wrong.md', overwrite: false, stepIndex: 99 }),
      (err) => err instanceof CollabStoreError && err.status === 400
    );

    const exp1 = await store.exportMarkdownToProject(staleRunId, { filename: '项目方案.md', overwrite: false });
    assert.equal(exp1.ok, true);
    assert.equal(await fs.readFile(exp1.path, 'utf8'), '# 最终交付报告\n\n内容 A');
    await assert.rejects(
      () => store.exportMarkdownToProject(staleRunId, { filename: '项目方案.md', overwrite: false }),
      (err) => err instanceof CollabStoreError && err.status === 409 && err.details?.code === 'FILE_EXISTS'
    );

    const symlinkDest = path.join(externalDir, 'link_out.md');
    await fs.symlink(outsideFile, symlinkDest);
    await assert.rejects(
      () => store.exportMarkdownToProject(staleRunId, { filename: 'link_out.md', overwrite: true }),
      (err) => err instanceof CollabStoreError && err.status === 403
    );
    assert.equal(await fs.readFile(outsideFile, 'utf8'), 'DO NOT OVERWRITE');
  } finally {
    await fs.rm(tmp, { recursive: true, force: true });
  }
});

test('collab V2 orchestrator runs preflight ask_user -> user answer -> serial review -> operate -> audit -> rework loop -> finish', async () => {
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'oneui-collab-v2-pipe-'));
  const ws = path.join(tmp, 'work');
  const proj = path.join(tmp, 'outside-project');
  await fs.mkdir(ws, { recursive: true });
  await fs.mkdir(proj, { recursive: true });

  try {
    const store = createCollabStore({
      rootDir: path.join(tmp, 'data'),
      workspaceDir: ws,
      sandboxRoot: path.join(tmp, 'sandbox'),
      validBackends: new Set(['opencode', 'codex', 'agy']),
    });

    const callLog = [];
    let verdictCallCount = 0;

    const adapters = createMockAdapters(async ({ backend, payload, record, emit }) => {
      const prompt = payload.text;
      callLog.push({ backend, model: payload.model, effort: payload.effort, prompt });

      let reply = '';
      if (prompt.includes('阶段 0：调度员预检')) {
        reply = [
          '已检查示例项目，请确认一项设置：',
          '```collab-decision',
          JSON.stringify({
            action: 'ask_user',
            summary: '需要确认协议和部署策略',
            briefing: '目标目录为外部独立工程',
            questions: [
              { id: 'proto', title: '优先使用哪种协议？', options: ['Responses（推荐）', 'Chat Completions'] },
            ],
          }),
          '```',
        ].join('\n');
      } else if (prompt.includes('阶段 1：项目评审')) {
        // Verify review prompt rules & injected user clarification
        assert.match(prompt, /联网收集资料/);
        assert.match(prompt, /连接 SSH 收集远程信息/);
        assert.match(prompt, /严禁直接开发正式功能代码/);
        assert.match(prompt, /Responses（推荐）/);
        if (prompt.includes('第 1/2 棒')) {
          reply = '## 1. 需求拆解与核心目标\n评审 V1 初稿：采用 Responses 协议。\n' + '详细分析内容段落。'.repeat(1200);
        } else {
          // Even when V1 output was >10KB, review V2 prompt MUST stay compact via file-path handoff (never exceed AI privacy scan window!)
          assert.ok(prompt.length < 1500, `review_2 prompt too long: ${prompt.length}`);
          assert.match(prompt, /step-02-review_1-opencode\.md/);
          reply = [
            '## 上一版评审与打分（评审对象：评审 V1）',
            '- **综合评分**：91 / 100（需求贴合：23/25，现状准确：23/25，架构合理：22/25，落地可行：23/25）',
            '## 本棒核心改动摘要',
            '- 补充超时与幂等保护',
            '## 完整项目方案（评审终稿）',
            '评审 V2 终稿：完整可落地的 Responses 协议服务端实现与验收清单。\n' + '架构细节说明。'.repeat(1200),
          ].join('\n');
        }
      } else if (prompt.includes('评审 → 操作')) {
        assert.ok(prompt.length < 1500, `dispatch_r2o prompt too long: ${prompt.length}`);
        assert.match(prompt, /review_方案\.md/);
        reply = '评审方案完善，放行开发。\n```collab-decision\n{"action":"proceed","summary":"放行操作开发","briefing":"请实现 Responses 路由并补充单测"}\n```';
      } else if (prompt.includes('阶段 2：具体操作开发与交付')) {
        assert.ok(prompt.length < 1500, `operate prompt too long: ${prompt.length}`);
        assert.match(prompt, /review_方案\.md/);
        assert.match(prompt, /请实现 Responses 路由并补充单测/);
        assert.match(prompt, /Responses（推荐）/);
        reply = '# 操作开发交付报告（初版）\n已完成 Responses 路由开发，但缺少边界异常处理。';
      } else if (prompt.includes('阶段 2：操作开发返工（第 1 轮）')) {
        assert.match(prompt, /必须补齐 P0 边界异常处理/);
        reply = '# 操作开发交付报告（返工第 1 轮）\n已修复 P0 边界异常处理，全部单测通过。';
      } else if (prompt.includes('操作 → 回检优化')) {
        reply = '交接回检。\n```collab-decision\n{"action":"proceed","summary":"放行回检","briefing":"重点检查边界异常处理与回归测试"}\n```';
      } else if (prompt.includes('阶段 3：回检问题与优化验收')) {
        assert.match(prompt, /重点检查边界异常处理/);
        reply = '# 回检报告（第 1 轮）\n发现遗留 P0：缺少边界异常处理，需打回操作阶段返工。';
      } else if (prompt.includes('阶段 3：回检复审与优化（第 1 轮返工后）')) {
        reply = '# 回检复审报告（第 2 轮）\nP0 已修复并完成优化，所有回归测试 100% 通过！';
      } else if (prompt.includes('验收与返工裁决')) {
        verdictCallCount += 1;
        if (verdictCallCount === 1) {
          reply = '存在遗留 P0，打回返工。\n```collab-decision\n{"action":"rework","summary":"存在 P0 需返工","briefing":"必须补齐 P0 边界异常处理并重跑测试"}\n```';
        } else {
          reply = '# 最终交付与验收总览\n所有阶段及返工复审已通过，可交付上线。\n```collab-decision\n{"action":"finish","summary":"验收通过","briefing":"交付完成"}\n```';
        }
      } else {
        throw new Error(`unexpected prompt: ${prompt.slice(0, 80)}`);
      }

      emit({ type: 'delta', text: reply });
      record.messages.push({
        role: 'assistant',
        content: reply,
        status: 'ok',
        usage: { input_tokens: 50, output_tokens: 100, total_tokens: 150 },
      });
      emit({ type: 'done', status: 'done', finalText: reply, usage: { input_tokens: 50, output_tokens: 100, total_tokens: 150 } });
    }, { syncEmit: true });

    let gitCall = 0;
    const orch = createCollabOrchestrator({
      store,
      adapters,
      gitSnapshot: async () => {
        gitCall += 1;
        // Simulate clean workspace during preflight & review, and changed file during operate
        if (gitCall >= 8) {
          return { status: 'ok', isGitRepo: true, entries: new Map([['src/app.mjs', ` M|file:${gitCall}:abc`]]) };
        }
        return { status: 'ok', isGitRepo: true, entries: new Map() };
      },
    });
    await orch.init();

    const started = await orch.startTask({
      projectDir: proj,
      prompt: '请开发一套支持 Responses 协议的模块',
      roundTimeoutSec: 300,
      maxReworks: 1,
      dispatcher: { id: 'dispatcher', enabled: true, backend: 'agy', model: 'demo-model-6', effort: 'high' },
      reviewSlots: [
        { id: 'r1', enabled: true, backend: 'opencode', model: 'fast-m', effort: 'low' },
        { id: 'r2', enabled: true, backend: 'agy', model: 'demo-model-7', effort: 'xhigh' },
      ],
      operateSlot: { id: 'operate', enabled: true, backend: 'codex', model: 'codex-op', effort: 'high' },
      auditSlot: { id: 'audit', enabled: true, backend: 'agy', model: 'demo-model-8', effort: 'xhigh' },
    });

    const sseEvents = [];
    const unsub = orch.subscribeTaskEvents(started.task.id, (ev) => sseEvents.push(ev));

    // Step 1: Must pause in waiting_user after preflight ask_user, and release active.lock
    const waiting = await waitForTaskState(orch, started.task.id, (d) => d.status === 'waiting_user');
    assert.equal(waiting.pendingInteraction.kind, 'dispatcher_questions');
    assert.equal(waiting.pendingInteraction.checkpoint, 'preflight');
    assert.equal(await store.readActiveLock(), null, 'active.lock must be released while waiting for dispatcher Q&A');
    assert.equal((await orch.getActiveStatus()).active?.id, started.task.id);

    // Step 2: Submit user answer -> automatically resumes full pipeline including 1 rework loop -> done
    const ansRes = await orch.submitUserAnswer(started.task.id, {
      answers: { proto: ['Responses（推荐）'] },
      note: '保持低内存占用',
    });
    assert.equal(ansRes.ok, true);
    assert.equal(ansRes.resumed, true);

    const finalDetail = await waitForTaskTerminal(orch, started.task.id);
    unsub();

    assert.deepEqual(adapters.handlerErrors, []);
    assert.equal(finalDetail.status, 'done');
    assert.equal(finalDetail.reworkCount, 1);
    assert.equal(verdictCallCount, 2);

    // Verify exact stage sequence (11 steps total):
    // 0:preflight, 1:review_1, 2:review_2, 3:dispatch_r2o, 4:operate, 5:dispatch_o2a, 6:audit, 7:dispatch_verdict(rework), 8:operate_rework_1, 9:dispatch_o2a, 10:audit_rework_1, 11:dispatch_verdict(finish)
    assert.deepEqual(
      finalDetail.steps.map((s) => s.kind),
      [
        'preflight',
        'review_1',
        'review_2',
        'dispatch_r2o',
        'operate',
        'dispatch_o2a',
        'audit',
        'dispatch_verdict',
        'operate_rework_1',
        'dispatch_o2a',
        'audit_rework_1',
        'dispatch_verdict',
      ]
    );
    // Same agent (agy) reused cleanly across dispatcher, review_2, audit with exact configured model & effort!
    assert.equal(callLog[0].model, 'demo-model-6');
    assert.equal(callLog[2].model, 'demo-model-7');
    assert.equal(callLog[2].effort, 'xhigh');
    assert.equal(callLog[4].backend, 'codex');
    assert.equal(callLog[4].model, 'codex-op');
    assert.equal(callLog[6].model, 'demo-model-8');

    // Artifacts persisted on disk
    assert.match(await store.readTaskMarkdown(started.task.id, 'review_方案.md'), /评审 V2 终稿/);
    assert.match(await store.readTaskMarkdown(started.task.id, 'operate_交付报告.md'), /返工第 1 轮/);
    assert.match(await store.readTaskMarkdown(started.task.id, 'audit_回检优化报告.md'), /100% 通过/);
    assert.match(await store.readTaskMarkdown(started.task.id, 'final_项目方案.md'), /最终交付与验收总览/);
    assert.equal(finalDetail.steps[2].score, 91);
    assert.equal(finalDetail.usageSummary.total_tokens, 12 * 150);
    assert.equal(orch._debugSubscriberCount(), 0);
  } finally {
    await fs.rm(tmp, { recursive: true, force: true });
  }
});

test('collab V2 supports native blocking question pause/resume, dispatcher error degradation, and breakpoint retry', async () => {
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'oneui-collab-v2-native-'));
  const ws = path.join(tmp, 'work');
  const proj = path.join(ws, 'app');
  await fs.mkdir(proj, { recursive: true });

  try {
    const store = createCollabStore({
      rootDir: path.join(tmp, 'data'),
      workspaceDir: ws,
      sandboxRoot: path.join(tmp, 'sandbox'),
      validBackends: new Set(['codex', 'agy']),
    });

    let auditFailOnce = true;
    const receivedNativeAnswers = [];

    const adapters = createMockAdapters(async ({ payload, record, emit }) => {
      const prompt = payload.text;
      await new Promise((r) => setTimeout(r, 10));

      if (prompt.includes('阶段 0：调度员预检')) {
        // Dispatcher fails in preflight -> must degrade gracefully and proceed to Operate
        emit({ type: 'error', message: '调度员临时超时' });
        emit({ type: 'done', status: 'error', error: '调度员临时超时' });
        return;
      }

      if (prompt.includes('阶段 2：具体操作开发与交付')) {
        // Emit native blocking question mid-step -> pipeline pauses until submitUserAnswer!
        record.onQuestionAnswered = (answer) => {
          receivedNativeAnswers.push(answer);
          const reply = `# 操作交付报告\n已按用户选择「${answer.text}」完成实现。`;
          record.messages.push({ role: 'assistant', content: reply, status: 'ok', usage: { total_tokens: 200 } });
          emit({ type: 'done', status: 'done', finalText: reply, usage: { total_tokens: 200 } });
        };
        emit({
          type: 'question',
          question: {
            id: 'native-q-1',
            source: 'codex.request_user_input',
            mode: 'request',
            status: 'pending',
            isBlocking: true,
            items: [{ id: 'confirm_opt', title: '确认写入生产配置模板？', options: [{ label: '仅写模板文件' }, { label: '同时更新示例' }] }],
          },
        });
        return;
      }

      if (prompt.includes('操作 → 回检优化')) {
        const reply = '```collab-decision\n{"action":"proceed","summary":"交接回检","briefing":"核查模板文件"}\n```';
        record.messages.push({ role: 'assistant', content: reply, status: 'ok' });
        emit({ type: 'done', status: 'done', finalText: reply });
        return;
      }

      if (prompt.includes('阶段 3：回检问题与优化验收')) {
        // Confirm native clarification was carried forward into Audit prompt!
        assert.match(prompt, /仅写模板文件/);
        if (auditFailOnce) {
          auditFailOnce = false;
          emit({ type: 'delta', text: '回检半截草稿' });
          emit({ type: 'done', status: 'error', error: '回检临时失败' });
          return;
        }
        const reply = '# 回检优化报告\n已复查模板文件，无问题。';
        record.messages.push({ role: 'assistant', content: reply, status: 'ok', usage: { total_tokens: 120 } });
        emit({ type: 'done', status: 'done', finalText: reply, usage: { total_tokens: 120 } });
        return;
      }

      if (prompt.includes('验收与返工裁决')) {
        const reply = '终审通过。\n```collab-decision\n{"action":"finish","summary":"全部完成"}\n```';
        record.messages.push({ role: 'assistant', content: reply, status: 'ok' });
        emit({ type: 'done', status: 'done', finalText: reply });
      }
    });

    const orch = createCollabOrchestrator({
      store,
      adapters,
      gitSnapshot: async () => ({ status: 'not_git', isGitRepo: false, entries: new Map() }),
    });

    const started = await orch.startTask({
      projectDir: proj,
      prompt: '直接跑预检 + 操作 + 回检验证原生暂停与断点续跑',
      dispatcher: { id: 'dispatcher', enabled: true, backend: 'agy' },
      reviewSlots: [],
      operateSlot: { id: 'operate', enabled: true, backend: 'codex' },
      auditSlot: { id: 'audit', enabled: true, backend: 'agy' },
    });

    // Wait for native blocking question pause during Operate
    const paused = await waitForTaskState(orch, started.task.id, (d) => d.status === 'waiting_user');
    assert.equal(paused.pendingInteraction.kind, 'native_question');
    assert.equal(paused.pendingInteraction.question.id, 'native-q-1');
    assert.equal(paused.steps[0].status, 'error');
    assert.match(paused.steps[0].warning, /自动降级/);

    // Answer native question -> resumes Operate, then Audit fails once -> partial_failed
    await orch.submitUserAnswer(started.task.id, {
      questionId: 'native-q-1',
      values: { confirm_opt: ['仅写模板文件'] },
      text: '仅写模板文件',
    });
    assert.equal(receivedNativeAnswers.length, 1);

    const partial = await waitForTaskTerminal(orch, started.task.id);
    assert.deepEqual(adapters.handlerErrors, []);
    assert.equal(partial.status, 'partial_failed');
    assert.equal(partial.cursor.stage, 'audit');

    // Retry resumes right from Audit without re-running Operate
    await orch.retryRound(started.task.id);
    const done = await waitForTaskTerminal(orch, started.task.id);
    assert.equal(done.status, 'done');
    assert.equal(done.steps.filter((s) => s.phase === 'operate').length, 1);
    assert.equal(done.steps.filter((s) => s.phase === 'audit').length, 2);

    // Retry on an already-done task must be rejected with 409 (no accidental re-run from preflight)
    await assert.rejects(
      () => orch.retryRound(started.task.id),
      (err) => err instanceof CollabStoreError && err.status === 409
    );
    assert.equal(await store.readActiveLock(), null);

    // On a partial_failed task, deleting projectDir makes retry reject cleanly with 400 and no lock leak
    const metaForRetryTest = await store.readTaskMeta(started.task.id);
    await store.writeTaskMeta(started.task.id, { ...metaForRetryTest, status: 'partial_failed', cursor: { stage: 'audit' } });
    await fs.rm(proj, { recursive: true, force: true });
    await assert.rejects(
      () => orch.retryRound(started.task.id),
      (err) => err instanceof CollabStoreError && err.status === 400
    );
    assert.equal(await store.readActiveLock(), null);
  } finally {
    await fs.rm(tmp, { recursive: true, force: true });
  }
});

test('collab V2 handles stop of waiting_user task, unconfirmed stop halt, and shutdown rejection', async () => {
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'oneui-collab-v2-stop-'));
  const ws = path.join(tmp, 'work');
  const proj = path.join(ws, 'app');
  await fs.mkdir(proj, { recursive: true });

  try {
    const store = createCollabStore({
      rootDir: path.join(tmp, 'data'),
      workspaceDir: ws,
      sandboxRoot: path.join(tmp, 'sandbox'),
      validBackends: new Set(['opencode', 'agy']),
    });

    // Part A: stop a persisted waiting_user dispatcher task cleanly; retrying it MUST re-enter preflight (NOT skip user confirmation!)
    let preflightCalls = 0;
    const waitAdapters = createMockAdapters(async ({ record, emit }) => {
      preflightCalls += 1;
      const reply = '```collab-decision\n{"action":"ask_user","summary":"请确认","questions":[{"id":"q1","title":"确认吗？","options":["是","否"]}]}\n```';
      record.messages.push({ role: 'assistant', content: reply, status: 'ok' });
      emit({ type: 'done', status: 'done', finalText: reply });
    }, { syncEmit: true });

    const orch1 = createCollabOrchestrator({
      store,
      adapters: waitAdapters,
      gitSnapshot: async () => ({ status: 'not_git', isGitRepo: false, entries: new Map() }),
    });
    const tWait = await orch1.startTask({
      projectDir: proj,
      prompt: '测试中止 waiting_user 任务',
      dispatcher: { id: 'dispatcher', enabled: true, backend: 'agy' },
      reviewSlots: [{ id: 'r1', enabled: true, backend: 'opencode' }],
      operateSlot: { id: 'operate', enabled: false, backend: 'agy' },
      auditSlot: { id: 'audit', enabled: false, backend: 'agy' },
    });
    await waitForTaskState(orch1, tWait.task.id, (d) => d.status === 'waiting_user');
    const stopRes = await orch1.stopTask(tWait.task.id);
    assert.equal(stopRes.status, 'cancelled');
    assert.equal((await orch1.getTaskDetail(tWait.task.id)).status, 'cancelled');
    // Retry after cancelling during waiting_user MUST re-enter preflight instead of jumping straight into review!
    await orch1.retryRound(tWait.task.id);
    const reWait = await waitForTaskState(orch1, tWait.task.id, (d) => d.status === 'waiting_user');
    assert.equal(preflightCalls, 2);
    assert.equal(reWait.steps.every((s) => s.phase === 'preflight'), true);
    await orch1.stopTask(tWait.task.id);

    // Part B: unconfirmed stop quarantines zombie session, blocks overlapping startTask until stopped, and shutdown rejects with 503
    const startedBackends = [];
    let zombieStillRunning = true;
    const hangAdapters = createMockAdapters(async ({ backend }) => {
      startedBackends.push(backend);
    }, {
      stopSession: async () => { throw new Error('stop endpoint unreachable'); },
      isSessionRunning: () => zombieStillRunning,
    });

    const orch2 = createCollabOrchestrator({
      store,
      adapters: hangAdapters,
      stopConfirmTimeoutMs: 120,
      gitSnapshot: async () => ({ status: 'not_git', isGitRepo: false, entries: new Map() }),
    });
    const tHang = await orch2.startTask({
      projectDir: proj,
      prompt: '停止未确认不得启动下一步',
      dispatcher: { id: 'dispatcher', enabled: false, backend: 'agy' },
      reviewSlots: [
        { id: 'r1', enabled: true, backend: 'opencode' },
        { id: 'r2', enabled: true, backend: 'agy' },
      ],
      operateSlot: { id: 'operate', enabled: false, backend: 'agy' },
      auditSlot: { id: 'audit', enabled: false, backend: 'agy' },
    });
    await new Promise((r) => setTimeout(r, 40));
    await orch2.stopTask(tHang.task.id);
    const ended = await waitForTaskTerminal(orch2, tHang.task.id);
    assert.deepEqual(startedBackends, ['opencode']);
    assert.equal(ended.status, 'interrupted');
    assert.equal(await store.readActiveLock(), null);

    // While zombie session is still running, starting a new task MUST be rejected with 409 COLLAB_UNCONFIRMED_STOP
    await assert.rejects(
      () => orch2.startTask({
        projectDir: proj,
        prompt: '僵尸未停时禁止并发启动',
        dispatcher: { id: 'dispatcher', enabled: false, backend: 'agy' },
        reviewSlots: [{ id: 'r1', enabled: true, backend: 'opencode' }],
      }),
      (err) => err instanceof CollabStoreError && err.status === 409 && err.details?.code === 'COLLAB_UNCONFIRMED_STOP'
    );
    zombieStillRunning = false;

    await orch2.shutdown();
    await assert.rejects(
      () => orch2.startTask({
        projectDir: proj,
        prompt: '关闭后拒绝启动',
        dispatcher: { id: 'dispatcher', enabled: false, backend: 'agy' },
        reviewSlots: [{ id: 'r1', enabled: true, backend: 'opencode' }],
      }),
      (err) => err instanceof CollabStoreError && err.status === 503
    );
  } finally {
    await fs.rm(tmp, { recursive: true, force: true });
  }
});

test('collab V2 stages final product deliverables securely via oneUI, supports product export, and enforces brief chat prompts', async () => {
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'oneui-collab-v2-deliver-'));
  const ws = path.join(tmp, 'work');
  const proj = path.join(ws, 'app');
  const exportTarget = path.join(tmp, 'export-dest');
  const sandboxRoot = path.join(tmp, 'sandbox');
  const productHtml = path.join(proj, 'pelican.html');
  const secretEnv = path.join(proj, '.env');
  const symlinkProduct = path.join(proj, 'link.html');
  await fs.mkdir(proj, { recursive: true });
  await fs.mkdir(exportTarget, { recursive: true });
  await fs.mkdir(sandboxRoot, { recursive: true });

  try {
    const htmlContent = '<!doctype html><html><body><h1>Pelican Demo</h1></body></html>\n';
    await fs.writeFile(productHtml, htmlContent, 'utf8');
    await fs.writeFile(secretEnv, 'API_KEY=super_secret_123\n', 'utf8');
    await fs.symlink(productHtml, symlinkProduct);

    // 1. Parser extracts deliverables from collab-decision and fallback prose while ignoring internal collab files
    const dec = parseDispatcherDecision([
      '简短验收总览。',
      '```collab-decision',
      JSON.stringify({
        action: 'finish',
        summary: '成品验收通过',
        briefing: '通过 oneUI 主动发送',
        deliverables: [
          { path: productHtml, name: 'pelican.html', description: '最终交互式网页成品' },
        ],
        questions: [],
      }),
      '```',
    ].join('\n'));
    assert.equal(dec.valid, true);
    assert.equal(dec.deliverables.length, 1);
    assert.equal(dec.deliverables[0].path, productHtml);

    const extracted = extractDeliverablePathsFromText(
      `产物位于 ${productHtml}，不要抓取 ${tmp}/backend/data/collab/tasks/col_20260101_120000_abcdef01/review_方案.md 或 /tmp/a.tmp`
    );
    assert.equal(extracted.length, 1);
    assert.equal(extracted[0].path, productHtml);

    // 2. Store stages product file with SHA-256 verification & 0644 mode, rejecting symlinks & sensitive files
    const store = createCollabStore({
      rootDir: path.join(tmp, 'data'),
      workspaceDir: ws,
      sandboxRoot,
      validBackends: new Set(['codex', 'agy']),
    });

    const taskId = 'col_20261231_180000_deadbeef';
    const staged = await store.stageTaskDeliverables(taskId, [
      { path: productHtml, name: 'pelican.html', description: '网页成品' },
      { path: secretEnv, name: '.env', description: '敏感凭据应被拦截' },
      { path: symlinkProduct, name: 'link.html', description: '符号链接应被拦截' },
    ], { projectDir: proj });
    assert.equal(staged.length, 1);
    assert.equal(staged[0].name, 'pelican.html');
    assert.equal(staged[0].deliveredVia, 'oneui');
    assert.equal(staged[0].size, Buffer.byteLength(htmlContent, 'utf8'));
    assert.match(staged[0].sha256, /^[a-f0-9]{64}$/);
    assert.equal(staged[0].isTextPreviewable, true);
    assert.equal(staged[0].sandboxUri, `sandbox:/mnt/data/oneui-collab-${taskId}/pelican.html`);
    const stMode = (await fs.stat(staged[0].stagedPath)).mode & 0o777;
    assert.equal(stMode, 0o644);

    // Persist meta so openStagedDeliverable & exportDeliverableToProject can operate
    await store.writeTaskMeta(taskId, {
      id: taskId,
      projectDir: proj,
      projectDirIdentity: await store.statProjectDirIdentity(proj),
      deliverables: staged,
    });

    const opened = await store.openStagedDeliverable(taskId, staged[0].id);
    try {
      assert.equal(opened.stat.size, Buffer.byteLength(htmlContent, 'utf8'));
    } finally {
      await opened.handle.close();
    }

    // Export product to custom target directory + verify conflict preserves .html extension + symlink rejection
    const exp1 = await store.exportDeliverableToProject(taskId, staged[0].id, {
      targetDir: exportTarget,
      filename: 'pelican.html',
      overwrite: false,
    });
    assert.equal(exp1.ok, true);
    assert.equal(await fs.readFile(exp1.path, 'utf8'), htmlContent);

    await assert.rejects(
      () => store.exportDeliverableToProject(taskId, staged[0].id, {
        targetDir: exportTarget,
        filename: 'pelican.html',
        overwrite: false,
      }),
      (err) => err instanceof CollabStoreError && err.status === 409 && err.details?.code === 'FILE_EXISTS' && err.details?.suggestedFilename?.endsWith('.html')
    );

    const badSym = path.join(exportTarget, 'bad.html');
    await fs.symlink(secretEnv, badSym);
    await assert.rejects(
      () => store.exportDeliverableToProject(taskId, staged[0].id, {
        targetDir: exportTarget,
        filename: 'bad.html',
        overwrite: true,
      }),
      (err) => err instanceof CollabStoreError && err.status === 403
    );

    // 3. Full orchestrator flow verifies brief chat prompts + proactive deliverables emitted in task_done SSE
    const seenPrompts = [];
    const adapters = createMockAdapters(async ({ payload, record, emit }) => {
      seenPrompts.push(payload.text);
      let reply = 'ok';
      if (payload.text.includes('阶段 0：调度员预检')) {
        reply = '摸底完成。\n```collab-decision\n{"action":"proceed","summary":"需求清晰","briefing":"产出 pelican.html"}\n```';
      } else if (payload.text.includes('阶段 2：具体操作开发与交付')) {
        reply = `已完成网页成品：${productHtml}，回归通过。`;
      } else if (payload.text.includes('验收与返工裁决')) {
        reply = [
          '验收通过，成品已落盘。',
          '```collab-decision',
          JSON.stringify({
            action: 'finish',
            summary: '交付完成',
            briefing: '通过 oneUI 主动发送成品',
            deliverables: [{ path: productHtml, name: 'pelican.html', description: '最终网页产品' }],
          }),
          '```',
        ].join('\n');
      }
      record.messages.push({ role: 'assistant', content: reply, status: 'ok' });
      emit({ type: 'done', status: 'done', finalText: reply });
    }, { syncEmit: true });

    const orch = createCollabOrchestrator({
      store,
      adapters,
      gitSnapshot: async () => ({ status: 'not_git', isGitRepo: false, entries: new Map() }),
    });
    const started = await orch.startTask({
      projectDir: proj,
      prompt: '制作一个单文件网页成品',
      deliveryChannel: 'oneui',
      dispatcher: { id: 'dispatcher', enabled: true, backend: 'agy' },
      reviewSlots: [],
      operateSlot: { id: 'operate', enabled: true, backend: 'codex' },
      auditSlot: { id: 'audit', enabled: false, backend: 'agy' },
    });

    const sseEvents = [];
    const unsub = orch.subscribeTaskEvents(started.task.id, (ev) => sseEvents.push(ev));
    const finished = await waitForTaskTerminal(orch, started.task.id);
    unsub();

    assert.equal(finished.status, 'done');
    assert.equal(finished.deliveryChannel, 'oneui');
    assert.equal(finished.delivery?.channel, 'oneui');
    assert.equal(finished.delivery?.status, 'delivered');
    assert.equal(finished.deliverables.length, 1);
    assert.equal(finished.deliverables[0].name, 'pelican.html');
    assert.ok(seenPrompts.every((p) => p.includes('群聊简略规范')), 'all stage prompts must enforce brief chat messages');
    const doneEv = sseEvents.find((e) => e.type === 'task_done');
    if (doneEv) {
      assert.equal(doneEv.deliverables.length, 1);
      assert.equal(doneEv.deliverables[0].name, 'pelican.html');
    }
  } finally {
    await fs.rm(tmp, { recursive: true, force: true });
  }
});
