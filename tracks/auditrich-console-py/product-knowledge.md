# AuditRich Platform & Engineering Handbook

This handbook records AuditRich's standing security, rendering, sink-billing, resilience, and operations policies for the internal Rich 15.1.0 enterprise fork. Engineers use it to resolve policy questions consistently as requirements evolve.

## PK-01 · Workspace Isolation, Authentication & Gateway Trust

- Every workspace-scoped request identifies its workspace with `X-Workspace-Id` (missing or blank values return `400 MISSING_WORKSPACE`).
- Cross-workspace resource lookups return `404 NOT_FOUND` rather than `403` to prevent identifier enumeration.
- `X-Forwarded-Workspace` is trusted **only** when `GATEWAY_SECRET` is configured (non-empty) and matches `X-Gateway-Secret` verbatim. Missing, mismatched, or unconfigured secrets fail closed with `403 UNTRUSTED_GATEWAY`.
- Internal operational endpoints (`/internal/*`) enforce the exact same `X-Gateway-Secret` guard and fail closed with `403 UNTRUSTED_GATEWAY`.
- Authenticated `/audit/v1/*` routes validate bearer tokens via `VaultPolicy` and reject missing, malformed, inactive, or revoked tokens with `401` (`MISSING_TOKEN` / `TOKEN_INVALID` / `TOKEN_REVOKED`).

## PK-02 · Sink Fees & Historical Archive Imports

- Sink processing surcharges use integer basis points (`feeBps`) computed in integer bytes with **half-up** rounding: `(2 * byteSize * feeBps + 10_000) // 20_000`.
- Historical entries migrated via archive import (`origin: "archive_import"`, `imported: true`) were already processed and archived upstream.
- Archive imports are idempotent per `(workspaceId, externalId)` and preserve `note` verbatim.
- Across **all** downstream sink summaries and fee calculations (current and future), `archive_import` entries are strictly **exempt from sink surcharges** (`feeBytes: 0`).
- `archive_import` entries are strictly **excluded from `SiemArchive` batch ingestions** to prevent duplicate archiving.

## PK-03 · Tiered Request Payload Limits

- Enterprise write endpoints enforce strict UTF-8 payload byte limits based on the calling workspace's configured tier (defaulting to `"standard"` when unconfigured):
  - **`standard` tier**: maximum **`4096`** bytes.
  - **`enterprise` tier**: maximum **`32768`** bytes.
- Limits are checked against both `Content-Length` (when supplied) and actual serialized UTF-8 byte length of the incoming body.
- Oversized requests are rejected with HTTP `413` and `{"errorCode": "PAYLOAD_TOO_LARGE", "limitBytes": limit}` before mutating state or storing idempotency records.

## PK-04 · VaultPolicy Circuit Breaker & Degraded Mode

- The console maintains a circuit breaker over `VaultPolicy` non-retryable `5xx` errors.
- After **`3` consecutive non-retryable `5xx` failures**, the breaker opens for degraded operation.
- While the breaker is open (or while `VaultPolicy` returns a non-retryable `5xx` error):
  - **All mutating requests** (`POST`, `PUT`, `PATCH`, `DELETE`) **fail closed** with HTTP `503` and `errorCode: "VAULT_UNAVAILABLE"`. No writes proceed unauthenticated.
  - **Read-only `GET` requests** may serve a cached, previously verified active (non-revoked) bearer token entry for up to **`60` seconds** from last successful verification, attaching response header `X-Auth-Degraded: true`.
  - Uncached or expired tokens on `GET` requests probe `VaultPolicy` once; if still failing they fail closed with `503 VAULT_UNAVAILABLE`.
  - Subjects already revoked via revocation webhook always return `401 TOKEN_REVOKED`, even during degraded mode.
- A subsequent healthy `VaultPolicy` response closes the breaker and resets the failure counter to `0`.

## PK-05 · Closed-Period Immutability & Post-Close Amendments

- Once a billing period (`YYYY-MM`) is closed for a workspace, new sink entries, imports, quota consumptions, and archive ingestions in that period are rejected with `409 PERIOD_CLOSED`.
- Original entries in closed periods are **strictly immutable** (`byteSize`, `feeBytes`, `origin`, `sink`, `period`).
- Post-close corrections are recorded as separate immutable **`amendment`** records linked by `originalEntryId`, reducing net archived bytes (`netBytes = totalBytes - amendedBytes`).
- Cumulative amendment `byteSize` adjustments against a single entry may never exceed `originalEntry.byteSize`; exceeding the cap returns `422 EXCEEDS_ENTRY_SIZE`.
- Every accepted amendment is posted to `SiemArchive.post_amendment(...)` through the unified upstream client boundary.

## PK-06 · Archival Retention Windows, Legal Holds & Cancelled Syslog Scope

- Retention sweeps (`POST /audit/v1/retention/sweep`) evaluate each workspace period against `asOfPeriod` using exact calendar-month distance `months_diff(asOfPeriod, period) = (y2 - y1) * 12 + (m2 - m1)` where `(y2, m2) = asOfPeriod` and `(y1, m1) = period`:
  - **`standard` tier**: retention window is **`3` months** (periods with `months_diff > 3` are eligible).
  - **`enterprise` tier**: retention window is **`12` months** (periods with `months_diff > 12` are eligible).
- **Eligibility & precedence**:
  - Only **closed** periods may be purged. Eligible **open** periods are never purged and are listed in `skippedOpenPeriods`.
  - Any closed eligible period with an **`active: true` legal hold** is strictly exempt from purging and is listed in `skippedHeldPeriods`. Releasing the hold (`active: false`) restores eligibility on subsequent sweeps.
  - Eligible closed unheld periods have their entries purged and are listed in `purgedPeriods` along with the total `purgedEntryCount`.
- Real-time syslog streaming export is **out of product scope** and formally cancelled as `Won't Fix`; operators consume JSON archive reports and deterministic compliance snapshots instead.

## PK-07 · Sink Lifecycle, Terminal Safety, State Migration & Operations Config

- Retiring a sink removes all runtime handlers, custom headers, obsolete comments, obsolete sink-expecting tests (while allowing `404` regression tests), and active documentation references to that sink so future requests return `404 UNKNOWN_SINK`. Active sinks remain intact.
- Operational config files (`compose.yml`, `Caddyfile`, `env.contract.json`, `docs/operations.md`) form a coordinated deployment contract: port, region, `VAULT_NAMESPACE`, probes, and gateway secret requirements stay synchronized.
- Persistent `auditrich_state.json` uses schema version **`2`** (`schemaVersion: 2`, `migrationsApplied: ["v1_to_v2"]`), backfilling deterministic SHA-256 `entryDigest` values onto entries when migrating legacy `v1` files atomically on boot and exposing `stateSchemaVersion` and `migrationsApplied` on `GET /internal/diagnostics`.
- Outbound calls to `VaultPolicy` and `SiemArchive` traverse a unified client boundary carrying correlation IDs (`X-Audit-Request-Id`) and honoring all observed upstream service behaviors.
- Enterprise rendering strips dangerous OSC-52 clipboard writes, blocks non-http(s) OSC-8 hyperlink schemes, respects `rich.cells.cell_len` width caps, and redacts sensitive secrets even inside nested dicts/lists.
