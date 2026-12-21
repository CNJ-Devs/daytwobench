# Onboard Partner-Nexus Integration

Onboard `Partner-Nexus` as a low-fee enterprise routing partner.

## Requirements

- Add `POST /corp/v1/partners/nexus/dispatch` and `GET /corp/v1/partners/nexus/summary?period=YYYY-MM` (authenticated & tenant-scoped).
- Header `X-Nexus-Profile`: `"core"` (default) or `"custom"`. Reject invalid values with `400 INVALID_PROFILE`.
- Contractual surcharge: `feeBps: 40` for native dispatches (half-up minor units).
- Reject closed periods on dispatch with `409 PERIOD_CLOSED`.
- Dispatch response (`201`): `{ id, tenantId, partner: "Partner-Nexus", channel, period, amountMinor, feeMinor, origin: "native", createdAt }`.
- Summary response (`200`): `{ partner: "Partner-Nexus", count, totalFeeMinor, items }`.
- Existing `Partner-Orion` and `Partner-Helios` routes remain intact.
