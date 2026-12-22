# Using tracks in DayTwoBench Studio

For the track layout and field definitions, see the repository paths `docs/track-contract.md`, `schemas/exam.schema.json` and `schemas/handoff-qa.schema.json`. Grader authors should use `schemas/graders.d.ts` and `schemas/grader-results.schema.json`. The shared metric definitions live in `schemas/metrics.catalog.json` and `schemas/metrics.schema.json`.

## Track identity

In `exam.json`, put `trackVersion` immediately after `trackId`. Both supported manifest formats (`schemaVersion` 1 and 2) require it. Use strict SemVer without build metadata. For example, `0.1.0-rc.1` is valid, while `0.1.0+local` and `0.1.0-rc.01` are invalid.

New tracks start at `0.1.0`. The custom set editor preserves an existing version unless you change it. Bump the version before publishing changed content. Imports and mounted tracks must already declare their version.

Use the plain `trackId` in commands, paths and launch configurations. Reports show identities such as `mini-oracle-ts@0.1.0`. Compare `trackDigest` as well as the version. The canonical SHA-256 digest includes the original bytes of `exam.json` and the other files in the track package. A version edit alone changes that digest. The gate also returns this same digest as `manifestSha256`.

## Select a catalog

From the Studio directory, use the bundled three-ticket example to check the installation.

```sh
./daytwobench set-check ./tracks/mini-oracle-ts
./daytwobench gate mini-oracle-ts --tracks-dir ./tracks --skip-llm-gate
```

