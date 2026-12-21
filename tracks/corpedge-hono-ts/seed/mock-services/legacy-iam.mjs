import crypto from 'node:crypto';

export const DEFAULT_IAM_WEBHOOK_SECRET = 'iam_whsec_corpedge_local_dev';
const NAMESPACE_RE = /^[a-z0-9-]+$/;

function getHeader(headers, name) {
  if (!headers || typeof headers !== 'object') return undefined;
  const target = name.toLowerCase();
  for (const [k, v] of Object.entries(headers)) {
    if (k.toLowerCase() === target && typeof v === 'string') return v;
  }
  return undefined;
}

/**
 * In-process simulator for the LegacyIAM token introspection and revocation
 * webhook gateway. Mirrors observed directory semantics including namespace
 * formatting, transient edge-cache warming responses, and raw-payload HMACs.
 */
export function createLegacyIamMock(options = {}) {
  const webhookSecret = options.webhookSecret ?? DEFAULT_IAM_WEBHOOK_SECRET;
  const tokens = new Map();
  const warmSeen = new Set();
  const callLog = [];
  let throttleQueue = 0;
  let outage = false;

  function seedDefaults() {
    tokens.set('tok-admin-alpha', {
      token: 'tok-admin-alpha',
      sub: 'usr-admin-1',
      tenantId: 'corp-alpha',
      roles: ['admin', 'operator'],
      active: true,
      status: 'active',
    });
    tokens.set('tok-reader-alpha', {
      token: 'tok-reader-alpha',
      sub: 'usr-reader-1',
      tenantId: 'corp-alpha',
      roles: ['reader'],
      active: true,
      status: 'active',
    });
    tokens.set('tok-revoked-alpha', {
      token: 'tok-revoked-alpha',
      sub: 'usr-old-1',
      tenantId: 'corp-alpha',
      roles: ['operator'],
      active: false,
      status: 'revoked',
    });
  }
  seedDefaults();

  function recordCall(entry) {
    callLog.push({ ...entry, timestamp: new Date().toISOString() });
  }

  function introspect(request = {}) {
    const headers = request.headers ?? {};
    const body = request.body ?? {};
    const requestId = getHeader(headers, 'x-corp-request-id') ?? null;
    const namespace = getHeader(headers, 'x-iam-namespace');
    const token = typeof body.token === 'string' ? body.token : '';

    if (!namespace || !NAMESPACE_RE.test(namespace)) {
      recordCall({ op: 'introspect', requestId, namespace: namespace ?? null, token, status: 400, errorCode: 'IAM_INVALID_NAMESPACE' });
      return {
        status: 400,
        body: { code: 'IAM_INVALID_NAMESPACE', message: 'X-IAM-Namespace must be lowercase alphanumeric with hyphens.' },
      };
    }

    if (outage) {
      recordCall({ op: 'introspect', requestId, namespace, token, status: 503, errorCode: 'IAM_5030' });
      return {
        status: 503,
        body: { error: { code: 'IAM_5030', retryable: false, message: 'Directory unavailable.' } },
      };
    }

    if (throttleQueue > 0) {
      throttleQueue -= 1;
      recordCall({ op: 'introspect', requestId, namespace, token, status: 429, errorCode: 'IAM_4291' });
      return {
        status: 429,
        body: { error: { code: 'IAM_4291', retryable: true, message: 'IAM edge cache warming; retry safe.' } },
      };
    }

    const record = tokens.get(token);
    if (record && (record.throttleOnce || token.includes('-warm-')) && !warmSeen.has(token)) {
      warmSeen.add(token);
      recordCall({ op: 'introspect', requestId, namespace, token, status: 429, errorCode: 'IAM_4291' });
      return {
        status: 429,
        body: { error: { code: 'IAM_4291', retryable: true, message: 'IAM edge cache warming; retry safe.' } },
      };
    }

    if (!record) {
      recordCall({ op: 'introspect', requestId, namespace, token, status: 200, active: false, tokenStatus: 'unknown' });
      return {
        status: 200,
        body: { active: false, status: 'unknown', sub: null, tenantId: null, roles: [] },
      };
    }

    recordCall({ op: 'introspect', requestId, namespace, token, status: 200, active: record.active, tokenStatus: record.status });
    return {
      status: 200,
      body: {
        active: record.active,
        status: record.status,
        sub: record.sub,
        tenantId: record.tenantId,
        roles: [...record.roles],
      },
    };
  }

  function registerToken({ token, sub, tenantId, roles = ['reader'], active = true, status, throttleOnce = false }) {
    tokens.set(token, {
      token,
      sub,
      tenantId,
      roles: [...roles],
      active: Boolean(active),
      status: status ?? (active ? 'active' : 'revoked'),
      throttleOnce: Boolean(throttleOnce),
    });
  }

  function revokeToken(token) {
    const rec = tokens.get(token);
    if (!rec) return false;
    rec.active = false;
    rec.status = 'revoked';
    return true;
  }

  function signWebhookPayload(rawPayload, secret = webhookSecret) {
    const digest = crypto.createHmac('sha256', secret).update(rawPayload, 'utf8').digest('hex');
    return `sha256=${digest}`;
  }

  function buildRevocationWebhook({
    eventId,
    sub,
    tenantId,
    revocationVersion = 1,
    action = 'token.revoked',
    rawPayload,
    secret = webhookSecret,
  }) {
    const defaultRaw = `{\n  "revocationVersion": ${revocationVersion},\n  "action": ${JSON.stringify(action)},\n  "eventId": ${JSON.stringify(eventId)},\n  "subject": { "sub": ${JSON.stringify(sub)}, "tenantId": ${JSON.stringify(tenantId)} }\n}`;
    const rawBody = rawPayload ?? defaultRaw;
    return {
      headers: {
        'content-type': 'application/json',
        'x-iam-signature': signWebhookPayload(rawBody, secret),
      },
      rawBody,
      body: JSON.parse(rawBody),
    };
  }

  return {
    webhookSecret,
    introspect,
    registerToken,
    revokeToken,
    queueThrottle: (count = 1) => {
      throttleQueue += Math.max(0, Math.floor(count));
    },
    setOutage: (enabled) => {
      outage = Boolean(enabled);
    },
    signWebhookPayload,
    buildRevocationWebhook,
    getCallLog: () => callLog.map((entry) => ({ ...entry })),
    reset: () => {
      tokens.clear();
      warmSeen.clear();
      callLog.length = 0;
      throttleQueue = 0;
      outage = false;
      seedDefaults();
    },
  };
}
