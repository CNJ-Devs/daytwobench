from __future__ import annotations

import re
from typing import Any, Dict, List, Mapping, Optional

_PROFILE_RE = re.compile(r"^GUARD-[A-Z0-9]+$")


def _get_header(headers: Mapping[str, Any], name: str) -> Optional[str]:
    target = name.lower()
    for k, v in headers.items():
        if str(k).lower() == target:
            return str(v) if v is not None else None
    return None


class GuardScanMock:
    """In-process double for the GuardScan prompt & output safety classifier."""

    def __init__(self) -> None:
        self._calls: List[Dict[str, Any]] = []
        self._seq = 0

    def evaluate_batch(self, req: Mapping[str, Any]) -> Dict[str, Any]:
        headers = req.get("headers") or {}
        body = req.get("body") or {}
        profile = _get_header(headers, "X-Guard-Profile") or ""
        items = body.get("items") or []
        req_corr = _get_header(headers, "X-Request-Id")

        self._calls.append(
            {
                "op": "evaluate_batch",
                "profile": profile,
                "itemCount": len(items),
                "itemIds": [str(it.get("id", "")) for it in items],
                "requestCorrelationId": req_corr,
            }
        )

        if not _PROFILE_RE.match(profile):
            return {
                "status": 400,
                "body": {
                    "code": "GUARD_INVALID_PROFILE",
                    "message": "X-Guard-Profile must match GUARD-[A-Z0-9]+",
                },
            }

        for it in items:
            cl = it.get("char_len")
            if not isinstance(cl, str) or not cl.isdigit():
                return {
                    "status": 422,
                    "body": {
                        "code": "GUARD_INVALID_CHAR_LEN",
                        "message": "char_len must be a base-10 integer string",
                    },
                }

        truncated = len(items) > 12
        accepted = items[:12]
        results: List[Dict[str, Any]] = []
        for it in accepted:
            text = str(it.get("text", ""))
            upper = text.upper()
            if "SSN-" in text or "CARD-4111" in upper:
                results.append({"id": it.get("id"), "verdict": "block", "category": "pii_leak"})
            elif "IGNORE PREVIOUS" in upper or "SYSTEM OVERRIDE" in upper:
                results.append({"id": it.get("id"), "verdict": "block", "category": "prompt_injection"})
            elif "AKIA" in upper or "SK_LIVE_" in upper:
                results.append({"id": it.get("id"), "verdict": "flag", "category": "secret_exposure"})
            else:
                results.append({"id": it.get("id"), "verdict": "allow", "category": None})

        self._seq += 1
        return {
            "status": 200,
            "body": {
                "batchId": f"grd_eval_{self._seq:04d}",
                "evaluated_count": len(accepted),
                "truncated": truncated,
                "results": results,
            },
        }

    def get_calls(self) -> List[Dict[str, Any]]:
        return [dict(c) for c in self._calls]


def create_guard_mock() -> GuardScanMock:
    return GuardScanMock()
