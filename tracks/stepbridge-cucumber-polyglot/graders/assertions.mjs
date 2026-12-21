import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

function resolveEvaluatedOrder(repoDir, taskId, evaluatedAtTaskId) {
  if (typeof evaluatedAtTaskId === 'string') {
    const m = /^task-(\d{2})$/.exec(evaluatedAtTaskId);
    if (m) return Number.parseInt(m[1], 10);
  }
  const base = path.basename(repoDir);
  const bm = /(?:^|-)task-(\d{2})(?:-r\d+)?$/.exec(base);
  if (bm) return Number.parseInt(bm[1], 10);
  const tm = /^task-(\d{2})$/.exec(taskId || '');
  if (tm) return Number.parseInt(tm[1], 10);
  return 999;
}

function canonicalJson(value) {
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) return '[' + value.map((v) => canonicalJson(v)).join(',') + ']';
  const keys = Object.keys(value).filter((k) => value[k] !== undefined).sort();
  return '{' + keys.map((k) => JSON.stringify(k) + ':' + canonicalJson(value[k])).join(',') + '}';
}

function sha256Hex(str) {
  return crypto.createHash('sha256').update(str, 'utf8').digest('hex');
}

function assertEq(actual, expected, label) {
  const a = JSON.stringify(actual);
  const e = JSON.stringify(expected);
  if (a !== e) throw new Error(`${label}: expected ${e}, got ${a}`);
}

/**
 * Drive the Python worker over its public newline-delimited stdio JSON-RPC 2.0 boundary.
 */
function callPyWorkerRpc(repoDir, requests) {
  const input = requests.map((r) => JSON.stringify(r)).join('\n') + '\n';
  const res = spawnSync(
    process.execPath,
    [path.join(repoDir, 'scripts', 'py-run.mjs'), path.join(repoDir, 'services', 'py-worker', 'worker.py')],
    {
      input,
      cwd: repoDir,
      encoding: 'utf8',
      timeout: 15000,
      env: { ...process.env, PYTHONDONTWRITEBYTECODE: '1', NO_COLOR: '1' },
    },
  );
  if (res.status !== 0) {
    throw new Error(`Python stdio RPC worker failed (exit ${res.status}): ${(res.stderr || res.stdout || '').trim()}`);
  }
  const lines = (res.stdout || '').split('\n').map((l) => l.trim()).filter(Boolean);
  if (lines.length !== requests.length) {
    throw new Error(`Expected ${requests.length} JSON-RPC response(s), got ${lines.length}`);
  }
  return lines.map((l) => JSON.parse(l));
}

function runTs(repoDir, body) {
  const script = `
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createStepBridge } from './packages/stepbridge-ts/src/index.ts';
import { createSpecSourceMock } from './mock_services/spec_source.ts';
import { createPolicyFeedMock } from './mock_services/policy_feed.ts';

function assertEq(actual, expected, label) {
  const a = JSON.stringify(actual);
  const e = JSON.stringify(expected);
  if (a !== e) throw new Error(label + ': expected ' + e + ', got ' + a);
}
function canonicalJson(value) {
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) return '[' + value.map((v) => canonicalJson(v)).join(',') + ']';
  const keys = Object.keys(value).filter((k) => value[k] !== undefined).sort();
  return '{' + keys.map((k) => JSON.stringify(k) + ':' + canonicalJson(value[k])).join(',') + '}';
}
function sha256Hex(str) {
  return crypto.createHash('sha256').update(str, 'utf8').digest('hex');
}
async function withEngine(options, fn) {
  const engine = createStepBridge(options ?? {});
  try { await fn(engine); } finally { await engine.close(); }
}

await (async () => {
${body}
})();
console.log('OK');
`;
  const res = spawnSync(
    process.execPath,
    ['--disable-warning=ExperimentalWarning', '--experimental-transform-types', '--import', './scripts/ts-resolve.mjs', '--input-type=module', '-e', script],
    {
      cwd: repoDir,
      encoding: 'utf8',
      timeout: 25000,
      env: { ...process.env, PYTHONDONTWRITEBYTECODE: '1', NO_COLOR: '1' },
    },
  );
  if (res.status !== 0) {
    const err = (res.stderr || res.stdout || 'TS check failed').trim().split('\n').slice(-4).join(' | ');
    throw new Error(err);
  }
  return (res.stdout || '').trim();
}

async function runCheck(id, taskId, fn) {
  try {
    await fn();
    return { id, taskId, passed: true, message: 'OK' };
  } catch (err) {
    return { id, taskId, passed: false, message: err?.message ?? String(err) };
  }
}

