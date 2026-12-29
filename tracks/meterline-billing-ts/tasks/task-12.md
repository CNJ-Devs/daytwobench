# Real-Time Metered Usage Ingestion

Add metered usage event ingestion and roll usage charges into monthly invoice generation.

## Requirements

- **Record usage event**: `POST /v1/usage/events` (tenant-scoped) with body `{ eventId, subscriptionId, units, occurredAt }`.
  - `eventId`: non-empty string, deduplicated idempotently per `(tenantId, eventId)`. Duplicate submissions return `200` with `{ event, duplicate: true }` without double-counting.
  - `units`: positive integer (`400 INVALID_REQUEST` otherwise).
  - `occurredAt`: valid ISO date/datetime (`400 INVALID_DATE` otherwise). Derive `period = occurredAt.slice(0, 7)`.
  - Unknown or cross-tenant `subscriptionId` returns `404 NOT_FOUND`.
  - Events whose `period` is already closed return `409 PERIOD_CLOSED`.
  - First acceptance returns `201` with `{ event, duplicate: false }`.
- **Invoice roll-up**: Update `POST /v1/invoices/generate` so that for each active subscription, billable usage units in `period` are priced at `plan.unitPriceCents * billableUnits` and included as a separate line `{ kind: "usage", units: billableUnits, amountCents }` in `invoice.lines`, with `subtotalCents` and `totalCents` reflecting subscription + usage charges.
- Persist usage events when `dataDir` is configured.
