import net from 'node:net';
import { agyAcpSocketPath, readJsonLines, writeJsonLine } from '../agy_acp_wire.mjs';
import { cleanExecutionError, maskExecutionCredentials } from '../redaction.mjs';
import { buildQuestionAnswerRecord } from '../questions.mjs';
import { appendAttachmentNotes, RunnerError } from './common.mjs';

export function getAgyTransport(session = {}) {
  if (session.agyTransport === 'acp') return 'acp';
  if (session.cliSessionId || session.agyTransport === 'cli') return 'cli';
  const transport = (process.env.ONE_UI_AGY_TRANSPORT || 'cli').trim().toLowerCase();
  if (transport !== 'cli' && transport !== 'acp') {
    throw new RunnerError(503, 'AGY_TRANSPORT_INVALID', 'ONE_UI_AGY_TRANSPORT 仅支持 cli 或 acp');
  }
  return transport;
}

export function checkAgyAcpBridge() {
  return new Promise((resolve, reject) => {
    const socket = net.createConnection(agyAcpSocketPath());
    let ready = false;
    socket.setTimeout(1500, () => socket.destroy());
    socket.on('error', () => socket.destroy());
    socket.once('close', () => {
      if (!ready) reject(new RunnerError(503, 'AGY_ACP_UNAVAILABLE', '无法连接 oneUI 的 AGY ACP 桥接进程'));
    });
    readJsonLines(socket, (message) => {
      if (message.type === 'ready') {
        ready = true;
        resolve();
      }
      socket.destroy();
    }, () => socket.destroy());
    socket.once('connect', () => writeJsonLine(socket, { type: 'health' }));
  });
}

function toolDescription(tool) {
  const input = tool?.rawInput;
  const command = input?.command ?? input?.cmd ?? input?.CommandLine;
  const locations = (Array.isArray(tool?.locations) ? tool.locations : [])
    .map((item) => item?.path).filter((value) => typeof value === 'string').slice(0, 3);
  const details = [typeof command === 'string' ? command : '', ...locations].filter(Boolean);
  if (!details.length) return '';
  const text = details.join('\n').replace(/\r\n/g, '\n')
    .replace(/[\u0000-\u0008\u000b-\u001f\u007f\u202a-\u202e\u2066-\u2069]/g, '�');
  const masked = maskExecutionCredentials(text);
  return masked.length <= 3400 ? masked : masked.slice(0, 3400) + '\n…（操作详情已截断）';
}

function permissionGroup(message, steps) {
  const options = message.options.map((option, index) => {
    const label = option.kind === 'allow_once' ? '仅允许本次' : '拒绝本次';
    return {
      label: message.options.length === 2 ? label : `${label} · ${index + 1}`,
      description: typeof option.name === 'string' ? cleanExecutionError(option.name) : '',
      optionId: option.optionId,
    };
  });
  // Permission requests can contain just a toolCallId. Use the earlier tool event for context.
  const prior = steps.find(step => step.key === `agy-acp:${message.tool?.toolCallId}`);
  const title = cleanExecutionError(message.tool?.title || prior?.title || '工具调用');
  const detail = toolDescription(message.tool) || prior?.detail;
  const group = {
    id: message.key,
    source: 'agy.acp.permission',
    mode: 'request',
    status: 'pending',
    isBlocking: true,
    items: [{
      id: 'permission', header: 'AGY 工具审批', title: detail ? `${title}\n${detail}` : title,
      allowFreeText: false, recommendedIndex: options.findIndex((option) => option.label.startsWith('拒绝')),
      options: options.map(({ label, description }) => ({ label, description })),
    }],
  };
  return { group, options };
}

function applyUpdate(run, update) {
  const type = update?.sessionUpdate;
  if (type === 'agent_message_chunk' && update.content?.type === 'text' && typeof update.content.text === 'string') {
    run.appendDelta(update.content.text);
  } else if (type === 'agent_thought_chunk') {
    run.setStatus('AGY 正在思考…');
  } else if (type === 'tool_call' || type === 'tool_call_update') {
    const key = `agy-acp:${update.toolCallId}`;
    const previous = run.steps.find((step) => step.key === key);
    const title = cleanExecutionError(update.title || previous?.title || 'AGY 工具');
    const output = (Array.isArray(update.content) ? update.content : [])
      .filter((entry) => entry?.type === 'content' && entry.content?.type === 'text')
      .map((entry) => entry.content.text).join('\n').slice(0, 600);
    const detail = [toolDescription(update), output && cleanExecutionError(output)].filter(Boolean).join('\n') || previous?.detail;
    const status = update.status === 'completed' ? 'done' : update.status === 'failed'
      ? 'error' : update.status ? 'running' : previous?.status || 'running';
    run.addStep({ key, kind: 'tool', title, detail, status });
    run.setStatus(status === 'running' ? title : 'AGY 正在思考…');
  }
}

