# Task 08 — Onboard `Connector-Zephyr` Exporter

## Objective

Add step export support for the `Connector-Zephyr` integration format.

## Requirements

1. Support `GET /v1/connectors/Connector-Zephyr/export` (authenticated, tenant-isolated), returning:
   - Header: `X-Zephyr-Feed: v1`
   - Body:
     ```json
     {
       "connector": "Connector-Zephyr",
       "tenantId": "<tenantId>",
       "cases": [
         { "caseId": "<id>", "stepPattern": "<expression>" }
       ]
     }
     ```
2. Preserve all existing active connectors unchanged and return HTTP `404` `{ error: "unknown_connector" }` for unrecognized connectors.

## Verification

Add TS tests verifying `Connector-Zephyr` header, response shape, tenant isolation, unknown-connector `404`, and existing connector compatibility.
