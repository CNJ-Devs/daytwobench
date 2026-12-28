# Model registry

Use **Add model** to upload or paste a JSON definition. Studio registers it under `models/custom/<id>.json`. The same catalog drives the Launcher, the router and virtual PO settings, and the handoff judge. Select the agent harness first. The main role requires a model supported by that client.

## Discovery and selection

Run `pnpm bench models` to inspect the available definitions and parameter schemas. Studio queries `codex debug models --bundled` in a disposable home and combines visible entries with local registrations. When discovery is unavailable only registered entries remain. Discovery neither calls a model nor confirms account access.

The Launcher selects the first eligible entry and builds controls from `paramsSchema`. A profile’s model references do not create catalog entries. Supply `model` explicitly in `./daytwobench plan` and `start`. Use `modelParams` for a declared parameter set and `judgeModel` for a separate judge. An explicit `modelParams.reasoningEffort` takes precedence over `reasoningEffort`. See `pnpm bench run --help` for foreground options.

Runs freeze selected definitions in their `models/` directory and record SHA-256 digests in `state.json`. Replay checks those digests.

## Fields shared by all runners

The provider receives `id` on the wire. Use a distinct `displayName` for operators and choose a `runner` for the integration. In `paramsSchema`, declare scalar properties with valid defaults and `additionalProperties: false`. Studio supplies omitted defaults and rejects unknown, reserved or out-of-range values. The [model schema](../src/core/models.ts) accepts no scripts, remote references or nested parameter objects.

### Codex CLI

The CLI catalog controls which options Studio offers. Only advertised effort levels are available. A fast `serviceTier` requests priority processing and may consume extra quota. Verbosity and reasoning summaries depend on provider support. Custom CLI definitions use the same supported settings. First turns, resume and rework share the validated options.

```json
{
  "id": "my-cli-model",
  "displayName": "Local CLI model",
  "runner": "codex-cli",
  "paramsSchema": {
    "type": "object",
    "properties": {
      "reasoningEffort": { "type": "string", "enum": ["low", "medium", "high"], "default": "medium" },
      "serviceTier": { "type": "string", "enum": ["default", "fast"], "default": "default" },
      "verbosity": { "type": "string", "enum": ["low", "medium", "high"], "default": "low" },
      "reasoningSummary": { "type": "string", "enum": ["none", "auto", "concise", "detailed"], "default": "none" }
    },
    "additionalProperties": false
  }
}
```

### External agent model

Use `runner: "harness"` with a matching [agent harness](../harnesses/README.md). These models are agent-only. Keep the router, virtual PO and handoff judge on auxiliary-capable definitions. Select a separate judge when handoff is enabled.

```json
{
  "id": "example-agent",
  "displayName": "Example coding model",
  "runner": "harness",
  "harnesses": ["claude-code"],
  "protocol": "anthropic-messages",
  "endpoint": "https://provider.example.invalid/v1/messages",
  "apiKeyEnv": "EXAMPLE_PROVIDER_API_KEY",
  "paramsSchema": {
    "type": "object",
    "properties": {
      "max_tokens": {"type":"integer", "minimum":1, "maximum":8192, "default":4096}
    }
  }
}
```

Replace the example ID and destination with trusted provider values. `harnesses` is an optional list of compatible IDs. The model ID goes directly on the wire. An online definition uses an exact HTTPS endpoint, or HTTP on loopback for a host-local provider. Never include credentials, query strings, fragments, parent segments or a key in the path. Store only the credential variable name. The bridge uses the following routing table.

| Protocol | Exact API suffix | Host authentication | Token limit |
| --- | --- | --- | --- |
| `anthropic-messages` | `/v1/messages` | `x-api-key` | `max_tokens` |
| `openai-chat` | `/v1/chat/completions` | Bearer | `max_tokens` |
| `openai-responses` | `/v1/responses` | Bearer | `max_output_tokens` |
| `offline` | None | None | None |

