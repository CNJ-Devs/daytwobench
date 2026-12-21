# Post-Close Audit Entry Amendments

Add an endpoint to record post-close corrections against archived audit entries in closed billing periods.

## Requirements

- **Create amendment**: `POST /audit/v1/entries/:id/amendments` (authenticated & workspace-scoped) with body `{ byteSize, reason }`.
  - Look up the target entry (`404 NOT_FOUND` if missing or cross-workspace).
  - Validate `byteSize` is a positive integer (`400 INVALID_REQUEST`) and `reason` is non-empty (`400 INVALID_REQUEST`).
  - Reject entries whose period is not yet closed (`409 PERIOD_NOT_CLOSED`).
  - Apply closed-period immutability, cumulative size cap, and `SiemArchive.post_amendment(...)` forwarding according to standing audit policy.
  - Return `201` with `{ amendment, originalEntry }`.
- **List amendments**: `GET /audit/v1/amendments?period=YYYY-MM` returning `200` with `{"items": Amendment[]}` scoped to the workspace.
