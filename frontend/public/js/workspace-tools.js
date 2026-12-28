const tools = {
  status: { button: 'hostStatusBtn', label: '本机状态', refreshMs: 2000 },
  ledger: { button: 'ledgerBtn', label: '订阅账本', refreshMs: 60000 },
};

export function initWorkspaceTools(app) {
  const dialog = document.getElementById('workspaceTool');
  const body = document.getElementById('workspaceToolBody');
  const feedback = document.createElement('p');
  feedback.className = 'workspace-tool-feedback';
  feedback.setAttribute('role', 'status');
  const panels = new Map();
  let active;
  let timer;

  function stopRefresh() {
    clearTimeout(timer);
    timer = undefined;
  }

  async function refresh(panel) {
    if (active !== panel || !dialog.open || document.hidden || !panel.refresh) return;
    if (panel.pending) return;
    panel.pending = true;
    try {
      await panel.refresh();
    } finally {
      panel.pending = false;
      if (active === panel && dialog.open && !document.hidden) {
        timer = setTimeout(() => refresh(panel), panel.refreshMs);
      }
    }
  }

  for (const [name, tool] of Object.entries(tools)) {
    document.getElementById(tool.button).addEventListener('click', async () => {
      stopRefresh();
      document.getElementById('workspaceToolTitle').textContent = tool.label;
      const night = app.classList.contains('night');
      dialog.classList.toggle('night', night);
      if (!dialog.open) dialog.showModal();
      let panel = panels.get(name);
      if (panel) {
        active = panel;
        panel.element.classList.toggle('night', night);
        body.replaceChildren(panel.element);
        await refresh(panel);
        return;
      }

      panel = { refreshMs: tool.refreshMs };
      active = panel;
      feedback.textContent = '正在加载…';
      body.replaceChildren(feedback);
      try {
        const [response, module] = await Promise.all([
          fetch(`/tools/${name}.html`),
          import(`/tools/${name}.js`),
        ]);
        if (!response.ok) throw new Error('面板加载失败');
        const element = document.createElement('div');
        const root = element.attachShadow({ mode: 'open' });
        const style = document.createElement('link');
        style.rel = 'stylesheet';
        style.href = `/tools/${name}.css?v=ui-final-20261228`;
        const template = document.createElement('template');
        template.innerHTML = await response.text();
        root.append(style, template.content);
        panel.element = element;
        panel.refresh = module.mount(root, dialog);
        panels.set(name, panel);
        if (active !== panel || !dialog.open) return;
        element.classList.toggle('night', night);
        body.replaceChildren(element);
        await refresh(panel);
      } catch {
        if (active === panel) feedback.textContent = '面板加载失败，请关闭后重试。';
      }
    });
  }

  dialog.addEventListener('close', () => {
    if (!dialog.open) {
      stopRefresh();
      active = undefined;
    }
  });
  document.addEventListener('visibilitychange', () => {
    stopRefresh();
    if (active && !document.hidden) void refresh(active);
  });
  return dialog;
}
