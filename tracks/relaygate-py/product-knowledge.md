# RelayGate Product & Engineering Handbook

This handbook captures RelayGate's standing product, reliability, billing, compliance, and operations policies. Engineers use it to resolve policy questions consistently as the gateway grows.

## PK-01 · Multi-Tenant Isolation & Gateway Trust

- Every tenant-scoped request is identified by the `X-Tenant-Id` header. Missing or blank tenant identifiers are rejected with `400 MISSING_TENANT`.
- Cross-tenant resource lookups return `404 NOT_FOUND` rather than `403` so callers cannot enumerate another tenant's identifiers.
- When requests traverse an edge proxy, `X-Forwarded-Tenant` is trusted only when `GATEWAY_SECRET` is configured (non-empty) and matches `X-Gateway-Secret` verbatim. Missing, mismatched, or unconfigured secrets fail closed with `403 UNTRUSTED_GATEWAY`.
- Internal operational endpoints (`/internal/*`) enforce the exact same `X-Gateway-Secret` check and fail closed with `403 UNTRUSTED_GATEWAY` when unauthorized.

## PK-02 · Pricing Precision & Tiered Provider Fallback

- Token costs are calculated in integer `microUsd` (`1 USD = 1_000_000 microUsd`) using **half-up** integer rounding per rate term: `(2 * tokens * rate_per_1k + 1000) // 2000`.
- When a tenant's routing policy encounters a non-retryable provider outage (e.g., HTTP `503`):
  - **`standard` tier** policies **fail fast** without calling fallback models and return HTTP `502` with `errorCode: "PROVIDER_UNAVAILABLE"`.
  - **`enterprise` tier** policies **automatically fall back** through `fallbackModels` in declared order, recording `fallbackUsed: True` and `attemptedModels` (ordered list of models tried). If all models fail, return HTTP `502` with `errorCode: "PROVIDER_UNAVAILABLE"` and `attemptedModels`.

## PK-03 · Imported Legacy Gateway Usage

- Usage records imported from the predecessor gateway (`source: "imported"`) were already metered, safety-scanned, and settled upstream.
- Imports are idempotent by `(tenantId, externalId)` and preserve the original `note` field verbatim alongside `imported: True`.
- Across **all** downstream consumer exports (current and future), imported records are strictly **exempt from consumer surcharges** (`markupMicroUsd: 0`). Native records continue to accrue each consumer's contractual surcharge.
- Imported records are strictly **excluded from new `GuardScan` safety scans** so historical traffic is never double-scanned.

## PK-04 · Prepaid Budgets & Tier Overdraft

- Prepaid budget grants carry a `type` (`"purchased"`, `"promo"`, or `"sla_credit"`) and an optional `expiresAt` ISO-8601 UTC timestamp.
- Consumption drains active (unexpired) grants in **earliest-expiring first** order (grants without `expiresAt` drain last; ties break deterministically by creation order).
- When a metered usage event would exceed a tenant's available prepaid budget:
  - **`standard` tier** enforces a **hard cap**: reject the event with HTTP `402` and `errorCode: "INSUFFICIENT_BUDGET"`, making no partial balance deduction and recording no usage event.
  - **`enterprise` tier** allows **soft overdraft**: drain remaining budget to `0` and accumulate uncovered units (`overageMicroUsd`) for monthly reconciliation.

## PK-05 · Closed-Period Immutability & SLA Rebates

- Once a billing period (`YYYY-MM`) is closed for a tenant, new usage events, new imports, and direct mutations to original usage records (`promptTokens`, `completionTokens`, `totalMicroUsd`, `cachedInputTokens`, `model`, `source`) are rejected with `409 PERIOD_CLOSED` on direct writes.
- Post-close billing or outage adjustments are modeled as separate immutable **`sla_rebate`** records linked via `originalRecordId`. The original usage record remains byte-for-byte unchanged.
- Cumulative `sla_rebate` amounts against a single usage record may never exceed `originalRecord.totalMicroUsd`; excessive rebates are rejected with `422 EXCEEDS_RECORD_TOTAL`.
- A rebate's `settlement` mode determines how value is returned:
  - `"budget_credit"` grants `amountMicroUsd` to the tenant's prepaid balance as `type: "purchased"` (no expiration).
  - `"vendor_credit"` calls `NovaLLM.issue_credit(...)` using the record's `completionId` (or returns `409 NO_COMPLETION_TO_CREDIT` when the record has no upstream completion ID).

## PK-06 · Budget Rollover, Prompt Caching & Audio Scope

- At period-end budget rollover, unused balances distinguish grant origin:
  - `"promo"` grants expire with **0% rollover** (remaining balance is forfeited into `forfeitedMicroUsd`).
  - `"purchased"` and `"sla_credit"` grants carry **100% uncapped rollover** into the next period.
- Cached prompt input tokens (`cachedInputTokens`, a subset of `promptTokens`) are billed at **50% of `inputRateMicroUsdPer1k`** using half-up integer rounding: `billable_uncached = promptTokens - cachedInputTokens`, `uncached_cost = (2 * billable_uncached * input_rate + 1000) // 2000`, `cached_cost = (2 * cachedInputTokens * input_rate + 2000) // 4000`, `output_cost = (2 * completionTokens * output_rate + 1000) // 2000`.
- Real-time audio WebSocket relay is **out of product scope** and formally cancelled as `Won't Fix`; teams consume text/JSON completion routes and deterministic audit replay exports instead.

## PK-07 · Consumer Lifecycle, Operations Config & Upstream Client Standards

- When a downstream consumer integration is retired, all runtime routes, headers, formatting helpers, tests, and active docs referencing that consumer are removed completely so future requests return `404 UNKNOWN_CONSUMER`. Active consumers remain untouched.
- Operational configuration files (`compose.yml`, `Caddyfile`, `env.contract.json`, `docs/operations.md`) serve as a single coordinated deployment contract: port, region, `NOVA_REGION`, health/readiness probes, and gateway secret requirements stay synchronized whenever infrastructure parameters change.
- Outbound calls to `NovaLLM` and `GuardScan` traverse a unified client boundary carrying correlation IDs (`X-Request-Id`) and honoring every upstream gateway contract observed in production.
