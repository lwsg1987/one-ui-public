"""costwatch · SQLite 存储层

表结构：
  items      订阅/VPS 条目
  settings   键值配置（API key、汇率、提醒阈值）
  sync_log   API 同步历史
  payments   续费/付款流水
"""
from __future__ import annotations

import calendar
import json
import os
import sqlite3
import tempfile
from datetime import date, datetime, timedelta
from pathlib import Path
from zoneinfo import ZoneInfo

DB_PATH = Path(__file__).resolve().parents[2] / "data" / "costwatch.db"
TZ = ZoneInfo("Asia/Shanghai")

CYCLE_DAYS = {
    "weekly": 7.0,
    "monthly": 30.4375,
    "quarterly": 91.3125,
    "semiannual": 182.625,
    "yearly": 365.25,
    "oneoff": 0.0,   # 一次性，不计入经常性支出
    "trial": 0.0,    # 试用，不计入
}
CYCLE_LABEL = {
    "weekly": "每周",
    "monthly": "每月",
    "quarterly": "每季",
    "semiannual": "半年",
    "yearly": "每年",
    "oneoff": "一次性",
    "trial": "试用",
}
DEFAULT_FX = {"CNY": 1.0, "USD": 7.15, "EUR": 7.75, "GBP": 9.1, "JPY": 0.048, "HKD": 0.92, "SGD": 5.35, "TWD": 0.225}
DEFAULT_SETTINGS = {
    "fx_rates": json.dumps(DEFAULT_FX, ensure_ascii=False),
    "alert_days": json.dumps([3, 7, 14, 30]),
    "currency_display": "CNY",
    "fx_auto": "1",
    "fx_source": "frankfurter",
    "fx_updated_at": "",
    "hetzner_token": "",
    "netcup_customer": "",
    "netcup_apikey": "",
    "netcup_apipassword": "",
    "netcup_endpoint": "https://www.servercontrolpanel.de/SCP/JSONApi",
    "openrouter_key": "",
    "opencode_base": "",
    "opencode_token": "",
    "google_billing_note": "",
}

SCHEMA = """
CREATE TABLE IF NOT EXISTS items (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  name TEXT NOT NULL,
  provider TEXT NOT NULL DEFAULT 'custom',
  category TEXT NOT NULL DEFAULT 'vps',
  amount REAL NOT NULL DEFAULT 0,
  currency TEXT NOT NULL DEFAULT 'CNY',
  cycle TEXT NOT NULL DEFAULT 'monthly',
  renewal_date TEXT,
  renew_anchor_day INTEGER,
  renew_time TEXT NOT NULL DEFAULT '',
  renew_tz TEXT NOT NULL DEFAULT '',
  auto_renew INTEGER NOT NULL DEFAULT 1,
  status TEXT NOT NULL DEFAULT 'active',
  source TEXT NOT NULL DEFAULT 'manual',
  external_id TEXT,
  notes TEXT NOT NULL DEFAULT '',
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS settings (k TEXT PRIMARY KEY, v TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS sync_log (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  provider TEXT NOT NULL,
  ok INTEGER NOT NULL,
  message TEXT NOT NULL DEFAULT '',
  data TEXT NOT NULL DEFAULT '{}',
  ts TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS payments (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  item_id INTEGER,
  amount REAL NOT NULL,
  currency TEXT NOT NULL,
  paid_at TEXT NOT NULL,
  note TEXT NOT NULL DEFAULT ''
);
CREATE UNIQUE INDEX IF NOT EXISTS ux_items_external ON items(provider, external_id)
  WHERE external_id IS NOT NULL;
"""


def now_iso() -> str:
    return datetime.now(TZ).isoformat(timespec="seconds")


def today() -> date:
    return datetime.now(TZ).date()


def connect() -> sqlite3.Connection:
    DB_PATH.parent.mkdir(parents=True, exist_ok=True)
    conn = sqlite3.connect(DB_PATH)
    conn.row_factory = sqlite3.Row
    conn.execute("PRAGMA journal_mode=WAL")
    conn.execute("PRAGMA foreign_keys=ON")
    return conn


