import fs from 'node:fs/promises';
import fssync from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import readline from 'node:readline';
import { fileURLToPath } from 'node:url';
import {
  cleanSessionTitle,
  cleanUserPrompt,
  openReadOnlyDb,
  setLruCache,
  toIsoDate,
} from './utils.mjs';
import { buildAsyncQuestionGroupFromCodexItem, upsertQuestionGroup } from './questions.mjs';

export { toIsoDate };

const ROOT_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const HOME_DIR = process.env.HOME || os.homedir() || ROOT_DIR;
const HIDDEN_FILE = path.join(ROOT_DIR, 'data', 'hidden_history.json');

const AGY_DIR = process.env.AGY_DATA_DIR || path.join(HOME_DIR, '.gemini', 'antigravity-cli');
const AGY_DB = path.join(AGY_DIR, 'conversation_summaries.db');
const AGY_BRAIN_DIR = path.join(AGY_DIR, 'brain');
const AGY_CONV_DIR = path.join(AGY_DIR, 'conversations');

const CODEX_HOME = process.env.CODEX_HOME || path.join(HOME_DIR, '.codex');
const CODEX_SESSIONS_DIR = path.join(CODEX_HOME, 'sessions');

const HERMES_DB = process.env.HERMES_STATE_DB || path.join(HOME_DIR, '.hermes', 'state.db');

const MAX_HISTORY_LIST = 80;

/* ==================== Hidden Native History Registry ==================== */
let hiddenCache = null;
let hiddenLoadPromise = null;
let hiddenWriteQueue = Promise.resolve();

function emptyHiddenMap() {
  return { agy: new Set(), codex: new Set(), hermes: new Set() };
}

function cloneHiddenMap(map) {
  return {
    agy: new Set(map.agy),
    codex: new Set(map.codex),
    hermes: new Set(map.hermes),
  };
}

async function loadHiddenMapStrict() {
  if (hiddenCache) return hiddenCache;
  if (!hiddenLoadPromise) {
    hiddenLoadPromise = (async () => {
      try {
        const raw = JSON.parse(await fs.readFile(HIDDEN_FILE, 'utf8'));
        if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
          throw new Error('Invalid hidden history registry root');
        }
        for (const key of ['agy', 'codex', 'hermes']) {
          if (Object.hasOwn(raw, key) && !Array.isArray(raw[key])) {
            throw new Error(`Invalid hidden history registry field: ${key}`);
          }
        }
        const loaded = {
          agy: new Set(Array.isArray(raw.agy) ? raw.agy.map(String) : []),
          codex: new Set(Array.isArray(raw.codex) ? raw.codex.map(String) : []),
          hermes: new Set(Array.isArray(raw.hermes) ? raw.hermes.map(String) : []),
        };
        hiddenCache = loaded;
        return loaded;
      } catch (err) {
        if (err?.code === 'ENOENT') {
          const empty = emptyHiddenMap();
          hiddenCache = empty;
          return empty;
        }
        throw err;
      } finally {
        hiddenLoadPromise = null;
      }
    })();
  }
  return hiddenLoadPromise;
}

async function readHiddenMap() {
  try {
    return await loadHiddenMapStrict();
  } catch (err) {
    console.warn('[one-ui] hidden history registry unreadable (preserving file on disk):', err?.message || err);
    return emptyHiddenMap();
  }
}

async function persistHiddenMap(map) {
  await fs.mkdir(path.dirname(HIDDEN_FILE), { recursive: true });
  const serialized = {
    agy: [...map.agy],
    codex: [...map.codex],
    hermes: [...map.hermes],
  };
  const tmp = `${HIDDEN_FILE}.${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp`;
  try {
    await fs.writeFile(tmp, JSON.stringify(serialized, null, 2), 'utf8');
    await fs.rename(tmp, HIDDEN_FILE);
  } catch (err) {
    await fs.unlink(tmp).catch(() => {});
    throw err;
  }
}

export async function hideNativeHistorySession(backend, nativeId) {
  const run = hiddenWriteQueue.catch(() => {}).then(async () => {
    const current = await loadHiddenMapStrict();
    if (!current[backend]) return;
    const id = String(nativeId);
    if (current[backend].has(id)) return;
    const draft = cloneHiddenMap(current);
    draft[backend].add(id);
    await persistHiddenMap(draft);
    hiddenCache = draft;
  });
  hiddenWriteQueue = run.catch(() => {});
  await run;
}

