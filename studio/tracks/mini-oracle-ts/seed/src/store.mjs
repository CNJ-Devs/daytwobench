export const MAX_BATCH_SIZE = 50;
export const DEFAULT_CURRENCY = 'USD';

export function createLedgerStore() {
  return {
    batches: new Map(),
    entries: [],
  };
}

export function normalizeCurrency(code) {
  return String(code || DEFAULT_CURRENCY).trim().toUpperCase();
}
