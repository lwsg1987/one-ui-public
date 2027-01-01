import { state } from './state.js';
import { esc } from './utils.js';

let questionActionHandler = null;

export function setQuestionActionHandler(handler) {
  questionActionHandler = typeof handler === 'function' ? handler : null;
}

export function stripDuplicateQuestionBlocks(content, questions) {
  let text = String(content ?? '');
  if (!text || !Array.isArray(questions) || !questions.length) return text;
  for (const g of questions) {
    const raw = typeof g?.rawText === 'string' ? g.rawText.replace(/\r\n/g, '\n').trim() : '';
    if (!raw) continue;
    const normalized = text.replace(/\r\n/g, '\n');
    const idx = normalized.indexOf(raw);
    if (idx === -1) continue;
    const before = normalized.slice(0, idx).replace(/[ \t]*\n{1,2}$/, '');
    const after = normalized.slice(idx + raw.length).replace(/^\n{1,2}[ \t]*/, '');
    text = before && after ? `${before}\n\n${after}` : (before || after);
  }
  return text.trim();
}

export function hasLaterUserMessage(message) {
  const list = state.current?.messages;
  if (!Array.isArray(list) || !message?.id) return false;
  const idx = list.findIndex((m) => m === message || (m?.id && m.id === message.id));
  if (idx < 0) return false;
  for (let i = idx + 1; i < list.length; i++) {
    if (list[i]?.role === 'user') return true;
  }
  return false;
}

function formatMultiAnswers(group, draftValues) {
  const items = Array.isArray(group?.items) ? group.items : [];
  if (items.length === 1) {
    const v = draftValues[items[0].id];
    return Array.isArray(v) ? v.join('，') : String(v || '').trim();
  }
  const lines = [];
  items.forEach((item, idx) => {
    const v = draftValues[item.id];
    const joined = Array.isArray(v) ? v.join('，') : String(v || '').trim();
    if (joined) lines.push(`${idx + 1}. ${joined}`);
  });
  return lines.join('\n');
}