export async function isNativeHidden(backend, nativeId) {
  const map = await readHiddenMap();
  return Boolean(map[backend]?.has(String(nativeId)));
}

/* ==================== Helpers ==================== */
function cleanTitle(raw, fallback = '历史对话') {
  return cleanSessionTitle(raw, { fallback, maxLength: 56 });
}

/* ==================== 1. Antigravity (agy) Native History ==================== */
function agyTranscriptPath(convId) {
  return path.join(AGY_BRAIN_DIR, convId, '.system_generated', 'logs', 'transcript.jsonl');
}

async function parseAgyTranscriptFile(filePath) {
  const messages = [];
  let pendingSteps = [];
  let lastModel = '';
  let lastTimestamp = '';

  const stream = fssync.createReadStream(filePath, { encoding: 'utf8' });
  const rl = readline.createInterface({ input: stream, crlfDelay: Infinity });
  try {
    for await (const line of rl) {
      if (!line.trim()) continue;
      let obj;
      try {
        obj = JSON.parse(line);
      } catch {
        continue;
      }
      if (!obj || typeof obj !== 'object') continue;
      if (obj.created_at) lastTimestamp = toIsoDate(obj.created_at);
      if (obj.model) lastModel = String(obj.model);

      if (obj.type === 'USER_INPUT' && obj.content) {
        pendingSteps = [];
        const text = cleanUserPrompt(obj.content);
        if (text) {
          messages.push({
            id: `agy-${obj.step_index ?? messages.length}`,
            role: 'user',
            content: text,
            createdAt: toIsoDate(obj.created_at),
          });
        }
        continue;
      }

      if (obj.type === 'PLANNER_RESPONSE') {
        if (Array.isArray(obj.tool_calls)) {
          for (const tc of obj.tool_calls) {
            const name = String(tc?.name || tc?.tool || 'tool');
            let detail = '';
            if (tc?.args) {
              try {
                detail = typeof tc.args === 'string' ? tc.args : JSON.stringify(tc.args);
              } catch {}
            }
            pendingSteps.push({
              kind: 'tool',
              title: name,
              detail: detail.slice(0, 400),
              status: 'done',
            });
          }
        }
        if (typeof obj.content === 'string' && obj.content.trim()) {
          messages.push({
            id: `agy-${obj.step_index ?? messages.length}`,
            role: 'assistant',
            content: obj.content.trim(),
            createdAt: toIsoDate(obj.created_at),
            steps: pendingSteps.length ? [...pendingSteps] : undefined,
          });
          pendingSteps = [];
        }
      }
    }
  } finally {
    rl.close();
    stream.destroy();
  }

  return { messages, lastModel, lastTimestamp };
}

