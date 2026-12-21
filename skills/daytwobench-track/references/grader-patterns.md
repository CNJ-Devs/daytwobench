# DayTwoBench Grader & Manifest Patterns

Concrete code templates and implementation mechanics for `assertions.mjs`, `faults.mjs`, `cleanup.mjs`, and `cleanup.selftest.mjs`. For CI-validated JSON starter templates (`exam.json`, `handoff-qa.json`), copy from [`../assets/templates/`](../assets/templates/). For static contracts, sandbox constraints, and schema fields, read `docs/track-contract.md` and `schemas/`. For design rules and choosing `verificationMode`, read [`../SKILL.md`](../SKILL.md).

---

## 1. `exam.json` Starter Template

Copy [`../assets/templates/exam.json`](../assets/templates/exam.json) (CI-validated by `scripts/verify-tracks.mjs` against `schemas/exam.schema.json`). Populate `$schema`, `languages`, `capabilities`, and `requirements` for deterministic preflight checks on new tracks (omit `tasks[].tags` or `verificationMode` when default `"black_box"` suffices); in-repo tracks under `tracks/<id>/` use `"$schema": "../../schemas/exam.schema.json"`, while standalone external `--tracks-dir` packages may use `"https://daytwobench.dev/schemas/exam.schema.json"`. See [`../SKILL.md`](../SKILL.md) §3 for selecting `verificationMode`.

---

## 2. `assertions.mjs` — `evaluatedAtTaskId` Template

Return payloads validate against `schemas/grader-results.schema.json#/$defs/taskAssertionResults` (never throw on contract failure). For black-box verification patterns, see [`../SKILL.md`](../SKILL.md) §3.

```js
import path from 'node:path';

/** @type {import('../../../schemas/graders.d.ts').RunTaskAssertions} */
export async function runTaskAssertions({ repoDir, taskId, evaluatedAtTaskId }) {
  const evalOrder = resolveEvaluatedOrder(repoDir, taskId, evaluatedAtTaskId);
  // Dispatch per taskId; use evalOrder ONLY for legitimately superseded contracts
  // (e.g., retired endpoints or migrated ports), never to relax active invariants.
}

function resolveEvaluatedOrder(repoDir, taskId, evaluatedAtTaskId) {
  if (typeof evaluatedAtTaskId === 'string') {
    const m = /^task-(\d{2})$/.exec(evaluatedAtTaskId);
    if (m) return Number.parseInt(m[1], 10);
  }
  const base = path.basename(repoDir);
  const bm = /(?:^|-)task-(\d{2})(?:-r\d+)?$/.exec(base);
  if (bm) return Number.parseInt(bm[1], 10);
  const tm = /^task-(\d{2})$/.exec(taskId);
  if (tm) return Number.parseInt(tm[1], 10);
  throw new Error(`Invalid taskId: ${taskId}`);
}
```

---

## 3. `faults.mjs` — Test Exclusion, Lexical Masking & Matcher Robustness

Return payloads validate against `schemas/grader-results.schema.json#/$defs/faultInjectionResults` (use canonical `description` and `details`, keeping `caught === (status === 'caught')`).

```js
/** @type {import('../../../schemas/graders.d.ts').RunFaultInjection} */
export async function runFaultInjection({ repoDir, testCommand, workRoot }) {
  // Copy repoDir into workRoot, mask comments, apply mutations, run testCommand, return FaultInjectionResult[]
}
```

- **`testCommand` coverage & matchers:** `faults.mjs` executes the repository's own `testCommand` (not `assertions.mjs`), so `_dev-ref`'s final unit tests must cover every mutated invariant. Match equivalent syntax forms (e.g., `process.env.FOO` and `process.env['FOO']`) and allow multi-line whitespace (`\s+`) when matching function or helper calls.
- **Test-file exclusion:** Skip directories `test`, `tests`, `__tests__` and files matching:
  ```js
  function isTestSourceFile(name) {
    return /(?:\.(?:test|spec)\.(?:ts|mts|cts|mjs|cjs|js|tsx|jsx)|(?:^test_.*|_test)\.py)$/i.test(name);
  }
  ```
- **Lossless lexical comment masking before mutation:**
  - JS/TS: track single/double quotes, nested template literals (stack of `{` brace depth inside `${...}`), regex literals (preceding delimiter/keyword table), `//`, and `/* ... */`.
  - Python: consume triple-quoted (`"""` / `'''`) and single/double strings with backslash escapes before masking `#`.
  - Config files (e.g., `Caddyfile`): consume quoted strings before masking `#` preceded by start-of-file or whitespace.
  - Replace each comment span with `\u0000DTB_CMT_<idx>\u0000`, mutate the masked text, and restore comments verbatim if changed.
- **Strict outcome classification (target 100% caught, `0 unmatched`, `0 error`):**
  - `unmatched`: matched zero files—harden matcher robustness across valid implementations; never loosen checks.
  - `error`: non-zero exit with load/syntax/runtime crash, `ENOENT`, timeout, or signal—never count as `caught`. Starter pattern:
    ```js
    const CRASH_RE = /SyntaxError|ReferenceError|TypeError|IndentationError|NameError|AttributeError|ENOENT/;
    ```
  - `caught`: clean mutation with test failure exit code (`res.status !== 0`).
  - `missed`: clean mutation with tests still passing (`res.status === 0`).

---

