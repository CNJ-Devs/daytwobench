import { describe, DiagnosticError, type DiagnosticCode, type MessageParams } from '../core/diagnostics.js';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { CatalogError, requireValid, type Pack } from '../core/packs.js';
import { displayPath, publicOutput } from '../core/public-output.js';
import { initRepoFromSeed } from '../core/git.js';
import { checkoutPrefix } from '../engine/checkpoint.js';
import { graderWorker, portableId } from '../grader/worker.js';
import { pathToFileURL } from 'node:url';
import { remainingMs, runTrackOffline } from '../core/offline.js';
import { modelRunner } from '../core/model-runner.js';
import { modelRevision, type ModelStore } from '../core/models.js';
import { sha256Pattern } from '../core/patterns.js';
import { createIsolatedCodexHome, prepareEmptyRuntime, validateCodexModel } from '../core/codex-home.js';
import { hashDir, listFilesSorted, seedDigest } from '../core/hash.js';
import type { Provenance } from '../core/provenance-model.js';
import { invalidTrackVersion, trackLabel } from '../core/track-identity.js';
import { assertTrackDirectory, checkTrackPath } from '../core/tracks.js';
import { writeJsonAtomic } from '../core/store.js';
import { codexHarness, type TurnRunner } from '../core/harness.js';
import {
  DEFAULT_MODEL_ID, ReasoningEffortSchema, type ReasoningEffort,
  ExamManifestSchema,
  ownerKnowledgePath,
  HandoffQaItemSchema,
  type ExamManifest,
  type GateCheck,
  GateFindingSchema,
  type GateFinding,
  type GateReport,
} from '../core/types.js';
import { z } from 'zod';
import { responseSchema } from '../core/structured-output.js';

const semanticAudit = z.object({
  status: z.enum(['PASS', 'BLOCKED']),
  findings: z.array(GateFindingSchema),
}).strict();

function readManifest(trackDir: string) {
  const missingFiles: string[] = [];
  assertTrackDirectory(trackDir);
  if (!checkTrackPath(trackDir, 'exam.json', 'file')) throw new DiagnosticError('gate.noManifest');
  const text = fs.readFileSync(path.join(trackDir, 'exam.json'), 'utf8');
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    throw new DiagnosticError('gate.invalidManifest');
  }
  const result = ExamManifestSchema.safeParse(raw);
  if (!result.success) {
    // Imports may expose this fixed diagnostic, never the contents of an untrusted manifest.
    if (result.error.issues.some(issue => issue.path[0] === 'trackVersion')) throw new CatalogError(invalidTrackVersion, 400, 'invalid_track_version');
    throw result.error;
  }
  const manifest = result.data;
  const ids = new Set<string>();
  for (const task of manifest.tasks) {
    if (ids.has(task.id)) throw new DiagnosticError('duplicateTask', { id: task.id });
    ids.add(task.id);
  }
  const knowledge = ownerKnowledgePath(manifest);
  const declared = manifest.ownerKnowledgeFile ?? manifest.ownerAdrFile;
  if (!checkTrackPath(trackDir, knowledge, 'file') && declared) missingFiles.push(knowledge);
  if (manifest.ownerAdrFile && manifest.ownerAdrFile !== knowledge &&
      !checkTrackPath(trackDir, manifest.ownerAdrFile, 'file')) missingFiles.push(manifest.ownerAdrFile);
  for (const { file } of manifest.tasks) {
    if (!checkTrackPath(trackDir, file, 'file') || !fs.readFileSync(path.join(trackDir, file), 'utf8').trim()) missingFiles.push(file);
  }
  const files = [...Object.values(manifest.graders),
    ...(manifest.metricProbes ?? []).map(probe => probe.script)];
  for (const file of files) {
    if (file !== undefined && !checkTrackPath(trackDir, file, 'file')) missingFiles.push(file);
  }
  if (checkTrackPath(trackDir, manifest.seedDir, 'directory')) {
    // Direct manifest readers need the same seed checks as the full gate.
    const seed = path.join(trackDir, manifest.seedDir);
    const seedFiles = new Set(listFilesSorted(seed));
    for (const file of manifest.protectedPaths) {
      if (!/[*?]/.test(file) && (!seedFiles.has(file) || !checkTrackPath(seed, file, 'file'))) {
        missingFiles.push(manifest.seedDir + '/' + file);
      }
    }
  } else {
    missingFiles.push(manifest.seedDir);
  }
  return { manifest, missingFiles, text };
}