def init_db() -> None:
    with connect() as conn:
        if conn.execute("PRAGMA user_version").fetchone()[0] >= 2:
            return
        conn.executescript("BEGIN IMMEDIATE;\n" + SCHEMA)
        if conn.execute("PRAGMA user_version").fetchone()[0] >= 2:
            return
        cols = {r["name"] for r in conn.execute("PRAGMA table_info(items)")}
        if "renew_time" not in cols:
            conn.execute("ALTER TABLE items ADD COLUMN renew_time TEXT NOT NULL DEFAULT ''")
        if "renew_tz" not in cols:
            conn.execute("ALTER TABLE items ADD COLUMN renew_tz TEXT NOT NULL DEFAULT ''")
        if "renew_anchor_day" not in cols:
            conn.execute("ALTER TABLE items ADD COLUMN renew_anchor_day INTEGER")
        conn.executemany("INSERT OR IGNORE INTO settings(k, v) VALUES (?, ?)", DEFAULT_SETTINGS.items())
        os.chmod(DB_PATH, 0o600)
        conn.execute("PRAGMA user_version=2")


# ---------------------------------------------------------------- settings
SECRET_KEYS = {"hetzner_token", "netcup_apikey", "netcup_apipassword", "openrouter_key", "opencode_token"}
SEALED_PREFIX = "fernet:v1:"


def _settings_cipher(*, create=False):
    from cryptography.fernet import Fernet

    key_file = DB_PATH.parent / "ledger-secret.key"
    if create and not key_file.exists():
        fd, tmp_name = tempfile.mkstemp(prefix=".ledger-key.", dir=key_file.parent)
        try:
            with os.fdopen(fd, "wb") as tmp:
                tmp.write(Fernet.generate_key())
                tmp.flush()
                os.fsync(tmp.fileno())
            try:
                os.link(tmp_name, key_file)
            except FileExistsError:
                pass  # another writer initialized the same key
        finally:
            os.unlink(tmp_name)
    return Fernet(key_file.read_bytes())


def get_settings() -> dict:
    with connect() as conn:
        rows = conn.execute("SELECT k, v FROM settings").fetchall()
        data = {r["k"]: r["v"] for r in rows}
    cipher = None
    for key in SECRET_KEYS:
        stored = data.get(key, "")
        if stored.startswith(SEALED_PREFIX):
            cipher = cipher or _settings_cipher()
            name, value = json.loads(cipher.decrypt(stored[len(SEALED_PREFIX):].encode("ascii")))
            if name != key or not isinstance(value, str):
                raise ValueError("账本凭据与配置项不匹配")
            data[key] = value
    cfg = dict(DEFAULT_SETTINGS)
    cfg.update(data)
    return cfg


def save_settings(patch: dict) -> dict:
    with connect() as conn:
        cipher = None
        for k, v in patch.items():
            if k not in DEFAULT_SETTINGS:
                continue
            value = "" if v is None else str(v)
            if k in SECRET_KEYS and value:
                if cipher is None:
                    sealed = conn.execute("SELECT 1 FROM settings WHERE substr(v, 1, ?) = ? LIMIT 1",
                                          (len(SEALED_PREFIX), SEALED_PREFIX)).fetchone()
                    cipher = _settings_cipher(create=sealed is None)
                value = SEALED_PREFIX + cipher.encrypt(json.dumps([k, value]).encode()).decode("ascii")
            conn.execute(
                "INSERT INTO settings(k, v) VALUES (?, ?) ON CONFLICT(k) DO UPDATE SET v=excluded.v",
                (k, value),
            )
    return get_settings()


def fx_rates() -> dict:
    raw = get_settings().get("fx_rates") or "{}"
    try:
        rates = {str(k).upper(): float(v) for k, v in json.loads(raw).items()}
    except Exception:
        rates = {}
    merged = dict(DEFAULT_FX)
    merged.update(rates)
    merged["CNY"] = 1.0
    return merged


def alert_days() -> list[int]:
    try:
        vals = [int(x) for x in json.loads(get_settings().get("alert_days") or "[]")]
    except Exception:
        vals = [3, 7, 14, 30]
    return sorted(set(v for v in vals if v > 0)) or [3, 7, 14, 30]


# ---------------------------------------------------------------- items
FIELDS = (
    "name", "provider", "category", "amount", "currency", "cycle",
    "renewal_date", "renew_time", "renew_tz", "auto_renew", "status", "source", "external_id", "notes",
)


def to_cny(amount: float, currency: str, rates: dict | None = None) -> float:
    rates = rates or fx_rates()
    rate = float(rates.get((currency or "CNY").upper(), 1.0))
    return float(amount or 0) * rate


def monthly_cny(item: dict, rates: dict | None = None) -> float:
    cycle = item.get("cycle") or "monthly"
    days = CYCLE_DAYS.get(cycle, 30.4375)
    if days <= 0:
        return 0.0
    return to_cny(item.get("amount", 0), item.get("currency", "CNY"), rates) * (30.4375 / days)


STEP_MONTHS = {"monthly": 1, "quarterly": 3, "semiannual": 6, "yearly": 12}


