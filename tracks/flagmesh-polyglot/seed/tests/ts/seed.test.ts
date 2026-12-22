import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createApp } from '../../packages/control-plane/src/app.ts';

test('seed control plane serves healthz, flags, python stdio evaluation, and Target-Cobalt export', async () => {
  const app = createApp();
  try {
    const health = await app.request({ method: 'GET', path: '/healthz' });
    assert.equal(health.status, 200);
    assert.equal(health.body.ok, true);

    const created = await app.request({
      method: 'POST',
      path: '/v1/flags',
      body: {
        tenantId: 'acme',
        key: 'new-checkout',
        enabled: true,
        variations: ['control', 'variant'],
        defaultVariation: 'control',
        rules: [{ conditions: [{ attribute: 'country', op: 'eq', value: 'US' }], variation: 'variant' }],
      },
    });
    assert.equal(created.status, 201);

    const evalRes = await app.request({
      method: 'POST',
      path: '/v1/evaluate',
      body: {
        tenantId: 'acme',
        flagKey: 'new-checkout',
        context: { userId: 'u-1', attributes: { country: 'US' } },
      },
    });
    assert.equal(evalRes.status, 200);
    assert.equal(evalRes.body.variation, 'variant');

    const cobalt = await app.request({
      method: 'GET',
      path: '/v1/targets/Target-Cobalt/export',
      query: { tenantId: 'acme' },
    });
    assert.equal(cobalt.status, 200);
    assert.equal(cobalt.headers['X-Cobalt-Profile'], 'standard-v1');
  } finally {
    await app.close();
  }
});
