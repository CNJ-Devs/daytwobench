# Task 03 — Tenant Plans, Monthly Match Quotas, and Period Close

## Objective

Add tenant plan tiers, monthly match quota tracking, and period closing in the TypeScript control plane.

## Requirements

1. **Tenant plans**:
   - `PUT /v1/tenants/plan` with `{ tier: "starter" | "growth" | "enterprise", monthlyQuota?: number }`, returning HTTP `200` `{ tenantId, tier, monthlyQuota }`.
   - Default monthly quotas when `monthlyQuota` is omitted: `starter: 1000`, `growth: 10000`, `enterprise: 100000`.
   - `GET /v1/tenants/plan` returns `{ tenantId, tier, monthlyQuota, periodUsage, closedPeriods }`.
   - Default tier is `"starter"` (`monthlyQuota: 1000`).
2. **Quota metering & test run recording**:
   - Track match counts per tenant and period (`YYYY-MM`, resolved from `body.period` or defaulting to `"2026-05"`).
   - Return `period` and `quotaUsed` in `POST /v1/expressions/match` responses.
   - `POST /v1/runs` records a live test run `{ period, expressionId, text, matched, elapsedMs? }` with `origin: "live"` and returns HTTP `201` `{ run }`. Reject writes to closed periods with HTTP `409` `{ error: "period_closed", period }`.
3. **Period close**:
   - `POST /v1/periods/:period/close` closes `:period` for the authenticated tenant and returns HTTP `200` `{ period, closed: true, runCount, closedAt }`.
   - Closing an already-closed period returns HTTP `409` `{ error: "period_already_closed", period }`.
   - `GET /v1/periods/:period` returns `{ period, closed, runCount, totalRuns: runCount, quotaUsed }`.

## Verification

Add TS tests covering plan defaults/updates, match metering, live run recording (`201`), closing a period, and rejecting writes against a closed period (`409`).
