import assert from 'node:assert/strict';
import test from 'node:test';
import { createCorpApp } from '../src/enterprise/app';
import { createLegacyIamMock } from '../mock-services/legacy-iam.mjs';
import { createCoreLedgerMock } from '../mock-services/core-ledger.mjs';

test('CorpEdge seed health and info endpoints', async () => {
  const corp = createCorpApp();
  const hz = await corp.handle({ method: 'GET', path: '/healthz' });
  assert.equal(hz.status, 200);
  assert.deepEqual(hz.body, { status: 'ok', service: 'corpedge', port: 8080 });

  const info = await corp.handle({ method: 'GET', path: '/corp/info' });
  assert.equal(info.status, 200);
  assert.equal((info.body as any).honoVersion, '5.0.3');
});

test('CorpEdge seed active and legacy partner dispatch routes', async () => {
  const corp = createCorpApp({ now: () => new Date('2026-01-10T00:00:00Z') });
  const orion = await corp.handle({
    method: 'POST',
    path: '/corp/v1/partners/orion/dispatch',
    headers: { 'X-Corp-Tenant': 'corp-alpha', 'X-Orion-Channel': 'priority' },
    body: { amountMinor: 10000, period: '2026-01' },
  });
  assert.equal(orion.status, 201);
  assert.equal((orion.body as any).feeMinor, 50);

  const vg = await corp.handle({
    method: 'POST',
    path: '/corp/v1/partners/vanguard/dispatch',
    headers: { 'X-Corp-Tenant': 'corp-alpha', 'X-Vanguard-Mode': 'std' },
    body: { amountMinor: 10000, period: '2026-01' },
  });
  assert.equal(vg.status, 201);
  assert.equal((vg.body as any).feeMinor, 100);
});

test('LegacyIAM mock introspects a valid active token', () => {
  const iam = createLegacyIamMock();
  const res = iam.introspect({
    headers: { 'X-IAM-Namespace': 'corp-prod' },
    body: { token: 'tok-admin-alpha' },
  });
  assert.equal(res.status, 200);
  assert.equal(res.body.active, true);
  assert.equal(res.body.tenantId, 'corp-alpha');
});

test('CoreLedger mock posts a single valid entry', () => {
  const ledger = createCoreLedgerMock();
  const res = ledger.postEntries({
    headers: { 'X-Ledger-Key': 'led-smoke-001' },
    body: { period: '2026-01', entries: [{ entry_id: 'e-1', amount_minor: '1000' }] },
  });
  assert.equal(res.status, 200);
  assert.equal(res.body.status, 'posted');
  assert.equal(res.body.accepted_count, 1);
  assert.equal(res.body.total_minor, '1000');
});
