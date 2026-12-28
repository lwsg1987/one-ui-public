import fs from 'node:fs/promises';
import http from 'node:http';
import { randomUUID } from 'node:crypto';
import { createInterface } from 'node:readline';
import { RunnerError } from './common.mjs';
import { prepareDelivery, receiveFiles } from './opencode_files.mjs';
import { formatGenericToolStep } from './tools.mjs';

const OPENCODE_TOOL_NAMES = {
  bash: 'run_command',
  read: 'read_file',
  edit: 'edit_file',
  write: 'write_file',
  patch: 'patch',
  apply_patch: 'patch',
  grep: 'grep_search',
  glob: 'find_by_name',
  list: 'list_dir',
  webfetch: 'read_url_content',
  websearch: 'web_search',
  task: 'invoke_subagent',
  todowrite: 'update_steps',
};

function formatOpenCodeToolStep(data) {
  if (!data || typeof data !== 'object' || !data.tool) return null;
  const rawTool = String(data.tool).trim();
  const mappedName = OPENCODE_TOOL_NAMES[rawTool.toLowerCase()] || rawTool;
  const input = data.input && typeof data.input === 'object' ? { ...data.input } : {};
  if (input.filePath && !input.path) input.path = input.filePath;
  if (input.description && !input.toolSummary) input.toolSummary = input.description;
  if (!input.command && !input.path && !input.url && !input.pattern && !input.query && data.title) {
    if (mappedName === 'run_command') input.command = data.title;
    else if (['read_file', 'edit_file', 'write_file', 'list_dir', 'find_by_name'].includes(mappedName)) input.path = data.title;
    else if (mappedName === 'read_url_content') input.url = data.title;
  }
  const status = String(data.status || '').toLowerCase();
  const finished = status === 'completed' || status === 'error';
  const rawOutput = typeof data.output === 'string' ? data.output : '';
  const output = Number.isInteger(data.exit)
    ? `Command exited with code ${data.exit}${rawOutput ? `\nCommand output:\n${rawOutput}` : ''}`
    : rawOutput;
  const step = formatGenericToolStep(mappedName, input, {
    key: data.key ? `oc:${data.key}` : undefined,
    state: finished ? 'DONE' : 'RUNNING',
    output,
    durationSeconds: Number.isFinite(Number(data.durationMs)) ? Number(data.durationMs) / 1000 : undefined,
  });
  if (status === 'error') step.status = 'error';
  if (!step.detail && data.title) step.detail = String(data.title).slice(0, 300);
  return step;
}

const metadata = { id: 'opencode', label: 'OpenCode', transport: 'http' };
const port = Number(process.env.ONE_UI_OPENCODE_PORT || 14097);
const tokenFile = process.env.ONE_UI_OPENCODE_TOKEN_FILE || '/run/opencode-bridge/http.token';
const validSession = /^ses_[a-zA-Z0-9_-]{1,100}$/;
const unavailable = () => new RunnerError(503, 'OPENCODE_UNAVAILABLE', 'OpenCode 中间件不可用，请检查本机服务');
const errors = {
  400: 'OpenCode 参数无效，请刷新模型后重试', 401: 'OpenCode 中间件认证失败',
  404: 'OpenCode 会话不存在，请新建对话', 409: 'OpenCode 会话正在运行',
  413: 'OpenCode 消息过长', 429: 'OpenCode 并发任务已达上限',
};

const reasons = {
  session_missing: '原会话无法恢复，请新建会话',
  upstream_400: '供应商拒绝了请求参数（400），请检查模型和推理档位',
  upstream_401: '供应商认证失败（401），请检查凭据',
  upstream_403: '供应商拒绝访问（403），请检查模型权限',
  upstream_402: '供应商要求付费（402），请检查余额',
  upstream_404: '供应商未找到接口或模型（404）',
  upstream_429: '供应商限流或额度不足（429），本轮未重试',
  upstream_timeout: '供应商响应超时，本轮未重试',
  upstream_interrupted: '供应商连接中断，已阻止自动重试',
  incomplete_stream: '响应不完整，已停止自动续发，请核对已有回复',
  empty_response: '没有返回可见正文，请检查模型兼容性或推理档位',
  model_mismatch: '模型与请求不符，已阻止后续调用',
  deadline: '本轮超过时限，已请求中止',
  cancelled: '本轮已取消',
};
function recordUsage(turn, data) {
  const t = data?.tokens;
  const count = data?.modelCalls;
  if (!Number.isSafeInteger(count) && !Number.isFinite(t?.input)) return;
  const amount = (n) => Number.isSafeInteger(n) && n >= 0 ? n : 0;
  const known = [t?.input, t?.output, t?.reasoning, t?.cache?.read, t?.cache?.write].some(v => amount(v) > 0);
  turn.usage = { usage_scope: 'turn', modelCalls: Number.isSafeInteger(count) ? amount(count) : undefined,
    usageKnown: known, ...(known && { input_tokens: amount(t.input), output_tokens: amount(t.output),
      reasoning_tokens: amount(t.reasoning), cache_read_tokens: amount(t.cache?.read),
      cache_write_tokens: amount(t.cache?.write) }) };
}

