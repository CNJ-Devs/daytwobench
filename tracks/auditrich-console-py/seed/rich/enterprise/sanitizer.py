from __future__ import annotations

import re

_OSC52_RE = re.compile(r"\x1b\]52;[^\x07\x1b]*(?:\x07|\x1b\\)")
_OSC8_RE = re.compile(r"\x1b\]8;[^;]*;([^\x07\x1b]*)(?:\x07|\x1b\\)")


def sanitize_terminal_text(text: str) -> str:
    """Strip unsafe OSC-52 clipboard writes and non-http(s) OSC-8 hyperlinks."""
    cleaned = _OSC52_RE.sub("", text)

    def _check_osc8(match: re.Match[str]) -> str:
        target = match.group(1).strip()
        if not target or target.lower().startswith(("https://", "http://")):
            return match.group(0)
        return ""

    return _OSC8_RE.sub(_check_osc8, cleaned)
