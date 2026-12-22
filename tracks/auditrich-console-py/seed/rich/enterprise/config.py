from __future__ import annotations

from typing import Mapping

DEFAULT_PORT = 8080
DEFAULT_REGION = "us-east"
DEFAULT_VAULT_NAMESPACE = "sec-prod"
DEFAULT_MAX_WIDTH = 80

# TODO: enforce gateway secret before trusting X-Forwarded-Workspace


def resolve_config(env: Mapping[str, str]) -> dict[str, object]:
    port_raw = str(env.get("AUDIT_PORT", DEFAULT_PORT))
    port = int(port_raw) if port_raw.isdigit() else DEFAULT_PORT
    region = str(env.get("AUDIT_REGION") or DEFAULT_REGION)
    vault_ns = str(env.get("VAULT_NAMESPACE") or DEFAULT_VAULT_NAMESPACE).lower()
    secret = str(env.get("GATEWAY_SECRET") or "")
    return {
        "port": port,
        "region": region,
        "vault_namespace": vault_ns,
        "gateway_secret": secret,
        "max_width": DEFAULT_MAX_WIDTH,
    }
