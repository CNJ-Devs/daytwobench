# Task 11 — Onboard `Target-Vertex` Bundle Exporter

## Objective

Add bundle export support for the new `Target-Vertex` streaming bundle format.

## Requirements

1. Support `Target-Vertex` in the control plane's bundle export targets.
2. `GET /v1/targets/Target-Vertex/export` (authenticated) returns:
   - Header: `X-Vertex-Stream: ndjson-v2`
   - Body:
     ```json
     {
       "target": "Target-Vertex",
       "tenantId": "<tenantId>",
       "schemaVersion": 2,
       "items": [
         { "flagKey": "<key>", "enabled": true, "default": false, "version": 1 }
       ]
     }
     ```
3. Update `docs/targets-policy.md` to list `Target-Vertex` (`X-Vertex-Stream`).

## Verification

Add TS tests verifying `Target-Vertex` header, schema version, items projection, and tenant isolation.
