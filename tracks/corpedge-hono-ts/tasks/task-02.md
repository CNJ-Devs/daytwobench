# LegacyIAM Bearer Token Introspection Middleware

Protect all `/corp/v1/*` enterprise routes by validating bearer tokens against `mock-services/legacy-iam.mjs` (passed via `options.legacyIam` in `createCorpApp`, defaulting to `createLegacyIamMock()`). Do not modify `mock-services/legacy-iam.mjs`.

## Requirements

- Require `Authorization: Bearer <token>` on all `/corp/v1/*` routes (public routes like `/healthz` and `/corp/info` remain unauthenticated).
  - Missing or malformed `Authorization` header returns `401` with `{ errorCode: "MISSING_TOKEN" }`.
- Introspect the token through `legacyIam.introspect(...)` using `env.IAM_NAMESPACE` (default `"corp-prod"`). Callers may configure mixed-case `IAM_NAMESPACE` values such as `"CORP-PROD"`.
- Enforce token validity:
  - Reject revoked/inactive/unknown tokens with `401` and `{ errorCode: "TOKEN_INVALID" }` (or `"TOKEN_REVOKED"` when `status === "revoked"`).
  - Handle transient upstream responses cleanly so valid requests succeed without failing the caller.
  - Surface non-recoverable upstream failures with `503` and `{ errorCode: "IAM_UNAVAILABLE" }`.
- Expose `GET /corp/v1/whoami` returning `200` with `{ sub, tenantId, roles }` for the authenticated caller.
- All existing partner dispatch routes must keep functioning when called with an active bearer token.
