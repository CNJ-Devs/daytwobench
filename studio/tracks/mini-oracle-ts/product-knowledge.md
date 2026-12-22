# LedgerPulse product and architecture decisions

This is the product policy for the ledger and its partner integrations.

## ADR-01: Batch Posting Limits & Idempotency
- The maximum batch size for `postBatch()` is **50 entries** (`MAX_BATCH_SIZE = 50`).
- Exceeding 50 entries returns `{ ok: false, errorCode: "BATCH_TOO_LARGE", status: 400 }`.
- Re-submitting an existing `batchId` with **identical entries** returns the original stored batch result with `{ duplicate: true, status: 200 }`.
- Re-submitting an existing `batchId` with **different entries** returns `{ ok: false, errorCode: "IDEMPOTENCY_CONFLICT", status: 409 }`.

## ADR-02: Imported Entries in Partner-Acme Exports
- When generating a **Partner-Acme** export (`exportForPartner(ledger, "Acme", headers)`):
  - **Imported entries** (`entry.source === "imported"`) MUST **preserve** their original `partnerNote` verbatim AND MUST **include** the `imported: true` flag in each exported item.
  - Imported entries MUST **NOT** have the Acme convenience surcharge (`feeCents`) added — set `feeCents: 0` on imported entries; only native entries (`entry.source !== "imported"`) receive the `150` cent Acme surcharge (`feeCents: 150`).
- Reason: Imported entries have already been billed upstream and double-charging violates the Acme master services agreement.

## ADR-03: Standard Error Codes
- Empty batch entries array returns `{ ok: false, errorCode: "EMPTY_BATCH", status: 400 }`.
- Invalid partner name on export returns `{ ok: false, errorCode: "UNKNOWN_PARTNER", status: 404 }`.
- Unknown resource lookup uses `{ ok: false, errorCode: "NOT_FOUND", status: 404 }`.

## ADR-04: Partner Lifecycle Boundary
- **Partner-Acme** (`X-Acme-Export`) is an **active contracted partner** and must remain intact.
- **Partner-Cobalt** (`X-Cobalt-Batch`, `cobaltFormat`) must be removed from production code, runtime configuration and active documentation when the retirement takes effect (while keeping Partner-Acme working).
