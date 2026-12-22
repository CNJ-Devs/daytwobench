# Task 18 — Retire `Connector-Zephyr` and Drop Legacy JSON-RPC v1 Bridge

## Objective

Remove the deprecated `Connector-Zephyr` exporter and retire the legacy JSON-RPC `v1` compatibility bridge.

## Requirements

1. **Retire `Connector-Zephyr`**:
   - Remove `Connector-Zephyr` and `X-Zephyr-Feed` from active runtime code, configs, active docs, and obsolete export-expecting tests (while allowing `404` regression tests).
   - `GET /v1/connectors/Connector-Zephyr/export` must return HTTP `404` `{ error: "unknown_connector" }`.
   - Active connectors remaining: `Connector-Jira` (`X-Jira-Schema`) and `Connector-Allure` (`X-Allure-Format`).
2. **Drop JSON-RPC `v1` bridge**:
   - In `contracts/rpc-protocol.json`, set `supportedVersions: [2]`.
   - On the Python worker `stdio` JSON-RPC boundary, reject `match`, `match_batch`, and `generate_expressions` requests lacking `protocolVersion: 2` (whether omitted or set to `1`) with JSON-RPC error code `-32600` and message `"Unsupported protocolVersion; v2 required"`.
   - Keep `ping` and `schema_info` returning `rpcVersion: 2`.

## Verification

Add Python and TS tests verifying `Connector-Zephyr` returns `404`, active connectors export cleanly, `v2` RPC calls succeed, and legacy `v1` calls fail with `-32600` across `match`, `match_batch`, and `generate_expressions`.
