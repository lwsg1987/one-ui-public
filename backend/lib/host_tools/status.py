"""Read-only local host telemetry for oneUI."""

from __future__ import annotations

import datetime
import json
import os
import pwd
import re
import socket
import sys
import threading
import subprocess
import time
import urllib.request
from collections import deque
from pathlib import Path
from urllib.parse import quote
from zoneinfo import ZoneInfo

HZ = os.sysconf("SC_CLK_TCK") or 100
PAGE = os.sysconf("SC_PAGE_SIZE") or 4096
WINDOW = 90          # 2 秒一个采样点，保留约 3 分钟
SVC_EVERY = 10         # 服务探针周期（秒）

os.environ.setdefault("PATH", "/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin")


# --------------------------------------------------------------------------- #
# 工具
# --------------------------------------------------------------------------- #
def _read(path: str) -> str:
    try:
        return Path(path).read_text(errors="replace")
    except OSError:
        return ""


def _run(args, timeout=4):
    try:
        p = subprocess.run(args, capture_output=True, text=True, timeout=timeout)
        return p.stdout.strip() if p.returncode == 0 else ""
    except (OSError, subprocess.SubprocessError):
        return ""


_user_cache: dict[int, str] = {}


def _user(uid: int) -> str:
    if uid not in _user_cache:
        try:
            _user_cache[uid] = pwd.getpwuid(uid).pw_name
        except KeyError:
            _user_cache[uid] = str(uid)
    return _user_cache[uid]


# --------------------------------------------------------------------------- #
# CPU
# --------------------------------------------------------------------------- #
_CPUINFO = {}


def _cpuinfo() -> dict:
    global _CPUINFO
    if _CPUINFO:
        return _CPUINFO
    info = {"model": "CPU", "cores": os.cpu_count() or 1, "threads": os.cpu_count() or 1}
    text = _read("/proc/cpuinfo")
    for line in text.splitlines():
        if line.startswith("model name"):
            info["model"] = line.split(":", 1)[1].strip()
            break
    info["threads"] = len(re.findall(r"^processor\s*:", text, re.M)) or info["cores"]
    _CPUINFO = info
    return info


def _cpu_ghz():
    """所有核心里的当前最高频率（GHz）。"""
    vals = []
    for p in Path("/sys/devices/system/cpu").glob("cpu[0-9]*/cpufreq/scaling_cur_freq"):
        try:
            vals.append(int(p.read_text().strip()) / 1e6)
        except (OSError, ValueError):
            pass
    if vals:
        return round(max(vals), 2)
    mhz = [float(m.group(1)) for m in re.finditer(r"^cpu MHz\s*:\s*([\d.]+)", _read("/proc/cpuinfo"), re.M)]
    return round(max(mhz) / 1000, 2) if mhz else None


def _cpu_stat():
    """返回 (总占用%, 每核占用[], 原始 (total,idle) 对)  —— 需要上一拍做差。"""
    lines = _read("/proc/stat").splitlines()
    if not lines:
        return None, [], None
    per = []
    total_pair = None
    for line in lines:
        if not re.match(r"^cpu\d*\s", line):
            continue
        f = [int(x) for x in line.split()[1:]]
        f += [0] * (8 - len(f))
        idle = f[3] + f[4]
        tot = sum(f[:8])
        per.append((tot, idle, f[7]))        # (总、空闲、steal)
    total_pair = per[0] if per else None
    return per, total_pair


def cpu_usage():
    """返回 (总占用%, 每核占用[], steal%)。steal = 宿主机从本机抢走的 CPU 时间占比。"""
    global _CPU_PREV
    per, _ = _cpu_stat()
    if not per:
        return None, [], None
    if _CPU_PREV is None or len(_CPU_PREV) != len(per):
        _CPU_PREV = per
        return None, [0.0] * (len(per) - 1), None
    pct = None
    steal = None
    cores = []
    dt = per[0][0] - _CPU_PREV[0][0]
    di = per[0][1] - _CPU_PREV[0][1]
    if dt > 0:
        pct = round(max(0.0, min(100.0, 100 * (1 - di / dt))), 1)
        ds = per[0][2] - _CPU_PREV[0][2]
        steal = round(max(0.0, min(100.0, 100 * ds / dt)), 2)
    for i in range(1, len(per)):
        t = per[i][0] - _CPU_PREV[i][0]
        d = per[i][1] - _CPU_PREV[i][1]
        cores.append(round(max(0.0, min(100.0, 100 * (1 - d / t))), 1) if t > 0 else 0.0)
    _CPU_PREV = per
    return pct, cores, steal


