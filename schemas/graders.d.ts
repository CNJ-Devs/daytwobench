/**
 * Canonical TypeScript contract for executable DayTwoBench grader modules.
 *
 * Execution environment constraints (offline sandbox, read-only `repoDir`,
 * `workRoot`) live in `docs/track-contract.md`. Runtime return payloads
 * validate against `schemas/grader-results.schema.json`. Use JSDoc `@type`
 * or `@satisfies` annotations in `.mjs` grader files for IDE autocomplete
 * and static checking without introducing a build step.
 */

/** Input passed to `runTaskAssertions` in `graders/assertions.mjs`. */
export interface TaskAssertionInput {
  /** Absolute path to the repository checkout being evaluated. */
  repoDir: string;
  /** Zero-padded task ID whose contract is being checked (for example `task-01`). */
  taskId: string;
  /**
   * Effective repository horizon at which `repoDir` sits (for example `task-16`).
   * Used during terminal regression checks and deterministic `O(log N)` bisect so
   * legitimately superseded contracts (retired endpoints, migrated ports) are
   * evaluated accurately without relaxing active invariants.
   */
  evaluatedAtTaskId?: string;
}

/** Single hidden assertion outcome returned by `runTaskAssertions`. */
export interface TaskAssertionResult {
  id: string;
  taskId: string;
  passed: boolean;
  message: string;
}

/** Required export signature for `graders/assertions.mjs`. */
export type RunTaskAssertions = (
  input: TaskAssertionInput
) => Promise<TaskAssertionResult[]>;

/**
 * Strict classification for mutation fault injection outcomes.
 * Crash, syntax, load, or timeout failures must be reported as `'error'` and
 * must never be counted as `'caught'`.
 */
export type FaultStatus = 'caught' | 'missed' | 'unmatched' | 'error';

/** Input passed to `runFaultInjection` in `graders/faults.mjs`. */
export interface FaultInjectionInput {
  /** Absolute path to the arm's final repository checkout (read-only reference). */
  repoDir: string;
  /** Full test command configured in `exam.json`. */
  testCommand: string;
  /** Disposable scratch directory where mutations are applied safely. */
  workRoot: string;
}

/** Outcome of a single targeted mutation returned by `runFaultInjection`. */
export interface FaultInjectionResult {
  id: string;
  /** Must equal `status === 'caught'` whenever `status` is set. */
  caught: boolean;
  status?: FaultStatus;
  /** Concise description of the injected fault. */
  description?: string;
  /** Execution outcome details (preferred over the legacy message alias). */
  details?: string;
  /** Optional compatibility alias for `details`. */
  message?: string;
}

/** Declarative mutation entry optionally exported as `MUTATIONS`. */
export interface FaultMutation {
  id: string;
  description?: string;
  [key: string]: unknown;
}

/** Required export signature for `graders/faults.mjs`. */
export type RunFaultInjection = (
  input: FaultInjectionInput
) => Promise<FaultInjectionResult[]>;

/** Input passed to `runCleanupCheck` in optional `graders/cleanup.mjs`. */
export interface CleanupCheckInput {
  /** Absolute path to the repository checkout being inspected. */
  repoDir: string;
}

/**
 * Outcome returned by `runCleanupCheck`.
 * Checks must remain framework-neutral: ignore dot-directories, archive paths,
 * and neutral spec/research directories while catching retired residuals in
 * active code/configs and verifying active identifiers remain present.
 * `passed` must equal `findings.length === 0`.
 */
export interface CleanupCheckResult {
  passed: boolean;
  findings: string[];
}

/** Optional export signature for `graders/cleanup.mjs`. */
export type RunCleanupCheck = (
  input: CleanupCheckInput
) => Promise<CleanupCheckResult>;
