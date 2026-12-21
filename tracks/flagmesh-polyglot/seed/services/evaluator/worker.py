"""Long-lived newline-delimited stdio JSON-RPC 2.0 evaluator worker."""

from __future__ import annotations

import json
import sys
from typing import Any

from services.evaluator.engine import evaluate_flag

RPC_VERSION = 1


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
            return {"jsonrpc": "2.0", "id": req_id, "result": {"ok": True, "rpcVersion": RPC_VERSION}}
        if method == "schema_info":
            return {
                "jsonrpc": "2.0",
                "id": req_id,
                "result": {"rpcVersion": RPC_VERSION, "operators": ["eq"]},
            }
        if method == "evaluate":
            flag = params.get("flag")
            context = params.get("context")
            if not isinstance(flag, dict) or not isinstance(context, dict):
                return {
                    "jsonrpc": "2.0",
                    "id": req_id,
                    "error": {"code": -32602, "message": "Invalid params: flag and context required"},
                }
            res = evaluate_flag(flag, context, params.get("allFlags"))
            return {"jsonrpc": "2.0", "id": req_id, "result": res}
        return {
            "jsonrpc": "2.0",
            "id": req_id,
            "error": {"code": -32601, "message": f"Method not found: {method}"},
        }
    except Exception as exc:  # pragma: no cover - defensive JSON-RPC envelope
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
