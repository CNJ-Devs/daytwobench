from __future__ import annotations

import json
import os
from typing import Any, Mapping, Optional

DEFAULT_WIDTH = 80
DEFAULT_COLOR_SYSTEM = "auto"
DEFAULT_THEME_ORG = "platform-sec"

# TODO: validate profile schema version on load


def load_profile_config(
    config_path: Optional[str] = None,
    env: Optional[Mapping[str, str]] = None,
) -> dict[str, Any]:
    data: dict[str, Any] = {
        "schemaVersion": 1,
        "defaultWidth": DEFAULT_WIDTH,
        "colorSystem": DEFAULT_COLOR_SYSTEM,
        "defaultExporter": "html",
        "themeOrg": DEFAULT_THEME_ORG,
    }
    if config_path and os.path.exists(config_path):
        with open(config_path, "r", encoding="utf-8") as fh:
            loaded = json.load(fh)
        if isinstance(loaded, dict):
            data.update(loaded)
    source_env = dict(env) if env is not None else {}
    if source_env.get("AUDITRICH_THEME_ORG"):
        data["themeOrg"] = str(source_env["AUDITRICH_THEME_ORG"])
    return data
