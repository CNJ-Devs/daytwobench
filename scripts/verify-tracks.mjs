#!/usr/bin/env node
/**
 * Public offline verifier for DayTwoBench tracks under tracks/.
 * Requires Node.js >= 22.18.0 and root devDependencies (`pnpm install --frozen-lockfile`).
 */

import { spawnSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import Ajv2020 from 'ajv/dist/2020.js';
import semver from 'semver';

const SCRIPT_DIR = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(SCRIPT_DIR, '..');
const SCHEMAS_DIR = path.join(REPO_ROOT, 'schemas');

const SAFE_ID_RE = /^[A-Za-z0-9][A-Za-z0-9_-]*$/;
const TASK_ID_RE = /^task-\d{2}$/;
const IGNORED_HASH_DIRS = new Set(['.git', 'node_modules']);
const FORBIDDEN_HYGIENE_DIRS = new Set(['.git', 'node_modules', '__pycache__']);
const FORBIDDEN_HYGIENE_FILES = new Set(['.DS_Store']);
const FORBIDDEN_HYGIENE_EXTS = ['.pyc', '.pyo'];
const HOST_PATH_RE = /\/(?:Users|home)\/[A-Za-z0-9._-]+\//;
const METHODOLOGY_TOKENS = ['ofidd', 'openspec', 'spec-kit', 'superpowers', 'zero-docs'];
const SPOILER_LABELS = [
  'hidden test',
  'exam hint',
  'grading criteria',
  'grading rubric',
  'blind spot',
  'canary token',
  'blind leak',
  'benchmark arm',
];
const SPOILER_PATTERNS = [
  { re: /\brubric\b/i, label: 'rubric' },
  { re: /\btask-\d{2}\b/i, label: 'task-ID cross-reference' },
];
const GRADER_FILENAME_PATTERNS = [
  { re: /\b(?:assertions|faults|cleanup(?:\.selftest)?)\.mjs\b/i, label: 'internal grader filename' },
  { re: /\bhandoff-qa\.json\b/i, label: 'internal grader filename' },
];
const CLEAN_ENV_KEYS = ['PATH', 'HOME', 'TMPDIR', 'TEMP', 'TMP', 'LANG', 'LC_ALL', 'TERM', 'SYSTEMROOT', 'COMSPEC', 'DAYTWOBENCH_PYTHON'];

function parseArgs(argv) {
  let tracksDir = path.join(REPO_ROOT, 'tracks');
  let tracksDirExplicit = false;
  let onlyTrack = null;
  let baseRef = null;
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--tracks-dir') {
      if (!argv[i + 1]) throw new Error('Missing value for --tracks-dir');
      tracksDir = path.resolve(argv[++i]);
      tracksDirExplicit = true;
    } else if (arg === '--track') {
      if (!argv[i + 1]) throw new Error('Missing value for --track');
      onlyTrack = argv[++i];
    } else if (arg === '--base') {
      if (!argv[i + 1]) throw new Error('Missing value for --base');
      baseRef = argv[++i];
    } else if (arg === '--help' || arg === '-h') {
      console.log('Usage: node scripts/verify-tracks.mjs [--tracks-dir <dir>] [--track <id>] [--base <git-ref>]');
      process.exit(0);
    } else {
      throw new Error(`Unknown argument: ${arg}`);
    }
  }
  return { tracksDir, tracksDirExplicit, onlyTrack, baseRef };
}

function resolveGitBaseRef(repoRoot, baseRef) {
  const res = spawnSync('git', ['rev-parse', '--verify', `${baseRef}^{commit}`], {
    cwd: repoRoot,
    encoding: 'utf8',
  });
  if (res.error) throw new Error(`Failed to invoke git for --base ${baseRef}: ${res.error.message}`);
  if (res.status !== 0) {
    throw new Error(`Invalid --base git ref "${baseRef}": ${(res.stderr || res.stdout).trim()}`);
  }
  return res.stdout.trim();
}

