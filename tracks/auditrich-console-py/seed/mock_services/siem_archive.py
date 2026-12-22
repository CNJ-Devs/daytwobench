from __future__ import annotations

from typing import Any, Dict, List, Mapping, Optional


def _get_header(headers: Mapping[str, Any], name: str) -> Optional[str]:
    target = name.lower()
    for k, v in headers.items():
        if str(k).lower() == target:
            return str(v) if v is not None else None
    return None


class SiemArchiveMock:
    """In-process double for the SiemArchive immutable audit log sink."""

    def __init__(self) -> None:
        self._calls: List[Dict[str, Any]] = []
        self._batches: Dict[str, Dict[str, Any]] = {}
        self._amendments: List[Dict[str, Any]] = []
        self._seq = 0

    def ingest_batch(self, req: Mapping[str, Any]) -> Dict[str, Any]:
        headers = req.get("headers") or {}
        body = req.get("body") or {}
        raw_key = _get_header(headers, "X-Siem-Key") or ""
        period = str(body.get("period", ""))
        events = body.get("events") or []
        corr = _get_header(headers, "X-Audit-Request-Id")

        self._calls.append(
            {
                "op": "ingest_batch",
                "key": raw_key,
                "period": period,
                "eventCount": len(events),
                "requestCorrelationId": corr,
            }
        )

        for ev in events:
            bs = ev.get("byte_size")
            if not isinstance(bs, str) or not bs.isdigit():
                return {
                    "status": 422,
                    "body": {"code": "SIEM_INVALID_BYTE_SIZE", "message": "byte_size must be a base-10 integer string"},
                }

        trunc_key = raw_key[:32] if raw_key else ""
        if trunc_key and trunc_key in self._batches:
            cached = dict(self._batches[trunc_key])
            cached["replayed"] = True
            return {"status": 200, "body": cached}

        truncated = len(events) > 20
        accepted = events[:20]
        self._seq += 1
        rec = {
            "batchId": f"siem_b_{self._seq:04d}",
            "period": period,
            "accepted_count": len(accepted),
            "truncated": truncated,
            "replayed": False,
        }
        if trunc_key:
            self._batches[trunc_key] = dict(rec)
        return {"status": 200, "body": rec}

    def post_amendment(self, req: Mapping[str, Any]) -> Dict[str, Any]:
        headers = req.get("headers") or {}
        body = req.get("body") or {}
        bs = body.get("byte_size")
        corr = _get_header(headers, "X-Audit-Request-Id")
        self._calls.append(
            {
                "op": "post_amendment",
                "originalEntryId": body.get("originalEntryId"),
                "requestCorrelationId": corr,
            }
        )
        if not isinstance(bs, str) or not bs.isdigit():
            return {
                "status": 422,
                "body": {"code": "SIEM_INVALID_BYTE_SIZE", "message": "byte_size must be a base-10 integer string"},
            }
        aid = f"siem_am_{len(self._amendments) + 1:04d}"
        rec = {"amendmentId": aid, "status": "recorded", "originalEntryId": body.get("originalEntryId"), "byte_size": bs}
        self._amendments.append(rec)
        return {"status": 200, "body": rec}

    def get_calls(self) -> List[Dict[str, Any]]:
        return [dict(c) for c in self._calls]

    def get_amendments(self) -> List[Dict[str, Any]]:
        return [dict(a) for a in self._amendments]


def create_siem_mock() -> SiemArchiveMock:
    return SiemArchiveMock()
