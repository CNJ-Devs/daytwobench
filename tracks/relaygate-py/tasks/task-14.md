# Retire Legacy Nova v1 Compatibility Protocol Cleanly

All client SDKs have migrated to v2 JSON completions and `VertexRelay`. Decommission the temporary legacy Nova v1 compatibility bridge completely.

## Requirements

- Replace `POST /v1/legacy/completions` with a permanent retirement response returning `410` with `{"errorCode": "PROTOCOL_RETIRED"}` regardless of request headers.
- Remove all active production code, routing branches, headers, helper logic, obsolete legacy-expecting tests (while allowing `410` retirement regression tests), and active docs referencing the retired protocol tokens (`X-Relay-Legacy-V1`, `nova-v1-compat`, `X-Nova-Legacy-Protocol`, `legacy_v1_generate`). Do not modify locked files under `mock_services/`.
- Keep active v2 protocols (`X-Nova-Protocol: v2-json` and `X-Vertex-Api: v2` for `vertex`) intact and passing.
