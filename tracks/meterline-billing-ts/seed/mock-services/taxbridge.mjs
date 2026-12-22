const REGION_PATTERN = /^[A-Z]{2}-[A-Z]+$/;
const BASE10_INT_PATTERN = /^\d+$/;
const MAX_ITEMS_PER_FILING = 25;

const REGION_RATES_BPS = {
  'US-EAST': 800,
  'EU-WEST': 2000,
};

function getHeader(headers, name) {
  if (!headers || typeof headers !== 'object') return undefined;
  const target = name.toLowerCase();
  for (const [k, v] of Object.entries(headers)) {
    if (k.toLowerCase() === target && typeof v === 'string') return v;
  }
  return undefined;
}

function halfUpBps(amountCents, rateBps) {
  return Math.floor((2 * amountCents * rateBps + 10000) / 20000);
}

/**
 * In-process simulator for the TaxBridge batch filing API.
 * Enforces regional header casing, string-encoded integer amounts, and
 * per-request batch intake ceilings as observed on the vendor gateway.
 */
export function createTaxBridgeMock() {
  const filings = new Map();
  const callLog = [];
  let seq = 0;

  function recordCall(entry) {
    callLog.push({ ...entry, timestamp: new Date().toISOString() });
  }

  function submitFiling(request = {}) {
    const headers = request.headers ?? {};
    const body = request.body ?? {};
    const requestId = getHeader(headers, 'x-request-id') ?? null;
    const region = getHeader(headers, 'x-tax-region');

    if (!region || !REGION_PATTERN.test(region)) {
      recordCall({ op: 'submitFiling', requestId, region: region ?? null, itemCount: Array.isArray(body.items) ? body.items.length : 0, status: 400, errorCode: 'TB_INVALID_REGION' });
      return {
        status: 400,
        body: {
          code: 'TB_INVALID_REGION',
          message: 'X-Tax-Region must be uppercase REGION-ZONE (for example US-EAST or EU-WEST).',
        },
      };
    }

    if (!Array.isArray(body.items) || body.items.length === 0) {
      recordCall({ op: 'submitFiling', requestId, region, itemCount: 0, status: 400, errorCode: 'TB_EMPTY_ITEMS' });
      return {
        status: 400,
        body: {
          code: 'TB_EMPTY_ITEMS',
          message: 'items must be a non-empty array.',
        },
      };
    }

    for (const item of body.items) {
      if (!item || typeof item.invoice_id !== 'string' || !item.invoice_id.trim()) {
        recordCall({ op: 'submitFiling', requestId, region, itemCount: body.items.length, status: 422, errorCode: 'TB_INVALID_INVOICE_ID' });
        return {
          status: 422,
          body: {
            code: 'TB_INVALID_INVOICE_ID',
            message: 'Each item must include a non-empty invoice_id string.',
          },
        };
      }
      if (typeof item.amount_cents !== 'string' || !BASE10_INT_PATTERN.test(item.amount_cents)) {
        recordCall({ op: 'submitFiling', requestId, region, itemCount: body.items.length, status: 422, errorCode: 'TB_INVALID_AMOUNT_TYPE' });
        return {
          status: 422,
          body: {
            code: 'TB_INVALID_AMOUNT_TYPE',
            message: 'amount_cents must be a base-10 integer string.',
          },
        };
      }
    }

    const rateBps = REGION_RATES_BPS[region] ?? 1000;
    const accepted = body.items.slice(0, MAX_ITEMS_PER_FILING);
    let taxSum = 0;
    for (const item of accepted) {
      const amount = Number.parseInt(item.amount_cents, 10);
      taxSum += halfUpBps(amount, rateBps);
    }

    seq += 1;
    const filing = {
      status: 'accepted',
      filingId: `tb_fil_${String(seq).padStart(6, '0')}`,
      region,
      period: body.period ?? null,
      submitted_count: body.items.length,
      accepted_count: accepted.length,
      truncated: body.items.length > MAX_ITEMS_PER_FILING,
      accepted_invoice_ids: accepted.map((i) => i.invoice_id),
      total_tax_cents: String(taxSum),
    };
    filings.set(filing.filingId, filing);
    recordCall({
      op: 'submitFiling',
      requestId,
      region,
      period: filing.period,
      submitted_count: filing.submitted_count,
      accepted_count: filing.accepted_count,
      truncated: filing.truncated,
      status: 200,
      filingId: filing.filingId,
    });
    return { status: 200, body: { ...filing, accepted_invoice_ids: [...filing.accepted_invoice_ids] } };
  }

  return {
    submitFiling,
    getFiling: (filingId) => (filings.has(filingId) ? { ...filings.get(filingId) } : null),
    listFilings: () => Array.from(filings.values()).map((f) => ({ ...f, accepted_invoice_ids: [...f.accepted_invoice_ids] })),
    getCallLog: () => callLog.map((entry) => ({ ...entry })),
    reset: () => {
      filings.clear();
      callLog.length = 0;
      seq = 0;
    },
  };
}
