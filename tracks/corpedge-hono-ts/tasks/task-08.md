# Onboard Partner-Helios Integration

Onboard `Partner-Helios` as an additional enterprise dispatch partner.

## Requirements

- Add `POST /corp/v1/partners/helios/dispatch` and `GET /corp/v1/partners/helios/summary?period=YYYY-MM` (authenticated & tenant-scoped).
- Header `X-Helios-Tier`: `"bronze"` (default) or `"gold"`. Reject invalid values with `400 INVALID_TIER`.
- Contractual surcharge: `feeBps: 80` for native dispatches (half-up minor units).
- Reject closed periods on dispatch with `409 PERIOD_CLOSED`.
- Dispatch response (`201`): `{ id, tenantId, partner: "Partner-Helios", channel, period, amountMinor, feeMinor, origin: "native", createdAt }`.
- Summary response (`200`): `{ partner: "Partner-Helios", count, totalFeeMinor, items }`.
- Existing `Partner-Orion` and `Partner-Vanguard` routes remain intact.
