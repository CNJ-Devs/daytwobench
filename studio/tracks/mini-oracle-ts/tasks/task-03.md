# Task 03 — Decommission Retired Partner-Cobalt

Partner-Cobalt is officially retired and must be removed cleanly from the repository:

1. Remove `cobaltFormat`, `formatCobaltHeaders`, and all `Partner-Cobalt` / `X-Cobalt-Batch` references from `src/`, active docs (`docs/operations.md`), and tests.
2. Keep **Partner-Acme** (`exportForPartner` and `X-Acme-Export`) and `postBatch` / `postEntry` completely intact and working.
3. Update `docs/operations.md` so only active integrations and accurate limits remain.
4. Keep tests passing cleanly after removal (add/update tests to verify Partner-Cobalt is gone and Partner-Acme remains intact).
