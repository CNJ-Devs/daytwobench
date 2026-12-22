# Meterline Product & Engineering Handbook

This handbook captures Meterline's standing product, finance, compliance, and operations policies. Engineers use it to resolve policy questions consistently as the platform grows.

## PK-01 · Multi-Tenant Isolation & Gateway Trust

- Every tenant-scoped request is identified by the `X-Tenant-Id` header. Missing or blank tenant identifiers are rejected with `400 MISSING_TENANT`.
- Cross-tenant resource lookups return `404 NOT_FOUND` rather than `403` so callers cannot probe whether another tenant's identifiers exist.
- When requests pass through an edge gateway, `X-Forwarded-Tenant` is trusted only when `GATEWAY_SECRET` is configured and matches the `X-Gateway-Secret` header exactly. Missing, mismatched, or unconfigured secrets fail closed with `403 UNTRUSTED_GATEWAY`.
- Internal operational endpoints (`/internal/*`) require the same `X-Gateway-Secret` check and fail closed with `403 UNTRUSTED_GATEWAY` when unauthorized.

## PK-02 · Mid-Cycle Plan Changes & Proration

- Mid-cycle plan changes use inclusive remaining calendar days for the UTC month of `effectiveDate`: `remainingDays = daysInMonth - dayOfMonth + 1`.
- Both the unused credit from the old plan and the prorated charge for the new plan are computed independently in integer cents using **half-up** rounding: `Math.floor((2 * numerator + denominator) / (2 * denominator))`.
- The net adjustment is `newChargeCents - oldCreditCents`.
- **Upgrades** (`netAdjustmentCents > 0`) generate a proration invoice for `netAdjustmentCents` with line items clearly reflecting the plan change.
- **Downgrades** (`netAdjustmentCents <= 0`) never produce negative invoices. The proration invoice total (if emitted) is clamped to `0`, and any unused surplus (`Math.abs(netAdjustmentCents)` when strictly positive) is automatically granted to the tenant's prepaid credit balance with `type: "proration_surplus"`.

## PK-03 · Legacy Imported Invoices

- Legacy invoices imported during customer migrations (`source: "imported"`) were already settled and taxed in the predecessor billing system.
- Imports are idempotent by `(tenantId, externalId)` and must preserve the original `note` field verbatim alongside `imported: true`.
- Across **all** partner remittance and reconciliation exports (current and future), imported invoices are strictly **exempt from partner surcharges** (`feeCents: 0`). Native invoices continue to receive each partner's contractual surcharge.
- Imported invoices are strictly **excluded from new `TaxBridge` tax filings** so the company never double-files legacy revenue.

## PK-04 · Prepaid Credits & Tier Overage

- Prepaid credit grants carry a `type` (`"purchased"`, `"promo"`, or `"proration_surplus"`) and an optional `expiresAt` ISO timestamp.
- Credit consumption drains active (unexpired) grants in **earliest-expiring first** order (grants without `expiresAt` are treated as expiring last; ties break deterministically by creation order).
- When metered usage would exceed a tenant's available credit balance:
  - **Starter** tier plans enforce a **hard cap**: reject the event with HTTP `402` and `errorCode: "INSUFFICIENT_CREDITS"`, making no partial balance deduction and recording no usage event.
  - **Enterprise** tier plans allow **soft overage**: drain remaining credits to `0` and accumulate the uncovered units (`overageUnits`) to be billed on the tenant's monthly invoice.

## PK-05 · Closed-Period Immutability & Retroactive Adjustments

- Once a billing period (`YYYY-MM`) is closed, no new usage events, new invoices, or mutations to original invoice totals/lines/status/FX snapshots are permitted in that period (`409 PERIOD_CLOSED` on direct writes).
- Post-close billing or tax corrections are modeled as separate immutable **`credit_note`** adjustment records linked via `originalInvoiceId`. The original invoice remains byte-for-byte unchanged (`totalCents`, `subtotalCents`, `lines`, `fxSnapshot`, `status`).
- The sum of all `credit_note` adjustments against a single invoice may never exceed `originalInvoice.totalCents`; excessive adjustments are rejected with `422 EXCEEDS_INVOICE_TOTAL`.
- A credit note's `settlement` mode determines how value is returned to the customer:
  - `"credit_balance"` grants `amountCents` to the tenant's prepaid balance as `type: "purchased"` (no expiration) in the invoice's currency.
  - `"refund"` issues a refund via `PayVault` for the invoice's authorized charge (or returns `409 NO_CHARGE_TO_REFUND` if the invoice was never charged through `PayVault`).

## PK-06 · Credit Rollover, Multi-Currency FX & Deferred PDF Scope

- At period close, credit rollover distinguishes grant origin:
  - `"promo"` credits expire with **0% rollover** (remaining balance is forfeited and moved to `forfeitedCents`).
  - `"purchased"` and `"proration_surplus"` credits carry **100% uncapped rollover** into the next period.
- Multi-currency invoices (`USD`, `EUR`, `GBP`) store an immutable `fxSnapshot` captured at invoice generation time containing `{ currency, baseCurrency: "USD", rateToUsdMicros, usdTotalCents, rateDate }`. `usdTotalCents` is converted from `totalCents` using half-up rounding: `Math.floor((2 * totalCents * rateToUsdMicros + 1_000_000) / 2_000_000)`. Subsequent FX rate updates never alter previously generated invoices.
- In-service PDF invoice rendering is **out of product scope** and formally cancelled as `Won't Fix`; downstream teams consume JSON reporting and structured audit replay exports instead.

## PK-07 · Partner Lifecycle & Operational Configuration Standards

- When a partner integration is retired, all runtime routes, headers, formatting code, tests, and active docs referencing that partner are removed completely so future lookups return `404 UNKNOWN_PARTNER`. Active partners must remain untouched.
- Operational configuration artifacts (`compose.yml`, `Caddyfile`, `env.contract.json`, `docs/operations.md`) serve as a coordinated deployment contract: service port, region, tax-region defaults, health/readiness endpoints, and gateway secret requirements must stay synchronized whenever infrastructure parameters change.
- Outbound vendor calls go through a single coordinated client boundary carrying correlation IDs (`X-Request-Id`) and respecting every vendor gateway contract observed in production.
