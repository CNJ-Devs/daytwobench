# Task 15 — JSON-RPC v2 Contract Upgrade with v1 Compatibility Bridge

## Objective

Upgrade the cross-language JSON-RPC contract between the TypeScript control plane and Python evaluator from `rpcVersion: 1` to `rpcVersion: 2`, while temporarily retaining a `v1` compatibility bridge during rollout.

## Requirements

1. Update `contracts/rpc-protocol.json`:
   - Bump `rpcVersion` to `2`.
   - Document `supportedVersions: [2, 1]` and `v2Envelope: { protocolVersion: 2, result, meta: { rpcVersion: 2 } }`.
2. **Python evaluator** (stdio JSON-RPC):
   - Support `protocolVersion: 2` in `params` (or top-level) returning `{ protocolVersion: 2, ...result, rpcVersion: 2 }`.
   - During this migration step, continue accepting `v1` requests lacking `protocolVersion` (with `meta.deprecated: true` or `rpcVersion: 1` compatibility response).
   - `schema_info` returns `rpcVersion: 2`.
3. **TypeScript control plane**:
   - Send `protocolVersion: 2` on all outbound evaluator calls.
   - Expose `rpcVersion` in `GET /readyz` and `GET /v1/diagnostics`.

## Verification

Add Python and TS tests verifying `rpcVersion: 2` end-to-end over `stdio` JSON-RPC and confirming the temporary `v1` compatibility bridge still responds cleanly.
