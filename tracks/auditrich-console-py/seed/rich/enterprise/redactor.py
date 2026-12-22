from __future__ import annotations

import re
from typing import Any

_SECRET_KEYS = frozenset({"password", "token", "secret", "authorization", "api_key", "apikey"})
_BEARER_RE = re.compile(r"(Bearer\s+)[A-Za-z0-9._\-]+", re.IGNORECASE)


def redact_text(value: str) -> str:
    return _BEARER_RE.sub(r"\1[REDACTED]", value)


def redact_mapping(data: dict[str, Any]) -> dict[str, Any]:
    out: dict[str, Any] = {}
    for k, v in data.items():
        if str(k).lower() in _SECRET_KEYS:
            out[k] = "[REDACTED]"
        elif isinstance(v, str):
            out[k] = redact_text(v)
        else:
            out[k] = v
    return out
