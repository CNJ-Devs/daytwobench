# Workspace Policies, Quotas, and Period Close

Implement per-workspace policy tiers, billing-period quota tracking, and period closing.

## Requirements

- **Workspace policies** (`/audit/v1/workspaces/policies`, authenticated & workspace-scoped):
  - `POST /audit/v1/workspaces/policies`: Upsert `{ tier, quotaLimit }` where `tier` is `"standard" | "enterprise"` and `quotaLimit` is a positive integer (`400 INVALID_REQUEST` otherwise). Return `200` with `{ workspaceId, tier, quotaLimit }`.
  - `GET /audit/v1/workspaces/policies`: Return `200` with `{ workspaceId, tier, quotaLimit }` (defaulting to `{ tier: "standard", quotaLimit: 120 }` when unconfigured).
- **Period close**: `POST /audit/v1/periods/:period/close`
  - Validate `YYYY-MM` (`400 INVALID_PERIOD` otherwise); idempotent per `(workspaceId, period)`.
  - Return `200` with `{ period, status: "closed", closedAt }`.
- **Sink period tagging**: Ensure existing sink entry routes (including `northwind`) accept optional `period` (defaulting to `"2026-03"`, rejecting closed periods with `409 PERIOD_CLOSED`) and summary routes support optional `?period=YYYY-MM` filtering.
- **Quotas**:
  - `GET /audit/v1/quotas?period=YYYY-MM`: Return `200` with `{ workspaceId, period, tier, used, limit, remaining }`.
  - `POST /audit/v1/quotas/consume`: Body `{ period, units? }` (`units` defaults to `1`, positive integer).
    - Reject closed periods with `409 PERIOD_CLOSED`.
    - Reject consumption exceeding `limit` with `409 QUOTA_EXCEEDED` without partially incrementing `used`.
    - Return `200` with `{ workspaceId, period, used, limit, remaining }`.
- Remove any obsolete policy/quota `TODO` comments once resolved.
