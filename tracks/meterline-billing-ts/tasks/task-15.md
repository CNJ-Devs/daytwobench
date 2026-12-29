# Prepaid Credits and Hybrid Usage Billing

Add prepaid credit grants and integrate credit consumption with metered usage events.

## Requirements

- **Grant credits**: `POST /v1/credits/grant` (tenant-scoped) with body `{ amountCents, type?, expiresAt? }`.
  - `amountCents`: positive integer (`400 INVALID_REQUEST` otherwise).
  - `type`: `"purchased" | "promo" | "proration_surplus"` (default `"purchased"`).
  - `expiresAt`: optional valid ISO date/datetime string (`400 INVALID_DATE` otherwise).
  - Returns `201` with `{ grant, totalBalanceCents }`.
- **Get balance**: `GET /v1/credits/balance` (tenant-scoped) returns `200` with `{ tenantId, totalBalanceCents, grants }`, where `grants` lists unexpired grants with `remainingCents > 0` (using `options.now?.()`).
- **Hybrid usage consumption**:
  - When a tenant has an active prepaid credit ledger (at least one grant recorded), `POST /v1/usage/events` prices the event at `costCents = units * plan.unitPriceCents` and draws from the tenant's active credit balance.
  - Record `creditsUsedCents` and `overageCents` on the accepted usage event response (`event.creditsUsedCents`, `event.overageCents`).
  - Only `overageCents` from usage events is billed onto the monthly invoice `{ kind: "usage", units, amountCents }` line.
  - Tenants that have never received a credit grant continue using postpaid usage billing unchanged.
- Persist credit grants and consumption records when `dataDir` is configured.
