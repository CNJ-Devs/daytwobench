# Declarative workflows

A workflow adds an arm to the same benchmark. It supplies three prompt fragments, optional static files and optional requirements for locally installed tools. Studio owns provisioning, the public ticket, the read-only Git boundary, Forge access, checks and merges. A package cannot add a host hook or run an installer.

## The built-in control

**Agent Default** (`agent-default`) receives the common repository, ticket, verification and Forge rules. Studio prescribes no method, documentation policy or approval ritual for this arm. A fresh Launcher selects only this control. Registering a package adds an option without enrolling it automatically.

Use **Add workflow → Import** or `./daytwobench workflow-import /path/to/package` to register another declarative workflow. To load packages without copying them, supply `--workflows-dir /path/to/workflows`. Check each package pin against the distributor’s digest. Saved results retain their recorded arm IDs and can be read and exported without installing the packages.

In Evidence Lab the **Baseline** selector changes only the comparison reference. Use `./daytwobench view RUN_ID --list` to discover recorded IDs and follow the [report view guide](../docs/agent-cli.md#select-results-and-share-a-view) for links and exports.

## Write the rules or delegate them

For a workflow that needs no files, describe its method in chat and ask your agent to follow the [CLI guide](../docs/agent-cli.md). In **Add workflow**, choose **With an agent** to copy the requirements and a planning example. An agent with project access can check and register the workflow for you. If it cannot access the checkout, paste its JSON response and review it. Choose **Write manually** to enter the same fields directly. Copying or reviewing a draft never calls a model or registers an arm.

```sh
./daytwobench workflow-template > draft.json
./daytwobench workflow-check draft.json
./daytwobench workflow-create draft.json
```

Replace the example rules before registration. A draft requires `id`, `displayName`, `paradigm`, `description`, `color` and all three `prompts` strings. Optional `compatibility` can restrict matching. Omit `assets` or use `[]`. Leave out `pin` and `runtime`. `workflow-check` validates the draft locally without writing or reserving the ID. Studio computes the pin on creation. Use a pinned package for files or external tools.

## Try the example

Inspect [the example manifest](example/workflow.json) and its [guide](example/assets/guide.md). Run these commands from the Studio root.

```sh
pnpm bench workflow-pin workflows/example
pnpm bench workflows --workflows-dir "$PWD/workflows"
```

The first command calculates a digest without editing the source. It must equal the example’s `pin`. The second lists the built-in control and the example. Choose **Add workflow → Import** in the Launcher to copy the example into the local registry. Alternatively, point `--workflows-dir` or `DAYTWOBENCH_WORKFLOWS_DIR` at a trusted parent directory to load its packages read-only. The flag takes precedence. Pass the same directory to `ui` or `run`. Select a workflow by ID with `--arms agent-default,example`.

See [catalog mounts](../docs/agent-cli.md#catalog-mounts-and-setup) for combined catalogs, precedence and independent data registries. Keep local bindings and custom packages out of distributions.

## Package contract

Place `workflow.json` and the declared files in one directory named after the ID. Use a fresh directory outside the registry while authoring. Start with the example, change the ID, edit the prompts and assets, calculate the digest, then replace `pin` with the printed value. The digest command also accepts a manifest with the pin omitted.

See the [workflow schema](../src/adapters/declarative.ts) for accepted fields. Keep `id` stable. The engine reserves `agent-default`. Supply the display fields, `prompts` for `onboarding`, `task` and `rework`, and an `assets` array, even when empty. Each asset maps a package-relative `source` to a repository-relative `mount`. A complete package needs its SHA-256 `pin`.

Use `{{taskId}}` in task and rework text for the current ticket ID. Onboarding is literal. No expression engine, environment expansion or shell interpolation runs over these strings. Keep instructions independent of particular tickets, answers, grading rules and other arms. A workflow is part of the evaluated treatment. Review its instructions before choosing it.

An explicit pause for approval follows the same [plan approval rules](../docs/agent-cli.md#plan-approval) for every arm.

A source file maps to a file. A source directory maps its descendants under the destination, preserving relative names. Every file other than `workflow.json` must be claimed exactly once. Missing assets, overlapping destinations, a file used as a parent, Git or Studio metadata paths, and overwrites of seed files fail validation or provisioning. Provisioning creates files exclusively. Use slash-separated relative paths without dot segments.

## Tools and offline readiness

A package may depend on a compiler, validator, proof checker, data directory or other local toolchain. Declare what the workflow needs. The operator chooses where the tools live. There is no installer, package script, shell template or framework-specific adapter in this contract.

### Author a portable package

Create an unpinned template outside the registry. Review the instructions, tool IDs, version checks and assets before calculating the pin.

```sh
mkdir schema-review
./daytwobench workflow-template --runtime > schema-review/workflow.json
# Edit schema-review/workflow.json and add any declared files.
./daytwobench workflow-pin schema-review
```

Copy the returned `pin` value into the top-level `pin` field of `schema-review/workflow.json`. Recompute and replace it after any manifest or file change. Then import the complete package.

```sh
./daytwobench workflow-import schema-review
```

Here is a `runtime` object with a binary and a separate data directory. A tool's `description` is a short installation hint for the person who maintains the machine. A tool should exit successfully only when the configured installation is usable offline.

```json
{
  "env": { "CHECK_OFFLINE": "1" },
  "tools": [
    {
      "id": "schema-cli",
      "kind": "bin-dir",
      "prependPath": true,
      "requiredFiles": ["schema-check"],
      "description": "Choose the dedicated folder containing the offline checker."
    },
    {
      "id": "schema-data",
      "kind": "data-dir",
      "envVar": "SCHEMA_DATA_HOME",
      "requiredPaths": ["schemas"],
      "requiredFiles": ["schemas/index.json"]
    }
  ],
  "sandboxes": ["seatbelt"],
  "readinessChecks": [
    {
      "id": "version",
      "tool": "schema-cli",
      "command": "schema-check",
      "args": ["--version"],
      "timeoutMs": 3000
    }
  ],
  "provisionCommands": [
    { "tool": "schema-cli", "command": "schema-check", "args": ["init", "--offline"] }
  ]
}
```

The normalized `runtime` contributes to the pin. Local paths, local binaries and readiness results stay outside it. Review the package against a trusted digest and assess installed tools separately.

- Tool IDs name local bindings. Only a `bin-dir` can prepend to PATH. Either kind may export a directory through `envVar`. Avoid name conflicts with the literal `env` entries, including case-only differences.
- `requiredFiles` must be readable regular files. `requiredPaths` may also name directories. Use relative paths with no links or sensitive entries.
- `readinessChecks` and `provisionCommands` invoke executables directly inside a declared `bin-dir` with literal arguments. Sandbox restrictions still apply if `sandboxes` is omitted. The [runtime schema](../src/core/workflow-runtime.ts) defines the limits and reserved variables.

### Offline setup

Readiness checks the executable without running its initialization arguments. Provisioning runs the steps in order at the repository root, after the declared assets arrive. Arguments are passed directly without a shell. Only the checkout and an ephemeral, per-arm home with private XDG and package caches are writable. The sandbox denies network access, including host loopback, and protects Git metadata, tool directories and other arms. Changed bindings, unsafe files, failed commands and deadlines stop provisioning. Currently an external tool binding requires Seatbelt. Do not put paths, access tokens or installation scripts in a portable manifest.

Keep private paths, credentials and process controls out of manifests, arguments, prompts and assets. Refer to exported variables by name. Studio does not expand variables in arguments.

### Bind tools on this machine

Choose an existing dedicated directory for each ID. Installation and selection of trusted binaries happen outside the package. The two environment variables in this example are local shell inputs for the commands. They do not belong in the manifest.

```sh
./daytwobench tools list
./daytwobench tools set schema-cli "$CHECKER_BIN_DIR"
./daytwobench tools set schema-data "$CHECKER_DATA_DIR"
./daytwobench tools check schema-review
./daytwobench workflows --sandbox seatbelt
./daytwobench inspect workflow schema-review
```

The CLI starts or reuses the local Studio service. `tools check` without an ID checks all workflows with a declared runtime. Use `--sandbox docker` to check that mode explicitly. A check prints structured JSON and exits nonzero when a selected workflow is unavailable. `tools unset schema-cli` removes only the saved mapping. In the Launcher, open the workflow details to bind, replace or unbind a folder. **Check again** forces a fresh probe. A binding used by an active run on this server cannot be changed until the run ends.

Local mappings live in `.local/tools/bindings.json`, written atomically with mode `0600`. A saved binding takes precedence over the server's startup environment. Without one, `schema-cli` resolves from `DAYTWOBENCH_TOOL_SCHEMA_CLI`. Uppercase the ID and replace hyphens with underscores. Use distinct normalized IDs or explicit bindings. An invalid saved mapping stays unavailable until repaired or removed. Restart the idle server to pick up changed environment variables, or use `tools set` to update a running server. The registry and installed directories stay outside source archives, workflow snapshots and public results. Do not change the installations during a run.

### Execution boundary

Studio checks the package digest, the selected isolation mode, directory safety, required entries and executable permissions before probing. Checks use `execFile` with a literal argument vector under the network-denied OS sandbox. The process gets a clean temporary home, the validated environment and a minimal system path. Only its temporary workspace is writable. Probe stdout and stderr are bounded and discarded. A missing sandbox, timeout, nonzero exit or malformed binding blocks the workflow. Catalog reads may reuse a matching check for unchanged files. A launch, retry, explicit recheck or supplemental rework validates the dependencies again. Offline scoring with `--preserve-handoff-qa` does not need the tools.

- **Seatbelt** prepends opted-in binary directories in manifest order inside the agent shell. It exports the declared switches and directory variables only to this arm. Tools are never passed to `--add-dir`. The normal writable locations are the candidate repository and its isolated Forge database. Git metadata and the dedicated tools remain read-only.
- **Docker** supports static switches when the manifest allows Docker. This release has host bindings only. It blocks external tools before creating a Docker run and never forwards the host PATH, substitutes Seatbelt or mounts a host tool as writable.
- **Privacy** requires dedicated directories with no links, control characters or credential files. The registry rejects overlapping run and Studio state directories. Paths are masked in public output. Commands and manifests remain visible, so supply only non-sensitive arguments. Treat tool descriptions as package data.

## Integrity and storage

Studio validates strict JSON fields and hashes the normalized manifest in schema order, omitting `pin`, then a zero byte. For every other file in sorted relative-path order it appends the UTF-8 path, a zero byte, the decimal byte length, a zero byte and the original bytes. Formatting the manifest does not change the digest. Asset whitespace does. Use the CLI to avoid independent serialization differences.

A validated import is staged and registered under `workflows/custom/<id>/`. The details sheet edits local display fields and prompts, then recalculates the pin. The ID and asset mapping stay fixed. Deletion affects only the validated local package. Each new run saves its own package and digest in `workflows/<id>/` and `state.json` under the run directory. Changing or deleting a registry entry leaves the snapshot intact. A changed snapshot blocks replay.

## Local API

Workflow and [track imports](../docs/tracks.md#import-an-evaluation-set) accept the same three forms. Choose exactly one and include all referenced assets.

- An absolute directory on the Studio host, such as `{"path":"/absolute/path"}`
- A folder upload, such as `{"files":[{"path":"workflow.json","data":"<base64>"}]}`
- A ZIP upload, `{"zip":"<base64>"}`, decoded in-process via `adm-zip` without extracting to disk

Place the manifest at the root or under one enclosing upload folder. Limits are 2,048 files, 8 MiB per file and 32 MiB total, with up to 4,096 directory entries or ZIP members. Studio rejects unsafe paths, links, duplicate names, recognized secrets and personal home paths. Inspect the contents before importing. Static validation cannot establish trust.

- `GET /api/workflows?sandbox=seatbelt` lists the available arms and readiness. The default is `seatbelt`. Each `vendor` record separates `digestMatched` from `ready` and includes `supportedSandboxes`, `missingTools`, `failedChecks`, `reasonCode` and a human-readable `reason`. Runtime packages also include `readinessBySandbox`. An invalid or linked package cannot register an arm. A digest mismatch disables that arm.
- `POST /api/workflows` accepts an instruction-only draft. It rejects a supplied pin, nonempty assets or a duplicate ID.
- `POST /api/workflows/import` registers a complete package using one of the forms above.
- `PUT /api/workflows/<id>` takes `displayName`, `paradigm`, `description`, `color` and the complete `prompts` object. Omit `compatibility` to preserve it, supply an object to replace it or use `null` to remove restrictions.
- `DELETE /api/workflows/<id>` takes an empty JSON object. Built-in and external entries are read-only.
- `GET /api/adapters` returns cached readiness immediately. The Launcher shows `unchecked` workflows as pending and fetches `GET /api/workflows` in the background. A pending check blocks only the affected workflow.
- `GET /api/tools` returns tool IDs, binding sources (`binding`, `environment` or `none`), `bound` and `valid`. Directory names are private.
- `PUT /api/tools/<id>` accepts `{ "path": "/absolute/dedicated/folder" }`. `DELETE /api/tools/<id>` accepts `{}`. Neither endpoint changes the installed files.
- `POST /api/tools/check` accepts `{ "workflowId": "schema-review", "sandbox": "seatbelt" }`. Both fields are optional. The response has `sandbox`, `ready` and a `workflows` array with the same diagnostic fields.

Use a same-origin client and `application/json` for writes. Source archives exclude local imports and run snapshots.

## Optional compatibility

A workflow may declare `compatibility` with `languages`, `languageMatch`, `kinds`, `requiredCapabilities` and `excludedCapabilities`. Language matching accepts any listed language unless set to `all`. Studio strips parenthetical qualifiers for matching. Required capabilities must be present and exclusions absent. Use `./daytwobench compat-check CONFIG` to check the selected set and runtime.

Cloning an original creates a pinned, editable package. The host retains the shared ticket and Forge envelope. A materialized rework prompt can substitute `{{title}}`, `{{verifyCommands}}`, `{{taskId}}` and `{{failures}}`. The package records the parent fingerprint in `forkedFrom` and includes copies of its declared files. Tool paths remain local to each operator. Clones are custom contenders.
