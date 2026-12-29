# Task 08 — Onboard `Target-Mirage` Bundle Exporter

## Objective

Add bundle export support for the `Target-Mirage` partner format.

## Requirements

1. Support `Target-Mirage` in the control plane's bundle export targets.
2. `GET /v1/targets/Target-Mirage/export` (authenticated) returns:
   - Header: `X-Mirage-Channel: edge-v1`
   - Body:
     ```json
     {
       "target": "Target-Mirage",
       "tenantId": "<tenantId>",
       "rules": [
         { "flagKey": "<key>", "active": true, "fallback": false }
       ]
     }
     ```
3. Preserve all existing active target exporters unchanged.

## Verification

Add TS tests verifying `Target-Mirage` header, response shape, tenant isolation, and backward compatibility with existing targets.