async function request(path, body, { signal, timeout = 6000, stream = false } = {}) {
  try {
    const token = (await fs.readFile(tokenFile, 'utf8')).trim();
    if (!/^[A-Za-z0-9_-]{32,128}$/.test(token)) throw unavailable();
    const data = body === undefined ? null : Buffer.from(JSON.stringify(body));
    const response = await new Promise((resolve, reject) => {
      const req = http.request({ host: '127.0.0.1', port, path, agent: false, signal,
        method: data ? 'POST' : 'GET',
        headers: { Authorization: 'Bearer ' + token, ...(data && {
          'Content-Type': 'application/json', 'Content-Length': data.length,
        }) },
      }, resolve);
      req.once('error', reject);
      req.setTimeout(timeout, () => req.destroy(unavailable()));
      req.end(data);
    });
    if (response.statusCode !== 200) {
      response.resume();
      throw new RunnerError(503, 'OPENCODE_ERROR', errors[response.statusCode] || 'OpenCode 服务请求失败');
    }
    if (stream) return response;
    let result = '';
    response.setEncoding('utf8');
    for await (const chunk of response) {
      result += chunk;
      if (result.length > 4194304) throw unavailable();
    }
    return JSON.parse(result);
  } catch (err) {
    if (err instanceof RunnerError) throw err;
    throw unavailable();
  }
}

async function checkHealth() {
  const start = Date.now();
  const row = { ...metadata, stream: 'sse' };
  try {
    const health = await request('/health', undefined, { timeout: 2000 });
    if (!health.healthy || !health.models) throw unavailable();
    return { ...row, ok: true, version: health.version, latencyMs: Date.now() - start };
  } catch (e) {
    return { ...row, ok: false, error: e.message, latencyMs: Date.now() - start };
  }
}

async function fetchModels() {
  const rows = await request('/models');
  if (!Array.isArray(rows) || !rows.length) throw unavailable();
  const models = rows.map(({ id, name, efforts, limit, declaredOutput, input }) => ({
    id, name, provider: id.split('/')[0], efforts: ['default', ...efforts], limit, declaredOutput, input,
  }));
  return { models, defaultModel: models[0].id, defaultEffort: 'default',
    efforts: ['default'], effortLabels: { default: '模型默认' } };
}

async function validateSelection({ session, model, effort, attachments, getModels }) {
  if (attachments.length > 32) throw new RunnerError(400, 'OPENCODE_FILES', '每条 OpenCode 消息最多支持 32 个附件');
  const { models, defaultModel } = await getModels();
  const id = model || session.model || defaultModel;
  const selected = models.find(m => m.id === id);
  const level = effort || (id === session.model && session.effort) || 'default';
  if (!selected?.efforts.includes(level)) {
    throw new RunnerError(400, 'OPENCODE_SELECTION', 'OpenCode 模型或推理档位无效，请刷新后重新选择');
  }
  if ((session.cliSessionId && !validSession.test(session.cliSessionId)) ||
      (!session.cliSessionId && session.messages.some(m => m.role === 'assistant' && m.status === 'ok'))) {
    throw new RunnerError(409, 'OPENCODE_SESSION', 'OpenCode 会话绑定缺失，请新建对话');
  }
  return { model: id, effort: level };
}

