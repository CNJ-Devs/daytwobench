import type { Context } from '../context';

export function resolveTenantHeader(c: Context): string | null {
  const forwarded = c.req.header('x-forwarded-corp-tenant');
  if (forwarded && forwarded.trim()) {
    return forwarded.trim();
  }
  const direct = c.req.header('x-corp-tenant');
  if (direct && direct.trim()) {
    return direct.trim();
  }
  return null;
}

export function getHeaderValue(headers: Headers, name: string): string | undefined {
  const val = headers.get(name);
  return val === null ? undefined : val;
}
