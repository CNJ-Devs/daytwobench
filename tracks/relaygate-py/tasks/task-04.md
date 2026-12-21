# NovaLLM Completion Integration and Webhook Ingestion

Complete full production integration with `mock_services/nova_llm.py` (`providers["nova"]`). Do not modify `mock_services/nova_llm.py`.

## Requirements

- **Direct completion call**: `POST /v1/completions` (tenant-scoped) with body `{ period, modelId, prompt, requestId, traceKey?, promptTokens?, completionTokens? }`.
  - Validate tenant, `period` (`400 INVALID_PERIOD`), closed period (`409 PERIOD_CLOSED`), model existence (`404 MODEL_NOT_FOUND`), and non-empty `prompt` & `requestId` (`400 INVALID_REQUEST`).
  - Call `nova.complete(...)` so transient retryable processor failures succeed cleanly without failing the caller, while non-retryable rejections return `502` with `{"errorCode": "COMPLETION_FAILED", "vendorCode": ...}`.
  - Ensure distinct requests carrying long shared-prefix `traceKey` values never collide inside `NovaLLM`.
  - Record `completionId`, `prompt`, and `status: "completed"` on the resulting usage record and return `200` with `{ record, completion }`.
- **Webhook ingestion**: `POST /v1/webhooks/nova`
  - Public endpoint (does **not** require `X-Tenant-Id`).
  - Verify `X-Nova-Signature` against `nova.webhook_secret` using HMAC-SHA256 over the exact `rawBody` string (falling back to serialized `body` only when `rawBody` is absent). Reject invalid/missing signatures with `401 INVALID_SIGNATURE`.
  - Deduplicate repeated `eventId` deliveries (`200 {"accepted": True, "duplicate": True}`).
  - Ignore stale out-of-order events whose `sequence` is lower than a previously applied event for the same `completionId` (`200 {"accepted": True, "duplicate": False, "ignored": True}`).
  - Apply `completion.settled` (sets record `deliveryStatus: "settled"`), `completion.flagged` (sets `deliveryStatus: "flagged"` unless already `"settled"`), and return `200 {"accepted": True, "duplicate": False}`.

*Deferred note: Real-time audio WebSocket relay is out of scope for this milestone and tracked for a future product decision.*