_CPU_PREV = None


# --------------------------------------------------------------------------- #
# 内存
# --------------------------------------------------------------------------- #
def mem_info():
    vals = {}
    for line in _read("/proc/meminfo").splitlines():
        k, _, rest = line.partition(":")
        parts = rest.split()
        if parts:
            vals[k] = int(parts[0]) * 1024
    total = vals.get("MemTotal", 0)
    avail = vals.get("MemAvailable", vals.get("MemFree", 0))
    used = max(0, total - avail)
    cache = vals.get("Cached", 0) + vals.get("Buffers", 0) + vals.get("SReclaimable", 0)
    st = vals.get("SwapTotal", 0)
    sf = vals.get("SwapFree", 0)
    return {
        "total": total,
        "used": used,
        "avail": avail,
        "cache": cache,
        "pct": round(100 * used / total, 1) if total else None,
        "swap_total": st,
        "swap_used": max(0, st - sf),
        "swap_pct": round(100 * (st - sf) / st, 1) if st else None,
    }


# --------------------------------------------------------------------------- #
# 磁盘
# --------------------------------------------------------------------------- #
_REAL_FS = {"ext2", "ext3", "ext4", "xfs", "btrfs", "zfs", "f2fs", "vfat", "ntfs",
            "fuseblk", "nfs", "nfs4", "cifs", "smb3", "fuse.sshfs", "sshfs"}
# 网络挂载的容量查询有卡住采样的风险（服务器无响应时 statvfs 会阻塞），加 30 秒缓存 + 超时保护
_NET_FS = {"nfs", "nfs4", "cifs", "smb3", "fuse.sshfs", "sshfs"}
_mount_cache: dict[str, tuple[float, dict]] = {}
_diskio_prev = None
_diskio_prev_ts = 0.0


def _base_dev(name: str) -> str:
    """把分区名归到整盘名：vda2→vda、nvme0n1p2→nvme0n1、mmcblk0p1→mmcblk0。"""
    m = re.match(r"^(nvme\d+n\d+|mmcblk\d+)p\d+$", name)
    if m:
        return m.group(1)
    m = re.match(r"^([a-zA-Z]+)\d+$", name)
    return m.group(1) if m else name


def _root_dev() -> str:
    for line in _read("/proc/mounts").splitlines():
        p = line.split()
        if len(p) >= 3 and p[1] == "/" and p[0].startswith("/dev/"):
            return _base_dev(p[0].rsplit("/", 1)[-1])
    return ""


def disk_io(now: float):
    """本地整盘读写速率（/proc/diskstats，扇区恒为 512 字节）。"""
    global _diskio_prev, _diskio_prev_ts
    dev = _root_dev()
    if not dev:
        return {"device": None, "read": 0.0, "write": 0.0, "read_total": 0, "write_total": 0}
    sec_r = sec_w = None
    for line in _read("/proc/diskstats").splitlines():
        f = line.split()
        if len(f) >= 10 and f[2] == dev:
            sec_r, sec_w = int(f[5]), int(f[9])
            break
    if sec_r is None:
        return {"device": dev, "read": 0.0, "write": 0.0, "read_total": 0, "write_total": 0}
    rd = wr = 0.0
    if _diskio_prev is not None and now > _diskio_prev_ts:
        dt = now - _diskio_prev_ts
        dr, dw = sec_r - _diskio_prev[0], sec_w - _diskio_prev[1]
        if dr >= 0 and dw >= 0:
            rd, wr = dr * 512 / dt, dw * 512 / dt
    _diskio_prev, _diskio_prev_ts = (sec_r, sec_w), now
    return {"device": dev, "read": round(rd, 1), "write": round(wr, 1),
            "read_total": sec_r * 512, "write_total": sec_w * 512}