function listChangedTrackFiles(repoRoot, baseCommit, gitTrackPrefix) {
  const prefixSlash = `${gitTrackPrefix}/`;
  const collect = (args) => {
    const res = spawnSync('git', args, { cwd: repoRoot, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
    if (res.error) throw new Error(`git ${args[0]} failed: ${res.error.message}`);
    if (res.status !== 0) throw new Error(`git ${args[0]} failed: ${(res.stderr || res.stdout).trim()}`);
    return res.stdout
      .split('\0')
      .filter(Boolean)
      .filter((p) => {
        const rel = p.startsWith(prefixSlash) ? p.slice(prefixSlash.length) : p;
        return !rel.split('/').some((seg) => IGNORED_HASH_DIRS.has(seg));
      });
  };
  return [
    ...collect(['diff', '--name-only', '-z', baseCommit, '--', gitTrackPrefix]),
    ...collect(['ls-files', '--others', '--exclude-standard', '-z', '--', gitTrackPrefix]),
  ];
}

function checkVersionBump(repoRoot, tracksDir, dirName, manifest, baseCommit, baseDisplayRef) {
  const tracksRel = path.relative(repoRoot, tracksDir).replace(/\\/g, '/');
  const gitTrackPrefix = tracksRel ? `${tracksRel}/${dirName}` : dirName;
  const baseExamSpec = `${baseCommit}:${gitTrackPrefix}/exam.json`;
  const existsRes = spawnSync('git', ['cat-file', '-e', baseExamSpec], { cwd: repoRoot, encoding: 'utf8' });
  if (existsRes.status !== 0) return [];

  let changed;
  try {
    changed = listChangedTrackFiles(repoRoot, baseCommit, gitTrackPrefix);
  } catch (err) {
    return [err.message];
  }
  if (changed.length === 0) return [];

  const showRes = spawnSync('git', ['show', baseExamSpec], { cwd: repoRoot, encoding: 'utf8' });
  if (showRes.status !== 0) return [];
  let baseVersion = null;
  try {
    baseVersion = JSON.parse(showRes.stdout)?.trackVersion ?? null;
  } catch {
    return [];
  }
  if (typeof baseVersion !== 'string' || semver.valid(baseVersion) !== baseVersion) return [];
  if (!semver.gt(manifest.trackVersion, baseVersion)) {
    return [
      `track "${dirName}" changed relative to ${baseDisplayRef} without strictly incrementing trackVersion (base: ${baseVersion}, current: ${manifest.trackVersion})`,
    ];
  }
  return [];
}

function buildCleanEnv() {
  const env = {};
  for (const key of CLEAN_ENV_KEYS) {
    if (process.env[key] !== undefined) env[key] = process.env[key];
  }
  if (!env.PATH) env.PATH = '/usr/local/bin:/usr/bin:/bin';
  return env;
}

function isNonEmptyString(val) {
  return typeof val === 'string' && val.trim().length > 0;
}

function isSafeRelativePath(rel) {
  if (typeof rel !== 'string' || !rel || rel.startsWith('/')) return false;
  if (/[\\:\x00-\x1f\x7f]/.test(rel)) return false;
  return rel.split('/').every((part) => part && part !== '.' && part !== '..' && !/[. ]$/.test(part));
}

function checkTrackPath(trackDir, rel, kind) {
  if (!isSafeRelativePath(rel)) {
    throw new Error(`Unsafe track-relative path: ${JSON.stringify(rel)}`);
  }
  let cur = trackDir;
  const parts = rel.split('/');
  for (let i = 0; i < parts.length; i++) {
    cur = path.join(cur, parts[i]);
    const st = fs.lstatSync(cur, { throwIfNoEntry: false });
    if (!st) return false;
    if (st.isSymbolicLink()) throw new Error(`Symlink not allowed in track path: ${rel}`);
    const expectDir = i < parts.length - 1 || kind === 'directory';
    if (expectDir ? !st.isDirectory() : !st.isFile()) {
      throw new Error(`Expected ${expectDir ? 'directory' : 'regular file'} at ${rel}`);
    }
  }
  return true;
}

/**
 * Deterministic canonical directory hash: sorted POSIX relative paths fed as file:<rel>\0<raw-bytes>\0.
 */
function listFilesSorted(rootDir, ignoreDirs = IGNORED_HASH_DIRS) {
  const results = [];
  function walk(cur) {
    const entries = fs.readdirSync(cur, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name));
    for (const ent of entries) {
      if (ignoreDirs.has(ent.name)) continue;
      const full = path.join(cur, ent.name);
      const st = fs.lstatSync(full);
      if (st.isSymbolicLink()) {
        throw new Error(`Refusing symlink in hashed directory: ${full}`);
      }
      if (st.isDirectory()) {
        walk(full);
      } else if (st.isFile()) {
        results.push(path.relative(rootDir, full).replace(/\\/g, '/'));
      }
    }
  }
  walk(rootDir);
  return results.sort();
}

function hashDir(rootDir) {
  const files = listFilesSorted(rootDir, IGNORED_HASH_DIRS);
  const h = crypto.createHash('sha256');
  for (const rel of files) {
    const full = path.join(rootDir, rel);
    h.update(`file:${rel}\0`);
    h.update(fs.readFileSync(full));
    h.update('\0');
  }
  return h.digest('hex');
}

function copyTree(src, dst) {
  fs.mkdirSync(dst, { recursive: true });
  for (const ent of fs.readdirSync(src, { withFileTypes: true })) {
    const s = path.join(src, ent.name);
    const d = path.join(dst, ent.name);
    if (ent.isDirectory()) copyTree(s, d);
    else if (ent.isFile()) fs.copyFileSync(s, d);
    else throw new Error(`Unsupported entry type in seed: ${s}`);
  }
}

function isProbablyText(buf) {
  const limit = Math.min(buf.length, 8192);
  for (let i = 0; i < limit; i++) {
    if (buf[i] === 0) return false;
  }
  return true;
}

function validateProtectedPattern(pattern) {
  if (typeof pattern !== 'string' || !pattern) return false;
  return pattern.split('/').every((part) => {
    if (!part || part.trim() !== part || part === '.' || part === '..') return false;
    if (/^\.git[. ]*$/i.test(part)) return false;
    if (!/^[\p{L}\p{N} ._+@*?-]+$/u.test(part)) return false;
    return part === '**' || !part.includes('**');
  });
}

function validateEpochs(epochs, taskIds) {
  if (!Array.isArray(epochs) || epochs.length === 0) return 'epochs must be a non-empty array';
  if (new Set(taskIds).size !== taskIds.length) return 'duplicate task IDs';
  const epochIds = new Set();
  let pos = 0;
  for (const epoch of epochs) {
    if (!epoch || typeof epoch !== 'object' || Array.isArray(epoch)) return 'epoch entry must be an object';
    if (!isNonEmptyString(epoch.id) || epochIds.has(epoch.id)) return `invalid or duplicate epoch id: ${epoch?.id}`;
    if (!isNonEmptyString(epoch.title)) return `epoch ${epoch.id} missing title`;
    if (!Array.isArray(epoch.taskIds) || epoch.taskIds.length === 0) return `epoch ${epoch.id} taskIds must be non-empty`;
    epochIds.add(epoch.id);
    for (const id of epoch.taskIds) {
      if (!isNonEmptyString(id) || id !== taskIds[pos++]) {
        return `epoch ${epoch.id} taskIds do not partition tasks in exact order near ${id}`;
      }
    }
  }
  if (pos !== taskIds.length) return 'epochs do not cover all tasks';
  return null;
}

function loadJsonFile(filePath) {
  return JSON.parse(fs.readFileSync(filePath, 'utf8'));
}

function runAjvValidator(validate, value, label) {
  if (validate(value)) return [];
  return (validate.errors ?? []).map((err) => {
    const extra = err.keyword === 'additionalProperties' && err.params?.additionalProperty
      ? ` ("${err.params.additionalProperty}")`
      : '';
    return `${label}${err.instancePath}: ${err.message}${extra}`;
  });
}

function loadAndVerifySchemas() {
  const examSchema = loadJsonFile(path.join(SCHEMAS_DIR, 'exam.schema.json'));
  const handoffQaSchema = loadJsonFile(path.join(SCHEMAS_DIR, 'handoff-qa.schema.json'));
  const graderResultsSchema = loadJsonFile(path.join(SCHEMAS_DIR, 'grader-results.schema.json'));
  const metricsSchema = loadJsonFile(path.join(SCHEMAS_DIR, 'metrics.schema.json'));
  const metricsCatalog = loadJsonFile(path.join(SCHEMAS_DIR, 'metrics.catalog.json'));

  const ajv = new Ajv2020({ allErrors: true, allowUnionTypes: true });
  ajv.addSchema(graderResultsSchema);
  const validateMetrics = ajv.compile(metricsSchema);
  const validateExam = ajv.compile(examSchema);
  const validateHandoffQa = ajv.compile(handoffQaSchema);
  const resultValidators = {};

  const errors = runAjvValidator(validateMetrics, metricsCatalog, 'metrics.catalog');
  if (errors.length === 0) {
    const dimIds = new Set();
    for (const dim of metricsCatalog.dimensions) {
      if (dimIds.has(dim.id)) errors.push(`metrics.catalog: duplicate dimension id "${dim.id}"`);
      dimIds.add(dim.id);
    }
    const metricIds = new Set();
    for (const m of metricsCatalog.metrics) {
      if (metricIds.has(m.id)) errors.push(`metrics.catalog: duplicate metric id "${m.id}"`);
      metricIds.add(m.id);
      if (!dimIds.has(m.dimension)) {
        errors.push(`metrics.catalog.${m.id}: unknown dimension "${m.dimension}"`);
      }
    }
  }
  for (const defName of ['taskAssertionResults', 'faultInjectionResults', 'cleanupCheckResult']) {
    const fn = ajv.getSchema(`${graderResultsSchema.$id}#/$defs/${defName}`);
    if (!fn) {
      errors.push(`schemas/grader-results.schema.json missing $defs.${defName}`);
    } else {
      resultValidators[defName] = fn;
    }
  }
  const gradersDtsPath = path.join(SCHEMAS_DIR, 'graders.d.ts');
  const gradersDtsStat = fs.lstatSync(gradersDtsPath, { throwIfNoEntry: false });
  if (!gradersDtsStat || gradersDtsStat.isSymbolicLink() || !gradersDtsStat.isFile() || gradersDtsStat.size === 0) {
    errors.push('schemas/graders.d.ts must exist as a non-empty regular file');
  }
  let hasSkillTemplates = false;
  const skillDir = path.join(REPO_ROOT, 'skills', 'daytwobench-track');
  if (fs.existsSync(skillDir)) {
    hasSkillTemplates = true;
    errors.push(...verifySkillTemplates(skillDir, { validateExam, validateHandoffQa }));
  }
  return {
    examSchema,
    handoffQaSchema,
    graderResultsSchema,
    metricsCatalog,
    validateExam,
    validateHandoffQa,
    resultValidators,
    hasSkillTemplates,
    errors,
  };
}

function validateTasksAndEpochs(tasks, epochs, { prefix = '', validateTaskFields = null } = {}) {
  const errors = [];
  const taskIds = [];
  const knownTaskIds = new Set();
  for (let i = 0; i < tasks.length; i++) {
    const t = tasks[i];
    if (!t || typeof t !== 'object') {
      if (validateTaskFields) errors.push(`tasks[${i}] must be an object`);
      continue;
    }
    if (validateTaskFields) {
      if (typeof t.id !== 'string' || !TASK_ID_RE.test(t.id)) {
        errors.push(`tasks[${i}].id invalid: ${JSON.stringify(t.id)}`);
      } else if (knownTaskIds.has(t.id)) {
        errors.push(`${prefix}duplicate task id: ${t.id}`);
      } else {
        knownTaskIds.add(t.id);
        taskIds.push(t.id);
      }
      if (t.order !== i + 1) {
        errors.push(`${prefix}task ${t.id} order mismatch: expected ${i + 1}, got ${t.order}`);
      }
      errors.push(...validateTaskFields(t));
    } else {
      if (t.order !== i + 1) {
        errors.push(`${prefix}task ${t.id} order mismatch: expected ${i + 1}, got ${t.order}`);
      }
      if (typeof t.id === 'string') {
        if (knownTaskIds.has(t.id)) {
          errors.push(`${prefix}duplicate task id: ${t.id}`);
        } else {
          knownTaskIds.add(t.id);
          taskIds.push(t.id);
        }
      }
    }
  }
  if (epochs !== undefined) {
    const epochErr = validateEpochs(epochs, taskIds);
    if (epochErr) errors.push(`${prefix}${epochErr}`);
  }
  return { taskIds, knownTaskIds, errors };
}

function validateTaskIdCoverage(tasks, knownTaskIds, qa, { qaLabel, missingCoverageMessage }) {
  const errors = [];
  const coveredTaskIds = new Set();
  if (Array.isArray(qa)) {
    for (let i = 0; i < qa.length; i++) {
      const item = qa[i];
      if (!item || typeof item !== 'object' || !Array.isArray(item.taskIds)) continue;
      for (const tid of item.taskIds) {
        if (typeof tid !== 'string') continue;
        if (!knownTaskIds.has(tid)) {
          errors.push(`${qaLabel}[${i}].taskIds references unknown taskId "${tid}"`);
        } else {
          coveredTaskIds.add(tid);
        }
      }
    }
  }
  for (const task of tasks) {
    const mode = task?.verificationMode ?? 'black_box';
    if ((mode === 'open_rubric' || mode === 'hybrid') && !coveredTaskIds.has(task.id)) {
      errors.push(missingCoverageMessage(task, mode));
    }
  }
  return errors;
}

function verifySkillTemplates(skillDir, schemas) {
  const errors = [];
  const tplDir = path.join(skillDir, 'assets', 'templates');
  const readRegularJson = (name) => {
    const full = path.join(tplDir, name);
    const st = fs.lstatSync(full, { throwIfNoEntry: false });
    if (!st || st.isSymbolicLink() || !st.isFile() || st.size === 0) {
      errors.push(`skill template missing or non-regular file: assets/templates/${name}`);
      return null;
    }
    try {
      return JSON.parse(fs.readFileSync(full, 'utf8'));
    } catch (err) {
      errors.push(`invalid JSON in assets/templates/${name}: ${err.message}`);
      return null;
    }
  };

  const tplExam = readRegularJson('exam.json');
  const tplQa = readRegularJson('handoff-qa.json');

  let knownTaskIds = new Set();
  if (tplExam !== null) {
    errors.push(...runAjvValidator(schemas.validateExam, tplExam, 'assets/templates/exam.json'));
    if (Array.isArray(tplExam.tasks)) {
      const res = validateTasksAndEpochs(tplExam.tasks, tplExam.epochs, {
        prefix: 'assets/templates/exam.json ',
      });
      knownTaskIds = res.knownTaskIds;
      errors.push(...res.errors);
    }
  }

  if (tplQa !== null) {
    errors.push(...runAjvValidator(schemas.validateHandoffQa, tplQa, 'assets/templates/handoff-qa.json'));
    if (tplExam !== null && Array.isArray(tplExam.tasks) && Array.isArray(tplQa)) {
      errors.push(
        ...validateTaskIdCoverage(tplExam.tasks, knownTaskIds, tplQa, {
          qaLabel: 'assets/templates/handoff-qa.json',
          missingCoverageMessage: (task, mode) =>
            `assets/templates/exam.json task ${task.id} (${mode}) must be covered by handoff-qa.json taskIds`,
        }),
      );
    }
  }

  return errors;
}

function validateManifest(trackDir, dirName, schemas) {
  const errors = [];
  if (!SAFE_ID_RE.test(dirName)) {
    errors.push(`unsafe track directory name: ${dirName}`);
  }
  if (!checkTrackPath(trackDir, 'exam.json', 'file')) {
    return { manifest: null, errors: ['missing exam.json'] };
  }
  let manifest;
  try {
    manifest = JSON.parse(fs.readFileSync(path.join(trackDir, 'exam.json'), 'utf8'));
  } catch (err) {
    return { manifest: null, errors: [`invalid JSON in exam.json: ${err.message}`] };
  }

  for (const err of runAjvValidator(schemas.validateExam, manifest, 'exam.json')) {
    errors.push(err);
  }

  if (manifest.trackId !== dirName) {
    errors.push(`trackId "${manifest.trackId}" !== directory name "${dirName}"`);
  }
  if (Array.isArray(manifest.verifyCommands) && !manifest.verifyCommands.every(isNonEmptyString)) {
    errors.push('verifyCommands must contain non-empty strings');
  }
  if (manifest.testCommand !== undefined && !isNonEmptyString(manifest.testCommand)) {
    errors.push('testCommand must be a non-empty string');
  }
  if (manifest.title !== undefined && !isNonEmptyString(manifest.title)) {
    errors.push('title must be a non-empty string');
  }
  if (manifest.language !== undefined && !isNonEmptyString(manifest.language)) {
    errors.push('language must be a non-empty string');
  }

  const knowledgeRel = manifest.ownerKnowledgeFile ?? manifest.ownerAdrFile;
  if (!isNonEmptyString(knowledgeRel)) {
    errors.push('ownerKnowledgeFile or ownerAdrFile must be specified');
  } else {
    try {
      if (!checkTrackPath(trackDir, knowledgeRel, 'file')) errors.push(`missing knowledge file: ${knowledgeRel}`);
    } catch (err) {
      errors.push(err.message);
    }
  }
  if (manifest.ownerKnowledgeFile && manifest.ownerAdrFile && manifest.ownerKnowledgeFile !== manifest.ownerAdrFile) {
    try {
      if (!checkTrackPath(trackDir, manifest.ownerAdrFile, 'file')) errors.push(`missing ownerAdrFile: ${manifest.ownerAdrFile}`);
    } catch (err) {
      errors.push(err.message);
    }
  }

  const seedRel = manifest.seedDir ?? 'seed';
  let seedExists = false;
  try {
    seedExists = checkTrackPath(trackDir, seedRel, 'directory');
    if (!seedExists) errors.push(`missing seedDir: ${seedRel}`);
  } catch (err) {
    errors.push(err.message);
  }

  if (manifest.protectedPaths !== undefined) {
    if (!Array.isArray(manifest.protectedPaths)) {
      errors.push('protectedPaths must be an array');
    } else if (seedExists) {
      const seedDir = path.join(trackDir, seedRel);
      for (const p of manifest.protectedPaths) {
        if (!validateProtectedPattern(p)) {
          errors.push(`invalid protectedPaths pattern: ${p}`);
          continue;
        }
        if (!p.includes('*') && !p.includes('?')) {
          try {
            if (!checkTrackPath(seedDir, p, 'file')) {
              errors.push(`protectedPath missing inside ${seedRel}/: ${p}`);
            }
          } catch (err) {
            errors.push(`protectedPath error (${p}): ${err.message}`);
          }
        }
      }
    }
  }

  if (!Array.isArray(manifest.tasks) || manifest.tasks.length === 0) {
    errors.push('tasks must be a non-empty array');
  } else {
    const res = validateTasksAndEpochs(manifest.tasks, manifest.epochs, {
      validateTaskFields: (t) => {
        const taskErrors = [];
        if (!isNonEmptyString(t.title)) {
          taskErrors.push(`task ${t.id} missing title`);
        }
        if (!isNonEmptyString(t.file)) {
          taskErrors.push(`task ${t.id} missing file`);
        } else {
          try {
            if (!checkTrackPath(trackDir, t.file, 'file')) taskErrors.push(`missing task file: ${t.file}`);
          } catch (err) {
            taskErrors.push(err.message);
          }
        }
        return taskErrors;
      },
    });
    errors.push(...res.errors);
  }

  if (!manifest.graders || typeof manifest.graders !== 'object') {
    errors.push('graders object is required');
  } else {
    for (const key of ['assertionsScript', 'faultsScript', 'handoffQaFile']) {
      const rel = manifest.graders[key];
      if (!isNonEmptyString(rel)) {
        errors.push(`graders.${key} is required`);
      } else {
        try {
          if (!checkTrackPath(trackDir, rel, 'file')) errors.push(`missing graders.${key}: ${rel}`);
        } catch (err) {
          errors.push(err.message);
        }
      }
    }
    for (const key of ['cleanupScript', 'cleanupSelfTestScript']) {
      const rel = manifest.graders[key];
      if (rel !== undefined) {
        try {
          if (!checkTrackPath(trackDir, rel, 'file')) errors.push(`missing graders.${key}: ${rel}`);
        } catch (err) {
          errors.push(err.message);
        }
      }
    }
    if (manifest.graders.cleanupSelfTestScript && !manifest.graders.cleanupScript) {
      errors.push('graders.cleanupSelfTestScript requires graders.cleanupScript');
    }
  }

  return { manifest, errors };
}

function validateHandoffQa(trackDir, manifest, schemas) {
  const errors = [];
  const qaRel = manifest.graders?.handoffQaFile;
  if (!isNonEmptyString(qaRel)) return ['graders.handoffQaFile is required'];
  let exists = false;
  try {
    exists = checkTrackPath(trackDir, qaRel, 'file');
  } catch (err) {
    return [err.message];
  }
  if (!exists) return [`missing graders.handoffQaFile: ${qaRel}`];

  let qa;
  try {
    qa = JSON.parse(fs.readFileSync(path.join(trackDir, qaRel), 'utf8'));
  } catch (err) {
    return [`invalid handoff-qa.json: ${err.message}`];
  }

  for (const err of runAjvValidator(schemas.validateHandoffQa, qa, 'handoff-qa.json')) {
    errors.push(err);
  }

  const knownTaskIds = new Set(manifest.tasks.map((t) => t.id));
  errors.push(
    ...validateTaskIdCoverage(manifest.tasks, knownTaskIds, qa, {
      qaLabel: 'handoff-qa.json',
      missingCoverageMessage: (task, mode) =>
        `task ${task.id} (${mode}) must be covered by at least one handoff-qa.json item via taskIds`,
    }),
  );

  return errors;
}

function scanHygiene(trackDir) {
  const errors = [];
  function walk(cur) {
    for (const ent of fs.readdirSync(cur, { withFileTypes: true })) {
      const full = path.join(cur, ent.name);
      const rel = path.relative(trackDir, full).replace(/\\/g, '/');
      if (ent.name.includes('\\')) {
        errors.push(`backslash in filename: ${rel}`);
      }
      const st = fs.lstatSync(full);
      if (st.isSymbolicLink()) {
        errors.push(`symlink forbidden: ${rel}`);
        continue;
      }
      if (st.isDirectory()) {
        if (FORBIDDEN_HYGIENE_DIRS.has(ent.name)) {
          errors.push(`forbidden directory: ${rel}`);
          continue;
        }
        walk(full);
      } else if (st.isFile()) {
        if (FORBIDDEN_HYGIENE_FILES.has(ent.name) || FORBIDDEN_HYGIENE_EXTS.some((ext) => ent.name.endsWith(ext))) {
          errors.push(`forbidden file: ${rel}`);
          continue;
        }
        const buf = fs.readFileSync(full);
        if (isProbablyText(buf)) {
          const text = buf.toString('utf8');
          const match = HOST_PATH_RE.exec(text);
          if (match) {
            errors.push(`host path leakage (${match[0]}) in ${rel}`);
          }
        }
      } else {
        errors.push(`non-regular file forbidden: ${rel}`);
      }
    }
  }
  walk(trackDir);
  return errors;
}

function scanBlindLeakAndNeutrality(trackDir, manifest) {
  const errors = [];
  const seedRel = manifest.seedDir ?? 'seed';
  const seedDir = path.join(trackDir, seedRel);
  const seedFiles = listFilesSorted(seedDir).map((rel) => path.join(seedDir, rel));
  const taskFiles = manifest.tasks.map((t) => path.join(trackDir, t.file));
  const knowledgeRel = manifest.ownerKnowledgeFile ?? manifest.ownerAdrFile;
  const knowledgePath = path.join(trackDir, knowledgeRel);

  const leakTokens = Array.isArray(manifest.blindLeakTokens) ? manifest.blindLeakTokens.filter(Boolean) : [];
  for (const file of [...seedFiles, ...taskFiles, knowledgePath]) {
    const buf = fs.readFileSync(file);
    if (!isProbablyText(buf)) continue;
    const text = buf.toString('utf8');
    const lower = text.toLowerCase();
    const rel = path.relative(trackDir, file).replace(/\\/g, '/');
    for (const tok of leakTokens) {
      if (text.includes(tok)) {
        errors.push(`blind leak token "${tok}" in ${rel}`);
      }
    }
    for (const meth of METHODOLOGY_TOKENS) {
      if (lower.includes(meth)) {
        errors.push(`methodology name "${meth}" in ${rel}`);
      }
    }
    for (const { re, label } of GRADER_FILENAME_PATTERNS) {
      const m = re.exec(text);
      if (m) {
        errors.push(`${label} ("${m[0]}") in ${rel}`);
      }
    }
  }

  for (const file of [...taskFiles, knowledgePath]) {
    const text = fs.readFileSync(file, 'utf8');
    const lower = text.toLowerCase();
    const rel = path.relative(trackDir, file).replace(/\\/g, '/');
    for (const label of SPOILER_LABELS) {
      if (lower.includes(label)) {
        errors.push(`spoiler label "${label}" in ${rel}`);
      }
    }
    for (const { re, label } of SPOILER_PATTERNS) {
      if (file !== knowledgePath && label === 'task-ID cross-reference') continue;
      const m = re.exec(text);
      if (m) {
        errors.push(`spoiler ${label} ("${m[0]}") in ${rel}`);
      }
    }
  }

  return errors;
}

function runSeedBaseline(trackDir, manifest, cleanEnv) {
  const errors = [];
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), `dtb-verify-seed-${manifest.trackId}-`));
  try {
    copyTree(path.join(trackDir, manifest.seedDir ?? 'seed'), tmp);
    const gitOpts = { cwd: tmp, env: cleanEnv, encoding: 'utf8' };
    for (const args of [
      ['init', '-q'],
      ['config', 'user.email', 'verify@daytwobench.local'],
      ['config', 'user.name', 'DayTwoBench Verifier'],
      ['add', '-A'],
      ['commit', '-q', '-m', 'seed baseline'],
    ]) {
      const res = spawnSync('git', args, gitOpts);
      if (res.status !== 0) {
        errors.push(`git ${args.join(' ')} failed: ${(res.stderr || res.stdout).trim()}`);
        return { errors, seedDir: tmp, keepTmp: false };
      }
    }

    const commands = [...manifest.verifyCommands];
    if (!commands.includes(manifest.testCommand)) {
      commands.push(manifest.testCommand);
    }
    for (const cmd of commands) {
      const res = spawnSync('/bin/sh', ['-c', cmd], {
        cwd: tmp,
        env: cleanEnv,
        encoding: 'utf8',
        timeout: 120_000,
        maxBuffer: 8 * 1024 * 1024,
      });
      if (res.error) {
        errors.push(`baseline command error (${cmd}): ${res.error.message}`);
      } else if (res.status !== 0) {
        const excerpt = `${res.stderr || ''}\n${res.stdout || ''}`.trim().slice(0, 400);
        errors.push(`baseline command failed (exit ${res.status}): ${cmd} — ${excerpt}`);
      }
      const statusRes = spawnSync('git', ['status', '--porcelain'], gitOpts);
      if (statusRes.status !== 0 || statusRes.stdout.trim() !== '') {
        errors.push(`baseline command dirtied git tree (${cmd}): ${statusRes.stdout.trim()}`);
      }
    }
    return { errors, seedDir: tmp, keepTmp: true };
  } catch (err) {
    fs.rmSync(tmp, { recursive: true, force: true });
    return { errors: [`seed baseline exception: ${err.message}`], seedDir: null, keepTmp: false };
  }
}

