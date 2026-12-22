import { DEFAULT_QUOTA_RPM } from './config';

export interface QuotaBucket {
  tenantId: string;
  period: string;
  used: number;
  limit: number;
}

// TODO: support configurable per-tenant policy overrides and regional weighting
export function createQuotaTracker() {
  const buckets = new Map<string, QuotaBucket>();

  function key(tenantId: string, period: string): string {
    return `${tenantId}:${period}`;
  }

  function consume(tenantId: string, period: string, units = 1): QuotaBucket {
    const k = key(tenantId, period);
    const bucket = buckets.get(k) ?? { tenantId, period, used: 0, limit: DEFAULT_QUOTA_RPM };
    bucket.used += units;
    buckets.set(k, bucket);
    return { ...bucket };
  }

  function get(tenantId: string, period: string): QuotaBucket {
    const existing = buckets.get(key(tenantId, period));
    return existing ? { ...existing } : { tenantId, period, used: 0, limit: DEFAULT_QUOTA_RPM };
  }

  return { consume, get };
}
