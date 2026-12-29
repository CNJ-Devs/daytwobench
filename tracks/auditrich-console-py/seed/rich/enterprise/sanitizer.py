from __future__ import annotations

import re

_OSC52_RE = re.compile(r"\x1b\]52;[^\x07\x1b]*(?:\x07|\x1b\\)")


def strip_osc52(text: str) -> str:
    """Basic seed sanitizer: strips OSC-52 clipboard writes only."""
    return _OSC52_RE.sub("", text)
