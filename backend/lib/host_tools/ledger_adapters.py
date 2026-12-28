"""costwatch · 供应商 API 适配器

每个适配器签名：fn(cfg: dict) -> {"items": [...], "metrics": {...}, "note": str}
- items   : 可用于 upsert 的订阅条目（按 provider + external_id 幂等）
- metrics : 面板展示的原始指标（余额、用量、机器状态等）

失败的适配器抛 AdapterError，前端会显示原因，不影响其他适配器。
"""
from __future__ import annotations

import json
import os
import urllib.error
import urllib.request
from datetime import date, datetime, timedelta
from urllib.parse import urlsplit
from zoneinfo import ZoneInfo


class AdapterError(Exception):
    pass


class NoRedirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, *args, **kwargs):
        return None


OPENER = urllib.request.build_opener(NoRedirect())


def validate_provider_url(url, hostname, env_name):
    allowed = {hostname}
    custom = os.environ.get(env_name, "").strip()
    if custom:
        allowed.add(custom.lower())
    try:
        parts = urlsplit(url)
        valid = (parts.scheme == "https" and parts.hostname in allowed and
                 parts.port in (None, 443) and parts.username is None and
                 parts.password is None and not parts.fragment)
    except ValueError:
        valid = False
    if not valid:
        raise AdapterError(f"供应商地址须使用已配置的 HTTPS 域名（默认 {hostname}）")



def http_json(url: str, method: str = "GET", headers: dict | None = None,
              body: dict | None = None, timeout: int = 25):
    req = urllib.request.Request(url, method=method)
    req.add_header("Accept", "application/json")
    req.add_header("User-Agent", "costwatch/1.0")
    for k, v in (headers or {}).items():
        req.add_header(k, v)
    data = None
    if body is not None:
        data = json.dumps(body).encode("utf-8")
        req.add_header("Content-Type", "application/json")
    try:
        with OPENER.open(req, data=data, timeout=timeout) as r:
            raw = r.read(2_000_000).decode("utf-8", "replace")
            return json.loads(raw) if raw.strip() else {}
    except urllib.error.HTTPError as e:
        raise AdapterError(f"HTTP {e.code}")
    except urllib.error.URLError as e:
        raise AdapterError(f"网络不可达 · {e.reason}")
    except json.JSONDecodeError:
        raise AdapterError("返回内容不是合法 JSON")


def _next_month_first() -> str:
    t = datetime.now(ZoneInfo("Asia/Shanghai")).date()
    y, m = (t.year + 1, 1) if t.month == 12 else (t.year, t.month + 1)
    return date(y, m, 1).isoformat()


# ---------------------------------------------------------------- Hetzner
def sync_hetzner(cfg: dict) -> dict:
    token = (cfg.get("hetzner_token") or "").strip()
    if not token:
        raise AdapterError("缺少 Hetzner Cloud API Token（Console → Security → API Tokens，Read 权限即可）")
    h = {"Authorization": f"Bearer {token}"}
    servers = http_json("https://api.hetzner.cloud/v1/servers?per_page=100", headers=h)
    pricing = http_json("https://api.hetzner.cloud/v1/pricing", headers=h)

    cur = (pricing.get("pricing") or {}).get("currency") or "EUR"
    price_map: dict[tuple[str, str], dict] = {}
    for st in (pricing.get("pricing") or {}).get("server_types") or []:
        for p in st.get("prices") or []:
            price_map[(st.get("name"), p.get("location"))] = p

    items, rows = [], []
    for s in servers.get("servers") or []:
        st_name = (s.get("server_type") or {}).get("name")
        loc = ((s.get("datacenter") or {}).get("location") or {}).get("name")
        p = price_map.get((st_name, loc)) or {}
        net = float(((p.get("price_monthly") or {}).get("net") or 0))
        gross = float(((p.get("price_monthly") or {}).get("gross") or 0))
        note = f"{loc} · {s.get('status')} · 净价 {net} {cur}"
        if gross:
            note += f" · 含税 {gross} {cur}"
        items.append({
            "name": f"Hetzner {s.get('name')} ({st_name})",
            "provider": "hetzner",
            "category": "vps",
            "amount": net,
            "currency": cur,
            "cycle": "monthly",
            "renewal_date": _next_month_first(),
            "auto_renew": 1,
            "status": "active",
            "source": "api:hetzner",
            "external_id": str(s.get("id")),
            "notes": note,
        })
        rows.append({"id": s.get("id"), "name": s.get("name"), "type": st_name,
                     "location": loc, "status": s.get("status"), "net": net, "gross": gross})

    monthly = sum(r["net"] for r in rows)
    return {
        "items": items,
        "metrics": {
            "服务器数": len(rows),
            "月度净支出": f"{round(monthly, 2)} {cur}",
            "货币": cur,
            "明细": rows,
        },
        "note": f"拉到 {len(rows)} 台服务器，合计 {round(monthly, 2)} {cur}/月（未含 VAT）",
    }


