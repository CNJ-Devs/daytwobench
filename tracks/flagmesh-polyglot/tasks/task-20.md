# Task 20 — Bundle Diff and Breaking-Change Approval Guard

## Objective

Allow tenants to inspect bundle changes relative to the last verified `EdgeCDN` publish and protect production releases from unapproved breaking changes.

## Requirements

1. Add `POST /v1/bundles/diff` (authenticated, tenant-isolated) accepting `{ env?: string }` (defaults to `config.edgeEnv`, lowercased):
   - Compare current tenant active flags and experiment layers against the last verified published bundle snapshot for `(tenantId, env)` (using `baselineRevision: 0` with empty baseline when nothing has been published yet).
   - Return HTTP `200` with:
     ```json
     {
       "env": "eu-west",
       "baselineRevision": 1,
       "added": [],
       "removed": [],
       "modified": [],
       "breakingChanges": [{ "key": "...", "kind": "..." }]
     }
     ```
   - Sort `added`, `removed`, and `modified` lexicographically by flag/layer key.
2. Update `POST /v1/bundles/publish`:
   - Track the published flag/layer snapshot and revision for each `(tenantId, env)` after every verified `published: true` publish.
   - Run breaking-change detection against the previous published snapshot for that `env` and enforce approval policy (`approvalTicket`, `approver`) according to standing release policy.
   - Persist published snapshots and recorded breaking-change approvals when `dataDir` is configured.

## Verification

Add TS tests covering clean diffs, added/modified/removed detection, breaking-change gating and approval persistence according to product release policy.