def add_months(d: date, n: int, anchor_day: int | None = None) -> date:
    """按自然月推进，保留日号（15 号永远是 15 号，31 号落到月末）。"""
    y, m0 = divmod(d.month - 1 + n, 12)
    y += d.year
    m = m0 + 1
    return date(y, m, min(anchor_day or d.day, calendar.monthrange(y, m)[1]))


def renewal_anchor(raw_date: str | None) -> int | None:
    try:
        return date.fromisoformat(raw_date).day if raw_date else None
    except ValueError:
        return None


def advance_cycle(d: date, cycle: str, anchor_day: int) -> date:
    step = STEP_MONTHS.get(cycle)
    return add_months(d, step, anchor_day) if step else d + timedelta(days=7)


def renewal_in_beijing(local_date: date, item: dict) -> tuple[date, str | None]:
    time = (item.get("renew_time") or "").strip() or None
    timezone = (item.get("renew_tz") or "").strip()
    if timezone:
        try:
            dt = datetime.fromisoformat(f"{local_date.isoformat()}T{time or '00:00'}")
            dt = dt.replace(tzinfo=ZoneInfo(timezone)).astimezone(TZ)
            return dt.date(), dt.strftime("%H:%M")
        except (KeyError, ValueError, OverflowError):
            pass
    return local_date, time


def days_left(renewal_date: str | None) -> int | None:
    if not renewal_date:
        return None
    try:
        d = date.fromisoformat(str(renewal_date)[:10])
    except Exception:
        return None
    return (d - today()).days


def decorate(item: dict, rates: dict | None = None) -> dict:
    rates = rates or fx_rates()
    out = dict(item)
    out["auto_renew"] = bool(item.get("auto_renew", 1))
    out["monthly_cny"] = round(monthly_cny(item, rates), 2)
    out["yearly_cny"] = round(out["monthly_cny"] * 12, 2)
    # 续费时刻：填了 renew_tz（账单所在地时区）就按当地 00:00 换算成北京时间，
    # 夏令时切换自动跟随，不用手工改时刻。
    rd = (item.get("renewal_date") or "")[:10] or None
    tzname = (item.get("renew_tz") or "").strip()
    bj_date, bj_time = rd, ((item.get("renew_time") or "").strip() or None)
    if rd:
        try:
            converted, bj_time = renewal_in_beijing(date.fromisoformat(rd), item)
            bj_date = converted.isoformat()
        except ValueError:
            pass
    out["renew_tz"] = tzname
    out["renew_bj_date"] = bj_date
    out["renew_bj_time"] = bj_time

    dl = days_left(bj_date)
    out["days_left"] = dl
    if dl is None:
        out["urgency"] = "none"
    elif dl < 0:
        out["urgency"] = "overdue"
    elif dl <= 3:
        out["urgency"] = "d3"
    elif dl <= 7:
        out["urgency"] = "d7"
    elif dl <= 14:
        out["urgency"] = "d14"
    elif dl <= 30:
        out["urgency"] = "d30"
    else:
        out["urgency"] = "later"
    out["cycle_label"] = CYCLE_LABEL.get(item.get("cycle") or "monthly", item.get("cycle"))
    out["renew_at"] = f"{bj_date} {bj_time}".strip() if bj_date else None
    out["renew_local"] = f"{rd}（{tzname}）" if (rd and tzname) else None
    return out


def list_items(status: str | None = None, provider: str | None = None) -> list[dict]:
    sql = "SELECT * FROM items WHERE 1=1"
    args: list = []
    if status:
        sql += " AND status = ?"
        args.append(status)
    if provider:
        sql += " AND provider = ?"
        args.append(provider)
    sql += " ORDER BY CASE WHEN renewal_date IS NULL OR renewal_date='' THEN 1 ELSE 0 END, renewal_date ASC, id ASC"
    rates = fx_rates()
    with connect() as conn:
        rows = conn.execute(sql, args).fetchall()
    return [decorate(dict(r), rates) for r in rows]


def get_item(item_id: int) -> dict | None:
    with connect() as conn:
        row = conn.execute("SELECT * FROM items WHERE id = ?", (item_id,)).fetchone()
    return decorate(dict(row)) if row else None