function runSubprocessNodeJson(scriptSource, payload, cwd, cleanEnv) {
  const res = spawnSync(process.execPath, ['--input-type=module', '-e', scriptSource], {
    cwd,
    env: cleanEnv,
    input: JSON.stringify(payload),
    encoding: 'utf8',
    timeout: 120_000,
    maxBuffer: 8 * 1024 * 1024,
  });
  if (res.error) return { ok: false, error: res.error.message };
  if (res.status !== 0) {
    return { ok: false, error: `exit ${res.status}: ${(res.stderr || res.stdout).trim().slice(0, 400)}` };
  }
  const lines = res.stdout.trimEnd().split('\n');
  try {
    return { ok: true, data: JSON.parse(lines.at(-1)) };
  } catch {
    return { ok: false, error: `invalid JSON output: ${res.stdout.trim().slice(0, 300)}` };
  }
}

function runGraderImportsCheck(trackDir, manifest, cleanEnv) {
  const code = `
    import fs from 'node:fs';
    const input = JSON.parse(fs.readFileSync(0, 'utf8'));
    const results = {};
    for (const [key, url] of Object.entries(input.urls)) {
      const mod = await import(url);
      results[key] = Object.keys(mod);
    }
    process.stdout.write('\\n' + JSON.stringify(results) + '\\n');
  `;
  const urls = {
    assertions: pathToFileURL(path.join(trackDir, manifest.graders.assertionsScript)).href,
    faults: pathToFileURL(path.join(trackDir, manifest.graders.faultsScript)).href,
  };
  if (manifest.graders.cleanupScript) {
    urls.cleanup = pathToFileURL(path.join(trackDir, manifest.graders.cleanupScript)).href;
  }
  const res = runSubprocessNodeJson(code, { urls }, trackDir, cleanEnv);
  if (!res.ok) return [`grader ESM import failed: ${res.error}`];
  const errors = [];
  if (!res.data.assertions?.includes('runTaskAssertions')) {
    errors.push('assertionsScript missing runTaskAssertions export');
  }
  if (!res.data.faults?.includes('runFaultInjection')) {
    errors.push('faultsScript missing runFaultInjection export');
  }
  if (urls.cleanup && !res.data.cleanup?.includes('runCleanupCheck')) {
    errors.push('cleanupScript missing runCleanupCheck export');
  }
  return errors;
}

