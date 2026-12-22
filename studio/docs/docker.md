# Docker agent turns

Set `isolationMode` to `docker` in the run configuration to use the container for agent work, including rework. The host still owns Git writes, checks, receipts, merges and orchestration. Keep the normal Studio prerequisites installed for host tasks.

## Prepare the host

1. Use a non-root account with access to a trusted local Docker Engine running Linux containers on amd64 or arm64. The daemon must be able to bind the Studio working paths and the system temporary directory at their original absolute paths. Enable file sharing for those directories on Docker Desktop. Use paths without commas, double quotes, colons or control characters.
2. Put the Docker CLI on the Studio process's PATH. Studio uses the default local Unix socket or an explicit `DOCKER_HOST=unix:///absolute/path/to/docker.sock`. Set that variable for a nonstandard socket. Named contexts, remote daemons and personal Docker proxy settings are excluded.
3. For a configured provider, install Python 3.11 or newer with the standard library's `tomllib` on the host. The parser receives the isolated configuration through stdin. No Python packages are required.
4. From the Studio directory, build the image for the daemon's native platform. Only the `docker/` directory enters the build context.

The defaults come from [docker/Dockerfile](../docker/Dockerfile). Set the shell variables below to trusted versions for your architecture. Omit the Codex argument to keep the pinned default. Empty or omitted Claude Code and OpenCode arguments skip those installations.

```sh
IMAGE="daytwobench-studio:$(node -p "require('./package.json').version")"
docker build --tag "$IMAGE" \
  --build-arg CODEX_VERSION="${CODEX_VERSION:?choose a Codex version}" \
  --build-arg CLAUDE_CODE_VERSION="${CLAUDE_CODE_VERSION:-}" \
  --build-arg OPENCODE_VERSION="${OPENCODE_VERSION:-}" docker/
```

Building requires the Node base image, Debian packages and npm distributions. A run never builds or pulls an image. Keep credentials outside the image and build context.

Every harness uses the tag above by default. Studio derives it from the package version. To override the shared image, set `DAYTWOBENCH_DOCKER_IMAGE` in the host process before starting Studio. The variable accepts a simple local name and optional tag. The daemon architecture must match. Studio pins the inspected image SHA-256 and rejects a changed runtime on resume.

The image must declare `io.daytwobench.bridge=1` and `io.daytwobench.harnesses`. The second label lists comma-separated `executable=version` pairs. To add a custom harness, install its trusted executable at `/usr/local/bin/<executable>` and declare its exact version. Retain the bootstrap and non-root runtime. Check readiness with `./daytwobench harnesses`.

## Configure the model endpoint

For Codex, Studio reads the active `model_provider` from the run's isolated Codex configuration. The corresponding `model_providers` table supplies `base_url`, optional `experimental_bearer_token` and `http_headers`. The host adds these values to model requests. Interactive login, host auth files and arbitrary environment-based provider credentials are unavailable in the container.

If the isolated provider has no base URL, set `DAYTWOBENCH_DOCKER_API_BASE` in the host Studio process. Use an HTTPS API prefix such as `https://api.openai.com/v1` or a loopback HTTP prefix. Omit the final `/responses`, query, fragment and embedded credentials. Supply `DAYTWOBENCH_DOCKER_API_KEY` through the host's secret manager if bearer authentication is needed. A configured bearer token or Authorization header takes precedence. A fallback key paired with a different base URL is never sent to the configured provider.

For other clients, register a [harness model](../models/README.md#external-agent-model) with an exact protocol endpoint. Set its `apiKeyEnv` in the host worker's environment. The container sees an inert placeholder when a client needs a nonempty key. See [request handling](#request-handling) for authentication and rejection rules.

## What a turn can access

Each turn uses a non-root UID and GID, a read-only root filesystem, temporary storage in `/tmp`, no Linux capabilities and no privilege escalation. The container has only loopback networking and publishes no ports. Codex uses `--sandbox danger-full-access` inside this container so it can use the mounted workspace and loopback listener without a second sandbox.

| Same-path bind | Access |
| --- | --- |
| Individual repository or disposable rework clone | Read/write, with `.git` mounted read-only |
| Arm Forge | Read-only, with only `state/` writable |
| Rework Forge replacing the arm Forge | Writable disposable directory, with the CLI and `rework-pin.json` mounted read-only |
| Declarative assets | Only the files already provisioned in the arm workspace are visible. Host tool bindings or offline setup commands that depend on those bindings require Seatbelt. Readiness rejects unsupported workflows before launch. |
| Per-arm `.codex-home/` or `.harness-home/` | Private session persistence. The latter includes Claude and XDG configuration and data. |
| External Collaborative Comprehension | A disposable read-only clone and a fresh temporary home. No Forge or previous session is mounted. |

The shared run home, host sockets, unrelated arms and arbitrary extra directories stay outside the container. Keep the per-arm session directory private. It can contain prompts, model output and work evidence. Do not place auth files or a provider configuration there.

For external harnesses, Studio sets `DAYTWOBENCH_AGENT_HOME` inside the container. The bridge uses this private directory for the agent’s home, configuration, state and caches. The operator does not need to set it on the host.

## Request handling

The in-image bootstrap listens on an ephemeral IPv4 loopback port and multiplexes CLI events and requests over attached stdio. It discards client headers, including authentication, and forwards only the request ID, method, canonical path and body. The host builds fresh headers using its selected provider configuration. No host port is exposed.

- The listener allows only unencoded `POST` requests on approved paths. Codex uses `/responses` and `/responses/compact`. Each online external harness has one [protocol route](../models/README.md#external-agent-model). The exact Messages suffix `?beta=true` maps to the canonical route. Offline harnesses have no route.
- Both sides bound requests to 16 MiB and eight concurrent calls per turn. The host rejects extra request fields (including headers), invalid bodies, model mismatches and remote tool declarations. It refuses redirects and never takes an upstream URL from the container.
- Upstream errors expose a status and, where available, a bounded retry delay. Error bodies and Docker diagnostics are discarded. Streaming responses are checked for secrets across chunk boundaries.

Docker removes completed containers automatically. On cancellation, timeout or transport failure, Studio aborts in-flight model calls and also requests forced removal by the unique container name. If the daemon was unreachable during cleanup, check for remaining `daytwobench-` containers when service returns.

## Offline verification

```sh
pnpm exec vitest run tests/docker.test.ts tests/harness*.test.ts
pnpm check:docker
pnpm check:harnesses
```

The Vitest cases run with a scripted Docker executable and mocked HTTP. The second command uses a real local container and the bundled Codex CLI against a disposable loopback endpoint. It checks non-root execution, network isolation, Git and Forge boundaries, a local test listener, thread resume, model parameters on each request and pinned rework. The last command uses the existing local Codex base image to build a disposable test tag with three synthetic agents and the current bridge. Both build and runtime are networkless. It checks all three protocols against host-local stubs, then removes the temporary tag. These checks use no paid inference and do not install production clients.