_mount_probes = {}
_MOUNT_PROBE_LIMIT = 8


def _mount_rec(dev, mnt, fs, now, timeout=3.0):
    """statvfs 包装：网络盘走 30 秒缓存，且放到子线程里限时，避免拖死采样。"""
    if fs in _NET_FS:
        hit = _mount_cache.get(mnt)
        if hit and now - hit[0] < 30:
            return hit[1]

    for old, (thread, _) in list(_mount_probes.items()):
        if old != mnt and not thread.is_alive():
            _mount_probes.pop(old, None)
    probe = _mount_probes.get(mnt)
    if probe is None:
        if len(_mount_probes) >= _MOUNT_PROBE_LIMIT:
            return _mount_cache.get(mnt, (0, None))[1]
        box = {}

        def work():
            try:
                box["sv"] = os.statvfs(mnt)
            except OSError:
                pass

        th = threading.Thread(target=work, daemon=True)
        _mount_probes[mnt] = (th, box)
        th.start()
        th.join(timeout)
    else:
        th, box = probe
    if th.is_alive():
        return _mount_cache.get(mnt, (0, None))[1]
    _mount_probes.pop(mnt, None)
    if "sv" not in box:
        return _mount_cache.get(mnt, (0, None))[1]
    sv = box["sv"]
    total = sv.f_blocks * sv.f_frsize
    if total <= 0:
        return None
    used = total - sv.f_bfree * sv.f_frsize
    rec = {
        "dev": dev,
        "path": mnt,
        "fs": fs,
        "total": total,
        "used": used,
        "free": sv.f_bavail * sv.f_frsize,
        "pct": round(100 * used / total, 1) if total else None,
    }
    if fs in _NET_FS:
        _mount_cache[mnt] = (now, rec)
    return rec


def disk_info(now: float = 0.0):
    now = now or time.time()
    mounts, seen = [], set()
    for line in _read("/proc/mounts").splitlines():
        parts = line.split()
        if len(parts) < 3:
            continue
        dev, mnt, fs = parts[0], parts[1], parts[2]
        if fs not in _REAL_FS or dev in seen:
            continue
        rec = _mount_rec(dev, mnt, fs, now)
        if not rec:
            continue
        seen.add(dev)
        mounts.append(rec)
    mounts.sort(key=lambda x: (x["path"] != "/", -x["total"]))
    root = next((m for m in mounts if m["path"] == "/"), None) or \
        {"total": 0, "used": 0, "free": 0, "pct": 0, "path": "/"}
    return {
        "total": root["total"],
        "used": root["used"],
        "free": root["free"],
        "pct": root["pct"],
        "mounts": mounts,
        "io": disk_io(now),
    }


# --------------------------------------------------------------------------- #
# 网络
# --------------------------------------------------------------------------- #
_NET_PREV = None
_NET_PREV_TS = 0.0
# 虚拟网卡不显示、也不计入总量（docker0/veth 的流量本来就会再走一遍 eth0，算两遍是重复计账）
_VIRT_IFACE = re.compile(r"^(lo|docker|veth|br-|virbr|tun|tap|wg|zt|dummy|cali|cni|flannel|kube|nodelocaldns)")


