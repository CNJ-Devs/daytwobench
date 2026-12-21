import crypto from 'node:crypto';

export interface RegistryRequest {
  headers?: Record<string, string | undefined>;
  body?: Record<string, unknown>;
}

export interface RegistryResponse {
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

export interface RegistryHubMock {
  readonly webhookSecret: string;
  sync(req: RegistryRequest): RegistryResponse;
  buildDeprecationWebhook(eventId: string, tenantId: string, packKey: string, revision: number): {
    headers: Record<string, string>;
    rawBody: string;
    body: Record<string, unknown>;
  };
  signWebhookPayload(rawBody: string): string;
  setForcedError(status: number | null): void;
  setLockedNamespace(ns: string, locked: boolean): void;
  getSyncCalls(): Array<{ headers: Record<string, string>; body: Record<string, unknown>; status: number }>;
  getSyncedRevisions(): Record<string, number>;
}

export function createRegistryHubMock(options: { webhookSecret?: string } = {}): RegistryHubMock {
  const webhookSecret = options.webhookSecret ?? 'whsec_registryhub_default_2026';
  let forcedError: number | null = null;
  const lockedNamespaces = new Set<string>(['locked-ns', 'readonly-ns']);
  const warmedPacks = new Set<string>();
  const latestRevisions = new Map<string, number>();
  const syncCalls: Array<{ headers: Record<string, string>; body: Record<string, unknown>; status: number }> = [];

  function normalizeHeaders(headers: Record<string, string | undefined> | undefined): Record<string, string> {
    const out: Record<string, string> = {};
    if (!headers) return out;
    for (const [k, v] of Object.entries(headers)) {
      if (v !== undefined) out[k.toLowerCase()] = String(v);
    }
    return out;
  }

  function sync(req: RegistryRequest): RegistryResponse {
    const normHeaders = normalizeHeaders(req.headers);
    const body = (req.body ?? {}) as Record<string, unknown>;

    if (forcedError !== null) {
      syncCalls.push({ headers: normHeaders, body, status: forcedError });
      return {
        status: forcedError,
        headers: { 'content-type': 'application/json' },
        body: { error: 'registry_unavailable', status: forcedError },
      };
    }

    const env = getHeader(req.headers, 'X-Registry-Env');
    if (env && env !== env.toLowerCase()) {
      syncCalls.push({ headers: normHeaders, body, status: 400 });
      return {
        status: 400,
        headers: { 'content-type': 'application/json' },
        body: { error: 'REGISTRY_BAD_ENV', message: 'X-Registry-Env must be lowercase.' },
      };
    }

    const namespace = String(body.namespace ?? 'default');
    const packKey = String(body.packKey ?? 'default');
    const revision = Number(body.revision ?? 1);
    const compositeKey = `${namespace}:${packKey}`;

    if (packKey.includes('-staging-') && !warmedPacks.has(compositeKey)) {
      warmedPacks.add(compositeKey);
      syncCalls.push({ headers: normHeaders, body, status: 429 });
      return {
        status: 429,
        headers: { 'content-type': 'application/json', 'retry-after': '0' },
        body: { error: 'cache_warming', retry_after_ms: 5, retryable: true },
      };
    }

    if (lockedNamespaces.has(namespace)) {
      syncCalls.push({ headers: normHeaders, body, status: 200 });
      return {
        status: 200,
        headers: { 'content-type': 'application/json' },
        body: {
          synced: false,
          status: 'rejected',
          reason: 'namespace_locked',
          namespace,
          packKey,
        },
      };
    }

    const currentRev = latestRevisions.get(compositeKey) ?? 0;
    if (revision < currentRev || body.staleRevision === true) {
      syncCalls.push({ headers: normHeaders, body, status: 200 });
      return {
        status: 200,
        headers: { 'content-type': 'application/json' },
        body: {
          synced: false,
          status: 'rejected',
          reason: 'stale_revision',
          namespace,
          packKey,
        },
      };
    }

    const nextRevision = Math.max(revision, currentRev + 1);
    latestRevisions.set(compositeKey, nextRevision);
    syncCalls.push({ headers: normHeaders, body, status: 200 });
    return {
      status: 200,
      headers: { 'content-type': 'application/json' },
      body: {
        synced: true,
        status: 'active',
        namespace,
        packKey,
        revision: nextRevision,
      },
    };
  }

  function signWebhookPayload(rawBody: string): string {
    return crypto.createHmac('sha256', webhookSecret).update(rawBody, 'utf8').digest('hex');
  }

  function buildDeprecationWebhook(eventId: string, tenantId: string, packKey: string, revision: number) {
    const body = {
      eventId,
      type: 'pack.deprecated',
      tenantId,
      packKey,
      revision,
      occurredAt: '2026-05-01T09:30:00Z',
    };
    const rawBody = JSON.stringify(body, null, 2) + '\n';
    return {
      headers: {
        'content-type': 'application/json',
        'x-registry-signature': signWebhookPayload(rawBody),
      },
      rawBody,
      body,
    };
  }

  return {
    webhookSecret,
    sync,
    buildDeprecationWebhook,
    signWebhookPayload,
    setForcedError(status) {
      forcedError = status;
    },
    setLockedNamespace(ns, locked) {
      if (locked) lockedNamespaces.add(ns);
      else lockedNamespaces.delete(ns);
    },
    getSyncCalls() {
      return syncCalls.map((c) => ({
        headers: { ...c.headers },
        body: structuredClone(c.body),
        status: c.status,
      }));
    },
    getSyncedRevisions() {
      return Object.fromEntries(latestRevisions.entries());
    },
  };
}
