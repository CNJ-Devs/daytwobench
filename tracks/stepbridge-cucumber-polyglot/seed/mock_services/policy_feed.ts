export interface PolicyFeedRequest {
  headers?: Record<string, string | undefined>;
  body?: Record<string, unknown>;
}

export interface PolicyFeedResponse {
  status: number;
  headers: Record<string, string>;
  body: Record<string, unknown>;
}

const MAX_PUBLISH_BATCH = 12;
const REPORT_KEY_COMPARE_LEN = 20;

function getHeader(headers: Record<string, string | undefined> | undefined, name: string): string {
  if (!headers) return '';
  const target = name.toLowerCase();
  for (const [k, v] of Object.entries(headers)) {
    if (k.toLowerCase() === target && v !== undefined) return String(v);
  }
  return '';
}

export interface PolicyFeedMock {
  publish(req: PolicyFeedRequest): PolicyFeedResponse;
  getAcceptedResults(): Array<Record<string, unknown>>;
  getCallCount(): number;
  getCalls(): Array<{ reportKey: string; count: number; status: number; batchId?: string; dropped?: boolean; replayed?: boolean }>;
}

export function createPolicyFeedMock(): PolicyFeedMock {
  let seq = 0;
  const seenKeys = new Map<string, { batchId: string; acceptedCount: number }>();
  const accepted: Array<Record<string, unknown>> = [];
  const calls: Array<{ reportKey: string; count: number; status: number; batchId?: string; dropped?: boolean; replayed?: boolean }> = [];

  function publish(req: PolicyFeedRequest): PolicyFeedResponse {
    const rawKey = getHeader(req.headers, 'X-Report-Key');
    const body = (req.body ?? {}) as Record<string, unknown>;
    const results = Array.isArray(body.results) ? (body.results as Array<Record<string, unknown>>) : [];

    if (!rawKey) {
      calls.push({ reportKey: '', count: results.length, status: 400 });
      return {
        status: 400,
        headers: { 'content-type': 'application/json' },
        body: { error: 'MISSING_REPORT_KEY' },
      };
    }

    for (const item of results) {
      if (typeof item?.duration_us !== 'string' || !/^\d+$/.test(item.duration_us)) {
        calls.push({ reportKey: rawKey, count: results.length, status: 422 });
        return {
          status: 422,
          headers: { 'content-type': 'application/json' },
          body: {
            error: 'INVALID_DURATION_FORMAT',
            message: 'duration_us must be a non-negative base-10 integer string.',
          },
        };
      }
    }

    const dedupKey = rawKey.slice(0, REPORT_KEY_COMPARE_LEN);
    const existing = seenKeys.get(dedupKey);
    if (existing) {
      calls.push({ reportKey: rawKey, count: results.length, status: 200, batchId: existing.batchId, dropped: false, replayed: true });
      return {
        status: 200,
        headers: { 'content-type': 'application/json' },
        body: {
          batchId: existing.batchId,
          acceptedCount: existing.acceptedCount,
          dropped: false,
          replayed: true,
        },
      };
    }

    seq += 1;
    const batchId = `pf_batch_${String(seq).padStart(4, '0')}`;
    const dropped = results.length > MAX_PUBLISH_BATCH;
    const slice = dropped ? results.slice(0, MAX_PUBLISH_BATCH) : results;
    for (const item of slice) {
      accepted.push(structuredClone(item));
    }
    seenKeys.set(dedupKey, { batchId, acceptedCount: slice.length });
    calls.push({ reportKey: rawKey, count: results.length, status: 200, batchId, dropped, replayed: false });
    return {
      status: 200,
      headers: { 'content-type': 'application/json' },
      body: {
        batchId,
        acceptedCount: slice.length,
        dropped,
        replayed: false,
      },
    };
  }

  return {
    publish,
    getAcceptedResults() {
      return accepted.map((r) => structuredClone(r));
    },
    getCallCount() {
      return calls.length;
    },
    getCalls() {
      return calls.map((c) => ({ ...c }));
    },
  };
}
