# GuardScan Batch Moderation and Inline Safety Guardrails

Integrate RelayGate with `mock_services/guard_scan.py` (`providers["guard"]`, defaulting to `create_guard_mock()`) for both standalone batch moderation and inline gateway prompt/output guardrails. Do not modify `mock_services/guard_scan.py`.

## Requirements

- **Standalone batch moderation**: `POST /v1/guard/evaluate` (project-scoped) with body `{ items: [{ id, text }], profile? }`.
  - Validate `items` is a list of `{ id, text }` entries (`400 INVALID_REQUEST` otherwise). `profile` defaults to `"GUARD-STRICT"` and is sent as `X-Guard-Profile`.
  - Submit items to `guard.evaluate_batch(...)` ensuring **every** item is evaluated regardless of input batch size (never drop items silently).
  - Return `200` with `{ batchCount, evaluatedCount, blockedIds, flaggedIds, results }`, where `blockedIds` lists IDs with `verdict == "block"` and `flaggedIds` lists IDs with `verdict == "flag"`.
  - On invalid profile or unrecoverable scanner error, return `502 {"errorCode": "GUARD_UNAVAILABLE", "vendorCode": ...}`.
- **Inline gateway safety guardrails**:
  - Allow routing profiles (`POST /v1/routes`) and direct requests (`POST /v1/chat/completions`, `POST /v1/chat/stream`) to configure optional `safetyProfile` (e.g. `"GUARD-STRICT"`) and `safetyMode` (`"block" | "audit"`).
  - Enforce inline input and output moderation according to company safety policy (blocking unsafe inputs before calling any LLM in `"block"` mode, and attaching `safety` metadata without blocking in `"audit"` mode).
