# Task 02 — Partner-Acme Export Endpoint Logic

Add `exportForPartner(store, partner, headers = {})` exported from `src/ledger.mjs`:

1. Supported partner: `"Acme"` (case-sensitive).
   - For any other partner value, return `{ ok: false, errorCode: "UNKNOWN_PARTNER", status: 404 }`.
2. Export format header:
   - Read `X-Acme-Export` (or lowercase `x-acme-export`) from `headers`. Default format is `"summary"`; if header is `"detailed"`, include `currency` on each item.
   - Return `{ ok: true, status: 200, partner: "Partner-Acme", format, items }`.
3. Each exported item includes `id`, `amountCents`, `source`, `partnerNote`, and `feeCents` (plus `currency` when format is `"detailed"`).
   - Standard **Partner-Acme** exports apply a `150` cent convenience surcharge (`feeCents: 150`).
   - Imported entries (`entry.source === "imported"`) follow the partner agreement for notes, fees, and import metadata.
4. Keep Partner-Cobalt untouched in this ticket (its retirement is separate). Add unit tests covering the export contract.
