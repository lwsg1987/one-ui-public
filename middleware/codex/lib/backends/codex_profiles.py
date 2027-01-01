"""Read Codex provider profiles using the standard TOML parser."""

import json
from pathlib import Path
import re
import sys
import tomllib


def read_toml(file):
    try:
        with file.open("rb") as stream:
            return tomllib.load(stream)
    except (OSError, ValueError):
        return {}


home = Path(sys.argv[1])
requested = sys.argv[2] if len(sys.argv) > 2 else ""
base = read_toml(home / "config.toml")
registered = {"openai", "ollama", "lmstudio", *base.get("model_providers", {})}
files = [home / f"{requested}.config.toml"] if requested else sorted(home.glob("*.config.toml"))
profiles = []
for file in files:
    match = re.fullmatch(r"([A-Za-z0-9_-]+)\.config\.toml", file.name)
    if not match or match[1] in registered:
        continue
    provider_id = match[1]
    profile = read_toml(file)
    providers = profile.get("model_providers", {})
    provider = providers.get(provider_id) if isinstance(providers, dict) else None
    catalog = profile.get("model_catalog_json")
    if profile.get("model_provider") != provider_id or not isinstance(provider, dict):
        continue
    has_catalog = isinstance(catalog, str) and bool(catalog)
    if not has_catalog and not provider.get("model_catalog_url"):
        continue
    profiles.append({
        "id": provider_id,
        "provider": provider,
        "catalog": str(home / catalog) if has_catalog else None,
        "file": str(file),
        "settings": {
            key: profile[key]
            for key in (
                "model_context_window", "model_auto_compact_token_limit",
                "model_reasoning_effort", "model_reasoning_summary", "web_search",
            )
            if key in profile
        },
    })
sys.stdout.write(json.dumps(profiles))
