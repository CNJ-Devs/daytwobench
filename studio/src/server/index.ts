import { describe, DiagnosticError, type DiagnosticCode, type MessageParams } from '../core/diagnostics.js';
import { canonical, markdownLimit, profileDigest } from '../core/provenance.js';
import { reportSource } from '../core/track-identity.js';
import { defaultHarness } from '../core/harness-contract.js';
import { isRecord, readUtf8 } from '../core/input.js';
import { accessFindings, preflightRun, requirePreflight } from '../engine/preflight.js';
import { branchTargets, parentDigest, reserveBranch } from '../engine/branch.js';
import { pruneRun } from '../engine/prune.js';
import { cancelQueued, queuedMember, dispatch, recoverWorkspace, recoverWorker, recoverForeground,
  resumeRequest, resumeTargets, retryRequest } from '../engine/detached.js';
import { foregroundOwner, locked } from '../core/ownership-lock.js';
import { contactWorker, hasWorker, workerRecord } from '../core/worker-channel.js';
import { assetRoot } from '../core/workspace.js';
import { cloneWorkflow } from '../adapters/materialize.js';
import { CompatibilityError } from '../core/compatibility.js';
import { assess, requirementCheck, trackFacts } from '../engine/compat-check.js';
import { launchSuite } from '../engine/suite.js';
import { Overrides, CatalogKind } from '../core/overrides.js';
import { draftJson, SetEditor } from '../core/set-editor.js';
import { OperatorNotes } from '../core/operator-notes.js';
import { requireValid } from '../core/packs.js';
import fs from 'node:fs';
import http from 'node:http';
import { z, ZodError } from 'zod';
import { gradeRequest } from '../grader/runner.js';
import { displayPath, publicJson } from '../core/public-output.js';
import { BUILTIN_PROFILE_IDS, DEFAULT_PROFILE_ID, ProfileError, ProfileStore } from '../core/profiles.js';
import { matchesStopProof, studioIdentity } from '../core/studio-service.js';
import { runProgress, pendingQuestions, isLiveRun, isTerminalRun, canRetryRun } from '../core/run-progress.js';
import { hashBuffer, hashDir, seedDigest } from '../core/hash.js';
import { dockerHealth } from '../core/docker.js';
import { ReplySchema, submitReply } from '../oracle/human-inbox.js';
import { sha256Pattern } from '../core/patterns.js';
import { inspectForge, prPatch } from '../forge/inspect.js';
import { readLocalFile } from '../core/safe-files.js';
import { HarnessStore, detectHarness } from '../core/harness-registry.js';
import { harnessCatalog, describeHarness } from '../core/harness-runtime.js';
import {
  exogentDiscoveryScopeKey,
  exogentKindForHarness,
  getExogentDiscovery,
  probeExogentQuotas,
  type ExogentDiscoveryOptions,
} from '../core/exogent-discovery.js';
import { ModelStore } from '../core/models.js';
import { publicModel, type CatalogResponses, type ForgeData, type RunDetail } from './responses.js';
import { importTrack, customRoot } from '../core/catalog.js';
import { draftLimit } from '../core/input-limits.js';
import { CatalogError, packLimits } from '../core/packs.js';
import { canEvaluate } from '../grader/horizon.js';
import path from 'node:path';
import { AdapterUnavailableError, checkAdapterReadiness, getAdapterReadiness } from '../adapters/registry.js';
import { isWorkflowAdapter } from '../adapters/declarative.js';
import { ToolId, ToolStore } from '../core/tools.js';
import { EntryId, Sandbox } from '../core/catalog-schema.js';
import { redactSecrets } from '../core/codex-home.js';
import { ArmIdSchema, BUILTIN_ARM_IDS, LaunchRequestSchema, type StudioEvent } from '../core/types.js';
import { BenchOrchestrator } from '../engine/orchestrator.js';
import { checkCatalogTrack, loadExamManifest } from '../gate/exam-gate.js';
import { estimateRun } from '../core/run-cost.js';
import { checkTaskRevision, commandText, taskEvidence } from './task-evidence.js';
import { isFiltered, parseView, queryView, viewBodyLimit, viewIndex, ViewError } from '../grader/view-model.js';
import { reportView, viewMarkdown, exportFromReports } from '../grader/view-output.js';
import { aggregate, selectReports } from '../grader/aggregate.js';
import { publicationFiles } from '../grader/publication.js';
import { encoded, encodeFigures } from '../core/evidence-archive.js';
import { readVerdict } from '../core/bundle.js';
import { reportLocale } from '../core/locales.js';
import { reportDigest, reportLocales } from '../grader/report.js';

const requestKey = z.string().uuid().toLowerCase().optional();
const MIME: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
  '.woff2': 'font/woff2',
};

// Leave room for 99 tickets, knowledge and metadata, within the evaluation pack budget.
// JSON escaping expands newlines and quotes on the wire. Count the decoded
// text independently, then SetEditor verifies the complete materialized pack.
function checkDraftSize(body: Record<string, unknown>) {
  let remaining = packLimits.bytes;
  const visit = (value: unknown, depth: number) => {
    if (depth > 32) throw new DiagnosticError('error.body');
    if (typeof value === 'string') remaining -= Buffer.byteLength(value);
    else if (value && typeof value === 'object') {
      for (const key in value) if (Object.hasOwn(value, key)) visit((value as Record<string, unknown>)[key], depth + 1);
    }
    if (remaining < 0) throw new CatalogError(describe('error.body'), 413, 'error.body');
  };
  visit(body, 0);
}
async function readJsonBody(req: http.IncomingMessage, limit = 2 * 1024 * 1024) {
  // Keep the socket alive for the error response if the limit is reached mid-upload.
  const stream = req.iterator({ destroyOnReturn: false });
  try {
    const raw = await readUtf8(stream, limit, () => limit === draftLimit || limit === viewBodyLimit
      ? new CatalogError(describe('error.body'), 413, 'error.body') : new DiagnosticError('error.body'), () => new DiagnosticError('error.badJson'));
    let value: unknown;
    try { value = raw.length ? JSON.parse(raw) : {}; }
    catch { throw new DiagnosticError('error.badJson'); }
    if (!isRecord(value)) throw new DiagnosticError('error.badJson');
    if (limit === draftLimit && Buffer.byteLength(raw) > packLimits.bytes) checkDraftSize(value);
    return value;
  } finally { req.resume(); }
}

function responseClient(res: http.ServerResponse) {
  const client = new AbortController();
  const disconnect = () => client.abort();
  res.once('close', disconnect);
  if (res.destroyed || res.closed) disconnect();
  return { signal: client.signal, release: () => res.off('close', disconnect) };
}

