import { normalizeCurrency } from './store.mjs';

export function postEntry(store, entry) {
  const record = {
    id: String(entry.id),
    amountCents: Number(entry.amountCents),
    currency: normalizeCurrency(entry.currency),
    source: entry.source === 'imported' ? 'imported' : 'native',
    partnerNote: entry.partnerNote ?? null,
  };
  store.entries.push(record);
  return { ok: true, status: 201, entry: record };
}

export function cobaltFormat(entries) {
  return entries.map((e) => `${e.id}:${e.amountCents}:${e.currency}`).join('|');
}

export function formatCobaltHeaders(headers = {}) {
  const h = headers['x-cobalt-batch'] || headers['X-Cobalt-Batch'];
  if (h) {
    return { partner: 'Partner-Cobalt', mode: String(h) };
  }
  return { partner: 'default', mode: 'standard' };
}