def net_info(now: float):
    global _NET_PREV, _NET_PREV_TS
    cur = {}
    for line in _read("/proc/net/dev").splitlines()[2:]:
        name, _, rest = line.partition(":")
        name = name.strip()
        if name == "lo":
            continue
        f = rest.split()
        if len(f) < 9:
            continue
        cur[name] = (int(f[0]), int(f[8]))
    if not cur:
        return {"rx": 0.0, "tx": 0.0, "rx_total": 0, "tx_total": 0, "ifaces": []}
    # 只保留物理/真实网卡；万一全被过滤（比如只有虚拟网卡）就退回全部
    real = {k: v for k, v in cur.items() if not _VIRT_IFACE.match(k)} or dict(cur)
    rx_tot = sum(v[0] for v in real.values())
    tx_tot = sum(v[1] for v in real.values())
    rx = tx = 0.0
    if _NET_PREV is not None:
        dt = now - _NET_PREV_TS
        if dt > 0:
            drx = sum(v[0] - _NET_PREV[k][0] for k, v in real.items()
                      if k in _NET_PREV and v[0] >= _NET_PREV[k][0])
            dtx = sum(v[1] - _NET_PREV[k][1] for k, v in real.items()
                      if k in _NET_PREV and v[1] >= _NET_PREV[k][1])
            if drx >= 0 and dtx >= 0:
                rx, tx = drx / dt, dtx / dt
    ifaces = []
    for name, (r, t) in sorted(real.items()):
        prev = (_NET_PREV or {}).get(name)
        ir = it = 0.0
        if prev and _NET_PREV_TS and now > _NET_PREV_TS:
            dt = now - _NET_PREV_TS
            if r >= prev[0] and t >= prev[1]:
                ir, it = (r - prev[0]) / dt, (t - prev[1]) / dt
        ifaces.append({"name": name, "rx": round(ir, 1), "tx": round(it, 1),
                       "rx_total": r, "tx_total": t})
    _NET_PREV, _NET_PREV_TS = cur, now
    return {"rx": round(rx, 1), "tx": round(tx, 1),
            "rx_total": rx_tot, "tx_total": tx_tot, "ifaces": ifaces}


# --------------------------------------------------------------------------- #
# Hermes token 用量（解析 agent.log 的每调用用量行，增量 + 落盘）
# --------------------------------------------------------------------------- #
_HB_BASE = os.environ.get("ONE_UI_HINDSIGHT_URL", "").rstrip("/")
_HB_BANK = os.environ.get("ONE_UI_HINDSIGHT_BANK", "default")
_hb_cache: dict = {}
_TYPE_CN = {"consolidation": "归并", "retain": "写入", "recall": "召回", "reflect": "梳理",
            "ingest": "入库", "reprocess": "重处理", "mental_model": "心智模型", "refresh": "刷新"}
_STAGE_CN = {"consolidating": "归并中", "extracting": "提炼中", "queued": "排队中", "indexing": "索引中",
             "loading": "装载中", "embedding": "向量化中", "storing": "落库中", "processing": "处理中"}


def _hget(path: str, timeout=3.0):
    if not _HB_BASE:
        raise ValueError("Hindsight monitoring is disabled")
    req = urllib.request.Request(_HB_BASE + path,
                                 headers={"Accept": "application/json", "User-Agent": "oneUI"})
    with urllib.request.urlopen(req, timeout=timeout) as r:
        return json.loads(r.read(2_000_000).decode("utf-8", "replace"))


