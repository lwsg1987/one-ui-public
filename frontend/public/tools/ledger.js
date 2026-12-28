const beijingTime = (value) => new Date(value).toLocaleString("zh-CN", { timeZone: "Asia/Shanghai", hour12: false });
const SYNC_PROVIDERS = ["hetzner", "netcup", "openrouter", "opencode", "google"];
const PROVIDER_LABEL = {
  hetzner: "Hetzner", netcup: "netcup", openrouter: "OpenRouter",
  opencode: "OpenCode", google: "Google", openai: "OpenAI",
  anthropic: "Anthropic", github: "GitHub", cloudflare: "Cloudflare",
  custom: "custom", other: "other",
};
const CURRENCY_SIGN = { CNY: "¥", USD: "$", EUR: "€", GBP: "£", JPY: "¥", HKD: "HK$", SGD: "S$", TWD: "NT$" };

export function mount(root, dialog) {
  const $ = (id) => root.getElementById(id);
  const STATE = { summary: null, items: [], settings: null, editId: null };

  /* ---------------- utils ---------------- */
  const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
  const money = (n) => (Number(n) || 0).toLocaleString("zh-CN", { minimumFractionDigits: 2, maximumFractionDigits: 2 });
  const money0 = (n) => (Number(n) || 0).toLocaleString("zh-CN", { maximumFractionDigits: 0 });

  function toast(msg, kind = "", title = "") {
    const el = document.createElement("div");
    el.className = "toast " + kind;
    el.innerHTML = (title ? `<b>${esc(title)}</b>` : "") + esc(msg);
    const active = root.querySelector("dialog[open] .modal");
    (active || $("toasts")).appendChild(el);
    setTimeout(() => el.remove(), kind === "err" ? 9000 : 4500);
  }

  async function api(path, opts = {}) {
    const res = await fetch("/api/ledger/" + path, {
      headers: { "Content-Type": "application/json", "X-Requested-With": "one-ui" },
      ...opts,
      body: opts.body ? JSON.stringify(opts.body) : undefined,
    });
    const txt = await res.text();
    let data = null;
    try { data = txt ? JSON.parse(txt) : null; } catch { data = { raw: txt }; }
    if (!res.ok) throw new Error((data && (data.error || data.detail || data.message)) || `HTTP ${res.status}`);
    return data;
  }

  /* ---------------- load / render ---------------- */
  async function load() {
    try {
      const { summary, items, settings, fx } = await api("overview");
      STATE.summary = summary;
      STATE.items = items;
      STATE.settings = settings;
      STATE.fx = fx;
      render();
      const fxTxt = STATE.fx
        ? `1 EUR = ¥${(STATE.fx.rates.EUR || 0).toFixed(4)} · 1 USD = ¥${(STATE.fx.rates.USD || 0).toFixed(4)} · 汇率 ${STATE.fx.source || "内置"}${STATE.fx.updated_at ? " · " + beijingTime(STATE.fx.updated_at) : ""} 更新`
        : "";
      $("stamp").textContent = (fxTxt ? fxTxt + " ｜ " : "") + "数据更新于 " + beijingTime(summary.generated_at);
    } catch (e) {
      toast("加载失败：" + e.message, "err", "出错了");
    }
  }

  function render() {
    renderSyncButtons();
    renderKpis();
    renderReminders();
    renderDist();
    renderMonths();
    renderTable();
  }

  const NEED_KEY = { hetzner: "hetzner_token", netcup: "netcup_apikey", openrouter: "openrouter_key", opencode: "opencode_token" };
  const UNSUPPORTED = new Set(["google"]);

  function renderSyncButtons() {
    const set = (STATE.settings && STATE.settings._secrets_set) || {};
    $("syncBtns").innerHTML = SYNC_PROVIDERS.map((p) => {
      if (UNSUPPORTED.has(p))
        return `<button class="tiny ghost dim" data-action="syncProvider" data-value="${p}" title="Google Cloud 需要 OAuth 服务账号，当前版本不支持自动拉取；请手动录入">⟳ ${PROVIDER_LABEL[p]}</button>`;
      const need = NEED_KEY[p];
      const ready = !need || !!set[need];
      const tip = ready ? `从 ${PROVIDER_LABEL[p]} API 拉取` : `未配置 ${PROVIDER_LABEL[p]} 的 key —— 去设置填，或让我从密码本注入`;
      return `<button class="tiny ghost ${ready ? "" : "dim"}" data-action="syncProvider" data-value="${p}" title="${tip}">⟳ ${PROVIDER_LABEL[p]}</button>`;
    }).join("");
  }

  function renderKpis() {
    const s = STATE.summary;
    if (!s) return;
    const next = (s.reminders || [])[0];
    const k = [
      { k: "月度支出（折合）", v: `¥${money(s.monthly_cny)}`, sub: `年付已按 ÷12 摊平 · 年化 ¥${money0(s.yearly_cny)}` },
      { k: "活跃条目", v: `${s.active_count}<small>/ ${s.total_count}</small>`, sub: `一次性/试用另计 ¥${money(s.oneoff_cny)}` },
      { k: "紧急提醒", v: `${s.overdue_count + s.next7_count}`, sub: `逾期 ${s.overdue_count} · 7 天内 ${s.next7_count}`, alert: s.overdue_count + s.next7_count > 0 },
      { k: "下一条续费", v: next ? (next.bucket === "overdue" ? "逾期" : `${next.days_left}<small>天</small>`) : "—", sub: next ? `${next.name} · ${next.renewal_date}` : "30 天内无到期", alert: !!next && (next.bucket === "overdue" || next.days_left <= 3) },
    ];
    $("kpis").innerHTML = k.map(
      (x) => `<div class="kpi ${x.alert ? "alert" : ""}">
        <div class="k">${esc(x.k)}</div>
        <div class="v">${x.v}</div>
        <div class="sub">${esc(x.sub)}</div></div>`
    ).join("");
  }

  function renderReminders() {
    const s = STATE.summary;
    const rems = s.reminders || [];
    $("remTag").textContent = rems.length ? `${rems.length} 条待处理` : "全部安全";
    if (!rems.length) {
      $("rems").innerHTML = `<div class="empty">🎉 30 天内没有需要续费的条目</div>`;
      return;
    }
    $("rems").innerHTML = rems.map((r) => `
      <div class="rem ${r.bucket}">
        <div class="bar"></div>
        <div class="info">
          <div class="nm">${esc(r.name)}</div>
          <div class="meta">${esc(PROVIDER_LABEL[r.provider] || r.provider)} · ${esc(r.renew_bj_date)}${r.renew_bj_time ? " " + esc(r.renew_bj_time) + " 北京" : ""} · ${esc(r.cycle_label)} ${esc(CURRENCY_SIGN[r.currency] || "")}${money(r.amount)} · 折合 ¥${money(r.monthly_cny)}/月</div>
        </div>
        <div class="days">${r.bucket === "overdue" ? "逾期" : r.days_left + " 天"}</div>
        <div class="act">
          <button class="tiny" data-action="renewItem" data-value="${r.id}" title="确认已续费，自动按周期推到下个日期">已续费</button>
          <button class="tiny ghost" data-action="openItem" data-value="${r.id}">改</button>
        </div>
      </div>`).join("");
  }

  function renderDist() {
    const s = STATE.summary;
    const byProvider = s.by_provider || [];
    const byCat = s.by_category || [];
    if (!byProvider.length) {
      const hasItems = (STATE.items || []).length > 0;
      $("dist").innerHTML = `<div class="empty">${hasItems
        ? "条目有了，但金额还是 0（或周期为一次性/试用）—— 把价格填上就会出占比"
        : "还没有支出条目，点右上角「添加订阅」"}</div>`;
      return;
    }
    const rows = (list, cls) => list.map((b) => `
      <div class="bar-row">
        <div class="lbl"><b>${esc(PROVIDER_LABEL[b.key] || b.key)}</b><span>¥${money(b.monthly_cny)} · ${b.pct}%</span></div>
        <div class="track"><div class="fill ${cls}" style="width:${Math.max(2, b.pct)}%"></div></div>
      </div>`).join("");
    $("dist").innerHTML = rows(byProvider, "") +
      `<div style="height:10px"></div><div class="lbl" style="color:var(--txt-faint);font-size:11px;margin-bottom:8px">按类别</div>` +
      rows(byCat, "c2");
  }

  function renderMonths() {
    const cal = (STATE.summary && STATE.summary.calendar) || [];
    const max = Math.max(1, ...cal.map((c) => c.cny));
    if (!cal.length || cal.every((c) => !c.cny)) {
      $("months").innerHTML = `<div class="empty" style="width:100%">暂无现金流 —— 条目金额为 0 或没有填续费日</div>`;
      return;
    }
    const nowMonth = new Date().toISOString().slice(0, 7);
    $("months").innerHTML = cal.map((c) => {
      const h = Math.round((c.cny / max) * 100);
      return `<div class="m" title="${c.month} · ¥${money(c.cny)}">
        <b>${c.cny ? money0(c.cny) : ""}</b>
        <i class="${c.month === nowMonth ? "hit" : ""}" style="height:${Math.max(2, h)}%"></i>
        <em>${c.month.slice(5)}月</em>
      </div>`;
    }).join("");
  }

  function renderTable() {
    const items = STATE.items;
    $("itemTag").textContent = `${items.length} 条`;
    if (!items.length) {
      $("tbody").innerHTML = `<tr><td colspan="9" class="empty">空空如也～先加一条，或者点同步从 API 拉</td></tr>`;
      return;
    }
    $("tbody").innerHTML = items.map((i) => {
      const c = CURRENCY_SIGN[i.currency] || i.currency + " ";
      const pill = i.urgency === "none" ? `<span class="pill none">—</span>` : `<span class="pill ${i.urgency}">${i.days_left < 0 ? "逾期 " + Math.abs(i.days_left) + " 天" : i.days_left + " 天"}</span>`;
      const st = `<span class="pill ${i.status === "active" ? "on" : i.status === "paused" ? "paused" : "off"}">${esc(i.status)}</span>`;
      return `<tr>
        <td><div class="nm">${esc(i.name)}</div>${i.notes ? `<div class="sm">${esc(i.notes).slice(0, 60)}</div>` : ""}</td>
        <td><span class="pill">${esc(PROVIDER_LABEL[i.provider] || i.provider)}</span></td>
        <td><span class="pill">${esc(i.category)}</span></td>
        <td class="num">${c}${money(i.amount)}</td>
        <td>${esc(i.cycle_label)}</td>
        <td class="num"><b>¥${money(i.monthly_cny)}</b></td>
        <td>${esc(i.renew_bj_date || "—")}${i.renew_bj_time ? `<div class="sm">${esc(i.renew_bj_time)} 北京时间</div>` : ""}${i.renew_local ? `<div class="sm">当地 ${esc(i.renew_local)}</div>` : ""}<div class="sm">${pill}</div></td>
        <td>${st}${i.auto_renew ? '<div class="sm">自动续费</div>' : '<div class="sm">手动续费</div>'}</td>
        <td>
          <button class="tiny ghost" data-action="openItem" data-value="${i.id}">编辑</button>
          <button class="tiny ghost" data-action="renewItem" data-value="${i.id}">续费</button>
          <button class="tiny ghost danger" data-action="delItem" data-value="${i.id}">删</button>
        </td></tr>`;
    }).join("");
  }

  /* ---------------- item crud ---------------- */
  function openItem(id) {
    STATE.editId = id || null;
    const it = id ? STATE.items.find((x) => x.id === id) : null;
    $("itemTitle").textContent = it ? "编辑订阅" : "添加订阅";
    const v = (k, d = "") => (it && it[k] !== undefined && it[k] !== null ? it[k] : d);
    $("f_name").value = v("name");
    setSel("f_provider", v("provider", "custom"));
    setSel("f_category", v("category", "vps"));
    setSel("f_currency", v("currency", "CNY"));
    setSel("f_cycle", v("cycle", "monthly"));
    setSel("f_status", v("status", "active"));
    $("f_amount").value = it ? it.amount : 0;
    $("f_renewal").value = (v("renewal_date") || "").slice(0, 10);
    $("f_renew_time").value = v("renew_time") || "";
    setSel("f_renew_tz", v("renew_tz", ""));
    $("f_auto").value = it && it.auto_renew ? "1" : it ? "0" : "1";
    $("f_notes").value = v("notes");
    if (dialog.open && !$("itemMask").open) $("itemMask").showModal();
    $("f_name").focus();
  }

  function setSel(id, val) {
    const el = $(id);
    if (![...el.options].some((o) => o.value === val)) {
      const o = document.createElement("option"); o.textContent = val; o.value = val; el.appendChild(o);
    }
    el.value = val;
  }

  async function saveItem() {
    const body = {
      name: $("f_name").value.trim(),
      provider: $("f_provider").value,
      category: $("f_category").value,
      amount: parseFloat($("f_amount").value) || 0,
      currency: $("f_currency").value,
      cycle: $("f_cycle").value,
      renewal_date: $("f_renewal").value || null,
      renew_time: $("f_renew_time").value || "",
      renew_tz: $("f_renew_tz").value || "",
      status: $("f_status").value,
      auto_renew: $("f_auto").value === "1" ? 1 : 0,
      notes: $("f_notes").value.trim(),
    };
    if (!body.name) { toast("名称不能为空", "err"); return; }
    const save = $("itemSave");
    if (save.disabled) return;
    save.disabled = true;
    try {
      if (STATE.editId) await api(`items/${STATE.editId}`, { method: "PATCH", body });
      else await api("items", { method: "POST", body });
      closeMask("itemMask");
      toast(STATE.editId ? "已更新" : "已添加", "ok");
      await load();
    } catch (e) { toast("保存失败：" + e.message, "err"); }
    finally { save.disabled = false; }
  }

  async function delItem(id) {
    const it = STATE.items.find((x) => x.id === id);
    if (!confirm(`删除「${it ? it.name : id}」？不可恢复。`)) return;
    try { await api(`items/${id}`, { method: "DELETE" }); toast("已删除", "ok"); await load(); }
    catch (e) { toast("删除失败：" + e.message, "err"); }
  }

  async function renewItem(id) {
    try { const r = await api(`items/${id}/renew`, { method: "POST" }); toast(`已续费，下次 ${r.renewal_date}`, "ok"); await load(); }
    catch (e) { toast("操作失败：" + e.message, "err"); }
  }

  /* ---------------- sync ---------------- */
  async function syncProvider(p) {
    toast(`正在从 ${PROVIDER_LABEL[p]} 拉取…`, "", "同步中");
    try {
      const r = await api(`sync/${p}`, { method: "POST" });
      if (!r.ok) { showSync(PROVIDER_LABEL[p] + " 同步失败", `<div class="empty" style="text-align:left">${esc(r.message)}</div>`); return; }
      const st = r.stats || {};
      let html = `<div class="kv"><span>结果</span><b>${esc(r.message)}</b></div>
        <div class="kv"><span>新增 / 更新 / 未变</span><b>${st.created || 0} / ${st.updated || 0} / ${st.unchanged || 0}</b></div>`;
      if (st.errors && st.errors.length) html += `<div class="kv"><span>错误</span><b>${esc(st.errors.join("; "))}</b></div>`;
      const m = r.metrics || {};
      html += Object.entries(m).map(([k, v]) =>
        `<div class="kv"><span>${esc(k)}</span><b>${esc(typeof v === "object" ? JSON.stringify(v) : v)}</b></div>`).join("");
      showSync(PROVIDER_LABEL[p] + " 同步成功", html);
      await load();
    } catch (e) { toast("同步失败：" + e.message, "err"); }
  }

  function showSync(title, html) {
    $("syncTitle").textContent = title;
    $("syncOut").innerHTML = html;
    if (dialog.open && !$("syncMask").open) $("syncMask").showModal();
  }

  /* ---------------- settings ---------------- */
  async function openSettings() {
    try {
      const s = await api("settings");
      STATE.settings = s;
      $("s_alert").value = (s.alert_days || "").toString();
      ["hetzner_token", "netcup_customer", "netcup_apikey", "netcup_apipassword", "netcup_endpoint",
        "openrouter_key", "opencode_base", "opencode_token"].forEach((k) => {
          const el = $("s_" + k);
          if (el) el.value = s[k] || "";
        });
      const fxi = await api("fx");
      $("fxMeta").textContent = `${fxi.source || "内置"}${fxi.updated_at ? " · 更新于 " + beijingTime(fxi.updated_at) : " · 尚未自动更新"}${fxi.auto ? " · 每 6 小时自动拉取" : " · 自动更新已关"}`;
      const fx = JSON.parse(s.fx_rates || "{}");
      $("fxBox").innerHTML = Object.keys(fx).map((c) =>
        `<div><label>1 ${esc(c)} = ? CNY</label><input id="fx_${esc(c)}" type="number" step="0.0001" value="${Number(fx[c])}"></div>`
      ).join("");
      $("testOut").innerHTML = "";
      if (dialog.open && !$("setMask").open) $("setMask").showModal();
    } catch (e) { toast("读取设置失败：" + e.message, "err"); }
  }

  function collectSettings() {
    const out = {};
    ["hetzner_token", "netcup_customer", "netcup_apikey", "netcup_apipassword", "netcup_endpoint",
      "openrouter_key", "opencode_base", "opencode_token"].forEach((k) => {
        const el = $("s_" + k);
        if (el) out[k] = el.value.trim();
      });
    const fx = {};
    root.querySelectorAll("#fxBox input").forEach((inp) => {
      const c = inp.id.replace("fx_", "");
      const v = parseFloat(inp.value);
      if (c && !isNaN(v)) fx[c] = v;
    });
    out.fx_rates = JSON.stringify(fx);
    out.alert_days = JSON.stringify(
      ($("s_alert").value || "3,7,14,30").split(/[,，\s]+/).map((x) => parseInt(x, 10)).filter((x) => x > 0)
    );
    return out;
  }

  async function saveSettings() {
    try { await api("settings", { method: "POST", body: collectSettings() }); toast("设置已保存", "ok"); closeMask("setMask"); await load(); }
    catch (e) { toast("保存失败：" + e.message, "err"); }
  }

  async function refreshFx() {
    $("fxMeta").textContent = "拉取中…";
    try {
      const r = await api("fx/refresh", { method: "POST" });
      toast("汇率已更新：" + r.source, "ok");
      await load();
      await openSettings();
    } catch (e) {
      toast("汇率更新失败：" + e.message, "err");
      $("fxMeta").textContent = "更新失败：" + e.message;
    }
  }

  async function testAll() {
    $("testOut").innerHTML = "测试中…";
    try {
      const r = await api("settings/test", { method: "POST", body: collectSettings() });
      $("testOut").innerHTML = Object.entries(r.results).map(([k, v]) =>
        `<div class="kv"><span>${v.ok ? "✅" : "⚠️"} ${esc(PROVIDER_LABEL[k] || k)}</span><b style="font-weight:400;text-align:right;max-width:62%">${esc(v.note || "")}</b></div>`
      ).join("");
    } catch (e) { $("testOut").innerHTML = `<div class="empty">${esc(e.message)}</div>`; }
  }

  function closeMask(id) {
    $(id).close();
  }

  const actions = new Map([
    ["closeMask", closeMask],
    ["openItem", (id) => openItem(Number(id))],
    ["saveItem", saveItem],
    ["delItem", (id) => delItem(Number(id))],
    ["renewItem", (id) => renewItem(Number(id))],
    ["syncProvider", syncProvider],
    ["openSettings", openSettings],
    ["saveSettings", saveSettings],
    ["refreshFx", refreshFx],
    ["testAll", testAll],
    ["exportCsv", () => { window.location.href = "/api/ledger/export.csv"; }],
  ]);
  root.addEventListener("click", async (event) => {
    const button = event.target.closest("button[data-action]");
    const action = actions.get(button?.dataset.action);
    if (!action || button.disabled) return;
    if (button.id !== "itemSave") button.disabled = true;
    try {
      await action(button.dataset.value);
    } finally {
      button.disabled = false;
    }
  });
  root.addEventListener("keydown", (event) => {
    if (event.key === "Enter" && !event.isComposing && $("itemMask").open &&
        event.target.tagName === "INPUT") {
      event.preventDefault();
      void saveItem();
    }
  });
  dialog.addEventListener("close", () => {
    if (!dialog.open) root.querySelectorAll("dialog[open]").forEach((child) => child.close());
  });
  return load;
}