export async function runAgyAcpTurn(context, { onFinalize }) {
  const { run, turn, session, cwd, attachments, text, agySelection, bindCliSessionId } = context;
  if (run.cancelled || run.done) {
    await onFinalize(0);
    return { accepted: true, sessionId: session.id, backend: 'agy' };
  }

  const pending = new Map();
  const socket = net.createConnection(agyAcpSocketPath());
  let cancellationTimer;
  let receivedTerminal = false;
  let sentPrompt = false;
  let cancelRequested = false;
  const unconfirmed = () => {
    if (!run.cancelled) return;
    run.cancelled = false;
    turn.error ||= 'AGY ACP 未确认取消，当前任务可能仍在执行';
  };
  const send = (message) => {
    if (writeJsonLine(socket, message)) return true;
    turn.error ||= '无法写入 AGY ACP 桥接通道';
    socket.destroy();
    return false;
  };

  run.setStopHandler(() => {
    if (!sentPrompt) return socket.destroy();
    if (cancellationTimer) return;
    cancelRequested = true;
    send({ type: 'cancel' });
    cancellationTimer = setTimeout(() => socket.destroy(), 4200);
    cancellationTimer.unref();
  });
  run.setControlHandler((cmd) => {
    const current = pending.get(cmd.questionId);
    if (Object.keys(cmd.values || {}).some(key => key !== 'permission')) return false;
    const values = cmd.values?.permission;
    if (values !== undefined && (!Array.isArray(values) || values.length !== 1)) return false;
    const label = values?.[0] ?? cmd.text;
    if (cmd.text && label !== cmd.text) return false;
    const option = current?.options.find((entry) => entry.label === label);
    if (cmd.action !== 'respond_request' || !option) return false;
    // A caller may time out while the bridge is still answering the first
    // request. Let the same decision wait for that acknowledgement.
    if (current.response) return current.selected === option ? current.response : false;
    current.selected = option;
    const response = Promise.withResolvers();
    current.finish = response.resolve;
    current.response = response.promise;
    if (!send({ type: 'permission', key: current.group.id, optionId: option.optionId })) response.resolve(false);
    return current.response;
  });

  socket.on('error', () => socket.destroy());
  socket.once('close', () => {
    clearTimeout(cancellationTimer);
    if (!receivedTerminal && cancelRequested) unconfirmed();
    if (!receivedTerminal && !run.cancelled && !run.error) {
      turn.error ||= sentPrompt
        ? 'AGY ACP 桥接已断开，当前任务未确认完成'
        : '无法连接 oneUI 的 AGY ACP 桥接进程';
    }
    void finish().catch(() => run.finish({ error: 'AGY ACP 结束状态保存失败' }));
  });
  socket.setTimeout(3000, () => socket.destroy());
  socket.once('connect', () => {
    socket.setTimeout(0);
    if (run.stopping) return socket.destroy();
    run.setStatus('AGY 正在启动会话…');
    sentPrompt = send({
      type: 'prompt', cwd, sessionId: session.cliSessionId || '',
      model: agySelection?.model || context.model || '',
      modelArg: agySelection?.modelArg || context.model || '',
      effort: agySelection?.effort || context.effort || '',
      effortArg: agySelection?.effortArg || '',
      text: appendAttachmentNotes(text, attachments),
    });
  });
  readJsonLines(socket, (message) => {
    if (receivedTerminal || run.done) return;
    if (message.type === 'session') {
      bindCliSessionId(message.id);
      run.setStatus('AGY 正在思考…');
    } else if (message.type === 'update') {
      applyUpdate(run, message.update);
    } else if (message.type === 'permission' && !run.stopping) {
      if (!Array.isArray(message.options) || !message.options.length ||
          !message.key || pending.has(message.key)) {
        run.stopWithError('AGY ACP 审批请求格式错误');
        return;
      }
      const entry = permissionGroup(message, run.steps);
      if (!run.addQuestion(entry.group)) {
        run.stopWithError('本轮 AGY 工具审批数量超过上限');
        return;
      }
      pending.set(message.key, entry);
    } else if (message.type === 'permission_result') {
      const entry = pending.get(message.key);
      if (!entry?.finish) return;
      if (message.ok === true) {
        const label = entry.selected.label;
        run.addQuestion({
          ...entry.group, status: 'answered',
          answer: buildQuestionAnswerRecord(entry.group, { text: label, values: { permission: [label] } }),
        });
        pending.delete(message.key);
      }
      const finish = entry.finish;
      entry.finish = null;
      entry.response = null;
      finish(message.ok === true);
    } else if (message.type === 'done' || message.type === 'error') {
      receivedTerminal = true;
      turn.completed = message.type === 'done';
      if (turn.completed && message.usage) turn.usage = { ...message.usage, usage_scope: 'turn' };
      if (message.type === 'error') {
        turn.error = String(message.message || 'AGY ACP 执行失败');
        if (cancelRequested) unconfirmed();
      } else if (message.stopReason === 'cancelled') {
        if (!run.error) run.cancelled = true;
      } else if (message.stopReason !== 'end_turn') {
        const reasons = {
          max_tokens: 'AGY 达到输出长度上限',
          max_turn_requests: 'AGY 达到本轮请求次数上限',
          refusal: 'AGY 拒绝了请求',
        };
        turn.error = Object.hasOwn(reasons, message.stopReason)
          ? reasons[message.stopReason] : 'AGY ACP 返回了未知的结束状态';
      }
      socket.end();
    }
  }, () => socket.destroy());

  async function finish() {
    for (const { group, finish } of pending.values()) {
      run.addQuestion({ ...group, status: 'expired' });
      finish?.(false);
    }
    run.setStopHandler(null);
    run.setControlHandler(null);
    await onFinalize(turn.error ? 1 : 0);
  }
  return { accepted: true, sessionId: session.id, backend: 'agy' };
}

export function bindAgySession(stored, { session, cliSessionId }) {
  if (!cliSessionId) return;
  stored.cliSessionId = cliSessionId;
  if (getAgyTransport(session) === 'acp') stored.agyTransport = 'acp';
}