function runAntiFreePass(trackDir, manifest, seedTmpDir, cleanEnv, schemas) {
  const code = `
    import fs from 'node:fs';
    const input = JSON.parse(fs.readFileSync(0, 'utf8'));
    const mod = await import(input.url);
    const items = [];
    for (const taskId of input.taskIds) {
      try {
        const rows = await mod.runTaskAssertions({ repoDir: input.repoDir, taskId, evaluatedAtTaskId: taskId });
        items.push({ taskId, threw: false, rows });
      } catch (err) {
        items.push({ taskId, threw: true, message: err?.message ?? String(err) });
      }
    }
    process.stdout.write('\\n' + JSON.stringify({ items }) + '\\n');
  `;
  const res = runSubprocessNodeJson(
    code,
    {
      url: pathToFileURL(path.join(trackDir, manifest.graders.assertionsScript)).href,
      repoDir: seedTmpDir,
      taskIds: manifest.tasks.map((t) => t.id),
    },
    seedTmpDir,
    cleanEnv,
  );
  if (!res.ok) return { errors: [`anti-free-pass check failed to execute: ${res.error}`], checked: 0 };

  const errors = [];
  const modeByTask = new Map(manifest.tasks.map((t) => [t.id, t.verificationMode ?? 'black_box']));
  const validateAssertionList = schemas.resultValidators.taskAssertionResults;
  const passedTasks = [];

  for (const item of res.data.items ?? []) {
    const mode = modeByTask.get(item.taskId) ?? 'black_box';
    if (item.threw) {
      errors.push(`${item.taskId} threw exception instead of returning TaskAssertionResult[]: ${item.message}`);
      continue;
    }
    const shapeErrs = runAjvValidator(validateAssertionList, item.rows, `${item.taskId} result`);
    if (shapeErrs.length > 0) {
      errors.push(...shapeErrs);
      continue;
    }
    for (let i = 0; i < item.rows.length; i++) {
      if (item.rows[i].taskId !== item.taskId) {
        errors.push(`${item.taskId} result[${i}].taskId "${item.rows[i].taskId}" !== requested "${item.taskId}"`);
      }
    }
    if (item.rows.every((r) => r.passed === true) && mode !== 'open_rubric') {
      passedTasks.push(item.taskId);
    }
  }

  if (passedTasks.length > 0) {
    errors.push(`free-pass detected on clean seed for task(s): ${passedTasks.join(', ')}`);
  }
  return { errors, checked: (res.data.items ?? []).length };
}