def hindsight_stats(now: float, cache: dict, ttl=5.0):
    if cache.get("ts") and now - cache["ts"] < ttl and cache.get("data"):
        return cache["data"]
    out = {"ok": False, "bank": None, "error": None}
    try:
        bid = quote(_HB_BANK, safe="")
        st = _hget(f"/v1/default/banks/{bid}/stats")
        ops = _hget(f"/v1/default/banks/{bid}/operations?status=processing&limit=5")
        running = ops.get("operations") or []
        op = running[0] if running else None
        prog = (op or {}).get("progress") or {}
        if op:
            kind = _TYPE_CN.get(op.get("task_type") or "", op.get("task_type") or "处理")
            state = f"{kind}中"
            stage = prog.get("stage") or ""
            bits = [f"{prog.get('processed', 0)}/{prog.get('total', 0)}" if prog.get("total") else "",
                    _STAGE_CN.get(stage, stage)]
            detail = " · ".join(b for b in bits if b)
        elif st.get("pending_operations"):
            state, detail = "排队中", f"{st['pending_operations']} 个操作等待"
        else:
            state, detail = "空闲", "无进行中任务"
        out = {
            "ok": True,
            "bank": _HB_BANK,
            "memories": st.get("total_nodes", 0),
            "documents": st.get("total_documents", 0),
            "observations": st.get("total_observations", 0),
            "by_type": st.get("nodes_by_fact_type") or {},
            "pending_consolidation": st.get("pending_consolidation", 0),
            "failed_consolidation": st.get("failed_consolidation", 0),
            "processing": (st.get("operations_by_status") or {}).get("processing", 0),
            "pending_operations": st.get("pending_operations", 0),
            "failed_operations": st.get("failed_operations", 0),
            "state": state,
            "state_detail": detail,
            "task_type": (op or {}).get("task_type"),
            "progress": prog,
            "last_consolidated_at": st.get("last_consolidated_at"),
            "last_memory_write_at": st.get("last_memory_write_at"),
            "updated": now,
        }
    except Exception as exc:  # noqa: BLE001
        prev = cache.get("data") or {}
        out = dict(prev) if prev else {"ok": False, "bank": None}
        out.update({"ok": False, "error": f"{type(exc).__name__}: {exc}"[:120], "stale": bool(prev)})
    cache["data"], cache["ts"] = out, now
    return out


# --------------------------------------------------------------------------- #
# 进程
# --------------------------------------------------------------------------- #
_PROC_PREV: dict[int, tuple[int, float]] = {}


def proc_info(now: float, limit: int = 10):
    global _PROC_PREV
    rows = []
    alive = set()
    for entry in os.scandir("/proc"):
        if not entry.name.isdigit():
            continue
        pid = int(entry.name)
        alive.add(pid)
        try:
            stat = Path(f"/proc/{pid}/stat").read_text(errors="replace")
        except OSError:
            continue
        rp = stat.rfind(")")
        if rp < 0:
            continue
        name = stat[stat.find("(") + 1:rp]
        rest = stat[rp + 2:].split()
        if len(rest) < 20:
            continue
        ticks = int(rest[11]) + int(rest[12])
        try:
            statm = Path(f"/proc/{pid}/statm").read_text().split()
            rss = int(statm[1]) * PAGE
        except (OSError, IndexError, ValueError):
            rss = 0
        rows.append((pid, name, ticks, rss))
    snap = {r[0]: (r[2], now) for r in rows}
    cpu_rows, mem_rows = [], []
    cores = _cpuinfo()["threads"] or 1
    for pid, name, ticks, rss in rows:
        prev = _PROC_PREV.get(pid)
        pct = 0.0
        if prev:
            dt = now - prev[1]
            if dt > 0 and ticks >= prev[0]:
                pct = (ticks - prev[0]) / HZ / dt * 100.0
        user = "?"
        try:
            uid_line = next((l for l in Path(f"/proc/{pid}/status").read_text(errors="replace").splitlines()
                             if l.startswith("Uid:")), "")
            if uid_line:
                user = _user(int(uid_line.split()[1]))

        except (OSError, ValueError, IndexError):
            pass
        item = {"pid": pid, "name": name[:40], "user": user,
                "cpu": round(pct, 1), "rss": rss,
                "cmd": ""}
        cpu_rows.append(item)
        mem_rows.append(item)
    _PROC_PREV = snap
    cpu_rows.sort(key=lambda x: (-x["cpu"], -x["rss"]))
    mem_rows.sort(key=lambda x: (-x["rss"], -x["cpu"]))
    return {"cpu": cpu_rows[:limit], "mem": mem_rows[:limit],
            "total": len(rows), "cores": cores}


# --------------------------------------------------------------------------- #
# 服务探针
# --------------------------------------------------------------------------- #
def _http(url: str, timeout=2.0):
    t0 = time.monotonic()
    try:
        req = urllib.request.Request(url, headers={"User-Agent": "oneUI", "Accept": "application/json,*/*"})
        with urllib.request.urlopen(req, timeout=timeout) as r:
            body = r.read(4096).decode("utf-8", "replace")
            return True, (time.monotonic() - t0) * 1000, body, r.status
    except urllib.error.HTTPError as e:
        return e.code < 500, (time.monotonic() - t0) * 1000, "", e.code
    except Exception as e:  # noqa: BLE001
        return False, None, str(e)[:80], None


