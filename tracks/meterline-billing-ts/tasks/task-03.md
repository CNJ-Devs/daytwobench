# Mid-Cycle Plan Change Proration

Customers need to switch between plans mid-month without waiting for the next billing cycle.

## Requirements

- Add `POST /v1/subscriptions/:id/change-plan` with body `{ newPlanCode, effectiveDate }` (`YYYY-MM-DD`).
  - Reject missing/invalid `effectiveDate` with `400 INVALID_DATE`.
  - Reject unknown subscription or unknown `newPlanCode` (including cross-tenant) with `404 NOT_FOUND`.
  - Reject changes targeting a closed period (`effectiveDate.slice(0, 7)`) with `409 PERIOD_CLOSED`.
  - Update the subscription's `planCode` and `planId` to the target plan.
  - Compute the prorated charge adjustment for the remainder of the UTC month (inclusive of `effectiveDate`).
  - Return `200` with:
    - `subscription`: updated subscription object
    - `period`: `YYYY-MM`
    - `oldCreditCents`: integer cents credited for unused portion of old plan
    - `newChargeCents`: integer cents charged for remaining portion of new plan
    - `netAdjustmentCents`: `newChargeCents - oldCreditCents`
    - `invoice`: generated proration invoice (`source: "native"`, `lines` describing old plan credit and new plan charge, `totalCents >= 0`)
    - `creditGrantedCents`: non-negative integer cents added to tenant prepaid balance if applicable
