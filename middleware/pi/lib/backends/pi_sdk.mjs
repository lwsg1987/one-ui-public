import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';
import { ROOT_DIR, runtimeConfig, expandUserPath } from '../config.mjs';
import { RunnerError, sanitizeCliToken } from './common.mjs';

const DEFAULT_SDK_ENTRY = new URL('../../../../node_modules/@earendil-works/pi-coding-agent/dist/index.js', import.meta.url);
const DIALOG_METHODS = new Set(['select', 'confirm', 'input', 'editor']);
const SESSION_SHUTDOWN_TIMEOUT_MS = 2_000;
const MCP_READY_WAIT_MS = 1_500;
const MCP_READY_POLL_MS = 100;
const SDK_ABORT_DEADLINE_MS = 5_000;
const DEFAULT_DIALOG_TIMEOUT_MS = 120_000;

let sdkPromise = null;
let runtimeState = null; // { modelRuntime, keySig, refs, retired }
let runtimeInitPromise = null;
const retiredRuntimes = new Set();
let compactRunning = false;

export function resolveSdkEntry() {
  const configured = expandUserPath(process.env.ONE_UI_PI_SDK_ENTRY || runtimeConfig.pi?.sdkEntry);
  return configured || fileURLToPath(DEFAULT_SDK_ENTRY);
}

async function loadSdk() {
  if (!sdkPromise) {
    sdkPromise = import(pathToFileURL(resolveSdkEntry()).href).catch((err) => {
      sdkPromise = null;
      throw new RunnerError(503, 'PI_SDK_UNAVAILABLE', `无法加载 Pi SDK：${err?.message || err}`);
    });
  }
  return sdkPromise;
}

async function readKeySignature(agentDir) {
  const keyFile = process.env.ONE_UI_PI_GATEWAY_KEY_FILE || path.join(agentDir, 'gateway.key');
  try {
    const content = await fs.readFile(keyFile, 'utf8');
    return crypto.createHash('sha256').update(content.trim()).digest('hex');
  } catch (err) {
    if (err?.code === 'ENOENT') return 'missing';
    throw err;
  }
}

async function emitSessionShutdown(session) {
  if (!session?.extensionRunner?.emit) return;
  try {
    await Promise.race([
      session.extensionRunner.emit({ type: 'session_shutdown', reason: 'exit' }),
      delay(SESSION_SHUTDOWN_TIMEOUT_MS),
    ]);
  } catch {
    // Shutdown must never block session disposal.
  }
}

async function closeSession(session) {
  if (!session) return;
  await emitSessionShutdown(session);
  try { session.dispose(); } catch {}
}

async function createFreshLoaderAndSettings(sdk, safeCwd, agentDir, { catalogOnly = false } = {}) {
  // Always match CLI `--no-approve`: never trust project-local .pi/ resources.
  const settingsManager = sdk.SettingsManager.create(safeCwd, agentDir, { projectTrusted: false });
  const resourceLoader = new sdk.DefaultResourceLoader({
    cwd: safeCwd,
    agentDir,
    settingsManager,
    ...(catalogOnly && { noSkills: true, noPromptTemplates: true, noThemes: true, noContextFiles: true }),
    extensionFactories: catalogOnly ? [] : [
      sdk.createCodemodeExtension({ mode: 'on' }),
      sdk.createToolSearchExtension(),
      sdk.createMcpExtension(),
    ],
  });
  await resourceLoader.reload();
  return { resourceLoader, settingsManager };
}

async function drainRetiredRuntimes() {
  for (const entry of [...retiredRuntimes]) {
    if (entry.refs <= 0) {
      retiredRuntimes.delete(entry);
      await entry.modelRuntime?.dispose?.().catch(() => {});
    }
  }
}

