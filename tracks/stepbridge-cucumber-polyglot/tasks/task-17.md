# Task 17 — Nested Secret Redaction Hardening and Security Headers

## Objective

Add recursive secret redaction across diagnostics, audit logs, and webhook listings, and attach standard HTTP security headers to control-plane responses.

## Requirements

1. **Recursive secret redaction**:
   - Recursively traverse plain objects and arrays without mutating the input.
   - Redact any property whose key contains `token`, `secret`, `apiKey`, `authorization`, or `signingKey` (case-insensitive, including compound keys such as `gatewaySecret`, `webhookSecret`, or `accessToken`) to `"[REDACTED]"`.
2. Apply recursive secret redaction to `GET /v1/diagnostics`, `GET /v1/webhooks/registryhub/events`, and `POST /v1/admin/redact-preview` (authenticated, returning `{ redacted }` from `req.body` without mutating `req.body`).
3. Attach security headers on all HTTP responses from `app.request`:
   - `X-Content-Type-Options: nosniff`
   - `X-Frame-Options: DENY`
   - `Referrer-Policy: no-referrer`

## Verification

Add TS tests verifying deeply nested object/array redaction (case-insensitive compound keys, non-mutation), secret omission in `GET /v1/diagnostics` and `GET /v1/webhooks/registryhub/events`, and all 3 security headers on both `200` and `404` responses.
