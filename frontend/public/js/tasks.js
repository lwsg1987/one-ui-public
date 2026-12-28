import { refreshServerQueue } from './server-queue.js';
import { api } from './api.js';
import { nextResourceSeq, isLatestResourceSeq } from './cache.js';
import { backendLabel } from './config.js';
import { toast } from './diagnostics.js';
import { el } from './dom.js';
import { getLastCompletedAt, markAgentSessionRunning, notifyAgentCompleted } from './notify.js';
import { loadSession, switchBackend, refreshVisibleReply } from './sessions.js';
import { renderSessions, loadSessions } from './sidebar.js';
import { pauseQueueAutoDrain, recoverQueuedSession, setRunning, stopEvents, syncSessionState } from './sse.js';
import { state, enabledBackendList } from './state.js';
import { syncReadState } from './read-state.js';
import { esc, fmtTime, sessionCacheKey } from './utils.js';

function renderRunningTasks() {
  const tasks = [...state.runningTasks].sort((a, b) =>
    String(b.updatedAt || '').localeCompare(String(a.updatedAt || ''))
  );
  el.tasksBadge.textContent = String(tasks.length);
  el.tasksBadge.classList.toggle('hidden', tasks.length === 0);
  if (el.tasksModal.classList.contains('hidden')) return;
  el.tasksMeta.textContent = tasks.length
    ? `当前有 ${tasks.length} 个智能体任务正在执行`
    : '当前没有正在执行的任务';

  if (!tasks.length) {
    el.tasksBody.innerHTML = '<div class="task-empty">当前没有正在运行的任务</div>';
    return;
  }

  el.tasksBody.innerHTML = tasks.map((task) => `
    <div class="task-row" data-task-row="${esc(`${task.backend}:${task.id}`)}">
      <div class="task-backend"><span class="dot ok"></span>${esc(backendLabel(task.backend))}</div>
      <div class="task-main">
        <div class="task-title" title="${esc(task.title || '未命名任务')}">${esc(task.title || '未命名任务')}</div>
        <div class="task-meta"><span>最近更新 ${esc(fmtTime(task.updatedAt))}</span><span>${esc(task.model || '默认模型')}</span></div>
      </div>
      <div class="task-actions">
        <button class="task-action-btn" type="button" data-task-open="${esc(task.backend)}" data-task-id="${esc(task.id)}">打开</button>
        <button class="task-action-btn danger" type="button" data-task-stop="${esc(task.backend)}" data-task-id="${esc(task.id)}">停止</button>
      </div>
    </div>
  `).join('');

  el.tasksBody.querySelectorAll('[data-task-open]').forEach((button) => {
    button.onclick = async () => {
      const backend = button.dataset.taskOpen;
      const sid = button.dataset.taskId;
      closeTasksModal();
      if (backend !== state.backend) {
        await switchBackend(backend, { targetSessionId: sid });
      } else {
        await loadSession(sid);
      }
    };
  });

  el.tasksBody.querySelectorAll('[data-task-stop]').forEach((button) => {
    button.onclick = async () => {
      const backend = button.dataset.taskStop;
      const sid = button.dataset.taskId;
      const key = sessionCacheKey(backend, sid);
      button.disabled = true;
      state.manualStopBySession.add(key);
      pauseQueueAutoDrain(key);
      try {
        await api(`/api/${backend}/sessions/${encodeURIComponent(sid)}/stop`, {
          method: 'POST',
          body: '{}',
        });
        state.prevRunningTaskMap.delete(key);
        if (state.backend === backend && state.current?.id === sid) {
          stopEvents();
          setRunning(false, '已停止');
        }
        toast(`已停止 ${backendLabel(backend)} 任务`, 'info');
        await refreshRunningTasks();
      } catch (err) {
        toast(`停止任务失败：${err.message}`, 'error');
        button.disabled = false;
      } finally {
        state.manualStopBySession.delete(key);
      }
    };
  });
}

let sessionsSettledDuringPoll = null;
const settledTaskStarts = new Map();

export function clearRunningTask(backend, sid) {
  const key = sessionCacheKey(backend, sid);
  sessionsSettledDuringPoll?.add(key);
  state.prevRunningTaskMap.delete(key);
  const task = state.runningTasks.find((item) => item.backend === backend && item.id === sid);
  if (!task) return;
  if (task.startedAt) {
    settledTaskStarts.delete(key);
    settledTaskStarts.set(key, task.startedAt);
    if (settledTaskStarts.size > 400) {
      settledTaskStarts.delete(settledTaskStarts.keys().next().value);
    }
  }
  state.runningTasks = state.runningTasks.filter((item) => item !== task);
  renderRunningTasks();
  renderSessions();
}