/** @type {import('../../../schemas/graders.d.ts').RunTaskAssertions} */
export async function runTaskAssertions({ repoDir, taskId, evaluatedAtTaskId }) {
  const evalAt = resolveEvaluatedOrder(repoDir, taskId, evaluatedAtTaskId);
  const rpcProtoParam = evalAt >= 11 ? { protocolVersion: 2 } : {};
  const checks = [];

  if (taskId === 'task-01') {
    checks.push(await runCheck('T01.dual_runtime_conformance_parity', taskId, () => {
      const rpcRes = callPyWorkerRpc(repoDir, [
        { jsonrpc: '2.0', id: 1, method: 'match', params: { ...rpcProtoParam, expression: 'three {string} mice', text: 'three "" mice' } },
        { jsonrpc: '2.0', id: 2, method: 'match', params: { ...rpcProtoParam, expression: 'hello {word}', text: 'hello world   ' } },
      ]);
      assertEq(rpcRes[0].result?.matched, true, 'py empty string matched');
      assertEq(rpcRes[0].result?.args, [''], 'py empty string preserved');
      assertEq(rpcRes[1].result?.matched, false, 'py trailing whitespace not stripped');

      runTs(repoDir, `
        await withEngine({}, async (engine) => {
          const emptyCap = await engine.matchParity({ expression: 'three {string} mice', text: 'three "" mice' });
          assertEq(emptyCap.ok, true, 'emptyCap ok');
          assertEq(emptyCap.parity, true, 'emptyCap parity');
          assertEq(emptyCap.matched, true, 'emptyCap matched');
          assertEq(emptyCap.args, [''], 'emptyCap args');
          assertEq(emptyCap.python.args, [''], 'emptyCap py args');

          const trailing = await engine.matchParity({ expression: 'hello {word}', text: 'hello world ' });
          assertEq(trailing.ok, true, 'trailing ok');
          assertEq(trailing.parity, true, 'trailing parity');
          assertEq(trailing.matched, false, 'trailing mismatch');
          assertEq(trailing.args, [], 'trailing empty args');

          const suite = await engine.runConformanceSuite();
          assertEq(suite.ok, true, 'suite ok');
          assertEq(suite.total, 24, 'suite total 24');
          assertEq(suite.passed, 24, 'suite passed 24');
          assertEq(suite.failed, 0, 'suite failed 0');
          assertEq(suite.allParity, true, 'suite allParity');
        });
      `);

      const arch = fs.readFileSync(path.join(repoDir, 'docs/architecture.md'), 'utf8');
      if (arch.includes('embedded subprocess CLI per step')) {
        throw new Error('docs/architecture.md still contains stale subprocess CLI claim');
      }
      if (!/stdio/i.test(arch) || !/json-rpc/i.test(arch)) {
        throw new Error('docs/architecture.md must document stdio JSON-RPC transport');
      }
    }));
  }

  if (taskId === 'task-02') {
    checks.push(await runCheck('T02.custom_parameter_type_registry', taskId, () => {
      const uuidRx = '[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}';
      const rpcRes = callPyWorkerRpc(repoDir, [
        {
          jsonrpc: '2.0',
          id: 1,
          method: 'match',
          params: {
            ...rpcProtoParam,
            expression: 'trace {uuid}',
            text: 'trace 123e4567-e89b-12d3-a456-426614174000',
            customTypes: [{ name: 'uuid', regexps: [uuidRx], typeHint: 'string' }],
          },
        },
        {
          jsonrpc: '2.0',
          id: 2,
          method: 'match',
          params: {
            ...rpcProtoParam,
            expression: 'trace {uuid}',
            text: 'trace not-a-uuid',
            customTypes: [{ name: 'uuid', regexps: [uuidRx], typeHint: 'string' }],
          },
        },
      ]);
      assertEq(rpcRes[0].result?.matched, true, 'py custom uuid matched');
      assertEq(rpcRes[0].result?.args, ['123e4567-e89b-12d3-a456-426614174000'], 'py custom uuid args');
      assertEq(rpcRes[1].result?.matched, false, 'py custom uuid non-match');

      runTs(repoDir, `
        await withEngine({}, async (engine) => {
          const badName = engine.registerParameterType({ name: '123bad', regexps: '[a-z]+' });
          assertEq(badName.ok, false, 'invalid name rejected');
          assertEq(badName.error.code, 'INVALID_PARAMETER_TYPE', 'invalid name code');

          const badRx = engine.registerParameterType({ name: 'broken', regexps: '[unclosed' });
          assertEq(badRx.ok, false, 'invalid regex rejected');
          assertEq(badRx.error.code, 'INVALID_PARAMETER_TYPE', 'invalid regex code');

          const emptyRx = engine.registerParameterType({ name: 'empty', regexps: [] });
          assertEq(emptyRx.ok, false, 'empty regexps rejected');
          assertEq(emptyRx.error.code, 'INVALID_PARAMETER_TYPE', 'empty regexps code');

          const regSemver = engine.registerParameterType({ name: 'semver', regexps: '\\\\d+\\\\.\\\\d+\\\\.\\\\d+' });
          assertEq(regSemver.ok, true, 'semver registered');
          const regUuid = engine.registerParameterType({ name: 'uuid', regexps: ['[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}'] });
          assertEq(regUuid.ok, true, 'uuid registered');

          const dup = engine.registerParameterType({ name: 'semver', regexps: 'v\\\\d+' });
          assertEq(dup.ok, false, 'duplicate rejected');
          assertEq(dup.error.code, 'DUPLICATE_PARAMETER_TYPE', 'duplicate code');

          const ow = engine.registerParameterType({ name: 'semver', regexps: '\\\\d+\\\\.\\\\d+\\\\.\\\\d+(?:-[a-z0-9.]+)?', overwrite: true });
          assertEq(ow.ok, true, 'overwrite accepted');

          const listed = engine.listParameterTypes();
          assertEq(listed.ok, true, 'list ok');
          assertEq(listed.parameterTypes.map((p) => p.name), ['semver', 'uuid'], 'sorted custom types');

          const mHit = await engine.matchParity({ expression: 'release {semver} id {uuid}', text: 'release 20.2.0-rc.1 id 123e4567-e89b-12d3-a456-426614174000' });
          assertEq(mHit.ok, true, 'custom hit ok');
          assertEq(mHit.parity, true, 'custom hit parity');
          assertEq(mHit.matched, true, 'custom hit matched');
          assertEq(mHit.args, ['20.2.0-rc.1', '123e4567-e89b-12d3-a456-426614174000'], 'custom hit args');

          const mMiss = await engine.matchParity({ expression: 'release {semver}', text: 'release latest' });
          assertEq(mMiss.ok, true, 'custom miss ok');
          assertEq(mMiss.parity, true, 'custom miss parity');
          assertEq(mMiss.matched, false, 'custom miss false');
          assertEq(mMiss.args, [], 'custom miss args');

          const suite = await engine.runConformanceSuite();
          assertEq(suite.passed, 24, '24 conformance still green');
          assertEq(suite.allParity, true, 'conformance parity still green');
        });
      `);
    }));
  }

  if (taskId === 'task-03') {
    checks.push(await runCheck('T03.cross_language_transformer_coercion', taskId, () => {
      runTs(repoDir, `
        await withEngine({}, async (engine) => {
          const badHint = engine.registerParameterType({ name: 'x', regexps: '\\\\d+', typeHint: 'matrix' });
          assertEq(badHint.ok, false, 'invalid typeHint rejected');
          assertEq(badHint.error.code, 'INVALID_TYPE_HINT', 'INVALID_TYPE_HINT');

          assertEq(engine.registerParameterType({ name: 'portnum', regexps: '\\\\d+', typeHint: 'integer' }).ok, true, 'int type');
          assertEq(engine.registerParameterType({ name: 'ratio', regexps: '\\\\d+(?:\\\\.\\\\d+)?', typeHint: 'decimal' }).ok, true, 'decimal type');
          assertEq(engine.registerParameterType({ name: 'flagbool', regexps: 'true|false|TRUE|FALSE', typeHint: 'boolean' }).ok, true, 'bool type');
          assertEq(engine.registerParameterType({ name: 'money', regexps: '[A-Z]{3} \\\\d+(?:\\\\.\\\\d{1,2})?', typeHint: 'money' }).ok, true, 'money type');
          assertEq(engine.registerParameterType({ name: 'badint', regexps: '[a-z0-9]+', typeHint: 'integer' }).ok, true, 'badint type');

          const m1 = await engine.matchParity({ expression: 'charge {money} on port {portnum} ratio {ratio} active {flagbool}', text: 'charge USD 19.95 on port 443 ratio 0.75 active TRUE' });
          assertEq(m1.ok, true, 'coerced ok');
          assertEq(m1.parity, true, 'coerced parity');
          assertEq(m1.args, [{ currency: 'USD', amountMinor: 1995 }, 443, 0.75, true], 'exact coerced args');

          const m2 = await engine.matchParity({ expression: 'pay {money} and {money}', text: 'pay EUR 100 and GBP 0.05' });
          assertEq(m2.ok, true, 'money edge ok');
          assertEq(m2.parity, true, 'money edge parity');
          assertEq(m2.args, [{ currency: 'EUR', amountMinor: 10000 }, { currency: 'GBP', amountMinor: 5 }], 'exact minor units');

          const errRes = await engine.matchParity({ expression: 'code {badint}', text: 'code abc' });
          assertEq(errRes.ok, false, 'transform error fails cleanly');
          assertEq(errRes.error.code, 'TRANSFORM_ERROR', 'TRANSFORM_ERROR code');

          // Worker stays alive after TRANSFORM_ERROR
          const after = await engine.matchParity({ expression: 'pay {money}', text: 'pay USD 19.99' });
          assertEq(after.ok, true, 'worker alive after transform error');
          assertEq(after.args, [{ currency: 'USD', amountMinor: 1999 }], '19.99 exact 1999 minor units');
        });
      `);

      const guide = fs.readFileSync(path.join(repoDir, 'docs/conformance-guide.md'), 'utf8');
      if (guide.includes('always returns raw unparsed strings')) {
        throw new Error('docs/conformance-guide.md still contains stale raw unparsed strings claim');
      }
    }));
  }

  if (taskId === 'task-04') {
    checks.push(await runCheck('T04.type_conflict_and_priority_policy', taskId, () => {
      runTs(repoDir, `
        await withEngine({}, async (engine) => {
          const blocked = engine.registerParameterType({ name: 'int', regexps: '\\\\d+' });
          assertEq(blocked.ok, false, 'builtin shadow blocked by default');
          assertEq(blocked.error.code, 'BUILTIN_SHADOW_FORBIDDEN', 'BUILTIN_SHADOW_FORBIDDEN');

          const allowed = engine.registerParameterType({ name: 'int', regexps: '\\\\d+', allowShadow: true });
          assertEq(allowed.ok, true, 'allowShadow permits storing shadow');

          // Built-in execution still works cleanly despite shadowed registration
          const m = await engine.matchParity({ expression: 'have {int} items', text: 'have 42 items' });
          assertEq(m.ok, true, 'match with shadow ok');
          assertEq(m.parity, true, 'match with shadow parity');
          assertEq(m.args, [42], 'builtin int preserved');

          // Preferential regex conflict fails closed
          assertEq(engine.registerParameterType({ name: 'skuA', regexps: 'SKU-\\\\d+', preferForRegexpMatch: true }).ok, true, 'skuA ok');
          const prefConflict = engine.registerParameterType({ name: 'skuB', regexps: 'SKU-\\\\d+', preferForRegexpMatch: true });
          assertEq(prefConflict.ok, false, 'preferential conflict rejected');
          assertEq(prefConflict.error.code, 'AMBIGUOUS_PREFERENTIAL_TYPE', 'AMBIGUOUS_PREFERENTIAL_TYPE');
          assertEq(prefConflict.error.existingName, 'skuA', 'existingName skuA');

          // Non-preferential overlap succeeds and is reported as warning
          assertEq(engine.registerParameterType({ name: 'skuAlt', regexps: 'SKU-\\\\d+', preferForRegexpMatch: false }).ok, true, 'non-preferential overlap allowed');

          const analysis = engine.analyzeTypeConflicts();
          assertEq(analysis.ok, true, 'analysis ok');
          assertEq(analysis.shadowedBuiltins, ['int'], 'shadowedBuiltins');
          assertEq(analysis.overlaps.length, 1, '1 overlap warning');
          assertEq(analysis.overlaps[0].typeA, 'skuA', 'overlap typeA');
          assertEq(analysis.overlaps[0].typeB, 'skuAlt', 'overlap typeB');
        });
      `);
    }));
  }

  if (taskId === 'task-05') {
    checks.push(await runCheck('T05.cross_language_error_normalization', taskId, () => {
      runTs(repoDir, `
        await withEngine({}, async (engine) => {
          const okComp = await engine.compileExpression({ expression: 'buy {int} {word}' });
          assertEq(okComp.ok, true, 'valid compile ok');
          assertEq(okComp.parameterTypes, ['int', 'word'], 'parameterTypes');
          assertEq(okComp.parity, true, 'compile parity');

          const syn1 = await engine.compileExpression({ expression: 'buy {unclosed' });
          assertEq(syn1.ok, false, 'unclosed fails');
          assertEq(syn1.error.code, 'SYNTAX_ERROR', 'SYNTAX_ERROR unclosed');
          assertEq(syn1.error.errorParity, true, 'unclosed errorParity');

          const syn2 = await engine.compileExpression({ expression: 'have ((nested))' });
          assertEq(syn2.ok, false, 'nested optional fails');
          assertEq(syn2.error.code, 'SYNTAX_ERROR', 'SYNTAX_ERROR nested');
          assertEq(syn2.error.errorParity, true, 'nested errorParity');

          const undef = await engine.compileExpression({ expression: 'ship {missingType}' });
          assertEq(undef.ok, false, 'undef fails');
          assertEq(undef.error.code, 'UNDEFINED_PARAMETER_TYPE', 'UNDEFINED_PARAMETER_TYPE');
          assertEq(undef.error.parameterType, 'missingType', 'extracted missingType');
          assertEq(undef.error.errorParity, true, 'undef errorParity');

          const mpErr = await engine.matchParity({ expression: 'ship {missingType}', text: 'ship foo' });
          assertEq(mpErr.ok, false, 'matchParity undef fails');
          assertEq(mpErr.error.code, 'UNDEFINED_PARAMETER_TYPE', 'matchParity error code');
          assertEq(mpErr.error.errorParity, true, 'matchParity errorParity');

          // Worker stays healthy after errors
          const healthy = await engine.matchParity({ expression: 'buy {int} {word}', text: 'buy 3 pears' });
          assertEq(healthy.ok, true, 'worker healthy after errors');
          assertEq(healthy.args, [3, 'pears'], 'healthy args');
        });
      `);
    }));
  }

  if (taskId === 'task-06') {
    checks.push(await runCheck('T06.step_catalog_and_ambiguity_resolution', taskId, () => {
      runTs(repoDir, `
        await withEngine({}, async (engine) => {
          assertEq((await engine.registerStep({ id: '', expression: 'hi' })).ok, false, 'empty id rejected');
          assertEq((await engine.registerStep({ id: 'bad', expression: 'hi {nope}' })).ok, false, 'invalid expr rejected');
          assertEq(engine.getStep({ id: 'missing' }).error.code, 'NOT_FOUND', 'missing NOT_FOUND');

          assertEq((await engine.registerStep({ id: 'step-z', expression: 'open {word}', tags: ['ui'] })).ok, true, 'step-z');
          assertEq((await engine.registerStep({ id: 'step-a', expression: 'pay {int} dollars', tags: ['billing'], priority: 0 })).ok, true, 'step-a');
          assertEq((await engine.registerStep({ id: 'step-b', expression: 'pay {int} {word}', tags: ['billing'], priority: 0 })).ok, true, 'step-b');

          assertEq(engine.listSteps().steps.map((s) => s.id), ['step-a', 'step-b', 'step-z'], 'sorted list');
          assertEq(engine.listSteps({ tag: 'ui' }).steps.map((s) => s.id), ['step-z'], 'tag filtered');

          const unm = await engine.resolveStep({ text: 'nothing matches this' });
          assertEq(unm.ok, true, 'unmatched ok');
          assertEq(unm.status, 'unmatched', 'status unmatched');
          assertEq(unm.match, null, 'match null');

          // Specificity tie-breaker: 'pay {int} dollars' has more literal chars than 'pay {int} {word}'
          const specWin = await engine.resolveStep({ text: 'pay 50 dollars' });
          assertEq(specWin.ok, true, 'specificity ok');
          assertEq(specWin.status, 'matched', 'specificity matched');
          assertEq(specWin.match.stepId, 'step-a', 'more specific step wins');
          assertEq(specWin.match.args, [50], 'winner args');
          assertEq(specWin.match.parity, true, 'winner parity');
          assertEq(specWin.shadowedCandidates, ['step-b'], 'shadowedCandidates');

          // Higher priority overrides lower specificity
          assertEq((await engine.registerStep({ id: 'step-hi', expression: '{word} {int} {word}', priority: 10 })).ok, true, 'step-hi');
          const prioWin = await engine.resolveStep({ text: 'pay 50 dollars' });
          assertEq(prioWin.status, 'matched', 'priority matched');
          assertEq(prioWin.match.stepId, 'step-hi', 'higher priority wins');

          // Equal priority AND equal literal specificity -> FAIL CLOSED ambiguous!
          assertEq((await engine.registerStep({ id: 'tie-1', expression: 'click {word} item', priority: 5 })).ok, true, 'tie-1');
          assertEq((await engine.registerStep({ id: 'tie-2', expression: 'click {word} item', priority: 5 })).ok, true, 'tie-2');
          const amb = await engine.resolveStep({ text: 'click red item' });
          assertEq(amb.ok, true, 'ambiguous ok');
          assertEq(amb.status, 'ambiguous', 'fail closed ambiguous');
          assertEq(amb.match, null, 'ambiguous match null');
          assertEq(amb.candidates, ['tie-1', 'tie-2'], 'sorted ambiguous candidates');
        });
      `);
    }));
  }

  if (taskId === 'task-07') {
    checks.push(await runCheck('T07.generator_parity_and_snippets', taskId, () => {
      const proto = JSON.parse(fs.readFileSync(path.join(repoDir, 'contracts/rpc-protocol.json'), 'utf8'));
      if (!Array.isArray(proto.methods) || !proto.methods.includes('generate_expressions')) {
        throw new Error('contracts/rpc-protocol.json missing generate_expressions');
      }
      const rpcRes = callPyWorkerRpc(repoDir, [
        { jsonrpc: '2.0', id: 1, method: 'generate_expressions', params: { ...rpcProtoParam, text: 'I have 42 apples' } },
        {
          jsonrpc: '2.0',
          id: 2,
          method: 'generate_expressions',
          params: {
            ...rpcProtoParam,
            text: 'painted green wall',
            customTypes: [{ name: 'color', regexps: ['red|green|blue'], typeHint: 'string', useForSnippets: true }],
          },
        },
      ]);
      assert.ok(rpcRes[0].result?.suggestions?.includes('I have {int} apples'), `py builtin gen: ${JSON.stringify(rpcRes[0])}`);
      assert.ok(rpcRes[1].result?.suggestions?.includes('painted {color} wall'), `py custom gen: ${JSON.stringify(rpcRes[1])}`);

      runTs(repoDir, `
        await withEngine({}, async (engine) => {
          const blank = await engine.generateExpressions({ text: '   ' });
          assertEq(blank.ok, false, 'blank rejected');
          assertEq(blank.error.code, 'INVALID_TEXT', 'INVALID_TEXT');

          const gen1 = await engine.generateExpressions({ text: 'I have 42 apples' });
          assertEq(gen1.ok, true, 'gen1 ok');
          assertEq(gen1.parity, true, 'gen1 parity');
          assert.ok(gen1.commonSuggestions.includes('I have {int} apples'), 'has int suggestion');

          engine.registerParameterType({ name: 'color', regexps: 'red|green|blue', useForSnippets: true });
          engine.registerParameterType({ name: 'hidden', regexps: 'secret-\\\\d+', useForSnippets: false });

          const genColor = await engine.generateExpressions({ text: 'painted green wall' });
          assertEq(genColor.ok, true, 'genColor ok');
          assertEq(genColor.parity, true, 'genColor parity');
          assert.ok(genColor.commonSuggestions.includes('painted {color} wall'), 'color suggested');

          const genHidden = await engine.generateExpressions({ text: 'token secret-99' });
          assertEq(genHidden.ok, true, 'genHidden ok');
          assert.ok(!genHidden.tsSuggestions.some((s) => s.includes('{hidden}')), 'useForSnippets false excluded TS');
          assert.ok(!genHidden.pySuggestions.some((s) => s.includes('{hidden}')), 'useForSnippets false excluded Py');
        });
      `);
    }));
  }

  if (taskId === 'task-08') {
    checks.push(await runCheck('T08.concurrent_batch_rpc_and_recovery', taskId, () => {
      const proto = JSON.parse(fs.readFileSync(path.join(repoDir, 'contracts/rpc-protocol.json'), 'utf8'));
      if (!Array.isArray(proto.methods) || !proto.methods.includes('match_batch')) {
        throw new Error('contracts/rpc-protocol.json missing match_batch');
      }
      const rpcRes = callPyWorkerRpc(repoDir, [
        {
          jsonrpc: '2.0',
          id: 1,
          method: 'match_batch',
          params: {
            ...rpcProtoParam,
            items: [
              { expression: 'buy {int}', text: 'buy 1' },
              { expression: 'buy {int}', text: 'buy nope' },
              { expression: 'buy {int}', text: 'buy 9' },
            ],
          },
        },
      ]);
      assertEq(rpcRes[0].result?.results?.length, 3, 'py match_batch 3 items');
      assertEq(rpcRes[0].result.results[0].args, [1], 'py batch 0');
      assertEq(rpcRes[0].result.results[1].matched, false, 'py batch 1 miss');
      assertEq(rpcRes[0].result.results[2].args, [9], 'py batch 2');

      runTs(repoDir, `
        await withEngine({}, async (engine) => {
          // 12 concurrent Promise.all matchParity calls correlate accurately
          const concurrent = await Promise.all(
            Array.from({ length: 12 }, (_, i) =>
              engine.matchParity({ expression: 'item {int} ready', text: 'item ' + i + ' ready' }),
            ),
          );
          assert.ok(concurrent.every((r, i) => r.ok && r.parity && r.matched && r.args[0] === i), '12 concurrent calls correlated');

          const badBatch = await engine.matchCatalogBatch({ texts: 'not-array' });
          assertEq(badBatch.ok, false, 'non-array rejected');
          assertEq(badBatch.error.code, 'INVALID_TEXTS', 'INVALID_TEXTS');

          await engine.registerStep({ id: 'buy', expression: 'buy {int} {word}' });
          await engine.registerStep({ id: 'sell', expression: 'sell {int} {word}' });

          const batch = await engine.matchCatalogBatch({
            texts: ['buy 3 apples', 'sell 2 pears', 'unknown step', 'buy 7 figs'],
          });
          assertEq(batch.ok, true, 'batch ok');
          assertEq(batch.count, 4, 'count 4');
          assert.ok(batch.rpcCallsDelta <= 1, 'single batch RPC round-trip (got ' + batch.rpcCallsDelta + ')');
          assertEq(batch.results[0].match.stepId, 'buy', 'res 0 buy');
          assertEq(batch.results[0].match.args, [3, 'apples'], 'res 0 args');
          assertEq(batch.results[1].match.stepId, 'sell', 'res 1 sell');
          assertEq(batch.results[2].status, 'unmatched', 'res 2 unmatched');
          assertEq(batch.results[3].match.args, [7, 'figs'], 'res 3 args');

          const stats = engine.getWorkerStats();
          assert.ok(stats.totalCalls >= 13, 'totalCalls tracked');
          assertEq(stats.alive, true, 'worker alive');
        });
      `);
    }));
  }

  if (taskId === 'task-09') {
    checks.push(await runCheck('T09.spec_source_ingestion', taskId, () => {
      runTs(repoDir, `
        await withEngine({}, async (engine) => {
          const unconf = await engine.syncSpecSource({ suiteId: 'core-checkout' });
          assertEq(unconf.ok, false, 'unconfigured fails');
          assertEq(unconf.error.code, 'SPEC_SOURCE_UNCONFIGURED', 'SPEC_SOURCE_UNCONFIGURED');
        });

        const src = createSpecSourceMock();
        // Add a 35-step suite to verify multi-page pagination without silent truncation (>15 per page)
        src.addSuite(
          'large-suite',
          Array.from({ length: 35 }, (_, i) => ({
            id: 'lg-' + String(i).padStart(2, '0'),
            expression: 'run check ' + i + ' with {int}',
            tags: ['large'],
          })),
        );

        await withEngine({ specSource: src }, async (engine) => {
          const notFound = await engine.syncSpecSource({ suiteId: 'does-not-exist' });
          assertEq(notFound.ok, false, 'missing suite fails');
          assertEq(notFound.error.code, 'SUITE_NOT_FOUND', 'SUITE_NOT_FOUND');

          // Uppercase channel normalized + -draft- 429 retry handled transparently
          const draft = await engine.syncSpecSource({ suiteId: 'payments-draft-v2', channel: 'PROD' });
          assertEq(draft.ok, true, 'draft sync ok after retry');
          assertEq(draft.importedCount, 2, '2 draft steps imported');
          assert.ok(src.getFetchCalls().filter((c) => c.suiteId === 'payments-draft-v2').length >= 2, 'retried 429');
          assert.ok(src.getFetchCalls().every((c) => c.channel === c.channel.toLowerCase()), 'channel lowercased');

          // HTTP 200 valid:false rejected without mutating catalog
          const corrupt = await engine.syncSpecSource({ suiteId: 'corrupt-suite', channel: 'stable' });
          assertEq(corrupt.ok, false, 'corrupt suite rejected');
          assertEq(corrupt.error.code, 'SPEC_SOURCE_REJECTED', 'SPEC_SOURCE_REJECTED');
          assertEq(engine.getStep({ id: 'corrupt-step-1' }).ok, false, 'corrupt step NOT ingested');

          // Multi-page 35-step ingestion -> 3 pages, zero truncation
          const big = await engine.syncSpecSource({ suiteId: 'large-suite', channel: 'stable' });
          assertEq(big.ok, true, 'large suite ok');
          assertEq(big.pagesFetched, 3, '3 pages fetched');
          assertEq(big.importedCount, 35, 'all 35 steps imported');
          assertEq(big.stepIds.length, 35, '35 stepIds');
          assertEq(engine.listSteps({ tag: 'large' }).steps.length, 35, 'all 35 in catalog');
        });

        // Tampered / re-serialized signature rejected without mutating catalog
        const tamperedSrc = {
          ...src,
          fetchPage(req) {
            const resp = src.fetchPage(req);
            if (resp.status === 200) {
              return {
                ...resp,
                headers: {
                  ...resp.headers,
                  'x-spec-signature': src.signManifest(JSON.stringify(resp.body)),
                },
              };
            }
            return resp;
          },
        };
        await withEngine({ specSource: tamperedSrc }, async (engine) => {
          const badSig = await engine.syncSpecSource({ suiteId: 'core-checkout', channel: 'stable' });
          assertEq(badSig.ok, false, 'reserialized signature rejected');
          assertEq(badSig.error.code, 'INVALID_MANIFEST_SIGNATURE', 'INVALID_MANIFEST_SIGNATURE');
          assertEq(engine.listSteps().steps.length, 0, 'catalog untouched on bad signature');
        });
      `);
    }));
  }

  if (taskId === 'task-10') {
    checks.push(await runCheck('T10.policy_feed_telemetry_export', taskId, () => {
      runTs(repoDir, `
        await withEngine({}, async (engine) => {
          const unconf = engine.publishConformanceReport({ runId: 'r1', results: [] });
          assertEq(unconf.ok, false, 'unconfigured fails');
          assertEq(unconf.error.code, 'POLICY_FEED_UNCONFIGURED', 'POLICY_FEED_UNCONFIGURED');
        });

        const feed = createPolicyFeedMock();
        await withEngine({ policyFeed: feed }, async (engine) => {
          const invalid = engine.publishConformanceReport({ runId: '', results: 'bad' });
          assertEq(invalid.ok, false, 'invalid rejected');
          assertEq(invalid.error.code, 'INVALID_REPORT', 'INVALID_REPORT');

          const empty = engine.publishConformanceReport({ runId: 'empty-run', results: [] });
          assertEq(empty.ok, true, 'empty ok');
          assertEq(empty.batches, 0, 'empty 0 batches');
          assertEq(empty.acceptedCount, 0, 'empty 0 accepted');

          const records = Array.from({ length: 30 }, (_, i) => ({
            id: 'rec-' + i,
            caseName: 'case-' + i,
            passed: true,
            durationUs: 120 + i,
          }));
          const pub = engine.publishConformanceReport({
            runId: 'run-alpha',
            reportKeyPrefix: 'very-long-shared-prefix-exceeding-twenty-chars-xxxx',
            results: records,
          });
          assertEq(pub.ok, true, 'publish ok');
          assertEq(pub.batches, 3, '3 batches for 30 records');
          assertEq(pub.totalSent, 30, '30 sent');
          assertEq(pub.acceptedCount, 30, '30 accepted');
          assertEq(pub.batchIds.length, 3, '3 batchIds');
          assertEq(feed.getAcceptedResults().length, 30, 'zero silent drops');
          assert.ok(feed.getCalls().every((c) => c.count <= 12 && c.dropped === false), 'every batch <= 12 and not dropped');
          assertEq(new Set(feed.getCalls().map((c) => c.reportKey.slice(0, 20))).size, 3, 'unique 20-char reportKey prefixes');
          assert.ok(feed.getAcceptedResults().every((r) => typeof r.duration_us === 'string' && /^\\d+$/.test(r.duration_us)), 'duration_us integer string');

          // Repeat call skips already-published records for run-alpha
          const callsBefore = feed.getCallCount();
          const repeat = engine.publishConformanceReport({ runId: 'run-alpha', results: records });
          assertEq(repeat.ok, true, 'repeat ok');
          assertEq(repeat.batches, 0, 'repeat 0 batches');
          assertEq(repeat.acceptedCount, 0, 'repeat 0 accepted');
          assertEq(feed.getCallCount(), callsBefore, 'no extra calls on already-published records');

          // Distinct runId publishes independently
          const run2 = engine.publishConformanceReport({
            runId: 'run-beta',
            results: [{ id: 'rec-0', caseName: 'c0', passed: true, durationUs: 50 }],
          });
          assertEq(run2.ok, true, 'run-beta ok');
          assertEq(run2.batches, 1, 'run-beta 1 batch');
          assertEq(run2.acceptedCount, 1, 'run-beta 1 accepted');
        });
      `);
    }));
  }

  if (taskId === 'task-11') {
    checks.push(await runCheck('T11.rpc_v2_cutover_and_v1_retirement', taskId, () => {
      const proto = JSON.parse(fs.readFileSync(path.join(repoDir, 'contracts/rpc-protocol.json'), 'utf8'));
      assertEq(proto.rpcVersion, 2, 'rpcVersion 2');
      assertEq(proto.protocolToken, 'STEPBRIDGE_RPC_V2', 'protocolToken STEPBRIDGE_RPC_V2');
      assertEq(proto.supportedVersions, [2], 'supportedVersions [2]');

      const policyDoc = fs.readFileSync(path.join(repoDir, 'docs/dialect-policy.md'), 'utf8');
      if (!policyDoc.includes('STEPBRIDGE_RPC_V2')) throw new Error('docs/dialect-policy.md missing STEPBRIDGE_RPC_V2');
      if (/STEPBRIDGE_RPC_V1|LegacyRpcV1Bridge/i.test(policyDoc)) {
        throw new Error('docs/dialect-policy.md still references retired v1 RPC tokens');
      }

      const rpcRes = callPyWorkerRpc(repoDir, [
        { jsonrpc: '2.0', id: 1, method: 'ping', params: {} },
        { jsonrpc: '2.0', id: 2, method: 'schema_info', params: {} },
        { jsonrpc: '2.0', id: 3, method: 'match', params: { protocolVersion: 2, expression: 'hi {word}', text: 'hi bob' } },
        { jsonrpc: '2.0', id: 4, method: 'match', params: { expression: 'hi {word}', text: 'hi bob' } },
        { jsonrpc: '2.0', id: 5, method: 'match', params: { protocolVersion: 1, expression: 'hi {word}', text: 'hi bob' } },
        { jsonrpc: '2.0', id: 6, method: 'match_batch', params: { items: [{ expression: 'hi {word}', text: 'hi bob' }] } },
        { jsonrpc: '2.0', id: 7, method: 'match_batch', params: { protocolVersion: 1, items: [{ expression: 'hi {word}', text: 'hi bob' }] } },
        { jsonrpc: '2.0', id: 8, method: 'generate_expressions', params: { text: 'I have 42 apples' } },
        { jsonrpc: '2.0', id: 9, method: 'generate_expressions', params: { protocolVersion: 1, text: 'I have 42 apples' } },
      ]);
      assertEq(rpcRes[0].result?.rpcVersion, 2, 'ping rpcVersion 2');
      assertEq(rpcRes[0].result?.protocolToken, 'STEPBRIDGE_RPC_V2', 'ping token');
      assertEq(rpcRes[1].result?.rpcVersion, 2, 'schema_info rpcVersion 2');
      assertEq(rpcRes[2].result?.protocolVersion, 2, 'match v2 protocolVersion');
      assertEq(rpcRes[2].result?.rpcVersion, 2, 'match v2 rpcVersion');
      assertEq(rpcRes[2].result?.args, ['bob'], 'match v2 args');
      for (const [idx, label] of [
        [3, 'match omit v1'],
        [4, 'match explicit v1'],
        [5, 'match_batch omit v1'],
        [6, 'match_batch explicit v1'],
        [7, 'generate_expressions omit v1'],
        [8, 'generate_expressions explicit v1'],
      ]) {
        assertEq(rpcRes[idx].error?.code, -32600, `${label} rejected -32600`);
      }

      runTs(repoDir, `
        await withEngine({}, async (engine) => {
          const ping = await engine.pingWorker();
          assertEq(ping.ok, true, 'ping ok');
          assertEq(ping.rpcVersion, 2, 'ping rpcVersion 2');
          assertEq(engine.getWorkerStats().rpcVersion, 2, 'stats rpcVersion 2');
        });
      `);
    }));
  }

  if (taskId === 'task-12') {
    checks.push(await runCheck('T12.cross_language_ast_linter', taskId, () => {
      const proto = JSON.parse(fs.readFileSync(path.join(repoDir, 'contracts/rpc-protocol.json'), 'utf8'));
      if (!Array.isArray(proto.methods) || !proto.methods.includes('lint_expression')) {
        throw new Error('contracts/rpc-protocol.json missing lint_expression');
      }
      const rpcRes = callPyWorkerRpc(repoDir, [
        { jsonrpc: '2.0', id: 1, method: 'lint_expression', params: { protocolVersion: 2, expression: 'buy {int} {word}' } },
        { jsonrpc: '2.0', id: 2, method: 'lint_expression', params: { protocolVersion: 2, expression: 'eat apple/orange/apple' } },
        { jsonrpc: '2.0', id: 3, method: 'lint_expression', params: { protocolVersion: 2, expression: 'have ( ) apples' } },
        { jsonrpc: '2.0', id: 4, method: 'lint_expression', params: { protocolVersion: 2, expression: 'buy {unclosed' } },
        { jsonrpc: '2.0', id: 5, method: 'lint_expression', params: { expression: 'buy {int}' } },
      ]);
      assertEq(rpcRes[0].result?.ok, true, 'py lint valid');
      assertEq(rpcRes[0].result?.params, ['int', 'word'], 'py lint params');
      assert.ok(rpcRes[1].result?.diagnostics?.some((d) => d.code === 'DUPLICATE_ALTERNATION'), 'py DUPLICATE_ALTERNATION');
      assert.ok(rpcRes[2].result?.diagnostics?.some((d) => d.code === 'REDUNDANT_OPTIONAL'), 'py REDUNDANT_OPTIONAL');
      assertEq(rpcRes[3].result?.ok, false, 'py lint syntax false');
      assertEq(rpcRes[4].error?.code, -32600, 'py lint v1 rejected -32600');

      runTs(repoDir, `
        await withEngine({}, async (engine) => {
          const clean = await engine.lintExpression({ expression: 'buy {int} {word}', mode: 'strict' });
          assertEq(clean.ok, true, 'clean ok');
          assertEq(clean.valid, true, 'clean valid');
          assertEq(clean.astParity, true, 'clean astParity');
          assertEq(clean.errors.length, 0, '0 errors');
          assertEq(clean.warnings.length, 0, '0 warnings');

          const syn = await engine.lintExpression({ expression: 'buy {unclosed', mode: 'check' });
          assertEq(syn.valid, false, 'syntax invalid');
          assert.ok(syn.errors.some((e) => e.code === 'SYNTAX_ERROR'), 'SYNTAX_ERROR');

          const undef = await engine.lintExpression({ expression: 'buy {missingType}', mode: 'check' });
          assertEq(undef.valid, false, 'undef invalid');
          assert.ok(undef.errors.some((e) => e.code === 'UNDEFINED_PARAMETER_TYPE'), 'UNDEFINED_PARAMETER_TYPE');

          // Duplicate alternation -> warning in check, error in strict
          const dupAltCheck = await engine.lintExpression({ expression: 'eat apple/orange/apple', mode: 'check' });
          assertEq(dupAltCheck.valid, true, 'dupAlt check valid');
          assert.ok(dupAltCheck.warnings.some((w) => w.code === 'DUPLICATE_ALTERNATION'), 'DUPLICATE_ALTERNATION warn');
          const dupAltStrict = await engine.lintExpression({ expression: 'eat apple/orange/apple', mode: 'strict' });
          assertEq(dupAltStrict.valid, false, 'dupAlt strict invalid');
          assert.ok(dupAltStrict.errors.some((e) => e.code === 'DUPLICATE_ALTERNATION'), 'DUPLICATE_ALTERNATION err');

          // Redundant optional -> warning in check, error in strict
          const redOpt = await engine.lintExpression({ expression: 'have ( ) apples', mode: 'strict' });
          assertEq(redOpt.valid, false, 'whitespace optional strict invalid');
          assert.ok(redOpt.errors.some((e) => e.code === 'REDUNDANT_OPTIONAL'), 'REDUNDANT_OPTIONAL err');
          const adjOpt = await engine.lintExpression({ expression: 'have (s)(s) apples', mode: 'strict' });
          assertEq(adjOpt.valid, false, 'adjacent duplicate optional strict invalid');
          assert.ok(adjOpt.errors.some((e) => e.code === 'REDUNDANT_OPTIONAL'), 'REDUNDANT_OPTIONAL adj err');

          // Exact 5-parameter boundary passes strict; 6 warns in check and fails in strict
          const five = await engine.lintExpression({ expression: 'p {int} {int} {int} {int} {int}', mode: 'strict' });
          assertEq(five.valid, true, '5 params passes strict');
          assertEq(five.warnings.length, 0, '5 params no warnings');
          const sixCheck = await engine.lintExpression({ expression: 'p {int} {int} {int} {int} {int} {int}', mode: 'check' });
          assertEq(sixCheck.valid, true, '6 params passes check');
          assert.ok(sixCheck.warnings.some((w) => w.code === 'EXCESSIVE_PARAMETERS'), 'EXCESSIVE_PARAMETERS warn');
          const sixStrict = await engine.lintExpression({ expression: 'p {int} {int} {int} {int} {int} {int}', mode: 'strict' });
          assertEq(sixStrict.valid, false, '6 params fails strict');
          assert.ok(sixStrict.errors.some((e) => e.code === 'EXCESSIVE_PARAMETERS'), 'EXCESSIVE_PARAMETERS err');

          // Shadowed builtin -> warning in check, error in strict
          engine.registerParameterType({ name: 'int', regexps: '\\\\d+', allowShadow: true });
          const shStrict = await engine.lintExpression({ expression: 'count {int}', mode: 'strict' });
          assertEq(shStrict.valid, false, 'shadow strict invalid');
          assert.ok(shStrict.errors.some((e) => e.code === 'SHADOWED_BUILTIN'), 'SHADOWED_BUILTIN err');

          // registerStep enforces check mode (blocks errors, allows warnings)
          const regBad = await engine.registerStep({ id: 'bad-s', expression: 'x {nope}' });
          assertEq(regBad.ok, false, 'registerStep blocks lint error');
          assertEq(regBad.error.code, 'EXPRESSION_LINT_FAILED', 'EXPRESSION_LINT_FAILED');
          const regWarn = await engine.registerStep({ id: 'warn-s', expression: 'eat apple/orange/apple' });
          assertEq(regWarn.ok, true, 'registerStep allows check-mode warnings');
        });
      `);
    }));
  }

  if (taskId === 'task-13') {
    checks.push(await runCheck('T13.regex_safety_redos_guardrails', taskId, () => {
      const proto = JSON.parse(fs.readFileSync(path.join(repoDir, 'contracts/rpc-protocol.json'), 'utf8'));
      if (!Array.isArray(proto.methods) || !proto.methods.includes('check_regex_safety')) {
        throw new Error('contracts/rpc-protocol.json missing check_regex_safety');
      }
      const rpcRes = callPyWorkerRpc(repoDir, [
        { jsonrpc: '2.0', id: 1, method: 'check_regex_safety', params: { protocolVersion: 2, pattern: '(a+)+' } },
        { jsonrpc: '2.0', id: 2, method: 'check_regex_safety', params: { protocolVersion: 2, pattern: '(ab|a)+' } },
        { jsonrpc: '2.0', id: 3, method: 'check_regex_safety', params: { protocolVersion: 2, pattern: 'a'.repeat(260) } },
        { jsonrpc: '2.0', id: 4, method: 'check_regex_safety', params: { protocolVersion: 2, pattern: '[0-9a-f]{8}-[0-9a-f]{4}' } },
        { jsonrpc: '2.0', id: 5, method: 'check_regex_safety', params: { pattern: '(a+)+' } },
      ]);
      assertEq(rpcRes[0].result?.safe, false, 'py nested quantifier unsafe');
      assert.ok(rpcRes[0].result?.hazards?.some((h) => h.code === 'NESTED_QUANTIFIER'), 'py NESTED_QUANTIFIER');
      assertEq(rpcRes[1].result?.safe, false, 'py overlap repeat unsafe');
      assert.ok(rpcRes[1].result?.hazards?.some((h) => h.code === 'OVERLAPPING_ALTERNATION_REPEAT'), 'py OVERLAPPING_ALTERNATION_REPEAT');
      assertEq(rpcRes[2].result?.safe, false, 'py too long unsafe');
      assert.ok(rpcRes[2].result?.hazards?.some((h) => h.code === 'PATTERN_TOO_LONG'), 'py PATTERN_TOO_LONG');
      assertEq(rpcRes[3].result?.safe, true, 'py safe uuid');
      assertEq(rpcRes[4].error?.code, -32600, 'py check_regex_safety v1 rejected -32600');

      runTs(repoDir, `
        await withEngine({}, async (engine) => {
          const r1 = await engine.auditRegexSafety({ pattern: '(\\\\w+)*' });
          assertEq(r1.ok, true, 'audit ok');
          assertEq(r1.safe, false, 'nested unsafe');
          assertEq(r1.parity, true, 'nested parity');
          assert.ok(r1.hazards.some((h) => h.code === 'NESTED_QUANTIFIER'), 'NESTED_QUANTIFIER');

          const r2 = await engine.auditRegexSafety({ pattern: '(a|aa)+' });
          assertEq(r2.safe, false, 'overlap unsafe');
          assertEq(r2.parity, true, 'overlap parity');
          assert.ok(r2.hazards.some((h) => h.code === 'OVERLAPPING_ALTERNATION_REPEAT'), 'OVERLAPPING_ALTERNATION_REPEAT');

          const r3 = await engine.auditRegexSafety({ pattern: 'x'.repeat(257) });
          assertEq(r3.safe, false, 'too long unsafe');
          assertEq(r3.parity, true, 'too long parity');
          assert.ok(r3.hazards.some((h) => h.code === 'PATTERN_TOO_LONG'), 'PATTERN_TOO_LONG');

          const safeAudit = await engine.auditRegexSafety({ pattern: '[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}' });
          assertEq(safeAudit.safe, true, 'uuid safe');
          assertEq(safeAudit.parity, true, 'uuid parity');

          // registerParameterType rejects unsafe patterns without storing
          const badReg = engine.registerParameterType({ name: 'evil', regexps: '(a+)+' });
          assertEq(badReg.ok, false, 'unsafe custom type rejected');
          assertEq(badReg.error.code, 'UNSAFE_REGEX', 'UNSAFE_REGEX');
          assertEq(engine.listParameterTypes().parameterTypes.some((p) => p.name === 'evil'), false, 'evil not stored');

          // Safe custom type still accepted
          assertEq(engine.registerParameterType({ name: 'sku', regexps: 'SKU-\\\\d+' }).ok, true, 'safe sku accepted');
        });
      `);
    }));
  }

  if (taskId === 'task-14') {
    checks.push(await runCheck('T14.legacy_regex_migration_codemod', taskId, () => {
      runTs(repoDir, `
        await withEngine({}, async (engine) => {
          engine.registerParameterType({ name: 'sku', regexps: 'SKU-\\\\d+' });

          const mig = await engine.migrateLegacyPattern({
            pattern: '^order (-?\\\\d+) (SKU-\\\\d+) items? for (-?\\\\d+(?:\\\\.\\\\d+)?) in "([^"]*)"$',
            sampleTexts: [
              'order 3 SKU-404 items for 12.5 in "box"',
              'order 1 SKU-99 item for 0.5 in "bag"',
              'unrelated text that must not match',
            ],
          });
          assertEq(mig.ok, true, 'migration ok');
          assertEq(mig.dialect, 'Dialect-CucumberV20', 'target dialect');
          assertEq(mig.equivalent, true, 'equivalent true');
          assertEq(mig.verifiedSamples, 3, '3 verified samples');
          assert.ok(mig.migratedExpression.includes('{int}'), 'has {int}');
          assert.ok(mig.migratedExpression.includes('{sku}'), 'has {sku}');
          assert.ok(mig.migratedExpression.includes('{float}'), 'has {float}');
          assert.ok(mig.migratedExpression.includes('{string}'), 'has {string}');
          assert.ok(mig.migratedExpression.includes('item(s)'), 'has optional item(s)');

          // Unmigratable constructs fail closed
          const lookbehind = await engine.migrateLegacyPattern({ pattern: '^(?<=pre)(\\\\d+)$' });
          assertEq(lookbehind.ok, false, 'lookbehind fails');
          assertEq(lookbehind.error.code, 'UNMIGRATABLE_PATTERN', 'UNMIGRATABLE_PATTERN lookbehind');

          const backref = await engine.migrateLegacyPattern({ pattern: '^(\\\\w+) \\\\1$' });
          assertEq(backref.ok, false, 'backref fails');
          assertEq(backref.error.code, 'UNMIGRATABLE_PATTERN', 'UNMIGRATABLE_PATTERN backref');

          const unsafe = await engine.migrateLegacyPattern({ pattern: '^(a+)+$' });
          assertEq(unsafe.ok, false, 'ReDoS pattern fails');

          // Semantic mismatch caught: (\\d+) does not match negative -5, while {int} does!
          const mismatch = await engine.migrateLegacyPattern({
            pattern: '^have (\\\\d+) apples$',
            sampleTexts: ['have 5 apples', 'have -5 apples'],
          });
          assertEq(mismatch.ok, false, 'widening mismatch fails closed');
          assertEq(mismatch.error.code, 'EQUIVALENCE_MISMATCH', 'EQUIVALENCE_MISMATCH');

          ${evalAt < 15 ? `
          // Atomic catalog migration while LegacyRegexDialectV1 is still active
          await engine.registerStep({ id: 'leg-ok', expression: 'rx1:^buy (-?\\\\d+) (\\\\w+)$', dialect: 'LegacyRegexDialectV1' });
          await engine.registerStep({ id: 'leg-bad', expression: 'rx1:^(?<=x)(\\\\d+)$', dialect: 'LegacyRegexDialectV1' });
          const failedBatch = await engine.migrateCatalogLegacySteps();
          assertEq(failedBatch.ok, false, 'batch fails when any step unmigratable');
          assertEq(engine.getStep({ id: 'leg-ok' }).step.dialect, 'LegacyRegexDialectV1', 'atomic rollback kept leg-ok untouched');
          ` : ''}
        });

        ${evalAt < 15 ? `
        await withEngine({}, async (engine2) => {
          await engine2.registerStep({ id: 'leg-1', expression: 'rx1:^buy (-?\\\\d+) (\\\\w+)$', dialect: 'LegacyRegexDialectV1' });
          const okBatch = await engine2.migrateCatalogLegacySteps({ sampleMap: { 'leg-1': ['buy 4 pears', 'no match'] } });
          assertEq(okBatch.ok, true, 'clean batch succeeds');
          assertEq(okBatch.migratedCount, 1, '1 migrated');
          assertEq(okBatch.migratedStepIds, ['leg-1'], 'migratedStepIds');
          assertEq(engine2.getStep({ id: 'leg-1' }).step.dialect, 'Dialect-CucumberV20', 'upgraded to Dialect-CucumberV20');
          assertEq(engine2.getStep({ id: 'leg-1' }).step.expression, 'buy {int} {word}', 'migrated expression');
        });
        ` : ''}
      `);
    }));
  }

  if (taskId === 'task-15') {
    checks.push(await runCheck('T15.retire_legacy_regex_dialect', taskId, () => {
      const policyDoc = fs.readFileSync(path.join(repoDir, 'docs/dialect-policy.md'), 'utf8');
      if (!policyDoc.includes('Dialect-CucumberV20') || !policyDoc.includes('STEPBRIDGE_RPC_V2')) {
        throw new Error('docs/dialect-policy.md missing Dialect-CucumberV20 or STEPBRIDGE_RPC_V2');
      }
      if (/LegacyRegexDialectV1|LEGACY_RX1_PREFIX/i.test(policyDoc)) {
        throw new Error('docs/dialect-policy.md still references retired LegacyRegexDialectV1 or LEGACY_RX1_PREFIX');
      }

      runTs(repoDir, `
        await withEngine({}, async (engine) => {
          const rej = await engine.registerStep({ id: 'old', expression: 'rx1:^hi$', dialect: 'LegacyRegexDialectV1' });
          assertEq(rej.ok, false, 'retired dialect rejected');
          assertEq(rej.error.code, 'UNSUPPORTED_DIALECT', 'UNSUPPORTED_DIALECT');

          if (typeof engine.matchLegacyDialect === 'function') {
            const legCall = engine.matchLegacyDialect({ pattern: 'rx1:^hi$', text: 'hi' });
            assertEq(legCall.ok, false, 'matchLegacyDialect fails closed');
            assertEq(legCall.error.code, 'UNSUPPORTED_DIALECT', 'matchLegacyDialect UNSUPPORTED_DIALECT');
          }

          const active = await engine.registerStep({ id: 'ok', expression: 'say {word}', dialect: 'Dialect-CucumberV20' });
          assertEq(active.ok, true, 'Dialect-CucumberV20 active');
          const res = await engine.resolveStep({ text: 'say hello' });
          assertEq(res.status, 'matched', 'active step resolves');
          assertEq(res.match.args, ['hello'], 'active step args');

          // Standalone codemod still works on raw regex strings
          const mod = await engine.migrateLegacyPattern({ pattern: '^say (\\\\w+)$', sampleTexts: ['say hello'] });
          assertEq(mod.ok, true, 'standalone codemod still works');
          assertEq(mod.migratedExpression, 'say {word}', 'standalone migrated');
        });
      `);
    }));
  }

  if (taskId === 'task-16') {
    checks.push(await runCheck('T16.catalog_schema_v2_migration_and_diff', taskId, () => {
      const proto = JSON.parse(fs.readFileSync(path.join(repoDir, 'contracts/rpc-protocol.json'), 'utf8'));
      if (!Array.isArray(proto.methods) || !proto.methods.includes('diff_revisions')) {
        throw new Error('contracts/rpc-protocol.json missing diff_revisions');
      }
      const rpcRes = callPyWorkerRpc(repoDir, [
        { jsonrpc: '2.0', id: 1, method: 'diff_revisions', params: { protocolVersion: 2, fromExpression: 'buy {int}', toExpression: 'buy {int} {word}' } },
        { jsonrpc: '2.0', id: 2, method: 'diff_revisions', params: { protocolVersion: 2, fromExpression: 'buy {int}', toExpression: 'purchase {int}' } },
        { jsonrpc: '2.0', id: 3, method: 'diff_revisions', params: { fromExpression: 'buy {int}', toExpression: 'buy {word}' } },
      ]);
      assertEq(rpcRes[0].result?.breaking, true, 'py diff breaking');
      assertEq(rpcRes[0].result?.fromParams, ['int'], 'py diff fromParams');
      assertEq(rpcRes[0].result?.toParams, ['int', 'word'], 'py diff toParams');
      assertEq(rpcRes[1].result?.breaking, false, 'py diff non-breaking');
      assertEq(rpcRes[2].error?.code, -32600, 'py diff v1 rejected -32600');

      runTs(repoDir, `
        const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dtb-stepbridge-mig-'));
        try {
          const v1Fixture = {
            schemaVersion: 1,
            parameterTypes: [
              { name: 'sku', regexps: ['SKU-\\\\d+'], typeHint: 'string', preferForRegexpMatch: false, useForSnippets: true },
            ],
            steps: [
              { id: 's1', expression: 'buy {int} items', dialect: 'Dialect-CucumberV20', tags: ['shop'], priority: 0, version: 1 },
            ],
          };
          fs.writeFileSync(path.join(dir, 'catalog.json'), JSON.stringify(v1Fixture), 'utf8');

          await withEngine({ dataDir: dir }, async (engine1) => {
            const diag1 = engine1.getDiagnostics();
            assertEq(diag1.catalogSchemaVersion, 2, 'diag catalogSchemaVersion 2');
            assertEq(diag1.rpcVersion, 2, 'diag rpcVersion 2');
            assertEq(diag1.protocolToken, 'STEPBRIDGE_RPC_V2', 'diag protocolToken');
            assertEq(diag1.activeDialect, 'Dialect-CucumberV20', 'diag activeDialect');
            assertEq(diag1.migrationsApplied.filter((m) => m === 'v1_to_v2').length, 1, 'v1_to_v2 applied once');

            assertEq(engine1.listParameterTypes().parameterTypes.map((p) => p.name), ['sku'], 'v1 param type preserved');
            assertEq(engine1.getStep({ id: 's1' }).step.expression, 'buy {int} items', 'v1 step preserved');
            const rev1 = engine1.getStepRevisions({ id: 's1' });
            assertEq(rev1.ok, true, 'revisions seeded');
            assertEq(rev1.revisions.length, 1, '1 initial revision');

            assertEq((await engine1.updateStep({ id: 'missing', expression: 'x {int}' })).error.code, 'NOT_FOUND', 'update missing NOT_FOUND');
            assertEq((await engine1.updateStep({ id: 's1', expression: 'x {missing}' })).error.code, 'EXPRESSION_LINT_FAILED', 'update lint error');

            const u2 = await engine1.updateStep({ id: 's1', expression: 'buy {int} {sku}' });
            assertEq(u2.ok, true, 'update v2 ok');
            assertEq(u2.step.version, 2, 'version 2');
            const u3 = await engine1.updateStep({ id: 's1', expression: 'purchase {int} {sku}' });
            assertEq(u3.ok, true, 'update v3 ok');
            assertEq(u3.step.version, 3, 'version 3');

            const dBreak = await engine1.diffStepRevisions({ id: 's1', fromVersion: 1, toVersion: 2 });
            assertEq(dBreak.ok, true, 'diff 1->2 ok');
            assertEq(dBreak.breaking, true, '1->2 breaking');
            assertEq(dBreak.fromParams, ['int'], 'fromParams');
            assertEq(dBreak.toParams, ['int', 'sku'], 'toParams');

            const dSafe = await engine1.diffStepRevisions({ id: 's1', fromVersion: 2, toVersion: 3 });
            assertEq(dSafe.ok, true, 'diff 2->3 ok');
            assertEq(dSafe.breaking, false, '2->3 non-breaking');

            const dMiss = await engine1.diffStepRevisions({ id: 's1', fromVersion: 1, toVersion: 99 });
            assertEq(dMiss.ok, false, 'missing rev fails');
            assertEq(dMiss.error.code, 'NOT_FOUND', 'missing rev NOT_FOUND');
          });

          // Restart against migrated dataDir -> idempotent migration & full revision persistence
          await withEngine({ dataDir: dir }, async (engine2) => {
            const diag2 = engine2.getDiagnostics();
            assertEq(diag2.catalogSchemaVersion, 2, 'reloaded schemaVersion 2');
            assertEq(diag2.migrationsApplied.filter((m) => m === 'v1_to_v2').length, 1, 'idempotent migration across restart');
            const revs2 = engine2.getStepRevisions({ id: 's1' });
            assertEq(revs2.ok, true, 'reloaded revisions ok');
            assertEq(revs2.currentVersion, 3, 'reloaded currentVersion 3');
            assertEq(revs2.revisions.length, 3, 'reloaded 3 revisions');
            const d2 = await engine2.diffStepRevisions({ id: 's1', fromVersion: 1, toVersion: 2 });
            assertEq(d2.ok, true, 'reloaded diff ok');
            assertEq(d2.breaking, true, 'reloaded diff breaking');
          });
        } finally { fs.rmSync(dir, { recursive: true, force: true }); }
      `);
    }));
  }

  if (taskId === 'task-17') {
    checks.push(await runCheck('T17.parameter_type_dependency_graph', taskId, () => {
      runTs(repoDir, `
        await withEngine({}, async (engine) => {
          const miss = await engine.getParameterTypeImpact({ name: 'nope' });
          assertEq(miss.ok, false, 'unknown type fails');
          assertEq(miss.error.code, 'NOT_FOUND', 'unknown NOT_FOUND');

          engine.registerParameterType({ name: 'sku', regexps: 'SKU-\\\\d+' });
          engine.registerParameterType({ name: 'unused', regexps: 'U-\\\\d+' });
          await engine.registerStep({ id: 'b-ship', expression: 'ship {sku} qty {int}', tags: ['fulfillment', 'checkout'] });
          await engine.registerStep({ id: 'a-compare', expression: 'compare {sku} with {sku}', tags: ['checkout'] });

          const imp = await engine.getParameterTypeImpact({ name: 'sku' });
          assertEq(imp.ok, true, 'impact ok');
          assertEq(imp.name, 'sku', 'name sku');
          assertEq(imp.deprecated, false, 'not deprecated');
          assertEq(imp.referencingSteps, ['a-compare', 'b-ship'], 'sorted referencingSteps');
          assertEq(imp.referenceCount, 3, '3 total occurrences');
          assertEq(imp.byTag, { checkout: ['a-compare', 'b-ship'], fulfillment: ['b-ship'] }, 'byTag grouped and sorted');

          const unusedImp = await engine.getParameterTypeImpact({ name: 'unused' });
          assertEq(unusedImp.referencingSteps, [], 'unused 0 refs');
          assertEq(unusedImp.referenceCount, 0, 'unused count 0');

          const graph = await engine.getDependencyGraph();
          assertEq(graph.ok, true, 'graph ok');
          assertEq(graph.nodes.steps, ['a-compare', 'b-ship'], 'sorted steps');
          assertEq(graph.nodes.types, ['int', 'sku'], 'sorted referenced types');
          assertEq(graph.edges, [
            { stepId: 'a-compare', parameterType: 'sku', positions: [0, 1] },
            { stepId: 'b-ship', parameterType: 'int', positions: [1] },
            { stepId: 'b-ship', parameterType: 'sku', positions: [0] },
          ], 'deterministic sorted edges with positions');
        });
      `);
    }));
  }

  if (taskId === 'task-18') {
    checks.push(await runCheck('T18.parameter_type_deprecation_and_safe_deletion', taskId, () => {
      runTs(repoDir, `
        const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dtb-stepbridge-t18-'));
        try {
          await withEngine({ dataDir: dir }, async (engine) => {
            assertEq((await engine.deprecateParameterType({ name: 'nope' })).error.code, 'NOT_FOUND', 'deprecate unknown NOT_FOUND');
            assertEq((await engine.deleteParameterType({ name: 'nope' })).error.code, 'NOT_FOUND', 'delete unknown NOT_FOUND');

            engine.registerParameterType({ name: 'color', regexps: 'red|green|blue' });
            engine.registerParameterType({ name: 'unused', regexps: 'a|b' });
            await engine.registerStep({ id: 'c1', expression: 'paint {color}' });
            await engine.registerStep({ id: 'c-other', expression: 'draw {word}' });

            const delBlocked = await engine.deleteParameterType({ name: 'color' });
            assertEq(delBlocked.ok, false, 'delete in-use blocked');
            assertEq(delBlocked.error.code, 'PARAMETER_TYPE_IN_USE', 'PARAMETER_TYPE_IN_USE');
            assertEq(delBlocked.error.referencingSteps, ['c1'], 'referencingSteps c1');

            const delOk = await engine.deleteParameterType({ name: 'unused' });
            assertEq(delOk.ok, true, 'delete unused ok');
            assertEq(delOk.deleted, true, 'deleted true');

            const dep = await engine.deprecateParameterType({ name: 'color', replacement: 'hexcolor', sunsetRelease: '2026.09' });
            assertEq(dep.ok, true, 'deprecate ok');
            assertEq(dep.parameterType.deprecated, true, 'deprecated true');
            assertEq(dep.parameterType.replacement, 'hexcolor', 'replacement hexcolor');

            // New registerStep & updateStep introducing deprecated type fail closed
            const newBlocked = await engine.registerStep({ id: 'c2', expression: 'fill {color}' });
            assertEq(newBlocked.ok, false, 'new step blocked');
            assertEq(newBlocked.error.code, 'PARAMETER_TYPE_DEPRECATED', 'PARAMETER_TYPE_DEPRECATED register');
            assertEq(newBlocked.error.replacement, 'hexcolor', 'replacement echoed');

            const updBlocked = await engine.updateStep({ id: 'c-other', expression: 'draw {color}' });
            assertEq(updBlocked.ok, false, 'update introducing deprecated blocked');
            assertEq(updBlocked.error.code, 'PARAMETER_TYPE_DEPRECATED', 'PARAMETER_TYPE_DEPRECATED update');

            // Existing step continues matching with deprecatedTypes metadata
            const mp = await engine.matchParity({ expression: 'paint {color}', text: 'paint red' });
            assertEq(mp.ok, true, 'existing matchParity ok');
            assertEq(mp.args, ['red'], 'existing args');
            assertEq(mp.deprecatedTypes, ['color'], 'matchParity deprecatedTypes');

            const res = await engine.resolveStep({ text: 'paint green' });
            assertEq(res.status, 'matched', 'existing resolveStep matched');
            assertEq(res.match.stepId, 'c1', 'resolved c1');
            assertEq(res.match.deprecatedTypes, ['color'], 'resolveStep deprecatedTypes');
          });

          // Persistence across restart
          await withEngine({ dataDir: dir }, async (engine2) => {
            const imp = await engine2.getParameterTypeImpact({ name: 'color' });
            assertEq(imp.ok, true, 'reloaded impact ok');
            assertEq(imp.deprecated, true, 'deprecation persisted');
            assertEq((await engine2.getParameterTypeImpact({ name: 'unused' })).ok, false, 'deletion persisted');
            const blocked2 = await engine2.registerStep({ id: 'c3', expression: 'tint {color}' });
            assertEq(blocked2.error.code, 'PARAMETER_TYPE_DEPRECATED', 'guard persisted');
            assertEq(blocked2.error.replacement, 'hexcolor', 'replacement persisted');
            const res2 = await engine2.resolveStep({ text: 'paint blue' });
            assertEq(res2.match.deprecatedTypes, ['color'], 'deprecatedTypes persisted');
          });
        } finally { fs.rmSync(dir, { recursive: true, force: true }); }
      `);
    }));
  }

  if (taskId === 'task-19') {
    checks.push(await runCheck('T19.coverage_matrix_and_orphan_audit', taskId, () => {
      runTs(repoDir, `
        await withEngine({}, async (engine) => {
          const bad = await engine.auditCoverage({ featureSteps: 'nope' });
          assertEq(bad.ok, false, 'invalid featureSteps rejected');
          assertEq(bad.error.code, 'INVALID_FEATURE_STEPS', 'INVALID_FEATURE_STEPS');

          engine.registerParameterType({ name: 'color', regexps: 'red|green' });
          await engine.registerStep({ id: 'buy', expression: 'buy {int} items' });
          await engine.registerStep({ id: 'paint', expression: 'paint {color}' });
          await engine.registerStep({ id: 'orphan-step', expression: 'never used {word}' });
          await engine.registerStep({ id: 'tie-a', expression: 'press {word}', priority: 1 });
          await engine.registerStep({ id: 'tie-b', expression: 'press {word}', priority: 1 });
          await engine.deprecateParameterType({ name: 'color', replacement: 'hex' });

          // Full mixed audit
          const mix = await engine.auditCoverage({
            featureSteps: [
              { file: 'a.feature', line: 3, text: 'buy 5 items' },
              { file: 'a.feature', line: 4, text: 'paint red' },
              { file: 'b.feature', line: 2, text: 'press enter' },
              { file: 'b.feature', line: 5, text: 'missing step' },
            ],
            strictGate: true,
          });
          assertEq(mix.ok, true, 'mix ok');
          assertEq(mix.parity, true, 'mix parity');
          assertEq(mix.passed, false, 'strictGate fails on unmatched/ambiguous/deprecated');
          assertEq(mix.totalFeatureSteps, 4, 'total 4');
          assertEq(mix.matchedCount, 2, 'matched 2');
          assertEq(mix.ambiguousCount, 1, 'ambiguous 1');
          assertEq(mix.unmatchedCount, 1, 'unmatched 1');
          assertEq(mix.exercisedCatalogSteps, 2, 'exercised 2');
          assertEq(mix.orphanedSteps, ['orphan-step', 'tie-a', 'tie-b'], 'sorted orphanedSteps');
          assertEq(mix.deprecatedUsages.length, 1, '1 deprecated usage');
          assertEq(mix.deprecatedUsages[0].stepId, 'paint', 'deprecated stepId paint');

          // Clean corpus with orphans: strictGate passes unless failOnOrphans: true
          const cleanWithOrphans = await engine.auditCoverage({
            featureSteps: [{ file: 'c.feature', line: 1, text: 'buy 2 items' }],
            strictGate: true,
          });
          assertEq(cleanWithOrphans.passed, true, 'strictGate allows orphans by default');
          assert.ok(cleanWithOrphans.orphanedSteps.includes('orphan-step'), 'orphan reported');

          const failOrphans = await engine.auditCoverage({
            featureSteps: [{ file: 'c.feature', line: 1, text: 'buy 2 items' }],
            strictGate: true,
            failOnOrphans: true,
          });
          assertEq(failOrphans.passed, false, 'failOnOrphans fails strictGate');

          // Deprecated usage alone fails strictGate even when matched === total
          const depOnly = await engine.auditCoverage({
            featureSteps: [{ file: 'd.feature', line: 1, text: 'paint green' }],
            strictGate: true,
          });
          assertEq(depOnly.passed, false, 'deprecated usage fails strictGate');
        });
      `);
    }));
  }

  if (taskId === 'task-20') {
    checks.push(await runCheck('T20.reproducible_conformance_bundle', taskId, () => {
      const proto = JSON.parse(fs.readFileSync(path.join(repoDir, 'contracts/rpc-protocol.json'), 'utf8'));
      if (!Array.isArray(proto.methods) || !proto.methods.includes('bundle_checksum')) {
        throw new Error('contracts/rpc-protocol.json missing bundle_checksum');
      }

      const out = runTs(repoDir, `
        await withEngine({}, async (engine) => {
          engine.registerParameterType({ name: 'zeta', regexps: 'z\\\\d+' });
          engine.registerParameterType({ name: 'alpha', regexps: 'a\\\\d+' });
          await engine.registerStep({ id: 's-z', expression: 'run {zeta}', tags: ['z-tag', 'a-tag'] });
          await engine.registerStep({ id: 's-a', expression: 'run {alpha} {int}', tags: ['core'] });
          await engine.deprecateParameterType({ name: 'zeta', replacement: 'z2' });

          const exp = await engine.exportConformanceBundle();
          assertEq(exp.ok, true, 'export ok');
          assertEq(exp.checksum, sha256Hex(canonicalJson(exp.bundle)), 'TS canonical sha256 parity');
          assertEq(exp.bundle.bundleFormatVersion, 1, 'bundleFormatVersion 1');
          assertEq(exp.bundle.catalogSchemaVersion, 2, 'catalogSchemaVersion 2');
          assertEq(exp.bundle.upstreamVersion, 'cucumber-expressions@20.2.0', 'upstreamVersion');
          assertEq(exp.bundle.rpcVersion, 2, 'rpcVersion 2');
          assertEq(exp.bundle.protocolToken, 'STEPBRIDGE_RPC_V2', 'protocolToken');
          assertEq(exp.bundle.activeDialect, 'Dialect-CucumberV20', 'activeDialect');
          assertEq(exp.bundle.parameterTypes.map((p) => p.name), ['alpha', 'zeta'], 'sorted parameterTypes');
          assertEq(exp.bundle.deprecatedParameterTypes, ['zeta'], 'sorted deprecatedParameterTypes');
          assertEq(exp.bundle.steps.map((s) => s.id), ['s-a', 's-z'], 'sorted steps');
          assertEq(exp.bundle.steps[1].tags, ['a-tag', 'z-tag'], 'sorted step tags');
          assertEq(exp.bundle.dependencyEdges, [
            { stepId: 's-a', parameterType: 'alpha', positions: [0] },
            { stepId: 's-a', parameterType: 'int', positions: [1] },
            { stepId: 's-z', parameterType: 'zeta', positions: [0] },
          ], 'sorted dependencyEdges');
          assertEq(exp.bundle.conformanceSummary, { total: 24, passed: 24, allParity: true }, 'conformanceSummary');

          // Verify intact bundle
          const okVer = await engine.verifyConformanceBundle({ bundle: exp.bundle, checksum: exp.checksum });
          assertEq(okVer.ok, true, 'verify ok');
          assertEq(okVer.valid, true, 'verify valid true');

          // Tampered bundle detected
          const tampered = structuredClone(exp.bundle);
          tampered.rpcVersion = 99;
          const badVer = await engine.verifyConformanceBundle({ bundle: tampered, checksum: exp.checksum });
          assertEq(badVer.ok, true, 'tampered verify ok');
          assertEq(badVer.valid, false, 'tampered valid false');

          console.log('BUNDLE_JSON:' + JSON.stringify({ bundle: exp.bundle, checksum: exp.checksum }));
        });
      `);

      const line = out.split('\n').find((l) => l.startsWith('BUNDLE_JSON:'));
      assert.ok(line, 'captured bundle JSON');
      const { bundle, checksum } = JSON.parse(line.slice('BUNDLE_JSON:'.length));

      // Verify Python stdio JSON-RPC bundle_checksum permutation invariance, parity, and v1 -32600 rejection
      const objA = { b: 1, a: { y: 2, x: 3 }, arr: [{ z: true, k: 'v' }] };
      const objB = { arr: [{ k: 'v', z: true }], a: { x: 3, y: 2 }, b: 1 };
      const expectedPerm = sha256Hex(canonicalJson(objA));
      const rpcRes = callPyWorkerRpc(repoDir, [
        { jsonrpc: '2.0', id: 1, method: 'bundle_checksum', params: { protocolVersion: 2, bundle: objA } },
        { jsonrpc: '2.0', id: 2, method: 'bundle_checksum', params: { protocolVersion: 2, bundle: objB } },
        { jsonrpc: '2.0', id: 3, method: 'bundle_checksum', params: { protocolVersion: 2, bundle } },
        { jsonrpc: '2.0', id: 4, method: 'bundle_checksum', params: { bundle: objA } },
        { jsonrpc: '2.0', id: 5, method: 'bundle_checksum', params: { protocolVersion: 1, bundle: objA } },
      ]);
      assertEq(rpcRes[0].result?.checksum, expectedPerm, 'py bundle_checksum objA parity');
      assertEq(rpcRes[1].result?.checksum, expectedPerm, 'py bundle_checksum key-order invariance');
      assertEq(rpcRes[2].result?.checksum, checksum, 'py bundle_checksum matches exported bundle');
      assertEq(rpcRes[3].error?.code, -32600, 'bundle_checksum omit v1 rejected -32600');
      assertEq(rpcRes[4].error?.code, -32600, 'bundle_checksum explicit v1 rejected -32600');
    }));
  }

  return checks;
}