# ---------------------------------------------------------------- Netcup
def sync_netcup(cfg: dict) -> dict:
    customer = (cfg.get("netcup_customer") or "").strip()
    apikey = (cfg.get("netcup_apikey") or "").strip()
    apipass = (cfg.get("netcup_apipassword") or "").strip()
    endpoint = (cfg.get("netcup_endpoint") or "").strip() or "https://www.servercontrolpanel.de/SCP/JSONApi"
    if not (customer and apikey and apipass):
        raise AdapterError("缺少 netcup 凭证：客户号 + API Key + API Password（CCP → 账户 → API）")

    validate_provider_url(endpoint, "www.servercontrolpanel.de", "ONE_UI_NETCUP_HOST")

    def rpc(method: str, params: dict, rid: int = 1):
        payload = {"jsonrpc": "2.0", "id": rid, "method": method, "params": params}
        resp = http_json(endpoint, method="POST", body=payload)
        if isinstance(resp, dict) and resp.get("error"):
            err = resp["error"]
            raise AdapterError(f"{method} 失败 · {err.get('message') or err}")
        return resp.get("result") if isinstance(resp, dict) else resp

    try:
        login = rpc("login", {"customernumber": customer, "apikey": apikey, "apipassword": apipass}, 0)
    except AdapterError as e:
        raise AdapterError(
            f"netcup {endpoint} 登录失败：{e} · 若返回 404/405，请在设置里把 endpoint 换成 "
            f"https://www.servercontrolpanel.de/SCP/XML（XML-RPC 版需自行改适配器）"
        )

    sid = login.get("sessionid") if isinstance(login, dict) else login
    if isinstance(sid, dict):
        sid = sid.get("sessionid")
    servers = rpc("showServerList", {"sessionid": sid}, 1) or []
    if isinstance(servers, dict):
        servers = servers.get("server") or servers.get("servers") or []

    t = datetime.now(ZoneInfo("Asia/Shanghai")).date()
    items, rows = [], []
    for s in servers:
        if not isinstance(s, dict):
            continue
        name = s.get("serverName") or s.get("name") or "netcup-vps"
        sidv = str(s.get("serverId") or s.get("id") or name)
        rows.append({"id": sidv, "name": name, "status": s.get("serverStatus") or s.get("status")})
        items.append({
            "name": f"netcup {name}",
            "provider": "netcup",
            "category": "vps",
            "amount": 0.0,                      # netcup API 不返价格，需手填或从账单补
            "currency": "EUR",
            "cycle": "monthly",
            "renewal_date": (t + timedelta(days=30)).isoformat(),
            "auto_renew": 1,
            "status": "active",
            "source": "api:netcup",
            "external_id": sidv,
            "notes": f"{s.get('serverStatus') or s.get('status') or 'unknown'} · 价格请在 CCP 账单页手填",
        })
    return {
        "items": items,
        "metrics": {"服务器数": len(rows), "明细": rows,
                    "提示": "netcup API 只给机器清单与状态，价格需手动补或走账单 CSV"},
        "note": f"拉到 {len(rows)} 台 netcup 机器；价格字段留空待补",
    }


# ---------------------------------------------------------------- OpenRouter
def sync_openrouter(cfg: dict) -> dict:
    key = (cfg.get("openrouter_key") or "").strip()
    if not key:
        raise AdapterError("缺少 OpenRouter API Key（openrouter.ai → Keys）")
    h = {"Authorization": f"Bearer {key}"}
    credits: dict = {}
    keyinfo: dict = {}
    errs = []
    try:
        credits = (http_json("https://openrouter.ai/api/v1/credits", headers=h) or {}).get("data") or {}
    except AdapterError as e:
        errs.append(f"credits: {e}")
    try:
        keyinfo = (http_json("https://openrouter.ai/api/v1/key", headers=h) or {}).get("data") or {}
    except AdapterError as e:
        errs.append(f"key: {e}")
    if not credits and not keyinfo:
        raise AdapterError("；".join(errs) or "OpenRouter 未返回数据")

    total = float(credits.get("total_credits") or 0)
    used = float(credits.get("total_usage") or 0)
    balance = round(total - used, 4)
    limit = keyinfo.get("limit")
    limit_remaining = keyinfo.get("limit_remaining")
    key_usage = float(keyinfo.get("usage") or 0)

    metrics = {
        "已购总额 US$": total,
        "累计已用 US$": round(used, 4),
        "当前余额 US$": balance,
        "本 Key 累计用量 US$": round(key_usage, 4),
        "Key 标签": keyinfo.get("label") or "-",
        "Key 额度 US$": limit if limit is not None else "无上限",
        "Key 剩余额度 US$": limit_remaining if limit_remaining is not None else "-",
    }
    warn = "余额偏低，记得充值" if 0 <= balance < 5 else ""
    items = [{
        "name": "OpenRouter 余额",
        "provider": "openrouter",
        "category": "ai",
        "amount": 0.0,                       # 余额不是支出，只做展示，不摊入月度
        "currency": "USD",
        "cycle": "oneoff",
        "renewal_date": (datetime.now(ZoneInfo("Asia/Shanghai")).date() + timedelta(days=30)).isoformat(),
        "auto_renew": 0,
        "status": "active",
        "source": "api:openrouter",
        "external_id": "credit-balance",
        "notes": f"余额 US${balance} / 已用 US${round(used, 4)}{(' · ' + warn) if warn else ''}",
    }]
    return {"items": items, "metrics": metrics,
            "note": f"余额 US${balance}，累计已用 US${round(used, 4)}" + (f"（{warn}）" if warn else "")}