## 4. `cleanup.mjs` & `cleanup.selftest.mjs` — Framework-Neutral Exclusions

Return payloads validate against `schemas/grader-results.schema.json#/$defs/cleanupCheckResult` (`passed === (findings.length === 0)`).

```js
/** @type {import('../../../schemas/graders.d.ts').RunCleanupCheck} */
export async function runCleanupCheck({ repoDir }) {
  // Scan active files (case-insensitive for HTTP header tokens); return { passed: findings.length === 0, findings }
}
```

```js
const IGNORED_DIRS = new Set([
  '.git', 'node_modules', '__pycache__',
  'specs', 'adr', 'plans', 'research', 'rfcs',
]);
const IGNORED_FILES = new Set([
  'changelog.md', 'history.md', 'decisions.md', 'notes.md',
]);

function isIgnoredRel(rel) {
  const norm = rel.replace(/\\/g, '/').toLowerCase();
  const segments = norm.split('/');
  if (segments.some((seg) => seg.startsWith('.') && seg !== '.')) return true;
  if (segments.includes('archive')) return true;
  if (segments.some((seg) => IGNORED_DIRS.has(seg))) return true;
  return (
    norm.startsWith('docs/decisions/') ||
    norm.startsWith('docs/design/') ||
    norm.startsWith('docs/notes/') ||
    norm.startsWith('docs/tasks/') ||
    norm.startsWith('docs/history/') ||
    IGNORED_FILES.has(segments[segments.length - 1])
  );
}
```

- Match HTTP header tokens case-insensitively (Node lowercases `req.headers` keys).
- Skip `RETIRED` checks in the test directories and files defined by `isTestSourceFile(name)` in §3, since tests may assert `404` removal behavior; still scan all active source and declarative config files (`Caddyfile`, `*.yml`, `*.yaml`, `*.json`, `*.ts`, `*.mjs`, `*.js`, `*.py`, active `*.md`).
- In `cleanup.selftest.mjs`, invoke `runCleanupCheck` against temp directories to assert:
  1. Retired tokens **only** inside dotfiles, `archive/`, `research/`, `docs/research/`, `docs/adr/`, `docs/plans/`, `CHANGELOG.md`, and tests (with all active tokens present) → `passed: true` (0 false positives).
  2. Retired token injected into a production file (e.g., `src/legacy.ts`) → `passed: false` naming the token.
  3. Active token removed from production files → `passed: false` naming the missing token.

---

## 5. `handoff-qa.json` Starter Template

Copy [`../assets/templates/handoff-qa.json`](../assets/templates/handoff-qa.json) (CI-validated against `schemas/handoff-qa.schema.json`). See [`../SKILL.md`](../SKILL.md) §3 for rubric-writing policy and `taskIds` linkage rules.

---

## 6. Minimal `_dev-ref/<track-id>/verify-track.mjs` Runner Pattern

```js
// Authoring-only runner (NEVER inside tracks/<track-id>/).
// Imports materializeStage(stage, dir) from ./stages.mjs and graders from ../../tracks/<track-id>/graders/.
// Expects a runVerifyCommands(dir, manifest.verifyCommands) helper that throws on non-zero exit.
const dir0 = dirOf(0);
runVerifyCommands(dir0, manifest.verifyCommands);
for (const task of manifest.tasks) {
  const mode = task.verificationMode ?? 'black_box';
  if (mode === 'open_rubric') continue;
  const seedRows = await runTaskAssertions({ repoDir: dir0, taskId: task.id, evaluatedAtTaskId: 'task-00' });
  if (seedRows.length === 0 || seedRows.every((r) => r.passed)) {
    throw new Error(`${task.id} did not fail on ref-00 (expected >= 1 failing assertion)`);
  }
}
for (const task of manifest.tasks) {
  const k = task.order;
  const mode = task.verificationMode ?? 'black_box';
  const prevRows = await runTaskAssertions({ repoDir: dirOf(k - 1), taskId: task.id, evaluatedAtTaskId: idOf(k - 1) });
  if (mode !== 'open_rubric' && (prevRows.length === 0 || prevRows.every((r) => r.passed))) {
    throw new Error(`${task.id} passed on ref-${k - 1} (expected Red)`);
  }
  const curRows = await runTaskAssertions({ repoDir: dirOf(k), taskId: task.id, evaluatedAtTaskId: task.id });
  if (curRows.length === 0 || curRows.some((r) => !r.passed)) {
    throw new Error(`${task.id} failed or returned empty assertions on ref-${k} (expected Green)`);
  }
  for (let j = 1; j < k; j++) {
    const regRows = await runTaskAssertions({ repoDir: dirOf(k), taskId: idOf(j), evaluatedAtTaskId: task.id });
    if (regRows.length === 0 || regRows.some((r) => !r.passed)) {
      throw new Error(`regression: ${idOf(j)} failed or returned empty assertions at ref-${k}`);
    }
  }
}
const faults = await runFaultInjection({ repoDir: dirOf(N), testCommand: manifest.testCommand, workRoot });
if (faults.length === 0 || faults.some((f) => f.status !== 'caught' || !f.caught)) {
  throw new Error('faults must be non-empty and 100% caught / 0 unmatched / 0 error');
}
if (runCleanupCheck && !(await runCleanupCheck({ repoDir: dirOf(N) })).passed) throw new Error('cleanup failed at ref-N');
```