async function acquireModelRuntime(sdk, safeCwd, agentDir, tools) {
  const keySig = await readKeySignature(agentDir);
  if (runtimeState && runtimeState.keySig !== keySig) {
    // Key rotated: retire old runtime gracefully so in-flight sessions are unaffected.
    const old = runtimeState;
    runtimeState = null;
    retiredRuntimes.add(old);
    void drainRetiredRuntimes();
  }

  let createdFresh = false;
  if (!runtimeState) {
    if (!runtimeInitPromise) {
      runtimeInitPromise = (async () => {
        const initKeySig = await readKeySignature(agentDir);
        const { resourceLoader, settingsManager } = await createFreshLoaderAndSettings(sdk, safeCwd, agentDir, { catalogOnly: true });
        const { session } = await sdk.createAgentSession({
          cwd: safeCwd,
          agentDir,
          resourceLoader,
          settingsManager,
          sessionManager: sdk.SessionManager.inMemory(safeCwd),
          tools,
        });
        const entry = { modelRuntime: session.modelRuntime, keySig: initKeySig, refs: 0 };
        await closeSession(session);
        runtimeState = entry;
        return entry;
      })().finally(() => { runtimeInitPromise = null; });
    }
    const prev = runtimeState;
    await runtimeInitPromise;
    createdFresh = !prev;
  }

  const lease = runtimeState;
  lease.refs += 1;
  let released = false;
  return {
    modelRuntime: lease.modelRuntime,
    createdFresh,
    async release() {
      if (released) return;
      released = true;
      lease.refs -= 1;
      await drainRetiredRuntimes();
    },
  };
}

// Per-session isolated resourceLoader & settingsManager (prevents invalidate() poisoning & concurrent runtime cross-talk).
async function acquireServices({ cwd, agentDir, tools }) {
  const sdk = await loadSdk();
  const safeCwd = cwd || ROOT_DIR;
  const results = await Promise.allSettled([
    acquireModelRuntime(sdk, safeCwd, agentDir, tools),
    createFreshLoaderAndSettings(sdk, safeCwd, agentDir),
  ]);
  const [runtimeResult, loaderResult] = results;
  if (runtimeResult.status === 'rejected' || loaderResult.status === 'rejected') {
    if (runtimeResult.status === 'fulfilled') await runtimeResult.value.release();
    throw runtimeResult.status === 'rejected' ? runtimeResult.reason : loaderResult.reason;
  }
  const runtimeLease = runtimeResult.value;
  const loaderBundle = loaderResult.value;
  return {
    sdk,
    ...loaderBundle,
    modelRuntime: runtimeLease.modelRuntime,
    releaseRuntime: runtimeLease.release,
  };
}

export async function disposeSdkRuntime() {
  const current = runtimeState;
  runtimeState = null;
  if (current) retiredRuntimes.add(current);
  await drainRetiredRuntimes();
}

function resolveDefaultModel(available, settingsManager) {
  const defProvider = settingsManager?.getDefaultProvider?.();
  const defModel = settingsManager?.getDefaultModel?.();
  if (defProvider && defModel) {
    const hit = available.find((m) => m.provider === defProvider && m.id === defModel);
    if (hit) return hit;
  }
  return available[0] || null;
}

function resolveSessionModel(sessionManager, available, settingsManager, modelKey) {
  try {
    const ctx = sessionManager?.buildSessionContext?.();
    const rec = ctx?.model;
    const provider = rec?.provider;
    const id = rec?.modelId ?? rec?.id;
    if (provider && id) {
      const hit = available.find((m) => modelKey(m) === `${provider}/${id}`);
      if (hit) return hit;
    }
  } catch {
    // Fall back to default model below.
  }
  return resolveDefaultModel(available, settingsManager);
}

async function readSessionHeaderId(filePath) {
  let handle;
  try {
    handle = await fs.open(filePath, 'r');
    const buf = Buffer.alloc(4096);
    const { bytesRead } = await handle.read(buf, 0, buf.length, 0);
    if (!bytesRead) return '';
    const text = buf.subarray(0, bytesRead).toString('utf8');
    const line = text.split('\n', 1)[0].trim();
    if (!line) return '';
    const header = JSON.parse(line);
    return header?.type === 'session' && typeof header.id === 'string' ? header.id : '';
  } catch {
    return '';
  } finally {
    await handle?.close().catch(() => {});
  }
}