export async function refreshRunningTasks(background = false) {
  if (document.hidden || (background && sessionsSettledDuringPoll)) return;
  const seq = nextResourceSeq('tasks');
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 4500);
  const settledSessions = new Set();
  sessionsSettledDuringPoll = settledSessions;
  const fetchStartedAt = Date.now();
  try {
    const res = await fetch('/api/tasks', {
      signal: controller.signal,
      headers: { 'X-Requested-With': 'one-ui', Accept: 'application/json' },
    });
    if (!res.ok) throw new Error('任务状态不可用');
    const data = await res.json();
    if (!isLatestResourceSeq('tasks', seq)) return;
    if (!Array.isArray(data?.tasks) || controller.signal.aborted) throw new Error('任务状态无效');
    el.tasksBtn.classList.remove('is-stale');
    el.tasksBtn.title = '查看所有正在运行的任务';
    const enabled = new Set(enabledBackendList().map(([id]) => id));
    const nextTasks = [];
    const nextMap = new Map();
    for (const task of data.tasks) {
      if (!task || !enabled.has(task.backend)) continue;
      const key = sessionCacheKey(task.backend, task.id);
      // A stale task response can still include the completed run.
      if (task.startedAt && task.startedAt === settledTaskStarts.get(key)) continue;
      if (settledSessions.has(key) || getLastCompletedAt(key) >= fetchStartedAt) continue;
      nextTasks.push(task);
      nextMap.set(key, task);
      markAgentSessionRunning(key, { observedAt: fetchStartedAt });
    }
    void syncReadState(data.readRevision);
    if (data.queueRevision) refreshServerQueue(state.backend, state.current?.id, data.queueRevision);
    const changedBackends = new Set();
    for (const [key, task] of nextMap) {
      if (!state.prevRunningTaskMap.has(key)) changedBackends.add(task.backend);
    }
    const tasksChanged = nextMap.size !== state.runningTasks.length ||
      state.runningTasks.some((task) => !nextMap.has(sessionCacheKey(task.backend, task.id)));
    for (const [key, prevTask] of state.prevRunningTaskMap.entries()) {
      if (nextMap.has(key) || !enabled.has(prevTask.backend)) continue;
      // Completion is not a read receipt. Resolve it against the saved reply.
      changedBackends.add(prevTask.backend);
      if (!state.manualStopBySession.has(key)) {
        notifyAgentCompleted({ key });
      }
    }
    state.prevRunningTaskMap = nextMap;
    state.runningTasks = nextTasks;
    const currentKey = state.current?.id ? sessionCacheKey(state.backend, state.current.id) : '';
    const currentTask = currentKey ? nextMap.get(currentKey) : null;
    if (
      currentTask &&
      !state.running &&
      !state.navigating &&
      !state.sending &&
      !state.stopping
    ) {
      setRunning(true, currentTask.statusLabel || '正在执行…');
      if (!state.source) {
        void syncSessionState(state.backend, state.current.id, state.navToken, state.runToken, true);
      }
    } else if (!currentTask) {
      // Reconcile queued sends even if the terminal SSE frame or its detail request was lost.
      void recoverQueuedSession();
    }
    renderRunningTasks();
    if (tasksChanged) renderSessions();
    for (const backend of changedBackends) {
      void loadSessions(backend).then(refreshVisibleReply).catch(() => {});
    }
    refreshVisibleReply();
  } catch {
    if (!isLatestResourceSeq('tasks', seq)) return;
    el.tasksBtn.classList.add('is-stale');
    el.tasksBtn.title = '任务刷新失败，状态可能已过期';
    el.tasksMeta.textContent = el.tasksBtn.title;
  } finally {
    clearTimeout(timer);
    if (sessionsSettledDuringPoll === settledSessions) sessionsSettledDuringPoll = null;
  }
}

export function openTasksModal() {
  el.tasksModal.classList.remove('hidden');
  renderRunningTasks();
  if (el.tasksBtn.classList.contains('is-stale')) el.tasksMeta.textContent = el.tasksBtn.title;
  void refreshRunningTasks();
}

export function closeTasksModal() {
  el.tasksModal.classList.add('hidden');
}
