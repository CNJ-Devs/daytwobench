# Deep Nested Secret and PII Redaction Across Payloads and Rich Renderables

Upgrade secret redaction so nested credentials and PII are scrubbed deterministically across arbitrary Python structures and compiled Rich reports/streams without mutating caller inputs.

## Requirements

- Add `engine.redact_payload(data: Mapping[str, Any]) -> dict`:
  - Reject non-mapping `data` with `ReportError("INVALID_PAYLOAD", ...)`.
  - Recursively traverse arbitrarily nested mappings, lists, and tuples without mutating the caller's input structure:
    - Replace values of sensitive keys (case-insensitive: `password`, `passwd`, `secret`, `token`, `api_key`, `apikey`, `authorization`, `private_key`, `dsn`, `cookie`) with `"[REDACTED]"` and increment `redactedFieldCount`.
    - Scrub inline secrets and PII inside string values (and increment `redactedPatternCount` for each replacement):
      - `Bearer <token>` → `Bearer [REDACTED]`
      - API tokens matching `sk-[A-Za-z0-9_-]{8,}`, `ghp_[A-Za-z0-9]{12,}`, or `AKIA[0-9A-Z]{16}` → `[REDACTED_TOKEN]`
      - Email addresses (`local@domain.tld`) → `[REDACTED_EMAIL]`
      - URL embedded credentials (`scheme://user:pass@host`) → `scheme://[REDACTED]@host`
    - Preserve non-sensitive primitives (`int`, `float`, `bool`, `None`, non-secret strings) intact; handle `bytes` values safely without crashing.
  - Return `{"redacted": dict, "redactedFieldCount": int, "redactedPatternCount": int}`.
- Support optional `redact: bool = False` on `compile_report(spec, redact=False)`, `export_report(spec, fmt, options=None, redact=False)`, and `render_stream_window(stream_id, width=80, mode="table", redact=False)`:
  - When `redact=True`, scrub all section fields (table cells, tree labels, panel bodies, rule titles, nested JSON blocks) and stream event messages before rendering/exporting without mutating caller `spec` or buffered stream events.
