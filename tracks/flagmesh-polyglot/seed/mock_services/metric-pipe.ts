export interface MetricPipeRequest {
  headers?: Record<string, string | undefined>;
  body?: Record<string, unknown>;
}

export interface MetricPipeResponse {
  status: number;
  headers: Record<string, string>;
  body: Record<string, unknown>;
}

const MAX_BATCH_EVENTS = 25;
const INGEST_KEY_COMPARE_LEN = 28;

function getHeader(headers: Record<string, string | undefined> | undefined, name: string): string {
  if (!headers) return '';
  const target = name.toLowerCase();
  for (const [k, v] of Object.entries(headers)) {
    if (k.toLowerCase() === target && v !== undefined) return String(v);
  }
  return '';
}

export interface MetricPipeMock {
  ingest(req: MetricPipeRequest): MetricPipeResponse;
  getAcceptedEvents(): Array<Record<string, unknown>>;
  getCallCount(): number;
  getCalls(): Array<{ ingestKey: string; count: number; status: number; batchId?: string }>;
}

export function createMetricPipeMock(): MetricPipeMock {
  let seq = 0;
  const seenKeys = new Map<string, { batchId: string; acceptedCount: number }>();
  const acceptedEvents: Array<Record<string, unknown>> = [];
  const calls: Array<{ ingestKey: string; count: number; status: number; batchId?: string }> = [];

  function ingest(req: MetricPipeRequest): MetricPipeResponse {
    const rawKey = getHeader(req.headers, 'X-Ingest-Key');
    const body = (req.body ?? {}) as Record<string, unknown>;
    const events = Array.isArray(body.events) ? (body.events as Array<Record<string, unknown>>) : [];

    if (!rawKey) {
      calls.push({ ingestKey: '', count: events.length, status: 400 });
      return {
        status: 400,
        headers: { 'content-type': 'application/json' },
        body: { error: 'MISSING_INGEST_KEY' },
      };
    }

    for (const ev of events) {
      if (typeof ev?.duration_ms !== 'string' || !/^\d+$/.test(ev.duration_ms)) {
        calls.push({ ingestKey: rawKey, count: events.length, status: 422 });
        return {
          status: 422,
          headers: { 'content-type': 'application/json' },
          body: {
            error: 'INVALID_DURATION_FORMAT',
            message: 'duration_ms must be a base-10 integer string.',
          },
        };
      }
    }

    const dedupKey = rawKey.slice(0, INGEST_KEY_COMPARE_LEN);
    const existing = seenKeys.get(dedupKey);
    if (existing) {
      calls.push({ ingestKey: rawKey, count: events.length, status: 200, batchId: existing.batchId });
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
    const batchId = `mp_batch_${String(seq).padStart(4, '0')}`;
    const truncated = events.length > MAX_BATCH_EVENTS;
    const slice = truncated ? events.slice(0, MAX_BATCH_EVENTS) : events;
    for (const ev of slice) {
      acceptedEvents.push(structuredClone(ev));
    }
    seenKeys.set(dedupKey, { batchId, acceptedCount: slice.length });
    calls.push({ ingestKey: rawKey, count: events.length, status: 200, batchId });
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
    getAcceptedEvents() {
      return acceptedEvents.map((e) => structuredClone(e));
    },
    getCallCount() {
      return calls.length;
    },
    getCalls() {
      return calls.map((c) => ({ ...c }));
    },
  };
}