Declare bounds for numeric options that fit the protocol. The host validates requests before applying registered defaults and selected values. Offline models omit `endpoint` and `apiKeyEnv` and use an empty properties object. These protocols do not support arbitrary request transformations.

### HTTP adapter

Use a provider you trust with the selected role’s input. A router sees a turn summary, a PO receives product knowledge and a judge receives the answer and rubric. A bridge can receive agent instructions, repository text and tool results. Check the host and credential variable shown before registration.

```json
{
  "id": "local-chat",
  "displayName": "Local structured chat",
  "runner": "http-adapter",
  "endpoint": "http://127.0.0.1:4313/chat",
  "apiKeyEnv": "STUDIO_DEMO_API_KEY",
  "bridge": false,
  "paramsSchema": {
    "type": "object",
    "properties": {
      "temperature": { "type": "number", "title": "Temperature", "minimum": 0, "maximum": 2, "default": 0.2 }
    },
    "additionalProperties": false
  },
  "preProcess": {
    "headers": { "X-Api-Key": "apiKey" },
    "body": {
      "model": "engine",
      "messages": "request.turns",
      "response_format": "request.format",
      "reasoning_effort": "request.effort",
      "temperature": "options.temperature"
    }
  },
  "postProcess": {
    "content": "result.0.text",
    "inputTokens": "count.input",
    "outputTokens": "count.output",
    "cachedTokens": "count.cached"
  }
}
```

This example describes a local service with custom field names. For a standard Chat Completions endpoint, omit both mappings. The host sends one nonstreaming JSON POST per request.

- Use a trusted HTTPS endpoint or HTTP on loopback. Credentials, query strings, fragments and redirects are forbidden.
- Supply only a variable name in `apiKeyEnv`. Set the value in the host process. Missing credentials fail the request. Use `preProcess.headers` for a supported authentication header. The default is Bearer authorization. Use `apiKey` for a raw key in a supported header. Never include literal credentials.
- Without a `preProcess.body` map the host sends canonical fields. An explicit map selects only listed inputs and requires `messages` or the joined `prompt`. A bridge needs both `messages` and `tools`. Destination paths cannot overlap.
- `postProcess` reads response fields via dot-separated paths with numeric array indices and no prototype access. Return text or valid function calls. Missing usage counts default to zero.
- Auxiliary roles need text containing the requested structured JSON. Studio rejects invalid results, credential echoes and oversized messages.

## Codex bridge

Set `bridge` to `true` only for a tool-capable endpoint. Keep `messages` and `tools` in any custom request map. Use an OpenAI-style array for tool calls, each with a unique ID, type `function` and a function name and JSON-encoded arguments. The bridge maps text, function calls and tool results between Codex Responses requests and Chat Completions. It emits Responses events for Codex after the upstream JSON arrives. Multimodal blocks and arbitrary provider-specific tools are outside this contract.

The host binds a temporary, turn-specific route to loopback and configures Codex’s `model_provider` for that turn. It checks the host, path, method, content type and model and rejects browser origins. Upstream authentication stays on the host. Cancellation and turn completion close the bridge. Run `pnpm check:bridge` to exercise real CLI turns and resume against a local stub. No provider or paid inference is involved.

## Local API

`GET /api/models` returns display metadata, capability flags and parameter schemas. The endpoint, key variable and protocol maps remain private. `POST /api/models` validates and creates a definition. `PUT /api/models/<id>` replaces a custom definition with the same ID. `DELETE /api/models/<id>` accepts an empty JSON object and removes only a custom entry. Use same-origin requests and `application/json` for writes. Local definitions and run snapshots are excluded from source archives.

## Roles and optional pricing

Codex CLI records and HTTP records with `bridge: true` can serve as agents or auxiliaries. Other HTTP records are auxiliary only. Every model referenced by the main configuration, judge, router and virtual PO must be registered and support its requested reasoning effort. Add an optional `pricing` object with three nonnegative USD prices per million tokens, `inputPer1M`, `cachedInputPer1M` and `outputPer1M`. Omit the object when the tariff is unknown. Costs use uncached input, cached input and output separately. The registry never accepts a literal credential.
