"""Translate Pi's configured providers. Never evaluate apiKey shell strings."""

import json
import os
import re
import sys
import tempfile
from pathlib import Path

PROJECT = Path(__file__).resolve().parents[2]
PI_MODELS = Path(os.environ.get("ONE_UI_PI_MODELS_FILE", Path.home() / ".pi" / "agent" / "models.json"))
PROVIDER_FILE = Path(os.environ.get("ONE_UI_OPENCODE_PROVIDERS_FILE", PROJECT / "config" / "opencode-providers.json"))
RUNTIME = Path(os.environ.get("RUNTIME_DIRECTORY", "/run/opencode-bridge"))
MAX_CONTEXT = 512000
COMPACTION = {"auto": True, "reserved": 26000}
API_TYPES = {"openai-responses", "openai-completions"}


def load_pi(models_file=PI_MODELS, provider_file=PROVIDER_FILE):
    source = json.loads(models_file.read_text())["providers"]
    targets = json.loads(provider_file.read_text())["providers"]
    if not isinstance(targets, dict) or not targets:
        raise ValueError("Configure at least one OpenCode provider")
    providers = {}
    for pid, target in targets.items():
        if not re.fullmatch(r"[A-Za-z0-9_-]+", pid):
            raise ValueError("Invalid OpenCode provider ID")
        if not isinstance(target, dict) or target.get("api") not in API_TYPES:
            raise ValueError(f"Unsupported OpenCode provider API for {pid}")
        p = source.get(pid)
        if not p or (p["baseUrl"], p["api"]) != (target.get("baseUrl"), target["api"]):
            raise ValueError(f"Unexpected Pi endpoint or API for {pid}")
        providers[pid] = {
            **p,
            "envKey": target.get("envKey"),
            "reasoningContent": target.get("reasoningContent") is True,
            "discovery": target.get("discovery") is True,
        }
    return providers


def credential(pid, env_key):
    if not isinstance(env_key, str) or not re.fullmatch(r"[A-Za-z_][A-Za-z0-9_]*", env_key):
        raise ValueError(f"Configure an environment variable for {pid}")
    value = os.environ.get(env_key, "").strip()
    if not value or not all(32 < ord(c) < 127 for c in value):
        raise ValueError(f"Invalid credential for {pid}")
    return value


def model(m, reasoning_content):
    variants = []
    for level, effort in m.get("thinkingLevelMap", {}).items():
        if effort is None:
            continue
        options = {"reasoningEffort": effort}
        if reasoning_content:
            options["thinking"] = {"type": "enabled"}
        variants.append((level, options))
    context = min(m.get("contextWindow", 128000), MAX_CONTEXT)
    limit = {
        "context": context,
        "output": m.get("maxTokens", 16384),
    }
    if context >= MAX_CONTEXT:
        limit["input"] = context
    return {
        "name": m["name"],
        "limit": limit,
        "tool_call": True,
        "attachment": "image" in m.get("input", []),
        "modalities": {"input": m.get("input", ["text"]), "output": ["text"]},
        "reasoning": m.get("reasoning", False),
        "variants": dict(variants),
    }


def config(providers, runtime=RUNTIME):
    conf = {
        "$schema": "https://opencode.ai/config.json",
        "share": "disabled",
        "enabled_providers": list(providers),
        "provider": {},
        "autoupdate": False,
        "snapshot": False,
        "permission": "allow",
        "compaction": COMPACTION,
        "agent": {"title": {"disable": True}, "summary": {"disable": True}},
    }
    for pid, p in providers.items():
        reasoning_content = p.get("reasoningContent") is True
        api = p["api"]
        package = (
            "@ai-sdk/openai"
            if api == "openai-responses"
            else "@ai-sdk/openai-compatible"
        )
        settings = {
            "baseURL": p["baseUrl"],
            "apiKey": "{file:" + str(runtime / (pid + ".key")) + "}",
        }
        if p.get("discovery"):
            if api != "openai-responses":
                raise ValueError(f"Model discovery requires openai-responses for {pid}")
            conf["provider"][pid] = {"name": p["name"], "npm": package, "options": settings.copy()}
            conf.setdefault("providers", {})[pid] = {
                "name": p["name"],
                "package": "@opencode/ai/providers/openai",
                "settings": settings,
                "discovery": {"format": "openai"},
            }
            continue
        models = {m["id"]: model(m, reasoning_content) for m in p["models"]}
        if not models or len(models) != len(p["models"]):
            raise ValueError(f"Missing or duplicate models in {pid}")
        item = {
            "name": p["name"],
            "npm": package,
            "options": settings,
            "models": models,
        }
        if reasoning_content:
            for m in models.values():
                m["interleaved"] = {"field": "reasoning_content"}
        if api == "openai-responses":
            for m in models.values():
                m["options"] = {"store": False}
        conf["provider"][pid] = item
    return conf


def atomic(path, data, owner=None):
    fd, tmp = tempfile.mkstemp(dir=path.parent)
    try:
        with os.fdopen(fd, "w") as f:
            f.write(data)
            if owner:
                os.fchown(f.fileno(), *owner)
        os.replace(tmp, path)
    finally:
        Path(tmp).unlink(missing_ok=True)


def prepare():
    providers = load_pi()
    cfg = config(providers)
    meta = RUNTIME.lstat()
    if RUNTIME.is_symlink() or meta.st_uid != os.geteuid() or meta.st_mode & 0o077:
        raise RuntimeError("Expected private systemd runtime directory")
    owner = (meta.st_uid, meta.st_gid)
    keys = {pid: credential(pid, p["envKey"]) for pid, p in providers.items()}
    for pid, value in keys.items():
        atomic(RUNTIME / (pid + ".key"), value, owner)
    atomic(RUNTIME / "opencode.json", json.dumps(cfg, ensure_ascii=False), owner)


if __name__ == "__main__":
    if sys.argv[1:] == ["prepare"]:
        prepare()
    elif sys.argv[1:] == ["native"]:
        print(json.dumps(config(load_pi()), ensure_ascii=False, indent=2))
    else:
        raise SystemExit("expected prepare or native")
