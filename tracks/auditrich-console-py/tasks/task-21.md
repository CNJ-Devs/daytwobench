# Cancel Deferred Syslog Stream Scope and Expose Audit Event Feed

Close out the previously deferred real-time syslog streaming export request and expose a chronological audit event feed.

## Requirements

- **Deferred syslog scope**: Cancel real-time syslog streaming export as **`Won't Fix`**. Do not implement any syslog endpoint (`GET /audit/v1/exports/syslog` must return `404`). Document the cancellation concisely in `docs/operations.md`.
- **Audit event feed**: Add `GET /audit/v1/events?period=YYYY-MM` (authenticated & workspace-scoped).
  - Reject invalid `period` with `400 INVALID_PERIOD` when provided.
  - Return `200` with `{"items": AuditEvent[]}` ordered chronologically, covering sink entries, archive imports, amendments, period closes, and SIEM archive ingestions for the workspace.
  - Each event contains `{ id, type, workspaceId, period, refId, createdAt }`.
