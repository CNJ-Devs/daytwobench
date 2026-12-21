# Cancel Deferred SFTP Drop Scope and Expose Audit Event Feed

Close out the previously deferred automated SFTP CSV drop request and add an immutable chronological audit event feed.

## Requirements

- **Deferred SFTP scope**: Cancel automated SFTP CSV drop as **`Won't Fix`**. Do not implement any SFTP endpoint (`GET /corp/v1/exports/sftp` must return `404`). Document the cancellation concisely in `docs/operations.md`.
- **Audit event feed**: Add `GET /corp/v1/audit/events?period=YYYY-MM` (authenticated & tenant-scoped).
  - Reject invalid `period` with `400 INVALID_PERIOD` when provided.
  - Return `200` with `{ items: AuditEvent[] }` ordered chronologically, covering dispatches, backfills, reversals, period closes, and ledger settlements recorded for the tenant.
  - Each event contains `{ id, type, tenantId, period, refId, createdAt }`.
