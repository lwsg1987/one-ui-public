"""Subscription ledger operations for the oneUI HTTP API."""

import csv
import io
import math
import json
import os
import re
import sys
from datetime import datetime, timedelta, timezone

import ledger_adapters as adapters
import ledger_store as store

SECRET_KEYS = store.SECRET_KEYS


class LedgerError(Exception):
    def __init__(self, status, message):
        super().__init__(message)
        self.status = status


def refresh_fx() -> dict:
    return commit_fx(adapters.fetch_fx_rates())


def commit_fx(out: dict) -> dict:
    rates = store.fx_rates()
    rates.update(out["rates"])
    ts = store.now_iso()
    store.save_settings({
        "fx_rates": json.dumps(rates, ensure_ascii=False),
        "fx_source": out["source"],
        "fx_updated_at": ts,
    })
    return {"rates": rates, "source": out["source"], "as_of": out.get("as_of"), "updated_at": ts}


def mask(value: str) -> str:
    v = (value or "").strip()
    if not v:
        return ""
    return "已设置(****)"


def public_settings() -> dict:
    cfg = store.get_settings()
    out = {}
    for k, v in cfg.items():
        out[k] = mask(v) if k in SECRET_KEYS else v
    out["_secrets_set"] = {k: bool((cfg.get(k) or "").strip()) for k in SECRET_KEYS}
    return out


# ---------------------------------------------------------------- summary
def api_summary():
    return store.summary()


def api_items(status: str | None = None, provider: str | None = None):
    return {"items": store.list_items(status=status, provider=provider)}


def api_create_item(payload: dict):
    validate_item(payload, creating=True)
    return store.create_item(payload)


def api_get_item(item_id: int):
    item = store.get_item(item_id)
    if not item:
        raise LedgerError(404, "条目不存在")
    item["payments"] = store.payments_for(item_id)
    return item


def validate_item(payload, creating=False):
    if (creating or "name" in payload) and (
            not isinstance(payload.get("name"), str) or not payload["name"].strip()):
        raise LedgerError(400, "名称不能为空")
    if "amount" in payload and not math.isfinite(float(payload["amount"] or 0)):
        raise LedgerError(400, "金额必须为有效数字")


def api_update_item(item_id: int, payload: dict):
    validate_item(payload)
    item = store.update_item(item_id, payload)
    if not item:
        raise LedgerError(404, "条目不存在")
    return item


def api_delete_item(item_id: int):
    if not store.delete_item(item_id):
        raise LedgerError(404, "条目不存在")
    return {"ok": True, "deleted": item_id}


def api_renew(item_id: int):
    item = store.advance_renewal(item_id)
    if not item:
        raise LedgerError(404, "条目不存在")
    return item


# ---------------------------------------------------------------- settings
def api_settings():
    return public_settings()


def api_save_settings(payload: dict):
    clean = {}
    for k, v in payload.items():
        if k.startswith("_"):
            continue
        if k in SECRET_KEYS and isinstance(v, str) and v.startswith("已设置("):
            continue          # 前端回传的掩码值，不覆盖真实密钥
        clean[k] = v
    store.save_settings(clean)
    return public_settings()


def api_fx():
    cfg = store.get_settings()
    return {
        "rates": store.fx_rates(),
        "source": cfg.get("fx_source") or "",
        "updated_at": cfg.get("fx_updated_at") or "",
        "auto": (cfg.get("fx_auto") or "1") != "0",
    }


def api_fx_refresh():
    try:
        return refresh_fx()
    except adapters.AdapterError as e:
        raise LedgerError(502, f"汇率更新失败：{e}")


def api_test_settings(payload: dict):
    cfg = store.get_settings()
    cfg.update({k: v for k, v in (payload or {}).items() if isinstance(v, str) and v and not v.startswith("已设置(")})
    results = {}
    for name, fn in adapters.ADAPTERS.items():
        try:
            out = fn(cfg)
            results[name] = {"ok": True, "note": out.get("note", "")}
        except adapters.AdapterError as e:
            results[name] = {"ok": False, "note": str(e)}
        except Exception as e:  # noqa: BLE001
            results[name] = {"ok": False, "note": f"{type(e).__name__}: {e}"}
    return {"results": results}


