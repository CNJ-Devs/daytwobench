import { canonical, isRecord } from '../../../src/core/input';
import { matrixKeys, pageQuery } from '../../../src/grader/view-model';
import type { RunState } from '../../../src/core/types.js';
import type { ApiFailure } from '../../../src/core/diagnostics.js';
import type { CatalogResponses } from '../../../src/server/responses.js';
import { useCallback, useEffect, useState, useSyncExternalStore } from 'react';
export { isLiveRun as active } from '../../../src/core/run-progress.js';

export type Page = 'launcher' | 'live' | 'forge' | 'evidence';
type Query = Record<string, string | number | null | undefined>;

export const clearNavSource = { from: null };
export const clearForgeBoard = { pr: null, issue: null, diff: null, file: null, line: null, sha: null, view: null, filter: null, task: null };

export function hasRunReturnSource(params: URLSearchParams) {
  return params.get('tab') === 'forge' && params.get('from') === 'run' && !!params.get('run');
}

function forgeSource(run: string, arm?: string) {
  return { ...clearForgeBoard, run, arm: arm ?? null, from: 'run' };
}

export function forgeFromRunHref(runId: string, armId?: string) {
  return queryHref('', { tab: 'forge', ...forgeSource(runId, armId) });
}

export function returnToRunHref(run: string) {
  return queryHref('', { tab: 'live', run });
}

export function openForgeFromRun(runId: string, armId?: string) {
  showPage('forge', forgeSource(runId, armId));
}

export function returnToSourceRun(run: string) {
  showPage('live', { ...clearForgeBoard, run });
}

export const clearReportView = { arms: null, metrics: null, baseline: null };
export const clearMatrix = Object.fromEntries(matrixKeys.map(key => [key, null]));
export const clearEvidence = { ...clearMatrix, ...clearReportView, report: null, lang: null, runs: null, pick: null, evidence: null, against: null };

const currentQuery = () => location.search === '?tab=evidence' && location.hash.startsWith('#view=')
  ? location.hash.slice(6) : location.search;

export function href(changes: Query) {
  return queryHref(currentQuery(), changes);
}

function queryHref(search: string, changes: Query) {
  const params = new URLSearchParams(search);
  const withSource = changes.tab && !('from' in changes) ? { ...clearNavSource, ...changes } : changes;
  const target = withSource.tab && withSource.tab !== 'evidence' ? { ...clearEvidence, ...withSource } : withSource;
  for (const [k, v] of Object.entries(target)) {
    if (v === undefined || v === null || v === '') params.delete(k);
    else params.set(k, String(v));
  }
  return pageQuery(params);
}

export function navigate(changes: Query, replace = false) {
  const next = href(changes);
  if (next === (location.search + location.hash || '/')) return;
  if (replace) history.replaceState(null, '', next);
  else history.pushState(null, '', next);
  window.dispatchEvent(new Event('daytwobench:navigate'));
}

export function showPage(page: Page, changes: Query = {}) {
  navigate({ tab: page, ...clearNavSource, ...changes });
  window.scrollTo({ top: 0, behavior: 'instant' });
}

