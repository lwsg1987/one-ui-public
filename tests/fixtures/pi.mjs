#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';
import { createInterface } from 'node:readline';
const args = process.argv.slice(2);
const arg = (name) => args[args.indexOf(name) + 1];
const catalog = args.includes('--no-session');
fs.appendFileSync('/tmp/starts', catalog ? 'catalog\n' : 'chat\n');
const sessionId = catalog ? 'catalog' : arg('--session-id');
const sessionFile = catalog ? null : path.join(arg('--session-dir'), 'test.jsonl');
const previous = sessionFile && fs.existsSync(sessionFile) ? fs.readFileSync(sessionFile, 'utf8') : '';
const models = [
  { provider: 'fixture', id: 'plain', reasoning: false },
  { provider: 'fixture', id: 'think', reasoning: true },
];
let model = models[0];
let thinkingLevel = 'off';
let pendingDialog;
const emit = (event) => console.log(JSON.stringify(event));
function reply(text, usage, errorMessage) {
  emit({ type: 'message_start', message: { role: 'assistant' } });
  if (text) emit({ type: 'message_update', assistantMessageEvent: { type: 'text_delta', delta: text } });
  if (text || errorMessage) emit({
    type: 'message_end', message: {
      role: 'assistant', content: errorMessage || !text ? [] : [{ type: 'text', text }],
      usage, stopReason: errorMessage ? 'error' : 'stop', errorMessage,
    },
  });
}
for await (const line of createInterface({ input: process.stdin })) {
  const cmd = JSON.parse(line);
  const respond = (data) => emit({ type: 'response', id: cmd.id, success: true, data });
  switch (cmd.type) {
  case 'get_state':
    respond({ sessionId, sessionFile, model, thinkingLevel, messageCount: previous ? 1 : 0 });
    break;
  case 'get_available_models':
    respond({ models });
    break;
  case 'set_model':
    model = models.find(({ id }) => id === cmd.modelId);
    respond(model);
    break;
  case 'get_available_thinking_levels':
    respond({ levels: model.reasoning ? ['off', 'high'] : ['off'] });
    break;
  case 'set_thinking_level':
    thinkingLevel = cmd.level;
    respond();
    break;
  case 'prompt': {
    fs.appendFileSync('prompts', JSON.stringify({ text: cmd.message, previous, thinkingLevel }) + '\n');
    if (['select', 'confirm', 'input', 'editor'].includes(cmd.message)) {
      pendingDialog = cmd;
      emit({ type: 'extension_ui_request', id: 'dialog-' + cmd.message, method: cmd.message });
      break;
    }
    respond({ disposition: 'started' });
    if (cmd.message === 'stop') {
      emit({ type: 'message_start', message: { role: 'assistant' } });
      emit({ type: 'message_update', assistantMessageEvent: { type: 'text_delta', delta: 'before stop' } });
      break;
    }
    if (cmd.message === 'partial' || cmd.message === 'empty-error') {
      reply(cmd.message === 'partial' ? 'partial result' : '', null, 'Provider failed');
      emit({ type: 'agent_settled' });
      break;
    }
    if (cmd.message.includes('hold')) while (!fs.existsSync('/tmp/release')) await new Promise(r=>setTimeout(r,80));
    if (cmd.message === 'first') await new Promise(resolve => setTimeout(resolve, 1450));
    const usage = { input: 43, output: 5, cacheRead: 5, cacheWrite: 2 };
    if (cmd.message === 'first') reply('tool round', usage);
    reply('answer', usage);
    fs.appendFileSync(sessionFile, cmd.message + '\n');
    emit({ type: 'agent_settled' });
    break;
  }
  case 'extension_ui_response':
    if (cmd.id !== 'dialog-' + pendingDialog?.message || cmd.cancelled !== true ||
        'value' in cmd || 'confirmed' in cmd) process.exit(5);
    fs.appendFileSync('cancelled-dialogs', pendingDialog.message + '\n');
    emit({ type: 'response', id: pendingDialog.id, success: true, data: { disposition: 'handled' } });
    break;
  }
}