export async function findSessionFileForId(directory, expectedId) {
  const entries = await fs.readdir(directory, { withFileTypes: true }).catch((err) => {
    if (err.code === 'ENOENT') return [];
    throw err;
  });
  const files = entries.filter((entry) => entry.isFile() && entry.name.endsWith('.jsonl'))
    .map((entry) => entry.name).sort().reverse();
  for (const name of files) {
    const full = path.join(directory, name);
    if (await readSessionHeaderId(full) === expectedId) return full;
  }
  return null;
}

async function hasConfiguredMcpServers(agentDir) {
  try {
    const raw = JSON.parse(await fs.readFile(path.join(agentDir, 'mcp.json'), 'utf8'));
    return Boolean(raw?.mcpServers && Object.keys(raw.mcpServers).length > 0);
  } catch {
    return false;
  }
}

async function waitForMcpTools(session, agentDir, shouldStop) {
  if (!(await hasConfiguredMcpServers(agentDir))) return;
  const hasMcp = () => session.getActiveToolNames().some((name) => name.startsWith('mcp__'));
  if (hasMcp()) return;
  const deadline = Date.now() + MCP_READY_WAIT_MS;
  while (Date.now() < deadline && !shouldStop()) {
    await delay(MCP_READY_POLL_MS);
    if (hasMcp()) return;
  }
}

function makeUiContext({ interactiveUi, hasControl, onDialog, onNotify, onStatus }) {
  const askDialog = (method, title, extra) => new Promise((resolve) => {
    const id = `dlg-${crypto.randomUUID()}`;
    const fallback = method === 'confirm' ? false : undefined;
    if (!interactiveUi || !hasControl()) {
      onNotify?.('Pi 扩展需要交互，oneUI 已取消该对话框。请在 Pi CLI 中完成此操作。', 'warning', true);
      resolve(fallback);
      return;
    }
    const timeoutMs = Number(extra?.timeout);
    let settled = false;
    const finish = (value) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(value);
    };
    const timer = setTimeout(() => {
      onDialog?.expire?.(id);
      finish(fallback);
    }, Number.isFinite(timeoutMs) && timeoutMs > 0 ? timeoutMs : DEFAULT_DIALOG_TIMEOUT_MS);
    timer.unref();
    onDialog?.open?.({ id, method, title, ...extra, finish });
  });

  return {
    select: (title, options, opts) => askDialog('select', title, { options, timeout: opts?.timeout }),
    confirm: (title, message, opts) => askDialog('confirm', title, { message, timeout: opts?.timeout }),
    input: (title, placeholder, opts) => askDialog('input', title, { placeholder, timeout: opts?.timeout }),
    editor: (title, prefill, opts) => askDialog('editor', title, { message: prefill, timeout: opts?.timeout }),
    notify: (message, notifyType = 'info') => onNotify?.(message, notifyType, false),
    setStatus: (_key, text) => { if (text) onStatus?.(String(text)); },
    setWidget: () => {},
    setTitle: () => {},
    setEditorText: () => {},
    pasteToEditor: () => {},
    onTerminalInput: () => () => {},
    custom: async () => undefined,
    getEditorText: () => '',
    getEditorComponent: () => undefined,
    getToolsExpanded: () => false,
    setToolsExpanded: () => {},
    getAllThemes: () => [],
    getTheme: () => undefined,
    setTheme: () => ({ success: false, error: 'Theme switching not supported in SDK mode' }),
    setWorkingMessage: () => {},
    setWorkingVisible: () => {},
    setWorkingIndicator: () => {},
    setHiddenThinkingLabel: () => {},
    setFooter: () => {},
    setHeader: () => {},
    addAutocompleteProvider: () => {},
    setEditorComponent: () => {},
  };
}

