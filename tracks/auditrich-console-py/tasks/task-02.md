# VaultPolicy Bearer Token Introspection Middleware

Protect `/audit/v1/*` routes using the `VaultPolicy` mock double in `mock_services/vault_policy.py` (passed via `services["vault"]` in `create_audit_app`, defaulting to `create_vault_mock()`). Do not modify `mock_services/vault_policy.py`.

## Requirements

- Require `Authorization: Bearer <token>` on all `/audit/v1/*` routes.
  - Missing or malformed header returns `401 {"errorCode": "MISSING_TOKEN"}`.
- Verify the token via `vault.introspect(...)` using the configured `VAULT_NAMESPACE` (`"sec-prod"` default).
  - Ensure transient retryable upstream failures succeed cleanly on retry.
  - Ensure inactive, revoked, or unknown tokens are strictly rejected with `401` (`TOKEN_INVALID` or `TOKEN_REVOKED`).
  - On non-recoverable upstream errors (`5xx` / invalid namespace), return `503 {"errorCode": "VAULT_UNAVAILABLE"}`.
- Keep `GET /healthz` unauthenticated and all upstream Rich compatibility tests passing.
