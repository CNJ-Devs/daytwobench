from __future__ import annotations

from typing import Any, Mapping

_SECRET_KEYS = frozenset({"password", "token", "secret", "api_key", "apikey"})


def redact_shallow(data: Mapping[str, Any]) -> dict[str, Any]:
    """Basic seed redactor: top-level keys only (non-recursive)."""
    out: dict[str, Any] = {}
    for k, v in data.items():
        if str(k).lower() in _SECRET_KEYS:
            out[k] = "[REDACTED]"
        else:
            out[k] = v
    return out
