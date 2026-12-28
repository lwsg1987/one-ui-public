import { state } from './state.js';

export const DEFAULT_DOC_TITLE = 'oneUI · 智能体工作台';
export const COMPLETION_TITLE_TEXT = '[oneUI]智能体已执行完成';

export const SOUND_PRESETS = [
  ['soft-chime', '清脆风铃', '柔和双音风铃（默认）'],
  ['water-drop', '轻盈水滴', '清澈短促水滴声'],
  ['warm-marimba', '温润木琴', '低调暖木双拍'],
  ['subtle-ping', '极简轻敲', '克制单音轻点'],
  ['calm-chord', '舒缓和弦', '轻柔三音大三和弦'],
];

const VALID_SOUNDS = new Set(SOUND_PRESETS.map(([id]) => id));
const TITLE_FRAMES = [
  COMPLETION_TITLE_TEXT,
  `● ${COMPLETION_TITLE_TEXT}`,
  `✓ ${COMPLETION_TITLE_TEXT}`,
];

let audioCtx = null;
let titleTimer = null;
let titleAutoStopTimer = null;
let titleFrameIdx = 0;
let titleAlertActive = false;
const notifiedCompletedSessions = new Set();
const lastCompletedAtBySession = new Map();
const SOUND_STAGGER_MS = 550;
let nextSoundAtMs = 0;

export function normalizeSoundPreset(id) {
  return VALID_SOUNDS.has(id) ? id : SOUND_PRESETS[0][0];
}

function getAudioContext() {
  if (typeof window === 'undefined') return null;
  const Ctx = window.AudioContext || window.webkitAudioContext;
  if (!Ctx) return null;
  if (!audioCtx) {
    try {
      audioCtx = new Ctx();
    } catch {
      return null;
    }
  }
  if (audioCtx.state === 'suspended') {
    audioCtx.resume().catch(() => {});
  }
  return audioCtx;
}

export function unlockNotificationAudio() {
  const ctx = getAudioContext();
  if (ctx && ctx.state === 'suspended') {
    ctx.resume().catch(() => {});
  }
}

function scheduleTone(ctx, {
  type = 'sine',
  freq = 880,
  endFreq = null,
  startOffset = 0,
  duration = 0.22,
  gain = 0.065,
}) {
  const now = ctx.currentTime + startOffset;
  const osc = ctx.createOscillator();
  const amp = ctx.createGain();
  osc.type = type;
  osc.frequency.setValueAtTime(freq, now);
  if (endFreq && endFreq !== freq) {
    osc.frequency.exponentialRampToValueAtTime(endFreq, now + duration);
  }
  amp.gain.setValueAtTime(0.0001, now);
  amp.gain.linearRampToValueAtTime(gain, now + 0.015);
  amp.gain.exponentialRampToValueAtTime(0.0001, now + duration);
  osc.connect(amp);
  amp.connect(ctx.destination);
  osc.start(now);
  osc.stop(now + duration + 0.02);
}

export function playNotificationSound(soundId = null, { force = false } = {}) {
  const enabled = state.settings?.notifySoundEnabled !== false;
  if (!force && !enabled) return false;
  const ctx = getAudioContext();
  if (!ctx) return false;

  const preset = normalizeSoundPreset(soundId || state.settings?.notifySound);
  try {
    if (preset === 'soft-chime') {
      scheduleTone(ctx, { type: 'sine', freq: 1046.5, startOffset: 0, duration: 0.28, gain: 0.055 });
      scheduleTone(ctx, { type: 'sine', freq: 1318.5, startOffset: 0.11, duration: 0.36, gain: 0.05 });
    } else if (preset === 'water-drop') {
      scheduleTone(ctx, { type: 'sine', freq: 720, endFreq: 1180, startOffset: 0, duration: 0.14, gain: 0.065 });
      scheduleTone(ctx, { type: 'sine', freq: 1180, endFreq: 960, startOffset: 0.12, duration: 0.16, gain: 0.04 });
    } else if (preset === 'warm-marimba') {
      scheduleTone(ctx, { type: 'triangle', freq: 392.0, startOffset: 0, duration: 0.18, gain: 0.075 });
      scheduleTone(ctx, { type: 'triangle', freq: 587.33, startOffset: 0.12, duration: 0.28, gain: 0.065 });
    } else if (preset === 'subtle-ping') {
      scheduleTone(ctx, { type: 'sine', freq: 880, startOffset: 0, duration: 0.19, gain: 0.055 });
    } else if (preset === 'calm-chord') {
      scheduleTone(ctx, { type: 'sine', freq: 523.25, startOffset: 0, duration: 0.42, gain: 0.04 });
      scheduleTone(ctx, { type: 'sine', freq: 659.25, startOffset: 0.05, duration: 0.42, gain: 0.036 });
      scheduleTone(ctx, { type: 'sine', freq: 783.99, startOffset: 0.1, duration: 0.46, gain: 0.032 });
    }
    return true;
  } catch {
    return false;
  }
}

