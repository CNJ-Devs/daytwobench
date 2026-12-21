import { Hono } from '../index';
import { loadEnvConfig } from './config';
import { registerPartnerRoutes } from './partners';
import { createQuotaTracker } from './quotas';
import { registerHealthRoutes } from './routes-health';

export interface CorpRequest {
  method: string;
  path: string;
  headers?: Record<string, string | undefined>;
  body?: unknown;
  rawBody?: string;
}

export interface CorpResponse {
  status: number;
  headers?: Record<string, string>;
  body: unknown;
}

export interface CorpAppOptions {
  dataDir?: string;
  legacyIam?: unknown;
  coreLedger?: unknown;
  env?: Record<string, string | undefined>;
  now?: () => Date;
}

export interface CorpAppInstance {
  app: Hono;
  fetch(request: Request): Promise<Response> | Response;
  handle(req: CorpRequest): Promise<CorpResponse>;
  close?(): Promise<void> | void;
}

export function createCorpApp(options: CorpAppOptions = {}): CorpAppInstance {
  const config = loadEnvConfig(options.env);
  const now = options.now ?? (() => new Date());
  const app = new Hono();
  createQuotaTracker();

  registerHealthRoutes(app, config);
  registerPartnerRoutes(app, now);

  async function handle(req: CorpRequest): Promise<CorpResponse> {
    const method = req.method.toUpperCase();
    const url = req.path.startsWith('http://') || req.path.startsWith('https://')
      ? req.path
      : `http://corpedge.local${req.path.startsWith('/') ? '' : '/'}${req.path}`;
    const headers = new Headers();
    for (const [k, v] of Object.entries(req.headers ?? {})) {
      if (typeof v === 'string') headers.set(k, v);
    }
    let bodyInit: string | undefined;
    if (typeof req.rawBody === 'string') {
      bodyInit = req.rawBody;
      if (!headers.has('content-type')) headers.set('content-type', 'application/json');
    } else if (req.body !== undefined && method !== 'GET' && method !== 'HEAD') {
      bodyInit = JSON.stringify(req.body);
      if (!headers.has('content-type')) headers.set('content-type', 'application/json');
    }
    const request = new Request(url, { method, headers, body: bodyInit });
    const response = await app.fetch(request);
    const respHeaders: Record<string, string> = {};
    response.headers.forEach((v, k) => {
      respHeaders[k] = v;
    });
    const ct = response.headers.get('content-type') ?? '';
    const text = await response.text();
    let parsed: unknown = text;
    if (ct.includes('application/json') && text.length > 0) {
      try {
        parsed = JSON.parse(text);
      } catch {
        parsed = text;
      }
    }
    return { status: response.status, headers: respHeaders, body: parsed };
  }

  return {
    app,
    fetch: app.fetch.bind(app),
    handle,
  };
}
