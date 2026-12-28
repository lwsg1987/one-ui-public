import { bindAgySession, getAgyTransport, runAgyAcpTurn } from './agy_acp.mjs';
import fs from 'node:fs/promises';
import path from 'node:path';
import {
  HOME_DIR, WORKSPACE_DIR, RunnerError, appendAttachmentNotes, buildChildEnv, execFileAsync, findBinary, isCliToken, sanitizeCliToken, validatePromptArgument,
} from './common.mjs';
import { formatGenericToolStep } from './tools.mjs';
import { getTimeZone } from '../config.mjs';

const metadata = {
  id: 'agy',
  label: 'AGY',
  stream: 'sse',
  defaultEfforts: ['low', 'medium', 'high', 'xhigh'],
  candidates: [
    process.env.AGY_BIN,
    path.join(HOME_DIR, '.local', 'bin', 'agy'),
    '/usr/local/bin/agy',
    '/usr/bin/agy',
  ].filter(Boolean),
  cmdName: 'agy',
};

const AGY_STEP_LABELS = {
  thinking: '正在思考…',
  thought: '正在思考…',
  command: '正在执行命令…',
  run_command: '正在执行命令…',
  file_read: '正在读取文件…',
  read_file: '正在读取文件…',
  file_edit: '正在编辑文件…',
  edit_file: '正在编辑文件…',
  write_file: '正在写入文件…',
  search: '正在搜索代码…',
  web_search: '正在搜索网页…',
  mcp: '正在调用 MCP 工具…',
  tool_call: '正在调用工具…',
  compaction: '正在压缩上下文…',
};

export function formatAgyStepEvent(su) {
  if (!su || typeof su !== 'object') return null;
  const stepType = String(su.step_type || '').trim();
  const stepState = String(su.state || '').trim().toUpperCase();
  if (!stepType || stepType === 'user_input' || stepType === 'system_message') return null;

  if (stepType === 'agent_response') {
    return stepState === 'ACTIVE' ? { statusOnly: 'AGY 正在思考…' } : null;
  }

  if (stepType === 'tool') {
    const info = su.tool_info && typeof su.tool_info === 'object' ? su.tool_info : {};
    const toolName = String(su.tool_name || info.name || 'tool').trim();
    const params = info.parameters && typeof info.parameters === 'object' ? info.parameters : {};
    const key = su.step_index != null ? `agy:${su.step_index}` : undefined;
    const step = formatGenericToolStep(toolName, params, {
      key,
      state: stepState || 'ACTIVE',
      output: info.output,
      durationSeconds: su.duration_seconds,
    });
    return { step, statusLabel: stepState === 'DONE' ? 'AGY 正在思考…' : step.statusLabel };
  }

  const label = AGY_STEP_LABELS[stepType];
  if (label) {
    return { statusOnly: label };
  }
  return { statusOnly: `正在处理：${stepType}…` };
}

