from __future__ import annotations

import hashlib
import hmac
import json
from typing import Any, Dict, List, Mapping, Optional


def _get_header(headers: Mapping[str, Any], name: str) -> Optional[str]:
    target = name.lower()
    for k, v in headers.items():
        if str(k).lower() == target:
            return str(v) if v is not None else None
    return None


class ReportArchiveMock:
    """In-process double for the immutable Rich ReportArchive artifact store."""

    def __init__(self, manifest_secret: str = "archive_manifest_sec_2026") -> None:
        self.manifest_secret = manifest_secret
        self._calls: List[Dict[str, Any]] = []
        self._bundles: Dict[str, Dict[str, Any]] = {}
        self._seq = 0
        self._outage = False

    def set_outage(self, enabled: bool = True) -> None:
        self._outage = enabled

    def upload_bundle(self, req: Mapping[str, Any]) -> Dict[str, Any]:
        headers = req.get("headers") or {}
        body = req.get("body") or {}
        raw_key = _get_header(headers, "X-Archive-Key") or ""
        corr = _get_header(headers, "X-Report-Correlation-Id")
        collection = str(body.get("collection", ""))
        artifacts = body.get("artifacts") or []

        self._calls.append(
            {
                "op": "upload_bundle",
                "key": raw_key,
                "collection": collection,
                "artifactCount": len(artifacts),
                "correlationId": corr,
            }
        )

        if self._outage:
            return {
                "status": 503,
                "body": {"code": "ARCHIVE_UNAVAILABLE", "message": "report archive offline"},
            }

        for art in artifacts:
            bc = art.get("byte_count")
            if not isinstance(bc, str) or not bc.isdigit():
                return {
                    "status": 422,
                    "body": {
                        "code": "ARCHIVE_BAD_BYTE_COUNT",
                        "message": "byte_count must be a base-10 integer string",
                    },
                }

        trunc_key = raw_key[:24] if raw_key else ""
        if trunc_key and trunc_key in self._bundles:
            cached = dict(self._bundles[trunc_key])
            cached["replayed"] = True
            return {"status": 200, "body": cached}

        truncated = len(artifacts) > 15
        accepted = artifacts[:15]
        self._seq += 1
        rec = {
            "bundleId": f"arc_bnd_{self._seq:04d}",
            "collection": collection,
            "accepted_count": len(accepted),
            "truncated": truncated,
            "replayed": False,
        }
        if trunc_key:
            self._bundles[trunc_key] = dict(rec)
        return {"status": 200, "body": rec}

    def sign_manifest(self, raw_manifest: str) -> str:
        return hmac.new(
            self.manifest_secret.encode("utf-8"),
            raw_manifest.encode("utf-8"),
            hashlib.sha256,
        ).hexdigest()

    def build_signed_manifest(
        self,
        bundle_id: str,
        collection: str,
        revision: int,
        status: str = "verified",
    ) -> Dict[str, Any]:
        payload: Dict[str, Any] = {
            "bundleId": bundle_id,
            "collection": collection,
            "revision": revision,
            "status": status,
        }
        raw_manifest = json.dumps(payload, indent=2)
        sig = self.sign_manifest(raw_manifest)
        return {
            "headers": {"x-archive-signature": sig, "content-type": "application/json"},
            "body": payload,
            "rawManifest": raw_manifest,
        }

    def get_calls(self) -> List[Dict[str, Any]]:
        return [dict(c) for c in self._calls]

    def get_bundles(self) -> List[Dict[str, Any]]:
        return [dict(b) for b in self._bundles.values()]


def create_report_archive_mock(manifest_secret: str = "archive_manifest_sec_2026") -> ReportArchiveMock:
    return ReportArchiveMock(manifest_secret=manifest_secret)