# ---------------------------------------------------------------- OpenCode (Zen / API)
def sync_opencode(cfg: dict) -> dict:
    base = (cfg.get("opencode_base") or "").strip().rstrip("/")
    token = (cfg.get("opencode_token") or "").strip()
    if not (base and token):
        raise AdapterError(
            "OpenCode 需要手动配置：设置里填 opencode_base（如 https://opencode.ai/api/v1）与 opencode_token。"
            "官方计费接口未公开文档，本适配器会用 {base}/usage 与 {base}/credits 两个常见路径探测，"
            "也可直接把月费手填成条目。"
        )
    validate_provider_url(base, "opencode.ai", "ONE_UI_OPENCODE_HOST")
    h = {"Authorization": f"Bearer {token}"}
    metrics, errs = {}, []
    for path in ("/credits", "/usage", "/me"):
        try:
            d = http_json(f"{base}{path}", headers=h)
            metrics[path] = d
        except AdapterError as e:
            errs.append(f"{path}: {e}")
    if not metrics:
        raise AdapterError("三个探测路径都失败 · " + "；".join(errs))
    return {
        "items": [],
        "metrics": metrics,
        "note": "已拿到 OpenCode 原始数据，字段请按实际返回在设置里对照填写条目金额",
    }


# ---------------------------------------------------------------- Google (Cloud / Gemini)
def sync_google(cfg: dict) -> dict:
    raise AdapterError(
        "Google Cloud 计费需要 OAuth2 服务账号（roles/billing.viewer）+ Cloud Billing API，"
        "或 BigQuery 导出；纯 API Key 无法查询费用。当前版本请用「手动录入」写下月费预算，"
        "余额/账单可另外挂 BigQuery（下一步可加）。"
    )


# ---------------------------------------------------------------- 汇率（每日更新）
FX_SYMBOLS = ["USD", "EUR", "GBP", "JPY", "HKD", "SGD", "TWD", "KRW", "AUD", "CAD"]


def fetch_fx_rates() -> dict:
    """拉每日汇率，返回 {币种: 1 单位该币 = 多少 CNY}。

    优先 open.er-api.com（含 TWD、每日更新、无需 key），失败回落 ECB/frankfurter。
    """
    errs: list[str] = []

    try:
        d = http_json("https://open.er-api.com/v6/latest/CNY", timeout=20)
        if str(d.get("result")) == "success" and isinstance(d.get("rates"), dict):
            rates = {"CNY": 1.0}
            for k, v in d["rates"].items():
                if k.upper() in FX_SYMBOLS and v:
                    rates[k.upper()] = round(1.0 / float(v), 6)
            if len(rates) > 3:
                return {
                    "rates": rates,
                    "source": "open.er-api.com",
                    "as_of": d.get("time_last_update_utc") or d.get("time_last_update_utc"),
                }
        errs.append("open.er-api: 返回不可用")
    except AdapterError as e:
        errs.append(f"open.er-api: {e}")

    try:
        d = http_json("https://api.frankfurter.app/latest?from=CNY&to=" + ",".join(FX_SYMBOLS), timeout=20)
        if isinstance(d.get("rates"), dict) and d["rates"]:
            rates = {"CNY": 1.0}
            for k, v in d["rates"].items():
                if v:
                    rates[k.upper()] = round(1.0 / float(v), 6)
            return {"rates": rates, "source": "ECB/frankfurter", "as_of": d.get("date") or ""}
        errs.append("frankfurter: 无 rates")
    except AdapterError as e:
        errs.append(f"frankfurter: {e}")

    raise AdapterError("汇率源都不可用 · " + "；".join(errs))


ADAPTERS = {
    "hetzner": sync_hetzner,
    "netcup": sync_netcup,
    "openrouter": sync_openrouter,
    "opencode": sync_opencode,
    "google": sync_google,
}
