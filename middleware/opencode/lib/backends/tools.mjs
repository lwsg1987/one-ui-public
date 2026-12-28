import { HOME_DIR, WORKSPACE_DIR } from './common.mjs';

const TOOL_DISPLAY_NAMES = {
  run_command: '执行命令',
  terminal: '执行命令',
  command_execution: '执行命令',
  read_file: '读取文件',
  view_file: '读取文件',
  edit_file: '编辑文件',
  replace_file_content: '编辑文件',
  multi_replace_file_content: '编辑文件',
  patch: '编辑文件',
  sed_file: '编辑文件',
  write_file: '写入文件',
  write_to_file: '写入文件',
  grep_search: '搜索代码',
  search_files: '搜索代码',
  find_by_name: '查找文件',
  list_dir: '浏览目录',
  search_web: '搜索网页',
  web_search: '搜索网页',
  read_url_content: '读取网页',
  web_extract: '读取网页',
  open_browser_url: '打开网页',
  read_browser_page: '读取页面',
  call_mcp_tool: '调用 MCP',
  invoke_subagent: '子智能体',
  define_subagent: '定义子智能体',
  manage_task: '管理后台任务',
  command_status: '查看命令状态',
  send_command_input: '发送命令输入',
  ask_question: '询问确认',
  update_steps: '更新执行清单',
  run_workflow: '执行工作流',
  schedule: '定时任务',
  generate_image: '生成图片',
  memory: '长期记忆',
};

function compactOneLine(value, maxLen = 220) {
  const s = String(value ?? '').replace(/\r\n?/g, '\n').replace(/\s+/g, ' ').trim();
  if (!s) return '';
  return s.length > maxLen ? `${s.slice(0, maxLen - 1)}…` : s;
}

export function shortenDisplayPath(rawPath) {
  const s = String(rawPath || '').trim();
  if (!s) return '';
  const ws = WORKSPACE_DIR.endsWith('/') ? WORKSPACE_DIR : `${WORKSPACE_DIR}/`;
  if (s.startsWith(ws)) return s.slice(ws.length);
  if (s.startsWith(HOME_DIR + '/')) return `~/${s.slice(HOME_DIR.length + 1)}`;
  return s;
}

function summarizeToolParams(toolName, params) {
  if (!params || typeof params !== 'object') return '';
  const name = String(toolName || '').toLowerCase();

  if (name === 'run_command' || name === 'terminal' || name === 'command_execution') {
    const cmd = compactOneLine(params.CommandLine || params.command || params.cmd || '', 240);
    return cmd ? `$ ${cmd}` : '';
  }

  if (name === 'read_file' || name === 'view_file') {
    const p = shortenDisplayPath(params.Path || params.path || params.AbsolutePath || params.file_path);
    const start = params.StartLine ?? params.start_line ?? params.offset;
    const end = params.EndLine ?? params.end_line;
    const range = start != null ? ` (L${start}${end != null ? `-L${end}` : ''})` : '';
    return p ? `${p}${range}` : '';
  }

  if (
    name === 'edit_file' ||
    name === 'replace_file_content' ||
    name === 'multi_replace_file_content' ||
    name === 'write_file' ||
    name === 'write_to_file' ||
    name === 'patch' ||
    name === 'sed_file'
  ) {
    const p = shortenDisplayPath(params.Path || params.path || params.TargetFile || params.file_path);
    const editsCount = Array.isArray(params.Edits) ? params.Edits.length : Array.isArray(params.ReplacementChunks) ? params.ReplacementChunks.length : 0;
    const suffix = editsCount > 1 ? `（${editsCount} 处修改）` : '';
    return p ? `${p}${suffix}` : '';
  }

  if (name === 'grep_search' || name === 'search_files') {
    const q = compactOneLine(params.Query || params.pattern || params.query || '', 120);
    const p = shortenDisplayPath(params.SearchPath || params.path || '');
    if (q && p) return `「${q}」 @ ${p}`;
    return q ? `「${q}」` : p;
  }

  if (name === 'find_by_name' || name === 'list_dir') {
    const p = shortenDisplayPath(params.SearchDirectory || params.DirectoryPath || params.path || '');
    const pat = compactOneLine(params.Pattern || params.pattern || '', 80);
    return pat ? `${p || '.'} (${pat})` : p;
  }

  if (name === 'search_web' || name === 'web_search') {
    return compactOneLine(params.query || params.Query || '', 180);
  }

  if (name === 'read_url_content' || name === 'web_extract' || name === 'open_browser_url') {
    const urls = Array.isArray(params.urls) ? params.urls.join(', ') : '';
    return compactOneLine(params.Url || params.url || urls, 200);
  }

  if (name === 'call_mcp_tool') {
    const srv = params.ServerName || '';
    const fn = params.ToolName || '';
    const argsStr = params.Arguments ? compactOneLine(JSON.stringify(params.Arguments), 150) : '';
    const head = [srv, fn].filter(Boolean).join('/');
    return argsStr && argsStr !== '{}' ? `${head} ${argsStr}` : head;
  }

  if (name === 'invoke_subagent') {
    const role = compactOneLine(params.Role || params.TypeName || '', 60);
    const prompt = compactOneLine(params.Prompt || '', 150);
    return [role, prompt].filter(Boolean).join(' · ');
  }

  if (name === 'manage_task') {
    const act = compactOneLine(params.Action || '', 30);
    const tid = compactOneLine(params.TaskId || '', 60);
    return [act, tid].filter(Boolean).join(' ');
  }

  const pairs = [];
  for (const [k, v] of Object.entries(params)) {
    if (v === undefined || v === null || v === '') continue;
    if (k === 'Content' || k === 'Replacement' || k === 'Target' || k === 'Edits') continue;
    const val = typeof v === 'string' ? compactOneLine(v, 90) : compactOneLine(JSON.stringify(v), 90);
    if (val) pairs.push(`${k}: ${val}`);
    if (pairs.length >= 3) break;
  }
  return compactOneLine(pairs.join(' · '), 220);
}

