import { dockerAccess } from '../core/docker-provider.js';
import { defaultHarness } from '../core/harness-contract.js';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { extractActiveProviderBlock, providerEnvironment } from '../core/codex-home.js';
import { type Finding, CompatibilityError } from '../core/compatibility.js';
import { executable } from '../core/host-requirements.js';
import { validModelCredential, runModel, type ModelRecord } from '../core/models.js';
import type { Profile } from '../core/profiles.js';
import { readLocalFile } from '../core/safe-files.js';
import { RunConfigSchema, type RunState, type RunInput, type RunConfig } from '../core/types.js';
import { canonical } from '../core/input.js';
import { seedDigest } from '../core/hash.js';
import { CatalogError } from '../core/packs.js';
import { assess, catalogPins, checkReviewedCatalog, reviewCatalog, reviewedTrackDigest, reviewTrack } from './compat-check.js';
import { loadExamManifest } from '../gate/exam-gate.js';
import type { BenchOrchestrator } from './orchestrator.js';

function codexAccess(docker: boolean, until?: number) {
  try {
    const home = path.join(os.homedir(), '.codex');
    if (docker) return dockerAccess(home, until);
    const block = extractActiveProviderBlock(readLocalFile(path.join(home, 'config.toml'), 1024 * 1024) ?? '').providerBlock;
    const provider = providerEnvironment(block);
    if (provider.missing) return false;
    if (provider.authenticated) return true;
    const auth = fs.lstatSync(path.join(home, 'auth.json'), { throwIfNoEntry: false });
    return !!(auth?.isFile() && auth.nlink === 1 && auth.size > 2);
  } catch { return false; } // Unreadable credentials cannot satisfy preflight.
}

export function diskCheck(root: string, free?: number) {
  try {
    if (free === undefined) {
      const s = fs.statfsSync(root);
      free = s.bavail * s.bsize;
    }
    return { freeBytes: free, warning: free < 5_000_000_000 ? 'disk_low' as const : null };
  } catch { return { freeBytes: null, warning: 'disk_unavailable' as const }; }
}

export function accessFindings(studio: BenchOrchestrator, input: RunInput, pinned?: RunState,
  catalog?: ReturnType<typeof reviewCatalog>): Finding[] {
  const config = RunConfigSchema.parse(input);
  const autoGrade = input.autoGrade ?? pinned?.autoGrade ?? true;
  const owner = config.oracleEnabled || (!pinned && !config.skipGate);
  const review = pinned ? undefined : catalog ?? reviewCatalog(studio);
  let judge = false;
  if (autoGrade && config.handoffQaEnabled) {
    try {
      const track = review ? reviewTrack(studio, config, review)
        : loadExamManifest(studio.trackDir(config.trackId), config.trackId);
      judge = !!track?.graders.handoffQaFile;
    } catch { /* Compatibility checks report unavailable tracks. */ }
  }
  if (pinned) {
    if (!pinned.profile) return [{ code: 'profile_missing', detail: config.profileId }];
    if (!pinned.modelPins) return [{ code: 'model_missing', detail: config.model }];
    const dir = studio.store.runDir(pinned.runId);
    return checkAccess(config, owner, judge, pinned.profile, Object.keys(pinned.modelPins).map(id => runModel(dir, pinned, id)));
  }
  const { profiles, models, until } = review!;
  return checkAccess(config, owner, judge, profiles.find(p => p.id === config.profileId), models, until);
}

