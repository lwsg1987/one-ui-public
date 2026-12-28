import { filterBackends } from './config.js';
import { readSettings, getInitialBackend, loadPendingSendQueues } from './storage.js';
import { sessionCacheKey, getTimeZone, setActiveTimeZone } from './utils.js';

const initialSettings = readSettings();
if (initialSettings.timeZone) {
  setActiveTimeZone(initialSettings.timeZone);
}

class ComposerState {
  // The current session is the only authority for which draft can be sent.
  attachmentDrafts = new Map();
  get attachmentKey() { return sessionCacheKey(this.backend, this.current?.id || ''); }
  get pendingAttachments() { return this.attachmentDrafts.get(this.attachmentKey)?.files || []; }
  set pendingAttachments(files) {
    const key = this.attachmentKey;
    const draft = this.attachmentDrafts.get(key) || { uploads: 0 };
    draft.files = files;
    if (files.length || draft.uploads) this.attachmentDrafts.set(key, draft);
    else this.attachmentDrafts.delete(key);
  }
  get uploadingCount() { return this.attachmentDrafts.get(this.attachmentKey)?.uploads || 0; }
}

export const state = Object.assign(new ComposerState(), {
  backend: getInitialBackend(initialSettings),
  settings: initialSettings,
  backends: {},
  current: null,
  models: [],
  defaultModel: '',
  defaultEffort: 'high',
  efforts: [],
  effortLabels: {},
  running: false,
  runningLabel: '',
  navigating: false,
  sending: false,
  stopping: false,
  composerOpSeq: 0,
  manualStopBySession: new Set(),
  awaitingQueueCompletion: new Set(),
  pendingAutoDrainSessions: new Set(),
  queuedMessagesBySession: loadPendingSendQueues(),
  sendModeMenuOpen: false,
  sendModeActive: 'queue',
  creatingChat: null,
  creatingChatBackend: '',
  ensuringEmptyChat: null,
  prevRunningTaskMap: new Map(),
  source: null,
  sseRetryCount: 0,
  navToken: 0,
  runToken: 0,
  streamBubbleEl: null,
  streamMsgRef: null,
  streamQuestionsEl: null,
  streamRafId: null,
  streamThrottleTimer: null,
  streamPendingScroll: false,
  workspaceDir: '',
  stopFallbackTimer: null,
  searchQuery: '',
  showArchived: false,
  handoffTarget: '',
  handoffBackend: '',
  handoffSessionId: '',
  connectionLost: false,
  runningTasks: [],
  tasksTimer: null,
  quotaTimeTimer: null,
  recentArchiveTimer: null,
  messageSearch: { query: '', matches: [], index: 0 },
  lastDiagnostic: null,
  loadingSessionId: '',
  sessionDetails: new Map(),
  sessionDetailRequests: new Map(),
  sessionMutationEpochs: new Map(),
  resourceSeq: new Map(),
  prefetchInflight: 0,
  sessionsByBackend: new Map(),
  listErrors: new Set(),
  modelsByBackend: new Map(),
  modelsFetchedAt: new Map(),
  refreshingBackends: new Set(),
  quotaByBackend: new Map(),
  lastSessionsRenderKey: '',
  lastModelsKey: '',
  lastEffortsKey: '',
  sidebarRenderLimit: 48,
  autoArchiveLimit: 200,
  timeZone: getTimeZone(),
  savedTimeZone: '',
  defaultTimeZone: '',
  timezoneVersion: 0,
  currentRedactionMap: {},
  redactionHasRules: null,
});

export function enabledBackendList() {
  return filterBackends(state.settings);
}