async function listAgyNativeSessions(limit = MAX_HISTORY_LIST, includeIds = null) {
  const hidden = (await readHiddenMap()).agy;
  const includeSet = includeIds instanceof Set && includeIds.size ? includeIds : null;
  const byId = new Map();
  const excluded = new Set(hidden);

  const db = openReadOnlyDb(AGY_DB);
  if (db) {
    try {
      try {
        for (const r of db.prepare('SELECT DISTINCT conversation_id FROM conversations_fts WHERE archived = 1').iterate()) {
          if (r.conversation_id) excluded.add(String(r.conversation_id));
        }
      } catch {}
      for (const r of db.prepare(`
        SELECT conversation_id FROM conversation_summaries
        WHERE COALESCE(parent_conversation_id, '') <> '' OR COALESCE(non_top_level, 0) <> 0
      `).iterate()) {
        if (r.conversation_id) excluded.add(String(r.conversation_id));
      }

      const rows = db
        .prepare(`
          SELECT conversation_id, title, preview, step_count, last_modified_time, status
          FROM conversation_summaries
          WHERE COALESCE(step_count, 0) > 0
            AND COALESCE(parent_conversation_id, '') = ''
            AND COALESCE(non_top_level, 0) = 0
          ORDER BY last_modified_time DESC
          LIMIT ?
        `)
        .all(limit);

      const addRow = (r) => {
        const cid = String(r.conversation_id || '');
        if (!cid || excluded.has(cid) || byId.has(cid)) return;
        const transcriptExists = fssync.existsSync(agyTranscriptPath(cid));
        const pbExists = fssync.existsSync(path.join(AGY_CONV_DIR, `${cid}.pb`));
        if (!transcriptExists && !pbExists) return;
        const rawTitle = r.title || r.preview || '';
        byId.set(cid, {
          id: cid,
          cliSessionId: cid,
          backend: 'agy',
          title: cleanTitle(rawTitle, 'AGY 历史对话'),
          model: 'CLI · agy',
          effort: 'high',
          updatedAt: toIsoDate(r.last_modified_time),
          messageCount: Number(r.step_count || 0),
          running: String(r.status || '').includes('RUNNING'),
          source: 'cli',
        });
      };

      for (const r of rows) addRow(r);

      if (includeSet) {
        const stmt = db.prepare(`
          SELECT conversation_id, title, preview, step_count, last_modified_time, status
          FROM conversation_summaries
          WHERE conversation_id = ?
        `);
        for (const id of includeSet) {
          if (byId.has(id) || hidden.has(id)) continue;
          try {
            const extra = stmt.get(id);
            if (extra) addRow(extra);
          } catch {}
        }
      }
    } finally {
      db.close();
    }
  }

  // Also check brain transcripts for active/very recent conversations not yet flushed to summary DB
  try {
    const dirs = await fs.readdir(AGY_BRAIN_DIR, { withFileTypes: true });
    for (const ent of dirs) {
      if (!ent.isDirectory()) continue;
      const cid = ent.name;
      if (excluded.has(cid) || !/^[0-9a-f-]{8,64}$/i.test(cid)) continue;
      const tp = agyTranscriptPath(cid);
      let st;
      try {
        st = await fs.stat(tp);
      } catch {
        continue;
      }
      const mtimeIso = st.mtime.toISOString();
      if (byId.has(cid)) {
        const cur = byId.get(cid);
        if (mtimeIso > cur.updatedAt) cur.updatedAt = mtimeIso;
        continue;
      }
      // Read first few KB to extract title
      let title = 'AGY 历史对话';
      try {
        const fh = await fs.open(tp, 'r');
        try {
          const buf = Buffer.alloc(Math.min(st.size, 8192));
          await fh.read(buf, 0, buf.length, 0);
          const firstLine = buf.toString('utf8').split('\n').find((l) => l.includes('USER_INPUT'));
          if (firstLine) {
            const parsed = JSON.parse(firstLine);
            title = cleanTitle(parsed.content, title);
          }
        } finally {
          await fh.close();
        }
      } catch {}
      byId.set(cid, {
        id: cid,
        cliSessionId: cid,
        backend: 'agy',
        title,
        model: 'CLI · agy',
        effort: 'high',
        updatedAt: mtimeIso,
        messageCount: 1,
        running: false,
        source: 'cli',
      });
    }
  } catch {}

  const sorted = [...byId.values()].sort((a, b) => String(b.updatedAt).localeCompare(String(a.updatedAt)));
  const top = sorted.slice(0, limit);
  if (!includeSet) return top;
  const topIds = new Set(top.map((x) => x.id));
  for (const item of sorted) {
    if (includeSet.has(item.id) && !topIds.has(item.id)) {
      top.push(item);
      topIds.add(item.id);
    }
  }
  return top;
}

function readAgyNativeSummary(convId) {
  const db = openReadOnlyDb(AGY_DB);
  if (!db) return null;
  try {
    try {
      return db.prepare(
        'SELECT title, preview, last_modified_time, workspace_uris FROM conversation_summaries WHERE conversation_id = ?'
      ).get(convId);
    } catch (err) {
      if (!/no such column: workspace_uris/i.test(err.message)) throw err;
      return db.prepare(
        'SELECT title, preview, last_modified_time FROM conversation_summaries WHERE conversation_id = ?'
      ).get(convId);
    }
  } finally {
    db.close();
  }
}

function parseAgyWorkspaceCwd(raw) {
  let uris;
  try {
    uris = JSON.parse(raw || '[]');
  } catch {
    return '';
  }
  if (!Array.isArray(uris)) return '';

  const directories = new Set();
  for (const uri of uris) {
    if (typeof uri !== 'string' || !uri.startsWith('file:')) continue;
    try {
      const directory = fileURLToPath(uri);
      if (path.isAbsolute(directory) && !directory.includes('\0')) directories.add(path.resolve(directory));
    } catch {
      // Skip remote hosts and malformed URL encodings.
    }
  }
  return directories.size === 1 ? directories.values().next().value : '';
}