def create_item(data: dict) -> dict:
    payload = {f: data.get(f) for f in FIELDS}
    payload["name"] = (payload.get("name") or "").strip() or "未命名条目"
    payload["provider"] = (payload.get("provider") or "custom").strip().lower()
    payload["category"] = (payload.get("category") or "vps").strip().lower()
    payload["currency"] = (payload.get("currency") or "CNY").strip().upper()
    payload["cycle"] = payload.get("cycle") if payload.get("cycle") in CYCLE_DAYS else "monthly"
    payload["amount"] = float(payload.get("amount") or 0)
    payload["auto_renew"] = 1 if payload.get("auto_renew") in (1, True, "1", "true", "on") else 0
    payload["status"] = (payload.get("status") or "active").strip().lower()
    payload["source"] = (payload.get("source") or "manual").strip()
    payload["notes"] = payload.get("notes") or ""
    payload["renew_time"] = payload.get("renew_time") or ""
    payload["renew_tz"] = payload.get("renew_tz") or ""
    if payload.get("renewal_date"):
        payload["renewal_date"] = str(payload["renewal_date"])[:10]
    ts = now_iso()
    cols = ", ".join(FIELDS + ("renew_anchor_day", "created_at", "updated_at"))
    marks = ", ".join("?" * (len(FIELDS) + 3))
    with connect() as conn:
        cur = conn.execute(
            f"INSERT INTO items ({cols}) VALUES ({marks})",
            [payload[f] for f in FIELDS] + [renewal_anchor(payload["renewal_date"]), ts, ts],
        )
        new_id = cur.lastrowid
    return get_item(new_id)  # type: ignore[return-value]


def update_item(item_id: int, data: dict) -> dict | None:
    cur = get_item(item_id)
    if not cur:
        return None
    patch = {k: v for k, v in data.items() if k in FIELDS}
    if "auto_renew" in patch:
        patch["auto_renew"] = 1 if patch["auto_renew"] in (1, True, "1", "true", "on") else 0
    if "amount" in patch:
        patch["amount"] = float(patch["amount"] or 0)
    if patch.get("currency"):
        patch["currency"] = str(patch["currency"]).strip().upper()
    if patch.get("provider"):
        patch["provider"] = str(patch["provider"]).strip().lower()
    if "renewal_date" in patch:
        patch["renewal_date"] = str(patch["renewal_date"])[:10] if patch["renewal_date"] else None
        if patch["renewal_date"] != cur.get("renewal_date"):
            patch["renew_anchor_day"] = renewal_anchor(patch["renewal_date"])
    if not patch:
        return cur
    sets = ", ".join(f"{k} = ?" for k in patch)
    with connect() as conn:
        conn.execute(
            f"UPDATE items SET {sets}, updated_at = ? WHERE id = ?",
            list(patch.values()) + [now_iso(), item_id],
        )
    return get_item(item_id)


def delete_item(item_id: int) -> bool:
    with connect() as conn:
        cur = conn.execute("DELETE FROM items WHERE id = ?", (item_id,))
        return cur.rowcount > 0


def upsert_by_external(item: dict) -> str:
    """按 (provider, external_id) 更新或插入，返回 created/updated/unchanged。"""
    ext = item.get("external_id")
    if not ext:
        create_item(item)
        return "created"
    with connect() as conn:
        row = conn.execute(
            "SELECT * FROM items WHERE provider = ? AND external_id = ?",
            (item["provider"], ext),
        ).fetchone()
    if not row:
        create_item(item)
        return "created"
    old = dict(row)
    patch = {k: v for k, v in item.items() if k in FIELDS and k not in ("provider", "external_id", "source")}
    changed = {k: v for k, v in patch.items() if str(old.get(k)) != str(v)}
    if not changed:
        return "unchanged"
    update_item(old["id"], changed)
    return "updated"


def advance_renewal(item_id: int, times: int = 1) -> dict | None:
    """把续费日按周期向后推（确认续费后调用），并记一条 payment。"""
    item = get_item(item_id)
    if not item:
        return None
    cycle = item.get("cycle") or "monthly"
    days = CYCLE_DAYS.get(cycle, 30.4375)
    if days <= 0:
        return item
    base = item.get("renewal_date")
    try:
        cur = date.fromisoformat(str(base)[:10]) if base else today()
    except Exception:
        cur = today()
    anchor = item.get("renew_anchor_day") or cur.day
    cutoff = today()
    # 确认续费至少前进一期，直至北京时间的下次续费日在未来。
    for _ in range(400):
        cur = advance_cycle(cur, cycle, anchor)
        if renewal_in_beijing(cur, item)[0] > cutoff:
            break
    with connect() as conn:
        conn.execute(
            "UPDATE items SET renewal_date = ?, renew_anchor_day = ?, updated_at = ? WHERE id = ?",
            (cur.isoformat(), anchor, now_iso(), item_id),
        )
        conn.execute(
            "INSERT INTO payments(item_id, amount, currency, paid_at, note) VALUES (?,?,?,?,?)",
            (item_id, item["amount"], item["currency"], now_iso(), f"续费确认 · {CYCLE_LABEL.get(cycle, cycle)}"),
        )
    return get_item(item_id)