export async function fetchModelsSdk({
  agentDir, tools, refresh = false, modelKey, modelDisplayName, effortsForModel, thinkingLevels, loginRequiredMessage,
}) {
  const sdk = await loadSdk();
  const safeCwd = ROOT_DIR;
  const lease = await acquireModelRuntime(sdk, safeCwd, agentDir, tools);
  try {
    const settingsManager = sdk.SettingsManager.create(safeCwd, agentDir, { projectTrusted: false });
    if (refresh) {
      // Avoid redundant double network fetch when runtime was just freshly initialized from disk/gateway.
      const cacheStat = await fs.stat(path.join(agentDir, 'gateway-model-cache.json')).catch(() => null);
      const justFetched = lease.createdFresh && cacheStat && (Date.now() - cacheStat.mtimeMs) < 2_000;
      if (!justFetched) {
        const res = await lease.modelRuntime.refresh({ allowNetwork: true });
        if (res?.errors?.length) {
          const first = res.errors[0];
          throw new RunnerError(503, 'PI_GATEWAY_REFRESH_FAILED', first?.error || 'Pi Gateway 模型同步失败');
        }
      }
    }
    const available = await lease.modelRuntime.getAvailable();
    const def = resolveDefaultModel(available, settingsManager);
    const defaultModel = def ? modelKey(def) : '';
    const defaultEffort = thinkingLevels.includes(settingsManager?.getDefaultThinkingLevel?.())
      ? settingsManager.getDefaultThinkingLevel()
      : 'off';
    const models = available.filter(modelKey).map((model) => ({
      id: modelKey(model),
      name: modelDisplayName(model),
      provider: model.provider,
      efforts: effortsForModel(model),
    }));
    return {
      models,
      defaultModel,
      defaultEffort,
      efforts: thinkingLevels,
      ...(models.length ? {} : { unavailableReason: loginRequiredMessage }),
    };
  } finally {
    await lease.release();
  }
}

async function openExistingSession({ cwd, agentDir, tools, sessionDir, sessionFile, modelKey, bindForExtensions = false }) {
  const { sdk, modelRuntime, resourceLoader, settingsManager, releaseRuntime } = await acquireServices({ cwd, agentDir, tools });
  let session = null;
  try {
    const sessionManager = sdk.SessionManager.open(sessionFile, sessionDir);
    const available = await modelRuntime.getAvailable();
    const chosen = resolveSessionModel(sessionManager, available, settingsManager, modelKey);
    const created = await sdk.createAgentSession({
      cwd,
      agentDir,
      resourceLoader,
      settingsManager,
      modelRuntime,
      ...(chosen && { model: chosen }),
      sessionManager,
      tools,
    });
    session = created.session;
    if (bindForExtensions) {
      await session.bindExtensions({
        mode: 'rpc',
        uiContext: makeUiContext({ interactiveUi: false, hasControl: () => false }),
      });
    }
    return {
      session,
      async close() {
        await closeSession(session);
        await releaseRuntime();
      },
    };
  } catch (err) {
    if (session) await closeSession(session);
    await releaseRuntime();
    throw err;
  }
}

export async function compactSessionSdk({ cwd, agentDir, tools, sessionDir, sessionFile, customInstructions, modelKey }) {
  if (compactRunning) {
    throw new RunnerError(429, 'PI_COMPACT_BUSY', '已有 Pi 压缩任务正在运行，请稍后重试');
  }
  compactRunning = true;
  let handle = null;
  try {
    handle = await openExistingSession({ cwd, agentDir, tools, sessionDir, sessionFile, modelKey, bindForExtensions: true });
    return await handle.session.compact(customInstructions ? String(customInstructions) : undefined);
  } finally {
    if (handle) await handle.close();
    compactRunning = false;
  }
}

