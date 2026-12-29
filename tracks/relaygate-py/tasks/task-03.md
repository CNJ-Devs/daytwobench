# Structured JSON Output and Tool-Call Schema Validation

Enforce caller-provided JSON output schemas and tool-call parameter schemas on `POST /v1/chat/completions`, failing over automatically when upstream models emit malformed or truncated outputs.

## Requirements

- **Capability gating**:
  - When `responseSchema` is supplied on `POST /v1/chat/completions`, only models with the `"json_mode"` capability are eligible (`422 CAPABILITY_MISMATCH` if no candidate supports it).
  - When `tools` is supplied (`[{ name, parameters }]`), only models with the `"tools"` capability are eligible (`422 CAPABILITY_MISMATCH` if no candidate supports it).
- **Schema validation**:
  - For `responseSchema` (supporting `type: "object"`, `required`, `properties` with types `string | integer | number | boolean | array | object`, `enum`, and `additionalProperties: false`): parse the assistant's `content` as JSON and validate every constraint strictly, attaching `parsedOutput` on success.
  - For `tools`: validate every returned tool call in `message.toolCalls` references a declared tool `name` and its `arguments` satisfy that tool's `parameters` schema.
  - Never treat truncated or schema-violating upstream responses as valid structured completions regardless of HTTP status.
- **Failover & error reporting**:
  - On `fallback_chain` routes, if a model produces truncated, malformed, or schema-invalid output, automatically try the next eligible candidate model.
  - If all candidates fail validation (or on `fail_fast` / direct `modelId`), return `502` with `{"errorCode": "SCHEMA_VALIDATION_FAILED", "validationErrors": [...], "attemptedModels": [...]}`.
  - Include `schemaValidated: True` on successful validated responses.