export function summarizeToolOutput(rawOutput) {
  const text = String(rawOutput ?? '').replace(/\r\n?/g, '\n').trim();
  if (!text) return { summary: '', isError: false };

  const exitMatch = text.match(/Command exited with code\s+(-?\d+)/i);
  if (exitMatch) {
    const code = Number(exitMatch[1]);
    const isError = Number.isFinite(code) && code !== 0;
    const outIdx = text.indexOf('Command output:');
    let body = outIdx >= 0 ? text.slice(outIdx + 'Command output:'.length).trim() : '';
    const lines = body
      .split('\n')
      .map((l) => l.trim())
      .filter((l) => l && !/^<truncated\b/i.test(l));
    const sample = lines.length ? compactOneLine(lines.slice(0, 2).join(' | '), 140) : '';
    return {
      summary: sample ? `退出码 ${code} · ${sample}` : `退出码 ${code}`,
      isError,
    };
  }

  const firstLines = text
    .split('\n')
    .map((l) => l.trim())
    .filter((l) => l && !/^<truncated\b/i.test(l));
  const first = firstLines[0] || '';
  const isError = /^(?:error|failed|exception|fatal|encountered error)/i.test(first);
  return {
    summary: compactOneLine(first, 150),
    isError,
  };
}

export function formatGenericToolStep(toolName, params, options = {}) {
  const rawName = String(toolName || 'tool').trim();
  const baseLabel = TOOL_DISPLAY_NAMES[rawName] || rawName;
  let title = baseLabel;
  if (rawName === 'call_mcp_tool' && params?.ToolName) {
    title = `MCP · ${params.ServerName ? `${params.ServerName}/` : ''}${params.ToolName}`;
  } else if (rawName === 'invoke_subagent' && (params?.Role || params?.TypeName)) {
    title = `子智能体 · ${compactOneLine(params.Role || params.TypeName, 40)}`;
  } else if (typeof params?.toolSummary === 'string' && params.toolSummary.trim()) {
    title = `${baseLabel} · ${compactOneLine(params.toolSummary, 48)}`;
  }

  const paramLine = summarizeToolParams(rawName, params);
  const { summary: outSummary, isError } = summarizeToolOutput(options.output);
  const detailParts = [];
  if (paramLine) detailParts.push(paramLine);
  if (outSummary && options.state === 'DONE') detailParts.push(`→ ${outSummary}`);
  const detail = detailParts.join('\n').slice(0, 500);

  const brief = paramLine
    ? compactOneLine(paramLine.replace(/^\$\s*/, ''), 44)
    : '';
  const statusLabel = brief ? `${baseLabel}：${brief}` : `正在${baseLabel}…`;
  const durationMs =
    Number.isFinite(Number(options.durationSeconds)) && Number(options.durationSeconds) >= 0
      ? Math.round(Number(options.durationSeconds) * 1000)
      : undefined;

  return {
    key: options.key || undefined,
    kind: 'tool',
    title,
    detail,
    status: options.state === 'DONE' ? (isError ? 'error' : 'done') : 'running',
    durationMs,
    statusLabel,
  };
}
