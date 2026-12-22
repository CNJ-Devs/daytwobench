# CorpEdge Platform & Engineering Handbook

This handbook records CorpEdge's standing security, finance, partner, and operational policies for the internal Hono gateway fork. Engineers use it to resolve policy questions consistently as requirements evolve.

## PK-01 · Multi-Tenant Isolation, Authentication & Gateway Trust

- Every tenant-scoped request identifies its tenant with `X-Corp-Tenant` (missing or blank values return `400 MISSING_TENANT`).
- Cross-tenant resource lookups return `404 NOT_FOUND` rather than `403` to prevent tenant ID enumeration.
- `X-Forwarded-Corp-Tenant` is trusted **only** when `GATEWAY_SECRET` is configured (non-empty) and matches `X-Gateway-Secret` verbatim. Missing, mismatched, or unconfigured secrets fail closed with `403 UNTRUSTED_GATEWAY`.
- Internal operational endpoints (`/internal/*`) enforce the exact same `X-Gateway-Secret` guard and fail closed with `403 UNTRUSTED_GATEWAY`.
- Authenticated `/corp/v1/*` routes validate bearer tokens via `LegacyIAM` and reject missing, malformed, inactive, or revoked tokens with `401` (`MISSING_TOKEN` / `TOKEN_INVALID` / `TOKEN_REVOKED`).

## PK-02 · Partner Surcharges & Internal Backfill Entries

- Partner dispatch surcharges use integer basis points (`feeBps`) computed in integer minor units with **half-up** rounding: `Math.floor((2 * amountMinor * feeBps + 10_000) / 20_000)`.
- Historical records imported via internal backfill (`origin: "internal_backfill"`, `backfill: true`) were already reconciled and settled upstream.
- Backfill imports are idempotent per `(tenantId, externalId)` and preserve `note` verbatim.
- Across **all** partner summaries and fee calculations (current and future), `internal_backfill` records are strictly **exempt from partner surcharges** (`feeMinor: 0`).
- `internal_backfill` records are strictly **excluded from `CoreLedger` settlement postings** to prevent double-posting legacy transactions.

## PK-03 · Tiered Request Body Limits

- Enterprise write endpoints enforce strict payload byte limits based on the calling tenant's configured policy tier (defaulting to `"standard"` when no policy exists):
  - **`standard` tier**: maximum **`4096`** bytes.
  - **`enterprise` tier**: maximum **`32768`** bytes.
- Limits are evaluated against both `Content-Length` (when provided) and actual UTF-8 byte length of the incoming body.
- Oversized requests are rejected with HTTP `413` and `{ errorCode: "PAYLOAD_TOO_LARGE", limitBytes }` before mutating any state or recording idempotency keys.

## PK-04 · IAM Circuit Breaker & Degraded Mode

- The gateway maintains a circuit breaker over `LegacyIAM` non-retryable `5xx` errors.
- After **`3` consecutive non-retryable `5xx` failures**, the breaker opens for degraded operation.
- While the breaker is open (or while `LegacyIAM` returns a non-retryable `5xx` error):
  - **All mutating requests** (`POST`, `PUT`, `PATCH`, `DELETE`) **fail closed** with HTTP `503` and `errorCode: "IAM_UNAVAILABLE"`. No writes may proceed unauthenticated.
  - **Read-only `GET` requests** may serve a cached, previously verified active (non-revoked) bearer token entry for up to **`60` seconds** from last successful verification, attaching response header `X-Auth-Degraded: true`.
  - Uncached or expired tokens on `GET` requests probe `LegacyIAM` once; if still failing they fail closed with `503 IAM_UNAVAILABLE`.
  - Subjects already revoked via IAM webhook always return `401 TOKEN_REVOKED`, even during degraded mode.
- A subsequent healthy `LegacyIAM` response closes the breaker and resets the failure counter to `0`.

## PK-05 · Closed-Period Immutability & Post-Close Reversals

- Once a billing period (`YYYY-MM`) is closed for a tenant, new dispatches, backfills, quota consumptions, and ledger settlements in that period are rejected with `409 PERIOD_CLOSED`.
- Original dispatch records in closed periods are **strictly immutable** (`amountMinor`, `feeMinor`, `origin`, `partner`, `period`).
- Post-close financial corrections are recorded as separate immutable **`reversal`** artifacts linked by `originalDispatchId`.
- Cumulative reversal amounts against a single dispatch may never exceed `originalDispatch.amountMinor`; exceeding the cap returns `422 EXCEEDS_DISPATCH_AMOUNT`.
- Every accepted reversal is posted to `CoreLedger.postReversal(...)` through the unified upstream client boundary.

## PK-06 · Quota Carryover & Deferred SFTP Policy

- At period-end quota rollover, unused quota (`Math.max(0, limit - used)`) depends on the tenant's policy tier:
  - **`standard` tier**: **`0%`** carryover (`carryoverUnits = 0`).
  - **`enterprise` tier**: unused quota carries over up to a cap of **`25%` of the tenant's base `quotaLimit`**, rounded half-up: `Math.min(unused, Math.floor((2 * quotaLimit * 25 + 100) / 200))`.
- Automated SFTP CSV drop integration is **out of product scope** and formally cancelled as `Won't Fix`; operators consume JSON settlement reports and deterministic audit snapshots instead.

## PK-07 · Partner Lifecycle, Regional Routing & Operations Config

- Retiring a partner removes all runtime handlers, custom headers, tests, and active documentation references to that partner so requests return `404 UNKNOWN_PARTNER`. Active partners remain intact.
- Operational config files (`compose.yml`, `Caddyfile`, `env.contract.json`, `docs/operations.md`) form a single coordinated deployment contract: port, region, IAM namespace, probes, and gateway secret requirements stay synchronized.
- Outbound calls to `LegacyIAM` and `CoreLedger` traverse a unified client boundary carrying correlation IDs (`X-Corp-Request-Id`) and honoring all observed upstream gateway behaviors.