export function clearCompletionTitleAlert() {
  if (titleTimer) {
    clearInterval(titleTimer);
    titleTimer = null;
  }
  if (titleAutoStopTimer) {
    clearTimeout(titleAutoStopTimer);
    titleAutoStopTimer = null;
  }
  if (typeof document !== 'undefined' && (titleAlertActive || document.title !== DEFAULT_DOC_TITLE)) {
    titleAlertActive = false;
    document.title = DEFAULT_DOC_TITLE;
  } else {
    titleAlertActive = false;
  }
}

export function startCompletionTitleAlert() {
  if (typeof document === 'undefined') return;
  if (titleTimer) clearInterval(titleTimer);
  if (titleAutoStopTimer) {
    clearTimeout(titleAutoStopTimer);
    titleAutoStopTimer = null;
  }
  titleAlertActive = true;
  titleFrameIdx = 0;
  document.title = TITLE_FRAMES[0];
  titleTimer = setInterval(() => {
    titleFrameIdx = (titleFrameIdx + 1) % TITLE_FRAMES.length;
    document.title = TITLE_FRAMES[titleFrameIdx];
  }, 1200);

  // If user is already viewing the tab, show the dynamic title briefly and auto-clear after 8s
  // (or immediately on their next click/keydown). If in background, keep animating until they return.
  if (!document.hidden && (typeof document.hasFocus !== 'function' || document.hasFocus())) {
    titleAutoStopTimer = setTimeout(() => {
      clearCompletionTitleAlert();
    }, 8000);
  }
}

function scheduleCompletionSound() {
  const enabled = state.settings?.notifySoundEnabled !== false;
  if (!enabled) return false;
  const now = Date.now();
  const delayMs = Math.max(0, nextSoundAtMs - now);
  nextSoundAtMs = now + delayMs + SOUND_STAGGER_MS;
  if (delayMs === 0) {
    return playNotificationSound();
  }
  setTimeout(() => {
    playNotificationSound();
  }, delayMs);
  return true;
}

export function markAgentSessionRunning(key, { observedAt = Date.now(), force = false } = {}) {
  const dedupeKey = String(key || '').trim();
  if (!dedupeKey) return false;
  const completedAt = lastCompletedAtBySession.get(dedupeKey) || 0;
  if (!force && completedAt && observedAt <= completedAt) {
    return false;
  }
  notifiedCompletedSessions.delete(dedupeKey);
  return true;
}

export function getLastCompletedAt(key) {
  const dedupeKey = String(key || '').trim();
  if (!dedupeKey) return 0;
  return lastCompletedAtBySession.get(dedupeKey) || 0;
}

export function notifyAgentCompleted({ key = '' } = {}) {
  const dedupeKey = String(key || '').trim() || '__default__';
  // Strictly fire once per completed run of a session; only re-armed when markAgentSessionRunning(key) is called.
  if (notifiedCompletedSessions.has(dedupeKey)) {
    return false;
  }
  notifiedCompletedSessions.add(dedupeKey);
  lastCompletedAtBySession.set(dedupeKey, Date.now());
  if (lastCompletedAtBySession.size > 400) {
    const oldestKey = lastCompletedAtBySession.keys().next().value;
    if (oldestKey) {
      lastCompletedAtBySession.delete(oldestKey);
      notifiedCompletedSessions.delete(oldestKey);
    }
  }

  startCompletionTitleAlert();
  scheduleCompletionSound();
  return true;
}

export function resetNotificationTrackingForTests() {
  notifiedCompletedSessions.clear();
  lastCompletedAtBySession.clear();
  nextSoundAtMs = 0;
  clearCompletionTitleAlert();
}

export function bindNotificationLifecycle() {
  const onInteract = () => {
    unlockNotificationAudio();
    if (titleAlertActive && !document.hidden) {
      clearCompletionTitleAlert();
    }
  };
  window.addEventListener('pointerdown', onInteract, { passive: true });
  window.addEventListener('keydown', onInteract, { passive: true });
  document.addEventListener('visibilitychange', () => {
    if (!document.hidden && titleAlertActive) {
      if (titleAutoStopTimer) clearTimeout(titleAutoStopTimer);
      titleAutoStopTimer = setTimeout(() => {
        clearCompletionTitleAlert();
      }, 2500);
    }
  });
  window.addEventListener('focus', () => {
    if (titleAlertActive && !document.hidden) {
      if (titleAutoStopTimer) clearTimeout(titleAutoStopTimer);
      titleAutoStopTimer = setTimeout(() => {
        clearCompletionTitleAlert();
      }, 2000);
    }
  });
}
