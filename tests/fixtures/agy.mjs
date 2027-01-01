#!/usr/bin/env node
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { createInterface } from 'node:readline';
const args = process.argv.slice(2);
if (args[0] === 'models') {
  console.log('demo-model-1-high\tDemo Model 1 (High)\ndemo-model-1-low\tDemo Model 1 (Low)');
  process.exit(0);
}
if (args[0] === 'usage') process.exit(1);
if (args.includes('-p')) {
  assert.ok(args.includes('cli-old'));
  console.log(JSON.stringify({ event: 'result', result: { status: 'ok', response: 'legacy reply', conversation_id: 'cli-old' } }));
  process.exit(0);
}
const skipPermissions = process.env.ONE_UI_AGY_SKIP_PERMISSIONS === '1';
assert.deepEqual(args, skipPermissions
  ? ['acp', '--stdio', '--dangerously-skip-permissions']
  : ['acp', '--stdio']);
assert.ok(!process.env.GEMINI_API_KEY);
const write = message => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...message }) + '\n');
const reply = (id, result) => write({ id, result });
const update = (sessionId, update) => write({ method: 'session/update', params: { sessionId, update } });
const log = (method, fields = {}) => fs.appendFileSync('calls.jsonl', JSON.stringify({ method, pid: process.pid, ...fields }) + '\n');
const options = () => [
  { type: 'select', id: 'model', category: 'model', currentValue: 'default-model', options: [{ value: 'demo-model-1' }] },
  { type: 'select', id: 'thought_level', currentValue: 'high', options: [{ value: 'high' }, { value: 'low' }] },
  { type: 'select', id: 'mode', currentValue: 'accept-edits', options: [{ value: 'default' }] },
];
const configs = new Map();
const waiting = new Map();
let next = 0;
for await (const line of createInterface({ input: process.stdin })) {
  const { id, method, params, result } = JSON.parse(line);
  if (!method) {
    const current = waiting.get(id);
    assert.ok(current);
    waiting.delete(id);
    log('permission', result.outcome);
    if (current.ambiguous && result.outcome.outcome === 'cancelled') {
      reply(current.promptId, { stopReason: 'cancelled' });
    }
    if (result.outcome.outcome === 'selected') {
      update(current.sessionId, { sessionUpdate: 'tool_call_update', toolCallId: 'tool', status: 'completed' });
      update(current.sessionId, { sessionUpdate: 'agent_message_chunk',
        content: { type: 'text', text: result.outcome.optionId } });
      reply(current.promptId, { stopReason: 'end_turn', usage: { inputTokens: 10, outputTokens: 5 } });
    }
  } else if (method === 'initialize') {
    log(method);
    reply(id, { protocolVersion: 1, agentCapabilities: { loadSession: true, sessionCapabilities: { resume: {}, close: {} } } });
  } else if (method === 'session/new' || method === 'session/resume') {
    assert.equal(params.cwd, process.cwd());
    assert.deepEqual(params.mcpServers, []);
    const sessionId = params.sessionId || 'native-' + process.pid + '-' + ++next;
    log(method, { sessionId });
    const configOptions = options();
    configs.set(sessionId, configOptions);
    reply(id, { sessionId, configOptions });
  } else if (method === 'session/set_config_option') {
    log(method, { id: params.configId, value: params.value });
    const configOptions = configs.get(params.sessionId);
    configOptions.find(opt => opt.id === params.configId).currentValue = params.value;
    reply(id, { configOptions });
  } else if (method === 'session/prompt') {
    const { sessionId, prompt } = params;
    log(method, { sessionId, text: prompt[0].text });
    if (prompt[0].text === 'crash') process.exit(7);
    const config = configs.get(sessionId);
    assert.equal(config[0].currentValue, 'demo-model-1');
    assert.equal(config[1].currentValue, 'low');
    assert.equal(config[2].currentValue, skipPermissions ? 'accept-edits' : 'default');
    if (skipPermissions) {
      reply(id, { stopReason: 'end_turn' });
      continue;
    }
    update(sessionId, { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'streamed ' } });
    if (prompt[0].text.includes('hold') || prompt[0].text==='go') {
      const t = setInterval(()=>{
        if (prompt[0].text==='go' || fs.existsSync('/tmp/release')) {
          clearInterval(t); reply(id, { stopReason:'end_turn' });
        }
      },80);
      continue;
    }
    if (prompt[0].text === 'truncated') {
      reply(id, { stopReason: 'max_tokens' });
      continue;
    }
    update(sessionId, { sessionUpdate: 'tool_call', toolCallId: 'tool', status: 'pending',
      title: 'Run a test command', rawInput: { command: 'printf test API_KEY=example-fixture-value' } });
    const rpcId = 'approval-' + sessionId;
    const ambiguous = prompt[0].text === 'ambiguous';
    waiting.set(rpcId, { sessionId, promptId: id, ambiguous });
    write({ id: rpcId, method: 'session/request_permission', params: {
      sessionId, toolCall: { toolCallId: 'tool' },
      options: [
        { optionId: 'allow', name: 'Allow once', kind: 'allow_once' },
        { optionId: 'always', name: 'Always allow', kind: 'allow_always' },
        { optionId: ambiguous ? 'allow' : 'reject', name: 'Reject once', kind: 'reject_once' },
      ],
    } });
  } else if (method === 'session/cancel') {
    log(method, { sessionId: params.sessionId });
    const current = waiting.get('approval-' + params.sessionId);
    if (current && params.sessionId !== 'stuck') reply(current.promptId, { stopReason: 'cancelled' });
  } else if (method === 'session/close') {
    if (params.sessionId === 'stuck') continue;
    configs.delete(params.sessionId);
    reply(id, {});
  } else assert.fail(method);
}
