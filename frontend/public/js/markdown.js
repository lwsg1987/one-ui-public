import { parseSandboxFile, riskyDownloadName, TEXT_PREVIEW_EXTS } from './file_types.js';
import { ICON_FILE } from './icons.js';
import {
  decorateEscapedRedactions,
  trimIncompletePlaceholderTail,
} from './redaction.js';
import { state } from './state.js';
import { esc } from './utils.js';

export function fileUrl(filePath, download = false) {
  let base = `/api/file?path=${encodeURIComponent(filePath || '')}`;
  if (filePath?.startsWith('sandbox:')) {
    base += `&backend=${encodeURIComponent(state.backend)}&sid=${encodeURIComponent(state.current?.id || '')}`;
  }
  return download ? `${base}&download=1` : base;
}

export function fileDownloadTarget(filePath) {
  const url = fileUrl(filePath, true);
  return riskyDownloadName(filePath) ? { href: '#', riskUrl: url } : { href: url };
}

export function fileDownloadAttrs(filePath) {
  const { href, riskUrl } = fileDownloadTarget(filePath);
  return `href="${esc(href)}" download${riskUrl ? ` data-risk-download="${esc(riskUrl)}"` : ''}`;
}

function workspacePrefix() {
  const workspace = String(state.workspaceDir || '');
  return workspace.startsWith('/') ? `${workspace.replace(/\/+$/, '')}/` : '';
}

function escapeRegExp(s) {
  return String(s).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function normalizeLocalFilePath(rawSrc) {
  const s = String(rawSrc || '').trim();
  const prefix = workspacePrefix();
  if (!prefix) return '';
  if (s.startsWith(`file://${prefix}`)) return s.slice('file://'.length);
  if (s.startsWith(prefix)) return s;
  return '';
}

function unescapeHtml(s) {
  return String(s ?? '').replace(/&(amp|lt|gt|#39|quot);/g, (m) => ({
    '&amp;': '&',
    '&lt;': '<',
    '&gt;': '>',
    '&#39;': "'",
    '&quot;': '"',
  }[m] || m));
}

function renderMdImageTag(altEscaped, rawSrcEscaped) {
  const rawSrc = unescapeHtml(rawSrcEscaped).trim();
  const sandboxImage = parseSandboxFile(rawSrc)?.image;
  const localPath = sandboxImage ? rawSrc : normalizeLocalFilePath(rawSrc);
  const isHttp = /^https?:\/\/[^\s)]+$/i.test(rawSrc);
  if (!localPath && !isHttp) {
    return `![${altEscaped}](${rawSrcEscaped})`;
  }
  const viewHref = localPath ? esc(fileUrl(localPath, false)) : esc(rawSrc);
  const downloadAttrs = localPath ? fileDownloadAttrs(localPath) : `href="${esc(rawSrc)}" download`;
  const fallbackName = localPath ? localPath.split('/').pop() : '图片';
  const caption = altEscaped || esc(fallbackName);
  return `<span class="md-img-card"><a class="md-img-link" href="${viewHref}" target="_blank" rel="noopener noreferrer"><img src="${viewHref}" alt="${caption}" loading="lazy" referrerpolicy="no-referrer"></a><span class="md-img-bar"><span class="md-img-caption">${caption}</span><a class="md-img-dl" ${downloadAttrs}>下载原图</a></span></span>`;
}

function isTextPreviewable(filePath) {
  const path = String(filePath || '');
  if (path.startsWith('sandbox:')) return parseSandboxFile(path)?.text === true;
  return TEXT_PREVIEW_EXTS.has(path.match(/\.[a-z0-9]+$/i)?.[0].toLowerCase());
}

export function renderLocalFileControl(localPath, labelHtml, sizeText = '') {
  const safePath = esc(localPath);
  const downloadAttrs = fileDownloadAttrs(localPath);
  const sizePart = sizeText ? `<small>${esc(sizeText)}</small>` : '';
  const ext = labelHtml.match(/\.[a-z0-9]{1,10}$/i)?.[0] || '';
  const stem = ext ? labelHtml.slice(0, -ext.length) : labelHtml;
  const caption = `<span class="md-file-label">${stem}</span>${ext ? `<span class="md-file-ext">${ext}</span>` : ''}${sizePart}`;
  if (isTextPreviewable(localPath)) {
    return `<span class="md-file-card" title="${safePath}"><span class="md-file-name" >${ICON_FILE}${caption}</span><button class="md-file-act preview-trigger" type="button" data-path="${safePath}">预览</button><a class="md-file-act dl" ${downloadAttrs}>下载</a></span>`;
  }
  return `<a class="md-file-chip" ${downloadAttrs} title="${safePath}">${ICON_FILE}${caption}</a>`;
}

