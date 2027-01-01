import { codexWebSearchMode } from './codex_provider.mjs';
import { CodexRpc } from './codex_rpc.mjs';
import { appendAttachmentNotes, sanitizeCliToken } from './common.mjs';
import {
  buildAsyncQuestionGroupFromCodexItem,
  hasSecretQuestion,
  buildCodexToolRequestUserInputResponse,
  buildQuestionAnswerRecord,
  buildRequestQuestionGroupFromCodexRpc,
} from '../questions.mjs';

export function getCodexTransport(env = process.env) {
  const raw = String(env.ONE_UI_CODEX_TRANSPORT || 'app-server').trim().toLowerCase();
  return raw === 'exec' ? 'exec' : 'app-server';
}

export function isDefaultModeRequestUserInputEnabled(env = process.env) {
  const raw = String(env.ONE_UI_CODEX_DEFAULT_MODE_REQUEST_USER_INPUT ?? '1').trim().toLowerCase();
  return raw !== '0' && raw !== 'false' && raw !== 'off' && raw !== 'no';
}

function readUsageFromTokenUpdated(params) {
  const last = params?.tokenUsage?.last;
  if (!last || typeof last !== 'object') return null;
  const pick = (a, b) => {
    const na = Number(last[a]);
    if (Number.isFinite(na) && na >= 0) return na;
    const nb = Number(last[b]);
    if (Number.isFinite(nb) && nb >= 0) return nb;
    return undefined;
  };
  const input = pick('inputTokens', 'input_tokens');
  const cached = pick('cachedInputTokens', 'cached_input_tokens');
  const cacheWrite = pick('cacheWriteInputTokens', 'cache_write_input_tokens');
  const output = pick('outputTokens', 'output_tokens');
  const reasoning = pick('reasoningOutputTokens', 'reasoning_output_tokens');
  const total = pick('totalTokens', 'total_tokens');
  if (input === undefined && output === undefined && total === undefined) return null;
  return {
    input_tokens: input ?? 0,
    cached_input_tokens: cached ?? 0,
    cache_write_input_tokens: cacheWrite ?? 0,
    output_tokens: output ?? 0,
    reasoning_output_tokens: reasoning ?? 0,
    total_tokens: total ?? ((input ?? 0) + (output ?? 0)),
  };
}

function mapAppServerItemToLegacy(item) {
  if (!item || typeof item !== 'object') return null;
  if (item.type === 'commandExecution') {
    const cmd = Array.isArray(item.command) ? item.command.join(' ') : String(item.command || '');
    return {
      id: item.id,
      type: 'command_execution',
      command: cmd,
      aggregated_output: item.aggregatedOutput || '',
      exit_code: item.exitCode,
    };
  }
  if (item.type === 'mcpToolCall') {
    return {
      id: item.id,
      type: 'mcp_tool_call',
      server: item.server || '',
      tool: item.tool || item.name || 'tool',
      arguments: item.arguments,
      result: item.result ?? item.error ?? undefined,
    };
  }
  if (item.type === 'fileChange') {
    const changes = Array.isArray(item.changes)
      ? item.changes.map((c) => ({ path: c?.path || '' }))
      : [];
    return {
      id: item.id,
      type: 'file_change',
      changes,
    };
  }
  return null;
}

function buildInputItems(text, attachments = []) {
  const imageAtts = attachments.filter((a) => a.is_image && a.path);
  const otherAtts = attachments.filter((a) => !a.is_image);
  const fullPrompt = appendAttachmentNotes(text, otherAtts);
  const input = [{ type: 'text', text: fullPrompt }];
  for (const img of imageAtts) {
    input.push({ type: 'localImage', path: img.path });
  }
  return input;
}

