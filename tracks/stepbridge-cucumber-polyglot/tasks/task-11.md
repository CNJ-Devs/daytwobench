# Task 11 — JSON-RPC v1 to v2 Cutover and Legacy Bridge Retirement

## Objective

Upgrade the cross-language `stdio` JSON-RPC protocol from `rpcVersion: 1` (`STEPBRIDGE_RPC_V1` / `LegacyRpcV1Bridge`) to `rpcVersion: 2` (`STEPBRIDGE_RPC_V2`) and cleanly retire all legacy `v1` protocol code and references.

## Requirements

1. **Protocol manifest (`contracts/rpc-protocol.json`)**:
   - Upgrade `rpcVersion` to `2`, `protocolToken` to `"STEPBRIDGE_RPC_V2"`, and `supportedVersions` to `[2]`.
2. **Python worker `stdio` JSON-RPC v2 enforcement**:
   - Return `rpcVersion: 2` and `protocolToken: "STEPBRIDGE_RPC_V2"` on `ping` and `schema_info`.
   - Require `protocolVersion: 2` on all evaluation RPC methods (`match`, `match_batch`, `generate_expressions`, and all subsequent methods), echoing `protocolVersion: 2` and `rpcVersion: 2` in every success result.
   - Reject any evaluation RPC request omitting `protocolVersion` or passing `protocolVersion: 1` with JSON-RPC error code `-32600` and message `"Unsupported protocolVersion; v2 required"`.
3. **TypeScript client cutover & clean retirement**:
   - Send `protocolVersion: 2` on all outbound evaluation worker calls and report `rpcVersion: 2` from `pingWorker()` and `getWorkerStats()`.
   - Remove `LegacyRpcV1Bridge` and `STEPBRIDGE_RPC_V1` from all active runtime source files, configs, and active documentation (including `docs/dialect-policy.md`, while allowing `-32600` regression tests).

## Verification

Add Python and TS tests verifying `STEPBRIDGE_RPC_V2` end-to-end across `ping`, `schema_info`, `match`, `match_batch`, and `generate_expressions`, confirming legacy `v1` calls fail with `-32600`, and verifying no active source or doc file still references `LegacyRpcV1Bridge` or `STEPBRIDGE_RPC_V1`.
