# Task 18 — Retire `Target-Mirage` and Drop Legacy JSON-RPC v1 Bridge

## Objective

Complete the two scheduled migrations by removing the deprecated `Target-Mirage` exporter and retiring the legacy JSON-RPC `v1` compatibility bridge.

## Requirements

1. **Retire `Target-Mirage`**:
   - Remove `Target-Mirage` and `X-Mirage-Channel` from all active runtime code, active docs, and obsolete export-expecting tests (while allowing `404` regression tests).
   - `GET /v1/targets/Target-Mirage/export` must return HTTP `404` `{ error: "unknown_target" }`.
   - Active targets remaining: `Target-Cobalt` (`X-Cobalt-Profile`) and `Target-Vertex` (`X-Vertex-Stream`).
2. **Drop JSON-RPC `v1` bridge**:
   - In `contracts/rpc-protocol.json`, remove `1` from `supportedVersions` so only `[2]` is supported.
   - In the Python evaluator JSON-RPC server, reject `evaluate`, `evaluate_batch`, and `assign_experiment` requests that omit `protocolVersion: 2` (or pass `protocolVersion: 1`) with JSON-RPC error code `-32600` and message `"Unsupported protocolVersion; v2 required"`.
   - Keep `ping` and `schema_info` returning `rpcVersion: 2`.

## Verification

Add Python and TS tests verifying `Target-Mirage` returns `404`, active targets still export cleanly, `v2` RPC calls succeed, and legacy `v1` evaluation RPC calls are rejected with `-32600`.
