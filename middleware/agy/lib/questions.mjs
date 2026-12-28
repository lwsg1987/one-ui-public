const VALID_MODES = new Set(['async', 'request']);
const VALID_STATUSES = new Set(['pending', 'answered', 'expired']);
const MAX_QUESTIONS_PER_GROUP = 12;
const MAX_OPTIONS_PER_QUESTION = 12;
const MAX_GROUPS_PER_MESSAGE = 24;

function cleanText(value, maxLen = 4000) {
  if (value === null || value === undefined) return '';
  return String(value).replace(/\r\n/g, '\n').trim().slice(0, maxLen);
}

export function normalizeQuestionOption(opt) {
  if (typeof opt === 'string') {
    const label = cleanText(opt, 500);
    return label ? { label } : null;
  }
  if (!opt || typeof opt !== 'object') return null;
  const label = cleanText(opt.label ?? opt.title ?? opt.text ?? opt.value, 500);
  if (!label) return null;
  const description = cleanText(opt.description, 1000);
  return description ? { label, description } : { label };
}

export function normalizeQuestionItem(item, index = 0) {
  if (!item || typeof item !== 'object') return null;
  const title = cleanText(item.title ?? item.question ?? item.prompt, 4000);
  if (!title) return null;
  const id = cleanText(item.id, 128) || `q${index + 1}`;
  const header = cleanText(item.header, 120);
  const rawOptions = Array.isArray(item.options) ? item.options : [];
  const options = rawOptions
    .map(normalizeQuestionOption)
    .filter(Boolean)
    .slice(0, MAX_OPTIONS_PER_QUESTION);
  const allowFreeText = item.allowFreeText === false
    ? false
    : item.isOther === false && options.length > 0 && item.allowFreeText === undefined
      ? false
      : true;
  const recommendedIndex = Number.isInteger(item.recommendedIndex) &&
    item.recommendedIndex >= 0 &&
    item.recommendedIndex < options.length
    ? item.recommendedIndex
    : (options.length > 0 ? 0 : null);

  return {
    id,
    ...(header ? { header } : {}),
    title,
    options,
    allowFreeText,
    ...(item.isSecret ? { isSecret: true } : {}),
    ...(recommendedIndex !== null ? { recommendedIndex } : {}),
  };
}

export function normalizeQuestionAnswer(answer) {
  if (!answer || typeof answer !== 'object') return null;
  const values = {};
  if (answer.values && typeof answer.values === 'object' && !Array.isArray(answer.values)) {
    for (const [k, v] of Object.entries(answer.values)) {
      const key = cleanText(k, 128);
      if (!key) continue;
      if (Array.isArray(v)) {
        values[key] = v.map((x) => cleanText(x, 2000)).filter(Boolean).slice(0, 12);
      } else if (typeof v === 'string' && v.trim()) {
        values[key] = [cleanText(v, 2000)];
      }
    }
  }
  const text = cleanText(answer.text, 4000);
  if (!text && !Object.keys(values).length) return null;
  return {
    text,
    values,
    answeredAt: cleanText(answer.answeredAt, 64) || new Date().toISOString(),
  };
}

export function hasSecretQuestion(group) {
  return Boolean(group?.items?.some(item => item?.isSecret));
}

function visibleAnswer(items, answer) {
  if (!answer || !hasSecretQuestion({ items })) return answer;
  return { text: '已提交保密回答', values: {}, answeredAt: answer.answeredAt };
}

export function normalizeQuestionGroup(group, fallbackIndex = 0) {
  if (!group || typeof group !== 'object') return null;
  const rawItems = Array.isArray(group.items)
    ? group.items
    : Array.isArray(group.questions)
      ? group.questions
      : [];
  const items = rawItems
    .map((it, idx) => normalizeQuestionItem(it, idx))
    .filter(Boolean)
    .slice(0, MAX_QUESTIONS_PER_GROUP);
  if (!items.length) return null;

  const id = cleanText(group.id, 160) || `qg-${fallbackIndex + 1}`;
  const mode = VALID_MODES.has(group.mode) ? group.mode : 'async';
  const answer = visibleAnswer(items, normalizeQuestionAnswer(group.answer));
  const status = answer
    ? 'answered'
    : VALID_STATUSES.has(group.status)
      ? group.status
      : 'pending';
  const rawText = typeof group.rawText === 'string' && group.rawText.trim()
    ? group.rawText.replace(/\r\n/g, '\n').trim().slice(0, 8000)
    : '';
  const source = cleanText(group.source, 120) || 'codex.request_user_input_async';
  const turnId = cleanText(group.turnId, 160);
  const delivery = cleanText(group.delivery, 40);
  const requestId = (typeof group.requestId === 'string' || typeof group.requestId === 'number')
    ? group.requestId
    : undefined;

  return {
    id,
    source,
    mode,
    status,
    ...(delivery ? { delivery } : {}),
    ...(requestId !== undefined ? { requestId } : {}),
    ...(turnId ? { turnId } : {}),
    ...(typeof group.isBlocking === 'boolean' ? { isBlocking: group.isBlocking } : {}),
    ...(rawText ? { rawText } : {}),
    items,
    ...(answer ? { answer } : {}),
  };
}

