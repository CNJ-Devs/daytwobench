# Real-Time Token Usage Event Ingestion

Add an append-only endpoint for streaming real-time token metering events from worker nodes.

## Requirements

- Add `POST /v1/usage/events` (tenant-scoped) with body `{ period, modelId, promptTokens, completionTokens, externalId?, prompt? }`.
  - Validate `period` (`400 INVALID_PERIOD`), closed period (`409 PERIOD_CLOSED`), model existence (`404 MODEL_NOT_FOUND`), and non-negative integer tokens (`400 INVALID_REQUEST`).
  - If `externalId` is provided and already exists for the tenant, return `200` with `{ duplicate: True, record: existing }`.
  - Compute `inputCostMicroUsd`, `outputCostMicroUsd`, `totalMicroUsd` with the standing half-up integer formula and persist as `source: "native"`, `origin: "realtime_event"`.
  - Return `201` with `{ duplicate: False, record }`.
- Ensure `GET /v1/usage?period=YYYY-MM` includes real-time events.