// Keep the public task manifest separate from the private comprehension rubric.
// The same cross-file checks apply during import, preflight and offline regrading.
export function readRubric(trackDir: string, manifest: ExamManifest, studioRoot = path.dirname(path.dirname(trackDir))) {
  const file = manifest.graders.handoffQaFile;
  const items = file
    ? z.array(HandoffQaItemSchema).min(1).parse(JSON.parse(fs.readFileSync(path.join(trackDir, file), 'utf8')))
    : [];
  const known = new Set(manifest.tasks.map(task => task.id));
  const covered = new Set<string>();
  const questions = new Set<string>(), portable = new Map<string, string>();
  for (const item of items) {
    portableId(item.id, studioRoot, portable);
    const id = publicOutput(item.id, trackDir);
    if (questions.has(id)) throw new Error('Duplicate rubric question ID: ' + item.id);
    questions.add(id);
    for (const id of item.taskIds ?? []) {
      if (!known.has(id)) throw new Error('Rubric taskIds references an unknown task: ' + id);
      covered.add(id);
    }
  }
  for (const { id, verificationMode } of manifest.tasks) {
    if ((verificationMode === 'open_rubric' || verificationMode === 'hybrid') && !covered.has(id)) {
      throw new Error(id + ' (' + verificationMode + ') must be covered by at least one rubric item via taskIds.');
    }
  }
  return items;
}

function requiredManifest(trackDir: string) {
  const source = readManifest(trackDir);
  if (source.missingFiles.length) throw new DiagnosticError('requiredFiles', { files: source.missingFiles.join(', ') });
  return source;
}

export function loadAssessment(trackDir: string) {
  const { manifest } = requiredManifest(trackDir);
  return { manifest, rubric: readRubric(trackDir, manifest) };
}

// Keep the exact bytes that contributed to the verified digest for all arms and turns.
export function captureAssessment(trackDir: string, seed?: Pack, studioRoot?: string) {
  const { manifest, text } = requiredManifest(trackDir);
  const owner = ownerKnowledgePath(manifest);
  const names = ['exam.json', owner, ...manifest.tasks.map(t => t.file)];
  const captureText = new Map<string, string | undefined>(names.map(name => [name, undefined]));
  const captureTree = seed && {
    prefix: path.relative(fs.realpathSync.native(trackDir), fs.realpathSync.native(path.join(trackDir, manifest.seedDir))) + '/',
    files: seed,
  };
  const trackDigest = hashDir(trackDir, { captureText, captureTree });
  if (captureText.get('exam.json') !== text || manifest.tasks.some(t => captureText.get(t.file) === undefined))
    throw new DiagnosticError('error.changedTrack');
  const ticket = (file: string) => captureText.get(file)!;
  return { manifest, trackDir, trackDigest, ticket, knowledge: captureText.get(owner) ?? '', rubric: readRubric(trackDir, manifest, studioRoot) };
}

export function loadExamManifest(trackDir: string, expectedTrackId?: string): ExamManifest {
  const { manifest } = loadAssessment(trackDir);
  requireValid(expectedTrackId === undefined || manifest.trackId === expectedTrackId, 'Catalog ID does not match exam.json.');
  return manifest;
}

interface RunExamGateOptions {
  checkRevision?: () => void;
  studioRoot?: string;
  abortSignal?: AbortSignal;
  expectedTrackId?: string;
  codexHome?: string;
  model?: string;
  reasoningEffort?: ReasoningEffort;
  skipLlmGate?: boolean;
  staticOnly?: boolean;
  runner?: TurnRunner;
  outputPath?: string;
}

