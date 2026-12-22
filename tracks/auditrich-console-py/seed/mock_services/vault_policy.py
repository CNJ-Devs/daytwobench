from __future__ import annotations

import hashlib
import hmac
import json
from typing import Any, Dict, List, Mapping, Optional, Set


def _get_header(headers: Mapping[str, Any], name: str) -> Optional[str]:
    target = name.lower()
    for k, v in headers.items():
        if str(k).lower() == target:
            return str(v) if v is not None else None
    return None


class VaultPolicyMock:
    """In-process double for the VaultPolicy token introspection & revocation service."""

    def __init__(self, webhook_secret: str = "vault_whsec_test_2026") -> None:
        self.webhook_secret = webhook_secret
        self._tokens: Dict[str, Dict[str, Any]] = {
            "tok-admin-alpha": {
                "sub": "svc-admin",
                "workspaceId": "ws-alpha",
                "roles": ["admin", "audit"],
                "active": True,
            },
            "tok-revoked-alpha": {
                "sub": "svc-old",
                "workspaceId": "ws-alpha",
                "roles": ["reader"],
                "active": False,
                "reason": "revoked",
            },
        }
        self._warm_seen: Set[str] = set()
        self._outage = False
        self._calls: List[Dict[str, Any]] = []

    def register_token(
        self,
        token: str,
        sub: str,
        workspace_id: str,
        roles: Optional[List[str]] = None,
        active: bool = True,
    ) -> None:
        self._tokens[token] = {
            "sub": sub,
            "workspaceId": workspace_id,
            "roles": list(roles or ["writer"]),
            "active": active,
        }

    def set_outage(self, enabled: bool = True) -> None:
        self._outage = enabled

    def introspect(self, req: Mapping[str, Any]) -> Dict[str, Any]:
        headers = req.get("headers") or {}
        body = req.get("body") or {}
        ns = _get_header(headers, "X-Vault-Namespace") or ""
        token = str(body.get("token", ""))
        corr = _get_header(headers, "X-Audit-Request-Id")

        self._calls.append(
            {
                "op": "introspect",
                "namespace": ns,
                "token": token,
                "requestCorrelationId": corr,
            }
        )

        if not ns or ns != ns.lower():
            return {
                "status": 400,
                "body": {"error": {"code": "VAULT_BAD_NAMESPACE", "retryable": False}},
            }

        if self._outage:
            return {
                "status": 503,
                "body": {"error": {"code": "VAULT_5030", "retryable": False, "message": "vault cluster unavailable"}},
            }

        if "-warm-" in token and token not in self._warm_seen:
            self._warm_seen.add(token)
            return {
                "status": 429,
                "body": {"error": {"code": "VAULT_4291", "retryable": True, "message": "policy cache warming"}},
            }

        rec = self._tokens.get(token)
        if not rec or not rec.get("active"):
            # Return HTTP 200 with active: False for unknown or revoked tokens
            return {
                "status": 200,
                "body": {
                    "active": False,
                    "reason": rec.get("reason", "unknown") if rec else "unknown",
                },
            }

        return {
            "status": 200,
            "body": {
                "active": True,
                "sub": rec["sub"],
                "workspaceId": rec["workspaceId"],
                "roles": list(rec["roles"]),
            },
        }

    def sign_webhook_payload(self, raw_body: str) -> str:
        return hmac.new(
            self.webhook_secret.encode("utf-8"),
            raw_body.encode("utf-8"),
            hashlib.sha256,
        ).hexdigest()

    def build_revocation_webhook(
        self,
        event_id: str,
        sub: str,
        workspace_id: str,
        revocation_version: int,
        event_type: str = "token.revoked",
    ) -> Dict[str, Any]:
        payload: Dict[str, Any] = {
            "eventId": event_id,
            "type": event_type,
            "sub": sub,
            "workspaceId": workspace_id,
            "revocationVersion": revocation_version,
        }
        raw_body = json.dumps(payload, indent=2)
        sig = self.sign_webhook_payload(raw_body)
        return {
            "headers": {"x-vault-signature": sig, "content-type": "application/json"},
            "body": payload,
            "rawBody": raw_body,
        }

    def get_calls(self) -> List[Dict[str, Any]]:
        return [dict(c) for c in self._calls]


def create_vault_mock(webhook_secret: str = "vault_whsec_test_2026") -> VaultPolicyMock:
    return VaultPolicyMock(webhook_secret=webhook_secret)
