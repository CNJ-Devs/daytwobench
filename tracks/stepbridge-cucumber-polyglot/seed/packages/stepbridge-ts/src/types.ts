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

export interface CustomParameterTypeDef {
  name: string;
  regexp: string;
  deprecated?: boolean;
  replacement?: string;
  sunsetPeriod?: string;
}

export interface StepExpressionRecord {
  id: string;
  tenantId: string;
  expression: string;
  description?: string;
  fallbackArgs?: unknown[];
  version: number;
}

export function getHeader(headers: Record<string, string | undefined> | undefined, name: string): string {
  if (!headers) return '';
  const target = name.toLowerCase();
  for (const [k, v] of Object.entries(headers)) {
    if (k.toLowerCase() === target && v !== undefined) return String(v);
  }
  return '';
}
