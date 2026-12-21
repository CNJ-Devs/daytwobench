import crypto from 'node:crypto';

const SUPPORTED_CURRENCIES = new Set(['USD', 'EUR', 'GBP']);
export const DEFAULT_PAYVAULT_WEBHOOK_SECRET = 'pv_whsec_meterline_local_dev';

function getHeader(headers, name) {
  if (!headers || typeof headers !== 'object') return undefined;
  const target = name.toLowerCase();
  for (const [k, v] of Object.entries(headers)) {
    if (k.toLowerCase() === target && typeof v === 'string') return v;
  }
  return undefined;
}

/**
 * In-process simulator for the PayVault v3 charges and webhooks API.
 * Mirrors observed gateway behavior including key normalization, transient
 * shard-leader handoff responses, and raw-payload webhook signatures.
 */
export function createPayVaultMock(options = {}) {
  const webhookSecret = options.webhookSecret ?? DEFAULT_PAYVAULT_WEBHOOK_SECRET;
  const idempotentReceipts = new Map();
  const charges = new Map();
  const refunds = [];
  const transientSeen = new Set();
  const callLog = [];
  let transientQueue = 0;
  let seq = 0;
  let refundSeq = 0;

  function recordCall(entry) {
    callLog.push({ ...entry, timestamp: new Date().toISOString() });
  }

  function charge(request = {}) {
    const headers = request.headers ?? {};
    const body = request.body ?? {};
    const requestId = getHeader(headers, 'x-request-id') ?? null;
    const rawKey = getHeader(headers, 'idempotency-key');
    const normalizedKey = rawKey ? rawKey.slice(0, 36) : null;

    if (!Number.isInteger(body.amountCents) || body.amountCents <= 0) {
      const response = {
        status: 400,
        body: {
          error: {
            code: 'PV_4001',
            retryable: false,
            message: 'Invalid charge amount; expected positive integer cents.',
          },
        },
      };
      recordCall({ op: 'charge', requestId, rawKey: rawKey ?? null, normalizedKey, invoiceId: body.invoiceId ?? null, amountCents: body.amountCents, status: 400, errorCode: 'PV_4001' });
      return response;
    }

    const currency = typeof body.currency === 'string' ? body.currency.toUpperCase() : 'USD';
    if (!SUPPORTED_CURRENCIES.has(currency)) {
      const response = {
        status: 400,
        body: {
          error: {
            code: 'PV_4002',
            retryable: false,
            message: `Unsupported currency: ${currency}.`,
          },
        },
      };
      recordCall({ op: 'charge', requestId, rawKey: rawKey ?? null, normalizedKey, invoiceId: body.invoiceId ?? null, amountCents: body.amountCents, status: 400, errorCode: 'PV_4002' });
      return response;
    }

    if (normalizedKey && idempotentReceipts.has(normalizedKey)) {
      const cached = idempotentReceipts.get(normalizedKey);
      recordCall({ op: 'charge', requestId, rawKey, normalizedKey, invoiceId: body.invoiceId ?? null, amountCents: body.amountCents, status: 200, replayed: true, chargeId: cached.id });
      return {
        status: 200,
        body: { ...cached, replayed: true },
      };
    }

    if (transientQueue > 0) {
      transientQueue -= 1;
      const response = {
        status: 400,
        body: {
          error: {
            code: 'PV_4099',
            retryable: true,
            message: 'Shard leader handoff in progress; safe to retry.',
          },
        },
      };
      recordCall({ op: 'charge', requestId, rawKey: rawKey ?? null, normalizedKey, invoiceId: body.invoiceId ?? null, amountCents: body.amountCents, status: 400, errorCode: 'PV_4099' });
      return response;
    }

    const shardToken = `${normalizedKey ?? body.invoiceId ?? 'anon'}:${body.amountCents}`;
    if (body.amountCents % 100 === 99 && !transientSeen.has(shardToken)) {
      transientSeen.add(shardToken);
      const response = {
        status: 400,
        body: {
          error: {
            code: 'PV_4099',
            retryable: true,
            message: 'Shard leader handoff in progress; safe to retry.',
          },
        },
      };
      recordCall({ op: 'charge', requestId, rawKey: rawKey ?? null, normalizedKey, invoiceId: body.invoiceId ?? null, amountCents: body.amountCents, status: 400, errorCode: 'PV_4099' });
      return response;
    }

    seq += 1;
    const receipt = {
      id: `pv_ch_${String(seq).padStart(6, '0')}`,
      status: 'authorized',
      invoiceId: body.invoiceId ?? null,
      amountCents: body.amountCents,
      currency,
      idempotencyKeyUsed: normalizedKey,
      refundedCents: 0,
    };
    charges.set(receipt.id, receipt);
    if (normalizedKey) {
      idempotentReceipts.set(normalizedKey, receipt);
    }
    recordCall({ op: 'charge', requestId, rawKey: rawKey ?? null, normalizedKey, invoiceId: receipt.invoiceId, amountCents: receipt.amountCents, currency, status: 200, chargeId: receipt.id });
    return {
      status: 200,
      body: { ...receipt },
    };
  }

  function refund({ chargeId, amountCents, reason = 'adjustment', headers = {} } = {}) {
    const requestId = getHeader(headers, 'x-request-id') ?? null;
    const existing = charges.get(chargeId);
    if (!existing) {
      recordCall({ op: 'refund', requestId, chargeId: chargeId ?? null, amountCents, status: 404, errorCode: 'PV_4040' });
      return {
        status: 404,
        body: { error: { code: 'PV_4040', retryable: false, message: 'Charge not found.' } },
      };
    }
    if (!Number.isInteger(amountCents) || amountCents <= 0 || existing.refundedCents + amountCents > existing.amountCents) {
      recordCall({ op: 'refund', requestId, chargeId, amountCents, status: 400, errorCode: 'PV_4003' });
      return {
        status: 400,
        body: { error: { code: 'PV_4003', retryable: false, message: 'Invalid refund amount.' } },
      };
    }
    existing.refundedCents += amountCents;
    if (existing.refundedCents === existing.amountCents) {
      existing.status = 'refunded';
    }
    refundSeq += 1;
    const rec = {
      id: `pv_rf_${String(refundSeq).padStart(6, '0')}`,
      chargeId,
      amountCents,
      currency: existing.currency,
      reason,
      status: 'succeeded',
    };
    refunds.push(rec);
    recordCall({ op: 'refund', requestId, chargeId, amountCents, status: 200, refundId: rec.id });
    return { status: 200, body: { ...rec } };
  }

  function signWebhookPayload(rawPayload, secret = webhookSecret) {
    const digest = crypto.createHmac('sha256', secret).update(rawPayload, 'utf8').digest('hex');
    return `sha256=${digest}`;
  }

  function buildWebhookRequest({
    eventId,
    type,
    chargeId,
    invoiceId,
    amountCents,
    currency = 'USD',
    sequence = 1,
    rawPayload,
    secret = webhookSecret,
  }) {
    const defaultRaw = `{\n  "sequence": ${sequence},\n  "type": ${JSON.stringify(type)},\n  "eventId": ${JSON.stringify(eventId)},\n  "data": { "chargeId": ${JSON.stringify(chargeId)}, "invoiceId": ${JSON.stringify(invoiceId)}, "amountCents": ${amountCents}, "currency": ${JSON.stringify(currency)} }\n}`;
    const rawBody = rawPayload ?? defaultRaw;
    return {
      headers: {
        'content-type': 'application/json',
        'x-pv-signature': signWebhookPayload(rawBody, secret),
      },
      rawBody,
      body: JSON.parse(rawBody),
    };
  }

  return {
    webhookSecret,
    charge,
    refund,
    getCharge: (chargeId) => (charges.has(chargeId) ? { ...charges.get(chargeId) } : null),
    listRefunds: () => refunds.map((r) => ({ ...r })),
    queueTransient400: (count = 1) => {
      transientQueue += Math.max(0, Math.floor(count));
    },
    signWebhookPayload,
    buildWebhookRequest,
    getCallLog: () => callLog.map((entry) => ({ ...entry })),
    reset: () => {
      idempotentReceipts.clear();
      charges.clear();
      refunds.length = 0;
      transientSeen.clear();
      callLog.length = 0;
      transientQueue = 0;
      seq = 0;
      refundSeq = 0;
    },
  };
}
