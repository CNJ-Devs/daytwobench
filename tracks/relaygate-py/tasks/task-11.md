# Non-Blocking Shadow-Eval Traffic Mirroring

Allow teams to evaluate candidate models safely on live traffic by mirroring a deterministic sample of routed completions to a shadow model without impacting primary callers or project cost totals.

## Requirements

- **Shadow configuration on routing profiles** (`POST /v1/routes`):
  - Accept optional `shadowConfig: { modelId, sampleRatePct }` where `modelId` exists for the project (`404 MODEL_NOT_FOUND` otherwise) and `sampleRatePct` is an integer `0..100` (`400 INVALID_REQUEST` otherwise).
  - Return `shadowConfig` on route creation and `GET /v1/routes` responses.
- **Deterministic fault-isolated mirroring on `POST /v1/chat/completions`**:
  - Sample deterministically per `(projectId, requestId)` using `int(sha256(f"{projectId}:{requestId}").hexdigest()[:8], 16) % 100 < sampleRatePct`.
  - When selected, invoke the shadow model and record a comparison entry `{ id, projectId, requestId, routeId, primaryModel, shadowModel, primaryStatus, shadowStatus, primaryOutput, shadowOutput, primaryLatencyMs, shadowLatencyMs, matchedSchema, createdAt }` (persisted in SQLite when `data_dir` is configured).
  - **Strict isolation**:
    - Shadow failures (outages, rate limits, schema violations, or exceptions) must **never** fail, delay, or alter the primary `200` response.
    - Shadow traffic must **never** be logged as a billed primary request in `GET /v1/requests` or count against primary project spend.
- **Shadow comparison query API**:
  - `GET /v1/shadow/comparisons` (project-scoped, optional `?routeId=` filter): Return `200 {"items": ShadowComparison[]}` strictly scoped to the requesting project.