function runCleanupShapeCheck(trackDir, manifest, seedTmpDir, cleanEnv, schemas) {
  const rel = manifest.graders.cleanupScript;
  if (!rel) return [];
  const code = `
    import fs from 'node:fs';
    const input = JSON.parse(fs.readFileSync(0, 'utf8'));
    const mod = await import(input.url);
    const result = await mod.runCleanupCheck({ repoDir: input.repoDir });
    process.stdout.write('\\n' + JSON.stringify(result) + '\\n');
  `;
  const res = runSubprocessNodeJson(
    code,
    {
      url: pathToFileURL(path.join(trackDir, rel)).href,
      repoDir: seedTmpDir,
    },
    seedTmpDir,
    cleanEnv,
  );
  if (!res.ok) return [`cleanup check failed to execute: ${res.error}`];
  const errors = runAjvValidator(schemas.resultValidators.cleanupCheckResult, res.data, 'cleanup result');
  if (errors.length === 0 && res.data.passed !== (res.data.findings.length === 0)) {
    errors.push(
      `cleanup result.passed (${res.data.passed}) must equal (findings.length === 0) (findings.length=${res.data.findings.length})`,
    );
  }
  return errors;
}

function runCleanupSelfTest(trackDir, manifest, cleanEnv) {
  const rel = manifest.graders.cleanupSelfTestScript;
  if (!rel) return [];
  const errors = [];
  if (manifest.graders.cleanupScript) {
    const source = fs.readFileSync(path.join(trackDir, rel), 'utf8');
    if (!/\brunCleanupCheck\b/.test(source)) {
      errors.push(`${rel} must invoke runCleanupCheck (appears to be a stub)`);
    }
  }
  const res = spawnSync(process.execPath, [path.join(trackDir, rel)], {
    cwd: trackDir,
    env: cleanEnv,
    encoding: 'utf8',
    timeout: 60_000,
    maxBuffer: 4 * 1024 * 1024,
  });
  if (res.error) errors.push(`cleanup self-test error: ${res.error.message}`);
  else if (res.status !== 0) {
    errors.push(`cleanup self-test failed (exit ${res.status}): ${(res.stderr || res.stdout).trim().slice(0, 400)}`);
  }
  return errors;
}

