import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createStepBridge } from '../../packages/stepbridge-ts/src/index.ts';

test('seed engine evaluates Cucumber Expressions, pings Python stdio worker, and supports LegacyRegexDialectV1', async () => {
  const engine = createStepBridge();
  try {
    const ping = await engine.pingWorker();
    assert.equal(ping.ok, true);
    assert.equal(ping.rpcVersion, 1);

    const matched = await engine.matchExpression({
      expression: 'I have {int} {word}',
      text: 'I have 5 apples',
    });
    assert.equal(matched.ok, true);
    if (matched.ok) {
      assert.equal(matched.matched, true);
      assert.deepEqual(matched.args, [5, 'apples']);
    }

    const legacy = engine.matchLegacyDialect?.({
      pattern: 'rx1:^order (\\d+) items$',
      text: 'order 12 items',
    });
    assert.ok(legacy && legacy.ok);
    if (legacy && legacy.ok) {
      assert.equal(legacy.matched, true);
      assert.deepEqual(legacy.args, ['12']);
    }
  } finally {
    await engine.close();
  }
});
