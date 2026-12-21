# Task 03 — Tenant Plans, Monthly Evaluation Quotas, and Release Window Freeze

## Objective

Add tenant plan tiers, monthly evaluation quota tracking, and release window period freezing in the TypeScript control plane.

## Requirements

1. **Tenant plans**:
   - `PUT /v1/tenants/plan` with `{ tier: "starter" | "growth" | "enterprise", monthlyQuota?: number }`.
   - Default monthly quotas when `monthlyQuota` is omitted: `starter: 1000`, `growth: 10000`, `enterprise: 100000`.
   - `GET /v1/tenants/plan` returns `{ tenantId, tier, monthlyQuota, periodUsage, frozenPeriods }`.
   - Default tier for tenants without an explicit plan is `"starter"` (`monthlyQuota: 1000`).
2. **Quota metering on evaluations**:
   - Track evaluation counts per tenant and period (`YYYY-MM`, resolved from `context.period` / `body.period` or defaulting to `"2026-04"`).
   - Return `period` and `quotaUsed` in `POST /v1/evaluate` responses alongside the evaluator result.
   - `POST /v1/exposures` records an exposure `{ period, flagKey, userId, variation, durationMs? }` (with `origin: "live"`) and returns HTTP `201`. Reject writes to frozen periods with HTTP `409` `{ error: "period_frozen", period }`.
3. **Release window freeze**:
   - `POST /v1/periods/:period/freeze` freezes the specified `YYYY-MM` period for the authenticated tenant and returns `{ period, frozen: true, exposureCount, frozenAt }`.
   - Freezing an already-frozen period returns HTTP `409` `{ error: "period_already_frozen", period }`.
   - `GET /v1/periods/:period` returns `{ period, frozen, exposureCount, totalExposures: exposureCount, quotaUsed }`.

## Verification

Add TS tests covering plan defaults and updates, evaluation metering, live exposure recording, freezing a period, and rejecting mutations against a frozen period (`409`).
