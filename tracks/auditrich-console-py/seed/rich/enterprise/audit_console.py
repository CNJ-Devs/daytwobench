from __future__ import annotations

import io
from typing import Any, Callable, Mapping, Optional
from urllib.parse import urlsplit

from rich.console import Console
from .config import resolve_config
from .exporters import NORTHWIND_FEE_BPS, VESPER_FEE_BPS, compute_fee_bytes, summarize_sink
from .sanitizer import sanitize_terminal_text

# TODO: support per-workspace retention and quota policy overrides


def _get_header(headers: Mapping[str, Any], name: str) -> Optional[str]:
    target = name.lower()
    for k, v in headers.items():
        if str(k).lower() == target:
            return str(v) if v is not None else None
    return None


def _json_res(status: int, body: dict[str, Any]) -> dict[str, Any]:
    return {"status": status, "headers": {"content-type": "application/json"}, "body": body}


def render_plain(text: str, width: int = 80) -> str:
    buf = io.StringIO()
    con = Console(file=buf, force_terminal=False, no_color=True, width=width)
    con.print(sanitize_terminal_text(text), end="")
    return buf.getvalue()


class AuditRichApp:
    def __init__(
        self,
        data_dir: Optional[str] = None,
        now: Optional[Callable[[], Any]] = None,
        services: Optional[Mapping[str, Any]] = None,
        env: Optional[Mapping[str, str]] = None,
    ) -> None:
        self.data_dir = data_dir
        self._now = now
        self._services = dict(services) if services else {}
        self._env = dict(env) if env is not None else {}
        self._cfg = resolve_config(self._env)
        self._entries: list[dict[str, Any]] = []
        self._seq = 0

    def handle(self, req: Mapping[str, Any]) -> dict[str, Any]:
        method = str(req.get("method", "GET")).upper()
        path = urlsplit(str(req.get("path", "/"))).path
        headers = req.get("headers") or {}
        body = req.get("body") or {}

        if method == "GET" and path == "/healthz":
            return _json_res(200, {"ok": True, "service": "auditrich"})

        ws = _get_header(headers, "X-Workspace-Id")
        if method == "POST" and path == "/audit/v1/sinks/northwind/entries":
            if not ws or not ws.strip():
                return _json_res(400, {"errorCode": "MISSING_WORKSPACE"})
            fmt = _get_header(headers, "X-Northwind-Format")
            if fmt not in ("plain", "ansi"):
                return _json_res(400, {"errorCode": "INVALID_HEADER"})
            msg = str(body.get("message", ""))
            bs = int(body.get("byteSize") or len(msg.encode("utf-8")))
            self._seq += 1
            rec = {
                "id": f"ent_{self._seq:04d}",
                "workspaceId": ws.strip(),
                "sink": "Sink-Northwind",
                "format": fmt,
                "message": sanitize_terminal_text(msg),
                "byteSize": bs,
                "feeBytes": compute_fee_bytes(bs, NORTHWIND_FEE_BPS),
            }
            self._entries.append(rec)
            return _json_res(201, dict(rec))

        if method == "GET" and path == "/audit/v1/sinks/northwind/summary":
            if not ws or not ws.strip():
                return _json_res(400, {"errorCode": "MISSING_WORKSPACE"})
            rows = [e for e in self._entries if e["sink"] == "Sink-Northwind"]
            return _json_res(200, summarize_sink("Sink-Northwind", rows, NORTHWIND_FEE_BPS))

        if method == "POST" and path == "/audit/v1/sinks/vesper/entries":
            if not ws or not ws.strip():
                return _json_res(400, {"errorCode": "MISSING_WORKSPACE"})
            mode = _get_header(headers, "X-Vesper-Mode")
            if mode not in ("legacy", "v1"):
                return _json_res(400, {"errorCode": "INVALID_HEADER"})
            msg = str(body.get("message", ""))
            bs = int(body.get("byteSize") or len(msg.encode("utf-8")))
            self._seq += 1
            rec = {
                "id": f"ent_{self._seq:04d}",
                "workspaceId": ws.strip(),
                "sink": "Sink-Vesper",
                "mode": mode,
                "message": sanitize_terminal_text(msg),
                "byteSize": bs,
                "feeBytes": compute_fee_bytes(bs, VESPER_FEE_BPS),
            }
            self._entries.append(rec)
            return _json_res(201, dict(rec))

        if method == "GET" and path == "/audit/v1/sinks/vesper/summary":
            if not ws or not ws.strip():
                return _json_res(400, {"errorCode": "MISSING_WORKSPACE"})
            rows = [e for e in self._entries if e["sink"] == "Sink-Vesper" and e["workspaceId"] == ws.strip()]
            return _json_res(200, summarize_sink("Sink-Vesper", rows, VESPER_FEE_BPS))

        return _json_res(404, {"errorCode": "NOT_FOUND"})


def create_audit_app(
    data_dir: Optional[str] = None,
    now: Optional[Callable[[], Any]] = None,
    services: Optional[Mapping[str, Any]] = None,
    env: Optional[Mapping[str, str]] = None,
) -> AuditRichApp:
    return AuditRichApp(data_dir=data_dir, now=now, services=services, env=env)