export async function getSessionStatsSdk({ cwd, agentDir, tools, sessionDir, sessionFile, modelKey }) {
  const handle = await openExistingSession({ cwd, agentDir, tools, sessionDir, sessionFile, modelKey });
  try {
    return handle.session.getSessionStats();
  } finally {
    await handle.close();
  }
}

export async function exportHtmlSdk({ cwd, agentDir, tools, sessionDir, sessionFile, outputPath, modelKey }) {
  const handle = await openExistingSession({ cwd, agentDir, tools, sessionDir, sessionFile, modelKey });
  try {
    const file = await handle.session.exportToHtml(outputPath);
    return { path: file };
  } finally {
    await handle.close();
  }
}

export async function getCommandsSdk({ cwd, agentDir, tools }) {
  const sdk = await loadSdk();
  const { resourceLoader } = await createFreshLoaderAndSettings(sdk, cwd || ROOT_DIR, agentDir);
  const commands = [];
  const extResult = resourceLoader.getExtensions?.();
  for (const ext of extResult?.extensions || []) {
    if (ext?.commands) {
      for (const [name, cmd] of ext.commands.entries()) {
        commands.push({ name, description: cmd?.description || '', source: 'extension' });
      }
    }
  }
  const skills = resourceLoader.getSkills?.()?.skills || [];
  for (const skill of skills) {
    if (skill?.name) {
      commands.push({ name: `skill:${skill.name}`, description: skill.description || '', source: 'skill' });
    }
  }
  return { commands };
}