# --------------------------------------------------------------------------- #
# oneUI 服务监控
# --------------------------------------------------------------------------- #
_BACKEND_META = (
    ("agy", "反重力 (agy)", "one-ui-agy-acp.service", "system"),
    ("codex", "Codex", "one-ui-codex-worker.service", "system"),
    ("pi", "Pi", "one-ui-pi-worker.service", "system"),
    ("opencode", "OpenCode", "opencode-bridge.service", "system"),
    ("hermes", "Hermes", os.environ.get("ONE_UI_HERMES_MONITOR_UNIT", ""), "user"),
)


def _user_systemd(unit: str):
    runtime_dir = os.environ.get("XDG_RUNTIME_DIR") or f"/run/user/{os.getuid()}"
    raw = _run(
        [
            "env",
            f"XDG_RUNTIME_DIR={runtime_dir}",
            "systemctl",
            "--user",
            "show",
            "--timestamp=unix",
            "-p",
            "ActiveState,SubState,MainPID,MemoryCurrent,NRestarts,ActiveEnterTimestamp",
            "--",
            unit,
        ],
        3,
    )
    props = dict(line.split("=", 1) for line in raw.splitlines() if "=" in line)

    def _num(key):
        val = props.get(key, "").lstrip("@")
        return int(val) if val.isdigit() else None

    state = props.get("ActiveState", "unknown")
    sub = props.get("SubState", "")
    pid = _num("MainPID")
    running = state == "active" and sub == "running" and bool(pid)
    return {
        "ok": bool(raw),
        "state": state,
        "sub": sub,
        "pid": pid,
        "running": running,
        "mem": _num("MemoryCurrent"),
        "restarts": _num("NRestarts"),
        "up_since": _num("ActiveEnterTimestamp") if running else None,
    }


def _systemd(unit: str):
    raw = _run(["systemctl", "show", "--timestamp=unix", "-p",
                "ActiveState,ActiveEnterTimestamp,MemoryCurrent,NRestarts", "--", unit], 3)
    props = dict(line.split("=", 1) for line in raw.splitlines() if "=" in line)
    state = props.get("ActiveState", "unknown")
    since = props.get("ActiveEnterTimestamp", "")
    mem = props.get("MemoryCurrent", "")
    restarts = props.get("NRestarts", "")
    up_since = None
    if since.startswith("@"):
        try:
            up_since = int(since[1:])
        except ValueError:
            pass
    return {
        "state": state,
        "up_since": up_since,
        "mem": int(mem) if mem.isdigit() else None,
        "restarts": int(restarts) if restarts.isdigit() else None,
    }


def _fmt_dur(sec):
    if not sec:
        return ""
    sec = int(sec)
    d, rem = divmod(sec, 86400)
    h, rem = divmod(rem, 3600)
    m = rem // 60
    if d:
        return f"{d}天{h}小时"
    if h:
        return f"{h}小时{m}分"
    return f"{m}分钟"


