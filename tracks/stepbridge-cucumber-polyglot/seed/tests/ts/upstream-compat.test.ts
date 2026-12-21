import assert from 'node:assert/strict';
import fs from 'node:fs';
import { test } from 'node:test';
import {
  CucumberExpression,
  CucumberExpressionGenerator,
  ExpressionFactory,
  ParameterTypeRegistry,
} from '../../javascript/src/index.ts';

const conformance = JSON.parse(fs.readFileSync('contracts/upstream-conformance.json', 'utf8'));

test('upstream TS cucumber-expressions passes verified conformance corpus', () => {
  const reg = new ParameterTypeRegistry();
  assert.ok(conformance.cases.length >= 20);
  for (const c of conformance.cases) {
    const expr = new CucumberExpression(c.expression, reg);
    const matched = expr.match(c.text);
    assert.ok(matched !== null, `Case failed to match: ${c.name}`);
    assert.deepEqual(
      matched.map((a) => a.getValue(null)),
      c.expectedArgs,
      `Mismatch on ${c.name}`,
    );
  }
});

test('upstream TS ExpressionFactory and generator work', () => {
  const reg = new ParameterTypeRegistry();
  const factory = new ExpressionFactory(reg);
  const expr = factory.createExpression('I have {int} cucumber(s) in my belly/stomach');
  const args = expr.match('I have 7 cucumbers in my stomach');
  assert.deepEqual(args?.map((a) => a.getValue(null)), [7]);
  const gen = new CucumberExpressionGenerator(() => reg.parameterTypes);
  const generated = gen.generateExpressions('I have 42 apples');
  assert.ok(generated.some((g) => g.source === 'I have {int} apples'));
});