export function readAgyNativeWorkspace(convId) {
  return parseAgyWorkspaceCwd(readAgyNativeSummary(convId)?.workspace_uris);
}

async function readAgyNativeSessionDetail(convId) {
  if (await isNativeHidden('agy', convId)) return null;
  const tp = agyTranscriptPath(convId);
  let messages = [];
  let model = '';
  let updatedAt = '';
  let title = '';

  if (fssync.existsSync(tp)) {
    // Match the list's cursor (transcript mtime or later DB modification),
    // not the timestamp inside the last line, which may be earlier.
    const stat = await fs.stat(tp).catch(() => null);
    const parsed = await parseAgyTranscriptFile(tp);
    messages = parsed.messages;
    model = parsed.lastModel;
    updatedAt = stat?.mtime.toISOString() || parsed.lastTimestamp;
    const firstUser = messages.find((m) => m.role === 'user');
    if (firstUser) title = cleanTitle(firstUser.content, 'AGY 历史对话');
  }

  const row = readAgyNativeSummary(convId);
  if (row) {
    if (!title) title = cleanTitle(row.title || row.preview, 'AGY 历史对话');
    const modified = toIsoDate(row.last_modified_time);
    if (modified > updatedAt) updatedAt = modified;
  }

  if (!messages.length && !title && !fssync.existsSync(path.join(AGY_CONV_DIR, `${convId}.pb`))) {
    return null;
  }

  // Strip effort suffix from model for family selector
  const famMatch = model.match(/^(.+)-(none|low|medium|high|xhigh|max)$/i);
  const normModel = famMatch ? famMatch[1] : model;
  const normEffort = famMatch ? famMatch[2].toLowerCase() : 'high';

  return {
    id: convId,
    cliSessionId: convId,
    backend: 'agy',
    title: title || 'AGY 历史对话',
    model: normModel,
    effort: normEffort,
    cwd: parseAgyWorkspaceCwd(row?.workspace_uris),
    updatedAt: updatedAt || new Date().toISOString(),
    messageCount: messages.length,
    running: false,
    source: 'cli',
    messages,
  };
}

/* ==================== 2. Codex Native History (~/.codex/sessions) ==================== */
const codexFileCache = new Map(); // file -> { mtimeMs, size, summary }
const CODEX_FILE_CACHE_MAX = 500;

function contentText(value) {
  if (typeof value === 'string') return value;
  if (Array.isArray(value)) return value.map(contentText).filter(Boolean).join('');
  if (value && typeof value === 'object') {
    if (typeof value.text === 'string') return value.text;
    if (typeof value.output_text === 'string') return value.output_text;
    if (value.content) return contentText(value.content);
  }
  return '';
}

async function walkJsonl(dir) {
  const result = [];
  async function walk(current) {
    let entries = [];
    try {
      entries = await fs.readdir(current, { withFileTypes: true });
    } catch {
      return;
    }
    for (const ent of entries) {
      const full = path.join(current, ent.name);
      if (ent.isDirectory()) await walk(full);
      else if (ent.isFile() && ent.name.endsWith('.jsonl')) result.push(full);
    }
  }
  await walk(dir);
  return result;
}