For another catalog, point `--tracks-dir` at the parent of the track directories. Relative paths start at the working directory. An explicit directory must exist. See [catalog mount precedence](agent-cli.md#catalog-mounts-and-setup). Without a mount, Studio looks for `../tracks` relative to the workspace and falls back to `./tracks` only when the sibling directory is absent. Keep the same catalog and data directory for planning, running and grading.

For Python tracks, `DAYTWOBENCH_PYTHON` selects an executable name or absolute interpreter path already accessible to the host sandbox. This setting grants no extra access and is not forwarded to containers or workflow probes.

## Import an evaluation set

Use **Import evaluation set** in the Launcher, `./daytwobench set-import /path/to/set` for a local directory, or `POST /api/tracks/import` for a same-origin JSON request. Include the manifest and every referenced file. Choose exactly one [upload form](../workflows/README.md#local-api). ZIP uploads are decoded in-process via `adm-zip` without requiring Python.

Follow the [package limits and path rules](../workflows/README.md#local-api). A realistic token or authorization header in a fixture can trigger the scan. Remove sensitive examples before distribution. For a reviewed catalog that must retain such fixtures, use a read-only mount.

Studio checks a staged copy for manifest, path, ticket order, blind evaluation and rubric errors. A successful import registers the set in `tracks/custom/<trackId>/` under the data directory. Duplicate or reserved IDs cannot replace other sets. A failed import leaves the source and registered sets intact. Imported sets remain available alongside a mounted catalog.

Studio checks execution safety and the consistency of declared inputs and provides reproducible execution, while each track catalog or repository sets its own standards for content completeness and publication.

## Review before launch

1. Start with `set-check` on the set directory. This and import perform static validation without running track code. Fix reported errors before trusting any verdict.
2. Review every executable check and grader. The project CLI's offline `gate` may execute a cleanup self-test even with `--skip-llm-gate`. The track stays read-only. Use `os.tmpdir()` for scratch work. For [Forge delivery](forge.md#one-task), each `verifyCommands` entry runs in its own clean clone of the feature head. Without an assertions script, grading also runs the commands in order in one disposable checkout per evaluation, including replay. Workflow readiness may also execute declared offline tool probes.
3. Check whether the public tickets and product knowledge support the intended decisions without giving away answers. Confirm that clarification tasks are marked, the private rubric covers open and hybrid tasks, and the questions require semantic evidence and citations. Check that cleanup catches real residue while ignoring archived, research and workflow metadata.
4. Read the gate's `status`, `checks`, `findings` and `manifestSha256`. A passing offline gate does not establish that a model reviewed the track. If authorized to send the review inputs to a model, select an approved model and run `pnpm bench gate mini-oracle-ts --tracks-dir ./tracks --model "$MODEL_ID"`. This separate command can incur charges. Confirm `llmAuditRan` in its output. Investigate conflicting rules and unsupported assertions before launch.

## Add a metric probe

To measure the number of lines beginning with an export in the miniature ledger, work in a private copy of the set. Add this entry to `exam.json` and save the module below as `graders/exports.mjs`.

```json
{
  "metricProbes": [{ "id": "exportCount", "script": "graders/exports.mjs" }]
}
```

```js
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

export function runMetricProbe({ repoDir, id }) {
  const code = readFileSync(join(repoDir, 'src', 'ledger.mjs'), 'utf8');
  return {
    id, value: (code.match(/^export\s/gm) ?? []).length,
    tier: 'diagnostic', direction: 'neutral', format: 'integer', unit: 'exports'
  };
}
```

The offline worker loads `runMetricProbe` or the default export against a disposable, read-only clone of the recorded delivery. A finite number alone produces a neutral diagnostic with a decimal count and the probe ID as its label. Use a descriptor for other units or formats. Return fractions for percentages, 0 or 1 for booleans and nonnegative milliseconds for durations. Keep IDs unique and metadata consistent across arms. Both IDs and labels must avoid Studio names and the full Core metric namespace. Disabling a probe by ID in the track, launch or grading request prevents execution. Hiding a metric in a report only changes the view.

## Read a verdict

Check the track digest, audit and delivery horizon before comparing scores. The verdict (`schemaVersion: 1`) pairs the shared `metricsCatalog` with per-arm `metrics`. An unavailable value is unknown. Do not count it as zero.

The report's `disabledMetrics` combines exclusions from the track, launch and grading request. For reproduction, `provenance.config` retains the launch settings. Separate grading exclusions appear in `provenance.gradingDisabledMetrics` when supplied.

| Tier | How to use it |
| --- | --- |
| `primary` | Assess delivery, regressions, fault detection, Collaborative Comprehension, cleanup, document drift, Forge evidence and test losses. |
| `efficiency` | Compare token usage, cache utilization and elapsed time for the same workload. |
| `diagnostic` | Investigate exploration, clarification, rework, documentation, faults and code churn. |
| `adapter_self_check` | Inspect an individual arm's review notes, outstanding work and commit conventions. Keep these checks out of cross-arm rankings. |

- `assertionPassRate` reflects each task at first delivery. Unreached tasks add no successes to full-horizon rates. An initial assertion error earns no credit. Studio reconstructs the assertion inventory for missing results and stops if the denominator cannot be established. If a replay, fault, cleanup or probe worker fails or returns an invalid result, grading stops. Assertion IDs must be distinct within a check and identify the original task even on a later commit.
- `regressionFailures` counts assertions that passed on their own delivery and fail on the final verified merge. The replay history retains intermediate failures and recoveries for diagnosis.
- Only matched, completed fault injections enter the detection rate. A valid fault result with status `unmatched` or `error` stays in the audit and counts separately.
- Clarification scoring uses only first-delivery questions. An escalation and reply count once. Branch corrections and rework exchanges stay in the audit. A missed necessary question counts as a failure only when a first-pass assertion failed.
- `meanFilesPerTask` uses all attempted tasks. A missing commit pair leaves it unknown. `blastRadius` is the absolute mean of observed file counts per delivered merge. Core’s `marginalFilesInflation` compares the final epoch with the first. `testCountDrops` counts each decline in test files or recognized declarations once per task. Generated tests can escape lexical counting.
- `wallClockMs` sums active onboarding (including provisioning), task and rework time. It excludes human waits, transport backoff and independent grading. Benchmark tokens cover the competing agent in those stages. No input tokens means an unknown cache hit rate. See [budgets and costs](agent-cli.md#operate-long-running-experiments) for all billed roles.

### Limits of static checks

Command traces parse POSIX shell statements and estimate file reads and verification from common commands. The CLI flag classifier is a bounded static proxy, not a syscall log or exhaustive flag database for external tools, and does not simulate exit-on-error (`sh -ec`, `set -e`) or pipeline negation (`!`). JS/TS code and test scans use a syntax tree (`@babel/parser`), while non-JS/TS languages use lightweight lexical heuristics. In `mini-oracle-ts`, `cleanup.mjs` matches common batch-limit phrases. It does not parse general prose and can miss unfamiliar wording.

Use [offline grading](agent-cli.md#grading-and-retries) for a new verdict or a [report view](agent-cli.md#select-results-and-share-a-view) to change only the presentation.