export function navigateClick(page: Page, changes: Query = {}) {
  return (event: {
    defaultPrevented: boolean; button: number; metaKey: boolean; ctrlKey: boolean; shiftKey: boolean; altKey: boolean;
    preventDefault: () => void;
  }) => {
    if (event.defaultPrevented || event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
    event.preventDefault();
    showPage(page, changes);
  };
}

function subscribe(callback: () => void) {
  window.addEventListener('popstate', callback);
  window.addEventListener('hashchange', callback);
  window.addEventListener('daytwobench:navigate', callback);
  return () => {
    window.removeEventListener('popstate', callback);
    window.removeEventListener('hashchange', callback);
    window.removeEventListener('daytwobench:navigate', callback);
  };
}

export function useQuery() {
  return new URLSearchParams(useSyncExternalStore(subscribe, currentQuery));
}

export const runUrl = (id: string) => '/api/runs/' + encodeURIComponent(id);

export class RequestFailure extends Error {
  readonly error?: string;
  readonly code?: string;
  readonly params?: ApiFailure['params'];
  readonly findings?: ApiFailure['findings'];

  constructor(readonly status: number, body?: ApiFailure, readonly parsed = true) {
    super(typeof body?.error === 'string' ? body.error : '');
    this.error = this.message;
    this.code = body?.code;
    this.params = body?.params;
    this.findings = Array.isArray(body?.findings) ? body.findings : undefined;
  }
}

export async function request(url: string, options: RequestInit = {}) {
  const res = await fetch(url, { ...options, cache: 'no-store' });
  if (!res.ok) {
    let body;
    try { body = await res.json(); }
    catch { throw new RequestFailure(res.status, undefined, false); }
    throw new RequestFailure(res.status, body);
  }
  return res;
}

export async function api<T>(url: string, options?: RequestInit): Promise<T> {
  const res = await request(url, options);
  return (res.headers.get('content-type')?.includes('application/json') ? res.json() : res.text()) as Promise<T>;
}

type Method = 'POST' | 'PUT' | 'DELETE';
export const jsonRequest = (method: Method, body: string, headers?: Record<string, string>) => ({
  method, headers: { 'Content-Type': 'application/json', ...headers }, body,
});

export function send<T>(url: string, method: Method, body: unknown = {}, headers?: Record<string, string>) {
  return api<T>(url, jsonRequest(method, JSON.stringify(body), headers));
}
// Keep the exact reviewed payload for each unresolved launch across panel changes.
type Launch = { key: string; body: string; candidates: Set<string>; recovering?: boolean };
const launches = new Map<string, Launch>();

export async function post<T>(url: string, body?: unknown) {
  const suite = url === '/api/suites';
  if (!isRecord(body) || body.dryRun || !(suite || url === '/api/runs' || /^\/api\/runs\/[^/]+\/branch-resume$/.test(url))) {
    return send<T>(url, 'POST', body);
  }
  // A preview can disappear when the sheet closes. Retry the original digest until the outcome is known.
  const input = canonical([url, suite ? { ...body, expectedPlanDigest: undefined } : body]);
  const previous = launches.get(input);
  // Refuse new intents instead of evicting a potentially paid launch.
  if (!previous && launches.size >= 128) throw new RequestFailure(429, { code: 'error.busy' });
  // Different previews share an intent. Any submitted version may already own the receipt.
  const reviewed = suite && body.expectedPlanDigest && !previous?.recovering;
  const payload = previous && !reviewed ? previous.body : canonical(body);
  const pending: Launch = {
    key: previous?.key ?? crypto.randomUUID(), body: payload, recovering: previous?.recovering,
    candidates: new Set(previous?.candidates).add(payload),
  };
  launches.set(input, pending);
  const retire = () => { if (launches.get(input) === pending) launches.delete(input); };
  try {
    const response = await api<T>(url, jsonRequest('POST', pending.body, { 'Idempotency-Key': pending.key }));
    retire();
    return response;
  } catch (error) {
    if (launches.get(input) === pending && error instanceof RequestFailure && error.parsed &&
        error.status >= 400 && error.status < 500) {
      // Only a confirmed key conflict proves that trying an earlier (possibly
      // unreviewed) payload can retrieve a receipt without launching a new plan.
      if (suite && error.status === 409 && error.code === 'error.requestConflict') {
        pending.candidates.delete(payload);
        const next = pending.candidates.values().next();
        if (next.done) retire();
        else launches.set(input, { ...pending, body: next.value, recovering: true });
      } else if (!suite || error.status !== 409 || (error.code && error.code !== 'error.alreadyActive')) {
        retire();
      }
    }
    throw error;
  }
}

export function useAction<T = void>() {
  const [state, set] = useState<{ busy?: boolean; data?: T; error?: Error }>({});
  const reset = useCallback(() => set({}), []);
  async function run(action: () => Promise<T>) {
    if (state.busy) return;
    const started = { busy: true };
    set(started);
    let result: typeof state;
    try { result = { data: await action() }; }
    catch (error) { result = { error: error as Error }; }
    // A reset or newer action retires this response, even if the server already finished.
    set(current => current === started ? result : current);
  }
  return { ...state, busy: !!state.busy, run, reset };
}

export function runRevision(run: RunState) {
  // A sibling can finish between catalog refreshes while the run stays paused.
  const paused = run.status === 'paused' && Object.values(run.arms).map(arm =>
    [arm.armId, arm.status, arm.pauseReason, arm.onboarding.status, arm.tasks.map(task => task.status)]);
  return JSON.stringify([run.status, run.hasVerdict, run.verdictSha256, run.finishedAt, run.pauseReason, paused]);
}

// Only read-only queries belong here. Repeating a mutation on refresh is unsafe.
export function useResource<T>(url?: string, options: number | { post?: unknown; revision?: string; interval?: number } = 0) {
  const interval = typeof options === 'number' ? options : options.interval;
  const body = typeof options === 'number' ? undefined : JSON.stringify(options.post);
  const revision = typeof options === 'number' ? undefined : options.revision;
  const [value, setValue] = useState<{ url: string; body?: string; revision?: string; data?: T; error?: Error }>();
  const [version, setVersion] = useState(0);
  const refresh = useCallback(() => setVersion(v => v + 1), []);
  useEffect(() => {
    if (!url) { setValue(undefined); return; }
    const controller = new AbortController();
    let timer: number | undefined;
    async function load(requestUrl: string) {
      try {
        const options = body === undefined ? {} : jsonRequest('POST', body);
        const data = await api<T>(requestUrl, { ...options, signal: controller.signal });
        if (!controller.signal.aborted) setValue({ url: requestUrl, body, revision, data });
      } catch (e) {
        if (!controller.signal.aborted) setValue(previous => ({
          url: requestUrl, body, revision, error: e as Error,
          data: previous?.url === requestUrl && previous.body === body && previous.revision === revision ? previous.data : undefined,
        }));
      } finally {
        if (interval && !controller.signal.aborted) timer = window.setTimeout(() => {
          if (document.hidden) timer = window.setTimeout(() => void load(requestUrl), interval);
          else void load(requestUrl);
        }, interval);
      }
    }
    void load(url);
    return () => { controller.abort(); window.clearTimeout(timer); };
  }, [url, body, revision, interval, version]);
  const current = url && value?.url === url && value.body === body && value.revision === revision ? value : undefined;
  return { data: current?.data, error: current?.error, loading: !!url && !current, refresh };
}

export function fetchDiscovery(opts?: {
  refresh?: boolean;
  quota?: boolean;
  signal?: AbortSignal;
}) {
  const params = new URLSearchParams();
  if (opts?.refresh) params.set('refresh', '1');
  if (opts?.quota) params.set('quota', '1');
  const query = params.toString();
  const url = query ? `/api/discovery?${query}` : '/api/discovery';
  return api<CatalogResponses['discovery']>(url, opts?.signal ? { signal: opts.signal } : undefined);
}

export interface DiscoveryViewState {
  discovery?: CatalogResponses['discovery'];
  probing: boolean;
  failed: boolean;
}

export function createDiscoveryLoader(
  onChange: (state: DiscoveryViewState) => void,
  fetcher: typeof fetchDiscovery = fetchDiscovery,
) {
  let current: DiscoveryViewState = { probing: false, failed: false };
  let activeController: AbortController | null = null;
  let seq = 0;

  const publish = (patch: Partial<DiscoveryViewState>) => {
    current = { ...current, ...patch };
    onChange(current);
  };

  async function load(refresh = false): Promise<void> {
    activeController?.abort();
    const controller = new AbortController();
    activeController = controller;
    const token = ++seq;
    publish({ probing: true });
    try {
      const next = await fetcher({ refresh, quota: true, signal: controller.signal });
      if (token !== seq) return;
      if (controller.signal.aborted) {
        publish({ probing: false });
        return;
      }
      publish({ discovery: next, failed: false, probing: false });
    } catch {
      if (token !== seq) return;
      if (controller.signal.aborted) {
        publish({ probing: false });
        return;
      }
      publish({ failed: true, probing: false });
    }
  }

  function dispose(): void {
    seq += 1;
    activeController?.abort();
    activeController = null;
  }

  return { load, dispose, getState: () => current };
}

export const runLink = (run: string) => ({
  run, ...clearEvidence, ...clearNavSource, ...clearForgeBoard, arm: null,
});
