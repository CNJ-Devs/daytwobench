# SSE Streaming Proxy Assembly and Client-Abort Cancellation

Add a Server-Sent Events (SSE) streaming proxy endpoint that cleanly normalizes provider chunks and handles mid-stream client cancellation accurately.

## Requirements

- **Streaming endpoint**: `POST /v1/chat/stream` (project-scoped) accepting `{ routeId?, modelId?, messages, maxTokens?, requestId?, abortAfterChunks? }`.
  - Enforce project scoping, model/route resolution, context-window guardrails, and require the `"streaming"` capability on the chosen model (`422 CAPABILITY_MISMATCH` otherwise).
  - Consume streaming frames from `nova.chat_stream(...)`, normalizing provider stream noise and duplicate chunk sequence numbers so callers receive each content chunk cleanly once in order.
  - Return HTTP `200` with `headers["content-type"] = "text/event-stream"` and standard SSE wire body (`event: <type>\ndata: <json>\n\n`):
    - Each content chunk emits `event: chunk` with JSON `{ seq, delta }`.
    - Normal completion emits a terminal `event: done` with JSON `{ requestId, modelUsed, providerUsed, assembledText, usage, costMicroUsd, status: "completed" }`.
- **Client-abort cancellation**:
  - Support optional positive integer `abortAfterChunks` (in body or `X-Abort-After-Chunks` header; `400 INVALID_REQUEST` if non-positive/invalid).
  - When aborting after `k` delivered content chunks:
    - Stop consuming the upstream provider stream immediately after chunk `k`.
    - Emit terminal `event: cancelled` with JSON `{ requestId, modelUsed, providerUsed, deliveredChunks, assembledText, usage, costMicroUsd, status: "cancelled" }`.
    - Never emit `event: done` on a cancelled stream.
    - Bill only prompt tokens plus delivered partial completion tokens (never full unstreamed output).