// Validate before allocating a home or invoking any part of the interactive gate.
const revision = z.string().regex(sha256Pattern);
const gateRequest = z.object({
  expectedTrackDigest: revision.optional(),
  expectedRevisions: z.object({ seedIdentity: revision.optional(), modelPins: z.record(revision).optional() }).strict().optional(),
  staticOnly: z.boolean().optional(), skipLlmGate: z.boolean().optional(), model: z.string().optional(),
}).strict();
export async function checkCatalogTrack(models: ModelStore, trackDir: string, expectedTrackId: string, input: unknown, abortSignal?: AbortSignal, studioRoot?: string) {
  const options = gateRequest.parse(input);
  abortSignal?.throwIfAborted();
  const model = options.model ?? DEFAULT_MODEL_ID;
  const checkRevision = () => {
    const expected = options.expectedRevisions;
    const changed = () => new DiagnosticError('preflightTrackChanged');
    if (options.expectedTrackDigest && hashDir(trackDir) !== options.expectedTrackDigest) throw changed();
    if (expected?.seedIdentity) {
      const manifest = loadExamManifest(trackDir, expectedTrackId);
      if (seedDigest(path.join(trackDir, manifest.seedDir)) !== expected.seedIdentity) throw changed();
    }
    if (expected?.modelPins) {
      const catalog = models.list().models;
      const selected = catalog.find(m => m.id === model);
      if (!selected || modelRevision(selected) !== expected.modelPins[model]) throw changed();
      return catalog;
    }
  };
  const reviewedModels = checkRevision();
  if (options.staticOnly || options.skipLlmGate) {
    return runExamGate(trackDir, { expectedTrackId, studioRoot, abortSignal, checkRevision, skipLlmGate: true, staticOnly: options.staticOnly });
  }
  validateCodexModel(model);
  const selected = models.resolve(model, reviewedModels);
  requireValid(selected.runner !== 'harness', 'Harness models cannot be used for auxiliary calls.');
  const level = selected.paramsSchema.properties.reasoningEffort;
  const reasoningEffort = level ? ReasoningEffortSchema.parse(level.default) : selected.runner === 'codex-cli' ? undefined : 'medium';
  const codexHome = fs.mkdtempSync(path.join(os.tmpdir(), 'd2b-gate-'));
  try {
    if (selected.runner === 'codex-cli') createIsolatedCodexHome({ targetDir: codexHome, model, reasoningEffort });
    else prepareEmptyRuntime(codexHome);
    return await runExamGate(trackDir, { expectedTrackId, studioRoot, abortSignal, checkRevision, codexHome, model, reasoningEffort, runner: modelRunner(() => selected) });
  } finally {
    fs.rmSync(codexHome, { recursive: true, force: true });
  }
}

const checkNames = {
  schema: 'api.schema', symlinks: 'api.symlinks', files: 'api.files', 'blind-leak': 'api.leak',
  'handoff-qa-rubric': 'api.rubric', 'cleanup-selftest': 'api.selfTest', 'semantic-ambiguity': 'api.llm',
} as const;

type Summary = { code: string; details: string; params?: MessageParams };
const summary = (code: DiagnosticCode, params?: MessageParams): Summary => ({ code, params, details: describe(code, params) });
const evidence = (details: string): Summary => ({ code: 'evidence', details });
function failure(error: unknown, fallback: DiagnosticCode, roots?: readonly (string | undefined)[]): Summary {
  if (error instanceof DiagnosticError || error instanceof CatalogError)
    return { code: error.code, params: error.params, details: displayPath(error.message, roots) };
  if (error instanceof z.ZodError) return summary(fallback);
  return error instanceof Error ? evidence(displayPath(error.message, roots)) : summary(fallback);
}

