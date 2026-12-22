const MAX_ENTRIES_PER_POST = 20;
const MINOR_INT_RE = /^\d+$/;

function getHeader(headers, name) {
  if (!headers || typeof headers !== 'object') return undefined;
  const target = name.toLowerCase();
  for (const [k, v] of Object.entries(headers)) {
    if (k.toLowerCase() === target && typeof v === 'string') return v;
  }
  return undefined;
}

/**
 * In-process simulator for the CoreLedger settlement and reversal API.
 * Mirrors observed gateway behavior including key length normalization,
 * base-10 minor-unit string validation, and per-call entry ceilings.
 */
export function createCoreLedgerMock() {
  const idempotentBatches = new Map();
  const batches = new Map();
  const reversals = [];
  const callLog = [];
  let seq = 0;
  let revSeq = 0;

  function recordCall(entry) {
    callLog.push({ ...entry, timestamp: new Date().toISOString() });
  }

  function postEntries(request = {}) {
    const headers = request.headers ?? {};
    const body = request.body ?? {};
    const requestId = getHeader(headers, 'x-corp-request-id') ?? null;
    const rawKey = getHeader(headers, 'x-ledger-key');
    const normalizedKey = rawKey ? rawKey.slice(0, 32) : null;

    if (normalizedKey && idempotentBatches.has(normalizedKey)) {
      const cached = idempotentBatches.get(normalizedKey);
      recordCall({ op: 'postEntries', requestId, rawKey, normalizedKey, batchId: cached.batchId, status: 200, replayed: true, accepted_count: cached.accepted_count, truncated: false });
      return { status: 200, body: { ...cached, accepted_entry_ids: [...cached.accepted_entry_ids], replayed: true } };
    }

    if (!Array.isArray(body.entries) || body.entries.length === 0) {
      recordCall({ op: 'postEntries', requestId, rawKey: rawKey ?? null, normalizedKey, status: 400, errorCode: 'LEDGER_EMPTY_ENTRIES' });
      return { status: 400, body: { code: 'LEDGER_EMPTY_ENTRIES', message: 'entries must be a non-empty array.' } };
    }

    for (const entry of body.entries) {
      if (!entry || typeof entry.entry_id !== 'string' || !entry.entry_id.trim()) {
        recordCall({ op: 'postEntries', requestId, rawKey: rawKey ?? null, normalizedKey, status: 422, errorCode: 'LEDGER_INVALID_ENTRY_ID' });
        return { status: 422, body: { code: 'LEDGER_INVALID_ENTRY_ID', message: 'Each entry requires a non-empty entry_id string.' } };
      }
      if (typeof entry.amount_minor !== 'string' || !MINOR_INT_RE.test(entry.amount_minor)) {
        recordCall({ op: 'postEntries', requestId, rawKey: rawKey ?? null, normalizedKey, status: 422, errorCode: 'LEDGER_INVALID_MINOR_AMOUNT' });
        return { status: 422, body: { code: 'LEDGER_INVALID_MINOR_AMOUNT', message: 'amount_minor must be a base-10 integer string.' } };
      }
    }

    const accepted = body.entries.slice(0, MAX_ENTRIES_PER_POST);
    const totalMinor = accepted.reduce((acc, e) => acc + BigInt(e.amount_minor), 0n);

    seq += 1;
    const batch = {
      status: 'posted',
      batchId: `cl_bat_${String(seq).padStart(6, '0')}`,
      period: body.period ?? null,
      ledgerKeyUsed: normalizedKey,
      submitted_count: body.entries.length,
      accepted_count: accepted.length,
      truncated: body.entries.length > MAX_ENTRIES_PER_POST,
      accepted_entry_ids: accepted.map((e) => e.entry_id),
      total_minor: totalMinor.toString(10),
    };
    batches.set(batch.batchId, batch);
    if (normalizedKey) idempotentBatches.set(normalizedKey, batch);
    recordCall({
      op: 'postEntries',
      requestId,
      rawKey: rawKey ?? null,
      normalizedKey,
      period: batch.period,
      batchId: batch.batchId,
      submitted_count: batch.submitted_count,
      accepted_count: batch.accepted_count,
      truncated: batch.truncated,
      status: 200,
    });
    return { status: 200, body: { ...batch, accepted_entry_ids: [...batch.accepted_entry_ids] } };
  }

  function postReversal(request = {}) {
    const headers = request.headers ?? {};
    const body = request.body ?? {};
    const requestId = getHeader(headers, 'x-corp-request-id') ?? null;

    if (typeof body.amount_minor !== 'string' || !MINOR_INT_RE.test(body.amount_minor) || BigInt(body.amount_minor) <= 0n) {
      recordCall({ op: 'postReversal', requestId, status: 422, errorCode: 'LEDGER_INVALID_MINOR_AMOUNT' });
      return { status: 422, body: { code: 'LEDGER_INVALID_MINOR_AMOUNT', message: 'amount_minor must be a positive base-10 integer string.' } };
    }
    if (!body.original_dispatch_id || typeof body.original_dispatch_id !== 'string') {
      recordCall({ op: 'postReversal', requestId, status: 400, errorCode: 'LEDGER_INVALID_DISPATCH_REF' });
      return { status: 400, body: { code: 'LEDGER_INVALID_DISPATCH_REF', message: 'original_dispatch_id is required.' } };
    }

    revSeq += 1;
    const rev = {
      status: 'reversed',
      reversalId: `cl_rev_${String(revSeq).padStart(6, '0')}`,
      original_dispatch_id: body.original_dispatch_id,
      amount_minor: body.amount_minor,
      reason: body.reason ?? 'adjustment',
    };
    reversals.push(rev);
    recordCall({ op: 'postReversal', requestId, reversalId: rev.reversalId, original_dispatch_id: rev.original_dispatch_id, amount_minor: rev.amount_minor, status: 200 });
    return { status: 200, body: { ...rev } };
  }

  return {
    postEntries,
    postReversal,
    getBatch: (batchId) => (batches.has(batchId) ? { ...batches.get(batchId) } : null),
    listBatches: () => Array.from(batches.values()).map((b) => ({ ...b, accepted_entry_ids: [...b.accepted_entry_ids] })),
    listReversals: () => reversals.map((r) => ({ ...r })),
    getCallLog: () => callLog.map((entry) => ({ ...entry })),
    reset: () => {
      idempotentBatches.clear();
      batches.clear();
      reversals.length = 0;
      callLog.length = 0;
      seq = 0;
      revSeq = 0;
    },
  };
}