function isCodexBootstrapUserMessage(body) {
  const s = String(body || '').trim();
  if (!s) return true;
  if (/^#\s*(?:AGENTS|CLAUDE)\.md instructions\b/i.test(s)) return true;
  if (/^<environment_context>[\s\S]*<\/environment_context>$/i.test(s)) return true;
  if (/^<(?:permissions instructions|skills_instructions|INSTRUCTIONS)>[\s\S]*<\/(?:permissions instructions|skills_instructions|INSTRUCTIONS)>$/i.test(s)) {
    return true;
  }
  return false;
}

async function parseCodexJsonl(file, includeMessages = false) {
  const st = await fs.stat(file);
  const cached = codexFileCache.get(file);
  if (!includeMessages && cached && cached.mtimeMs === st.mtimeMs && cached.size === st.size) {
    return cached.summary;
  }

  const fallbackId =
    path.basename(file).match(/([0-9a-f]{8}-[0-9a-f-]{27,})\.jsonl$/i)?.[1] ||
    path.basename(file, '.jsonl');

  let meta = null;
  let lastTimestamp = st.mtime.toISOString();
  let modelName = '';
  let effort = 'high';
  let firstUserTitle = '';
  const messages = [];
  let msgCount = 0;

  // Per-turn 1-to-1 cross-source deduplication so mixed event_msg + response_item streams
  // do not duplicate the same message within a turn, while identical text across
  // different turns (or repeated messages within the same source) is always preserved.
  let seenInTurn = new Map(); // `${role}\0${body}` -> Array<{ sources: Set<string>, msgIndex: number }>
  let seenIdsInTurn = new Set();
  let lastRoleInTurn = '';

  const resetTurn = () => {
    seenInTurn = new Map();
    seenIdsInTurn = new Set();
    lastRoleInTurn = '';
  };

  const recordCodexMessage = (source, role, rawBody, nativeId, createdAt, extraQuestions = null) => {
    const body = String(rawBody || '').trim();
    if (!body && !(Array.isArray(extraQuestions) && extraQuestions.length)) return;
    if (source === 'response_item' && role === 'user' && isCodexBootstrapUserMessage(body)) {
      return;
    }

    const cleanNativeId = nativeId ? String(nativeId).trim() : '';
    const key = `${role}\0${body}`;

    // Always start a new turn when user speaks again after an assistant turn
    // so cross-turn identical prompts are never dropped even without explicit turn events.
    if (role === 'user' && lastRoleInTurn === 'assistant') {
      resetTurn();
    }

    if (cleanNativeId && seenIdsInTurn.has(cleanNativeId)) {
      if (includeMessages && Array.isArray(extraQuestions) && extraQuestions.length) {
        const existing = messages.find((m) => m.nativeId === cleanNativeId || m.id === cleanNativeId);
        if (existing) {
          if (!Array.isArray(existing.questions)) existing.questions = [];
          for (const q of extraQuestions) upsertQuestionGroup(existing.questions, q);
        }
      }
      return;
    }

    const bucket = seenInTurn.get(key);
    const match = bucket ? bucket.find((rec) => !rec.sources.has(source)) : null;
    if (match) {
      match.sources.add(source);
      if (cleanNativeId) {
        seenIdsInTurn.add(cleanNativeId);
        if (includeMessages && match.msgIndex >= 0 && messages[match.msgIndex] && !messages[match.msgIndex].nativeId) {
          messages[match.msgIndex].nativeId = cleanNativeId;
        }
      }
      if (includeMessages && match.msgIndex >= 0 && messages[match.msgIndex] && Array.isArray(extraQuestions) && extraQuestions.length) {
        const target = messages[match.msgIndex];
        if (!Array.isArray(target.questions)) target.questions = [];
        for (const q of extraQuestions) upsertQuestionGroup(target.questions, q);
      }
      return;
    }

    msgCount++;
    if (role === 'user' && !firstUserTitle) firstUserTitle = body;
    lastRoleInTurn = role;
    if (cleanNativeId) seenIdsInTurn.add(cleanNativeId);

    let msgIndex = -1;
    if (includeMessages) {
      msgIndex = messages.length;
      const msg = {
        id: cleanNativeId || `codex-${source === 'event_msg' ? 'ev-' : ''}${msgCount}`,
        nativeId: cleanNativeId || undefined,
        role,
        content: body,
        createdAt,
      };
      if (Array.isArray(extraQuestions) && extraQuestions.length) {
        msg.questions = [];
        for (const q of extraQuestions) upsertQuestionGroup(msg.questions, q);
      }
      messages.push(msg);
    }
    if (bucket) {
      bucket.push({ sources: new Set([source]), msgIndex });
    } else {
      seenInTurn.set(key, [{ sources: new Set([source]), msgIndex }]);
    }
  };

  const stream = fssync.createReadStream(file, { encoding: 'utf8' });
  const rl = readline.createInterface({ input: stream, crlfDelay: Infinity });
  try {
    for await (const line of rl) {
      if (!line.trim()) continue;
      let item;
      try {
        item = JSON.parse(line);
      } catch {
        continue;
      }
      if (!item || typeof item !== 'object') continue;
      if (typeof item.timestamp === 'string') lastTimestamp = item.timestamp;
      const payload = item.payload || {};

      if (item.type === 'session_meta') {
        if (meta) continue;
        if (payload.originator === 'codex-telegram-bot') {
          setLruCache(codexFileCache, file, { mtimeMs: st.mtimeMs, size: st.size, summary: null }, CODEX_FILE_CACHE_MAX);
          return null;
        }
        meta = payload;
        if (payload.model_provider && payload.model) {
          modelName = `${payload.model_provider}/${payload.model}`;
        } else if (payload.model) {
          modelName = String(payload.model);
        }
        if (payload.reasoning_effort) effort = String(payload.reasoning_effort);
        continue;
      }

      if (item.type === 'turn_context') {
        resetTurn();
        if (payload.model) {
          modelName = meta?.model_provider ? `${meta.model_provider}/${payload.model}` : String(payload.model);
          if (payload.effort) effort = String(payload.effort);
        }
        continue;
      }

      if (
        item.type === 'event_msg' &&
        (payload.type === 'task_started' ||
          payload.type === 'turn_started' ||
          payload.type === 'task_complete' ||
          payload.type === 'turn_complete')
      ) {
        resetTurn();
        continue;
      }

      // Format A: item_completed
      if (payload.type === 'item_completed' && payload.item) {
        const d = payload.item;
        const kind = String(d.type || '').toLowerCase();
        const role = kind.includes('user')
          ? 'user'
          : kind.includes('agentmessage') || kind.includes('agent_message')
            ? 'assistant'
            : null;
        if (!role) continue;
        let extraQuestions = null;
        if (role === 'assistant' && Array.isArray(d.questions) && d.questions.length) {
          const qg = buildAsyncQuestionGroupFromCodexItem(d, {
            turnId: String(payload.turn_id || ''),
          });
          if (qg) extraQuestions = [qg];
        }
        recordCodexMessage(
          'item_completed',
          role,
          contentText(d.content || d.text),
          d.id || '',
          item.timestamp || lastTimestamp,
          extraQuestions
        );
        continue;
      }

      // Format B: event_msg user_message / agent_message
      if (item.type === 'event_msg' && (payload.type === 'user_message' || payload.type === 'agent_message')) {
        const role = payload.type === 'user_message' ? 'user' : 'assistant';
        recordCodexMessage(
          'event_msg',
          role,
          contentText(payload.message || payload.text),
          payload.id || '',
          item.timestamp || lastTimestamp
        );
        continue;
      }

      // Format C: response_item message fallback / mixed streams
      if (item.type === 'response_item' && payload.type === 'message') {
        const role = payload.role === 'user' || payload.role === 'assistant' ? payload.role : null;
        if (!role) continue;
        recordCodexMessage(
          'response_item',
          role,
          contentText(payload.content ?? payload.text ?? payload.message),
          payload.id || '',
          item.timestamp || lastTimestamp
        );
      }
    }
  } finally {
    rl.close();
    stream.destroy();
  }

  const id = String(meta?.id || fallbackId);
  const summary = {
    id,
    cliSessionId: id,
    backend: 'codex',
    title: cleanTitle(firstUserTitle, 'Codex 历史对话'),
    model: modelName ? `CLI · ${modelName}` : 'CLI · codex',
    rawModel: modelName,
    modelProvider: String(meta?.model_provider || ''),
    effort,
    cwd: meta?.cwd || '',
    updatedAt: toIsoDate(lastTimestamp),
    messageCount: msgCount,
    running: false,
    source: 'cli',
    _file: file,
  };

  setLruCache(codexFileCache, file, { mtimeMs: st.mtimeMs, size: st.size, summary }, CODEX_FILE_CACHE_MAX);
  if (includeMessages) {
    return {
      ...summary,
      model: modelName || '',
      messages,
    };
  }
  return summary;
}

async function listCodexNativeSessions(limit = MAX_HISTORY_LIST, includeIds = null) {
  const hidden = (await readHiddenMap()).codex;
  const includeSet = includeIds instanceof Set && includeIds.size ? includeIds : null;
  const files = await walkJsonl(CODEX_SESSIONS_DIR);
  const fileSet = new Set(files);
  for (const cachedPath of codexFileCache.keys()) {
    if (!fileSet.has(cachedPath)) codexFileCache.delete(cachedPath);
  }

  const byId = new Map();

  for (const f of files) {
    try {
      const s = await parseCodexJsonl(f, false);
      if (!s || !s.id || hidden.has(s.id) || s.messageCount === 0) continue;
      const existing = byId.get(s.id);
      if (!existing || s.updatedAt > existing.updatedAt) {
        byId.set(s.id, s);
      }
    } catch {}
  }

  const sorted = [...byId.values()].sort((a, b) => String(b.updatedAt).localeCompare(String(a.updatedAt)));
  const top = sorted.slice(0, limit);
  if (!includeSet) return top;
  const topIds = new Set(top.map((x) => x.id));
  for (const item of sorted) {
    if (includeSet.has(item.id) && !topIds.has(item.id)) {
      top.push(item);
      topIds.add(item.id);
    }
  }
  return top;
}

async function readCodexNativeSessionDetail(sessionId) {
  if (await isNativeHidden('codex', sessionId)) return null;
  // Check cache first
  for (const entry of codexFileCache.values()) {
    if (entry.summary?.id === sessionId && fssync.existsSync(entry.summary._file)) {
      return parseCodexJsonl(entry.summary._file, true);
    }
  }
  // Scan directory if not yet cached
  const files = await walkJsonl(CODEX_SESSIONS_DIR);
  for (const f of files) {
    try {
      const s = await parseCodexJsonl(f, false);
      if (s?.id === sessionId) {
        return parseCodexJsonl(f, true);
      }
    } catch {}
  }
  return null;
}

/* ==================== 3. Hermes Native History (~/.hermes/state.db) ==================== */
async function listHermesNativeSessions(limit = MAX_HISTORY_LIST, includeIds = null) {
  const hidden = (await readHiddenMap()).hermes;
  const includeSet = includeIds instanceof Set && includeIds.size ? includeIds : null;
  const db = openReadOnlyDb(HERMES_DB);
  if (!db) return [];

  try {
    const rows = db
      .prepare(`
        SELECT id, source, title, model, message_count, started_at, last_activity_at, ended_at
        FROM sessions
        WHERE COALESCE(archived, 0) = 0
          AND COALESCE(auto_archived, 0) = 0
          AND COALESCE(hidden, 0) = 0
          AND parent_session_id IS NULL
          AND source NOT IN ('cron', 'subagent', 'acp')
          AND NOT (source = 'oneshot' AND (title IS NULL OR TRIM(title) = ''))
          AND COALESCE(message_count, 0) > 0
        ORDER BY COALESCE(last_activity_at, ended_at, started_at) DESC
        LIMIT ?
      `)
      .all(limit);

    const out = [];
    const seen = new Set();
    const firstUserStmt = db.prepare(
      "SELECT content FROM messages WHERE session_id = ? AND role = 'user' ORDER BY id ASC LIMIT 1"
    );

    const pushRow = (r) => {
      const id = String(r.id || '');
      if (!id || hidden.has(id) || seen.has(id)) return;
      seen.add(id);
      let title = String(r.title || '').trim();
      if (!title) {
        try {
          const firstUser = firstUserStmt.get(id);
          title = cleanTitle(firstUser?.content, `Hermes (${r.source})`);
        } catch {
          title = `Hermes (${r.source})`;
        }
      }
      const ts = r.last_activity_at || r.ended_at || r.started_at;
      out.push({
        id,
        cliSessionId: id,
        backend: 'hermes',
        title: cleanTitle(title, 'Hermes 历史对话'),
        model: r.model ? `CLI · ${r.model}` : 'CLI · hermes',
        effort: 'default',
        updatedAt: toIsoDate(ts),
        messageCount: Number(r.message_count || 0),
        running: false,
        source: String(r.source || 'cli'),
      });
    };

    for (const r of rows) pushRow(r);

    if (includeSet) {
      const missing = [...includeSet].filter((id) => id && !seen.has(id) && !hidden.has(id));
      if (missing.length) {
        const byIdStmt = db.prepare(`
          SELECT id, source, title, model, message_count, started_at, last_activity_at, ended_at
          FROM sessions
          WHERE id = ?
            AND COALESCE(archived, 0) = 0
            AND COALESCE(auto_archived, 0) = 0
            AND COALESCE(hidden, 0) = 0
        `);
        for (const id of missing) {
          try {
            const extra = byIdStmt.get(id);
            if (extra) pushRow(extra);
          } catch {}
        }
      }
    }
    return out;
  } finally {
    db.close();
  }
}

async function readHermesNativeSessionDetail(sessionId) {
  if (await isNativeHidden('hermes', sessionId)) return null;
  const db = openReadOnlyDb(HERMES_DB);
  if (!db) return null;

  try {
    const row = db
      .prepare(`
        SELECT id, source, title, model, started_at, last_activity_at, ended_at, archived, auto_archived, hidden
        FROM sessions
        WHERE id = ?
      `)
      .get(sessionId);

    if (!row) return null;
    if (row.archived || row.auto_archived || row.hidden) return null;

    const rawMsgs = db
      .prepare(`
        SELECT id, role, content, tool_name, tool_calls, timestamp
        FROM messages
        WHERE session_id = ?
        ORDER BY id ASC
      `)
      .all(sessionId);

    const messages = [];
    let pendingSteps = [];

    for (const m of rawMsgs) {
      const role = String(m.role || '');
      if (role === 'user') {
        pendingSteps = [];
        const text = String(m.content || '').trim();
        if (!text) continue;
        messages.push({
          id: `hermes-${m.id}`,
          role: 'user',
          content: text,
          createdAt: toIsoDate(m.timestamp),
        });
        continue;
      }

      if (role === 'tool') {
        pendingSteps.push({
          kind: 'tool',
          title: String(m.tool_name || 'tool'),
          detail: String(m.content || '').trim().slice(0, 400),
          status: 'done',
        });
        continue;
      }

      if (role === 'assistant') {
        if (m.tool_calls) {
          try {
            const tcs = JSON.parse(m.tool_calls);
            if (Array.isArray(tcs)) {
              for (const tc of tcs) {
                const fn = tc?.function || tc;
                if (fn?.name) {
                  pendingSteps.push({
                    kind: 'tool',
                    title: String(fn.name),
                    detail: String(fn.arguments || '').slice(0, 400),
                    status: 'done',
                  });
                }
              }
            }
          } catch {}
        }
        const text = String(m.content || '').trim();
        if (text) {
          messages.push({
            id: `hermes-${m.id}`,
            role: 'assistant',
            content: text,
            createdAt: toIsoDate(m.timestamp),
            steps: pendingSteps.length ? [...pendingSteps] : undefined,
          });
          pendingSteps = [];
        }
      }
    }

    const firstUser = messages.find((x) => x.role === 'user');
    const title = cleanTitle(row.title || firstUser?.content, 'Hermes 历史对话');
    const ts = row.last_activity_at || row.ended_at || row.started_at;

    return {
      id: String(row.id),
      cliSessionId: String(row.id),
      backend: 'hermes',
      title,
      model: row.model ? String(row.model) : 'default',
      effort: 'default',
      updatedAt: toIsoDate(ts),
      messageCount: messages.length,
      running: false,
      source: String(row.source || 'cli'),
      messages,
    };
  } finally {
    db.close();
  }
}

/* ==================== Unified Public API ==================== */
export async function listNativeHistorySessions(backend, options = {}) {
  const rawLimit = Number(options?.limit ?? MAX_HISTORY_LIST);
  const limit = Number.isFinite(rawLimit) && rawLimit > 0 ? Math.min(Math.floor(rawLimit), 100000) : MAX_HISTORY_LIST;
  const includeIds = Array.isArray(options?.includeIds) && options.includeIds.length
    ? new Set(options.includeIds.map(String))
    : null;
  try {
    if (backend === 'agy') return await listAgyNativeSessions(limit, includeIds);
    if (backend === 'codex') return await listCodexNativeSessions(limit, includeIds);
    if (backend === 'hermes') return await listHermesNativeSessions(limit, includeIds);
  } catch (err) {
    console.warn(`[one-ui] listNativeHistorySessions(${backend}) warning:`, err?.message || err);
  }
  return [];
}

export async function readNativeHistoryDetail(backend, nativeId) {
  try {
    if (backend === 'agy') return await readAgyNativeSessionDetail(nativeId);
    if (backend === 'codex') return await readCodexNativeSessionDetail(nativeId);
    if (backend === 'hermes') return await readHermesNativeSessionDetail(nativeId);
  } catch (err) {
    console.warn(`[one-ui] readNativeHistoryDetail(${backend}/${nativeId}) warning:`, err?.message || err);
  }
  return null;
}
