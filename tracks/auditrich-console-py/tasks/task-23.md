# Archival Retention Sweep and Legal Hold Policy

Add legal hold controls and a retention sweep endpoint so workspaces can prune expired archived audit entries while protecting held and open billing periods.

## Requirements

- **Create legal hold**: `POST /audit/v1/legal-holds` (authenticated & workspace-scoped) with body `{ period, reason, custodian }`.
  - Validate `period` (`400 INVALID_PERIOD`) and non-empty `reason` and `custodian` (`400 INVALID_REQUEST`).
  - Return `201` with `{ hold: { id, workspaceId, period, reason, custodian, active: True, createdAt } }`.
- **Release legal hold**: `DELETE /audit/v1/legal-holds/:id` (authenticated & workspace-scoped).
  - Return `404 NOT_FOUND` if missing or belonging to another workspace.
  - Mark `active: False` and return `200` with `{ hold }`.
- **Retention sweep**: `POST /audit/v1/retention/sweep` (authenticated & workspace-scoped) with body `{ asOfPeriod }`.
  - Validate `asOfPeriod` (`400 INVALID_PERIOD`).
  - Evaluate workspace periods against the workspace tier's retention window and legal-hold precedence per standing archival policy.
  - Return `200` with `{ asOfPeriod, tier, retentionMonths, purgedPeriods, purgedEntryCount, skippedHeldPeriods, skippedOpenPeriods }` (period lists sorted ascending).
- Persist legal holds and post-sweep state when `data_dir` is configured.