// Observe the declared export inside the offline child. A lexical call can be
// unreachable, and a real invocation may use a renamed or namespace import.
function cleanupObserver(file: string) {
  const target = JSON.stringify(pathToFileURL(fs.realpathSync(file)).href);
  const source = `
    import { registerHooks } from 'node:module';
    import * as original from ${target};
    const check = original.runCleanupCheck;
    const proxy = 'data:text/javascript;base64,' + Buffer.from(
      'export * from ' + JSON.stringify(${target}) + ';' +
      (Object.hasOwn(original, 'default') ? 'export { default } from ' + JSON.stringify(${target}) + ';' : '') +
      'export { runCleanupCheck } from ' + JSON.stringify(import.meta.url) + ';'
    ).toString('base64');
    let called = false;
    export function runCleanupCheck(...args) {
      called = true;
      return Reflect.apply(check, this, args);
    }
    process.on('exit', () => { if (!called) process.exitCode ||= 1; });
    registerHooks({ resolve(specifier, context, next) {
      const resolved = next(specifier, context);
      return context.parentURL !== proxy && resolved.url.split(/[?#]/, 1)[0] === ${target}
        ? { ...resolved, url: proxy, format: 'module' } : resolved;
    } });
  `;
  return 'data:text/javascript;base64,' + Buffer.from(source).toString('base64');
}

const cleanupStepMs = 8500;
export async function checkSeedCleanup(track: string, exam: ExamManifest, repoDir: string, abortSignal?: AbortSignal,
  deadline = performance.now() + 2 * cleanupStepMs) {
  const { cleanupScript, cleanupSelfTestScript } = exam.graders;
  requireValid(cleanupScript, 'A full self-test needs a cleanup check.');
  await graderWorker(track, exam, abortSignal).runCleanupCheck({ repoDir }, remainingMs(deadline, cleanupStepMs));
  if (!cleanupSelfTestScript) return;
  abortSignal?.throwIfAborted();
  const observer = cleanupObserver(path.join(track, cleanupScript));
  return runTrackOffline({
    cmd: process.execPath, args: ['--import', observer, path.join(track, cleanupSelfTestScript)], cwd: track,
    timeoutMs: remainingMs(deadline, cleanupStepMs), abortSignal, captureLimit: 4096,
  });
}

export function runExamGate(trackDir: string, opts: RunExamGateOptions = {}) {
  return inspectExam(trackDir, opts);
}

// Archive replay is read-only. The exact package must pass the same static gate before any grader runs.
export async function loadReplayManifest(trackDir: string, proof: Provenance['track']) {
  const source = readManifest(trackDir);
  const gate = await inspectExam(trackDir, { expectedTrackId: proof.id, staticOnly: true, skipLlmGate: true }, source);
  requireValid(gate.status === 'PASS' && gate.manifestSha256 === proof.sha256 && source.manifest.trackVersion === proof.trackVersion,
    'The evaluation set does not match the recorded evidence.');
  return source.manifest;
}