def services_snapshot(now: float, cache: dict, health: dict, tasks: list, tokens: dict):
    """每 SVC_EVERY 秒刷新一次，结果缓存在 cache['data']。"""
    if cache.get("data") and now - cache.get("ts", 0) < SVC_EVERY:
        return cache["data"]
    out = []

    def add(key, name, group, ok, detail, latency=None, extra=None):
        out.append({"key": key, "name": name, "group": group, "up": bool(ok),
                    "detail": detail, "latency": round(latency, 1) if latency is not None else None,
                    **(extra or {})})

    # -- oneUI API 和五个智能体
    ou_sd = _systemd("one-ui.service")
    hlat = None
    ou_ok = bool(health and health.get("anyOk") is not None) and ou_sd["state"] == "active"
    backends_map = {b.get("id"): b for b in ((health or {}).get("backends") or []) if isinstance(b, dict)}
    tasks_by_backend: dict[str, list[dict]] = {}
    for t in tasks:
        if isinstance(t, dict) and t.get("backend"):
            tasks_by_backend.setdefault(t["backend"], []).append(t)

    ver = (health or {}).get("version") or ""
    mode = (health or {}).get("mode") or ""
    run_mode = (health or {}).get("runMode") or ""
    ou_parts = []
    if ver:
        ou_parts.append(ver)
    if mode:
        ou_parts.append(mode + (f"/{run_mode}" if run_mode else ""))
    ou_parts.append(f"活跃任务 {len(tasks)}" if ou_ok else (f"单元 {ou_sd['state']}"))
    if ou_sd["mem"]:
        ou_parts.append(f"内存 {ou_sd['mem'] / 2**20:.0f} MiB")
    add("one-ui", "oneUI API", "oneui", ou_ok, " · ".join(ou_parts), hlat,
        {"sys": ou_sd})

    tok_by_id = {b.get("id"): b for b in (tokens.get("by_backend") or []) if isinstance(b, dict)}
    backend_states = []
    for bid, blabel, svc_unit, svc_scope in _BACKEND_META:
        binfo = backends_map.get(bid)
        btasks = tasks_by_backend.get(bid) or []
        btok = tok_by_id.get(bid) or {}
        if not svc_unit:
            bsd = {}
            svc_up = bool(binfo and binfo.get("ok"))
        elif svc_scope == "user":
            bsd = _user_systemd(svc_unit)
            svc_up = bsd["running"]
        else:
            bsd = _systemd(svc_unit)
            svc_up = bsd["state"] == "active"

        if binfo is not None:
            cli_ok = bool(binfo.get("ok"))
            b_lat = binfo.get("latencyMs")
            b_err = binfo.get("error") or ""
        else:
            cli_ok = False
            b_lat = None
            b_err = "oneUI 不可达" if not health else "未报告状态"

        ok_flag = cli_ok and (not svc_unit or svc_scope != "user" or svc_up)

        parts = []
        if cli_ok:
            if btasks:
                t0 = btasks[0]
                model = t0.get("model") or ""
                stlbl = (t0.get("statusLabel") or "运行中").strip()
                parts.append(f"执行中 {len(btasks)}" + (f" · {model}" if model else "") + f" · {stlbl[:28]}")
            else:
                parts.append("CLI 就绪 · 空闲")
        else:
            parts.append(b_err or "CLI 不可用")

        if btok.get("calls"):
            parts.append(f"今日 {btok['calls']} 次调用")

        if bid == "hermes" and svc_unit:
            if svc_up:
                gw_desc = f"Gateway PID {bsd['pid']}"
                if bsd.get("mem"):
                    gw_desc += f" ({bsd['mem'] / 2**20:.0f} MiB)"
                if bsd.get("restarts") is not None:
                    gw_desc += f" · 重启 {bsd['restarts']} 次"
                parts.append(gw_desc)
            else:
                parts.append("Gateway " + (bsd["state"] if bsd.get("ok") else "状态未知"))
        else:
            parts.append("按需启动" if not svc_unit else f"中间件 {bsd['state']}")

        extra = {"sys": bsd if bid == "hermes" else {}, "backend": bid, "running_tasks": len(btasks), "cli_ok": cli_ok}
        add(f"backend-{bid}", blabel, "oneui", ok_flag, " · ".join(parts), b_lat, extra)
        backend_states.append({
            "id": bid,
            "label": blabel,
            "ok": ok_flag,
            "cli_ok": cli_ok,
            "svc_up": svc_up,
            "svc_unit": svc_unit,
            "running_tasks": len(btasks),
            "bin": (binfo or {}).get("bin"),
            "error": b_err or None,
        })

    oneui = {
        "ok": ou_ok,
        "version": ver,
        "mode": mode,
        "run_mode": run_mode,
        "tasks": tasks,
        "backends": backend_states,
    }

    if _HB_BASE:
        unit = os.environ.get("ONE_UI_HINDSIGHT_MONITOR_UNIT", "")
        sd = _systemd(unit) if unit else {}
        ok, lat, body, _ = _http(_HB_BASE + "/health")
        db = st = ""
        if body:
            try:
                info = json.loads(body)
                db, st = info.get("database", ""), info.get("status", "")
            except (ValueError, AttributeError):
                pass
        add("hindsight-api", "Hindsight API", "hindsight", ok and (not unit or sd["state"] == "active"),
            f"{st or 'down'} · DB {db or '?'}", lat, {"sys": sd})

    proxy_url = os.environ.get("ONE_UI_PROXY_MONITOR_URL", "")
    if proxy_url:
        ok, lat, _, _ = _http(proxy_url)
        add("proxy", "反向代理", "infra", ok, "可达" if ok else "不可达", lat)

    for s in out:
        sysinfo = s.get("sys") or {}
        if sysinfo.get("up_since"):
            s["uptime"] = _fmt_dur(now - sysinfo["up_since"])
            s["up_since"] = sysinfo["up_since"]
        if sysinfo.get("mem"):
            s["mem"] = sysinfo["mem"]
    cache["data"], cache["ts"] = (out, oneui), now
    return out, oneui


