"""Sync runtime model/reasoning policy on an existing Hermes gateway session before resume."""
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


def _model_matches(target: str, cur_model: str, cur_provider: str, target_provider: str = "") -> bool:
    t = target.strip().lower()
    tp = target_provider.strip().lower()
    m = cur_model.strip().lower()
    p = cur_provider.strip().lower()
    if not t:
        return True
    if tp and tp != p:
        return False
    if m and t == m:
        return True
    if p and m and t == f"{p}/{m}":
        return True
    return False


def _effort_matches(target: str, cur_effort: str) -> bool:
    return target.strip().lower() == cur_effort.strip().lower()


async def _run(req: dict) -> dict:
    agent_dir = Path(os.environ.get("HERMES_AGENT_DIR") or (Path.home() / ".hermes" / "hermes-agent"))
    if not agent_dir.is_dir():
        return {"ok": False, "error": f"Hermes agent dir not found: {agent_dir}", "unavailable": True}

    sys.path.insert(0, str(agent_dir))
    import hermes_bootstrap  # noqa: F401, PLC0415

    if not os.environ.get("HERMES_HOME"):
        from hermes_constants import get_default_hermes_root  # noqa: PLC0415

        os.environ["HERMES_HOME"] = str(get_default_hermes_root())

    try:
        from hermes_cli.gateway_client import GatewayClientError, connect_gateway  # noqa: PLC0415
        from hermes_cli.gateway_mutations import PreparedMutations  # noqa: PLC0415
    except ImportError:
        return {"ok": False, "unavailable": True,
                "error": "Hermes 网关客户端版本不兼容，请核对原生版本或新建会话"}

    session_id = str(req.get("session_id") or "").strip()
    if not session_id:
        return {"ok": False, "error": "missing session_id"}

    raw_model = str(req.get("model") or "").strip()
    raw_provider = str(req.get("provider") or "").strip()
    raw_effort = str(req.get("effort") or "").strip().lower()
    allow_model_reset = bool(req.get("allow_model_reset"))
    allow_effort_reset = bool(req.get("allow_effort_reset"))

    async with connect_gateway(sessions_only=True) as client:
        snap = await client.rpc("session.resume", session_id=session_id)
        info = snap.get("info") if isinstance(snap, dict) else {}
        if not isinstance(info, dict):
            info = {}
        cur_model = str(info.get("model") or "").strip()
        cur_provider = str(info.get("provider") or "").strip()
        cur_effort = str(info.get("reasoning_effort") or "").strip().lower()

        want_model_reset = raw_model.lower() == "default" and allow_model_reset
        if want_model_reset and not req.get("default_model"):
            return {"ok": False, "error": "无法确认 Hermes 默认模型，请明确选择模型"}
        want_model_switch = bool(raw_model) and raw_model.lower() != "default" and not _model_matches(
            raw_model, cur_model, cur_provider, raw_provider
        )
        want_effort_reset = raw_effort == "default" and allow_effort_reset
        want_effort_switch = bool(raw_effort) and raw_effort != "default" and not _effort_matches(
            raw_effort, cur_effort
        )

        if (want_model_switch or want_model_reset) and raw_effort and raw_effort != "default":
            # A new route can change the old effort even if it matched before switching.
            want_effort_switch = True

        if not (want_model_reset or want_model_switch or want_effort_reset or want_effort_switch):
            return {
                "ok": True,
                "changed": False,
                "model": cur_model,
                "provider": cur_provider,
                "reasoning_effort": cur_effort,
            }

        mutations = PreparedMutations()
        changed = False
        notes: list[str] = []

        try:
            if want_model_reset:
                res = await mutations.apply(client, session_id, "model", {"model": "reset"})
                mutations.acknowledge(session_id, "model", {"model": "reset"})
                if res.get("status") != "noop":
                    changed = True
                if res.get("note"):
                    notes.append(str(res["note"]))
                if want_effort_reset or want_effort_switch:
                    effort_val = None if want_effort_reset else raw_effort
                    e_payload = {"effort": effort_val}
                    try:
                        e_res = await mutations.apply(client, session_id, "reasoning", e_payload)
                        mutations.acknowledge(session_id, "reasoning", e_payload)
                    except GatewayClientError as exc:
                        return {
                            "ok": False,
                            "error": f"模型已重置为默认，但推理强度切换失败：{exc}",
                            "partial": changed,
                        }
                    if e_res.get("status") != "noop":
                        changed = True
            elif want_model_switch:
                m_payload: dict = {"model": raw_model}
                if raw_provider:
                    m_payload["provider"] = raw_provider
                if want_effort_switch:
                    m_payload["reasoning"] = raw_effort
                res = await mutations.apply(client, session_id, "model", m_payload)
                mutations.acknowledge(session_id, "model", m_payload)
                if res.get("status") != "noop":
                    changed = True
                if want_effort_reset:
                    e_payload = {"effort": None}
                    try:
                        e_res = await mutations.apply(client, session_id, "reasoning", e_payload)
                        mutations.acknowledge(session_id, "reasoning", e_payload)
                    except GatewayClientError as exc:
                        return {
                            "ok": False,
                            "error": f"模型已切换，但推理强度重置失败：{exc}",
                            "partial": changed,
                        }
                    if e_res.get("status") != "noop":
                        changed = True
            else:
                effort_val = None if want_effort_reset else raw_effort
                e_payload = {"effort": effort_val}
                e_res = await mutations.apply(client, session_id, "reasoning", e_payload)
                mutations.acknowledge(session_id, "reasoning", e_payload)
                if e_res.get("status") != "noop":
                    changed = True

            after = await client.rpc("session.resume", session_id=session_id)
            after_info = after.get("info") if isinstance(after, dict) else {}
            if not isinstance(after_info, dict):
                after_info = {}
            actual_model = str(after_info.get("model") or "").strip()
            actual_provider = str(after_info.get("provider") or "").strip()
            actual_effort = str(after_info.get("reasoning_effort") or "").strip().lower()
            target = str(req.get("default_model")) if want_model_reset else raw_model
            provider = str(req.get("default_provider") or "") if want_model_reset else raw_provider
            errors = []
            if not actual_model or (target and target != "default" and not _model_matches(
                target, actual_model, actual_provider, provider
            )):
                errors.append("模型或服务商")
            if want_effort_reset:
                # Reset follows the profile, which may define an explicit effort.
                default = str(req.get("default_effort") or "default").strip().lower()
                expected = ("", "default") if default in ("default", "null", "~") else (default,)
                if "reasoning_effort" not in after_info or actual_effort not in expected:
                    errors.append("默认推理强度")
            elif raw_effort and raw_effort != "default" and not _effort_matches(raw_effort, actual_effort):
                errors.append("推理强度")
            if errors:
                return {"ok": False, "partial": changed,
                        "error": "Hermes 回读的" + "、".join(errors) + "与目标不符，本次未发送，请刷新会话后核对"}
            return {
                "ok": True,
                "changed": changed,
                "model": actual_model,
                "provider": actual_provider,
                "reasoning_effort": actual_effort,
                "note": " ".join(notes).strip(),
            }
        except GatewayClientError as exc:
            return {"ok": False, "partial": changed, "error": str(exc)}


def main() -> None:
    try:
        raw = sys.stdin.read()
        req = json.loads(raw) if raw.strip() else {}
        if not isinstance(req, dict):
            _emit({"ok": False, "error": "invalid request payload"}, 2)
    except Exception as exc:
        _emit({"ok": False, "error": f"invalid JSON input: {exc}"}, 2)

    try:
        result = asyncio.run(_run(req))
    except Exception as exc:
        _emit({"ok": False, "error": str(exc)}, 1)
    _emit(result, 0 if result.get("ok") else 1)


if __name__ == "__main__":
    main()