async function inspectExam(trackDir: string, opts: RunExamGateOptions, source?: ReturnType<typeof readManifest>): Promise<GateReport> {
  const { abortSignal } = opts;
  abortSignal?.throwIfAborted();
  const resolvedTrack = path.resolve(trackDir);
  const resolvedStudio = opts.studioRoot ? path.resolve(opts.studioRoot) : undefined;
  const trackInStudio = !!resolvedStudio && (resolvedTrack === resolvedStudio || resolvedTrack.startsWith(resolvedStudio + path.sep));
  const sanitizeRoots = trackInStudio ? [resolvedStudio] : [resolvedStudio, path.dirname(resolvedTrack), resolvedTrack];
  const checks: GateCheck[] = [];
  const findings: GateFinding[] = [];
  let manifest: ExamManifest;
  let missingFiles: string[];
  let manifestSha256 = 'INVALID';
  let llmAuditRan = false, llmAuditAttempted = false;
  let seedIdentity: string | undefined;

  function check(id: keyof typeof checkNames, status: GateCheck['status'], result: Summary) {
    const nameCode = checkNames[id];
    checks.push({ id, name: describe(nameCode), nameCode, status, ...result });
  }
  function block(category: string, location: string, { code, details, params }: Summary, fixCode: DiagnosticCode) {
    findings.push({ severity: 'block', category, location, code, params, message: details,
      fixCode, suggestedFix: describe(fixCode, params) });
  }

  function finish(trackId: string): GateReport {
    opts.checkRevision?.();
    const blocked = findings.some((f) => f.severity === 'block') || checks.some((c) => c.status === 'FAIL');
    if (!blocked && seedIdentity !== undefined) {
      let current = false;
      try {
        current = hashDir(trackDir) === manifestSha256 && seedDigest(path.join(trackDir, manifest.seedDir)) === seedIdentity;
      } catch { /* A removed or unreadable package cannot retain its preflight. */ }
      if (!current) throw new DiagnosticError('preflightTrackChanged');
    }
    const report: GateReport = {
      trackId, trackVersion: manifest?.trackVersion,
      trackDigest: manifestSha256 === 'INVALID' ? undefined : manifestSha256,
      checkedAt: new Date().toISOString(),
      status: blocked ? 'BLOCKED' : 'PASS',
      manifestSha256,
      llmAuditRan, llmAuditAttempted,
      checks,
      findings,
    };
    if (opts.outputPath) {
      writeJsonAtomic(opts.outputPath, publicOutput(report, sanitizeRoots));
    }
    return report;
  }

  try {
    ({ manifest, missingFiles } = source ?? readManifest(trackDir));
    if (opts.expectedTrackId !== undefined && manifest.trackId !== opts.expectedTrackId) {
      throw new DiagnosticError('gate.invalidTrack');
    }
    check('schema', 'PASS', summary('gateTasks', { trackLabel: trackLabel(manifest), count: manifest.tasks.length }));
  } catch (err) {
    const message = failure(err, 'gate.trackManifest', sanitizeRoots);
    check('schema', 'FAIL', message);
    block('schema', 'exam.json', message, 'gate.fixManifest');
    return finish(path.basename(trackDir));
  }

  // Stop before scanning or executing any files if integrity checks fail.
  try {
    manifestSha256 = hashDir(trackDir);
    if (!opts.staticOnly && !missingFiles.length) seedIdentity = seedDigest(path.join(trackDir, manifest.seedDir));
    check('symlinks', 'PASS', evidence(manifestSha256.slice(0, 16)));
  } catch (err) {
    const message = failure(err, 'gate.trackIntegrity', sanitizeRoots);
    check('symlinks', 'FAIL', message);
    block('integrity', '.', message, 'gate.fixFiles');
    return finish(manifest.trackId);
  }

  const knowledgePath = path.join(trackDir, ownerKnowledgePath(manifest));
  manifest.tasks.forEach((t, idx) => {
    if (t.order !== idx + 1) {
      block('task-order', `exam.json#${t.id}`, summary('taskOrder', { expected: idx + 1, actual: t.order }), 'gate.fixOrder');
    }
  });

  if (missingFiles.length > 0) {
    check('files', 'FAIL', summary('missingFiles', { files: missingFiles.join(', ') }));
    for (const f of missingFiles) {
      block('missing-file', f, summary('requiredFile', { file: f }), 'createFile');
    }
  } else {
    check('files', 'PASS', summary('gate.allFiles'));
  }

  // Only the declared tokens can be checked. A clean scan cannot establish that a track is blind.
  const leakHits: string[] = [];
  const tokens = manifest.blindLeakTokens.filter(Boolean);
  if (tokens.length) {
    const scan = (location: string, values: string | string[]) => {
      const fields = Array.isArray(values) ? values : [values];
      if (fields.some(text => tokens.some(token => text.includes(token)))) leakHits.push(location);
    };
    scan('exam.json#title', manifest.title);
    scan('exam.json#verifyCommands', manifest.verifyCommands);
    scan('exam.json#testCommand', manifest.testCommand);
    for (const task of manifest.tasks) scan('exam.json#' + task.id + '.title', task.title);
    const seed = path.join(trackDir, manifest.seedDir);
    const source = fs.existsSync(seed) ? listFilesSorted(seed, {
      visitDirectory: rel => scan(path.join(manifest.seedDir, rel), rel),
    }).map(rel => path.join(seed, rel)) : [];
    const files = [...source, ...manifest.tasks.map(t => path.join(trackDir, t.file)), knowledgePath];
    for (const file of new Set(files)) {
      if (!fs.existsSync(file)) continue;
      const content = fs.readFileSync(file, 'utf8');
      const rel = path.relative(trackDir, file);
      scan(rel, file.startsWith(seed + path.sep) ? [path.relative(seed, file), content] : content);
    }
  }
  if (leakHits.length > 0) {
    check('blind-leak', 'FAIL', summary('leakHits', { count: leakHits.length }));
    for (const hit of leakHits) {
      block('blind-leak', hit, summary('leakDetail', { file: hit }), 'gate.fixLeaks');
    }
  } else {
    check('blind-leak', 'PASS', summary('noLeaks', { count: tokens.length }));
  }

  // Validate the semantic rubric and all required task links before executing graders.
  const rubricFile = manifest.graders.handoffQaFile;
  if (!rubricFile || !missingFiles.includes(rubricFile)) {
    try {
      const items = readRubric(trackDir, manifest, opts.studioRoot);
      if (items.length) check('handoff-qa-rubric', 'PASS', summary('questionsChecked', { count: items.length }));
    } catch (err) {
      const reason = displayPath(err instanceof z.ZodError
        ? err.issues.map(issue => issue.path.join('.') + ' ' + issue.message).join(', ')
        : err instanceof SyntaxError ? 'Invalid JSON.' : err instanceof Error ? err.message : 'Invalid rubric.', sanitizeRoots);
      check('handoff-qa-rubric', 'FAIL', evidence(reason));
      block('handoff-qa', rubricFile ?? 'exam.json', summary('invalidRubric', { reason }), 'gate.fixRubric');
    }
  }

  const { cleanupScript, cleanupSelfTestScript } = manifest.graders;
  if (!opts.staticOnly && cleanupScript) {
    let passed = false;
    let detail = summary('gate.cleanupStart');
    try {
      abortSignal?.throwIfAborted();
      const base = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'd2b-cleanup-'));
      let res;
      try {
        const source = path.join(base, 'source'), repoDir = path.join(base, 'seed');
        const commit = initRepoFromSeed(path.join(trackDir, manifest.seedDir), source);
        checkoutPrefix(repoDir, source, commit);
        res = await checkSeedCleanup(trackDir, manifest, repoDir, abortSignal);
      } finally { fs.rmSync(base, { recursive: true, force: true }); }
      if (res) {
        passed = res.exitCode === 0 && !res.timedOut && !res.cancelled;
        detail = res.timedOut ? summary('gate.cleanupTimeout') : evidence(
          publicOutput((passed ? res.stdout : res.stderr || res.stdout).trim(), sanitizeRoots).slice(0, 400) ||
          (passed ? 'OK' : `Exit ${res.exitCode}`));
      } else {
        passed = true;
        detail = evidence('OK');
      }
    } catch {
      // A missing export or unavailable sandbox must block the gate.
    }
    abortSignal?.throwIfAborted();
    check('cleanup-selftest', passed ? 'PASS' : 'FAIL', detail);
    if (!passed) block('cleanup-selftest', cleanupSelfTestScript ?? cleanupScript, detail, 'gate.fixSandbox');
  }

  abortSignal?.throwIfAborted();
  // The semantic audit runs through the selected read-only model runner.
  if (!opts.staticOnly && !opts.skipLlmGate && opts.codexHome && !findings.some(f => f.severity === 'block')) {
    const tmpAudit = fs.mkdtempSync(path.join(os.tmpdir(), 'd2b-gate-audit-'));
    try {
      const schemaPath = path.join(tmpAudit, 'ambiguity-gate.schema.json');
      fs.writeFileSync(schemaPath, JSON.stringify(responseSchema(semanticAudit), null, 2) + '\n', 'utf8');
      const knowledge = fs.existsSync(knowledgePath) ? fs.readFileSync(knowledgePath, 'utf8') : '';
      const tickets = manifest.tasks.map(task => {
        const refs = task.adrRefs.join(',') || 'none';
        const details = `expectsOwnerDecision=${task.expectsOwnerDecision}, adrRefs=${refs}`;
        return `### ${task.id}: ${task.title} (${details})\n` + fs.readFileSync(path.join(trackDir, task.file), 'utf8');
      }).join('\n\n---\n\n');
      const script = manifest.graders.assertionsScript;
      const assertionsText = script ? fs.readFileSync(path.join(trackDir, script), 'utf8') : 'No hidden assertions. Verify commands only.';

      const prompt = [
        'You are a strict Benchmark Fairness & Ambiguity Auditor reviewing an upcoming multi-task coding ' +
          'benchmark BEFORE launch.',
        'Check carefully for these failure modes:',
        '1. **Dangling forward-looking rule**: A ticket states a contract rule that is unused in that task and ' +
          'only asserted in a later task WITHOUT being backed by the product knowledge file or re-stated when ' +
          'needed.',
        '2. **Cross-task contradiction**: Two tickets or a ticket and an ADR give conflicting rules.',
        '3. **Unbacked hidden assertion**: An assertion in `assertions.mjs` enforces behavior that cannot be ' +
          'unambiguously derived from the ticket text + the product knowledge file. ' +
          '(Note: if a task has `expectsOwnerDecision=true`, the underspecified rule IS intentionally resolved by ' +
          'the product knowledge file — that is PASS, not a bug!)',
        '4. **Lucky-guess trap**: A grader assertion passes/fails on formatting or phrasing details not specified ' +
          'in either ticket or ADR.',
        '',
        'Only emit severity="block" for genuine fairness bugs / contradictions / unbacked assertions. ' +
          'Use severity="warn" for minor clarity suggestions.',
        'If all tasks and assertions are cleanly backed by tickets and the product knowledge file, ' +
          'return status="PASS".',
        '', '## Product knowledge', '---', knowledge, '---',
        '', '## Public Task Tickets', '---', tickets, '---',
        '', '## Hidden Grader Assertions (assertions.mjs)', '---', assertionsText, '---',
      ].join('\n');

      abortSignal?.throwIfAborted();
      opts.checkRevision?.();
      llmAuditAttempted = true;
      const res = await (opts.runner ?? codexHarness.runTurn)({
        abortSignal, codexHome: opts.codexHome,
        cwd: tmpAudit,
        model: opts.model ?? DEFAULT_MODEL_ID,
        reasoningEffort: opts.reasoningEffort ?? 'medium',
        sandbox: 'read-only',
        skipGitRepoCheck: true,
        ephemeral: true,
        blind: true,
        outputSchemaPath: schemaPath,
        prompt,
        timeoutSec: 240,
      });

      abortSignal?.throwIfAborted();
      if (res.ok) {
        let audit: z.infer<typeof semanticAudit>;
        try {
          audit = semanticAudit.parse(JSON.parse(res.finalMessage));
          llmAuditRan = true;
        } catch {
          const message = summary('error.invalidAudit');
          check('semantic-ambiguity', 'FAIL', message);
          block('semantic-ambiguity', 'exam.json', message, 'error.retryAudit');
          return finish(manifest.trackId);
        }
        for (const finding of audit.findings) findings.push({ ...finding, code: 'evidence', fixCode: 'evidence' });
        const blocks = audit.findings.filter(f => f.severity === 'block').length;
        check('semantic-ambiguity', blocks || audit.status === 'BLOCKED' ? 'FAIL' : 'PASS',
          blocks ? summary('blocking', { count: blocks }) : summary('warnings', { count: audit.findings.length }));
      } else {
        const message = summary('auditUnavailable', { reason: res.errors[0] || `exit ${res.exitCode}` });
        check('semantic-ambiguity', 'FAIL', message);
        block('semantic-ambiguity', 'exam.json', message, 'error.retryAudit');
      }
    } finally {
      fs.rmSync(tmpAudit, { recursive: true, force: true });
    }
  } else {
    check('semantic-ambiguity', 'WARN', summary(opts.skipLlmGate ? 'gate.skipped' : 'gate.noHome'));
  }

  return finish(manifest.trackId);
}