function createQuestionCard(group, message, { isLive = false, laterUser = false } = {}) {
  const items = Array.isArray(group?.items) ? group.items : [];
  if (!items.length) return null;

  const isSingle = items.length === 1;
  const isApproval = group.source === 'agy.acp.permission';
  const needsConfirm = !isSingle || isApproval;
  const isAnswered = group.status === 'answered' && Boolean(group.answer?.text || Object.keys(group.answer?.values || {}).length);
  const isLiveRequest = Boolean(isLive && state.running && group.mode === 'request' && group.status === 'pending');
  const secret = items.some(item => item.isSecret);
  const isExpired = !isAnswered && (
    ((secret || isApproval) && !isLiveRequest) ||
    group.status === 'expired' ||
    (!isLiveRequest && group.mode === 'request' && !state.running) ||
    (!isLiveRequest && laterUser)
  );
  const isInteractive = !isAnswered && !isExpired;

  const card = document.createElement('div');
  card.className = `question-card${isAnswered ? ' is-answered' : ''}${isExpired ? ' is-expired' : ''}${isLiveRequest ? ' is-live-request' : ''}`;
  card.dataset.qid = String(group.id || '');

  const head = document.createElement('div');
  head.className = 'question-card-head';
  const badge = document.createElement('span');
  badge.className = 'question-card-badge';
  if (isAnswered) {
    badge.textContent = '已回复';
  } else if (isLiveRequest) {
    badge.innerHTML = '<span class="question-live-dot" aria-hidden="true"></span><span>等待选择</span>';
  } else if (isExpired) {
    badge.textContent = laterUser ? '已有后续回复' : '已过期';
  } else {
    badge.textContent = isSingle ? '点选即发' : '选择后提交';
  }
  head.appendChild(badge);
  if (group.mode === 'async' && isInteractive && isLive && state.running) {
    const hint = document.createElement('span');
    hint.className = 'question-card-hint';
    hint.textContent = (state.backend === 'codex' || state.backend === 'pi') ? '将实时回传给当前任务' : '执行中，点选将加入队列';
    head.appendChild(hint);
  }
  card.appendChild(head);

  const draftValues = {};
  const draftInputs = new Map();
  let submitBtn = null;

  const updateSubmitEnabled = () => {
    if (!submitBtn) return;
    const anyFilled = items.some((it) => {
      const v = draftValues[it.id];
      return Array.isArray(v) ? v.some(Boolean) : Boolean(String(v || '').trim());
    });
    submitBtn.disabled = !anyFilled;
  };

  const lockCardSubmitting = (busy) => {
    card.classList.toggle('is-submitting', busy);
    card.querySelectorAll('button, input').forEach((node) => {
      node.disabled = busy;
    });
  };

  const dispatchAnswer = async (values, text) => {
    if (!questionActionHandler || !card.isConnected || card.classList.contains('is-submitting')) return;
    if (isApproval && (!state.running || state.navigating || group.status !== 'pending' ||
        message !== state.streamMsgRef || !message.questions?.includes(group))) return;
    const cleanText = String(text || '').trim();
    if (!cleanText) return;
    lockCardSubmitting(true);
    try {
      await questionActionHandler({
        action: 'respond',
        message,
        group,
        isLiveRequest,
        values,
        text: cleanText,
      });
    } finally {
      if (secret && group.status === 'answered') {
        for (const input of draftInputs.values()) input.value = '';
        for (const key of Object.keys(draftValues)) delete draftValues[key];
      }
      if (card.isConnected && group.status !== 'answered') {
        lockCardSubmitting(false);
        updateSubmitEnabled();
      }
    }
  };

  items.forEach((item, qIdx) => {
    const section = document.createElement('div');
    section.className = 'question-item';

    if (item.header) {
      const h = document.createElement('div');
      h.className = 'question-item-header';
      h.textContent = item.header;
      section.appendChild(h);
    }

    const title = document.createElement('div');
    title.className = 'question-item-title';
    title.textContent = isSingle ? item.title : `${qIdx + 1}. ${item.title}`;
    section.appendChild(title);

    const options = Array.isArray(item.options) ? item.options : [];
    const optButtons = [];

    if (options.length) {
      const optWrap = document.createElement('div');
      optWrap.className = 'question-options';

      options.forEach((opt, oIdx) => {
        const btn = document.createElement('button');
        btn.type = 'button';
        const isRec = !isApproval && item.recommendedIndex === oIdx && isInteractive;
        const answeredVals = group.answer?.values?.[item.id] || [];
        const isChosen = !secret && isAnswered && (
          answeredVals.includes(opt.label) ||
          (isSingle && group.answer?.text === opt.label)
        );
        btn.className = `question-opt-btn${isRec ? ' is-recommended' : ''}${isChosen ? ' is-chosen' : ''}`;
        btn.disabled = !isInteractive;
        if (isApproval) btn.setAttribute('aria-pressed', String(isChosen));

        const radio = document.createElement('span');
        radio.className = 'question-opt-radio';
        radio.setAttribute('aria-hidden', 'true');
        btn.appendChild(radio);

        const bodyWrap = document.createElement('span');
        bodyWrap.className = 'question-opt-body';

        const topRow = document.createElement('span');
        topRow.className = 'question-opt-top';

        const labelRow = document.createElement('span');
        labelRow.className = 'question-opt-label';
        labelRow.textContent = opt.label;
        topRow.appendChild(labelRow);

        if (isRec) {
          const recTag = document.createElement('span');
          recTag.className = 'question-opt-tag';
          recTag.textContent = '推荐';
          topRow.appendChild(recTag);
        } else if (isChosen) {
          const chosenTag = document.createElement('span');
          chosenTag.className = 'question-opt-tag chosen';
          chosenTag.textContent = '已选';
          topRow.appendChild(chosenTag);
        }
        bodyWrap.appendChild(topRow);

        if (opt.description) {
          const desc = document.createElement('span');
          desc.className = 'question-opt-desc';
          desc.textContent = opt.description;
          bodyWrap.appendChild(desc);
        }
        btn.appendChild(bodyWrap);

        if (isInteractive) {
          btn.addEventListener('click', () => {
            if (!needsConfirm) {
              // 点选即发
              void dispatchAnswer({ [item.id]: [opt.label] }, opt.label);
            } else {
              draftValues[item.id] = [opt.label];
              optButtons.forEach((b) => b.classList.remove('is-selected'));
              btn.classList.add('is-selected');
              if (isApproval) {
                optButtons.forEach(node => node.setAttribute('aria-pressed', String(node === btn)));
                submitBtn.textContent = '确认' + opt.label;
              }
              const inp = draftInputs.get(item.id);
              if (inp) inp.value = '';
              updateSubmitEnabled();
            }
          });
        }
        optButtons.push(btn);
        optWrap.appendChild(btn);
      });
      section.appendChild(optWrap);
    }

    if (isInteractive && !isApproval && item.allowFreeText !== false) {
      const customRow = document.createElement('div');
      customRow.className = 'question-custom-row';
      const input = document.createElement('input');
      input.type = item.isSecret ? 'password' : 'text';
      if (item.isSecret) input.autocomplete = 'off';
      input.className = 'question-custom-input';
      input.placeholder = options.length ? '或输入自定义回复…' : '输入回复…';
      input.setAttribute('aria-label', item.title);
      draftInputs.set(item.id, input);

      input.addEventListener('input', () => {
        const val = input.value.trim();
        if (val) {
          draftValues[item.id] = [val];
          optButtons.forEach((b) => b.classList.remove('is-selected'));
        } else {
          delete draftValues[item.id];
        }
        updateSubmitEnabled();
      });

      input.addEventListener('keydown', (e) => {
        if (e.isComposing || e.keyCode === 229) return;
        if (e.key === 'Enter') {
          e.preventDefault();
          const val = input.value.trim();
          if (isSingle && val) {
            void dispatchAnswer({ [item.id]: [val] }, val);
          } else if (!isSingle && submitBtn && !submitBtn.disabled) {
            submitBtn.click();
          }
        }
      });

      customRow.appendChild(input);
      if (isSingle) {
        const sendBtn = document.createElement('button');
        sendBtn.type = 'button';
        sendBtn.className = 'question-submit-btn';
        sendBtn.textContent = '发送';
        sendBtn.addEventListener('click', () => {
          const val = input.value.trim();
          if (!val) return;
          void dispatchAnswer({ [item.id]: [val] }, val);
        });
        customRow.appendChild(sendBtn);
      }
      section.appendChild(customRow);
    }

    card.appendChild(section);
  });

  if (isInteractive && needsConfirm) {
    const foot = document.createElement('div');
    foot.className = 'question-card-foot';
    submitBtn = document.createElement('button');
    submitBtn.type = 'button';
    submitBtn.className = 'question-submit-btn primary';
    submitBtn.textContent = isApproval ? '请先选择审批结果' : '提交全部回答';
    submitBtn.disabled = true;
    submitBtn.addEventListener('click', () => {
      const formatted = formatMultiAnswers(group, draftValues);
      if (!formatted) return;
      void dispatchAnswer({ ...draftValues }, formatted);
    });
    foot.appendChild(submitBtn);
    card.appendChild(foot);
  } else if (isAnswered && group.answer?.text) {
    const answeredRow = document.createElement('div');
    answeredRow.className = 'question-answered-summary';
    answeredRow.innerHTML = secret ? '已提交保密回答' : `<span>已选择：</span><strong>${esc(group.answer.text)}</strong>`;
    card.appendChild(answeredRow);
  } else if (!secret && !isApproval && isExpired && items.some((it) => it.options?.length)) {
    const firstOpt = items[0].options[0]?.label || '';
    if (firstOpt && questionActionHandler) {
      const foot = document.createElement('div');
      foot.className = 'question-card-foot';
      const fillBtn = document.createElement('button');
      fillBtn.type = 'button';
      fillBtn.className = 'question-prefill-btn';
      fillBtn.textContent = '填入首项到输入框';
      fillBtn.addEventListener('click', () => {
        questionActionHandler({ action: 'prefill', text: firstOpt, group, message });
      });
      foot.appendChild(fillBtn);
      card.appendChild(foot);
    }
  }

  return card;
}

export function mountQuestionCards(container, message, options = {}) {
  if (!container) return;
  container.innerHTML = '';
  const groups = Array.isArray(message?.questions) ? message.questions : [];
  if (!groups.length) return;
  const laterUser = options.isLive ? false : hasLaterUserMessage(message);
  const frag = document.createDocumentFragment();
  for (const g of groups) {
    const card = createQuestionCard(g, message, { ...options, laterUser });
    if (card) frag.appendChild(card);
  }
  container.appendChild(frag);
}
