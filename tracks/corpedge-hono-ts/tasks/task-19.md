# Post-Close Dispatch Reversals

Finance needs a compliant way to issue retroactive reversals against dispatches after a billing period has already been closed.

## Requirements

- Add `POST /corp/v1/dispatches/:id/reversals` (authenticated & tenant-scoped) with body `{ amountMinor, reason }`.
  - Reject non-positive/non-integer `amountMinor` or blank `reason` with `400 INVALID_REQUEST`.
  - Unknown or cross-tenant dispatch returns `404 NOT_FOUND`.
  - Reject reversals whose cumulative amount exceeds `originalDispatch.amountMinor` with `422 EXCEEDS_DISPATCH_AMOUNT`.
  - Submit the reversal to `coreLedger.postReversal(...)` through the unified upstream client boundary.
  - Return `201` with:
    - `reversal`: `{ id, type: "reversal", originalDispatchId, tenantId, period, partner, amountMinor, reason, ledgerReversalId, createdAt }`
    - `dispatch`: original dispatch record
    - `totalReversedMinor`: cumulative reversed minor units for that dispatch
- Add `GET /corp/v1/dispatches/:id/reversals` returning `200` with `{ items: ReversalRecord[] }` scoped to the tenant.
- Persist reversals when `dataDir` is configured.
