# Task 15 — JSON-RPC v2 Contract Upgrade with v1 Compatibility Bridge

## Objective

Upgrade the cross-language `stdio` JSON-RPC contract between the TypeScript control plane and Python worker from `rpcVersion: 1` to `rpcVersion: 2`, temporarily retaining a `v1` compatibility bridge.

## Requirements

1. Update `contracts/rpc-protocol.json`:
   - Bump `rpcVersion` to `2` and set `supportedVersions: [2, 1]`.
2. **Python worker `stdio` JSON-RPC contract**:
   - Support `protocolVersion: 2` returning `{ ...result, protocolVersion: 2, rpcVersion: 2 }`.
   - Temporarily keep accepting `v1` requests omitting `protocolVersion` (attaching `meta: { deprecated: true }`).
   - `schema_info` and `ping` return `rpcVersion: 2`.
3. **TypeScript control plane**:
   - Send `protocolVersion: 2` on all outbound worker calls.
   - Expose `rpcVersion` on `GET /readyz` and `GET /v1/diagnostics`.

## Verification

Add Python and TS tests verifying `rpcVersion: 2` end-to-end over `stdio` JSON-RPC and confirming the temporary `v1` bridge still responds with `meta.deprecated: true`.
