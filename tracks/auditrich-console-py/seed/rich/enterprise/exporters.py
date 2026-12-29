from __future__ import annotations

import hashlib
import io
from typing import Any, Mapping, Optional

from rich.console import Console

# TODO: deprecate Legacy-VT100 after SVG/JSONL migration

SEED_EXPORTERS = ("Rich-HTML", "Legacy-VT100")


def export_html_basic(text: str, width: int = 80, inline_styles: bool = True) -> dict[str, Any]:
    buf = io.StringIO()
    con = Console(file=buf, width=width, record=True, force_terminal=False, _environ={})
    con.print(text)
    html = con.export_html(inline_styles=inline_styles)
    raw_bytes = html.encode("utf-8")
    return {
        "exporter": "Rich-HTML",
        "format": "html",
        "contentType": "text/html; charset=utf-8",
        "content": html,
        "byteLength": len(raw_bytes),
        "sha256": hashlib.sha256(raw_bytes).hexdigest(),
    }


def export_vt100_legacy(text: str, options: Optional[Mapping[str, Any]] = None) -> dict[str, Any]:
    opts = dict(options or {})
    mode = str(opts.get("vt100_esc_mode", "basic"))
    prefix = "\x1b[0m" if mode == "reset" else ""
    body = f"{prefix}{text}\n"
    raw_bytes = body.encode("utf-8")
    return {
        "exporter": "Legacy-VT100",
        "format": "vt100",
        "contentType": "text/plain; charset=utf-8",
        "content": body,
        "byteLength": len(raw_bytes),
        "sha256": hashlib.sha256(raw_bytes).hexdigest(),
    }
