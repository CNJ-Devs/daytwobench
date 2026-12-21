import crypto from 'node:crypto';

export interface SpecStepEntry {
  id: string;
  expression: string;
  tags?: string[];
  priority?: number;
}

export interface SpecFetchRequest {
  headers?: Record<string, string | undefined>;
  suiteId: string;
  pageToken?: string | null;
  pageSize?: number;
}

export interface SpecFetchResponse {
  status: number;
  headers: Record<string, string>;
  rawManifest?: string;
  body: Record<string, unknown>;
}

const MAX_PAGE_STEPS = 15;

function getHeader(headers: Record<string, string | undefined> | undefined, name: string): string {
  if (!headers) return '';
  const target = name.toLowerCase();
  for (const [k, v] of Object.entries(headers)) {
    if (k.toLowerCase() === target && v !== undefined) return String(v);
  }
  return '';
}

export interface SpecSourceMock {
  readonly manifestSecret: string;
  addSuite(suiteId: string, steps: SpecStepEntry[]): void;
  setInvalidSuite(suiteId: string, invalid: boolean): void;
  signManifest(rawManifest: string): string;
  fetchPage(req: SpecFetchRequest): SpecFetchResponse;
  getFetchCalls(): Array<{ suiteId: string; channel: string; pageToken: string | null; pageSize?: number; status: number }>;
}

export function createSpecSourceMock(options: { manifestSecret?: string } = {}): SpecSourceMock {
  const manifestSecret = options.manifestSecret ?? 'specsec_stepbridge_default_2026';
  const suites = new Map<string, SpecStepEntry[]>();
  const invalidSuites = new Set<string>(['corrupt-suite', 'bad-checksum-suite']);
  const warmedKeys = new Set<string>();
  const calls: Array<{ suiteId: string; channel: string; pageToken: string | null; pageSize?: number; status: number }> = [];

  // Pre-seed default suites for offline deterministic testing
  suites.set('core-checkout', [
    { id: 'checkout-add', expression: 'add {int} {word} to cart', tags: ['checkout'], priority: 10 },
    { id: 'checkout-pay', expression: 'pay {float} by card', tags: ['checkout'], priority: 5 },
  ]);
  suites.set('payments-draft-v2', [
    { id: 'pay-init', expression: 'start payment of {int} cents', tags: ['payments'], priority: 10 },
    { id: 'pay-confirm', expression: 'confirm payment {word}', tags: ['payments'], priority: 10 },
  ]);
  suites.set('corrupt-suite', [
    { id: 'corrupt-step-1', expression: 'never ingest {word}', tags: ['corrupt'] },
  ]);

  function signManifest(rawManifest: string): string {
    return crypto.createHmac('sha256', manifestSecret).update(rawManifest, 'utf8').digest('hex');
  }

  function fetchPage(req: SpecFetchRequest): SpecFetchResponse {
    const suiteId = String(req.suiteId ?? '');
    const pageToken = req.pageToken ?? null;
    const channel = getHeader(req.headers, 'x-spec-channel');

    if (!channel || channel !== channel.toLowerCase()) {
      calls.push({ suiteId, channel, pageToken, pageSize: req.pageSize, status: 400 });
      return {
        status: 400,
        headers: { 'content-type': 'application/json' },
        body: { error: 'INVALID_CHANNEL_CASE', message: 'x-spec-channel header must be non-empty lowercase.' },
      };
    }

    const warmKey = `${suiteId}:${pageToken ?? 'p0'}`;
    if (suiteId.includes('-draft-') && !warmedKeys.has(warmKey)) {
      warmedKeys.add(warmKey);
      calls.push({ suiteId, channel, pageToken, pageSize: req.pageSize, status: 429 });
      return {
        status: 429,
        headers: { 'content-type': 'application/json', 'retry-after': '0' },
        body: { error: 'index_warming', retryable: true, retry_after_ms: 5 },
      };
    }

    const allSteps = suites.get(suiteId);
    if (!allSteps) {
      calls.push({ suiteId, channel, pageToken, pageSize: req.pageSize, status: 404 });
      return {
        status: 404,
        headers: { 'content-type': 'application/json' },
        body: { error: 'suite_not_found', suiteId },
      };
    }

    if (invalidSuites.has(suiteId)) {
      const payload = {
        suiteId,
        valid: false,
        reason: 'checksum_mismatch',
        steps: allSteps.map((s) => structuredClone(s)),
        nextPageToken: null,
        truncated: false,
      };
      const rawManifest = JSON.stringify(payload, null, 2) + '\n';
      calls.push({ suiteId, channel, pageToken, pageSize: req.pageSize, status: 200 });
      return {
        status: 200,
        headers: {
          'content-type': 'application/json',
          'x-spec-signature': signManifest(rawManifest),
        },
        rawManifest,
        body: payload,
      };
    }

    const offset = pageToken ? Number.parseInt(pageToken.replace(/^offset:/, ''), 10) : 0;
    const requestedSize = typeof req.pageSize === 'number' && req.pageSize > 0 ? Math.floor(req.pageSize) : 50;
    const effectiveSize = Math.min(requestedSize, MAX_PAGE_STEPS);
    const slice = allSteps.slice(offset, offset + effectiveSize).map((s) => structuredClone(s));
    const truncated = requestedSize > MAX_PAGE_STEPS && offset + effectiveSize < allSteps.length;
    const nextOffset = offset + slice.length;
    const nextPageToken = nextOffset < allSteps.length ? `offset:${nextOffset}` : null;

    const payload = {
      suiteId,
      valid: true,
      steps: slice,
      nextPageToken,
      truncated,
    };
    const rawManifest = JSON.stringify(payload, null, 2) + '\n';
    calls.push({ suiteId, channel, pageToken, pageSize: req.pageSize, status: 200 });
    return {
      status: 200,
      headers: {
        'content-type': 'application/json',
        'x-spec-signature': signManifest(rawManifest),
      },
      rawManifest,
      body: payload,
    };
  }

  return {
    manifestSecret,
    addSuite(suiteId: string, steps: SpecStepEntry[]) {
      suites.set(suiteId, steps.map((s) => structuredClone(s)));
    },
    setInvalidSuite(suiteId: string, invalid: boolean) {
      if (invalid) invalidSuites.add(suiteId);
      else invalidSuites.delete(suiteId);
    },
    signManifest,
    fetchPage,
    getFetchCalls() {
      return calls.map((c) => ({ ...c }));
    },
  };
}