export function normalizeQuestionGroups(list) {
  if (!Array.isArray(list) || !list.length) return [];
  const out = [];
  for (let i = 0; i < list.length && out.length < MAX_GROUPS_PER_MESSAGE; i++) {
    const g = normalizeQuestionGroup(list[i], i);
    if (!g) continue;
    upsertQuestionGroup(out, g);
  }
  return out;
}

export function upsertQuestionGroup(list, incoming) {
  const norm = normalizeQuestionGroup(incoming, list.length);
  if (!norm) return null;
  const idx = list.findIndex((item) => item && item.id === norm.id);
  if (idx < 0) {
    if (list.length >= MAX_GROUPS_PER_MESSAGE) return null;
    list.push(norm);
    return norm;
  }
  const prev = list[idx];
  // Preserve answered state against late replays; only merge newly provided answer/status forward.
  const mergedAnswer = visibleAnswer(norm.items, norm.answer || prev.answer || null);
  const mergedStatus = mergedAnswer
    ? 'answered'
    : (prev.status === 'expired' && norm.status === 'pending')
      ? 'expired'
      : norm.status;
  const merged = {
    ...prev,
    ...norm,
    status: mergedStatus,
    ...(mergedAnswer ? { answer: mergedAnswer } : {}),
    rawText: norm.rawText || prev.rawText,
  };
  list[idx] = merged;
  return merged;
}

export function buildAsyncQuestionGroupFromCodexItem(item, { source = 'codex.request_user_input_async', turnId = '' } = {}) {
  if (!item || typeof item !== 'object') return null;
  if (!Array.isArray(item.questions) || !item.questions.length) return null;
  const rawText = typeof item.text === 'string'
    ? item.text
    : Array.isArray(item.content)
      ? item.content.map((c) => (typeof c?.text === 'string' ? c.text : '')).filter(Boolean).join('')
      : '';
  return normalizeQuestionGroup({
    id: item.id || `async-${Date.now()}`,
    source,
    mode: 'async',
    delivery: item.delivery || 'async',
    turnId,
    status: 'pending',
    rawText,
    items: item.questions.map((q, idx) => ({
      id: q?.id || `q${idx + 1}`,
      title: q?.title ?? q?.question ?? '',
      options: Array.isArray(q?.options) ? q.options : [],
      allowFreeText: true,
      isSecret: Boolean(q?.isSecret),
    })),
  });
}

export function buildRequestQuestionGroupFromCodexRpc(msg) {
  const params = msg?.params || {};
  const rawQuestions = Array.isArray(params.questions) ? params.questions : [];
  if (!rawQuestions.length) return null;
  const id = cleanText(params.itemId, 160) || `rpc-req-${String(msg.id)}`;
  return normalizeQuestionGroup({
    id,
    source: 'codex.item.tool.requestUserInput',
    mode: 'request',
    requestId: msg.id,
    turnId: params.turnId || '',
    isBlocking: Boolean(params.isBlocking),
    status: 'pending',
    items: rawQuestions.map((q, idx) => ({
      id: q?.id || `q${idx + 1}`,
      header: q?.header || '',
      title: q?.question ?? q?.title ?? '',
      options: Array.isArray(q?.options) ? q.options : [],
      allowFreeText: q?.isOther !== false,
      isSecret: Boolean(q?.isSecret),
    })),
  });
}

export function buildQuestionAnswerRecord(group, { values = {}, text = '' } = {}) {
  const normalizedValues = {};
  const items = Array.isArray(group?.items) ? group.items : [];
  const rawValues = values && typeof values === 'object' && !Array.isArray(values) ? values : {};

  for (const item of items) {
    const rawVal = rawValues[item.id];
    if (Array.isArray(rawVal)) {
      const cleaned = rawVal.map((x) => cleanText(x, 2000)).filter(Boolean);
      if (cleaned.length) normalizedValues[item.id] = cleaned;
    } else if (typeof rawVal === 'string' && rawVal.trim()) {
      normalizedValues[item.id] = [cleanText(rawVal, 2000)];
    }
  }

  const trimmedText = cleanText(text, 4000);
  if (items.length === 1 && !normalizedValues[items[0].id] && trimmedText) {
    normalizedValues[items[0].id] = [trimmedText];
  }

  const formattedText = trimmedText || formatQuestionAnswerText(group, normalizedValues);
  return {
    text: formattedText,
    values: normalizedValues,
    answeredAt: new Date().toISOString(),
  };
}

export function formatQuestionAnswerText(group, values = {}) {
  const items = Array.isArray(group?.items) ? group.items : [];
  if (!items.length) return '';
  if (items.length === 1) {
    const ans = values[items[0].id];
    return Array.isArray(ans) ? ans.join('，') : String(ans || '').trim();
  }
  const lines = [];
  items.forEach((item, idx) => {
    const ans = values[item.id];
    const joined = Array.isArray(ans) ? ans.join('，') : String(ans || '').trim();
    if (joined) {
      lines.push(`${idx + 1}. ${joined}`);
    }
  });
  return lines.join('\n');
}

export function buildCodexToolRequestUserInputResponse(group, answerRecord) {
  const answers = {};
  const items = Array.isArray(group?.items) ? group.items : [];
  const values = answerRecord?.values || {};
  for (const item of items) {
    const picked = Array.isArray(values[item.id]) && values[item.id].length
      ? values[item.id]
      : (items.length === 1 && answerRecord?.text ? [answerRecord.text] : []);
    answers[item.id] = { answers: picked };
  }
  return { answers };
}
