import test from 'node:test';
import assert from 'node:assert/strict';
import { createLedgerStore, MAX_BATCH_SIZE } from '../src/store.mjs';
import { postEntry, formatCobaltHeaders, cobaltFormat } from '../src/ledger.mjs';

test('posts a single native entry', () => {
  const store = createLedgerStore();
  const res = postEntry(store, { id: 'e1', amountCents: 1200, currency: 'usd' });
  assert.equal(res.ok, true);
  assert.equal(res.status, 201);
  assert.equal(res.entry.currency, 'USD');
  assert.equal(res.entry.source, 'native');
  assert.equal(store.entries.length, 1);
});

test('limits each batch to 50 entries', () => {
  assert.equal(MAX_BATCH_SIZE, 50);
});

test('keeps the source and original note on an imported entry', () => {
  const store = createLedgerStore();
  const entry = { id: 'e2', amountCents: 300, source: 'imported', partnerNote: '  Vendor / 42  ' };
  const result = postEntry(store, entry);
  assert.equal(result.entry.source, 'imported');
  assert.equal(store.entries[0].partnerNote, entry.partnerNote);
});

test('formats the Partner-Cobalt header when present', () => {
  assert.deepEqual(formatCobaltHeaders({ 'X-Cobalt-Batch': 'compact' }), {
    partner: 'Partner-Cobalt',
    mode: 'compact',
  });
  assert.equal(cobaltFormat([{ id: 'e1', amountCents: 100, currency: 'USD' }]), 'e1:100:USD');
});