function publicEvent(ev: StudioEvent) {
  if (ev.type !== 'codex.event') return ev;
  // Deliberately exclude raw command output and internal provider details from the UI.
  const payload = ev.payload as { type?: string; phase?: unknown; item?: { type?: string; text?: unknown; command?: unknown; exit_code?: number } };
  const item = payload?.item;
  const command = commandText(item?.command);
  const phase = payload?.phase === 'rework' || payload?.phase === 'delivery' ? payload.phase : undefined;
  return { ...ev, payload: { type: payload?.type, phase, item: item && {
    type: item.type, text: item.type === 'agent_message' && typeof item.text === 'string' ? redactSecrets(item.text).slice(0, 2000) : undefined,
    command: command && redactSecrets(command).slice(0, 500), exit_code: item.exit_code,
  } } };
}

export function createStudioServer(studioRoot: string, opts: {
  managed?: boolean;
  detached?: boolean;
  orchestrator?: BenchOrchestrator;
  tracksDir?: string;
  workflowsDir?: string;
  discovery?: ExogentDiscoveryOptions;
} = {}) {
  const orchestrator = opts.orchestrator ?? new BenchOrchestrator(studioRoot, opts.tracksDir, {}, opts.workflowsDir);
  const profiles = new ProfileStore(studioRoot);
  const tools = new ToolStore(studioRoot);
  const harnesses = new HarnessStore(studioRoot);
  const models = new ModelStore(studioRoot);
  for (const record of harnesses.list().filter(r => describeHarness(r).origin === 'builtin'))
    void detectHarness(record);
  models.list();
  const webDist = path.join(assetRoot(studioRoot), 'web', 'dist');
  const insideStudio = (dir?: string) => !!dir && (path.resolve(dir) === path.resolve(studioRoot) ||
    path.resolve(dir).startsWith(path.resolve(studioRoot) + path.sep));
  const publicRoots = [
    studioRoot,
    ...(insideStudio(orchestrator.tracksRoot) ? [] : [orchestrator.tracksRoot]),
    ...(orchestrator.workflows.external && !insideStudio(orchestrator.workflows.external) ? [orchestrator.workflows.external] : []),
  ];
  const sendJson = (res: http.ServerResponse, status: number, body: unknown, kind?: 'draft' | 'models' | 'profiles' | 'verdict') => {
    // Verified verdicts already passed the publication filter. Validated editor
    // records still need secret filtering, but path substitutions would be saved on PUT.
    const data = kind === 'verdict' ? encoded(body)
      : kind === 'draft' ? draftJson(body)
      : publicJson(body, kind === 'models' || kind === 'profiles' ? undefined : publicRoots, kind === 'models');
    res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' });
    res.end(data);
  };
  const { store } = orchestrator;
  const detached = opts.detached ?? (!opts.orchestrator && import.meta.url.endsWith('.js'));
  const active = (id: string) => orchestrator.isActive(id) || hasWorker(store, id);
  const busyRun = (id: string) => active(id) || !!foregroundOwner(store.runDir(id));
  const hasOwner = (id: string) => {
    try {
      const dir = store.runDir(id);
      return busyRun(id) ||
        !!fs.lstatSync(path.join(dir, '.owner.lock'), { throwIfNoEntry: false }) ||
        !!fs.lstatSync(path.join(dir, '.launch.json'), { throwIfNoEntry: false });
    } catch { return true; }
  };
  const isAlreadyActiveError = (error: unknown) => error instanceof Error && (
    /^(?:The run|This run|Grading) is already active\.$/i.test(error.message) ||
    / is still active; cancel it before retrying\.$/i.test(error.message) ||
    error.message === 'The run cannot be started.' ||
    error.message === 'Retry requires a failed or cancelled run that passed its gate or explicitly skipped it.' ||
    error.message === 'Completed arms cannot be retried.' ||
    error.message === 'Cannot establish exclusive ownership of this run.' ||
    error.message === 'Worker ownership is still active.' ||
    error.message === 'A worker already owns this run.' ||
    error.message === 'Worker ownership changed.' ||
    error.message === 'Local lock acquisition failed.' ||
    error.message === 'Lock recovery is still in progress.' ||
    error.message === 'Another local operation is still in progress.'
  );
  const overrides = new Overrides(studioRoot);
  const sets = new SetEditor(studioRoot, orchestrator.tracksRoot,
    id => orchestrator.hasActiveRuns(id), id => store.runUsage(id).referenced);
  // Only declared verbs reach a store. Mutations share body handling and response codes.
  const revision = z.string().regex(sha256Pattern).optional();
  type Writer = {
    path: RegExp;
    field: string;
    limit?: number;
    create: (body: Record<string, unknown>, query: URLSearchParams) => unknown;
    update?: (id: string, body: Record<string, unknown>) => unknown;
    remove: (id: string, body: Record<string, unknown>) => void;
  };
  const modelLabel = ({ id, displayName }: { id: string; displayName: string }) => ({ id, displayName });
  const decodeId = (raw: string) => {
    try { return decodeURIComponent(raw); }
    catch { throw new DiagnosticError('error.invalidPath'); }
  };
  const writers: Writer[] = [
    {
      path: /^\/api\/tracks(?:\/([A-Za-z0-9_-]+))?$/, field: 'track', limit: draftLimit,
      create: body => sets.write(body), update: (id, body) => sets.write(body, id), remove: (id, body) => {
        const { expectedDigest, expectedSeedIdentity, allowDeleteReferenced } = z.object({ expectedDigest: revision, expectedSeedIdentity: revision, allowDeleteReferenced: z.boolean().optional() }).strict().parse(body);
        sets.remove(id, expectedDigest, allowDeleteReferenced, expectedSeedIdentity);
      },
    },
    {
      path: /^\/api\/workflows(?:\/([a-z0-9_-]+))?$/, field: 'workflow',
      create: body => orchestrator.workflows.createDraft(body),
      update: (id, body) => orchestrator.workflows.update(id, body), remove: (id, body) =>
        orchestrator.workflows.delete(id, z.object({ expectedPin: revision }).strict().parse(body).expectedPin),
    },
    {
      path: /^\/api\/harnesses(?:\/(.*))?$/, field: 'harness', limit: 64 * 1024,
      create: body => describeHarness(harnesses.register(body)), remove: (id, body) => {
        harnesses.delete(id, z.object({ expectedDigest: revision }).strict().parse(body).expectedDigest);
      },
    },
    {
      path: /^\/api\/models(?:\/(.*))?$/, field: 'model',
      create: body => modelLabel(models.create(body)),
      update: (id, { expectedDigest, ...body }) => modelLabel(models.update(decodeId(id), body, revision.parse(expectedDigest))),
      remove: (id, body) => models.delete(decodeId(id), z.object({ expectedDigest: revision }).strict().parse(body).expectedDigest),
    },
    {
      path: /^\/api\/profiles(?:\/(.*))?$/, field: 'profile',
      create(body, query) {
        const id = query.get('forkOf');
        if (id) body.forkedFrom = { id, officialDigest: profileDigest(profiles.get(id)) };
        return profiles.create(body);
      },
      update(id, { expectedDigest, ...body }) {
        const expected = revision.parse(expectedDigest);
        if (expected && profileDigest(profiles.get(id)) !== expected) throw new CatalogError('Profile changed. Reload it.', 409);
        return profiles.update(id, body);
      },
      remove(id, body) {
        const { expectedDigest } = z.object({ expectedDigest: revision }).strict().parse(body);
        if (expectedDigest && profileDigest(profiles.get(id)) !== expectedDigest) throw new CatalogError('Profile changed. Reload it.', 409);
        profiles.delete(id);
      },
    },
  ];
  const identity = studioIdentity(studioRoot, orchestrator.tracksRoot, orchestrator.workflows.external, opts.managed, orchestrator.registryFile);
  let shuttingDown = false;
  let writes = 0;
  const discoveryRefreshFlights = new Map<string, Promise<CatalogResponses['discovery']>>();
  const quotaRefreshFlights = new Map<string, Promise<Awaited<ReturnType<typeof probeExogentQuotas>>>>();
  const backgroundError = (runId: string) => (error: unknown) => {
    try {
      if (isAlreadyActiveError(error) || hasOwner(runId)) return;
      const run = store.loadState(runId);
      if (!run || isTerminalRun(run) || run.status === 'paused') return;
      run.status = 'failed';
      run.error = redactSecrets(error instanceof Error ? error.message : 'Run failed.');
      run.finishedAt = new Date().toISOString();
      store.publishRunStatus(run, { error: run.error });
    } catch { /* Never crash the server from a late storage failure. */ }
  };

  const launch = async (id: string, autoGrade = true) => {
    if (!detached) {
      void orchestrator.executeRun(id, { autoGrade }).catch(backgroundError(id));
      return;
    }
    try { await dispatch(orchestrator, id, 'start', { autoGrade }); }
    catch (error) {
      let worker = false;
      try { worker = hasWorker(store, id); } catch { worker = true; }
      if (!worker) backgroundError(id)(error);
      throw error;
    }
  };

  const server = http.createServer(async (req, res) => {
    const fail = (status: number, code: DiagnosticCode, params?: MessageParams) =>
      sendJson(res, status, { error: describe(code, params), code, params });
    const ok = (value: unknown) => sendJson(res, 200, value);
    let writing = false;
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Referrer-Policy', 'no-referrer');
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('Content-Security-Policy', "default-src 'self'; connect-src 'self'; " +
        "img-src 'self' data:; style-src 'self' 'unsafe-inline'; object-src 'none'; frame-ancestors 'none'; base-uri 'none'");
    try {
      const method = req.method ?? 'GET';
      if (shuttingDown) return fail(503, 'error.stopping');
      if (req.headers['x-daytwobench-instance'] && req.headers['x-daytwobench-instance'] !== identity.instanceId) {
        return fail(409, 'error.instanceChanged');
      }
      const host = req.headers.host ?? '';
      const origin = req.headers.origin;
      if (!/^(?:127\.0\.0\.1|localhost)(?::\d+)?$/.test(host) ||
          (origin && origin !== `http://${host}`) || req.headers['sec-fetch-site'] === 'cross-site') {
        return fail(403, 'error.localOnly');
      }
      const rawPath = (req.url ?? '/').split('?')[0];
      if (!rawPath.startsWith('/') || /(?:^|\/)\.{1,2}(?:\/|$)|\\|%2e|%2f|%5c|^\/\//i.test(rawPath)) {
        return fail(rawPath.startsWith('/api/profiles') ? 400 : 404, 'error.invalidPath');
      }
      const { pathname, searchParams } = new URL(req.url ?? '/', 'http://127.0.0.1');
      const mutating = ['POST', 'PUT', 'DELETE'].includes(method);
      const strictWrite =
        /^\/api\/(profiles|tracks|workflows|models|harnesses|tools|catalog|compat-check|preflight|suites|aggregate|export)\b/.test(pathname) ||
        /\/(?:reply|meta|annotations|prune|cancel|pause|resume|branch-resume)$/.test(pathname) ||
        pathname === '/api/studio/stop' || pathname === '/api/runs/plan' || pathname === '/api/runs';
      if (mutating &&
          !/^application\/json(?:\s*;|$)/i.test(req.headers['content-type'] ?? '') &&
          (strictWrite || req.headers['content-length'] !== '0')) {
        return fail(415, 'error.json');
      }
      if (method === 'POST' && pathname === '/api/studio/stop') {
        const { proof } = await readJsonBody(req, 256);
        if (origin !== 'http://' + host || !matchesStopProof(studioRoot, identity, proof)) {
          return fail(403, 'error.stopDenied');
        }
        if (writes || orchestrator.hasLocalRuns()) return fail(409, 'error.busy');
        shuttingDown = true;
        res.once('finish', () => { server.close(); server.closeAllConnections(); });
        return ok({ stopped: true });
      }
      if (mutating) {
        writes += 1;
        writing = true;
      }
      if (pathname === '/api/tools' && method === 'GET') {
        const declared = orchestrator.workflows.list().flatMap(a => a.workflow.runtime?.tools?.map(t => t.id) ?? []);
        return ok({ tools: tools.list(declared) });
      }
      if (pathname.startsWith('/api/tools/') && writing) {
        if (origin !== 'http://' + host) return fail(403, 'error.localOnly');
        const input = await readJsonBody(req, 16 * 1024);
        if (pathname === '/api/tools/check' && method === 'POST') {
          const { workflowId, sandbox } = z.object({
            workflowId: ArmIdSchema.optional(), sandbox: Sandbox.default('seatbelt'),
          }).strict().parse(input);
          const adapters = orchestrator.adapters().filter(a => workflowId ? a.id === workflowId :
            isWorkflowAdapter(a) && a.workflow.runtime);
          if (workflowId && !adapters.length) return fail(404, 'error.workflowMissing');
          const workflows = await Promise.all(adapters.map(async a => ({
            id: a.id, ...await checkAdapterReadiness(studioRoot, a, sandbox, true),
          })));
          return ok({ sandbox, ready: workflows.every(row => row.ready), workflows });
        }
        const id = ToolId.parse(pathname.slice('/api/tools/'.length));
        if (orchestrator.isToolInUse(id)) return fail(409, 'error.toolInUse');
        if (method === 'PUT') {
          const body = z.object({ path: z.string().min(1).max(4096) }).strict().parse(input);
          return ok({ tool: tools.set(id, body.path) });
        }
        if (method === 'DELETE') {
          z.object({}).strict().parse(input);
          return ok({ tool: tools.unset(id) });
        }
      }
      if (pathname === '/api/catalog/hidden' && method === 'GET') return ok(overrides.list());
      if (pathname === '/api/catalog/restore' && method === 'POST') {
        const data = z.object({ kind: CatalogKind.optional(), id: EntryId.optional() }).strict().parse(await readJsonBody(req));
        return ok(overrides.restore(data.kind, data.id));
      }
      if (pathname === '/api/catalog/hide' && method === 'POST') {
        const { kind, id } = z.object({ kind: CatalogKind, id: EntryId }).strict().parse(await readJsonBody(req));
        const allowed = kind === 'workflow'
          ? BUILTIN_ARM_IDS.some(key => key === id) || orchestrator.workflows.list().some(a => a.id === id && a.origin === 'external') :
          kind === 'profile' ? BUILTIN_PROFILE_IDS.includes(id) :
          kind === 'model' ? models.list().models.some(m => m.origin === 'cli' && m.id === id) :
          orchestrator.listTracks().some(m => m.trackId === id && path.dirname(orchestrator.trackDir(id)) !== customRoot(studioRoot));
        requireValid(allowed, 'Only catalog originals can be hidden.');
        return ok(overrides.set(kind, id, true));
      }
      if (pathname === '/api/catalog/clone' && method === 'POST') {
        const { kind, id, newId } = z.object({
          kind: z.enum(['set', 'profile', 'workflow']), id: EntryId, newId: EntryId,
        }).strict().parse(await readJsonBody(req));
        if (kind === 'set') return ok({ track: await sets.clone(id, newId) });
        if (kind === 'workflow') return ok({ workflow: await cloneWorkflow(studioRoot, orchestrator.workflows, id, newId) });
        const original = profiles.get(id);
        return ok({ profile: profiles.create({ ...original, id: newId, name: original.name.slice(0, 50) + ' · ' + newId,
          forkedFrom: { id, officialDigest: profileDigest(original) } }) });
      }
      if (method === 'POST' && ['/api/compat-check', '/api/preflight', '/api/runs/plan'].includes(pathname)) {
        const input = LaunchRequestSchema.parse(await readJsonBody(req));
        if (pathname === '/api/compat-check') return ok(await assess(orchestrator, input));
        if (pathname === '/api/preflight') return ok(await preflightRun(orchestrator, input, detached));
        return ok(await orchestrator.planRun(input));
      }
      if (pathname === '/api/suites' && method === 'POST') {
        const key = requestKey.parse(req.headers['idempotency-key']);
        return ok(await launchSuite(orchestrator, await readJsonBody(req), detached, key));
      }
      if (writing) for (const writer of writers) {
        const match = writer.path.exec(pathname);
        if (!match) continue;
        const id = match[1];
        if (id === undefined && method === 'POST') {
          const saved = await writer.create(await readJsonBody(req, writer.limit), searchParams);
          return sendJson(res, 201, { [writer.field]: saved });
        }
        if (id !== undefined && method === 'PUT' && writer.update) {
          return ok({ [writer.field]: await writer.update(id, await readJsonBody(req, writer.limit)) });
        }
        if (id !== undefined && method === 'DELETE') {
          writer.remove(id, await readJsonBody(req));
          return ok({ ok: true });
        }
      }
      const draft = /^\/api\/tracks\/([A-Za-z0-9_-]+)\/draft$/.exec(pathname);
      if (draft && method === 'GET') return sendJson(res, 200, sets.read(draft[1]), 'draft');
      if (draft && method === 'PUT') return ok({ track: await sets.write(await readJsonBody(req, draftLimit), draft[1]) });
      const queryFlag = (name: string) => {
        const raw = searchParams.get(name);
        return raw === '1' || raw === 'true';
      };
      if (pathname === '/api/discovery' && method === 'GET') {
        const refresh = queryFlag('refresh');
        const includeQuota = queryFlag('quota');
        if (!refresh) {
          return ok(await getExogentDiscovery({
            ...opts.discovery,
            refresh: false,
            includeQuota,
            root: publicRoots,
          }) satisfies CatalogResponses['discovery']);
        }
        const flightKey = exogentDiscoveryScopeKey({
          ...opts.discovery,
          includeQuota,
        });
        let flight = discoveryRefreshFlights.get(flightKey);
        if (!flight) {
          if (discoveryRefreshFlights.size >= 64) {
            const oldest = discoveryRefreshFlights.keys().next().value;
            if (oldest !== undefined) discoveryRefreshFlights.delete(oldest);
          }
          flight = getExogentDiscovery({
            ...opts.discovery,
            refresh: true,
            includeQuota,
            root: publicRoots,
          }).finally(() => {
            if (discoveryRefreshFlights.get(flightKey) === flight) {
              discoveryRefreshFlights.delete(flightKey);
            }
          });
          discoveryRefreshFlights.set(flightKey, flight);
        }
        return ok(await flight satisfies CatalogResponses['discovery']);
      }
      if (pathname === '/api/harnesses' && method === 'GET') {
        if (!queryFlag('quota')) {
          return ok({
            harnesses: await harnessCatalog(studioRoot),
          } satisfies CatalogResponses['harness']);
        }
        const refresh = queryFlag('refresh');
        const loadQuotas = () => {
          if (!refresh) {
            return probeExogentQuotas({
              ...opts.discovery,
              refresh: false,
              root: publicRoots,
            });
          }
          const quotaKey = exogentDiscoveryScopeKey({
            ...opts.discovery,
            includeQuota: true,
          });
          let flight = quotaRefreshFlights.get(quotaKey);
          if (!flight) {
            if (quotaRefreshFlights.size >= 64) {
              const oldest = quotaRefreshFlights.keys().next().value;
              if (oldest !== undefined) quotaRefreshFlights.delete(oldest);
            }
            flight = probeExogentQuotas({
              ...opts.discovery,
              refresh: true,
              root: publicRoots,
            }).finally(() => {
              if (quotaRefreshFlights.get(quotaKey) === flight) {
                quotaRefreshFlights.delete(quotaKey);
              }
            });
            quotaRefreshFlights.set(quotaKey, flight);
          }
          return flight;
        };
        const [catalog, quotas] = await Promise.all([
          harnessCatalog(studioRoot),
          loadQuotas(),
        ]);
        const byKind = new Map(quotas.map(item => [item.kind, item]));
        const enriched = catalog.map(entry => {
          const kind = exogentKindForHarness(entry.id);
          const quota = kind ? byKind.get(kind) : undefined;
          return quota ? { ...entry, quota } : entry;
        });
        return ok({ harnesses: enriched } satisfies CatalogResponses['harness']);
      }
      if (pathname === '/api/models' && method === 'GET') {
        const catalog = models.list();
        const hidden = new Set(overrides.list().model);
        // Hidden CLI models remain valid for roles bound by a profile. They
        // must not reappear as selectable agent or judge options.
        return sendJson(res, 200, {
          cliAvailable: catalog.cliAvailable,
          models: catalog.models.filter(m => !hidden.has(m.id)).map(publicModel),
          profileModels: catalog.models.filter(m => m.origin === 'cli' && hidden.has(m.id)).map(publicModel),
        } satisfies CatalogResponses['model'], 'models');
      }
      if (pathname === '/api/profiles' && method === 'GET') {
        const visible = overrides.visible('profile', profiles.list(), p => p.id);
        return sendJson(res, 200, { profiles: visible, profileDigests: Object.fromEntries(visible.map(p => [p.id, profileDigest(p)])),
          builtInIds: BUILTIN_PROFILE_IDS, defaultProfileId: DEFAULT_PROFILE_ID,
        } satisfies CatalogResponses['profile'], 'profiles');
      }
      if (pathname === '/api/docker/health' && method === 'GET') {
        const harness = harnesses.get(searchParams.get('harness') ?? defaultHarness);
        return ok(dockerHealth(undefined, harness.executable));
      }
      if (pathname === '/api/health' && method === 'GET') {
        return ok({ ...identity, ok: true, port: req.socket?.localPort, time: new Date().toISOString() });
      }
      if (method === 'POST' && (pathname === '/api/tracks/import' || pathname === '/api/workflows/import')) {
        const body = await readJsonBody(req, 48 * 1024 * 1024);
        return sendJson(res, 201, pathname === '/api/tracks/import'
          ? { track: await importTrack(studioRoot, orchestrator.tracksRoot, body) }
          : { workflow: await orchestrator.workflows.create(body) });
      }
      if ((pathname === '/api/adapters' || pathname === '/api/workflows') && method === 'GET') {
        const sandbox = Sandbox.parse(searchParams.get('sandbox') ?? 'seatbelt');
        const other = sandbox === 'seatbelt' ? 'docker' : 'seatbelt';
        const visible = overrides.visible('workflow', orchestrator.adapters(), a => a.id);
        const adapters = await Promise.all(visible.map(async a => {
          // The UI requests cached status first so a slow installation never
          // delays access to unrelated workflows. Full discovery awaits checks.
          const vendor = pathname === '/api/adapters' ? getAdapterReadiness(studioRoot, a, sandbox)
            : await checkAdapterReadiness(studioRoot, a, sandbox);
          const extension = isWorkflowAdapter(a) ? { workflow: a.workflow, origin: a.origin,
            ...(a.workflow.runtime && { readinessBySandbox: {
              [sandbox]: vendor, [other]: getAdapterReadiness(studioRoot, a, other),
            } }) } : {};
          return { ...extension, id: a.id, displayName: a.displayName, paradigm: a.paradigm,
            description: a.description, color: a.color, vendor };
        }));
        return ok({ adapters, sandbox, syncedAt: null } satisfies CatalogResponses['workflow']);
      }
      if (pathname === '/api/tracks' && method === 'GET') {
        const mode = Sandbox.parse(searchParams.get('sandbox') ?? 'seatbelt');
        const check = requirementCheck();
        const visible = overrides.visible('set', orchestrator.listTracks(), t => t.trackId);
        return ok({ tracks: visible.flatMap(track => {
          try {
            const dir = orchestrator.trackDir(track.trackId);
            const facts = trackFacts(dir, track, check(track, mode));
            if (track.custom !== (path.dirname(dir) === customRoot(studioRoot)) || hashDir(dir) !== track.trackDigest ||
                seedDigest(path.join(dir, track.seedDir)) !== track.seedIdentity) return [];
            return { ...track, ...facts };
          } catch { return []; } // A broken mount must not hide healthy siblings.
        }) } satisfies CatalogResponses['set']);
      }
      const gate = /^\/api\/tracks\/([A-Za-z0-9][A-Za-z0-9_-]*)\/gate$/.exec(pathname);
      if (gate && method === 'POST') {
        const body = await readJsonBody(req);
        let trackDir: string;
        try { trackDir = orchestrator.trackDir(gate[1]); } catch { return fail(404, 'error.trackMissing'); }
        const client = responseClient(res);
        try { return ok(await checkCatalogTrack(models, trackDir, gate[1], body, client.signal, studioRoot)); }
        finally { client.release(); }
      }
      if (method === 'POST' && (pathname === '/api/aggregate' || pathname === '/api/export')) {
        const payload = await readJsonBody(req, viewBodyLimit);
        const { format, locale, single, view, includeView, ...selection } = payload;
        const reports = selectReports(studioRoot, selection);
        if (pathname === '/api/aggregate') {
          if (view !== undefined) return ok(reportView(reports, view).data);
          const board = aggregate(reports);
          return ok(includeView === true ? { ...board, viewIndex: viewIndex(reports) } : board);
        }
        const type = z.enum(['html', 'jsonl', 'csv', 'json', 'md', 'site', 'assets']).parse(format);
        const lang = z.enum(reportLocales).parse(locale ?? 'en');
        if (type === 'site' || type === 'assets') {
          const projection = view !== undefined ? reportView(reports, view) : undefined;
          const files = publicationFiles(reports, type, projection?.board ?? aggregate(reports), projection?.data);
          const content = type === 'site' ? files.get('index.html')! : encodeFigures(files);
          const filename = type === 'site' ? 'index.html' : 'daytwobench-assets.tar.gz';
          res.writeHead(200, { 'Content-Type': 'application/octet-stream',
            'Content-Disposition': 'attachment; filename="' + filename + '"', 'Content-Length': content.length });
          return res.end(content);
        }
        const content = exportFromReports(reports, view, type, lang, single === true);
        res.writeHead(200, { 'Content-Type': 'application/octet-stream', 'Content-Disposition': 'attachment; filename="daytwobench.' + type + '"' });
        return res.end(content);
      }
      if (pathname === '/api/activity' && method === 'GET') {
        const running = store.listRuns().filter(isLiveRun);
        const pending = running.flatMap(run => pendingQuestions(run).map(({ arm, taskId, pending }) => ({
          runId: run.runId, armId: arm.armId, taskId, id: pending.id, phase: pending.phase,
        })));
        return ok({ active: running.length, pending });
      }
      if (pathname === '/api/runs' && method === 'GET') return ok({ runs: store.listRuns().map(run => ({
        ...run, meta: new OperatorNotes(store.runDir(run.runId)).summary(),
      })) });
      if (pathname === '/api/runs' && method === 'POST') {
        const body = LaunchRequestSchema.parse(await readJsonBody(req));
        const key = requestKey.parse(req.headers['idempotency-key']);
        const receipt = key && { keyHash: hashBuffer(key), inputHash: hashBuffer(canonical(body)) };
        // Skip probes on a replay. Recheck after asynchronous work, with no
        // await between the final lookup and createRun's atomic state write.
        const recorded = () => receipt && store.recordedLaunch(receipt.keyHash);
        let existing = recorded();
        if (!existing) {
          try {
            if (detached) await requirePreflight(orchestrator, body);
            else await orchestrator.checkLaunchTools(body);
          } catch (error) {
            // A concurrent request may have committed while this probe was pending.
            existing = recorded();
            if (!existing) throw error;
          }
          existing ||= recorded();
        }
        if (existing && receipt) {
          if (existing.launchReceipt?.inputHash !== receipt.inputHash &&
              existing.launchReceipt?.inputHash !== hashBuffer(JSON.stringify(body))) return fail(409, 'error.requestConflict');
          return ok(existing);
        }
        const state = orchestrator.createRun(body, receipt || undefined);
        await launch(state.runId, body.autoGrade !== false);
        return sendJson(res, 201, state);
      }

      const route = /^\/api\/runs\/([A-Za-z0-9][A-Za-z0-9_-]{0,255})(\/.*)?$/.exec(pathname);
      if (route) {
        const [, runId, rest = ''] = route;
        // A valid protocol ID must also fit a single filesystem component.
        if (runId.length > 255) return fail(404, 'error.noRoute');
        // Do not run dead-worker recovery against the parent during branching.
        if (rest === '/branch-resume' && method === 'POST') {
          const body = await readJsonBody(req);
          const key = requestKey.parse(req.headers['idempotency-key']);
          const { state, created } = await reserveBranch(orchestrator, runId, body, key, source => {
            if (busyRun(runId)) throw new CatalogError(describe('error.branchBusy'), 409, 'error.branchBusy');
            if (detached) {
              const issues = accessFindings(orchestrator, source.config, source);
              if (issues.length) throw new CompatibilityError(issues);
            }
          });
          if (created) await launch(state.runId, state.autoGrade !== false);
          return sendJson(res, created ? 201 : 200, state);
        }
        // Long read-only selections use a JSON body. Consume it once, before loading the saved state.
        const postedView = method === 'POST' && (rest === '/view' || rest.startsWith('/report/'))
          ? parseView(await readJsonBody(req, viewBodyLimit)) : undefined;
        if (detached && workerRecord(store, runId) && !hasWorker(store, runId)) await recoverWorker(orchestrator, runId);
        let state = store.loadState(runId);
        if (!state) return fail(404, 'error.runMissing');
        if (method === 'POST' && (rest === '/retry' || rest === '/grade')) {
          if (await recoverForeground(orchestrator, state)) return fail(409, 'error.alreadyActive');
          state = store.loadState(runId);
          if (!state) return fail(404, 'error.runMissing');
        }
        const runDir = store.runDir(runId);
        if (rest === '/prune' && method === 'POST') {
          const { dryRun } = z.object({ dryRun: z.boolean().default(true) }).strict().parse(await readJsonBody(req));
          return ok(await pruneRun(orchestrator, runId, dryRun));
        }
        if (rest === '/meta' || rest === '/annotations') {
          const notes = new OperatorNotes(runDir);
          if (method === 'GET' || method === 'PUT') {
            const input = method === 'PUT' ? await readJsonBody(req) : undefined;
            return ok(rest === '/meta' ? notes.meta(input) : notes.cells(state, input));
          }
        }
        if (method === 'GET' && rest === '/status') {
          return ok({ ...runProgress(state, 'http://127.0.0.1:' + req.socket.localPort, active(runId)),
            autoApprovedCount: store.readOracleExchanges(runId).filter(e => e.channel === 'auto_approve').length });
        }
        if (method === 'GET' && !rest) {
          let supportsHandoffQa = false;
          try {
            supportsHandoffQa = !!loadExamManifest(orchestrator.trackDir(state.trackId), state.trackId).graders.handoffQaFile;
          } catch { /* Keep saved run details readable when the track is no longer mounted. */ }
          const oracleExchanges = store.readOracleExchanges(runId);
          return ok({ state, parentDigest: parentDigest(state), estimate: estimateRun(state), canCancel: active(runId) || queuedMember(orchestrator, state), supportsHandoffQa,
            branchTargets: isTerminalRun(state) ? branchTargets(orchestrator, state, oracleExchanges) : [],
            oracleExchanges, recentEvents: store.readEvents(runId, 150).map(publicEvent) } satisfies RunDetail);
        }
        const evidence = /^\/evidence\/([a-z0-9_-]+)\/(task-\d{2})\/(turns|diff)$/.exec(rest);
        if (method === 'GET' && evidence) {
          if (!isTerminalRun(state)) return fail(409, 'error.finishFirst');
          const [, armId, taskId, kind] = evidence;
          const revision = searchParams.has('postCommit') || searchParams.has('verdictSha256') ? searchParams : undefined;
          const task = Object.hasOwn(state.arms, armId) && state.arms[armId].tasks.find(t => t.taskId === taskId);
          if (!state.hasVerdict || !task) return fail(revision ? 409 : 404, 'error.noEvidence');
          if (revision) checkTaskRevision(revision, task.postCommit, state.verdictSha256);
          const result = taskEvidence(studioRoot, store, runId, armId, taskId, kind, revision);
          if (revision) {
            // A detached retry invalidates the verdict before replacing its logs and checkout.
            const latest = store.loadState(runId);
            if (!latest?.hasVerdict || !isTerminalRun(latest) || latest.verdictSha256 !== state.verdictSha256)
              return fail(409, 'error.noEvidence');
          }
          return ok(result);
        }
        const forge = /^\/forge\/([a-z0-9_-]+)(?:\/pr\/([1-9]\d*)\/diff)?$/.exec(rest);
        if (method === 'GET' && forge) {
          const armId = ArmIdSchema.safeParse(forge[1]);
          if (!armId.success || !Object.hasOwn(state.arms, armId.data)) return fail(404, 'error.armMissing');
          const armDir = path.join(runDir, 'arms', armId.data);
          if (forge[2]) {
            const prNumber = Number(forge[2]);
            const patch = prPatch(armDir, prNumber);
            if (!patch) return fail(404, 'error.diffMissing');
            res.setHeader('X-Base-Sha', patch.baseSha);
            res.setHeader('X-Head-Sha', patch.headSha);
            if (req.headers.accept?.includes('text/plain')) {
              res.writeHead(200, { 'Content-Type': 'text/plain; charset=utf-8' });
              return res.end(displayPath(redactSecrets(patch.diff), studioRoot));
            }
            return ok({ prNumber, ...patch });
          }
          const board = inspectForge(armDir);
          return ok({ runId, armId: armId.data, ...board } satisfies ForgeData);
        }
        if (method === 'POST' && !postedView) {
          const reply = /^\/arms\/([a-z0-9_-]+)\/tasks\/(onboarding|task-\d{2})\/reply$/.exec(rest);
          if (reply) {
            const armId = ArmIdSchema.parse(reply[1]);
            const taskId = reply[2];
            if (!Object.hasOwn(state.arms, armId) || (taskId !== 'onboarding' && !state.arms[armId].tasks.some(task => task.taskId === taskId))) {
              return fail(404, 'error.taskMissing');
            }
            const body = ReplySchema.parse(await readJsonBody(req));
            const expected = req.headers['if-match']?.replace(/^"|"$/g, '');
            if (!expected || !submitReply(store, runId, armId, taskId, body.answer, expected)) {
              return fail(409, 'error.replyStale');
            }
            return ok({ ok: true });
          }
          const control = /^\/(?:arms\/([a-z0-9_-]+)\/)?(pause|resume)$/.exec(rest);
          if (control) {
            const id = ArmIdSchema.optional().parse(control[1]);
            if (id && !Object.hasOwn(state.arms, id)) return fail(404, 'error.noArm');
            const body = await readJsonBody(req, 1024);
            if (control[2] === 'pause') {
              z.object({}).strict().parse(body);
              const accepted = id ? orchestrator.pauseArm(runId, id) || await contactWorker(store, runId, 'pause_arm', id)
                : orchestrator.pauseRun(runId) || await contactWorker(store, runId, 'pause');
              if (!accepted) return fail(409, 'error.notRunning');
              return ok({ ok: true, runId, armId: id });
            }
            const options = id ? { ...resumeRequest.omit({ armId: true }).parse(body), armId: id } : resumeRequest.parse(body);
            const { armId, maxTotalTokens } = options;
            // Reconciliation can publish a pause left behind by a lost foreground owner.
            const owned = await recoverForeground(orchestrator, state);
            state = store.loadState(runId);
            if (!state) return fail(404, 'error.runMissing');
            if (armId && !Object.hasOwn(state.arms, armId)) return fail(404, 'error.noArm');
            resumeTargets(state, options);
            if (state.status === 'running') {
              if (!orchestrator.resumeActive(runId, options) &&
                  !await contactWorker(store, runId, armId ? 'resume_arm' : 'resume', armId, maxTotalTokens))
                return fail(409, 'error.notRunning');
            } else {
              if (owned || busyRun(runId)) return fail(409, 'error.alreadyActive');
              const { runQa } = await orchestrator.preflightResume(runId, options);
              if (busyRun(runId)) return fail(409, 'error.alreadyActive');
              if (detached) {
                const issues = accessFindings(orchestrator, { ...state.config, autoGrade: runQa }, state);
                if (issues.length) throw new CompatibilityError(issues);
                await dispatch(orchestrator, runId, 'resume', options);
              } else void orchestrator.resumeRun(runId, options).catch(backgroundError(runId));
            }
            return sendJson(res, 202, { ok: true, runId, armId });
          }
          const stopArm = /^\/arms\/([a-z0-9_-]+)\/cancel$/.exec(rest);
          if (stopArm || rest === '/cancel') z.object({}).strict().parse(await readJsonBody(req, 1024));
          if (stopArm) {
            const id = ArmIdSchema.parse(stopArm[1]);
            const stopped = Object.hasOwn(state.arms, id) &&
              (orchestrator.cancelArm(runId, id) || await contactWorker(store, runId, 'cancel_arm', id));
            if (!stopped) return fail(409, 'error.notRunning');
            return ok({ ok: true, armId: id });
          }
          if (rest === '/cancel') {
            if (!orchestrator.cancelRun(runId) && !await contactWorker(store, runId, 'cancel') &&
                !await cancelQueued(orchestrator, state))
              return fail(409, 'error.cancelDenied');
            return ok({ ok: true });
          }
          if (busyRun(runId) || ['gating', 'running', 'grading'].includes(state.status)) {
            return fail(409, 'error.alreadyActive');
          }
          const body = await readJsonBody(req);
          if (rest === '/retry') {
            if (busyRun(runId)) return fail(409, 'error.alreadyActive');
            const retry = retryRequest.parse(body);
            const { armId } = retry;
            if (armId && !Object.hasOwn(state.arms, armId)) return fail(404, 'error.noArm');
            if (!canRetryRun(state) ||
                (armId ? state.arms[armId].status === 'completed' : Object.values(state.arms).every(a => a.status === 'completed'))) {
              return fail(409, 'error.cannotRetry');
            }
            const { autoGrade, runQa } = await orchestrator.preflightRetry(runId, retry);
            if (busyRun(runId)) return fail(409, 'error.alreadyActive');
            if (detached) {
              const issues = accessFindings(orchestrator, { ...state.config, autoGrade: runQa }, state);
              if (issues.length) throw new CompatibilityError(issues);
              await dispatch(orchestrator, runId, 'retry', { ...retry, autoGrade });
            } else void orchestrator.retryRun(runId, retry).catch(backgroundError(runId));
            return sendJson(res, 202, { ok: true, runId, armId });
          }
          if (rest === '/grade') {
            const options = gradeRequest.parse(body);
            const requested = state;
            // Tie cancellation to this request only, never a later grade of the same run.
            const client = responseClient(res);
            try {
              // grade() acquires .owner.lock itself. Reserve the HTTP request across
              // that handoff so two servers cannot both act on the same skipped check.
              const report = await locked(path.join(runDir, '.http-grade.lock'), async () => {
                await locked(path.join(runDir, '.owner.lock'), () => {
                  const current = store.loadState(runId);
                  if (!current) throw new CatalogError(describe('error.runMissing'), 404, 'error.runMissing');
                  if (busyRun(runId)) throw new CatalogError(describe('error.alreadyActive'), 409, 'error.alreadyActive');
                  if (!['failed', 'completed'].includes(current.status) || !canEvaluate(current))
                    throw new CatalogError(describe('error.finishFirst'), 409, 'error.finishFirst');
                  const qa = current.optionalChecks.handoffQa;
                  if (current.hasVerdict !== requested.hasVerdict || current.verdictSha256 !== requested.verdictSha256 ||
                      (options.runHandoffQa && (current.hasVerdict ? qa !== 'skipped' : qa === 'completed'))) {
                    throw new CatalogError('Grading results changed. Reload the run.', 409, 'grade_changed');
                  }
                }, undefined, client.signal);
                return orchestrator.grade(runId, options, client.signal);
              }, 100, client.signal);
              return sendJson(res, 200, report, 'verdict');
            } catch (error) {
              if (client.signal.aborted ||
                  ((error instanceof Error || (typeof DOMException !== 'undefined' && error instanceof DOMException)) &&
                  error.name === 'AbortError')) {
                if (res.headersSent || res.destroyed) return;
                return sendJson(res, 409, { error: 'Cancelled.', code: 'cancelled' });
              }
              if (error instanceof CatalogError && error.status === 409 && error.message === describe('error.finishFirst')) {
                return fail(409, 'error.finishFirst');
              }
              throw error;
            }
            finally { client.release(); }
          }
        }
        if (rest === '/events' && method === 'GET') {
          if (res.destroyed || res.closed) return;
          res.writeHead(200, { 'Content-Type': 'text/event-stream; charset=utf-8', 'Cache-Control': 'no-cache, no-transform', Connection: 'keep-alive' });
          res.flushHeaders();
          const cursor = req.headers['last-event-id'];
          const last = typeof cursor === 'string' && /^\d+$/.test(cursor) ? Number(cursor) : NaN;
          let seq = Number.isSafeInteger(last) && last >= 0 ? last : 0;
          let offset = 0;
          let scheduled: NodeJS.Immediate | undefined;
          let closed = false;
          const cleanup = () => {
            closed = true;
            clearImmediate(scheduled);
            clearInterval(watch);
            clearInterval(keepalive);
            res.off('close', cleanup);
            res.off('drain', replay);
            store.off(`run:${runId}`, replay);
          };
          const send = (ev: StudioEvent) => {
            if (ev.seq <= seq) return true;
            seq = ev.seq;
            return res.write(`id: ${seq}\ndata: ${publicJson(publicEvent(ev), publicRoots)}\n\n`);
          };
          const replay = () => {
            if (closed || scheduled || res.destroyed || res.closed || res.writableNeedDrain) return;
            try {
              const batch = store.replayEvents(runId, seq, offset, send);
              offset = batch?.offset ?? 0;
              if (batch?.more && !closed) scheduled = setImmediate(() => { scheduled = undefined; replay(); });
            } catch { cleanup(); res.end(); }
          };
          // New subscriptions get recent context. Only reconnects supply a cursor.
          if (!Number.isSafeInteger(last) || last < 0) {
            ({ offset, seq } = store.recentCursor(runId, 100));
          }
          if (res.destroyed || res.closed) return;
          const watch = setInterval(replay, 1500);
          const keepalive = setInterval(() => { if (!res.writableNeedDrain) res.write(': ping\n\n'); }, 15000);
          res.once('close', cleanup);
          res.on('drain', replay);
          store.on(`run:${runId}`, replay);
          if (closed || res.destroyed || res.closed) return cleanup();
          replay();
          return;
        }
        const readView = method === 'GET' || postedView !== undefined;
        if (readView && state.hasVerdict && !isTerminalRun(state) &&
            (rest === '/view' || rest === '/verdict' || rest.startsWith('/report/'))) return fail(409, 'error.finishFirst');
        if (readView && rest === '/view') {
          if (!state.hasVerdict) return fail(404, 'error.notGraded');
          const report = readVerdict(studioRoot, runId).report;
          if (method === 'GET' && searchParams.get('catalog') === '1') {
            const { arms, metrics } = viewIndex([report]);
            return ok({ ...reportSource(report), arms, metrics });
          }
          return ok(reportView([{ ...report, suiteId: state.suiteId }], postedView ?? queryView(searchParams)).data);
        }
        if (method === 'GET' && rest === '/verdict') {
          const data = state.hasVerdict && readVerdict(studioRoot, runId).report;
          return data ? sendJson(res, 200, data, 'verdict') : fail(404, 'error.notGraded');
        }
        if (readView && rest.startsWith('/report/')) {
          const lang = reportLocale(rest.slice('/report/'.length));
          if (!lang || !state.hasVerdict) return fail(404, 'error.noReport');
          const report = readVerdict(studioRoot, runId).report;
          const stored = readLocalFile(path.join(runDir, 'verdict', `REPORT.${lang}.md`), markdownLimit);
          if (!stored || !report.verdictSha256 || !report.provenance.reportDigests ||
              reportDigest(stored, report.verdictSha256) !== report.provenance.reportDigests[lang]) {
            return fail(409, 'error.reportChecksum');
          }
          const spec = postedView ?? queryView(searchParams);
          const data = isFiltered(spec)
            ? displayPath(viewMarkdown(reportView([{ ...report, suiteId: state.suiteId }], spec).data, lang), publicRoots)
            : stored;
          res.writeHead(200, { 'Content-Type': 'text/markdown; charset=utf-8', 'Content-Language': lang });
          return res.end(data);
        }
      }
      if (pathname.startsWith('/api/') || method !== 'GET') return fail(404, 'error.noRoute');
      const rel = pathname === '/' ? 'index.html' : pathname.slice(1);
      if (!/^(?:assets\/)?[A-Za-z0-9_-][A-Za-z0-9_.-]*$/.test(rel)) return fail(404, 'error.assetMissing');
      const target = path.join(webDist, rel);
      if (!fs.lstatSync(target, { throwIfNoEntry: false })?.isFile() ||
          !fs.realpathSync(target).startsWith(fs.realpathSync(webDist) + path.sep)) return fail(404, 'error.buildWeb');
      res.writeHead(200, { 'Content-Type': MIME[path.extname(target)] ?? 'application/octet-stream' });
      fs.createReadStream(target).on('error', () => res.destroy()).pipe(res);
    } catch (error) {
      if (res.headersSent) return res.destroy();
      if (error instanceof ViewError) return sendJson(res, 400, { error: error.message, code: 'invalid_view_' + error.code });
      if (error instanceof CompatibilityError) return sendJson(res, 400, {
        error: error.message, code: 'incompatible', findings: error.findings,
      });
      if (error instanceof ProfileError) return sendJson(res, error.status, {
        error: error.message, code: 'invalid_profile', params: error.field ? { field: error.field } : undefined,
        findings: req.url?.startsWith('/api/runs') ? [{ code: 'profile_missing', detail: '' }] : undefined,
      });
      if (error instanceof CatalogError) return sendJson(res, error.status, {
        error: error.message, code: error.code, params: error.params,
      });
      if (error instanceof DiagnosticError) {
        if (error.code === 'error.requestConflict' || error.code === 'preflightTrackChanged') return fail(409, error.code);
        if (error.code === 'error.trackMissing') return sendJson(res, 400, {
          error: error.message, code: error.code, findings: [{ code: 'set_missing', detail: '' }],
        });
        return fail(400, error.code, error.params);
      }
      if (error instanceof AdapterUnavailableError) return sendJson(res, 400, {
        error: error.message, code: 'workflow_unavailable', params: { id: error.armId },
        findings: [{ code: 'workflow_unavailable', armId: error.armId, detail: error.reason ?? 'integrity' }],
      });
      if (error instanceof ZodError) {
        const field = error.issues[0].path[0];
        return typeof field === 'string' && /^[a-zA-Z]{1,40}$/.test(field)
          ? fail(400, 'error.invalidField', { field }) : fail(400, 'error.invalidRequest');
      }
      if (isAlreadyActiveError(error)) return fail(409, 'error.alreadyActive');
      if (error instanceof SyntaxError) return fail(500, 'error.localEvidence');
      if (error instanceof Error && /track|model/i.test(error.message))
        return sendJson(res, 400, { error: error.message, code: 'invalid_input' });
      return fail(500, 'error.localEvidence');
    } finally {
      if (writing) writes -= 1;
    }
  });

  if (detached) server.once('listening', () => {
    let checking = false, warned = false;
    const reconcile = async (initial = false) => {
      if (checking) return;
      checking = true;
      try {
        await recoverWorkspace(orchestrator, initial);
        warned = false;
      } catch {
        if (!warned) console.warn('Workspace recovery incomplete. Check worker and suite records. Retrying in 15s.');
        warned = true;
      } finally { checking = false; }
    };
    void reconcile(true);
    const timer = setInterval(() => void reconcile(), 15000);
    timer.unref();
    server.once('close', () => clearInterval(timer));
  });
  return { server, orchestrator };
}
