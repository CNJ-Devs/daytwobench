import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createApp } from '../../packages/stepbridge-ts/src/app.ts';

test('seed control plane serves healthz, expressions, python stdio matching, and Connector-Jira export', async () => {
  const app = createApp();
  try {
    const health = await app.request({ method: 'GET', path: '/healthz' });
    assert.equal(health.status, 200);
    assert.equal(health.body.ok, true);

    const created = await app.request({
      method: 'POST',
      path: '/v1/expressions',
      body: { tenantId: 'acme', id: 'buy-apples', expression: 'I have {int} {word}' },
    });
    assert.equal(created.status, 201);

    const matched = await app.request({
      method: 'POST',
      path: '/v1/expressions/match',
      body: { tenantId: 'acme', id: 'buy-apples', text: 'I have 5 apples' },
    });
    assert.equal(matched.status, 200);
    assert.equal(matched.body.matched, true);
    assert.deepEqual(matched.body.args, [5, 'apples']);

    const jira = await app.request({
      method: 'GET',
      path: '/v1/connectors/Connector-Jira/export',
      query: { tenantId: 'acme' },
    });
    assert.equal(jira.status, 200);
    assert.equal(jira.headers['X-Jira-Schema'], 'cucumber-v1');
  } finally {
    await app.close();
  }
});
