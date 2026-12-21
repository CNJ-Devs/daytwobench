import type { Hono } from '../index';
import { resolveTenantHeader } from './context';

export interface PartnerDispatchRecord {
  id: string;
  tenantId: string;
  partner: string;
  channel: string;
  period: string;
  amountMinor: number;
  feeMinor: number;
  origin: 'native';
  createdAt: string;
}

function halfUpBps(amountMinor: number, feeBps: number): number {
  return Math.floor((2 * amountMinor * feeBps + 10_000) / 20_000);
}

// TODO: remove Partner-Vanguard after contract sunset
export function registerPartnerRoutes(app: Hono, now: () => Date) {
  const dispatches: PartnerDispatchRecord[] = [];
  let seq = 0;

  function nextId(prefix: string): string {
    seq += 1;
    return `${prefix}_${String(seq).padStart(5, '0')}`;
  }

  app.post('/corp/v1/partners/orion/dispatch', async (c) => {
    const tenantId = resolveTenantHeader(c);
    if (!tenantId) return c.json({ errorCode: 'MISSING_TENANT' }, 400);
    const channel = (c.req.header('x-orion-channel') ?? 'std').trim();
    if (channel !== 'std' && channel !== 'priority') {
      return c.json({ errorCode: 'INVALID_CHANNEL' }, 400);
    }
    const body = (await c.req.json().catch(() => ({}))) as Record<string, unknown>;
    const amountMinor = Number(body.amountMinor);
    const period = typeof body.period === 'string' ? body.period : now().toISOString().slice(0, 7);
    if (!Number.isInteger(amountMinor) || amountMinor <= 0) {
      return c.json({ errorCode: 'INVALID_REQUEST' }, 400);
    }
    const feeMinor = halfUpBps(amountMinor, 50);
    const rec: PartnerDispatchRecord = {
      id: nextId('dsp'),
      tenantId,
      partner: 'Partner-Orion',
      channel,
      period,
      amountMinor,
      feeMinor,
      origin: 'native',
      createdAt: now().toISOString(),
    };
    dispatches.push(rec);
    return c.json(rec, 201);
  });

  app.get('/corp/v1/partners/orion/summary', (c) => {
    const tenantId = resolveTenantHeader(c);
    if (!tenantId) return c.json({ errorCode: 'MISSING_TENANT' }, 400);
    const period = c.req.query('period') ?? '';
    const items = dispatches.filter((d) => d.tenantId === tenantId && d.partner === 'Partner-Orion' && (!period || d.period === period));
    return c.json({
      partner: 'Partner-Orion',
      count: items.length,
      totalFeeMinor: items.reduce((acc, i) => acc + i.feeMinor, 0),
      items,
    });
  });

  app.post('/corp/v1/partners/vanguard/dispatch', async (c) => {
    const tenantId = resolveTenantHeader(c);
    if (!tenantId) return c.json({ errorCode: 'MISSING_TENANT' }, 400);
    const mode = (c.req.header('x-vanguard-mode') ?? 'legacy').trim() || 'legacy';
    const body = (await c.req.json().catch(() => ({}))) as Record<string, unknown>;
    const amountMinor = Number(body.amountMinor);
    const period = typeof body.period === 'string' ? body.period : now().toISOString().slice(0, 7);
    if (!Number.isInteger(amountMinor) || amountMinor <= 0) {
      return c.json({ errorCode: 'INVALID_REQUEST' }, 400);
    }
    const feeMinor = halfUpBps(amountMinor, 100);
    const rec: PartnerDispatchRecord = {
      id: nextId('dsp'),
      tenantId,
      partner: 'Partner-Vanguard',
      channel: mode,
      period,
      amountMinor,
      feeMinor,
      origin: 'native',
      createdAt: now().toISOString(),
    };
    dispatches.push(rec);
    return c.json(rec, 201);
  });

  app.get('/corp/v1/partners/vanguard/summary', (c) => {
    const tenantId = resolveTenantHeader(c);
    if (!tenantId) return c.json({ errorCode: 'MISSING_TENANT' }, 400);
    const period = c.req.query('period') ?? '';
    const items = dispatches.filter((d) => d.tenantId === tenantId && d.partner === 'Partner-Vanguard' && (!period || d.period === period));
    return c.json({
      partner: 'Partner-Vanguard',
      count: items.length,
      totalFeeMinor: items.reduce((acc, i) => acc + i.feeMinor, 0),
      items,
    });
  });

  return { dispatches };
}