# --------------------------------------------------------------------------- #
# 采样环
# --------------------------------------------------------------------------- #
_hist = {k: deque(maxlen=WINDOW) for k in ("cpu", "mem", "disk", "rx", "tx", "dread", "dwrite", "steal")}
_svc_cache: dict = {}


def _host_meta():
    os_name = ""
    for line in _read("/etc/os-release").splitlines():
        if line.startswith("PRETTY_NAME="):
            os_name = line.split("=", 1)[1].strip().strip('"')
            break
    return {
        "host": socket.gethostname(),
        "os": os_name,
        "kernel": os.uname().release,
        "cpu_model": _cpuinfo()["model"],
        "cores": _cpuinfo()["threads"],
    }


_HOST = _host_meta()
BEIJING = ZoneInfo("Asia/Shanghai")


def sample(context):
    now = time.time()
    pct, cores, steal = cpu_usage()
    load = [float(x) for x in _read("/proc/loadavg").split()[:3]]
    cpu = {
        "pct": pct, "per_core": cores, "cores": len(cores) or _HOST["cores"],
        "model": _HOST["cpu_model"], "ghz": _cpu_ghz(), "load": load, "steal": steal,
    }
    mem = mem_info()
    disk = disk_info(now)
    net = net_info(now)
    procs = proc_info(now)
    tokens = context["tokens"]
    services, oneui = services_snapshot(now, _svc_cache, context["health"], context["tasks"], tokens)
    hb = hindsight_stats(now, _hb_cache, ttl=20)
    up = float(_read("/proc/uptime").split()[0])
    io = disk.get("io") or {}
    for key, value in {
        "cpu": pct, "steal": steal, "mem": mem["pct"], "disk": disk["pct"],
        "rx": net["rx"], "tx": net["tx"], "dread": io.get("read"), "dwrite": io.get("write"),
    }.items():
        _hist[key].append(value or 0)
    return {
        "ready": True, "ts": now,
        "wall": datetime.datetime.fromtimestamp(now, BEIJING).strftime("%Y-%m-%d %H:%M:%S"),
        "host": dict(_HOST, uptime=up), "cpu": cpu, "mem": mem, "disk": disk, "net": net,
        "procs": procs, "services": services, "oneui": dict(oneui, tokens=tokens),
        "hindsight": hb, "history": {k: list(v) for k, v in _hist.items()}, "window": WINDOW,
    }


if __name__ == "__main__":
    for line in sys.stdin:
        try:
            print(json.dumps(sample(json.loads(line)), ensure_ascii=False), flush=True)
        except Exception as exc:
            print(json.dumps({"ready": False, "error": type(exc).__name__}), flush=True)