export function createAppServerRunner({
  formatToolStep,
  addCodexLastTokenUsage,
  finalizeCodexTurnUsage,
  loadCodexEnvExtras,
  readProfileModelConfig,
  splitCodexModel,
  isFork,
}) {
  return async function runCodexAppServerTurn(context, { bin, onCliSpawned, onFinalize }) {
    const {
      session, text, attachments = [], model, effort, cwd, run, turn, bindCliSessionId,
    } = context;
    const codexFork = isFork(session);
    const shared = Boolean(run.codexServer);
    const rawModel = model || session.model ? sanitizeCliToken(model || session.model, '') : '';
    const { provider, model: modelSlug } = splitCodexModel(rawModel);
    const hasThread = Boolean(session.cliSessionId);
    const useDefaultModeRequestUserInput = isDefaultModeRequestUserInputEnabled();

    run.statusLabel = codexFork ? 'Codex 正在创建跨服务商分支…' : 'Codex 正在启动…';

    if (run.cancelled || run.done) {
      await onFinalize(0, null, null, '');
      return { accepted: true, sessionId: session.id, backend: 'codex' };
    }

    let rpc;
    if (shared) {
      try {
        // A replacement CLI may still be initializing for another session.
        // Cancelling this waiter must not cancel that shared initialization.
        const cancelled = new Promise(resolve => run.setStopHandler(() => resolve(null)));
        rpc = await Promise.race([run.codexServer.open(), cancelled]);
        if (!rpc) {
          await onFinalize(0);
          return { accepted: true, sessionId: session.id, backend: 'codex' };
        }
      } catch (err) {
        turn.error = err.message || 'Codex 常驻服务不可用';
        await onFinalize(1);
        return { accepted: true, sessionId: session.id, backend: 'codex' };
      } finally {
        run.setStopHandler(null);
      }
    } else {
      rpc = new CodexRpc(bin, cwd, await loadCodexEnvExtras(), useDefaultModeRequestUserInput);
      run.proc = rpc.proc;
      run.procPid = rpc.proc.pid || null;
      if (run.procPid) {
        try { onCliSpawned?.(run.procPid); } catch {}
      }
    }
    run.setStatus(run.statusLabel);

    const channel = { queue: [], bytes: 0 };
    let stopTimer;
    let activeThreadId = session.cliSessionId || '';
    let activeTurnId = '';
    let interruptSent = false;
    let turnResolved = false;
    let closeSent = false;
    let lastTextItemId = '';
    const itemTexts = new Map();
    const completedTextItemIds = new Set();
    const pendingUserRequests = new Map(); // questionId -> { rpcId, group }

    const writeJson = obj => !closeSent && rpc.write(obj);
    const rpcRequest = (method, params, timeout) => rpc.request(method, params, timeout, channel);

    const sendInterrupt = () => {
      if (interruptSent || !activeThreadId || !activeTurnId || turnResolved) return;
      interruptSent = true;
      writeJson({
        id: rpc.nextId++,
        method: 'turn/interrupt',
        params: { threadId: activeThreadId, turnId: activeTurnId },
      });
    };

    const closeTransport = () => {
      if (closeSent) return;
      closeSent = true;
      if (shared) void finishOnce(0, null, null);
      else rpc.shutdown();
    };

    const updateItemText = (itemId, text, complete = false) => {
      if (run.done || run.stopping || completedTextItemIds.has(itemId)) return;
      const previous = itemTexts.get(itemId);
      if (!complete && previous !== undefined && lastTextItemId === itemId) {
        itemTexts.set(itemId, previous + text);
        run.appendDelta(text);
        return;
      }
      const next = complete ? text : (previous || '') + text;
      if (complete) completedTextItemIds.add(itemId);
      if (next === previous || (!next && previous === undefined)) return;
      itemTexts.set(itemId, next);
      if (previous === undefined) {
        run.appendDelta((run.text ? '\n\n' : '') + next);
        lastTextItemId = itemId;
      } else if (lastTextItemId === itemId && next.startsWith(previous)) {
        run.appendDelta(next.slice(previous.length));
      } else {
        run.replaceText([...itemTexts.values()].filter(Boolean).join('\n\n'));
      }
    };

    const handleServerRequest = (msg) => {
      if (msg.method === 'item/tool/requestUserInput') {
        const group = buildRequestQuestionGroupFromCodexRpc(msg);
        if (!group) {
          writeJson({ id: msg.id, result: { answers: {} } });
          return;
        }
        const existing = run.questions.find(question => question.id === group.id);
        if (pendingUserRequests.has(group.id) || existing?.mode === 'request' || !run.addQuestion(group)) {
          if (!writeJson({ id: msg.id, error: { code: -32000, message: 'Question is duplicate or cannot be displayed' } })) {
            run.stopWithError('无法拒绝 Codex 提问');
          }
          return;
        }
        pendingUserRequests.set(group.id, { rpcId: msg.id, group });
        run.setStatus('等待你选择回复…');
        return;
      }
      // For any unexpected approval/elicitation request in unattended mode, decline cleanly instead of hanging forever.
      if (String(msg.method || '').endsWith('requestApproval')) {
        writeJson({ id: msg.id, result: { decision: 'decline' } });
        return;
      }
      writeJson({
        id: msg.id,
        error: { code: -32601, message: `Unsupported server request: ${msg.method}` },
      });
    };

    const handleNotification = (method, params) => {
      const p = params || {};
      if (p.threadId && activeThreadId && p.threadId !== activeThreadId) return;

      if (method === 'item/agentMessage/delta') {
        const itemId = String(p.itemId || 'delta');
        const delta = String(p.delta || '');
        if (!delta) return;
        updateItemText(itemId, delta);
        return;
      }

      if (method === 'item/started' && p.item && typeof p.item === 'object') {
        if (p.item.type === 'reasoning') {
          run.setStatus('Codex 正在思考…');
          return;
        }
        const mapped = mapAppServerItemToLegacy(p.item);
        if (mapped) {
          const update = formatToolStep({ type: 'item.started', item: mapped });
          if (update?.step) run.addStep(update.step);
          if (update?.statusLabel) run.setStatus(update.statusLabel);
        }
        return;
      }

      if (method === 'item/completed' && p.item && typeof p.item === 'object') {
        const item = p.item;
        if (item.type === 'agentMessage') {
          const itemId = String(item.id || `msg-${Date.now()}`);
          const hasQuestions = Array.isArray(item.questions) && item.questions.length > 0;
          if (hasQuestions) {
            const qGroup = buildAsyncQuestionGroupFromCodexItem(item, {
              turnId: String(p.turnId || activeTurnId || ''),
            });
            if (qGroup) run.addQuestion(qGroup);
          }
          if (typeof item.text === 'string') updateItemText(itemId, item.text, true);
          return;
        }
        const mapped = mapAppServerItemToLegacy(item);
        if (mapped) {
          const update = formatToolStep({ type: 'item.completed', item: mapped });
          if (update?.step) run.addStep(update.step);
          if (update?.statusLabel) run.setStatus(update.statusLabel);
        }
        return;
      }

      if (method === 'thread/tokenUsage/updated') {
        const last = readUsageFromTokenUpdated(p);
        if (last) addCodexLastTokenUsage(turn.tokens, last);
        return;
      }

      if (method === 'serverRequest/resolved') {
        const resolvedId = p.requestId;
        for (const [qId, rec] of pendingUserRequests.entries()) {
          if (rec.rpcId === resolvedId) {
            pendingUserRequests.delete(qId);
            run.addQuestion({ ...rec.group, status: 'expired' });
            break;
          }
        }
        return;
      }

      if (method === 'error') {
        const errMsg = p.error?.message || p.message;
        if (errMsg && !p.willRetry) {
          turn.error = String(errMsg);
        }
        return;
      }

      if (method === 'turn/completed') {
        if (p.turn?.id && activeTurnId && p.turn.id !== activeTurnId) return;
        turnResolved = true;
        const st = String(p.turn?.status || '');
        if (st === 'completed') {
          turn.completed = true;
        } else if (st === 'interrupted') {
          // A timeout or an output limit can also trigger turn/interrupt.
          run.cancelled = !run.error && !run.timedOut;
        } else if (st === 'failed') {
          turn.error = String(p.turn?.error?.message || p.turn?.error || turn.error || 'Codex 执行失败');
        }
        turn.usage = finalizeCodexTurnUsage(turn.tokens) || turn.usage;
        closeTransport();
      }
    };

    channel.receive = msg => {
      if (closeSent) return;
      if (Object.hasOwn(msg, 'id') && Object.hasOwn(msg, 'method')) {
        try {
          handleServerRequest(msg);
        } catch (err) {
          console.warn('[one-ui] codex app-server request handler warning:', err?.message || err);
        }
        return;
      }

      if (Object.hasOwn(msg, 'method')) {
        try {
          handleNotification(msg.method, msg.params);
        } catch (err) {
          console.warn('[one-ui] codex app-server notification warning:', err?.message || err);
        }
      }
    };

    // Wire live bidirectional control channel (stop / respond_request / steer)
    const steering = new Set();
    const inFlight = new Set();
    const control = async (cmd) => {
      if (!cmd || turnResolved || closeSent) return false;
      const questionId = String(cmd.questionId || '').trim();
      if (cmd.action === 'respond_request') {
        const entry = pendingUserRequests.get(questionId);
        if (!entry || entry.sending || !rpc.proc.stdin.writable) return false;
        const answer = buildQuestionAnswerRecord(entry.group, cmd);
        if (!answer.text && !Object.keys(answer.values).length) return false;
        const result = buildCodexToolRequestUserInputResponse(entry.group, answer);
        // A server-initiated RPC has no second response. Wait for successful pipe write.
        entry.sending = true;
        const written = await new Promise(resolve => {
          const timer = setTimeout(() => resolve(false), 3000);
          const done = err => {
            clearTimeout(timer);
            resolve(!err);
          };
          if (!rpc.write({ id: entry.rpcId, result }, done)) done(true);
        });
        entry.sending = false;
        if (!written) return false;
        if (pendingUserRequests.get(questionId) === entry) pendingUserRequests.delete(questionId);
        run.addQuestion({ ...entry.group, status: 'answered', answer });
        if (!turnResolved) run.setStatus('已提交回答，Codex 正在继续…');
        return true;
      }
      if (cmd.action !== 'steer' || !activeThreadId || !activeTurnId) return false;
      const text = String(cmd.text || '').trim();
      const attachments = Array.isArray(cmd.attachments) ? cmd.attachments : [];
      if (!text && !attachments.length) return false;
      const group = questionId && run.questions.find(g => g.id === questionId);
      if (questionId && (!group || group.mode !== 'async' || group.status !== 'pending' ||
          hasSecretQuestion(group) || steering.has(questionId) ||
          (group.turnId && group.turnId !== activeTurnId))) return false;
      if (group) steering.add(questionId);
      try {
        await rpcRequest('turn/steer', {
          threadId: activeThreadId,
          expectedTurnId: activeTurnId,
          input: buildInputItems(text, attachments),
        }, 10_000);
        if (group) run.addQuestion({
          ...group, status: 'answered', answer: buildQuestionAnswerRecord(group, { ...cmd, text: cmd.answerText ?? text }),
        });
        if (!turnResolved) run.setStatus(group ? '已收到选择，Codex 正在继续…' : '已发送插话指令…');
        return true;
      } finally {
        if (group) steering.delete(questionId);
      }
    };
    run.setControlHandler(cmd => {
      const operation = control(cmd);
      inFlight.add(operation);
      return operation.finally(() => inFlight.delete(operation));
    });

    let finalized = false;
    const finishOnce = async (code, signal, spawnErr) => {
      if (finalized) return;
      finalized = closeSent = true;
      clearTimeout(stopTimer);
      run.setStopHandler(null);
      run.setControlHandler(null);
      rpc.release(channel);
      // A steer ack and turn/completed can share one pipe read. Let the
      // accepted control commit its question before snapshotting the answer.
      if (inFlight.size) await Promise.allSettled(inFlight);
      for (const [, entry] of pendingUserRequests) {
        run.addQuestion({ ...entry.group, status: 'expired' });
      }
      pendingUserRequests.clear();
      await onFinalize(code, signal, spawnErr, activeThreadId, rpc.stderr);
    };
    channel.exit = (code, signal, err) => {
      if (shared && !turnResolved) {
        if (run.cancelled && (channel.starting || activeTurnId)) run.cancelled = false;
        turn.error ||= 'Codex 常驻服务断开，任务未自动重发';
      }
      void finishOnce(code, signal, err);
    };
    channel.overflow = () => run.stopWithError('Codex 单条事件超过 4MB 限制');
    channel.fail = (reason, retire = true) => {
      turn.error = reason;
      if (retire) rpc.retire();
      closeTransport();
    };

    run.setStopHandler(() => {
      if (finalized) return;
      sendInterrupt();
      if (!shared) {
        run.setStopHandler(null);
        return run.terminateGroup();
      }
      if (stopTimer || turnResolved) return;
      stopTimer = setTimeout(() => {
        if (channel.starting || activeTurnId) {
          run.cancelled = false;
          channel.fail('Codex 未确认中断，任务可能仍在运行，待其他会话结束后回收服务');
        } else {
          rpc.retire();
          closeTransport();
        }
      }, 4000);
      stopTimer.unref();
    });

    try {
      const releasing = hasThread && rpc.releasing.get(session.cliSessionId);
      if (releasing) await releasing;
      if (closeSent) return { accepted: true, sessionId: session.id, backend: 'codex' };
      rpc.attach(channel, session.cliSessionId || '');
      const [profileModel] = await Promise.all([
        provider ? readProfileModelConfig?.(provider, modelSlug) : null,
        rpc.ready,
      ]);
      if (closeSent || run.stopping || run.cancelled || run.done) {
        closeTransport();
        return { accepted: true, sessionId: session.id, backend: 'codex' };
      }
      const commonThreadParams = {
        cwd,
        approvalPolicy: 'never',
        sandbox: 'danger-full-access',
        ...(profileModel || (session.codexInheritRoute ? {} : {
          config: { web_search: codexWebSearchMode(provider) },
        })),
      };
      if (provider) commonThreadParams.modelProvider = provider;
      if (modelSlug) commonThreadParams.model = modelSlug;

      let threadRes;
      if (hasThread && codexFork) {
        threadRes = await rpcRequest('thread/fork', {
          threadId: sanitizeCliToken(session.cliSessionId),
          ...(shared ? { excludeTurns: true } : {}),
          ...commonThreadParams,
        });
      } else if (hasThread) {
        threadRes = await rpcRequest('thread/resume', {
          threadId: sanitizeCliToken(session.cliSessionId),
          ...(shared ? { excludeTurns: true } : {}),
          ...commonThreadParams,
        });
      } else {
        threadRes = await rpcRequest('thread/start', {
          ephemeral: false,
          ...commonThreadParams,
        });
      }

      if (closeSent) return { accepted: true, sessionId: session.id, backend: 'codex' };
      const threadId = String(threadRes?.thread?.id || '').trim();
      if (!threadId) {
        throw new Error('Codex app-server 未返回有效的 threadId');
      }
      if (shared && hasThread && (codexFork ? threadId === session.cliSessionId : threadId !== session.cliSessionId)) {
        rpc.retire();
        throw new Error('Codex 返回了不匹配的线程');
      }
      rpc.bind(channel, threadId);
      channel.subscribed = true;
      activeThreadId = threadId;
      turn.modelProvider = String(threadRes?.modelProvider || threadRes?.thread?.modelProvider || '');
      bindCliSessionId(threadId);

      if (closeSent || run.stopping || run.cancelled || run.done) {
        closeTransport();
        return { accepted: true, sessionId: session.id, backend: 'codex' };
      }

      const turnParams = {
        threadId: activeThreadId,
        input: buildInputItems(text, attachments),
        ...(session.codexInheritRoute ? {} : {
          effort: sanitizeCliToken(
            effort || session.effort || profileModel?.config.model_reasoning_effort || 'high', 'high',
          ),
        }),
      };
      if (modelSlug) turnParams.model = modelSlug;

      channel.starting = true;
      const turnRes = await rpcRequest('turn/start', turnParams);
      if (closeSent) return { accepted: true, sessionId: session.id, backend: 'codex' };
      channel.starting = false;
      activeTurnId = String(turnRes?.turn?.id || '').trim();
      if (shared) {
        if (!activeTurnId) {
          rpc.retire();
          throw new Error('Codex 缺少 turnId');
        }
        channel.turnId = activeTurnId;
        for (const { msg, oversized } of channel.queue.splice(0)) rpc.deliver(channel, msg, oversized);
        if (run.stopping) sendInterrupt();
      }
      if (!closeSent && !run.stopping && !pendingUserRequests.size) run.setStatus(codexFork ? 'Codex 正在执行新分支…' : 'Codex 正在执行…');
    } catch (err) {
      if (!run.cancelled && !turn.error) {
        turn.error = err?.message || 'Codex app-server 启动失败';
      }
      closeTransport();
      if (!shared && !finalized) run.terminateGroup();
    }

    return { accepted: true, sessionId: session.id, backend: 'codex' };
  };
}
