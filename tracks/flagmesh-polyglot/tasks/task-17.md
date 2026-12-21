# Task 17 — Nested Secret Redaction Hardening and Security Headers

## Objective

Add recursive secret redaction across diagnostics, audit logs, and bundle previews, and attach standard HTTP security headers to control-plane responses.

## Requirements

1. Implement recursive secret redaction in the control plane:
   - Recursively traverse plain objects and arrays (handling `null`, primitives, and arbitrarily nested structures without mutating input).
   - Redact any property whose key contains `token`, `secret`, `apiKey`, `authorization`, or `signingKey` (case-insensitive, e.g., `gatewaySecret`, `webhookSecret`) to `"[REDACTED]"`.
2. Apply recursive secret redaction to `GET /v1/diagnostics` (including any `config` summary, never exposing `gatewaySecret` or `webhookSecret`), `GET /v1/webhooks/edgecdn/events`, and `POST /v1/admin/redact-preview` (authenticated helper returning `{ redacted: <redacted req.body> }`).
3. Attach security headers on all HTTP responses from `app.request`:
   - `X-Content-Type-Options: nosniff`
   - `X-Frame-Options: DENY`
   - `Referrer-Policy: no-referrer`

## Verification

Add TS tests verifying deeply nested object/array redaction (case-insensitive keys, non-mutation), secret omission in `GET /v1/diagnostics`, and all 3 security headers on both `200` and `404` responses.