# ---------------------------------------------------------------- sync log
def log_sync(provider: str, ok: bool, message: str, data: dict | None = None) -> None:
    with connect() as conn:
        conn.execute(
            "INSERT INTO sync_log(provider, ok, message, data, ts) VALUES (?,?,?,?,?)",
            (provider, 1 if ok else 0, message[:800], json.dumps(data or {}, ensure_ascii=False)[:20000], now_iso()),
        )


def recent_sync(limit: int = 20) -> list[dict]:
    with connect() as conn:
        rows = conn.execute("SELECT * FROM sync_log ORDER BY id DESC LIMIT ?", (limit,)).fetchall()
    out = []
    for r in rows:
        d = dict(r)
        try:
            d["data"] = json.loads(d["data"])
        except Exception:
            d["data"] = {}
        d["ok"] = bool(d["ok"])
        out.append(d)
    return out


def payments_for(item_id: int) -> list[dict]:
    with connect() as conn:
        rows = conn.execute("SELECT * FROM payments WHERE item_id = ? ORDER BY id DESC", (item_id,)).fetchall()
    return [dict(r) for r in rows]


# ---------------------------------------------------------------- summary
def summary() -> dict:
    rates = fx_rates()
    items = list_items()
    active = [i for i in items if i["status"] == "active"]
    monthly = sum(i["monthly_cny"] for i in active)
    oneoff = sum(to_cny(i["amount"], i["currency"], rates) for i in active if i["cycle"] in ("oneoff", "trial"))

    def buckets(key: str) -> list[dict]:
        acc: dict[str, float] = {}
        for i in active:
            if i["monthly_cny"] <= 0:
                continue
            acc[i[key]] = acc.get(i[key], 0.0) + i["monthly_cny"]
        total = sum(acc.values()) or 1.0
        return [
            {"key": k, "monthly_cny": round(v, 2), "pct": round(v / total * 100, 1)}
            for k, v in sorted(acc.items(), key=lambda kv: -kv[1])
        ]

    thresholds = alert_days()
    reminders = []
    for i in items:
        if i["status"] != "active" or i["days_left"] is None:
            continue
        dl = i["days_left"]
        if dl < 0:
            reminders.append({**i, "bucket": "overdue", "label": f"已逾期 {abs(dl)} 天"})
            continue
        hit = next((t for t in thresholds if dl <= t), None)
        if hit is not None:
            reminders.append({**i, "bucket": f"d{hit}", "label": f"还剩 {dl} 天"})
    reminders.sort(key=lambda x: (x["days_left"] if x["days_left"] is not None else 9999))

    # 未来 12 个月现金流（按自然月推进，15 号账单永远落在 15 号）
    cal_map: dict[str, float] = {}
    t = today()
    first = t.replace(day=1)
    for m in range(12):
        y, mo = divmod(t.year * 12 + (t.month - 1) + m, 12)
        cal_map[f"{y}-{mo + 1:02d}"] = 0.0
    horizon = add_months(first, 12)
    for i in active:
        if i["monthly_cny"] <= 0 or not i["renewal_date"] or i["cycle"] in ("oneoff", "trial"):
            continue
        try:
            d = date.fromisoformat(str(i["renewal_date"])[:10])
        except Exception:
            continue
        paid = to_cny(i["amount"], i["currency"], rates)
        anchor = i.get("renew_anchor_day") or d.day
        for _ in range(460):
            billing_date, _ = renewal_in_beijing(d, i)
            if billing_date >= horizon:
                break
            key = f"{billing_date.year}-{billing_date.month:02d}"
            if key in cal_map:
                cal_map[key] += paid
            d = advance_cycle(d, i["cycle"], anchor)

    return {
        "generated_at": now_iso(),
        "monthly_cny": round(monthly, 2),
        "yearly_cny": round(monthly * 12, 2),
        "oneoff_cny": round(oneoff, 2),
        "active_count": len(active),
        "total_count": len(items),
        "by_provider": buckets("provider"),
        "by_category": buckets("category"),
        "reminders": reminders,
        "overdue_count": sum(1 for r in reminders if r["bucket"] == "overdue"),
        "next7_count": sum(1 for r in reminders if r["bucket"] in ("d3", "d7")),
        "calendar": [{"month": k, "cny": round(v, 2)} for k, v in cal_map.items()],
        "fx_rates": rates,
        "alert_days": thresholds,
    }
