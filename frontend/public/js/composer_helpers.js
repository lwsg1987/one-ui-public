export function shouldShowStopButton({
  running = false,
  inputText = '',
  pendingAttachmentsCount = 0,
  uploadingCount = 0,
} = {}) {
  if (!running) return false;
  const hasDraft = Boolean(
    String(inputText || '').trim() ||
    Number(pendingAttachmentsCount || 0) > 0 ||
    Number(uploadingCount || 0) > 0
  );
  return !hasDraft;
}

export function findLastUserMessage(messages) {
  if (!Array.isArray(messages)) return null;
  for (let i = messages.length - 1; i >= 0; i--) {
    const m = messages[i];
    if (m && m.role === 'user') return m;
  }
  return null;
}

export function mergeAttachments(prevAttachments = [], nextAttachments = []) {
  const merged = [];
  const seen = new Set();
  for (const list of [prevAttachments, nextAttachments]) {
    if (!Array.isArray(list)) continue;
    for (const item of list) {
      if (!item || typeof item !== 'object') continue;
      const key = item.id || item.path || '';
      if (key && seen.has(key)) continue;
      if (key) seen.add(key);
      merged.push(item);
    }
  }
  return merged;
}

export function mergeRevisionPayload(prevUserMsg, nextPayload) {
  const prevText = String(prevUserMsg?.content || '').trim();
  const nextRawText = String(nextPayload?.rawText ?? nextPayload?.text ?? '').trim();
  const prevAttachments = Array.isArray(prevUserMsg?.attachments) ? prevUserMsg.attachments : [];
  const nextAttachments = Array.isArray(nextPayload?.attachments) ? nextPayload.attachments : [];
  const attachments = mergeAttachments(prevAttachments, nextAttachments);

  let text = '';
  if (prevText && nextRawText) {
    text = `${prevText}\n\n【补充修正】\n${nextRawText}`;
  } else if (prevText) {
    text = `${prevText}\n\n【补充修正】\n请结合我新上传的附件继续处理。`;
  } else if (nextRawText) {
    text = nextRawText;
  } else if (attachments.length) {
    text = '请查看我上传的附件。';
  }

  return { text, attachments };
}