export async function runTurnSdk({
  session: storedSession,
  text,
  attachments,
  model,
  effort,
  cwd,
  agentDir,
  tools,
  directory,
  run,
  turn,
  expectResume,
  bindCliSessionId,
  onFinalize,
  helpers,
}) {
  const {
    modelKey,
    assertResumed,
    preparePromptInput,
    toQuestionGroup,
    createEventHandler,
    removeSession,
    loginRequiredMessage,
  } = helpers;
  const accepted = { accepted: true, backend: 'pi', sessionId: storedSession.id };
  const interactiveUi = process.env.ONE_UI_PI_INTERACTIVE_UI === '1';
  const expectedId = storedSession.cliSessionId || `oneui-${storedSession.id}`;
  const pendingDialogs = new Map();
  let activeSession = null;
  let releaseRuntime = null;
  let unsubscribe = null;
  let cleanupPromise = null;
  let abortDeadline;
  let acceptingSteer = false;
  const cancellation = new AbortController();
  const isStopping = () => run.stopping || run.done || cancellation.signal.aborted || Boolean(cleanupPromise);

  const expirePendingDialogs = () => {
    for (const [id, entry] of pendingDialogs) {
      pendingDialogs.delete(id);
      run.addQuestion({ ...entry.group, status: 'expired' });
      entry.finish(entry.record.method === 'confirm' ? false : undefined);
    }
  };

  const cleanup = () => {
    if (!cleanupPromise) {
      cleanupPromise = (async () => {
        expirePendingDialogs();
        run.setStopHandler(null);
        run.setControlHandler(null);
        try { unsubscribe?.(); } catch {}
        await closeSession(activeSession);
        activeSession = null;
        if (releaseRuntime) {
          const rel = releaseRuntime;
          releaseRuntime = null;
          await rel();
        }
        if (run.deleted) {
          await removeSession(storedSession.id).catch(() => {});
        }
      })().finally(() => clearTimeout(abortDeadline));
    }
    return cleanupPromise;
  };

  run.setStopHandler(() => {
    if (cancellation.signal.aborted) return;
    cancellation.abort();
    if (run.onSdkAbortTimeout) {
      abortDeadline = setTimeout(run.onSdkAbortTimeout, SDK_ABORT_DEADLINE_MS);
      abortDeadline.unref();
    }
    expirePendingDialogs();
    if (activeSession) {
      void Promise.resolve().then(() => activeSession?.abort()).catch(() => {});
    }
  });

  run.setStatus('正在启动 Pi…');
  try {
    if (isStopping()) return accepted;
    if (model && (model.indexOf('/') <= 0 || model.endsWith('/'))) {
      throw new RunnerError(400, 'PI_INVALID_MODEL', 'Pi 模型须使用 provider/model 格式');
    }
    const safeCwd = cwd || ROOT_DIR;
    const services = await acquireServices({ cwd: safeCwd, agentDir, tools });
    const { sdk, modelRuntime, resourceLoader, settingsManager } = services;
    releaseRuntime = services.releaseRuntime;
    if (isStopping()) return accepted;

    const existingFile = await findSessionFileForId(directory, expectedId);
    if (expectResume && !existingFile) await assertResumed({}, directory, expectedId);
    const sessionManager = existingFile
      ? sdk.SessionManager.open(existingFile, directory)
      : sdk.SessionManager.create(safeCwd, directory, { id: sanitizeCliToken(expectedId) });

    const available = await modelRuntime.getAvailable();
    const defaultModel = resolveDefaultModel(available, settingsManager);
    if (!defaultModel) throw new Error(loginRequiredMessage);

    let chosenModel = defaultModel;
    let fellBackFromOffline = false;
    if (model) {
      const hit = available.find((m) => modelKey(m) === model);
      if (hit) {
        chosenModel = hit;
      } else {
        const fallbackId = modelKey(defaultModel);
        run.setStatus(`原模型 ${model} 已下线，已自动回退到 ${fallbackId}`);
        fellBackFromOffline = true;
      }
    }

    if (isStopping()) return accepted;
    const { session } = await sdk.createAgentSession({
      cwd: safeCwd,
      agentDir,
      resourceLoader,
      settingsManager,
      modelRuntime,
      model: chosenModel,
      sessionManager,
      tools,
    });
    activeSession = session;
    if (isStopping()) return accepted;

    if (expectResume) {
      await assertResumed({
        sessionId: session.sessionId,
        sessionFile: session.sessionFile,
        messageCount: session.messages.length,
      }, directory, expectedId);
    }

    const uiContext = makeUiContext({
      interactiveUi,
      hasControl: () => !isStopping() && Boolean(run.controlHandler),
      onDialog: {
        open(entry) {
          const group = toQuestionGroup(entry);
          pendingDialogs.set(entry.id, { record: entry, group, finish: entry.finish });
          run.addQuestion(group);
          run.setStatus(`等待用户回答：${entry.title || entry.method}`);
        },
        expire(id) {
          const entry = pendingDialogs.get(id);
          if (!entry) return;
          pendingDialogs.delete(id);
          run.addQuestion({ ...entry.group, status: 'expired' });
        },
      },
      onNotify(message, _notifyType, isDialogCancel) {
        if (isDialogCancel) {
          turn.extensionError = message;
          run.setStatus(message);
        } else if (message) {
          run.setStatus(String(message).slice(0, 180));
        }
      },
      onStatus(text) {
        run.setStatus(String(text).slice(0, 180));
      },
    });

    run.setControlHandler(async (cmd) => {
      if (isStopping() || !cmd) return false;
      if (cmd.action === 'steer' && acceptingSteer) {
        const supportsImages = !Array.isArray(session.model?.input) || session.model.input.includes('image');
        const { message, images } = await preparePromptInput(String(cmd.text || ''), cmd.attachments || [], {
          supportsImages, signal: cancellation.signal,
        });
        if (isStopping() || (!message && !images.length)) return false;
        if (cmd.mode === 'followUp') {
          await session.followUp(message, images.length ? images : undefined);
        } else {
          await session.steer(message, images.length ? images : undefined);
        }
        return true;
      }
      if (cmd.action === 'respond_request' && pendingDialogs.has(cmd.questionId)) {
        const entry = pendingDialogs.get(cmd.questionId);
        pendingDialogs.delete(cmd.questionId);
        const val = String(cmd.text || Object.values(cmd.values || {}).flat()[0] || '').trim();
        if (!val || !DIALOG_METHODS.has(entry.record.method)) {
          run.addQuestion({ ...entry.group, status: 'expired' });
          entry.finish(entry.record.method === 'confirm' ? false : undefined);
          return true;
        }
        run.addQuestion({
          ...entry.group,
          status: 'answered',
          answer: { text: val, values: cmd.values || {}, answeredAt: new Date().toISOString() },
        });
        run.setStatus('Pi 正在继续执行…');
        if (entry.record.method === 'confirm') {
          entry.finish(/^(确认|是|yes|ok|true|允许|继续)$/i.test(val));
        } else {
          entry.finish(val);
        }
        return true;
      }
      return false;
    });
    if (isStopping()) return accepted;

    await session.bindExtensions({
      mode: 'rpc',
      uiContext,
      onError(err) {
        const msg = String(err?.error || err?.message || '扩展运行异常').slice(0, 180);
        run.setStatus(`Pi 扩展报错：${msg}`);
      },
    });

    // Apply requested thinking level strictly matching model capabilities.
    const defaultEffort = settingsManager?.getDefaultThinkingLevel?.() || session.thinkingLevel || 'off';
    let requestedEffort = effort || defaultEffort;
    const supportedLevels = session.getAvailableThinkingLevels();
    if (!supportedLevels.includes(requestedEffort)) {
      if (fellBackFromOffline) {
        requestedEffort = supportedLevels.includes(defaultEffort) ? defaultEffort : (supportedLevels[0] || 'off');
      } else {
        throw new RunnerError(400, 'PI_UNSUPPORTED_EFFORT', `Pi 模型不支持所选推理档位 ${requestedEffort}，请刷新模型列表后重选。`);
      }
    }
    if (session.thinkingLevel !== requestedEffort) {
      session.setThinkingLevel(requestedEffort);
      if (session.thinkingLevel !== requestedEffort) {
        throw new RunnerError(409, 'PI_EFFORT_NOT_APPLIED', 'Pi 未应用所选推理档位，请刷新模型列表后重选。');
      }
    }

    const desiredName = String(storedSession.title || '').trim();
    const currentName = session.sessionManager?.getSessionName?.() || '';
    if (session.sessionFile && desiredName && desiredName !== '新对话' && desiredName !== currentName) {
      try { session.setSessionName(desiredName); } catch {}
    }

    const eventHandler = createEventHandler({
      run,
      turn,
      onSettled() {},
    });
    unsubscribe = session.subscribe((event) => {
      if (run.stopping) return;
      eventHandler(event);
    });

    run.effectiveModel = modelKey(session.model);
    run.effectiveEffort = session.thinkingLevel || 'off';
    bindCliSessionId(session.sessionId);

    // Wait briefly for background MCP servers (e.g. Exa) so turn 1 sees MCP tools.
    await waitForMcpTools(session, agentDir, isStopping);
    if (isStopping()) return accepted;

    run.setStatus(fellBackFromOffline ? `已回退到 ${run.effectiveModel}，正在生成…` : 'Pi 正在生成…');

    const supportsImages = !Array.isArray(session.model?.input) || session.model.input.includes('image');
    const { message, images } = await preparePromptInput(text, attachments, { supportsImages, signal: cancellation.signal });
    if (isStopping()) return accepted;

    acceptingSteer = true;
    await session.prompt(message, {
      ...(images.length && { images }),
      preflightResult(disposition) {
        if (disposition === 'handled') turn.completed = true;
        if (disposition === 'started' && isStopping()) {
          void Promise.resolve().then(() => session.abort()).catch(() => {});
        }
      },
    });
    if (!isStopping() && !turn.error && !turn.extensionError) turn.completed = true;
  } catch (err) {
    if (!isStopping()) {
      turn.error = err?.message || 'Pi SDK 执行失败';
      if (err instanceof RunnerError) turn.errorCode = err.code;
    }
  } finally {
    await cleanup();
    await onFinalize(0);
  }
  return accepted;
}
