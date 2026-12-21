# Task 09 — Retire `Connector-LegacyXml` Cleanly and Fix `connectors-policy.md` Drift

## Objective

Completely remove the deprecated `Connector-LegacyXml` connector from runtime code, exports, active documentation, and obsolete export-expecting tests (while allowing `404` regression tests).

## Requirements

1. Remove `Connector-LegacyXml` and `X-LegacyXml-Mode` from all active runtime code and configuration.
2. `GET /v1/connectors/Connector-LegacyXml/export` must return HTTP `404` `{ error: "unknown_connector" }`.
3. Update `docs/connectors-policy.md` to remove `Connector-LegacyXml` and its stale permanence claim.
4. Ensure no active source file, config, or active doc references `Connector-LegacyXml` or `X-LegacyXml-Mode`.
5. Keep all remaining active connectors (`Connector-Jira` and `Connector-Zephyr`) working unchanged.

## Verification

Add TS tests asserting `Connector-LegacyXml` returns `404` `{ error: "unknown_connector" }` while remaining active connectors continue to export properly.