/* Safe lightweight Markdown renderer (all text escaped first to prevent XSS) */
function renderInlineMd(escapedLine, seenLocalPaths = null, redactionMap = null) {
  const slots = [];
  const hold = (html) => {
    const idx = slots.length;
    slots.push(html);
    return `\u0000SLOT${idx}\u0000`;
  };

  let s = escapedLine.replace(/`([^`]+)`/g, (_, code) =>
    hold(`<code>${decorateEscapedRedactions(code, redactionMap, { inCodeBlock: false })}</code>`)
  );

  // Images: ![alt](/path/to/workspace/... or file:///path/to/workspace/... or https://...)
  s = s.replace(/!\[([^\]]*)\]\((sandbox:\/mnt\/data\/[^)\n]+|[^)\s]+)\)/g, (_, alt, src) => {
    const rawSrc = unescapeHtml(src).trim();
    const local = normalizeLocalFilePath(rawSrc);
    if (local && seenLocalPaths) seenLocalPaths.add(local);
    return hold(renderMdImageTag(alt, src));
  });

  // Links: http(s), session-scoped sandbox files, or workspace files
  s = s.replace(/\[([^\]]+)\]\((sandbox:\/mnt\/data\/[^)\n]+|[^)\s]+)\)/g, (full, label, href) => {
    const rawHref = unescapeHtml(href).trim();
    const local = parseSandboxFile(rawHref) ? rawHref : normalizeLocalFilePath(rawHref);
    if (local) {
      if (seenLocalPaths) seenLocalPaths.add(local);
      return hold(renderLocalFileControl(local, label));
    }
    if (/^https?:\/\/[^\s)]+$/i.test(rawHref)) {
      return hold(`<a href="${esc(rawHref)}" target="_blank" rel="noopener noreferrer">${label}</a>`);
    }
    return full;
  });

  // Hold decorated redaction spans before bold/italic regexes so '*' inside credentials never breaks HTML.
  if (redactionMap && s.toLowerCase().includes('oneui_')) {
    s = s.replace(/\boneui_(?:pwd|key|tok|sec)_[a-f0-9]{6,16}\b/gi, (token) => {
      const decorated = decorateEscapedRedactions(token, redactionMap, { inCodeBlock: false });
      return decorated === token ? token : hold(decorated);
    });
  }
  s = s.replace(/\*\*([^*]+)\*\*/g, '<strong>$1</strong>');
  s = s.replace(/(^|[^*])\*([^*]+)\*(?!\*)/g, '$1<em>$2</em>');

  return s.replace(/\u0000SLOT(\d+)\u0000/g, (_, idx) => slots[Number(idx)] || '');
}

const OUTGOING_FILE_EXTS = 'png|jpe?g|gif|webp|pdf|txt|md|markdown|log|csv|tsv|json|ya?ml|toml|ini|conf|xml|py|m?js|cjs|tsx?|jsx|html?|css|sh|sql|zip|tar|gz|docx|xlsx|pptx';
const OUTGOING_IMG_EXT_RE = /\.(?:png|jpe?g|gif|webp)$/i;
const LIST_ITEM_RE = /^([ \t]*)(?:([-*+])|(\d{1,9})\.)[ \t]+(.*)$/;
const TABLE_SEP_RE = /^\s*\|?[\s:-]+\|[\s|:-]*$/;
const MAX_LIST_DEPTH = 32;
const PROVIDER_REF_PREFIX = '<!-- Provider Ref · ';
const PROVIDER_REF_OR_CODE_RE = /`[^`]+`|<!-- Provider Ref · (?:(?:[A-Z][a-z]{2,6}){7}|[a-z]{28}) -->/g;
const PROVIDER_REF_TAIL_RE = /^<!-- Provider Ref · [A-Za-z]{0,49}(?: -{0,2})?$/;

function stripProviderReferences(line, streamingTail) {
  const visible = line.replace(PROVIDER_REF_OR_CODE_RE, match => match.startsWith('`') ? match : '');
  if (!streamingTail) return visible;
  const start = visible.lastIndexOf('<');
  if (start < 0) return visible;
  const tail = visible.slice(start);
  return PROVIDER_REF_PREFIX.startsWith(tail) || PROVIDER_REF_TAIL_RE.test(tail)
    ? visible.slice(0, start)
    : visible;
}

function countIndent(str) {
  let width = 0;
  for (let i = 0; i < str.length; i++) {
    if (str[i] === '\t') width += 4 - (width % 4);
    else if (str[i] === ' ') width += 1;
    else break;
  }
  return width;
}

function stripIndent(line, maxSpaces) {
  if (maxSpaces <= 0) return line;
  let removed = 0;
  let idx = 0;
  while (idx < line.length && removed < maxSpaces) {
    if (line[idx] === ' ') {
      removed += 1;
      idx += 1;
    } else if (line[idx] === '\t') {
      const tabWidth = 4 - (removed % 4);
      if (removed + tabWidth <= maxSpaces) {
        removed += tabWidth;
        idx += 1;
      } else {
        return ' '.repeat(removed + tabWidth - maxSpaces) + line.slice(idx + 1);
      }
    } else {
      break;
    }
  }
  return line.slice(idx);
}

function renderCodeBlockHtml(lang, code, isStreaming = false, redactionMap = null) {
  const safeLang = esc(lang || 'text');
  const decorate = text => decorateEscapedRedactions(esc(text), redactionMap, { inCodeBlock: true });
  const safeCode = !isStreaming && /^(?:diff|patch)$/i.test(lang)
    ? code.split('\n').map(line => /^[+-]/.test(line)
      ? `<span class="diff-${line[0] === '+' ? 'add' : 'del'}">${decorate(line)}</span>`
      : decorate(line)).join('\n')
    : decorate(code);
  const cls = isStreaming ? 'code-block is-streaming' : 'code-block';
  return `<div class="${cls}"><div class="code-head"><span>${safeLang}</span><button class="copy-btn" type="button">复制</button></div><pre><code>${safeCode}</code></pre></div>`;
}

function extractFencedBlocks(text, isStreaming, redactionMap, hideProviderReferences) {
  const tokens = [];
  const plainLines = [];
  const rawLines = text.split('\n');
  let fence = null;
  let offset = 0;
  let start = 0;

  const pushPlain = (rawLine) => {
    const line = hideProviderReferences ? stripProviderReferences(rawLine, isStreaming && offset > text.length) : rawLine;
    tokens.push({ type: 'line', text: line, start });
    plainLines.push(line);
  };

  const flushFence = (unclosed) => {
    tokens.push({
      type: 'code',
      start: fence.start,
      indent: fence.indent,
      html: renderCodeBlockHtml(fence.lang, fence.lines.join('\n'), unclosed && isStreaming, redactionMap),
    });
    fence = null;
  };

  const tryOpenFence = (rawLine) => {
    const openMatch = rawLine.match(/^([ \t]*)(`{3,}|~{3,})(.*)$/);
    if (!openMatch) return false;
    if (openMatch[2][0] === '`' && openMatch[3].includes('`')) return false;
    const indentStr = openMatch[1];
    const marker = openMatch[2];
    const info = openMatch[3].trim();
    fence = {
      start,
      char: marker[0],
      len: marker.length,
      indent: countIndent(indentStr),
      lang: info.split(/\s+/)[0] || 'text',
      lines: [],
    };
    return true;
  };

  for (const rawLine of rawLines) {
    start = offset;
    offset += rawLine.length + 1;
    if (!fence) {
      if (!tryOpenFence(rawLine)) pushPlain(rawLine);
      continue;
    }

    const closeRe = fence.char === '`'
      ? /^([ \t]*)(`{3,})[ \t]*$/
      : /^([ \t]*)(~{3,})[ \t]*$/;
    const closeMatch = rawLine.match(closeRe);
    if (closeMatch && closeMatch[2].length >= fence.len && countIndent(closeMatch[1]) <= fence.indent + 3) {
      flushFence(false);
      continue;
    }

    // If an indented fence (e.g. inside a list item) is left unclosed and a dedented
    // non-blank line exits the container, close the fence and re-process that line.
    if (fence.indent > 0 && rawLine.trim() !== '' && countIndent(rawLine) < fence.indent) {
      flushFence(false);
      if (!tryOpenFence(rawLine)) pushPlain(rawLine);
      continue;
    }

    fence.lines.push(stripIndent(rawLine, fence.indent));
  }

  // Keep unclosed fenced code blocks rendered as code blocks (CommonMark + flicker-free SSE streaming)
  if (fence) {
    flushFence(true);
  }

  return {
    tokens,
    plainTextWithoutFences: plainLines.join('\n'),
  };
}

function isTableStart(tokens, i) {
  return (
    i + 1 < tokens.length &&
    tokens[i].type === 'line' &&
    tokens[i + 1].type === 'line' &&
    tokens[i].text.includes('|') &&
    TABLE_SEP_RE.test(tokens[i + 1].text.trim())
  );
}

function renderListNode(list) {
  const startAttr = list.tag === 'ol' && Number.isSafeInteger(list.start) && list.start !== 1
    ? ` start="${list.start}"`
    : '';
  const itemsHtml = list.items.map((item) => {
    const inner = item.segments.map((seg) => {
      if (seg.type === 'inline') return seg.lines.join('<br>');
      if (seg.type === 'list') return renderListNode(seg.node);
      return seg.html;
    }).join('');
    return `<li>${inner}</li>`;
  }).join('');
  return `<${list.tag}${startAttr}>${itemsHtml}</${list.tag}>`;
}

function createListItem(content, seenLocalPaths, redactionMap = null) {
  return {
    segments: [{ type: 'inline', lines: [renderInlineMd(esc(content), seenLocalPaths, redactionMap)] }],
  };
}

function parseListBlock(tokens, startIndex, seenLocalPaths, redactionMap = null) {
  const firstMatch = tokens[startIndex].text.match(LIST_ITEM_RE);
  const firstTag = firstMatch[2] ? 'ul' : 'ol';
  const rootList = {
    tag: firstTag,
    indent: countIndent(firstMatch[1]),
    start: firstTag === 'ol' ? Number(firstMatch[3]) : null,
    items: [createListItem(firstMatch[4], seenLocalPaths, redactionMap)],
  };
  const stack = [rootList];
  let i = startIndex + 1;

  const currentItem = () => {
    const top = stack[stack.length - 1];
    return top.items[top.items.length - 1];
  };

  while (i < tokens.length) {
    const token = tokens[i];

    if (token.type === 'code') {
      if (token.indent < stack[0].indent + 2) break;
      while (stack.length > 1 && token.indent < stack[stack.length - 1].indent + 2) {
        stack.pop();
      }
      currentItem().segments.push({ type: 'html', html: token.html });
      i++;
      continue;
    }

    const line = token.text;
    const trimmed = line.trim();

    if (!trimmed) {
      let j = i + 1;
      while (j < tokens.length && tokens[j].type === 'line' && !tokens[j].text.trim()) j++;
      if (j >= tokens.length) break;

      const nextToken = tokens[j];
      if (nextToken.type === 'code') {
        if (nextToken.indent >= stack[0].indent + 2) {
          i = j;
          continue;
        }
        break;
      }

      const nextListMatch = nextToken.text.match(LIST_ITEM_RE);
      if (nextListMatch) {
        const nextIndent = countIndent(nextListMatch[1]);
        const nextTag = nextListMatch[2] ? 'ul' : 'ol';
        if (nextIndent >= stack[0].indent + 2 || (nextIndent === stack[0].indent && nextTag === stack[0].tag)) {
          i = j;
          continue;
        }
        break;
      }
      break;
    }

    const itemMatch = line.match(LIST_ITEM_RE);
    if (itemMatch) {
      const indent = countIndent(itemMatch[1]);
      const tag = itemMatch[2] ? 'ul' : 'ol';
      const start = tag === 'ol' ? Number(itemMatch[3]) : null;
      const content = itemMatch[4];

      if (indent < stack[0].indent) break;

      while (stack.length > 1 && indent < stack[stack.length - 1].indent) {
        stack.pop();
      }

      const top = stack[stack.length - 1];
      if (indent >= top.indent + 2) {
        if (stack.length < MAX_LIST_DEPTH) {
          const childList = {
            tag,
            indent,
            start,
            items: [createListItem(content, seenLocalPaths, redactionMap)],
          };
          currentItem().segments.push({ type: 'list', node: childList });
          stack.push(childList);
        } else {
          top.items.push(createListItem(content, seenLocalPaths, redactionMap));
        }
      } else if (top.tag === tag) {
        top.items.push(createListItem(content, seenLocalPaths, redactionMap));
      } else if (stack.length === 1) {
        break;
      } else {
        stack.pop();
        const siblingList = {
          tag,
          indent,
          start,
          items: [createListItem(content, seenLocalPaths, redactionMap)],
        };
        currentItem().segments.push({ type: 'list', node: siblingList });
        stack.push(siblingList);
      }
      i++;
      continue;
    }

    if (
      /^(#{1,4}\s+|>\s?|[-*_]{3,}$)/.test(trimmed) ||
      isTableStart(tokens, i)
    ) {
      break;
    }

    const lineIndent = countIndent(line);
    if (lineIndent >= stack[0].indent + 2) {
      while (stack.length > 1 && lineIndent < stack[stack.length - 1].indent + 2) {
        stack.pop();
      }
      const item = currentItem();
      const rendered = renderInlineMd(esc(trimmed), seenLocalPaths, redactionMap);
      const lastSeg = item.segments[item.segments.length - 1];
      if (lastSeg && lastSeg.type === 'inline') {
        lastSeg.lines.push(rendered);
      } else {
        item.segments.push({ type: 'inline', lines: [rendered] });
      }
      i++;
      continue;
    }

    break;
  }

  return { html: renderListNode(rootList), nextIndex: i };
}

function outgoingFileRegex(workspace) {
  const prefix = escapeRegExp(workspace);
  return new RegExp(`(?:file://)?(${prefix}[^\\s\`"'<>()\\[\\]{}，。；：！？、]+?\\.(?:${OUTGOING_FILE_EXTS}))`, 'gi');
}

function renderOutgoingFilesTray(plainTextWithoutFences, seenLocalPaths) {
  const workspace = workspacePrefix();
  if (!workspace) return '';
  const found = [];
  const added = new Set(seenLocalPaths || []);
  for (const m of plainTextWithoutFences.matchAll(outgoingFileRegex(workspace))) {
    const p = m[1];
    if (!p || added.has(p)) continue;
    added.add(p);
    found.push(p);
    if (found.length >= 6) break;
  }
  if (!found.length) return '';

  const cards = found.map((p) => {
    const name = p.split('/').pop() || p;
    if (OUTGOING_IMG_EXT_RE.test(p)) {
      return renderMdImageTag(esc(name), esc(p));
    }
    return renderLocalFileControl(p, esc(name));
  });
  return `<div class="md-file-bar">${cards.join('')}</div>`;
}

export function renderMarkdown(rawText, opts = {}) {
  const {
    includeOutgoingTray = true, isStreaming = false, redactionMap = null,
    maskCredentials = false, createdAt = '', hideProviderReferences = false,
  } = opts;
  const rawMap = redactionMap || state.currentRedactionMap || null;
  const activeRedactionMap = rawMap
    ? { __redactionCtx: true, map: rawMap, masked: !isStreaming && Boolean(maskCredentials), createdAt }
    : null;
  const normalized = String(rawText ?? '').replace(/\r\n?/g, '\n');
  const text = trimIncompletePlaceholderTail(normalized, isStreaming, activeRedactionMap);
  const stream = opts.stream;
  const prefix = stream?.prefix;
  const seenLocalPaths = new Set(prefix?.paths);
  const tail = prefix ? text.slice(prefix.length) : text;
  const { tokens, plainTextWithoutFences } = extractFencedBlocks(tail, isStreaming, activeRedactionMap, hideProviderReferences);

  const html = [];
  let boundary;
  let i = 0;

  while (i < tokens.length) {
    const token = tokens[i];
    if (stream && html.length && i + 2 < tokens.length && (token.type === 'code' || token.text.trim())) {
      boundary = { index: i, blocks: html.length, paths: seenLocalPaths.size };
    }
    if (token.type === 'code') {
      html.push(token.html);
      i++;
      continue;
    }

    const line = token.text;
    const trimmed = line.trim();

    if (!trimmed) {
      i++;
      continue;
    }

    const heading = trimmed.match(/^(#{1,4})\s+(.+)$/);
    if (heading) {
      const level = heading[1].length;
      html.push(`<h${level}>${renderInlineMd(esc(heading[2]), seenLocalPaths, activeRedactionMap)}</h${level}>`);
      i++;
      continue;
    }

    if (/^[-*_]{3,}$/.test(trimmed)) {
      html.push('<hr>');
      i++;
      continue;
    }

    if (trimmed.startsWith('>')) {
      const quoteLines = [];
      while (i < tokens.length && tokens[i].type === 'line' && tokens[i].text.trim().startsWith('>')) {
        quoteLines.push(renderInlineMd(esc(tokens[i].text.trim().replace(/^>\s?/, '')), seenLocalPaths, activeRedactionMap));
        i++;
      }
      html.push(`<blockquote>${quoteLines.join('<br>')}</blockquote>`);
      continue;
    }

    if (isTableStart(tokens, i)) {
      const parseCells = (row) =>
        row
          .trim()
          .replace(/^\||\|$/g, '')
          .split('|')
          .map((c) => renderInlineMd(esc(c.trim()), seenLocalPaths, activeRedactionMap));
      const headers = parseCells(tokens[i].text);
      i += 2;
      const bodyRows = [];
      while (i < tokens.length && tokens[i].type === 'line' && tokens[i].text.trim() && tokens[i].text.includes('|')) {
        bodyRows.push(parseCells(tokens[i].text));
        i++;
      }
      html.push(
        `<table><thead><tr>${headers.map((h) => `<th>${h}</th>`).join('')}</tr></thead><tbody>${bodyRows
          .map((r) => `<tr>${r.map((c) => `<td>${c}</td>`).join('')}</tr>`)
          .join('')}</tbody></table>`
      );
      continue;
    }

    if (LIST_ITEM_RE.test(line)) {
      const parsed = parseListBlock(tokens, i, seenLocalPaths, activeRedactionMap);
      html.push(parsed.html);
      i = parsed.nextIndex;
      continue;
    }

    const para = [];
    while (
      i < tokens.length &&
      tokens[i].type === 'line' &&
      tokens[i].text.trim() &&
      !LIST_ITEM_RE.test(tokens[i].text) &&
      !/^(#{1,4}\s+|>\s?|[-*_]{3,}$)/.test(tokens[i].text.trim()) &&
      !isTableStart(tokens, i)
    ) {
      para.push(renderInlineMd(esc(tokens[i].text), seenLocalPaths, activeRedactionMap));
      i++;
    }
    if (!para.length) {
      para.push(renderInlineMd(esc(line), seenLocalPaths, activeRedactionMap));
      i++;
    }
    html.push(`<p>${para.join('<br>')}</p>`);
  }

  const priorPlain = prefix?.plain || '';
  if (boundary) {
    const frozenLines = tokens.slice(0, boundary.index).filter((token) => token.type === 'line');
    const length = (prefix?.length || 0) + tokens[boundary.index].start;
    const firstBreak = text.indexOf('\n', length);
    stream.prefix = {
      length,
      stableThrough: text.indexOf('\n', firstBreak + 1) + 1,
      plain: priorPlain + frozenLines.map((token) => token.text + '\n').join(''),
      paths: [...seenLocalPaths].slice(0, boundary.paths),
    };
    stream.frozen = html.splice(0, boundary.blocks).join('');
  }
  if (includeOutgoingTray) {
    const tray = renderOutgoingFilesTray(priorPlain + plainTextWithoutFences, seenLocalPaths);
    if (tray) html.push(tray);
  }

  return html.join('');
}

export function renderStreamMarkdown(source, previous, { hideProviderReferences = false } = {}) {
  const map = state.currentRedactionMap;
  const workspace = workspacePrefix();
  const normalized = source.replace(/\r\n?/g, '\n');
  const reuse = previous?.prefix && previous.map === map && previous.workspace === workspace &&
    previous.hideProviderReferences === hideProviderReferences &&
    normalized.startsWith(previous.source.slice(0, previous.prefix.stableThrough));
  const stream = { prefix: reuse ? previous.prefix : null, frozen: '' };
  const tail = renderMarkdown(normalized, { isStreaming: true, redactionMap: map, stream, hideProviderReferences });
  return { source: normalized, map, workspace, prefix: stream.prefix, frozen: stream.frozen, tail, reset: !reuse, hideProviderReferences };
}
