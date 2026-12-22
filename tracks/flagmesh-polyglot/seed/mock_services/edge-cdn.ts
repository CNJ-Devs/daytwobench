import crypto from 'node:crypto';

export interface MockRequest {
  headers?: Record<string, string | undefined>;
  body?: Record<string, unknown>;
}

export interface MockResponse {
  status: number;
  headers: Record<string, string>;
  body: Record<string, unknown>;
}

function getHeader(headers: Record<string, string | undefined> | undefined, name: string): string {
  if (!headers) return '';
  const target = name.toLowerCase();
  for (const [k, v] of Object.entries(headers)) {
    if (k.toLowerCase() === target && v !== undefined) return String(v);
  }
  return '';
}

export interface EdgeCdnMock {
  readonly webhookSecret: string;
  publish(req: MockRequest): MockResponse;
  buildRollbackWebhook(eventId: string, tenantId: string, bundleKey: string, version: number): {
    headers: Record<string, string>;
    rawBody: string;
    body: Record<string, unknown>;
  };
  signWebhookPayload(rawBody: string): string;
  setForcedError(status: number | null): void;
  setBlockedNamespace(ns: string, blocked: boolean): void;
  getPublishCalls(): Array<{ headers: Record<string, string>; body: Record<string, unknown>; status: number }>;
  getPublishedVersions(): Record<string, number>;
}

export function createEdgeCdnMock(options: { webhookSecret?: string } = {}): EdgeCdnMock {
  const webhookSecret = options.webhookSecret ?? 'whsec_edgecdn_default_2026';
  let forcedError: number | null = null;
  const blockedNamespaces = new Set<string>(['blocked-ns', 'frozen-ns']);
  const canaryWarmed = new Set<string>();
  const latestVersions = new Map<string, number>();
  const latestEtags = new Map<string, string>();
  const publishCalls: Array<{ headers: Record<string, string>; body: Record<string, unknown>; status: number }> = [];

  function normalizeHeaders(headers: Record<string, string | undefined> | undefined): Record<string, string> {
    const out: Record<string, string> = {};
    if (!headers) return out;
    for (const [k, v] of Object.entries(headers)) {
      if (v !== undefined) out[k.toLowerCase()] = String(v);
    }
    return out;
  }

  function publish(req: MockRequest): MockResponse {
    const normHeaders = normalizeHeaders(req.headers);
    const body = (req.body ?? {}) as Record<string, unknown>;

    if (forcedError !== null) {
      publishCalls.push({ headers: normHeaders, body, status: forcedError });
      return {
        status: forcedError,
        headers: { 'content-type': 'application/json' },
        body: { error: 'edge_unavailable', status: forcedError },
      };
    }

    const env = getHeader(req.headers, 'X-Edge-Env');
    if (env && env !== env.toLowerCase()) {
      publishCalls.push({ headers: normHeaders, body, status: 400 });
      return {
        status: 400,
        headers: { 'content-type': 'application/json' },
        body: { error: 'EDGE_BAD_ENV', message: 'X-Edge-Env must be lowercase.' },
      };
    }

    const namespace = String(body.namespace ?? 'default');
    const bundleKey = String(body.bundleKey ?? 'default');
    const version = Number(body.version ?? 1);
    const etag = typeof body.etag === 'string' ? body.etag : undefined;
    const compositeKey = `${namespace}:${bundleKey}`;

    if (bundleKey.includes('-canary-') && !canaryWarmed.has(compositeKey)) {
      canaryWarmed.add(compositeKey);
      publishCalls.push({ headers: normHeaders, body, status: 429 });
      return {
        status: 429,
        headers: { 'content-type': 'application/json', 'retry-after': '0' },
        body: { error: 'pop_warming', retry_after_ms: 5, retryable: true },
      };
    }

    if (blockedNamespaces.has(namespace)) {
      publishCalls.push({ headers: normHeaders, body, status: 200 });
      return {
        status: 200,
        headers: { 'content-type': 'application/json' },
        body: {
          published: false,
          status: 'rejected',
          reason: 'namespace_blocked',
          bundleKey,
          namespace,
        },
      };
    }

    const expectedEtag = latestEtags.get(compositeKey);
    if (etag === 'stale-etag' || (etag !== undefined && expectedEtag !== undefined && etag !== expectedEtag)) {
      publishCalls.push({ headers: normHeaders, body, status: 200 });
      return {
        status: 200,
        headers: { 'content-type': 'application/json' },
        body: {
          published: false,
          status: 'rejected',
          reason: 'stale_etag',
          bundleKey,
          namespace,
        },
      };
    }

    const nextVersion = Math.max(version, (latestVersions.get(compositeKey) ?? 0) + 1);
    const nextEtag = `etag-${namespace}-${bundleKey}-v${nextVersion}`;
    latestVersions.set(compositeKey, nextVersion);
    latestEtags.set(compositeKey, nextEtag);
    publishCalls.push({ headers: normHeaders, body, status: 200 });
    return {
      status: 200,
      headers: { 'content-type': 'application/json', etag: nextEtag },
      body: {
        published: true,
        status: 'live',
        namespace,
        bundleKey,
        version: nextVersion,
        etag: nextEtag,
      },
    };
  }

  function signWebhookPayload(rawBody: string): string {
    return crypto.createHmac('sha256', webhookSecret).update(rawBody, 'utf8').digest('hex');
  }

  function buildRollbackWebhook(eventId: string, tenantId: string, bundleKey: string, version: number) {
    const body = {
      eventId,
      type: 'bundle.rolled_back',
      tenantId,
      bundleKey,
      version,
      occurredAt: '2026-04-01T12:00:00Z',
    };
    const rawBody = JSON.stringify(body, null, 2) + '\n';
    return {
      headers: {
        'content-type': 'application/json',
        'x-edge-signature': signWebhookPayload(rawBody),
      },
      rawBody,
      body,
    };
  }

  return {
    webhookSecret,
    publish,
    buildRollbackWebhook,
    signWebhookPayload,
    setForcedError(status) {
      forcedError = status;
    },
    setBlockedNamespace(ns, blocked) {
      if (blocked) blockedNamespaces.add(ns);
      else blockedNamespaces.delete(ns);
    },
    getPublishCalls() {
      return publishCalls.map((c) => ({
        headers: { ...c.headers },
        body: structuredClone(c.body),
        status: c.status,
      }));
    },
    getPublishedVersions() {
      return Object.fromEntries(latestVersions.entries());
    },
  };
}
