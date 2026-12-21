"""Long-lived newline-delimited stdio JSON-RPC 2.0 worker for StepBridge."""

from __future__ import annotations

import importlib.util
import json
import sys
from pathlib import Path
from typing import Any

_ENGINE_PATH = Path(__file__).resolve().parent / "engine.py"
_SPEC = importlib.util.spec_from_file_location("stepbridge_py_engine", _ENGINE_PATH)
assert _SPEC and _SPEC.loader
_ENGINE = importlib.util.module_from_spec(_SPEC)
_SPEC.loader.exec_module(_ENGINE)
match_expression = _ENGINE.match_expression

RPC_VERSION = 1
PROTOCOL_TOKEN = "STEPBRIDGE_RPC_V1"


def handle_request(msg: dict[str, Any]) -> dict[str, Any]:
    req_id = msg.get("id")
    if msg.get("jsonrpc") != "2.0" or not isinstance(msg.get("method"), str):
        return {
            "jsonrpc": "2.0",
            "id": req_id,
            "error": {"code": -32600, "message": "Invalid Request"},
        }

    method = msg["method"]
    params = msg.get("params") or {}

    try:
        if method == "ping":
            return {
                "jsonrpc": "2.0",
                "id": req_id,
                "result": {"ok": True, "rpcVersion": RPC_VERSION, "protocolToken": PROTOCOL_TOKEN},
            }
        if method == "schema_info":
            return {
                "jsonrpc": "2.0",
                "id": req_id,
                "result": {
                    "rpcVersion": RPC_VERSION,
                    "protocolToken": PROTOCOL_TOKEN,
                    "upstream": "cucumber-expressions@20.2.0",
                },
            }
        if method == "match":
            expr = params.get("expression")
            text = params.get("text")
            if not isinstance(expr, str) or not isinstance(text, str):
                return {
                    "jsonrpc": "2.0",
                    "id": req_id,
                    "error": {"code": -32602, "message": "Invalid params: expression and text required"},
                }
            res = match_expression(expr, text)
            return {"jsonrpc": "2.0", "id": req_id, "result": res}
        return {
            "jsonrpc": "2.0",
            "id": req_id,
            "error": {"code": -32601, "message": f"Method not found: {method}"},
        }
    except Exception as exc:
        return {
            "jsonrpc": "2.0",
            "id": req_id,
            "error": {"code": -32603, "message": str(exc)},
        }


def main() -> None:
    for line in sys.stdin:
        stripped = line.strip()
        if not stripped:
            continue
        try:
            payload = json.loads(stripped)
        except json.JSONDecodeError as exc:
            resp = {
                "jsonrpc": "2.0",
                "id": None,
                "error": {"code": -32700, "message": f"Parse error: {exc}"},
            }
        else:
            resp = handle_request(payload)
        sys.stdout.write(json.dumps(resp) + "\n")
        sys.stdout.flush()


if __name__ == "__main__":
    main()
