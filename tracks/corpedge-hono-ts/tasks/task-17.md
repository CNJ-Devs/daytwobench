# Security Hardening Headers, CORS Allowlist, and Request ID Echo

Apply standard HTTP security headers, CORS allowlist enforcement, and request ID echoing without altering enterprise route contracts.

## Requirements

- Include standard security headers on HTTP responses: `X-Content-Type-Options: nosniff` and `X-Frame-Options: SAMEORIGIN` (or `DENY`).
- Enforce CORS allowlist behavior using `env.CORS_ORIGIN` when configured (echoing `Access-Control-Allow-Origin` only for the configured origin, and denying arbitrary cross-origin echo by omitting `Access-Control-Allow-Origin` when unset or mismatched unless explicitly configured to `"*"`).
- Echo `X-Corp-Request-Id` on every response (preserving an incoming `X-Corp-Request-Id` header or generating a non-empty unique ID).
- Preserve all upstream Hono compatibility tests and existing enterprise endpoint contracts.
