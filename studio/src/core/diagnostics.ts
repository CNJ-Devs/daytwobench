import { interpolate } from './locales.js';
import type { Finding } from './compatibility.js';

// The CLI keeps readable English. Other clients localize only these fixed messages, never grader output.
export const diagnostics = {
  'error.replyStale': 'This question is no longer waiting for a reply.',
  'api.schema': 'Exam manifest schema',
  'api.symlinks': 'No symlinks & deterministic digest',
  'api.files': 'Required track files',
  'api.leak': 'Scan for declared leak tokens',
  'api.rubric': "Collaborative Comprehension rubric and citations",
  'api.selfTest': 'Cleanup detector self-test',
  'api.llm': 'LLM semantic ambiguity & dangling-rule audit',
  'gate.allFiles': 'All declared assets are present.',
  'gate.skipped': 'Skipped (--skip-llm-gate).',
  'gate.noHome': 'No isolated CODEX_HOME provided.',
  'gate.cleanupStart': 'Cleanup self-test could not start in the offline sandbox.',
  'gate.cleanupTimeout': 'Cleanup self-test timed out.',
  'error.stopping': 'Studio is stopping.',
  'error.instanceChanged': 'The Studio instance changed. Check the catalog and run status.',
  'error.invalidPath': 'Invalid request path.',
  'error.stopDenied': 'Only a local CLI can stop its managed Studio.',
  'error.busy': 'Studio is busy. Wait for active operations to finish.',
  'error.workflowMissing': 'Workflow not found.',
  'error.toolInUse': 'This tool is in use by an active run.',
  'error.requestConflict': 'This request ID already belongs to another configuration.',
  'error.branchBusy': 'Wait for the source run to stop before branching.',
  'error.noEvidence': 'No evidence for this task.',
  'error.taskMissing': 'Task not found.',
  'error.notRunning': 'This workflow is not running.',
  'error.reportChecksum': 'Report checksum mismatch.',
  'error.assetMissing': 'Asset not found.',
  'error.buildWeb': 'Build the web application first.',
  'error.invalidField': 'Invalid request field {field}.',
  'error.invalidRequest': 'Invalid request.',
  'error.invalidModel': 'Invalid Codex model or effort',
  'error.invalidImage': 'Use a local Studio Docker image tag.',
  'error.invalidAudit': 'The semantic audit returned an invalid response.',
  'error.retryAudit': 'Retry with a model that supports structured output.',
  'error.fetch': 'Failed to fetch',
  'error.network': 'NetworkError when attempting to fetch resource.',
  'error.loadFailed': 'Load failed',
  'error.localOnly': 'Use the local Studio origin.',
  'error.json': 'Use application/json for API requests.',
  'error.trackMissing': 'Track not found.',
  'error.runMissing': 'Run not found.',
  'error.armMissing': 'Arm not found in this run.',
  'error.diffMissing': 'No committed diff for this pull request.',
  'error.cancelDenied': 'This run cannot be cancelled by this server.',
  'error.alreadyActive': 'This run is already active.',
  'error.noArm': 'Arm not found.',
  'error.cannotRetry': 'No retryable arms.',
  'error.finishFirst': 'Complete the run before grading.',
  'error.notGraded': 'Verdict not yet generated.',
  'error.noReport': 'Report not found.',
  'error.noRoute': 'Route not found.',
  'error.badJson': 'Invalid JSON.',
  'error.body': 'Body too large',
  'error.localEvidence': 'Could not read or update local evidence. Check the run and Forge files.',
  preflightTrackChanged: 'The launch plan or catalog changed during preflight. Preview the plan again.',
  'error.changedTrack': 'Track contents changed. Use the original catalog or start a new run.',
  'error.trackChangedGrading': 'Track contents changed since the run started.',
  'error.trackIdChanged': 'Track ID changed.',
  'error.runFailed': 'Run failed.',
  'error.retryFailed': 'Retry failed.',
  'gate.noManifest': 'Missing exam.json in track directory.',
  'gate.trackManifest': 'Invalid track manifest.',
  'gate.trackIntegrity': 'Cannot verify track integrity.',
  'gate.invalidManifest': 'Invalid JSON in exam.json.',
  'gate.invalidTrack': 'Manifest track ID does not match the track directory.',
  'gate.noSymlinks': 'Files must not be symlinks.',
  'gate.regularFiles': 'Only regular files and directories are allowed.',
  'gate.unsafeFile': 'Unsafe backslash in filename.',
  'gate.fixManifest': 'Check the manifest schema, unique task IDs and track-relative paths.',
  'gate.fixFiles': 'Remove symlinks and unsafe files inside the track directory.',
  'gate.fixOrder': 'Renumber tasks sequentially starting at 1.',
  'gate.fixLeaks': 'Remove grading tokens from the seed, tickets and product knowledge.',
  'gate.fixRubric': "Check semanticFacts, requireCitations and taskIds for open_rubric and hybrid tasks.",
  'gate.fixSandbox': 'Check the offline sandbox and use the worker temporary directory for self-test files.',
  gateTasks: '{trackLabel} ({count} tasks)',
  leakHits: '{count} leak hits',
  noLeaks: '0 hits ({count} tokens checked)',
  questionsChecked: '{count} semantic, citation-enforced questions verified.',
  blocking: '{count} blocking finding(s)',
  warnings: '0 blocking findings ({count} warning(s))',
  auditUnavailable: 'LLM audit unavailable: {reason}',
  missingFiles: 'Missing: {files}',
  duplicateTask: 'Duplicate task ID: {id}',
  taskOrder: 'Task order mismatch: expected {expected}, got {actual}',
  requiredFile: 'Required file/dir missing: {file}',
  createFile: 'Create {file} before launching the track.',
  leakDetail: 'A protected grading token appears in {file}.',
  invalidRubric: "Invalid Collaborative Comprehension rubric: {reason}",
  requiredFiles: 'Missing required track files: {files}',
} as const;

export type DiagnosticCode = keyof typeof diagnostics;
export type MessageParams = Record<string, string | number>;
export type Diagnostic = { code?: string; params?: MessageParams };
export type ApiFailure = Diagnostic & { error?: string; findings?: Finding[] };

export function describe(code: DiagnosticCode, params?: MessageParams) {
  const template = diagnostics[code];
  return params ? interpolate(template, params) : template;
}

export class DiagnosticError extends Error {
  constructor(readonly code: DiagnosticCode, readonly params?: MessageParams) {
    super(describe(code, params));
  }
}
