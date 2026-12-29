# FlagMesh Product & Platform Handbook

Internal product and engineering policy reference for **FlagMesh**, the multi-tenant feature flag and experimentation platform.

## PK-01 — Tenancy, Authentication & Polyglot Architecture Boundaries

- **Tenant isolation**: Every tenant owns an isolated namespace of flags, experiments, release windows, quotas, and exposure records. Cross-tenant reads or writes must return HTTP `404` (never leak whether a resource exists in another tenant).
- **SDK key authentication**: Authenticated routes validate `Authorization: Bearer <key>` against registered tenant keys. Missing or unknown keys return HTTP `401`.
- **Polyglot ownership**:
  - The **TypeScript control plane** (`packages/control-plane`) owns HTTP routing, authentication, tenant authorization, persistence, quota enforcement, webhook signature verification, and outbound partner integrations (`EdgeCDN`, `MetricPipe`).
  - The **Python evaluator** (`services/evaluator`) owns deterministic SHA-256 bucketing, targeting rule evaluation, prerequisite resolution, and mutual-exclusion experiment layer assignment.
  - Control plane and evaluator communicate exclusively over newline-delimited **`stdio` JSON-RPC 2.0** (no TCP sockets, no local HTTP hop).
- **Contract single source of truth**: Shared protocol and schema files live under `contracts/`. Both TypeScript and Python components must agree on schema versions and deterministic outputs.

## PK-02 — Partner Boundaries & Historical Exposure Import Policy

- **Outbound publishing (`EdgeCDN`)**: Only verified bundle publications should be recorded as live. Non-published responses (even on HTTP `200`) must never advance the published bundle version. Canary pop-warming `429` responses should be retried cleanly.
- **Usage telemetry (`MetricPipe`)**: Partner batch ingestion caps each accepted batch at a fixed server-side limit; oversized submissions must be chunked safely with distinct idempotency keys rather than relying on a single oversized POST.
- **Historical exposure import policy**:
  - Bulk-imported historical exposures are tagged with `origin: "import"` and retained for reporting, audits, and snapshots.
  - Imported exposures are **excluded from external `MetricPipe` partner fee calculation** unless a record explicitly carries `billable: true` / opts in via `includeInPartnerFees: true`.
  - Historical imports **never trigger live rollout webhooks** or `EdgeCDN` bundle publishes.

## PK-03 — Tiered Batch Evaluation & Payload Limits

Batch evaluation requests (`POST /v1/evaluate/batch`) enforce tenant plan limits on both serialized payload byte length and evaluation context count:

| Plan Tier | Max Payload Size | Max Contexts per Batch |
| --- | ---: | ---: |
| `starter` | `16384` bytes (16 KB) | `25` contexts |
| `growth` | `65536` bytes (64 KB) | `100` contexts |
| `enterprise` | `262144` bytes (256 KB) | `500` contexts |

- Exceeding the payload byte limit returns HTTP `413` with `{ error: "payload_too_large", tier, limit }`.
- Exceeding the context count limit returns HTTP `413` with `{ error: "batch_limit_exceeded", tier, limit }`.
- Payload size is checked using UTF-8 byte length before forwarding batches to the Python evaluator.

## PK-04 — EdgeCDN Circuit Breaker & Evaluator-Degraded Fallback Policy

- **Circuit breaker threshold**: Track consecutive outbound `EdgeCDN` publish failures; trip the breaker to `open` after **3 consecutive failures**.
- **Read/evaluation degradation**: When the evaluator worker is unavailable or the circuit is degraded during read/evaluation calls, evaluation may fail open **only** to the flag's last-verified cached fallback variation (populated on a prior successful evaluation, not eagerly on flag creation) and must set response header `X-FlagMesh-Degraded: true` and body field `degraded: true`. If no verified fallback exists for the flag, return HTTP `503`.
- **Subprocess crash precedence**: Cached `fallbackVariation` degradation applies to explicit degraded-mode evaluation (`forceWorkerDown`), whereas real Python evaluator subprocess exits (`evaluator_restarting`) and crash-loop exhaustion (`evaluator_unavailable`) return HTTP `503` without charging tenant evaluation quota.
- **Write/publish protection**: Flag mutations and `EdgeCDN` bundle publishes **must fail closed** with HTTP `503` whenever the `EdgeCDN` circuit breaker is `open` (or the evaluator fails required validation during writes). Never silently report a mutation as published while degraded.

