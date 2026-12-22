# Agent harnesses

A harness runs the coding agent. A [model](../models/README.md) selects the model and protocol. A [workflow](../workflows/README.md) supplies portable instructions and assets. These are independent choices. Studio owns the outer conversation, isolated workspaces, verification and Git writes.

## Choose a runtime

| ID | Command | Wire protocol | Isolation |
| --- | --- | --- | --- |
| `codex-cli` | `codex` | Responses, including an approved HTTP bridge | Seatbelt or Docker |
| `claude-code` | `claude` | Anthropic Messages | Docker |
| `opencode` | `opencode` | OpenAI Chat Completions | Docker |
| Custom ID | Dedicated CLI | Messages, Chat Completions, Responses or offline | Docker, plus macOS Seatbelt for offline CLIs |

Run `./daytwobench harnesses`. Local detection and Docker readiness are separate. A host executable can exist without reporting a version. Studio reads version numbers from a short offline `--version` probe with a disposable home. It discards all other diagnostics. Detection does not install a CLI, authenticate, contact a model or guarantee inference access. Refresh after installing a CLI or changing the local image.

Omit `harness` when launching to select `codex-cli`. Every run records its harness and pins the definition. [Claude Code](https://code.claude.com/docs/en/cli-reference) uses print mode, verbose stream JSON and a private `CLAUDE_CONFIG_DIR`. WebFetch and WebSearch are disallowed. [OpenCode](https://opencode.ai/docs/cli/) uses `run --format json` with private XDG directories and a single [provider](https://opencode.ai/docs/providers/) pointed at the in-container listener. A turn sends one prompt through stdin. Studio passes the returned session ID on subsequent turns. A changed session ID stops that task.

For a networked external CLI choose [Docker](../docs/docker.md). The CLI talks only to the loopback listener **inside** its networkless container. No external CLI receives a host API key. The host checks the request against the registered model and protocol before adding credentials. Seatbelt never opens a network exception for external clients. A local offline CLI on macOS can write to its own workspace, private agent home and authorized Forge state. Git metadata and bound tools remain read-only. A blind handoff uses a fresh, read-only repository copy without Forge access.

## Register a CLI

In Launcher, open the harness button in **Runtime** and choose **Add harness**. Copy the agent instructions, edit the example or import a JSON file. The equivalent commands are below.

```sh
./daytwobench harness-template > agent.json
# Review the executable and edit the template before continuing.
./daytwobench harness-check agent.json
./daytwobench harness-register agent.json
./daytwobench inspect harness custom-agent
```

Use the ID from your edited manifest in `inspect`. Compare the `digest` from `harness-check` with the registration receipt's `pin` and the saved record's `digest`. The check validates the declaration without executing the program. Registration writes `<data-dir>/harnesses/custom/<id>.json`. The run summary calls this fingerprint `harnessDigest`.

Use `./daytwobench harness-delete ID` only to remove a custom entry. Frozen snapshots remain available. Built-ins are read-only. The server exposes `GET /api/harnesses`, `POST /api/harnesses` and `DELETE /api/harnesses/<id>`. Writes require a local client and JSON. Use `{}` for deletion.

The following example matches the CLI template.

```json
{
  "schemaVersion": 1,
  "id": "custom-agent",
  "displayName": "Custom Agent",
  "executable": "custom-agent",
  "protocol": "openai-chat",
  "events": "normalized-jsonl",
  "args": ["run", "--json", "--model", "{{model}}"],
  "resumeArgs": ["--resume", "{{sessionId}}"],
  "providerEnv": {"baseUrl": "OPENAI_BASE_URL", "apiKey": "OPENAI_API_KEY"}
}
```

Use a unique ID and a dedicated executable on the host PATH or under `/usr/local/bin` in the image. The [harness registry](../src/core/harness-registry.ts) rejects native client names, general interpreters, shells and package managers. A trusted program must accept the prompt on stdin.

- `args` are literal. No shell expands them. Use `{{sessionId}}` only in `resumeArgs`, which Studio appends on resume. Omit host paths and file credentials.
- Online clients need a matching model, `{{model}}` and a URL supplied through `providerEnv` or `{{baseUrl}}`. A key placeholder has no authority. The model’s `apiKeyEnv` identifies the real host secret. Offline clients omit provider bindings.
- Match `events` to the client’s stdout format. Use `fields` only with `mapped-jsonl`. Paths select object fields without expressions, scripts or prototype traversal.

## Emit turn evidence

For `normalized-jsonl`, write one UTF-8 JSON object per line. A minimal session with a read and a completed answer looks like this.

```jsonl
{"type":"thread.started","thread_id":"example-1"}
{"type":"item.completed","item":{"type":"file_read","path":"src/main.ts"}}
{"type":"item.completed","item":{"type":"agent_message","text":"The check passed."}}
{"type":"turn.completed","usage":{"input_tokens":120,"cached_input_tokens":30,"output_tokens":20}}
```

Include `command_execution` with `command` and `exit_code`, `file_change` with `changes: [{path, kind}]`, `tool_call` with `name` and `context.compacted` events when available. For a mapped stream, include a final text field and a session field. Example mappings follow.

```json
{
  "events": "mapped-jsonl",
  "fields": {
    "sessionId": "conversation.id",
    "text": "answer.text",
    "inputTokens": "usage.input",
    "cachedTokens": "usage.cached",
    "outputTokens": "usage.output",
    "command": "command.text",
    "exitCode": "command.status",
    "fileRead": "read.path",
    "fileEdited": "patch.path",
    "error": "failed"
  }
}
```

Mapped usage is additive. Input includes the cached portion. Send totals once or report per-event deltas. Commands and file paths are evidence. Keep tool results, provider diagnostics and reasoning content out of those fields. Use a nonzero exit code or the declared error field for a failed turn. Studio ignores raw stderr content, records normalized events and rejects malformed streams. A missing terminal response follows the bounded transport retry policy. Use an opaque, stable session ID that passes the declaration checks.

## Reproduce a comparison

Supply `harness` in a run or suite configuration. The CLI also accepts `--harness ID` for `compat-check`, `plan`, `preflight`, `start` and `suite`. Use one harness per suite. Compare multiple suites in Evidence under **Workflow × Harness**. Studio records the declaration digest, detected version and executable or image digest. Evidence bundles include the frozen declaration. Verification checks it without starting the executable. A registry establishes agreement with a reference. It cannot authenticate an author.
