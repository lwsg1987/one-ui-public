// Owned by the web service. Workers write their normal session receipts, never queue state.
import { DatabaseSync } from 'node:sqlite';
import { chmodSync, mkdirSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { HttpError, backendOf, sendMessage, recordedSendReceipt, respondToQuestion, verifyMessageAttachments, setQueuedSessionInspector } from './adapters.mjs';
import { isValidSessionId, readStoredSession } from './store.mjs';
import { isSessionRunning, onRunSettled } from './runners.mjs';
import { reconcilePendingReceipt } from './run_registry.mjs';
import { getAutoArchiveEntry } from './auto_archive.mjs';
import { getDefaultVault } from './vault.mjs';

const keyOf = (backend, sid) => backend + ':' + sid;
const validId = id => typeof id === 'string' && /^[a-zA-Z0-9_-]{8,80}$/.test(id);
const dir = fileURLToPath(new URL('../data/queue/', import.meta.url));
const conflict = message => new HttpError(409, message, { code: 'QUEUE_CHANGED' });

export function createMessageQueue() {
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const db = new DatabaseSync(dir + 'messages.db');
  chmodSync(dir + 'messages.db', 0o600);
  db.exec(`PRAGMA busy_timeout=3000; PRAGMA synchronous=FULL;
    CREATE TABLE IF NOT EXISTS queues (name TEXT PRIMARY KEY, payload BLOB NOT NULL);
    CREATE TABLE IF NOT EXISTS cancelled (name TEXT, id TEXT, at INTEGER, PRIMARY KEY(name,id));`);
  const read = db.prepare('SELECT payload FROM queues WHERE name=?');
  const put = db.prepare('INSERT OR REPLACE INTO queues VALUES(?,?)');
  const drop = db.prepare('DELETE FROM queues WHERE name=?');
  const cancelled = db.prepare('SELECT 1 FROM cancelled WHERE name=? AND id=?');
  const remember = db.prepare('INSERT OR REPLACE INTO cancelled VALUES(?,?,?)');
  db.prepare('DELETE FROM cancelled WHERE at < ?').run(Date.now() - 30 * 86400000);
  const pending = new Set(db.prepare('SELECT name FROM queues').all().map(r => r.name));
  const parked = new Set();
  const locks = new Map();
  const timers = new Map();
  const sending = new Map();
  const pendingStops = new Map();
  let revision = randomUUID();
  let stopping = false;

  // Serialize web mutations, the dispatch decision and delivery per session, independently
  // of the worker's session-file lock. Never hold a SQLite transaction across an await.
  function serial(backend, sid, work) {
    backendOf(backend);
    if (!isValidSessionId(sid)) throw new HttpError(400, '非法的会话 ID');
    const key = keyOf(backend, sid);
    const job = (locks.get(key) || Promise.resolve()).catch(() => {}).then(() => work(key));
    locks.set(key, job);
    return job.finally(() => { if (locks.get(key) === job) locks.delete(key); });
  }

  function load(key) {
    const row = read.get(key);
    return row ? getDefaultVault().openQueue(key, row.payload) : { items: [], paused: '' };
  }

  function save(key, q) {
    if (q.items.length) {
      const data = getDefaultVault().sealQueue(key, q);
      if (data.length > 12 * 1024 * 1024) throw new HttpError(413, '会话队列过大');
      put.run(key, data);
      pending.add(key);
      const head = q.items[0];
      if (head.editing || (q.paused && !head.checkReceipt)) parked.add(key);
      else parked.delete(key);
    } else {
      drop.run(key);
      pending.delete(key);
      parked.delete(key);
    }
    revision = randomUUID();
  }

  function view(key) {
    const { items, paused } = load(key);
    return { items, paused, revision };
  }

  function wake(backend, sid, delay = 100) {
    const key = keyOf(backend, sid);
    if (stopping || !pending.has(key) || timers.has(key)) return;
    const timer = setTimeout(() => {
      timers.delete(key);
      if (stopping || isSessionRunning(backend, sid)) return;
      void serial(backend, sid, () => dispatch(backend, sid)).catch(err => {
        console.error('[one-ui] queue reconciliation failed:', err.code || err.name);
      });
    }, delay);
    timers.set(key, timer);
    timer.unref();
  }

  async function acknowledge(backend, sid, key, q) {
    const answer = q.items[0].questionReply;
    if (answer?.messageId) {
      await respondToQuestion(backend, sid, { ...answer, mode: 'history' }).catch(() => {});
    }
    q.items.shift();
    if (q.paused === '送达待确认') q.paused = '';
    save(key, q);
    wake(backend, sid);
  }

  const sendStopped = () => new HttpError(409, '发送已取消', { code: 'SEND_CANCELLED' });

  async function withSend(key, send) {
    if (pendingStops.has(key)) throw sendStopped();
    const controller = new AbortController();
    sending.set(key, controller);
    try { return await send(controller.signal); }
    finally { sending.delete(key); }
  }

  function dispatch(backend, sid, manual = null) {
    const key = keyOf(backend, sid);
    if (stopping || pendingStops.has(key) || !pending.has(key) || isSessionRunning(backend, sid)) return;
    return withSend(key, signal => dispatchHead(backend, sid, key, manual, signal));
  }

  async function dispatchHead(backend, sid, key, manual, signal) {
    const q = load(key);
    const head = q.items[0];
    if (!head || head.editing || (q.paused && !manual && !head.checkReceipt)) {
      parked.add(key);
      return;
    }
    let session = await readStoredSession(backend, sid);
    if (!session) return dropSession(key);
    let receipt = session.messages.find(m => m.clientMessageId === head.id);
    if (await reconcilePendingReceipt(backend, sid, receipt)) {
      session = await readStoredSession(backend, sid);
      if (!session) return dropSession(key);
      receipt = session.messages.find(m => m.clientMessageId === head.id);
    }
    if (receipt?.dispatchStatus === 'accepted') return acknowledge(backend, sid, key, q);
    const pause = reason => {
      if (q.paused === reason) return;
      q.paused = reason;
      save(key, q);
    };
    if (receipt?.dispatchStatus === 'pending') {
      head.checkReceipt = true;
      return pause('送达待确认');
    }
    if (head.checkReceipt && !manual) {
      delete head.checkReceipt;
      return pause('未确认发送，等待重试');
    }
    if (await getAutoArchiveEntry(backend, sid)) {
      if (manual) throw conflict('请先恢复已归档会话');
      return pause('会话已归档');
    }
    const last = session.messages.at(-1);
    if (!manual && !head.waitingForCapacity && (last?.role !== 'assistant' || last.status !== 'ok')) {
      return pause(last?.status === 'cancelled' ? '已停止' : last?.status === 'error' ? '执行失败' : '上一轮未确认完成');
    }
    if (signal.aborted || stopping || isSessionRunning(backend, sid)) return;
    // Record intent before crossing the worker boundary. A crash is reconciled
    // with the same clientMessageId; never blindly replay an uncertain launch.
    q.paused = '';
    head.checkReceipt = true;
    save(key, q);
    try {
      const inherit = manual?.inherit === true;
      await sendMessage(backend, sid, {
        clientMessageId: head.id, text: head.text, attachments: head.attachments,
        model: inherit ? '' : head.model, effort: inherit ? '' : head.effort,
        maskReviewCandidates:head.maskReviewCandidates,
        reviewExceptions: head.reviewExceptions, codexSwitch: manual?.codexSwitch ?? head.codexSwitch,
      }, { signal });
    } catch (err) {
      const code = err.details?.code || err.code;
      if (code !== 'SEND_PENDING') delete head.checkReceipt;
      if (code === 'SESSION_BUSY' || code === 'MAX_RUNS_EXCEEDED') {
        save(key, q);
        return;
      }
      q.paused = code === 'SEND_PENDING' ? '送达待确认'
        : code === 'SEND_CANCELLED' ? '已停止'
        : (err.details?.codexSwitch || code === 'CODEX_UNKNOWN_SOURCE') ? '需确认模型切换'
        : '发送失败，等待重试';
      save(key, q);
      if (manual) throw err;
      return;
    }
    await acknowledge(backend, sid, key, q);
  }

  async function change(backend, sid, data) {
    return serial(backend, sid, key => applyChange(backend, sid, key, data));
  }

  async function submit(backend, sid, payload) {
    const id = payload?.clientMessageId || randomUUID();
    return serial(backend, sid, async key => {
      const q = load(key);
      if (q.items.some(i=>i.id===id)) return { queued:true, clientMessageId:id };
      if (q.items.length) {
        const receipt = recordedSendReceipt(backend, sid, await readStoredSession(backend, sid), id);
        if (receipt) return receipt;
        throw conflict('该会话有排队消息，请等待队列处理');
      }
      try {
        return await withSend(key, signal => sendMessage(backend, sid, { ...payload, clientMessageId:id }, { signal }));
      }
      catch (err) {
        if (err.details?.code !== 'MAX_RUNS_EXCEEDED' || q.items.length || !validId(id)) throw err;
        await applyChange(backend, sid, key, { ...payload, rawText:payload.text, action:'add', id }, true);
        return { queued:true, clientMessageId:id };
      }
    });
  }

  async function applyChange(backend, sid, key, data, capacity=false) {
    const { action, id } = data || {};
    if (!validId(id)) throw new HttpError(400, '非法的排队消息标识');
    const q = load(key);
    const index = q.items.findIndex(i => i.id === id);
    const item = q.items[index];
    if (action === 'add') {
      if (item || cancelled.get(key, id)) return view(key);
      const session = await readStoredSession(backend, sid);
      if (!session) throw new HttpError(404, '会话不存在');
      if (session.messages.some(m => m.clientMessageId === id)) return view(key);
      if (q.items.length >= 100) throw new HttpError(409, '排队消息已达 100 条');
      const rawText = String(data.rawText ?? data.text ?? '').trim();
      const attachments = await verifyMessageAttachments(backend, data.attachments);
      if (!rawText && !attachments.length) throw new HttpError(400, '消息内容不能为空');
      const questionReply = data.questionReply?.mode === 'history' ? data.questionReply : undefined;
      if (questionReply && q.items.some(i => i.questionId === questionReply.questionId)) {
        throw conflict('这个问题已有排队回答');
      }
      const reviewExceptions = Array.isArray(data.reviewExceptions?.refs) ? data.reviewExceptions : undefined;
      q.items.push({
        ...(capacity ? { waitingForCapacity:true, codexSwitch:data.codexSwitch } : {}),
        maskReviewCandidates: data.maskReviewCandidates === true,
        id, clientMessageId: id, rawText, text: rawText || '请查看我上传的附件。', attachments,
        model: String(data.model || ''), effort: String(data.effort || ''), reviewExceptions,
        questionReply, questionId: questionReply?.questionId, createdAt: new Date().toISOString(), version: 1,
      });
    } else {
      // An offline tab may have lost the enqueue response. Cancel by ID
      // only when it has not been delivered or edited elsewhere.
      if (action === 'remove' && data.unconfirmed && !item) {
        const session = await readStoredSession(backend, sid);
        if (session?.messages.some(m => m.clientMessageId === id)) throw conflict('消息已提交，请检查会话');
        remember.run(key, id, Date.now());
        return view(key);
      }
      if (!item || item.version !== data.version) throw conflict('排队消息已变化，请核对最新状态');
      if (action === 'send') {
        if (index !== 0 || item.editing || isSessionRunning(backend, sid)) throw conflict('请按顺序等待当前任务结束');
        await dispatch(backend, sid, data);
        return view(key);
      }
      if (item.checkReceipt) throw conflict('送达状态待确认，暂不能修改');
      item.version++;
      switch (action) {
        case 'remove':
          db.exec('BEGIN IMMEDIATE');
          try {
            remember.run(key, id, Date.now());
            q.items.splice(index, 1);
            save(key, q);
            db.exec('COMMIT');
          } catch (err) { db.exec('ROLLBACK'); throw err; }
          wake(backend, sid);
          return view(key);
        case 'edit':
          if (q.items.some(i => i.editing)) throw conflict('请先完成当前编辑');
          item.editing = true;
          break;
        case 'cancel-edit': delete item.editing; break;
        case 'restore-protection': delete item.reviewExceptions; break;
        case 'save-edit': {
          if (!item.editing) throw conflict('消息未进入编辑状态');
          const text = String(data.rawText ?? '').trim();
          if (!text && !item.attachments.length) throw new HttpError(400, '消息内容不能为空');
          if (text !== item.rawText) {
            delete item.reviewExceptions;
            delete item.questionId;
            delete item.questionReply;
            item.rawText = text;
            item.text = text || '请查看我上传的附件。';
          }
          delete item.editing;
          break;
        }
        default: throw new HttpError(400, '未知队列操作');
      }
    }
    save(key, q);
    wake(backend, sid);
    return view(key);
  }

  function dropSession(key) {
    if (!pending.has(key)) return;
    drop.run(key);
    pending.delete(key);
    parked.delete(key);
    revision = randomUUID();
  }

  function control(backend, sid, action, fn) {
    if (action === 'stop') {
      backendOf(backend);
      if (!isValidSessionId(sid)) throw new HttpError(400, '非法的会话 ID');
      const key = keyOf(backend, sid);
      const activeSend = sending.get(key);
      activeSend?.abort(sendStopped());
      // Stop the current run immediately. Queue persistence still follows the
      // serial order so it cannot overwrite an in-flight dispatch receipt.
      const stop = Promise.resolve(fn());
      const persist = serial(backend, sid, async () => {
        try {
          await stop;
          if (pending.has(key)) {
            const q = load(key);
            q.paused = '已停止';
            save(key, q);
          }
        } finally {
          if (pendingStops.get(key) === persist) pendingStops.delete(key);
        }
      });
      pendingStops.set(key, persist);
      void persist.catch(err => console.error('[one-ui] queue stop failed:', err.code || err.name));
      return stop.then(result => ({ ...result, stopped: Boolean(activeSend || result.stopped) }));
    }
    return serial(backend, sid, async key => {
      if (pending.has(key)) {
        const q = load(key);
        if (action === 'archive' || action === 'delete') {
          q.paused = '会话已归档或删除';
          save(key, q);
        }
      }
      const result = await fn();
      if (action === 'delete') dropSession(key);
      return result;
    });
  }

  setQueuedSessionInspector((b, id) => pending.has(keyOf(b, id)));
  const off = onRunSettled((b, id) => {
    wake(b,id);
    for (const key of pending) if (key.startsWith(b+':') && !parked.has(key)) wake(b,key.slice(b.length+1));
  });
  function reconcile() {
    for (const key of pending) {
      const [b, id] = key.split(':');
      if (!parked.has(key) && !locks.has(key) && !isSessionRunning(b, id)) wake(b, id, 0);
    }
  }
  const sweep = setInterval(reconcile, 5000);
  sweep.unref();
  reconcile();
  return {
    get revision() { return revision; },
    get: (b, id) => serial(b, id, view),
    change, control, submit,
    shutdown() {
      stopping = true;
      off();
      clearInterval(sweep);
      for (const timer of timers.values()) clearTimeout(timer);
      return Promise.allSettled([...locks.values()]);
    },
  };
}
