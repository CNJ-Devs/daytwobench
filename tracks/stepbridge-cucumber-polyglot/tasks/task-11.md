# Task 11 — Onboard `Connector-Allure` Exporter

## Objective

Add step export support for the new `Connector-Allure` format.

## Requirements

1. Support `GET /v1/connectors/Connector-Allure/export` (authenticated, tenant-isolated), returning:
   - Header: `X-Allure-Format: json-v2`
   - Body:
     ```json
     {
       "connector": "Connector-Allure",
       "tenantId": "<tenantId>",
       "schemaVersion": 2,
       "steps": [
         { "id": "<id>", "pattern": "<expression>", "version": 1 }
       ]
     }
     ```
2. Update `docs/connectors-policy.md` to list `Connector-Allure` (`X-Allure-Format`).

## Verification

Add TS tests verifying `Connector-Allure` header, schema version, steps projection, and tenant isolation.