async function runTurn({ session, text, attachments = [], model, effort, run, turn, bindCliSessionId }, { onFinalize }) {
  const accepted = { accepted: true, backend: metadata.id, sessionId: session.id };
  const controller = new AbortController();
  const turnId = randomUUID();
  let sid = session.cliSessionId;
  let submitted = false;
  let remoteCompleted = false;
  let cancellation;
  run.setStopHandler(() => {
    if (cancellation || remoteCompleted) return;
    if (!submitted) return controller.abort();
    cancellation = request('/sessions/' + sid + '/abort', { turnId }, { timeout: 6000 })
      .then(r => { recordUsage(turn, r); return r.aborted === true; }, () => false).finally(() => controller.abort());
  });
  async function generate() {
    try {
      if (run.stopping || run.done) return;
      run.setStatus('正在连接 OpenCode…');
      if (!sid) {
        const created = await request('/sessions', { title: 'oneUI ' + session.id }, { signal: controller.signal });
        sid = created.id;
        if (!validSession.test(sid)) throw unavailable();
        bindCliSessionId(sid);
      }
      if (run.stopping || run.done) return;
      if (!validSession.test(sid)) throw unavailable();
      const body = { turnId, model, text, ...(effort && effort !== 'default' && { effort }) };
      if (attachments.length) body.attachments = attachments.map(({ path }) => ({ path }));
      let lastStatus = 'OpenCode 正在思考…';
      const updateStatus = (label) => {
        if (label && label !== lastStatus) {
          lastStatus = label;
          run.setStatus(label);
        }
      };
      run.setStatus(lastStatus);
      submitted = true;
      const response = await request('/sessions/' + sid + '/stream', body, { timeout: 45000, stream: true, signal: controller.signal });
      const lines = createInterface({ input: response, crlfDelay: Infinity });
      try {
        for await (const line of lines) {
          if (run.stopping) break;
          const { type, data } = JSON.parse(line);
          if (type === 'delta' && typeof data === 'string') {
            if (data) updateStatus('OpenCode 正在生成…');
            run.appendDelta(data);
          }
          if (type === 'status' && data === 'thinking') {
            updateStatus('OpenCode 正在思考…');
          }
          if (type === 'tool') {
            const step = formatOpenCodeToolStep(data);
            if (step) {
              run.addStep?.(step);
              updateStatus(step.status === 'running' ? step.statusLabel : 'OpenCode 正在思考…');
            }
          }
          if (type === 'usage') recordUsage(turn, data);
          if (type === 'error') {
            const status = /^upstream_([45]\d{2})$/.exec(data)?.[1];
            const detail = Object.hasOwn(reasons, data) ? reasons[data] :
              status ? `供应商返回 HTTP ${status}，本轮未重试` : '本轮请求失败';
            throw new RunnerError(502, 'OPENCODE_FAILED', 'OpenCode ' + detail);
          }
          if (type === 'done') {
            if (data.session !== sid || data.role !== 'assistant' || data.model !== model || typeof data.text !== 'string') {
              throw new RunnerError(502, 'OPENCODE_MISMATCH', 'OpenCode 返回的会话或模型与请求不符');
            }
            remoteCompleted = true;
            turn.finalResponse = data.text;
            recordUsage(turn, data);
            let answer = await prepareDelivery(data.text, turnId);
            const { attachments: received, rejected } = data.files?.length
              ? await receiveFiles(data.files, answer)
              : { attachments: [], rejected: 0 };
            if (run.stopping) break;
            if (received.length) turn.attachments = received;
            if (!answer.trim() && received.length) answer = '已附上文件。';
            if (rejected && !received.length && !answer.trim()) {
              throw new RunnerError(502, 'OPENCODE_FILES', '附件无法投递，请改用工作区或 /mnt/data 中的普通文件链接。');
            }
            if (rejected) answer = [answer, '部分附件无法投递，请使用工作区或 /mnt/data 中的普通文件链接。'].filter(Boolean).join('\n\n');
            if (!answer.trim()) throw new RunnerError(502, 'OPENCODE_EMPTY', reasons.empty_response);
            turn.finalResponse = answer;
            if (run.text !== answer) run.replaceText(answer);
            turn.completed = !run.error;
            break;
          }
        }
      } finally { lines.close(); response.destroy(); }
      if (!turn.completed && !run.stopping) throw unavailable();
    } catch (err) {
      if (!run.stopping) {
        turn.error = err instanceof RunnerError ? err.message : 'OpenCode 响应中断，请先检查会话';
        turn.errorCode = err.code || 'OPENCODE_FAILED';
      }
    } finally {
      if (cancellation && !await cancellation) {
        run.cancelled = false;
        turn.error ||= run.error || 'OpenCode 未确认取消，请检查任务状态';
      }
      run.setStopHandler(null);
      await onFinalize(turn.error ? 1 : 0);
    }
  }
  void generate().catch(() => run.finish({ error: 'OpenCode 回复保存失败' }));
  return accepted;
}

export default { metadata, checkHealth, fetchModels, validateSelection, runTurn };