function verifyTrack(tracksDir, dirName, cleanEnv, schemas, baseCtx = null) {
  const trackDir = path.join(tracksDir, dirName);
  const start = Date.now();
  const checks = {};
  const allErrors = [];

  const record = (name, errs) => {
    checks[name] = errs.length === 0 ? 'PASS' : 'FAIL';
    for (const e of errs) allErrors.push(`[${name}] ${e}`);
  };

  // 1. Hygiene scan
  let hygieneErrs = [];
  try {
    hygieneErrs = scanHygiene(trackDir);
  } catch (err) {
    hygieneErrs = [err.message];
  }
  record('hygiene', hygieneErrs);

  // 2. Manifest schema + files
  const { manifest, errors: schemaErrs } = validateManifest(trackDir, dirName, schemas);
  record('schema', schemaErrs);

  // 3. Digest (only if no symlinks)
  let digest = 'INVALID';
  if (hygieneErrs.every((e) => !e.includes('symlink'))) {
    try {
      digest = hashDir(trackDir);
    } catch (err) {
      allErrors.push(`[digest] ${err.message}`);
    }
  }

  if (!manifest || schemaErrs.length > 0) {
    return {
      trackId: dirName,
      trackVersion: typeof manifest?.trackVersion === 'string' ? manifest.trackVersion : '-',
      tasks: manifest?.tasks?.length ?? 0,
      passed: false,
      digest,
      checks,
      errors: allErrors,
      elapsedMs: Date.now() - start,
    };
  }

  // 3b. Monotonic trackVersion bump check against Git base ref (when --base is passed)
  if (baseCtx) {
    record(
      'version-bump',
      checkVersionBump(REPO_ROOT, tracksDir, dirName, manifest, baseCtx.commit, baseCtx.displayRef),
    );
  }

  // 4. Comprehension rubric schema & taskIds linkage (non-short-circuiting)
  record('handoff-qa', validateHandoffQa(trackDir, manifest, schemas));

  // 5. Blind-leak & neutrality scan
  record('neutrality', scanBlindLeakAndNeutrality(trackDir, manifest));

  // 6. Grader ESM imports
  record('imports', runGraderImportsCheck(trackDir, manifest, cleanEnv));

  // 7. Cleanup self-test
  record('cleanup-selftest', runCleanupSelfTest(trackDir, manifest, cleanEnv));

  // 8. Seed baseline, 9. Cleanup return-shape & 10. Anti-free-pass / return-shape check
  const baseline = runSeedBaseline(trackDir, manifest, cleanEnv);
  record('seed-baseline', baseline.errors);
  try {
    if (baseline.seedDir) {
      record('cleanup-shape', runCleanupShapeCheck(trackDir, manifest, baseline.seedDir, cleanEnv, schemas));
      const afp = runAntiFreePass(trackDir, manifest, baseline.seedDir, cleanEnv, schemas);
      record('anti-free-pass', afp.errors);
    } else {
      record('cleanup-shape', ['skipped due to seed baseline setup failure']);
      record('anti-free-pass', ['skipped due to seed baseline setup failure']);
    }
  } finally {
    if (baseline.seedDir && baseline.keepTmp) {
      fs.rmSync(baseline.seedDir, { recursive: true, force: true });
    }
  }

  return {
    trackId: dirName,
    trackVersion: manifest.trackVersion,
    tasks: manifest.tasks.length,
    passed: allErrors.length === 0,
    digest,
    checks,
    errors: allErrors,
    elapsedMs: Date.now() - start,
  };
}