function checkAccess(config: RunConfig, owner: boolean, judge: boolean, profile: Profile | undefined, models: ModelRecord[], until?: number): Finding[] {
  const auxiliary = new Set([profile?.router.model,
    owner && profile?.owner.model, judge && config.judgeModel]);
  const needed = new Set([config.model, ...auxiliary]);
  const findings: Finding[] = [];
  if (!executable('git')) findings.push({ code: 'host_tool', detail: 'git' });
  // An external CLI can use HTTP-only auxiliary models without a host Codex install.
  // An HTTP bridge for an agent still needs the selected Codex runtime.
  let codexCli = config.isolationMode === 'seatbelt' && (config.harness ?? defaultHarness) === defaultHarness;
  let codexCredentials = false;
  for (const m of models) {
    if (!needed.has(m.id)) continue;
    if (m.runner === 'codex-cli') {
      if (m.id === config.model && config.isolationMode === 'docker' && !codexAccess(true, until))
        findings.push({ code: 'credentials_missing', detail: 'Docker API' });
      if (config.isolationMode !== 'docker' || auxiliary.has(m.id)) {
        codexCli = true;
        codexCredentials = true;
      }
    } else if (m.apiKeyEnv && !validModelCredential(m.apiKeyEnv, m.runner)) findings.push({ code: 'credentials_missing', detail: m.id });
  }
  if (codexCredentials && !codexAccess(false)) findings.push({ code: 'credentials_missing', detail: 'Codex' });
  if (codexCli && !executable('codex')) findings.push({ code: 'host_tool', detail: 'codex' });
  return findings;
}

export async function preflightRun(studio: BenchOrchestrator, input: RunInput, requireAccess = true, budgetMs = 1000) {
  const started = performance.now();
  const config = RunConfigSchema.parse(input);
  const until = started + budgetMs;
  const disk = diskCheck(studio.studioRoot);
  // Leave time for the catalog to feed assessment, then for timeout delivery and serialization of the findings.
  const catalog = reviewCatalog(studio, until - 45);
  checkReviewedCatalog(studio, input, catalog);
  const track = reviewTrack(studio, config, catalog);
  if (!track && input.expectedTrackDigest !== undefined)
    reviewedTrackDigest(studio.trackDir(input.trackId), input.expectedTrackDigest);
  const revision = (snapshot: typeof catalog) => {
    if (!track) return;
    const dir = studio.trackDir(config.trackId);
    return canonical({ ...catalogPins(snapshot, config), hidden: snapshot.hidden,
      trackDigest: reviewedTrackDigest(dir, input.expectedTrackDigest), seed: seedDigest(path.join(dir, track.seedDir)) });
  };
  const before = revision(catalog);
  const findings = requireAccess ? accessFindings(studio, input, undefined, catalog) : [];
  const warnings: Finding[] = disk.warning ? [{ code: disk.warning, detail: '5 GB' }] : [];
  const deadline = new AbortController();
  let timer: NodeJS.Timeout | undefined;
  try {
    const timedOut = new Promise<null>(resolve => {
      timer = setTimeout(() => { resolve(null); deadline.abort(); }, Math.max(0, until - performance.now() - 20));
    });
    const check = await Promise.race([assess(studio, input, false, catalog, until - 30, deadline.signal, true), timedOut]);
    if (check) { findings.push(...check.findings); warnings.push(...check.warnings); }
    if (check && !findings.length && performance.now() < until) {
      // A disappeared track or an unreadable replacement also invalidates the review.
      let after: string | undefined;
      try { after = revision(reviewCatalog(studio, until)); } catch { /* No matching revision. */ }
      if (!after || after !== before)
        throw new CatalogError('The launch catalog changed. Review the selections again.', 409, 'preflightTrackChanged');
    }
    const elapsed = performance.now() - started;
    if (!check || elapsed > budgetMs) findings.push({ code: 'preflight_timeout', detail: budgetMs + ' ms' });
    return { ready: !findings.length, findings, warnings, freeBytes: disk.freeBytes, elapsedMs: Math.round(elapsed) };
  } finally { clearTimeout(timer); }
}
export async function requirePreflight(studio: BenchOrchestrator, input: RunInput, signal?: AbortSignal) {
  const result = await preflightRun(studio, input);
  if (!result.ready) throw new CompatibilityError(result.findings);
  await studio.negotiateTransport(input, signal);
  return result;
}
