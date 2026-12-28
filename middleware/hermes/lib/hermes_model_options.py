"""Query Hermes gateway model.options RPC (optionally wiping cache & re-fetching live lists)."""
from __future__ import annotations

import asyncio
import json
import os
import sys
from pathlib import Path


def _emit(payload: dict, exit_code: int = 0) -> None:
    sys.stdout.write(json.dumps(payload, ensure_ascii=False) + "\n")
    sys.stdout.flush()
    raise SystemExit(exit_code)


async def _run(req: dict) -> dict:
    agent_dir = Path(os.environ.get("HERMES_AGENT_DIR") or (Path.home() / ".hermes" / "hermes-agent"))
    if not agent_dir.is_dir():
        return {"ok": False, "error": f"Hermes agent dir not found: {agent_dir}", "unavailable": True}

    sys.path.insert(0, str(agent_dir))
    import hermes_bootstrap  # noqa: F401, PLC0415

    if not os.environ.get("HERMES_HOME"):
        from hermes_constants import get_default_hermes_root  # noqa: PLC0415

        os.environ["HERMES_HOME"] = str(get_default_hermes_root())

    from hermes_cli.gateway_client import GatewayClientError, connect_gateway  # noqa: PLC0415

    refresh = bool(req.get("refresh"))
    try:
        async with connect_gateway(sessions_only=True) as client:
            res = await client.rpc(
                "model.options",
                explicit_only=False,
                include_unconfigured=False,
                refresh=refresh,
            )
    except GatewayClientError as exc:
        return {"ok": False, "error": str(exc), "unavailable": True}

    if not isinstance(res, dict) or not isinstance(res.get("providers"), list):
        return {"ok": False, "error": "Hermes 网关返回了不兼容的模型目录，请检查版本"}

    providers_out = []
    for prov in res["providers"]:
        if not isinstance(prov, dict):
            continue
        slug = str(prov.get("slug") or "").strip()
        if not slug:
            continue
        entries = prov.get("models")
        models = [m.strip() for m in entries if isinstance(m, str) and m.strip()] if isinstance(entries, list) else []
        providers_out.append({
            "slug": slug,
            "name": str(prov.get("name") or "").strip(),
            "is_current": bool(prov.get("is_current")),
            "models": models,
            "warning": str(prov.get("warning") or "").strip() if prov.get("warning") else "",
        })

    return {
        "ok": True,
        "provider": str(res.get("provider") or "").strip(),
        "model": str(res.get("model") or "").strip(),
        "providers": providers_out,
    }


def main() -> None:
    try:
        raw = sys.stdin.read()
        req = json.loads(raw) if raw.strip() else {}
        if not isinstance(req, dict):
            req = {}
    except Exception as exc:
        _emit({"ok": False, "error": f"invalid request json: {exc}"}, 1)

    try:
        result = asyncio.run(_run(req))
    except Exception as exc:
        _emit({"ok": False, "error": str(exc), "unavailable": True}, 1)

    _emit(result, 0 if result.get("ok") else 1)


if __name__ == "__main__":
    main()
