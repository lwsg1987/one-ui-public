import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import {
  buildAsyncQuestionGroupFromCodexItem,
  buildCodexToolRequestUserInputResponse,
  buildQuestionAnswerRecord,
  buildRequestQuestionGroupFromCodexRpc,
  formatQuestionAnswerText,
  normalizeQuestionGroup,
  normalizeQuestionGroups,
  upsertQuestionGroup,
} from '../backend/lib/questions.mjs';
import { getCodexTransport, isDefaultModeRequestUserInputEnabled } from '../middleware/codex/lib/backends/codex.mjs';
import { normalizeMessage } from '../backend/lib/adapters.mjs';
import { rebuildRunSnapshot, appendRunEventLine, writeRunState, runPaths } from '../backend/lib/run_store.mjs';
import { stripDuplicateQuestionBlocks } from '../frontend/public/js/questions.js';

test('normalizeQuestionGroup normalizes async and rpc request schemas safely', () => {
  const asyncGroup = buildAsyncQuestionGroupFromCodexItem({
    id: 'call_abc',
    text: '是否应用示例配置？\n- 确认迁移\n- 保留默认设置',
    delivery: 'async',
    questions: [
      { title: '是否应用示例配置？', options: ['确认迁移', '保留默认设置'] },
    ],
  });
  assert.equal(asyncGroup.id, 'call_abc');
  assert.equal(asyncGroup.mode, 'async');
  assert.equal(asyncGroup.status, 'pending');
  assert.equal(asyncGroup.items.length, 1);
  assert.equal(asyncGroup.items[0].recommendedIndex, 0);
  assert.equal(asyncGroup.items[0].allowFreeText, true);
  assert.deepEqual(asyncGroup.items[0].options, [{ label: '确认迁移' }, { label: '保留默认设置' }]);

  const rpcGroup = buildRequestQuestionGroupFromCodexRpc({
    id: 7,
    method: 'item/tool/requestUserInput',
    params: {
      itemId: 'exec-item-7',
      turnId: 'turn-7',
      isBlocking: true,
      questions: [
        {
          id: 'choice',
          header: '确认',
          question: '选择一项',
          isOther: true,
          isSecret: false,
          options: [
            { label: '执行', description: '立即执行变更' },
            { label: '取消', description: '保持现状' },
          ],
        },
      ],
    },
  });
  assert.equal(rpcGroup.id, 'exec-item-7');
  assert.equal(rpcGroup.mode, 'request');
  assert.equal(rpcGroup.requestId, 7);
  assert.equal(rpcGroup.isBlocking, true);
  assert.equal(rpcGroup.items[0].header, '确认');
  assert.equal(rpcGroup.items[0].options[0].description, '立即执行变更');

  const answer = buildQuestionAnswerRecord(rpcGroup, { values: { choice: ['执行'] } });
  assert.equal(answer.text, '执行');
  assert.deepEqual(buildCodexToolRequestUserInputResponse(rpcGroup, answer), {
    answers: { choice: { answers: ['执行'] } },
  });
});

test('upsertQuestionGroup preserves answered state against late replays', () => {
  const list = [];
  upsertQuestionGroup(list, {
    id: 'q-1',
    mode: 'request',
    status: 'pending',
    items: [{ id: 'choice', title: '确认？', options: ['是', '否'] }],
  });
  upsertQuestionGroup(list, {
    id: 'q-1',
    mode: 'request',
    status: 'answered',
    items: [{ id: 'choice', title: '确认？', options: ['是', '否'] }],
    answer: { text: '是', values: { choice: ['是'] }, answeredAt: '2026-12-26T14:25:00.000Z' },
  });
  // Late pending replay must NOT revert answered status
  upsertQuestionGroup(list, {
    id: 'q-1',
    mode: 'request',
    status: 'pending',
    items: [{ id: 'choice', title: '确认？', options: ['是', '否'] }],
  });
  assert.equal(list.length, 1);
  assert.equal(list[0].status, 'answered');
  assert.equal(list[0].answer.text, '是');
});

test('formatQuestionAnswerText handles single and multi question formatting', () => {
  const multi = normalizeQuestionGroup({
    id: 'm1',
    items: [
      { id: 'a', title: 'Q1', options: ['A1', 'A2'] },
      { id: 'b', title: 'Q2', options: ['B1', 'B2'] },
    ],
  });
  assert.equal(formatQuestionAnswerText(multi, { a: ['A1'], b: ['B2'] }), '1. A1\n2. B2');
  assert.equal(normalizeQuestionGroups([null, { id: 'bad', items: [] }]).length, 0);
});

test('codex transport defaults to app-server with default_mode_request_user_input enabled', () => {
  assert.equal(getCodexTransport({}), 'app-server');
  assert.equal(getCodexTransport({ ONE_UI_CODEX_TRANSPORT: 'exec' }), 'exec');
  assert.equal(getCodexTransport({ ONE_UI_CODEX_TRANSPORT: 'app-server' }), 'app-server');
  assert.equal(isDefaultModeRequestUserInputEnabled({}), true);
  assert.equal(isDefaultModeRequestUserInputEnabled({ ONE_UI_CODEX_DEFAULT_MODE_REQUEST_USER_INPUT: '0' }), false);
  assert.equal(isDefaultModeRequestUserInputEnabled({ ONE_UI_CODEX_DEFAULT_MODE_REQUEST_USER_INPUT: 'false' }), false);
});

test('normalizeMessage preserves valid assistant questions and strips invalid entries', () => {
  const msg = normalizeMessage({
    id: 'm1',
    role: 'assistant',
    content: 'hi',
    questions: [
      { id: 'g1', mode: 'async', items: [{ title: '继续吗？', options: ['继续', '取消'] }] },
      { id: 'invalid', items: [] },
    ],
  });
  assert.equal(msg.questions.length, 1);
  assert.equal(msg.questions[0].items[0].options[0].label, '继续');
  const userMsg = normalizeMessage({
    id: 'u1',
    role: 'user',
    content: 'ok',
    questions: [{ id: 'g1', items: [{ title: 'x', options: ['y'] }] }],
  });
  assert.equal(userMsg.questions, undefined);
});

test('stripDuplicateQuestionBlocks removes matching rawText without touching surrounding prose', () => {
  const raw = '是否应用示例配置？\n- 应用示例配置\n- 保留默认设置';
  const full = `这是示例配置。\n\n${raw}\n\n示例端口为 8443。`;
  const stripped = stripDuplicateQuestionBlocks(full, [{ id: 'g1', rawText: raw, items: [{ title: '是否应用示例配置？' }] }]);
  assert.equal(stripped, '这是示例配置。\n\n示例端口为 8443。');
});

test('run_store rebuilds snapshot questions', async () => {
  const runId = `test_q_${Date.now()}`;
  const p = runPaths(runId);
  try {
    await writeRunState(runId, {
      runId,
      backend: 'codex',
      sid: 's-test',
      status: 'running',
      statusLabel: '等待你选择回复…',
      lastSeq: 0,
    });
    await appendRunEventLine(runId, {
      type: 'question',
      seq: 1,
      question: {
        id: 'q1',
        mode: 'request',
        status: 'pending',
        items: [{ id: 'c1', title: '选一个', options: [{ label: '确认执行' }, { label: '取消' }] }],
      },
    });
    const rebuilt = await rebuildRunSnapshot(runId);
    assert.equal(rebuilt.snapshot.questions.length, 1);
    assert.equal(rebuilt.snapshot.questions[0].id, 'q1');
  } finally {
    await fs.rm(p.dir, { recursive: true, force: true }).catch(() => {});
  }
});
