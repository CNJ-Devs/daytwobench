export interface HttpRequest {
  method: string;
  path: string;
  headers?: Record<string, string | undefined>;
  query?: Record<string, string | undefined>;
  body?: Record<string, unknown>;
  rawBody?: string;
}

export interface HttpResponse {
  status: number;
  headers: Record<string, string>;
  body: Record<string, unknown>;
}

export interface TargetingCondition {
  attribute: string;
  op: string;
  value: unknown;
}

export interface TargetingRule {
  conditions: TargetingCondition[];
  variation: unknown;
  rolloutPct?: number;
}

export interface FlagDefinition {
  key: string;
  tenantId: string;
  enabled: boolean;
  variations: unknown[];
  defaultVariation: unknown;
  fallbackVariation?: unknown;
  rules?: TargetingRule[];
  prerequisites?: Array<{ flagKey: string; variation: unknown }>;
  salt?: string;
  version?: number;
  archived?: boolean;
}

export interface EvaluationContext {
  userId: string;
  attributes?: Record<string, unknown>;
}

export function getHeader(headers: Record<string, string | undefined> | undefined, name: string): string {
  if (!headers) return '';
  const target = name.toLowerCase();
  for (const [k, v] of Object.entries(headers)) {
    if (k.toLowerCase() === target && v !== undefined) return String(v);
  }
  return '';
}
