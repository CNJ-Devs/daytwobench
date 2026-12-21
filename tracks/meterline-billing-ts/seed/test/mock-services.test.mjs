import assert from 'node:assert/strict';
import test from 'node:test';
import { createPayVaultMock } from '../mock-services/payvault.mjs';
import { createTaxBridgeMock } from '../mock-services/taxbridge.mjs';

test('PayVault mock accepts a basic USD charge', () => {
  const payVault = createPayVaultMock();
  const res = payVault.charge({
    headers: { 'Idempotency-Key': 'inv-smoke-001' },
    body: { invoiceId: 'inv-smoke-001', amountCents: 1000, currency: 'USD' },
  });
  assert.equal(res.status, 200);
  assert.equal(res.body.status, 'authorized');
  assert.equal(res.body.amountCents, 1000);
  assert.equal(res.body.currency, 'USD');
});

test('TaxBridge mock accepts a single valid filing item', () => {
  const taxBridge = createTaxBridgeMock();
  const res = taxBridge.submitFiling({
    headers: { 'X-Tax-Region': 'US-EAST' },
    body: {
      period: '2026-01',
      items: [{ invoice_id: 'inv-smoke-001', amount_cents: '1000' }],
    },
  });
  assert.equal(res.status, 200);
  assert.equal(res.body.status, 'accepted');
  assert.equal(res.body.accepted_count, 1);
  assert.equal(res.body.total_tax_cents, '80');
});
