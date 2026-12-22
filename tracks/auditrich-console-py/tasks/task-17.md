# Nested Secret Redaction Hardening and Response Security Headers

Harden secret redaction against nested credential leaks via a public redaction endpoint and attach consistent security headers on API responses.

## Requirements

- Add `POST /audit/v1/redact` (authenticated & workspace-scoped) with body `{ payload }`:
  - Validate `payload` is a JSON object (`400 {"errorCode": "INVALID_REQUEST"}` otherwise).
  - Recursively redact sensitive keys (case-insensitive: `password`, `token`, `secret`, `authorization`, `api_key`, `apikey`) to `"[REDACTED]"` and `Bearer <token>` substrings inside string values to `"Bearer [REDACTED]"` across arbitrarily nested objects and lists, without mutating the caller's input structure.
  - Return `200` with `{ "redacted": <redacted_payload> }`.
- Attach `x-content-type-options: nosniff` and `cache-control: no-store` headers on `/audit/v1/*` and `/internal/*` responses.
- Echo incoming `X-Audit-Request-Id` on `/audit/v1/*` and `/internal/*` responses when provided (or generate a unique non-empty correlation ID when absent).