## PK-05 — Bundle Diff & Breaking-Change Approval Policy

- Every verified `EdgeCDN` publish records a per-`(tenantId, env)` bundle snapshot of active (non-archived) flags and experiment layers with an incrementing revision number.
- `POST /v1/bundles/diff` compares current tenant flags and experiment layers against the previous published snapshot for that `env` and classifies **breaking changes** as:
  1. `default_variation_changed`: an existing flag's `defaultVariation` changed (`JSON.stringify` differs).
  2. `prerequisite_broken`: a flag referenced in another non-archived flag's `prerequisites` that was previously enabled in the published baseline is removed, archived, or disabled (`enabled: false`).
  3. `experiment_layer_mutated`: an existing experiment layer was removed or any experiment slot range (`id`, `startSlot`, `endSlot`) changed.
- Publishing a bundle with one or more breaking changes requires both non-empty `approvalTicket` and `approver`; otherwise `POST /v1/bundles/publish` fails closed with HTTP `409` `{ error: "breaking_change_approval_required", breakingChanges }`.
- Approved breaking publishes append an approval record (`{ env, revision, approvalTicket, approver, breakingChanges, createdAt }`) and record audit event `bundle.breaking_approved`.

## PK-06 — Stale Flag Lifecycle, Prerequisite-Safe Archival & Cancelled gRPC Scope

- **Stale flag detection** (`GET /v1/flags/stale?asOfPeriod=YYYY-MM`):
  - A non-archived flag is stale when it recorded **`0` exposures** across the **`2` consecutive frozen periods** ending at `asOfPeriod` (i.e., both `prevPeriod(asOfPeriod)` and `asOfPeriod` must be frozen for the tenant; if fewer than both are frozen, `staleFlags` is empty). Each entry uses `reason: "zero_exposures_2_frozen_periods"`.
- **Prerequisite-safe archival** (`POST /v1/flags/:key/archive`):
  - Archiving fails closed with HTTP `409` `{ error: "flag_has_dependents", dependents: string[] }` when any non-archived flag lists `:key` in its `prerequisites`.
  - Archived flags are omitted from active bundle exports and rejected on `POST /v1/evaluate` and `POST /v1/evaluate/batch` with HTTP `410` `{ error: "flag_archived", flagKey }`.
- **Cancelled streaming scope**: Previously deferred gRPC streaming sync is **cancelled**. Outbound audit and change consumption is standardized on a **cursor-paginated JSON audit event feed** instead of introducing a gRPC runtime or server.

## PK-07 — Bundle Targets, Security Redaction, Operations & Parity

- **Bundle export targets**:
  - **Active**: `Target-Cobalt` (`X-Cobalt-Profile`) and `Target-Vertex` (`X-Vertex-Stream`).
  - **Retired**: `Target-Vanguard` (`X-Vanguard-Format`) and `Target-Mirage` (`X-Mirage-Channel`). Retired targets must be completely removed from active runtime code, exports, configs, and active docs.
- **Secret redaction**: Logs, diagnostics, audit events, and snapshot exports must recursively redact values under keys containing `token`, `secret`, `apiKey`, `authorization`, and `signingKey` (case-insensitive, including compound keys such as `gatewaySecret` and `webhookSecret`) to `"[REDACTED]"`.
- **Operations**: Control-plane production HTTP port standardizes on **`9210`** (replacing legacy `8080`), with `GET /healthz`, `GET /readyz`, graceful drain mode, and `eu-west` regional rollout configuration.
- **Cross-language protocol & parity**: Both TypeScript and Python evolve from JSON-RPC `v1` to `v2` (retiring legacy `v1` once callers migrate), share deterministic SHA-256 bucketing via `contracts/bucketing-spec.json` (`"{flagKey}:{salt}:{userId}"` mod `10000`) verified during `staging` → `prod` promotion, and produce byte-identical canonical JSON checksums for compliance snapshots.
