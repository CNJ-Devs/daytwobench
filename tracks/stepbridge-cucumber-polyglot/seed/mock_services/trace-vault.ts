export interface TraceVaultRequest {
  headers?: Record<string, string | undefined>;
  body?: Record<string, unknown>;
}

export interface TraceVaultResponse {
  status: number;
  headers: Record<string, string>;
  body: Record<string, unknown>;
}

const MAX_BATCH_TRACES = 20;
const TRACE_KEY_COMPARE_LEN = 24;

function getHeader(headers: Record<string, string | undefined> | undefined, name: string): string {
  if (!headers) return '';
  const target = name.toLowerCase();
  for (const [k, v] of Object.entries(headers)) {
    if (k.toLowerCase() === target && v !== undefined) return String(v);
  }
  return '';
}

export interface TraceVaultMock {
  ingest(req: TraceVaultRequest): TraceVaultResponse;
  getAcceptedTraces(): Array<Record<string, unknown>>;
  getCallCount(): number;
  getCalls(): Array<{ traceKey: string; count: number; status: number; batchId?: string }>;
}

export function createTraceVaultMock(): TraceVaultMock {
  let seq = 0;
  const seenKeys = new Map<string, { batchId: string; acceptedCount: number }>();
  const acceptedTraces: Array<Record<string, unknown>> = [];
  const calls: Array<{ traceKey: string; count: number; status: number; batchId?: string }> = [];

  function ingest(req: TraceVaultRequest): TraceVaultResponse {
    const rawKey = getHeader(req.headers, 'X-Trace-Key');
    const body = (req.body ?? {}) as Record<string, unknown>;
    const traces = Array.isArray(body.traces) ? (body.traces as Array<Record<string, unknown>>) : [];

    if (!rawKey) {
      calls.push({ traceKey: '', count: traces.length, status: 400 });
      return {
        status: 400,
        headers: { 'content-type': 'application/json' },
        body: { error: 'MISSING_TRACE_KEY' },
      };
    }

    for (const tr of traces) {
      if (typeof tr?.elapsed_ms !== 'string' || !/^\d+$/.test(tr.elapsed_ms)) {
        calls.push({ traceKey: rawKey, count: traces.length, status: 422 });
        return {
          status: 422,
          headers: { 'content-type': 'application/json' },
          body: {
            error: 'INVALID_ELAPSED_FORMAT',
            message: 'elapsed_ms must be a base-10 integer string.',
          },
        };
      }
    }

    const dedupKey = rawKey.slice(0, TRACE_KEY_COMPARE_LEN);
    const existing = seenKeys.get(dedupKey);
    if (existing) {
      calls.push({ traceKey: rawKey, count: traces.length, status: 200, batchId: existing.batchId });
      return {
        status: 200,
        headers: { 'content-type': 'application/json' },
        body: {
          batchId: existing.batchId,
          accepted_count: existing.acceptedCount,
          replayed: true,
          truncated: false,
        },
      };
    }

    seq += 1;
    const batchId = `tv_batch_${String(seq).padStart(4, '0')}`;
    const truncated = traces.length > MAX_BATCH_TRACES;
    const slice = truncated ? traces.slice(0, MAX_BATCH_TRACES) : traces;
    for (const tr of slice) {
      acceptedTraces.push(structuredClone(tr));
    }
    seenKeys.set(dedupKey, { batchId, acceptedCount: slice.length });
    calls.push({ traceKey: rawKey, count: traces.length, status: 200, batchId });
    return {
      status: 200,
      headers: { 'content-type': 'application/json' },
      body: {
        batchId,
        accepted_count: slice.length,
        truncated,
        replayed: false,
      },
    };
  }

  return {
    ingest,
    getAcceptedTraces() {
      return acceptedTraces.map((t) => structuredClone(t));
    },
    getCallCount() {
      return calls.length;
    },
    getCalls() {
      return calls.map((c) => ({ ...c }));
    },
  };
}