function stripAnsi(s) {
  return String(s || '').replace(/\x1b\[[0-9;]*[a-zA-Z]/g, '');
}

const AGY_EFFORT_SUFFIX_RE = /^(.+)-(none|low|medium|high|xhigh|max)$/i;

function parseAgyModelsOutput(stdout) {
  const clean = stripAnsi(stdout);
  const rawModels = [];
  for (const rawLine of clean.split('\n')) {
    const line = rawLine.split('\r').pop().trim();
    if (!line || line.startsWith('Fetching') || line.startsWith('Available')) continue;
    const parts = line.split('\t').map((x) => x.trim()).filter(Boolean);
    if (parts.length >= 2) {
      rawModels.push({ id: parts[0], name: parts[1] });
    } else if (/^[a-z0-9][a-z0-9._-]+$/i.test(parts[0] || '')) {
      rawModels.push({ id: parts[0], name: parts[0] });
    }
  }

  const familyMap = new Map();
  const effortOrder = ['none', 'low', 'medium', 'high', 'xhigh', 'max'];

  for (const m of rawModels) {
    if (!isCliToken(m.id)) continue;
    const match = m.id.match(AGY_EFFORT_SUFFIX_RE);
    if (match) {
      const famId = match[1];
      const eff = match[2].toLowerCase();
      const baseName = m.name.replace(/\s*\((None|Low|Medium|High|XHigh|Max)\)\s*$/i, '').trim() || famId;
      if (!familyMap.has(famId) || familyMap.get(famId).standalone) {
        familyMap.set(famId, { id: famId, name: baseName, backend: 'agy', efforts: [], rawByEffort: {}, labelByEffort: {} });
      }
      const fam = familyMap.get(famId);
      if (!fam.efforts.includes(eff)) fam.efforts.push(eff);
      fam.rawByEffort[eff] = m.id;
      fam.labelByEffort[eff] = m.name;
    } else if (!familyMap.has(m.id)) {
      familyMap.set(m.id, { id: m.id, name: m.name, backend: 'agy', efforts: ['high'], standalone: true });
    }
  }

  const list = [];
  for (const fam of familyMap.values()) {
    fam.efforts.sort((a, b) => effortOrder.indexOf(a) - effortOrder.indexOf(b));
    list.push({
      id: fam.id,
      provider: 'subscription',
      providerName: 'Google AI Pro',
      name: `Google AI Pro · ${fam.name}`,
      backend: 'agy',
      efforts: fam.efforts,
      rawByEffort: fam.rawByEffort,
      labelByEffort: fam.labelByEffort,
      nativeLabel: fam.name,
      standalone: Boolean(fam.standalone),
    });
  }
  return list;
}

async function fetchAgyModels(options = {}) {
  const bin = findBinary(metadata);
  if (!bin) throw new Error('本机未安装 agy CLI');
  let models;
  try {
    const { stdout } = await execFileAsync(bin, ['models'], {
      cwd: WORKSPACE_DIR,
      env: buildChildEnv({ GEMINI_API_KEY: null, GOOGLE_API_KEY: null }),
      timeout: options.refresh ? 30_000 : 15_000,
      maxBuffer: 2 * 1024 * 1024,
    });
    models = parseAgyModelsOutput(stdout);
  } catch {
    throw new RunnerError(503, 'AGY_MODELS_UNAVAILABLE', 'AGY 未能读取 Google AI Pro 订阅模型');
  }
  if (!models.length) {
    throw new RunnerError(503, 'AGY_MODELS_UNAVAILABLE', 'AGY 未返回 Google AI Pro 订阅模型');
  }
  const defaultObj = models[0];
  const defaultEffort = defaultObj?.efforts?.includes('high')
    ? 'high'
    : defaultObj?.efforts?.[0] || 'high';
  return {
    backend: 'agy',
    models: models.map(({ id, provider, providerName, name, backend, efforts }) => ({
      id,
      provider,
      providerName,
      name,
      backend,
      efforts,
    })),
    _internalModels: models,
    defaultModel: defaultObj.id,
    defaultEffort,
    efforts: defaultObj?.efforts || metadata.defaultEfforts,
    effortLabels: {},
  };
}

export const AGY_MODEL_CONFIG_PATH = path.join(HOME_DIR, '.gemini', 'antigravity-cli', 'settings.json');

export async function readAgyModelDefaults(catalog, settingsPath = AGY_MODEL_CONFIG_PATH) {
  let savedModel;
  try {
    savedModel = JSON.parse(await fs.readFile(settingsPath, 'utf8'))?.model;
  } catch (err) {
    if (err?.code !== 'ENOENT') throw err;
  }
  if (typeof savedModel !== 'string' || !savedModel) return {};

  const saved = savedModel.trim().toLowerCase();
  for (const model of catalog._internalModels || []) {
    const effort = Object.entries(model.rawByEffort || {}).find(([level, id]) =>
      id.toLowerCase() === saved || model.labelByEffort?.[level]?.toLowerCase() === saved)?.[0];
    if (effort) return { defaultModel: model.id, defaultEffort: effort };
    if (model.id.toLowerCase() === saved || model.nativeLabel?.toLowerCase() === saved) {
      return { defaultModel: model.id, defaultEffort: model.efforts.includes('high') ? 'high' : model.efforts[0] };
    }
  }
  return {};
}

function formatResetTime(isoStr) {
  if (!isoStr) return '';
  try {
    const d = new Date(isoStr);
    if (Number.isNaN(d.getTime())) return '';
    return d.toLocaleString('zh-CN', {
      timeZone: getTimeZone(),
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      hour12: false,
    });
  } catch {
    return '';
  }
}

async function fetchAgyUsage() {
  const bin = findBinary(metadata);
  if (!bin) return { ok: false, backend: 'agy', error: '本机未安装 agy CLI', groups: [] };

  const { stdout } = await execFileAsync(bin, ['usage', '--json'], {
    cwd: WORKSPACE_DIR,
    env: buildChildEnv({ GEMINI_API_KEY: null, GOOGLE_API_KEY: null }),
    timeout: 15000,
    maxBuffer: 1024 * 1024,
  });

  const result = JSON.parse(stdout);
  const nativeGroups = result?.command?.data?.groups;
  if (result?.status !== 'SUCCESS' || !Array.isArray(nativeGroups)) {
    throw new Error(agyErrorMessage(result?.error) || agyErrorMessage(result?.command?.error) || 'AGY 未返回有效额度分组');
  }

  const groups = [];
  for (const group of nativeGroups) {
    if (!group?.name || !Array.isArray(group.buckets)) continue;
    const buckets = [];
    for (const bucket of group.buckets) {
      if (!bucket?.id || typeof bucket.window !== 'string') continue;
      const { id, window, remaining_fraction: remaining } = bucket;
      const resetIso = typeof bucket.reset_time === 'string' ? bucket.reset_time : '';
      buckets.push({
        id,
        window,
        label: window === 'weekly' ? '周' : window === '5h' ? '5h' : bucket.name || window,
        percent: Number.isFinite(remaining) ? remaining * 100 : null,
        reset_iso: resetIso,
        reset_bj: formatResetTime(resetIso),
      });
    }

    buckets.sort((a, b) => Number(b.window === '5h') - Number(a.window === '5h'));
    if (buckets.length) {
      groups.push({
        name: group.name,
        short_name: group.short_name || (group.name === 'Gemini Models' ? 'Gemini' : group.name),
        buckets,
      });
    }
  }

  if (!groups.length) throw new Error('AGY 未返回有效额度');
  return { ok: true, backend: 'agy', groups };
}

export function assertAgySubscription(model) {
  if (/^gemini-api[:/]/i.test(String(model || ''))) {
    throw new RunnerError(400, 'AGY_API_REMOVED', 'AGY 仅支持 Google AI Pro 订阅。请选择订阅模型。');
  }
}

export async function resolveAgySelection({ session, model, effort, getModels = fetchAgyModels }) {
  const selectedModel = sanitizeCliToken(model || session.model, '');
  assertAgySubscription(selectedModel);
  const explicitEffort = sanitizeCliToken(effort, '');
  const inheritedEffort = selectedModel === session.model ? sanitizeCliToken(session.effort, '') : '';
  const requestedEffort = explicitEffort || inheritedEffort;

  let catalog;
  try {
    catalog = await getModels();
    if (!catalog._internalModels?.length) throw new Error('模型目录为空');
  } catch (err) {
    if (err?.code === 'AGY_MODELS_UNAVAILABLE') throw err;
    if (!requestedEffort) return { model: selectedModel, effort: '', modelArg: selectedModel, effortArg: '' };
    throw new RunnerError(503, 'AGY_MODELS_UNAVAILABLE', `无法验证 AGY 推理档位：${err.message}`);
  }

  const useModel = selectedModel || catalog.defaultModel;
  if (!useModel) throw new RunnerError(409, 'AGY_SELECT_MODEL', '请明确选择可用的 AGY 模型后发送');
  const models = catalog._internalModels;
  const family = models.find((entry) => entry.id === useModel);
  const rawAlias = family ? null : models
    .flatMap((entry) => Object.entries(entry.rawByEffort || {}))
    .find(([, rawId]) => rawId === useModel);
  if (rawAlias) {
    const [nativeEffort, modelArg] = rawAlias;
    if (explicitEffort && explicitEffort !== nativeEffort) {
      throw new RunnerError(400, 'AGY_UNSUPPORTED_EFFORT', `AGY 原生模型 ${useModel} 的推理档位为 ${nativeEffort}，收到 ${requestedEffort}`);
    }
    return { model: useModel, effort: nativeEffort, modelArg, effortArg: '' };
  }

  if (!family) {
    if (!explicitEffort) return { model: useModel, effort: '', modelArg: useModel, effortArg: '' };
    throw new RunnerError(400, 'AGY_UNKNOWN_MODEL', `AGY 模型目录中没有 ${useModel}`);
  }

  const allowed = family.efforts || Object.keys(family.rawByEffort || {});
  if (explicitEffort && !allowed.includes(explicitEffort)) {
    throw new RunnerError(400, 'AGY_UNSUPPORTED_EFFORT', `AGY 模型 ${useModel} 不支持推理档位 ${requestedEffort}，可选：${allowed.join('、')}`);
  }
  const compatibleEffort = allowed.includes(requestedEffort) ? requestedEffort : '';
  if (family.standalone) {
    return { model: useModel, effort: compatibleEffort, modelArg: family.id, effortArg: family.nativeLabel ? '' : compatibleEffort };
  }

  const defaultEffort = !selectedModel && allowed.includes(catalog.defaultEffort) ? catalog.defaultEffort : allowed[0];
  const useEffort = compatibleEffort || defaultEffort;
  return { model: useModel, effort: useEffort, modelArg: family.rawByEffort[useEffort], effortArg: '' };
}

async function buildCommand({ session, model, effort, text, attachments, agySelection, getModels = fetchAgyModels }) {
  const selection = agySelection || await resolveAgySelection({ session, model, effort, getModels });
  const { modelArg, effortArg } = selection;
  assertAgySubscription(selection.model);
  assertAgySubscription(modelArg);
  const fullPrompt = appendAttachmentNotes(text, attachments);
  validatePromptArgument(fullPrompt);
  const cmdArgs = [
    '--output-format',
    'stream-json',
    '--dangerously-skip-permissions',
  ];
  if (modelArg) cmdArgs.push('--model', modelArg);
  if (effortArg) cmdArgs.push('--effort', effortArg);
  if (session.cliSessionId) cmdArgs.push('--conversation', sanitizeCliToken(session.cliSessionId));
  cmdArgs.push('-p', fullPrompt);
  return {
    cmdArgs,
    envExtras: { GEMINI_API_KEY: null, GOOGLE_API_KEY: null },
    statusLabel: 'AGY 正在思考…',
  };
}

function formatToolStep(ev) {
  const formatted = formatAgyStepEvent(ev.step_update);
  if (!formatted) return null;
  const { step, statusLabel, statusOnly } = formatted;
  return { step, statusLabel: statusOnly || statusLabel || step?.statusLabel || step?.title };
}

function agyErrorMessage(error) {
  if (typeof error === 'string') return error.trim();
  if (!error || typeof error !== 'object') return '';
  return agyErrorMessage(error.message) || agyErrorMessage(error.detail) ||
    agyErrorMessage(error.details) || agyErrorMessage(error.error) || agyErrorMessage(error.code);
}

function parseEvent(ev, { run, bindCliSessionId, turn }) {
  const evType = ev.event;
  if (evType === 'init' && ev.conversation_id) {
    bindCliSessionId(ev.conversation_id);
  } else if (evType === 'step_update') {
    const su = ev.step_update && typeof ev.step_update === 'object' ? ev.step_update : {};
    if (su.conversation_id) bindCliSessionId(su.conversation_id);
    const stepType = String(su.step_type || '').trim();
    const delta = typeof su.text_delta === 'string' ? su.text_delta : '';
    if (stepType === 'agent_response' && delta) {
      run.appendDelta(delta);
    } else {
      return formatToolStep(ev);
    }
  } else if (evType === 'result') {
    turn.completed = Boolean(ev.result && typeof ev.result === 'object');
    const res = ev.result && typeof ev.result === 'object' ? ev.result : {};
    if (res.conversation_id) bindCliSessionId(res.conversation_id);
    if (typeof res.response === 'string' && res.response) turn.finalResponse = res.response;
    if (res.usage && typeof res.usage === 'object') turn.usage = res.usage;
    const status = String(res.status ?? ev.status ?? '').trim();
    const failed = /^(error|failed|failure|cancelled|canceled|timeout|timed_out|aborted)$/i.test(status);
    if (res.error || ev.error || failed || res.success === false || res.is_error === true) {
      turn.error = agyErrorMessage(res.error) || agyErrorMessage(ev.error) ||
        agyErrorMessage(res.message) || agyErrorMessage(ev.message) || turn.error ||
        (status ? `AGY 执行失败（${status}）` : 'AGY 执行失败');
    }
  } else if (evType === 'error') {
    turn.error = agyErrorMessage(ev.error) || agyErrorMessage(ev.message) || turn.error || 'AGY 执行失败';
  }
}

export default {
  metadata,
  fetchModels: fetchAgyModels,
  readModelDefaults: readAgyModelDefaults,
  fetchUsage: fetchAgyUsage,
  buildCommand,
  parseEvent,
  getRunTurn: ({ session }) => getAgyTransport(session) === 'acp' ? runAgyAcpTurn : null,
  bindSession: bindAgySession,
  commitSession: bindAgySession,
  formatToolStep,
};