# ---------------------------------------------------------------- sync
def api_sync(provider: str):
    fn = adapters.ADAPTERS.get(provider)
    if not fn:
        raise LedgerError(404, f"没有 {provider} 适配器；可用：{', '.join(adapters.ADAPTERS)}")
    cfg = store.get_settings()
    try:
        out = fn(cfg)
    except adapters.AdapterError as e:
        store.log_sync(provider, False, str(e))
        return {"ok": False, "provider": provider, "message": str(e)}
    except Exception as e:  # noqa: BLE001
        msg = f"{type(e).__name__}: {e}"
        store.log_sync(provider, False, msg)
        return {"ok": False, "provider": provider, "message": msg}
    stats = {"created": 0, "updated": 0, "unchanged": 0}
    for it in out.get("items") or []:
        try:
            stats[store.upsert_by_external(it)] += 1
        except Exception as e:  # noqa: BLE001
            stats.setdefault("errors", []).append(f"{it.get('name')}: {e}")
    note = out.get("note", "")
    store.log_sync(provider, True, note, {"metrics": out.get("metrics"), "stats": stats})
    return {"ok": True, "provider": provider, "message": note, "metrics": out.get("metrics"), "stats": stats}


def api_sync_log(limit: int = 20):
    return {"log": store.recent_sync(limit)}


# ---------------------------------------------------------------- export
def api_export():
    items = store.list_items()
    buf = io.StringIO()
    def safe_row(row):
        return [("'" + v) if isinstance(v, str) and v.lstrip().startswith(("=", "+", "-", "@", "\r", "\n", "\t"))
                else v for v in row]

    w = csv.writer(buf)
    w.writerow(["id", "名称", "供应商", "类别", "金额", "币种", "周期", "折合月CNY",
                "年化CNY", "下次续费", "剩余天数", "自动续费", "状态", "来源", "备注"])
    for i in items:
        w.writerow(safe_row([i["id"], i["name"], i["provider"], i["category"], i["amount"], i["currency"],
                    i["cycle_label"], i["monthly_cny"], i["yearly_cny"], i["renewal_date"] or "",
                    "" if i["days_left"] is None else i["days_left"],
                    "是" if i["auto_renew"] else "否", i["status"], i["source"], i["notes"]]))
    return buf.getvalue()


def fx_update_due():
    cfg = store.get_settings()
    if cfg["fx_auto"] == "0":
        return False
    try:
        updated = datetime.fromisoformat(cfg["fx_updated_at"])
    except ValueError:
        updated = datetime.min.replace(tzinfo=timezone.utc)
    if updated.tzinfo is None:
        updated = updated.replace(tzinfo=timezone.utc)
    return datetime.now(timezone.utc) - updated >= timedelta(hours=6)


def dispatch(method, route, payload):
    if not isinstance(payload, dict):
        raise LedgerError(400, "请求体必须为对象")
    if method == "GET" and route == "overview":
        return {"summary": api_summary(), "items": api_items()["items"],
                "settings": api_settings(), "fx": api_fx()}
    if method == "GET" and route == "fx/fetch":
        return {"quote": adapters.fetch_fx_rates() if fx_update_due() else None}
    if method == "POST" and route == "fx/commit":
        # Recheck after entering the write queue. A manual refresh or a settings
        # change could have happened while the provider request was in flight.
        if fx_update_due():
            commit_fx(payload)
        return {"ok": True}

    routes = {
        ("GET", "settings"): api_settings,
        ("GET", "fx"): api_fx,
        ("GET", "export.csv"): api_export,
        ("POST", "items"): lambda: api_create_item(payload),
        ("POST", "settings"): lambda: api_save_settings(payload),
        ("POST", "settings/test"): lambda: api_test_settings(payload),
        ("POST", "fx/refresh"): api_fx_refresh,
    }
    handler = routes.get((method, route))
    if handler:
        return handler()
    item_route = re.fullmatch(r"items/(\d+)(/renew)?", route)
    if item_route:
        item_id = int(item_route[1])
        if item_route[2] and method == "POST":
            return api_renew(item_id)
        if not item_route[2]:
            if method == "GET":
                return api_get_item(item_id)
            if method == "PATCH":
                return api_update_item(item_id, payload)
            if method == "DELETE":
                return api_delete_item(item_id)
    if method == "POST" and route.startswith("sync/"):
        return api_sync(route.removeprefix("sync/"))
    raise LedgerError(404, "账本接口不存在")


if __name__ == "__main__":
    os.umask(0o077)
    try:
        method, route, payload = json.load(sys.stdin)
        store.init_db()
        print(json.dumps({"status": 200, "data": dispatch(method, route, payload)}, ensure_ascii=False))
    except LedgerError as exc:
        print(json.dumps({"status": exc.status, "data": {"error": str(exc)}}, ensure_ascii=False))
    except (AttributeError, TypeError, ValueError, OverflowError):
        print(json.dumps({"status": 400, "data": {"error": "账本数据格式无效"}}, ensure_ascii=False))
