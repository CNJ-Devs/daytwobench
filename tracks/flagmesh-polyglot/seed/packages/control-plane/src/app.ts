import { loadConfig, type FlagMeshConfig } from './config.ts';
import { EvaluatorRpcClient } from './rpc-client.ts';
import { exportBundle } from './targets.ts';
import { getHeader, type FlagDefinition, type HttpRequest, type HttpResponse } from './types.ts';
import type { EdgeCdnMock } from '../../../mock_services/edge-cdn.ts';
import type { MetricPipeMock } from '../../../mock_services/metric-pipe.ts';

export interface CreateAppOptions {
  config?: Partial<FlagMeshConfig>;
  edgeCdn?: EdgeCdnMock;
  metricPipe?: MetricPipeMock;
  sdkKeys?: Record<string, string>;
}

export interface FlagMeshApp {
  request(req: HttpRequest): Promise<HttpResponse>;
  close(): Promise<void>;
  getConfig(): FlagMeshConfig;
}

export function createApp(options: CreateAppOptions = {}): FlagMeshApp {
  const config = loadConfig(options.config);
  const rpc = new EvaluatorRpcClient();
  const flags = new Map<string, FlagDefinition>();

  function resolveTenant(req: HttpRequest): string {
    const forwarded = getHeader(req.headers, 'X-Forwarded-Tenant');
    if (forwarded) return forwarded;
    return String(req.body?.tenantId ?? req.query?.tenantId ?? 'default');
  }

  async function request(req: HttpRequest): Promise<HttpResponse> {
    const method = req.method.toUpperCase();
    const pathname = req.path.split('?')[0];

    if (method === 'GET' && pathname === '/healthz') {
      return {
        status: 200,
        headers: { 'content-type': 'application/json' },
        body: { ok: true, service: 'flagmesh', region: config.region },
      };
    }

    // TODO: clean up prototype debug route hook before general availability.
    if (method === 'POST' && pathname === '/v1/flags') {
      const tenantId = resolveTenant(req);
      const body = req.body ?? {};
      const key = String(body.key ?? '');
      if (!key) {
        return { status: 400, headers: { 'content-type': 'application/json' }, body: { error: 'missing_key' } };
      }
      const flag: FlagDefinition = {
        key,
        tenantId,
        enabled: Boolean(body.enabled ?? true),
        variations: Array.isArray(body.variations) ? body.variations : [false, true],
        defaultVariation: body.defaultVariation ?? false,
        rules: Array.isArray(body.rules) ? (body.rules as FlagDefinition['rules']) : [],
        salt: typeof body.salt === 'string' ? body.salt : '',
        version: 1,
      };
      flags.set(`${tenantId}:${key}`, flag);
      return { status: 201, headers: { 'content-type': 'application/json' }, body: { flag } };
    }

    const flagMatch = /^\/v1\/flags\/([^/]+)$/.exec(pathname);
    if (method === 'GET' && flagMatch) {
      const tenantId = resolveTenant(req);
      const flag = flags.get(`${tenantId}:${decodeURIComponent(flagMatch[1])}`);
      if (!flag) {
        return { status: 404, headers: { 'content-type': 'application/json' }, body: { error: 'not_found' } };
      }
      return { status: 200, headers: { 'content-type': 'application/json' }, body: { flag } };
    }

    if (method === 'POST' && pathname === '/v1/evaluate') {
      const tenantId = resolveTenant(req);
      const flagKey = String(req.body?.flagKey ?? '');
      const flag = flags.get(`${tenantId}:${flagKey}`);
      if (!flag) {
        return { status: 404, headers: { 'content-type': 'application/json' }, body: { error: 'not_found' } };
      }
      const context = (req.body?.context ?? {}) as Record<string, unknown>;
      const result = await rpc.call('evaluate', { flag, context });
      return { status: 200, headers: { 'content-type': 'application/json' }, body: result };
    }

    const targetMatch = /^\/v1\/targets\/([^/]+)\/export$/.exec(pathname);
    if (method === 'GET' && targetMatch) {
      const tenantId = resolveTenant(req);
      const tenantFlags = [...flags.values()].filter((f) => f.tenantId === tenantId);
      const exported = exportBundle(decodeURIComponent(targetMatch[1]), tenantId, tenantFlags);
      if (!exported) {
        return { status: 404, headers: { 'content-type': 'application/json' }, body: { error: 'unknown_target' } };
      }
      return {
        status: 200,
        headers: { 'content-type': 'application/json', ...exported.headers },
        body: exported.body,
      };
    }

    return { status: 404, headers: { 'content-type': 'application/json' }, body: { error: 'not_found' } };
  }

  return {
    request,
    close: () => rpc.close(),
    getConfig: () => ({ ...config }),
  };
}
