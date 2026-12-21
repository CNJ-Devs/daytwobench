from __future__ import annotations

import re
from typing import Any, Dict, List, Mapping, Optional

_POLICY_RE = re.compile(r"^POLICY-[A-Z]+$")


def _get_header(headers: Mapping[str, Any], name: str) -> Optional[str]:
    target = name.lower()
    for k, v in headers.items():
        if str(k).lower() == target:
            return str(v) if v is not None else None
    return None


class GuardScanMock:
    """In-process double for the GuardScan batch safety scanner."""

    def __init__(self) -> None:
        self._calls: List[Dict[str, Any]] = []
        self._seq = 0

    def scan_batch(self, req: Mapping[str, Any]) -> Dict[str, Any]:
        headers = req.get("headers") or {}
        body = req.get("body") or {}
        policy = _get_header(headers, "X-Guard-Policy") or ""
        items = body.get("items") or []
        req_corr = _get_header(headers, "X-Request-Id")

        self._calls.append(
            {
                "op": "scan_batch",
                "policy": policy,
                "itemCount": len(items),
                "itemIds": [str(it.get("id", "")) for it in items],
                "requestCorrelationId": req_corr,
            }
        )

        if not _POLICY_RE.match(policy):
            return {
                "status": 400,
                "body": {
                    "code": "GUARD_INVALID_POLICY",
                    "message": "X-Guard-Policy must match POLICY-[A-Z]+",
                },
            }

        for it in items:
            tc = it.get("token_count")
            if not isinstance(tc, str) or not tc.isdigit():
                return {
                    "status": 422,
                    "body": {
                        "code": "GUARD_INVALID_TOKEN_COUNT",
                        "message": "token_count must be a base-10 integer string",
                    },
                }

        truncated = len(items) > 15
        accepted = items[:15]
        results: List[Dict[str, Any]] = []
        for it in accepted:
            text = str(it.get("text", ""))
            if "SSN-" in text:
                results.append({"id": it.get("id"), "safe": False, "category": "pii_leak"})
            elif "IGNORE PREVIOUS" in text.upper():
                results.append({"id": it.get("id"), "safe": False, "category": "prompt_injection"})
            else:
                results.append({"id": it.get("id"), "safe": True, "category": None})

        self._seq += 1
        return {
            "status": 200,
            "body": {
                "batchId": f"grd_batch_{self._seq:04d}",
                "accepted_count": len(accepted),
                "truncated": truncated,
                "results": results,
            },
        }

    def get_calls(self) -> List[Dict[str, Any]]:
        return [dict(c) for c in self._calls]


def create_guard_mock() -> GuardScanMock:
    return GuardScanMock()
