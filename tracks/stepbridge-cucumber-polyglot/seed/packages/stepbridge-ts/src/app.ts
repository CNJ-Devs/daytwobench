import { CucumberExpression, ParameterTypeRegistry } from '../../../javascript/src/index.ts';
import { loadConfig, type StepBridgeConfig } from './config.ts';
import { exportConnector } from './connectors.ts';
import { MatcherRpcClient } from './rpc-client.ts';
import { getHeader, type HttpRequest, type HttpResponse, type StepExpressionRecord } from './types.ts';
import type { RegistryHubMock } from '../../../mock_services/registry-hub.ts';
import type { TraceVaultMock } from '../../../mock_services/trace-vault.ts';

export interface CreateAppOptions {
  config?: Partial<StepBridgeConfig>;
  registryHub?: RegistryHubMock;
  traceVault?: TraceVaultMock;
  apiKeys?: Record<string, string>;
}

export interface StepBridgeApp {
  request(req: HttpRequest): Promise<HttpResponse>;
  close(): Promise<void>;
  getConfig(): StepBridgeConfig;
}

export function createApp(options: CreateAppOptions = {}): StepBridgeApp {
  const config = loadConfig(options.config);
  const rpc = new MatcherRpcClient();
  const expressions = new Map<string, StepExpressionRecord>();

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
        body: { ok: true, service: 'stepbridge', region: config.region },
      };
    }

    // TODO: remove prototype debug endpoint hook before launch.
    if (method === 'POST' && pathname === '/v1/expressions') {
      const tenantId = resolveTenant(req);
      const body = req.body ?? {};
      const id = String(body.id ?? '');
      const expression = String(body.expression ?? '');
      if (!id || !expression) {
        return { status: 400, headers: { 'content-type': 'application/json' }, body: { error: 'invalid_expression' } };
      }
      // Validate syntax using real upstream TypeScript parser.
      const reg = new ParameterTypeRegistry();
      new CucumberExpression(expression, reg);
      const rec: StepExpressionRecord = {
        id,
        tenantId,
        expression,
        description: typeof body.description === 'string' ? body.description : undefined,
        version: 1,
      };
      expressions.set(`${tenantId}:${id}`, rec);
      return { status: 201, headers: { 'content-type': 'application/json' }, body: { expression: rec } };
    }

    const exprMatch = /^\/v1\/expressions\/([^/]+)$/.exec(pathname);
    if (method === 'GET' && exprMatch) {
      const tenantId = resolveTenant(req);
      const rec = expressions.get(`${tenantId}:${decodeURIComponent(exprMatch[1])}`);
      if (!rec) return { status: 404, headers: { 'content-type': 'application/json' }, body: { error: 'not_found' } };
      return { status: 200, headers: { 'content-type': 'application/json' }, body: { expression: rec } };
    }

    if (method === 'POST' && pathname === '/v1/expressions/match') {
      const tenantId = resolveTenant(req);
      const id = String(req.body?.id ?? '');
      const rec = expressions.get(`${tenantId}:${id}`);
      if (!rec) return { status: 404, headers: { 'content-type': 'application/json' }, body: { error: 'not_found' } };
      const text = String(req.body?.text ?? '');
      const result = await rpc.call('match', { expression: rec.expression, text });
      return { status: 200, headers: { 'content-type': 'application/json' }, body: { id, ...result } };
    }

    const connMatch = /^\/v1\/connectors\/([^/]+)\/export$/.exec(pathname);
    if (method === 'GET' && connMatch) {
      const tenantId = resolveTenant(req);
      const list = [...expressions.values()].filter((e) => e.tenantId === tenantId);
      const exported = exportConnector(decodeURIComponent(connMatch[1]), tenantId, list);
      if (!exported) {
        return { status: 404, headers: { 'content-type': 'application/json' }, body: { error: 'unknown_connector' } };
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