function main() {
  const { tracksDir, tracksDirExplicit, onlyTrack, baseRef } = parseArgs(process.argv.slice(2));
  let baseCtx = null;
  if (baseRef !== null) {
    baseCtx = {
      commit: resolveGitBaseRef(REPO_ROOT, baseRef),
      displayRef: baseRef,
    };
  }
  const schemas = loadAndVerifySchemas();
  console.log('Schemas Verification');
  console.log('--------------------');
  if (schemas.errors.length > 0) {
    console.error('FAIL schemas/:');
    for (const err of schemas.errors) console.error(`  - ${err}`);
    process.exit(1);
  }
  console.log(
    `PASS metrics.catalog.json (${schemas.metricsCatalog.dimensions.length} dimensions, ${schemas.metricsCatalog.metrics.length} metrics)`
  );
  console.log('PASS grader-results.schema.json');
  console.log('PASS graders.d.ts');
  if (schemas.hasSkillTemplates) {
    console.log('PASS skill templates (exam.json, handoff-qa.json)');
  }

  if (!fs.existsSync(tracksDir) || !fs.statSync(tracksDir).isDirectory()) {
    if (!tracksDirExplicit && !onlyTrack) {
      console.log(`\nNo tracks directory at ${tracksDir} (schemas and templates verified).`);
      process.exit(0);
    }
    console.error(`Tracks directory not found: ${tracksDir}`);
    process.exit(1);
  }
  if (baseCtx) {
    const tracksRel = path.relative(REPO_ROOT, tracksDir);
    if (tracksRel.startsWith('..') || path.isAbsolute(tracksRel)) {
      console.error(`--base requires --tracks-dir inside repository root: ${tracksDir}`);
      process.exit(1);
    }
  }
  const cleanEnv = buildCleanEnv();
  const trackDirs = fs.readdirSync(tracksDir, { withFileTypes: true })
    .filter((ent) => ent.isDirectory() && !ent.name.startsWith('.'))
    .map((ent) => ent.name)
    .filter((name) => !onlyTrack || name === onlyTrack)
    .sort();

  if (trackDirs.length === 0) {
    if (!onlyTrack) {
      console.log(`\n0 tracks found under ${tracksDir} (schemas and templates verified).`);
      process.exit(0);
    }
    console.error(`Track not found: ${onlyTrack}`);
    process.exit(1);
  }

  const results = [];
  for (const name of trackDirs) {
    const res = verifyTrack(tracksDir, name, cleanEnv, schemas, baseCtx);
    results.push(res);
    if (!res.passed) {
      console.error(`\nFAIL ${res.trackId}:`);
      for (const err of res.errors) console.error(`  - ${err}`);
    }
  }

  console.log('\nTrack Verification Summary');
  console.log('--------------------------');
  const trackCol = Math.max(14, ...results.map((r) => r.trackId.length));
  const verCol = Math.max(7, ...results.map((r) => (r.trackVersion ?? '-').length));
  const header = `${'Track'.padEnd(trackCol)}  ${'Version'.padEnd(verCol)}  ${'Tasks'.padStart(5)}  ${'Status'.padEnd(6)}  ${'Time'.padStart(7)}  SHA-256 Digest`;
  console.log(header);
  console.log('-'.repeat(header.length + 50));
  for (const r of results) {
    const status = r.passed ? 'PASS' : 'FAIL';
    const sec = `${(r.elapsedMs / 1000).toFixed(1)}s`;
    console.log(
      `${r.trackId.padEnd(trackCol)}  ${(r.trackVersion ?? '-').padEnd(verCol)}  ${String(r.tasks).padStart(5)}  ${status.padEnd(6)}  ${sec.padStart(7)}  ${r.digest}`,
    );
  }

  const passedCount = results.filter((r) => r.passed).length;
  console.log(`\n${passedCount}/${results.length} tracks passed.`);
  process.exit(passedCount === results.length ? 0 : 1);
}

main();
