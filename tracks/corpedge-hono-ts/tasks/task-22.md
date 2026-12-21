# Regional Quota Weight Overrides

Allow operators to weight quota consumption per deployment region (for example, higher cost multipliers in `eu-west`).

## Requirements

- Add `POST /corp/v1/quotas/weights` (authenticated & tenant-scoped) with body `{ region, weight }`.
  - `region`: non-empty string (normalized lowercase).
  - `weight`: positive integer (`400 INVALID_REQUEST` otherwise).
  - Returns `200` with `{ region, weight }`.
- Update `POST /corp/v1/quotas/consume`:
  - Accept optional `{ region? }` (defaults to the active deployment region configured via `env.CORP_REGION`, defaulting to `"us-east"`).
  - Multiply `units` by the configured regional `weight` (default `1`) before checking `limit` and incrementing `used`.
  - Include `effectiveUnits` in the `200` response alongside `{ tenantId, period, used, limit, remaining }`.
- Persist regional weights when `dataDir` is configured.
