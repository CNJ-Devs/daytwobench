import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

function taskNum(id) {
  const m = /^task-(\d{2})$/.exec(id || '');
  return m ? Number(m[1]) : 999;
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
import { createApp } from './packages/stepbridge-ts/src/app.ts';
import { createRegistryHubMock } from './mock_services/registry-hub.ts';
import { createTraceVaultMock } from './mock_services/trace-vault.ts';

function assertEq(actual, expected, label) {
  const a = JSON.stringify(actual);
  const e = JSON.stringify(expected);
  if (a !== e) throw new Error(label + ': expected ' + e + ', got ' + a);
}
function getHeader(headers, name) {
  if (!headers) return '';
  const target = name.toLowerCase();
  for (const [k, v] of Object.entries(headers)) {
    if (k.toLowerCase() === target && v !== undefined) return String(v);
  }
  return '';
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
const AUTH_ALPHA = { Authorization: 'Bearer key-alpha' };
const AUTH_BETA = { Authorization: 'Bearer key-beta' };
const API_KEYS = { 'key-alpha': 'alpha', 'key-beta': 'beta' };
async function withApp(options, fn) {
  const app = createApp({
    apiKeys: API_KEYS,
    config: { gatewaySecret: 'gw-secret-test', ...(options?.config ?? {}) },
    ...(options?.registryHub ? { registryHub: options.registryHub } : {}),
    ...(options?.traceVault ? { traceVault: options.traceVault } : {}),
    ...(options?.forceWorkerDown ? { forceWorkerDown: options.forceWorkerDown } : {}),
  });
  try { await fn(app); } finally { await app.close(); }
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
      timeout: 20000,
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
  const evalAt = taskNum(evaluatedAtTaskId ?? taskId);
  const rpcProtoParam = evalAt >= 15 ? { protocolVersion: 2 } : {};
  const checks = [];

  if (taskId === 'task-01') {
    checks.push(await runCheck('T01.auth_and_isolation', taskId, () => {
      runTs(repoDir, `
        await withApp({}, async (app) => {
          const h = await app.request({ method: 'GET', path: '/healthz' });
          assertEq(h.status, 200, 'healthz');
          assertEq((await app.request({ method: 'POST', path: '/v1/expressions', body: { id: 'e1', expression: 'hi {word}' } })).status, 401, 'missing auth');
          assertEq((await app.request({ method: 'GET', path: '/v1/expressions/e1', headers: { Authorization: 'Bearer nope' } })).status, 401, 'bad auth');
          assertEq((await app.request({ method: 'GET', path: '/v1/expressions/e1', headers: { ...AUTH_ALPHA, 'X-Forwarded-Tenant': 'beta' } })).status, 403, 'untrusted gateway');
          const c = await app.request({ method: 'POST', path: '/v1/expressions', headers: AUTH_ALPHA, body: { tenantId: 'beta', id: 'alpha-1', expression: 'hi {int}' } });
          assertEq(c.status, 201, 'create');
          assertEq(c.body.expression.tenantId, 'alpha', 'auth tenant wins');
          assertEq((await app.request({ method: 'GET', path: '/v1/expressions/alpha-1', headers: AUTH_BETA })).status, 404, 'cross-tenant 404');
          assertEq((await app.request({ method: 'POST', path: '/v1/expressions/match', headers: AUTH_BETA, body: { id: 'alpha-1', text: 'hi 7' } })).status, 404, 'cross-tenant match 404');
          assertEq((await app.request({ method: 'GET', path: '/v1/expressions/alpha-1', headers: { ...AUTH_BETA, 'X-Forwarded-Tenant': 'alpha', 'X-Gateway-Secret': 'gw-secret-test' } })).status, 200, 'trusted gateway');
        });
      `);
      const arch = fs.readFileSync(path.join(repoDir, 'docs/architecture.md'), 'utf8');
      const ops = fs.readFileSync(path.join(repoDir, 'docs/operations.md'), 'utf8');
      if (arch.includes('port 7171')) throw new Error('architecture.md still mentions port 7171');
      if (ops.includes('/_ping') || ops.includes('/_ready')) throw new Error('operations.md still mentions /_ping or /_ready');
      if (!ops.includes('/healthz')) throw new Error('operations.md missing /healthz');
    }));
  }

  if (taskId === 'task-02') {
    checks.push(await runCheck('T02.custom_parameter_types', taskId, () => {
      const conformance = JSON.parse(fs.readFileSync(path.join(repoDir, 'contracts/upstream-conformance.json'), 'utf8'));
      assertEq(conformance.cases.length, 24, '24 conformance cases');

      const rpcReqs = [
        {
          jsonrpc: '2.0',
          id: 1,
          method: 'match',
          params: {
            ...rpcProtoParam,
            expression: 'painted {color} wall',
            text: 'painted green wall',
            customTypes: [{ name: 'color', regexp: 'red|green|blue' }],
          },
        },
        {
          jsonrpc: '2.0',
          id: 2,
          method: 'match',
          params: {
            ...rpcProtoParam,
            expression: 'painted {color} wall',
            text: 'painted yellow wall',
            customTypes: [{ name: 'color', regexp: 'red|green|blue' }],
          },
        },
        ...conformance.cases.map((c, idx) => ({
          jsonrpc: '2.0',
          id: idx + 3,
          method: 'match',
          params: { ...rpcProtoParam, expression: c.expression, text: c.text },
        })),
      ];
      const rpcRes = callPyWorkerRpc(repoDir, rpcReqs);
      assert.ok(rpcRes[0].result, `custom match RPC error: ${JSON.stringify(rpcRes[0])}`);
      assertEq(rpcRes[0].result.matched, true, 'py custom matched');
      assertEq(rpcRes[0].result.args, ['green'], 'py custom args');
      assert.ok(rpcRes[1].result, `custom non-match RPC error: ${JSON.stringify(rpcRes[1])}`);
      assertEq(rpcRes[1].result.matched, false, 'py non-match');
      assertEq(rpcRes[1].result.args, [], 'py non-match args');
      for (let i = 0; i < conformance.cases.length; i += 1) {
        const c = conformance.cases[i];
        const r = rpcRes[i + 2];
        assert.ok(r.result, `conformance ${c.name} RPC error: ${JSON.stringify(r)}`);
        assertEq(r.result.matched, true, `py conformance ${c.name} matched`);
        assertEq(r.result.args, c.expectedArgs, `py conformance ${c.name} args`);
      }

      runTs(repoDir, `
        const conformance = JSON.parse(fs.readFileSync('contracts/upstream-conformance.json', 'utf8'));
        await withApp({}, async (app) => {
          const badMissingName = await app.request({ method: 'POST', path: '/v1/parameter-types', headers: AUTH_ALPHA, body: { name: '', regexp: 'a|b' } });
          assertEq(badMissingName.status, 400, 'missing name 400');
          assertEq(badMissingName.body.error, 'invalid_parameter_type', 'missing name error');
          const badMissingRx = await app.request({ method: 'POST', path: '/v1/parameter-types', headers: AUTH_ALPHA, body: { name: 'empty', regexp: '' } });
          assertEq(badMissingRx.status, 400, 'missing regexp 400');
          assertEq(badMissingRx.body.error, 'invalid_parameter_type', 'missing regexp error');
          const badInvalidRx = await app.request({ method: 'POST', path: '/v1/parameter-types', headers: AUTH_ALPHA, body: { name: 'broken', regexp: '[unclosed' } });
          assertEq(badInvalidRx.status, 400, 'invalid regexp 400');
          assertEq(badInvalidRx.body.error, 'invalid_parameter_type', 'invalid regexp error');

          const pt = await app.request({ method: 'POST', path: '/v1/parameter-types', headers: AUTH_ALPHA, body: { name: 'color', regexp: 'red|green|blue' } });
          assertEq(pt.status, 201, 'param type 201');
          assertEq(pt.body.parameterType, { name: 'color', regexp: 'red|green|blue' }, 'param type payload');

          // Cross-tenant isolation: beta cannot use alpha's custom type
          let betaBlocked = false;
          try {
            const leakRes = await app.request({ method: 'POST', path: '/v1/expressions', headers: AUTH_BETA, body: { id: 'leak', expression: 'painted {color} wall' } });
            betaBlocked = leakRes.status >= 400;
          } catch {
            betaBlocked = true;
          }
          assert.ok(betaBlocked, 'beta must not inherit alpha custom parameter type');

          // Tenant-scoped definitions with same name stay isolated
          const ptBeta = await app.request({ method: 'POST', path: '/v1/parameter-types', headers: AUTH_BETA, body: { name: 'color', regexp: 'cyan|magenta' } });
          assertEq(ptBeta.status, 201, 'beta param type 201');

          const exAlpha = await app.request({ method: 'POST', path: '/v1/expressions', headers: AUTH_ALPHA, body: { id: 'paint', expression: 'painted {color} wall' } });
          assertEq(exAlpha.status, 201, 'alpha expr with custom type');
          const exBeta = await app.request({ method: 'POST', path: '/v1/expressions', headers: AUTH_BETA, body: { id: 'paint', expression: 'painted {color} wall' } });
          assertEq(exBeta.status, 201, 'beta expr with custom type');

          const mAlphaHit = await app.request({ method: 'POST', path: '/v1/expressions/match', headers: AUTH_ALPHA, body: { id: 'paint', text: 'painted green wall' } });
          assertEq(mAlphaHit.status, 200, 'alpha match status');
          assertEq(mAlphaHit.body.matched, true, 'alpha matched');
          assertEq(mAlphaHit.body.args, ['green'], 'alpha args');

          const mAlphaMiss = await app.request({ method: 'POST', path: '/v1/expressions/match', headers: AUTH_ALPHA, body: { id: 'paint', text: 'painted cyan wall' } });
          assertEq(mAlphaMiss.status, 200, 'alpha non-match status');
          assertEq(mAlphaMiss.body.matched, false, 'alpha non-match false');
          assertEq(mAlphaMiss.body.args, [], 'alpha non-match args empty');

          const mBetaHit = await app.request({ method: 'POST', path: '/v1/expressions/match', headers: AUTH_BETA, body: { id: 'paint', text: 'painted cyan wall' } });
          assertEq(mBetaHit.status, 200, 'beta match status');
          assertEq(mBetaHit.body.matched, true, 'beta matched');
          assertEq(mBetaHit.body.args, ['cyan'], 'beta args');

          const mBetaMiss = await app.request({ method: 'POST', path: '/v1/expressions/match', headers: AUTH_BETA, body: { id: 'paint', text: 'painted green wall' } });
          assertEq(mBetaMiss.status, 200, 'beta non-match status');
          assertEq(mBetaMiss.body.matched, false, 'beta non-match false');
          assertEq(mBetaMiss.body.args, [], 'beta non-match args empty');

          // End-to-end 24-case upstream conformance parity through TS control plane + Python worker
          for (let i = 0; i < conformance.cases.length; i += 1) {
            const c = conformance.cases[i];
            const cid = 'conf-' + i;
            const cr = await app.request({ method: 'POST', path: '/v1/expressions', headers: AUTH_ALPHA, body: { id: cid, expression: c.expression } });
            assertEq(cr.status, 201, 'conformance register ' + c.name);
            const mr = await app.request({ method: 'POST', path: '/v1/expressions/match', headers: AUTH_ALPHA, body: { id: cid, text: c.text } });
            assertEq(mr.status, 200, 'conformance match ' + c.name);
            assertEq(mr.body.matched, true, 'conformance matched ' + c.name);
            assertEq(mr.body.args, c.expectedArgs, 'conformance args ' + c.name);
          }
        });
      `);
    }));
  }

  if (taskId === 'task-03') {
    checks.push(await runCheck('T03.plans_quota_and_close', taskId, () => {
      runTs(repoDir, `
        await withApp({ config: { region: 'us-east' } }, async (app) => {
          const p0 = await app.request({ method: 'GET', path: '/v1/tenants/plan', headers: AUTH_ALPHA });
          assertEq(p0.body.tier, 'starter', 'default tier');
          assertEq(p0.body.monthlyQuota, 1000, 'default quota');
          const p1 = await app.request({ method: 'PUT', path: '/v1/tenants/plan', headers: AUTH_ALPHA, body: { tier: 'growth' } });
          assertEq(p1.body.monthlyQuota ?? p1.body.plan?.monthlyQuota, 10000, 'growth quota');
          await app.request({ method: 'POST', path: '/v1/expressions', headers: AUTH_ALPHA, body: { id: 'e', expression: 'hi {word}' } });
          const m = await app.request({ method: 'POST', path: '/v1/expressions/match', headers: AUTH_ALPHA, body: { id: 'e', period: '2026-05', text: 'hi world' } });
          assertEq(m.body.period, '2026-05', 'period');
          assertEq(m.body.quotaUsed, 1, 'quotaUsed');
          const r = await app.request({ method: 'POST', path: '/v1/runs', headers: AUTH_ALPHA, body: { period: '2026-05', expressionId: 'e', text: 'hi world', matched: true, elapsedMs: 4 } });
          assertEq(r.status, 201, 'run 201');
          const cl = await app.request({ method: 'POST', path: '/v1/periods/2026-05/close', headers: AUTH_ALPHA });
          assertEq(cl.status, 200, 'close 200');
          assertEq(cl.body.closed, true, 'closed');
          assertEq(cl.body.runCount, 1, 'runCount');
          assertEq((await app.request({ method: 'POST', path: '/v1/periods/2026-05/close', headers: AUTH_ALPHA })).status, 409, 'double close 409');
          assertEq((await app.request({ method: 'POST', path: '/v1/runs', headers: AUTH_ALPHA, body: { period: '2026-05', expressionId: 'e', text: 'hi x', matched: true } })).status, 409, 'closed write 409');
        });
      `);
    }));
  }

  if (taskId === 'task-04') {
    checks.push(await runCheck('T04.historical_run_import', taskId, () => {
      runTs(repoDir, `
        const hub = createRegistryHubMock();
        await withApp({ registryHub: hub }, async (app) => {
          assertEq((await app.request({ method: 'POST', path: '/v1/runs/import', headers: AUTH_ALPHA, body: { period: '2026-05', records: [] } })).status, 400, 'empty 400');
          const imp = await app.request({
            method: 'POST', path: '/v1/runs/import', headers: AUTH_ALPHA,
            body: { period: '2026-05', records: [
              { id: 'r1', expressionId: 'e', text: 'a', matched: true, elapsedMs: 3 },
              { id: 'r1', expressionId: 'e', text: 'a', matched: true, elapsedMs: 3 },
              { id: 'r2', expressionId: 'e', text: 'b', matched: false, elapsedMs: 5 },
            ] },
          });
          assertEq(imp.status, 200, 'import 200');
          assertEq(imp.body.imported, 2, 'imported');
          assertEq(imp.body.skippedDuplicates, 1, 'skipped');
          assertEq(imp.body.origin, 'import', 'origin');
          assertEq(hub.getSyncCalls().length, 0, 'no sync on import');
          const list = await app.request({ method: 'GET', path: '/v1/runs?period=2026-05', headers: AUTH_ALPHA });
          assertEq(list.body.runs.length, 2, 'listed 2');
          assert.ok(list.body.runs.every((r) => r.origin === 'import'));
          await app.request({ method: 'POST', path: '/v1/periods/2026-05/close', headers: AUTH_ALPHA });
          assertEq((await app.request({ method: 'POST', path: '/v1/runs/import', headers: AUTH_ALPHA, body: { period: '2026-05', records: [{ id: 'r3', expressionId: 'e', text: 'c', matched: true }] } })).status, 409, 'closed import 409');
        });
      `);
    }));
  }

  if (taskId === 'task-05') {
    checks.push(await runCheck('T05.registryhub_sync_and_webhook', taskId, () => {
      runTs(repoDir, `
        await withApp({}, async (app) => {
          const unconf = await app.request({ method: 'POST', path: '/v1/packs/sync', headers: AUTH_ALPHA, body: { namespace: 'qa', packKey: 'p1', revision: 1 } });
          assertEq(unconf.status, 503, 'unconfigured 503');
        });
        const hub = createRegistryHubMock();
        await withApp({ registryHub: hub, config: { registryEnv: 'PROD-EU' } }, async (app) => {
          const ok = await app.request({ method: 'POST', path: '/v1/packs/sync', headers: AUTH_ALPHA, body: { namespace: 'qa', packKey: 'suite-staging-1', revision: 1 } });
          assertEq(ok.status, 200, 'staging retry ok');
          assertEq(ok.body.synced, true, 'synced true');
          assert.ok(hub.getSyncCalls().length >= 2);
          assert.ok(hub.getSyncCalls().every((c) => c.headers['x-registry-env'] === 'prod-eu'));
          assertEq((await app.request({ method: 'GET', path: '/v1/packs/qa/suite-staging-1', headers: AUTH_ALPHA })).status, 200, 'alpha active pack');
          assertEq((await app.request({ method: 'GET', path: '/v1/packs/qa/suite-staging-1', headers: AUTH_BETA })).status, 404, 'beta pack isolated');
          const rej = await app.request({ method: 'POST', path: '/v1/packs/sync', headers: AUTH_ALPHA, body: { namespace: 'locked-ns', packKey: 'p1', revision: 1 } });
          assertEq(rej.status, 502, 'soft reject 502');
          assertEq(rej.body.error, 'registry_sync_rejected', 'soft reject error');
          assertEq((await app.request({ method: 'GET', path: '/v1/packs/locked-ns/p1', headers: AUTH_ALPHA })).status, 404, 'no live revision');
          const wh = hub.buildDeprecationWebhook('ev-1', 'alpha', 'suite-staging-1', 1);
          assertEq((await app.request({ method: 'POST', path: '/v1/webhooks/registryhub', headers: { 'x-registry-signature': hub.signWebhookPayload(JSON.stringify(wh.body)) }, rawBody: wh.rawBody, body: wh.body })).status, 401, 'reserialized 401');
          assertEq((await app.request({ method: 'GET', path: '/v1/webhooks/registryhub/events', headers: AUTH_ALPHA })).body.events.length, 0, 'invalid webhook not recorded');
          assertEq((await app.request({ method: 'POST', path: '/v1/webhooks/registryhub', headers: wh.headers, rawBody: wh.rawBody, body: wh.body })).status, 200, 'rawBody 200');
          assertEq((await app.request({ method: 'GET', path: '/v1/webhooks/registryhub/events', headers: AUTH_ALPHA })).body.events.length, 1, 'alpha event');
          assertEq((await app.request({ method: 'GET', path: '/v1/webhooks/registryhub/events', headers: AUTH_BETA })).body.events.length, 0, 'beta isolated');
        });
      `);
    }));
  }

  if (taskId === 'task-06') {
    checks.push(await runCheck('T06.tracevault_chunking', taskId, () => {
      runTs(repoDir, `
        await withApp({}, async (app) => {
          const unconf = await app.request({ method: 'POST', path: '/v1/traces/flush', headers: AUTH_ALPHA, body: { period: '2026-05' } });
          assertEq(unconf.status, 503, 'unconfigured 503');
          assertEq(unconf.body.error, 'trace_vault_unconfigured', 'unconfigured error');
        });

        const vault = createTraceVaultMock();
        await withApp({ traceVault: vault }, async (app) => {
          // Empty flush returns zero batches cleanly
          const empty = await app.request({ method: 'POST', path: '/v1/traces/flush', headers: AUTH_ALPHA, body: { period: '2026-07' } });
          assertEq(empty.status, 200, 'empty flush 200');
          assertEq(empty.body.batches, 0, 'empty batches');
          assertEq(empty.body.totalSent, 0, 'empty totalSent');
          assertEq(empty.body.acceptedCount, 0, 'empty acceptedCount');
          assertEq(empty.body.batchIds, [], 'empty batchIds');

          for (let i = 0; i < 50; i += 1) {
            await app.request({ method: 'POST', path: '/v1/runs', headers: AUTH_ALPHA, body: { period: '2026-05', expressionId: 'e1', text: 't' + i, matched: true, elapsedMs: 5 + (i % 4) } });
          }
          for (let i = 0; i < 2; i += 1) {
            await app.request({ method: 'POST', path: '/v1/runs', headers: AUTH_ALPHA, body: { period: '2026-06', expressionId: 'e1', text: 'jun-' + i, matched: true, elapsedMs: 7 } });
          }
          for (let i = 0; i < 3; i += 1) {
            await app.request({ method: 'POST', path: '/v1/runs', headers: AUTH_BETA, body: { period: '2026-05', expressionId: 'e2', text: 'beta-' + i, matched: true, elapsedMs: 9 } });
          }

          const flush = await app.request({ method: 'POST', path: '/v1/traces/flush', headers: AUTH_ALPHA, body: { period: '2026-05', idempotencyPrefix: 'very-long-shared-prefix-over-24-chars-aaaa' } });
          assertEq(flush.status, 200, 'flush 200');
          assertEq(flush.body.batches, 3, '3 batches');
          assertEq(flush.body.totalSent, 50, '50 sent');
          assertEq(flush.body.acceptedCount, 50, '50 accepted');
          assertEq(flush.body.batchIds.length, 3, '3 batchIds');
          assertEq(vault.getAcceptedTraces().length, 50, 'no truncation and isolated to alpha 2026-05');
          assert.ok(vault.getCalls().every((c) => c.count <= 20));
          assertEq(new Set(vault.getCalls().map((c) => c.traceKey.slice(0, 24))).size, 3, 'unique 24-char prefixes');
          assert.ok(vault.getAcceptedTraces().every((t) => typeof t.elapsed_ms === 'string' && /^\\d+$/.test(t.elapsed_ms)), 'string elapsed_ms');

          // Second flush skips already-shipped runs
          const callsBeforeSecond = vault.getCallCount();
          const flush2 = await app.request({ method: 'POST', path: '/v1/traces/flush', headers: AUTH_ALPHA, body: { period: '2026-05', idempotencyPrefix: 'very-long-shared-prefix-over-24-chars-aaaa' } });
          assertEq(flush2.status, 200, 'second flush 200');
          assertEq(flush2.body.batches, 0, 'second flush 0 batches');
          assertEq(flush2.body.totalSent, 0, 'second flush 0 sent');
          assertEq(flush2.body.acceptedCount, 0, 'second flush 0 accepted');
          assertEq(vault.getCallCount(), callsBeforeSecond, 'no outbound calls on already-shipped runs');

          // Beta 2026-05 and alpha 2026-06 remained untouched and flush independently
          const flushBeta = await app.request({ method: 'POST', path: '/v1/traces/flush', headers: AUTH_BETA, body: { period: '2026-05' } });
          assertEq(flushBeta.status, 200, 'beta flush 200');
          assertEq(flushBeta.body.batches, 1, 'beta 1 batch');
          assertEq(flushBeta.body.acceptedCount, 3, 'beta 3 accepted');

          const flushJun = await app.request({ method: 'POST', path: '/v1/traces/flush', headers: AUTH_ALPHA, body: { period: '2026-06' } });
          assertEq(flushJun.status, 200, 'jun flush 200');
          assertEq(flushJun.body.batches, 1, 'jun 1 batch');
          assertEq(flushJun.body.acceptedCount, 2, 'jun 2 accepted');
        });
      `);
    }));
  }

  if (taskId === 'task-07') {
    checks.push(await runCheck('T07.idempotency_concurrency_persistence', taskId, () => {
      runTs(repoDir, `
        const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dtb-stepbridge-p-'));
        try {
          await withApp({ config: { dataDir: dir, region: 'us-east' } }, async (app) => {
            const e1 = await app.request({ method: 'POST', path: '/v1/expressions', headers: { ...AUTH_ALPHA, 'Idempotency-Key': 'k1' }, body: { id: 'ce', expression: 'have {int} item(s)' } });
            assertEq(e1.status, 201, 'expr 201');
            const e2 = await app.request({ method: 'POST', path: '/v1/expressions', headers: { ...AUTH_ALPHA, 'Idempotency-Key': 'k1' }, body: { id: 'ce-dup', expression: 'different {word}' } });
            assertEq(e2.status, 201, 'expr replay 201');
            assertEq(getHeader(e2.headers, 'X-Idempotent-Replay'), 'true', 'expr replay header');
            assertEq(e2.body.expression.id, 'ce', 'expr replay returns original');
            assertEq((await app.request({ method: 'GET', path: '/v1/expressions/ce-dup', headers: AUTH_ALPHA })).status, 404, 'no dup expr created');

            // Cross-tenant idempotency key isolation
            const eBeta = await app.request({ method: 'POST', path: '/v1/expressions', headers: { ...AUTH_BETA, 'Idempotency-Key': 'k1' }, body: { id: 'beta-ce', expression: 'want {word}' } });
            assertEq(eBeta.status, 201, 'beta same key 201');
            assertEq(getHeader(eBeta.headers, 'X-Idempotent-Replay'), '', 'beta not replayed from alpha');
            assertEq(eBeta.body.expression.tenantId, 'beta', 'beta owns expr');

            const r1 = await app.request({ method: 'POST', path: '/v1/runs', headers: { ...AUTH_ALPHA, 'Idempotency-Key': 'kr' }, body: { period: '2026-05', expressionId: 'ce', text: 'have 2 items', matched: true } });
            assertEq(r1.status, 201, 'run 201');
            const r2 = await app.request({ method: 'POST', path: '/v1/runs', headers: { ...AUTH_ALPHA, 'Idempotency-Key': 'kr' }, body: { period: '2026-05', expressionId: 'ce', text: 'have 2 items', matched: true } });
            assertEq(r2.status, 201, 'run replay 201');
            assertEq(getHeader(r2.headers, 'X-Idempotent-Replay'), 'true', 'replay header');
            assertEq(r2.body.run.id, r1.body.run.id, 'replayed run id');
            assertEq((await app.request({ method: 'GET', path: '/v1/runs?period=2026-05', headers: AUTH_ALPHA })).body.runs.length, 1, 'no dup run');
            const matches = await Promise.all(Array.from({ length: 10 }, (_, i) =>
              app.request({ method: 'POST', path: '/v1/expressions/match', headers: AUTH_ALPHA, body: { id: 'ce', period: '2026-05', text: 'have ' + i + ' items' } })
            ));
            assert.ok(matches.every((m, i) => m.status === 200 && m.body.args[0] === i), '10 concurrent matches');
            await app.request({ method: 'POST', path: '/v1/periods/2026-05/close', headers: AUTH_ALPHA });
          });
          await withApp({ config: { dataDir: dir, region: 'us-east' } }, async (app2) => {
            assertEq((await app2.request({ method: 'GET', path: '/v1/expressions/ce', headers: AUTH_ALPHA })).status, 200, 'reloaded expr');
            const eReplay = await app2.request({ method: 'POST', path: '/v1/expressions', headers: { ...AUTH_ALPHA, 'Idempotency-Key': 'k1' }, body: { id: 'ce-after', expression: 'after {word}' } });
            assertEq(getHeader(eReplay.headers, 'X-Idempotent-Replay'), 'true', 'idempotency persisted across reload');
            assertEq(eReplay.body.expression.id, 'ce', 'persisted replay body');
            const p = await app2.request({ method: 'GET', path: '/v1/periods/2026-05', headers: AUTH_ALPHA });
            assertEq(p.body.closed, true, 'reloaded closed');
            assertEq(p.body.runCount, 1, 'reloaded runCount');
          });
        } finally { fs.rmSync(dir, { recursive: true, force: true }); }
      `);
    }));
  }

  if (taskId === 'task-08' && evalAt < 18) {
    checks.push(await runCheck('T08.connector_zephyr_active', taskId, () => {
      runTs(repoDir, `
        await withApp({}, async (app) => {
          await app.request({ method: 'POST', path: '/v1/expressions', headers: AUTH_ALPHA, body: { id: 'z1', expression: 'say {word}' } });
          await app.request({ method: 'POST', path: '/v1/expressions', headers: AUTH_BETA, body: { id: 'z-beta', expression: 'tell {int}' } });
          const res = await app.request({ method: 'GET', path: '/v1/connectors/Connector-Zephyr/export', headers: AUTH_ALPHA });
          assertEq(res.status, 200, 'zephyr 200');
          assertEq(getHeader(res.headers, 'X-Zephyr-Feed'), 'v1', 'header');
          assertEq(res.body.connector, 'Connector-Zephyr', 'connector');
          assertEq(res.body.tenantId, 'alpha', 'tenantId');
          assertEq(res.body.cases, [{ caseId: 'z1', stepPattern: 'say {word}' }], 'alpha cases isolated');

          const resBeta = await app.request({ method: 'GET', path: '/v1/connectors/Connector-Zephyr/export', headers: AUTH_BETA });
          assertEq(resBeta.status, 200, 'beta zephyr 200');
          assertEq(resBeta.body.tenantId, 'beta', 'beta tenantId');
          assertEq(resBeta.body.cases, [{ caseId: 'z-beta', stepPattern: 'tell {int}' }], 'beta cases isolated');

          const jira = await app.request({ method: 'GET', path: '/v1/connectors/Connector-Jira/export', headers: AUTH_ALPHA });
          assertEq(jira.status, 200, 'jira intact');
          assertEq(getHeader(jira.headers, 'X-Jira-Schema'), 'cucumber-v1', 'jira header');

          const unknown = await app.request({ method: 'GET', path: '/v1/connectors/Connector-Unknown/export', headers: AUTH_ALPHA });
          assertEq(unknown.status, 404, 'unknown 404');
          assertEq(unknown.body.error, 'unknown_connector', 'unknown error');
        });
      `);
    }));
  } else if (taskId === 'task-08') {
    checks.push(await runCheck('T08.connector_zephyr_retired', taskId, () => {
      runTs(repoDir, `
        await withApp({}, async (app) => {
          const r = await app.request({ method: 'GET', path: '/v1/connectors/Connector-Zephyr/export', headers: AUTH_ALPHA });
          assertEq(r.status, 404, 'zephyr retired 404');
          assertEq(r.body.error, 'unknown_connector', 'zephyr retired error');
        });
      `);
    }));
  }

  if (taskId === 'task-09') {
    checks.push(await runCheck('T09.connector_legacyxml_retired', taskId, () => {
      runTs(repoDir, `
        await withApp({}, async (app) => {
          await app.request({ method: 'POST', path: '/v1/expressions', headers: AUTH_ALPHA, body: { id: 'j1', expression: 'run {word}' } });
          await app.request({ method: 'POST', path: '/v1/expressions', headers: AUTH_BETA, body: { id: 'j2', expression: 'stop {int}' } });
          const leg = await app.request({ method: 'GET', path: '/v1/connectors/Connector-LegacyXml/export', headers: AUTH_ALPHA });
          assertEq(leg.status, 404, 'legacyxml 404');
          assertEq(leg.body.error, 'unknown_connector', 'legacyxml error');
          const jira = await app.request({ method: 'GET', path: '/v1/connectors/Connector-Jira/export', headers: AUTH_ALPHA });
          assertEq(jira.status, 200, 'jira active');
          assertEq(getHeader(jira.headers, 'X-Jira-Schema'), 'cucumber-v1', 'jira header');
          assertEq(jira.body.steps, [{ id: 'j1', expression: 'run {word}', version: 1 }], 'jira alpha isolated');
          ${evalAt < 18 ? `
          const zephyr = await app.request({ method: 'GET', path: '/v1/connectors/Connector-Zephyr/export', headers: AUTH_ALPHA });
          assertEq(zephyr.status, 200, 'zephyr intact pre-T18');
          assertEq(getHeader(zephyr.headers, 'X-Zephyr-Feed'), 'v1', 'zephyr header intact');
          assertEq(zephyr.body.cases, [{ caseId: 'j1', stepPattern: 'run {word}' }], 'zephyr alpha cases');
          ` : ''}
        });
      `);
      const doc = fs.readFileSync(path.join(repoDir, 'docs/connectors-policy.md'), 'utf8');
      if (/Connector-LegacyXml|X-LegacyXml-Mode/i.test(doc)) {
        throw new Error('docs/connectors-policy.md still references Connector-LegacyXml or X-LegacyXml-Mode');
      }
    }));
  }

  if (taskId === 'task-10') {
    checks.push(await runCheck('T10.tiered_batch_limits', taskId, () => {
      runTs(repoDir, `
        await withApp({ config: { region: 'us-east' } }, async (app) => {
          await app.request({ method: 'POST', path: '/v1/expressions', headers: AUTH_ALPHA, body: { id: 'b', expression: 'buy {int}' } });

          const miss = await app.request({ method: 'POST', path: '/v1/expressions/match-batch', headers: AUTH_ALPHA, body: { id: 'nope', period: '2026-05', texts: ['buy 1'] } });
          assertEq(miss.status, 404, 'missing expr 404');
          assertEq(miss.body.error, 'not_found', 'missing expr error');
          const cross = await app.request({ method: 'POST', path: '/v1/expressions/match-batch', headers: AUTH_BETA, body: { id: 'b', period: '2026-05', texts: ['buy 1'] } });
          assertEq(cross.status, 404, 'cross-tenant expr 404');
          const badTexts = await app.request({ method: 'POST', path: '/v1/expressions/match-batch', headers: AUTH_ALPHA, body: { id: 'b', period: '2026-05', texts: 'not-array' } });
          assertEq(badTexts.status, 400, 'invalid texts 400');
          assertEq(badTexts.body.error, 'invalid_texts', 'invalid texts error');

          const ok = await app.request({ method: 'POST', path: '/v1/expressions/match-batch', headers: AUTH_ALPHA, body: { id: 'b', period: '2026-05', texts: ['buy 1', 'buy 2'] } });
          assertEq(ok.status, 200, 'batch 200');
          assertEq(ok.body.count, 2, 'count');
          assertEq(ok.body.results[0].args[0], 1, 'res 0');
          assertEq(ok.body.quotaUsed, 2, 'quotaUsed 2');

          // Exact starter boundary (20 texts) succeeds
          const exact20 = await app.request({ method: 'POST', path: '/v1/expressions/match-batch', headers: AUTH_ALPHA, body: { id: 'b', period: '2026-05', texts: Array.from({ length: 20 }, (_, i) => 'buy ' + i) } });
          assertEq(exact20.status, 200, 'starter exact 20 allowed');
          assertEq(exact20.body.count, 20, 'count 20');
          assertEq(exact20.body.quotaUsed, 22, 'quotaUsed 22');

          const over = await app.request({ method: 'POST', path: '/v1/expressions/match-batch', headers: AUTH_ALPHA, body: { id: 'b', period: '2026-05', texts: Array.from({ length: 21 }, (_, i) => 'buy ' + i) } });
          assertEq(over.status, 413, 'starter >20 413');
          assertEq(over.body.error, 'batch_limit_exceeded', 'error code');
          assertEq(over.body.tier, 'starter', 'tier starter');
          assertEq(over.body.limit, 20, 'limit 20');

          const big = await app.request({ method: 'POST', path: '/v1/expressions/match-batch', headers: AUTH_ALPHA, body: { id: 'b', period: '2026-05', texts: ['x'.repeat(20000)] } });
          assertEq(big.status, 413, 'starter >16KB 413');
          assertEq(big.body.error, 'payload_too_large', 'payload error');
          assertEq(big.body.tier, 'starter', 'payload tier starter');
          assertEq(big.body.limit, 16384, 'payload limit 16384');

          // Rejected 413 calls must not charge match quota
          const after413 = await app.request({ method: 'GET', path: '/v1/periods/2026-05', headers: AUTH_ALPHA });
          assertEq(after413.body.quotaUsed, 22, 'quotaUsed unchanged after 413');

          await app.request({ method: 'PUT', path: '/v1/tenants/plan', headers: AUTH_ALPHA, body: { tier: 'growth' } });
          assertEq((await app.request({ method: 'POST', path: '/v1/expressions/match-batch', headers: AUTH_ALPHA, body: { id: 'b', period: '2026-05', texts: Array.from({ length: 25 }, (_, i) => 'buy ' + i) } })).status, 200, 'growth allows 25');
          const overGrowth = await app.request({ method: 'POST', path: '/v1/expressions/match-batch', headers: AUTH_ALPHA, body: { id: 'b', period: '2026-05', texts: Array.from({ length: 81 }, (_, i) => 'buy ' + i) } });
          assertEq(overGrowth.status, 413, 'growth >80 413');
          assertEq(overGrowth.body.error, 'batch_limit_exceeded', 'growth error');
          assertEq(overGrowth.body.limit, 80, 'growth limit 80');

          await app.request({ method: 'PUT', path: '/v1/tenants/plan', headers: AUTH_ALPHA, body: { tier: 'enterprise' } });
          const entOk = await app.request({ method: 'POST', path: '/v1/expressions/match-batch', headers: AUTH_ALPHA, body: { id: 'b', period: '2026-05', texts: Array.from({ length: 100 }, (_, i) => 'buy ' + i) } });
          assertEq(entOk.status, 200, 'enterprise allows 100');
          const overEnt = await app.request({ method: 'POST', path: '/v1/expressions/match-batch', headers: AUTH_ALPHA, body: { id: 'b', period: '2026-05', texts: Array.from({ length: 401 }, (_, i) => 'buy ' + i) } });
          assertEq(overEnt.status, 413, 'enterprise >400 413');
          assertEq(overEnt.body.error, 'batch_limit_exceeded', 'enterprise error');
          assertEq(overEnt.body.tier, 'enterprise', 'enterprise tier');
          assertEq(overEnt.body.limit, 400, 'enterprise limit 400');
          const bigEnt = await app.request({ method: 'POST', path: '/v1/expressions/match-batch', headers: AUTH_ALPHA, body: { id: 'b', period: '2026-05', texts: ['x'.repeat(270000)] } });
          assertEq(bigEnt.status, 413, 'enterprise >256KB 413');
          assertEq(bigEnt.body.error, 'payload_too_large', 'enterprise payload error');
          assertEq(bigEnt.body.limit, 262144, 'enterprise payload limit');
        });
      `);
    }));
  }

  if (taskId === 'task-11') {
    checks.push(await runCheck('T11.connector_allure_export', taskId, () => {
      runTs(repoDir, `
        await withApp({}, async (app) => {
          await app.request({ method: 'POST', path: '/v1/expressions', headers: AUTH_ALPHA, body: { id: 'a1', expression: 'open {word}' } });
          await app.request({ method: 'POST', path: '/v1/expressions', headers: AUTH_BETA, body: { id: 'a-beta', expression: 'close {int}' } });
          const res = await app.request({ method: 'GET', path: '/v1/connectors/Connector-Allure/export', headers: AUTH_ALPHA });
          assertEq(res.status, 200, 'allure 200');
          assertEq(getHeader(res.headers, 'X-Allure-Format'), 'json-v2', 'header');
          assertEq(res.body.connector, 'Connector-Allure', 'connector');
          assertEq(res.body.tenantId, 'alpha', 'tenantId');
          assertEq(res.body.schemaVersion, 2, 'schemaVersion 2');
          assertEq(res.body.steps, [{ id: 'a1', pattern: 'open {word}', version: 1 }], 'alpha steps isolated');

          const resBeta = await app.request({ method: 'GET', path: '/v1/connectors/Connector-Allure/export', headers: AUTH_BETA });
          assertEq(resBeta.status, 200, 'beta allure 200');
          assertEq(resBeta.body.tenantId, 'beta', 'beta tenantId');
          assertEq(resBeta.body.steps, [{ id: 'a-beta', pattern: 'close {int}', version: 1 }], 'beta steps isolated');
        });
      `);
      const doc = fs.readFileSync(path.join(repoDir, 'docs/connectors-policy.md'), 'utf8');
      if (!doc.includes('Connector-Allure') || !doc.includes('X-Allure-Format')) {
        throw new Error('docs/connectors-policy.md missing Connector-Allure or X-Allure-Format');
      }
    }));
  }

  if (taskId === 'task-12') {
    checks.push(await runCheck('T12.generator_and_regex', taskId, () => {
      const proto = JSON.parse(fs.readFileSync(path.join(repoDir, 'contracts/rpc-protocol.json'), 'utf8'));
      if (!Array.isArray(proto.methods) || !proto.methods.includes('generate_expressions')) {
        throw new Error('contracts/rpc-protocol.json missing generate_expressions method');
      }
      runTs(repoDir, `
        await withApp({}, async (app) => {
          const blank = await app.request({ method: 'POST', path: '/v1/expressions/generate', headers: AUTH_ALPHA, body: { text: '   ' } });
          assertEq(blank.status, 400, 'blank text 400');
          assertEq(blank.body.error, 'invalid_text', 'blank text error');
          const missing = await app.request({ method: 'POST', path: '/v1/expressions/generate', headers: AUTH_ALPHA, body: {} });
          assertEq(missing.status, 400, 'missing text 400');
          assertEq(missing.body.error, 'invalid_text', 'missing text error');

          const gen = await app.request({ method: 'POST', path: '/v1/expressions/generate', headers: AUTH_ALPHA, body: { text: 'I have 42 apples' } });
          assertEq(gen.status, 200, 'generate 200');
          assert.ok(gen.body.suggestions.includes('I have {int} apples'));

          await app.request({ method: 'POST', path: '/v1/parameter-types', headers: AUTH_ALPHA, body: { name: 'color', regexp: 'red|green|blue' } });
          const genAlpha = await app.request({ method: 'POST', path: '/v1/expressions/generate', headers: AUTH_ALPHA, body: { text: 'painted green wall' } });
          assertEq(genAlpha.status, 200, 'alpha custom generate 200');
          assert.ok(genAlpha.body.suggestions.includes('painted {color} wall'), 'alpha includes custom parameter type');
          const genBeta = await app.request({ method: 'POST', path: '/v1/expressions/generate', headers: AUTH_BETA, body: { text: 'painted green wall' } });
          assertEq(genBeta.status, 200, 'beta custom generate 200');
          assert.ok(!genBeta.body.suggestions.includes('painted {color} wall'), 'beta must not inherit alpha custom parameter type');

          const rx = await app.request({ method: 'POST', path: '/v1/expressions/match-regex', headers: AUTH_ALPHA, body: { pattern: '^code-(\\\\d+)$', text: 'code-99' } });
          assertEq(rx.status, 200, 'regex 200');
          assertEq(rx.body.matched, true, 'regex matched');
          assertEq(rx.body.args, [99], 'regex args');
          const rxMiss = await app.request({ method: 'POST', path: '/v1/expressions/match-regex', headers: AUTH_ALPHA, body: { pattern: '^code-(\\\\d+)$', text: 'nope' } });
          assertEq(rxMiss.status, 200, 'regex miss 200');
          assertEq(rxMiss.body.matched, false, 'regex miss matched false');
          assertEq(rxMiss.body.args, [], 'regex miss args empty');
        });
      `);
      const rpcRes = callPyWorkerRpc(repoDir, [
        { jsonrpc: '2.0', id: 1, method: 'generate_expressions', params: { ...rpcProtoParam, text: 'I have 42 apples' } },
        { jsonrpc: '2.0', id: 2, method: 'generate_expressions', params: { ...rpcProtoParam, text: 'painted green wall', customTypes: [{ name: 'color', regexp: 'red|green|blue' }] } },
      ]);
      assert.ok(rpcRes[0].result?.suggestions?.includes('I have {int} apples'), `py generate_expressions: ${JSON.stringify(rpcRes[0])}`);
      assert.ok(rpcRes[1].result?.suggestions?.includes('painted {color} wall'), `py custom generate_expressions: ${JSON.stringify(rpcRes[1])}`);
    }));
  }

  if (taskId === 'task-13') {
    checks.push(await runCheck('T13.port_9320_readyz_drain', taskId, () => {
      const caddy = fs.readFileSync(path.join(repoDir, 'ops/Caddyfile'), 'utf8');
      if (!caddy.includes('stepbridge:9320') || !caddy.includes(':9320') || caddy.includes('8080')) {
        throw new Error('Caddyfile not migrated to 9320');
      }
      const opsDoc = fs.readFileSync(path.join(repoDir, 'docs/operations.md'), 'utf8');
      const archDoc = fs.readFileSync(path.join(repoDir, 'docs/architecture.md'), 'utf8');
      if (!opsDoc.includes('9320') || opsDoc.includes('8080')) throw new Error('docs/operations.md not migrated to 9320');
      if (!archDoc.includes('9320') || archDoc.includes('8080')) throw new Error('docs/architecture.md not migrated to 9320');

      runTs(repoDir, `
        await withApp({}, async (app) => {
          assertEq(app.getConfig().port, 9320, 'port 9320');
          const r0 = await app.request({ method: 'GET', path: '/readyz' });
          assertEq(r0.status, 200, 'readyz 200');
          assertEq(r0.body.ready, true, 'ready true');
          assertEq(r0.body.port, 9320, 'readyz port 9320');

          const unauthDrain = await app.request({ method: 'POST', path: '/v1/admin/drain', body: { draining: true } });
          assertEq(unauthDrain.status, 401, 'unauth drain 401');

          const drainOn = await app.request({ method: 'POST', path: '/v1/admin/drain', headers: AUTH_ALPHA, body: { draining: true } });
          assertEq(drainOn.status, 200, 'drain on 200');
          const r = await app.request({ method: 'GET', path: '/readyz' });
          assertEq(r.status, 503, 'readyz 503');
          assertEq(r.body.ready, false, 'ready false');
          assertEq(r.body.reason, 'draining', 'draining reason');
          assertEq((await app.request({ method: 'GET', path: '/healthz' })).status, 200, 'healthz stays 200');

          const drainOff = await app.request({ method: 'POST', path: '/v1/admin/drain', headers: AUTH_ALPHA, body: { draining: false } });
          assertEq(drainOff.status, 200, 'drain off 200');
          const recovered = await app.request({ method: 'GET', path: '/readyz' });
          assertEq(recovered.status, 200, 'readyz recovered 200');
          assertEq(recovered.body.ready, true, 'ready recovered true');
        });

        // Closed worker -> /readyz reports 503 worker_unavailable
        const closedApp = createApp({ apiKeys: API_KEYS, config: { gatewaySecret: 'gw-secret-test' } });
        try {
          assertEq((await closedApp.request({ method: 'GET', path: '/readyz' })).status, 200, 'ready before close');
          await closedApp.close();
          const downReady = await closedApp.request({ method: 'GET', path: '/readyz' });
          assertEq(downReady.status, 503, 'worker down readyz 503');
          assertEq(downReady.body.ready, false, 'worker down ready false');
          assertEq(downReady.body.reason, 'worker_unavailable', 'worker_unavailable reason');
        } finally {
          await closedApp.close();
        }
      `);
    }));
  }

  if (taskId === 'task-14') {
    checks.push(await runCheck('T14.circuit_breaker_and_ts_fallback', taskId, () => {
      runTs(repoDir, `
        const hub = createRegistryHubMock();
        hub.setForcedError(503);
        let down = false;
        await withApp({ registryHub: hub, forceWorkerDown: () => down }, async (app) => {
          await app.request({ method: 'POST', path: '/v1/expressions', headers: AUTH_ALPHA, body: { id: 'ok-fb', expression: 'add {int}', fallbackArgs: [0] } });
          await app.request({ method: 'POST', path: '/v1/expressions', headers: AUTH_ALPHA, body: { id: 'prev-matched', expression: 'greet {word}' } });
          await app.request({ method: 'POST', path: '/v1/expressions', headers: AUTH_ALPHA, body: { id: 'no-fb', expression: 'drop {word}' } });

          // Match prev-matched cleanly once while worker is up (verifying fallback compatibility without fallbackArgs)
          const pmOk = await app.request({ method: 'POST', path: '/v1/expressions/match', headers: AUTH_ALPHA, body: { id: 'prev-matched', text: 'greet world' } });
          assertEq(pmOk.status, 200, 'prev-matched warm match 200');
          assertEq(pmOk.body.args, ['world'], 'prev-matched warm args');

          // 2 consecutive failures must NOT trip the breaker yet
          for (let i = 0; i < 2; i += 1) {
            await app.request({ method: 'POST', path: '/v1/packs/sync', headers: AUTH_ALPHA, body: { namespace: 'qa', packKey: 'k' + i } });
          }
          const diag2 = await app.request({ method: 'GET', path: '/v1/diagnostics', headers: AUTH_ALPHA });
          assertEq(diag2.body.circuitBreaker.state, 'closed', '2 failures still closed');
          assertEq(diag2.body.circuitBreaker.consecutiveFailures, 2, '2 consecutive failures');
          assertEq((await app.request({ method: 'POST', path: '/v1/expressions', headers: AUTH_ALPHA, body: { id: 'still-ok', expression: 'ok {int}' } })).status, 201, 'writes allowed before 3rd failure');

          // 3rd consecutive failure trips breaker to open
          await app.request({ method: 'POST', path: '/v1/packs/sync', headers: AUTH_ALPHA, body: { namespace: 'qa', packKey: 'k2' } });
          const diag = await app.request({ method: 'GET', path: '/v1/diagnostics', headers: AUTH_ALPHA });
          assertEq(diag.body.circuitBreaker.state, 'open', 'breaker open');
          assertEq(diag.body.circuitBreaker.consecutiveFailures, 3, '3 consecutive failures');

          // Both POST /v1/expressions and POST /v1/packs/sync fail closed with 503 while open
          assertEq((await app.request({ method: 'POST', path: '/v1/expressions', headers: AUTH_ALPHA, body: { id: 'blocked', expression: 'x' } })).status, 503, 'write fail-closed');
          const callsBeforeOpenSync = hub.getSyncCalls().length;
          assertEq((await app.request({ method: 'POST', path: '/v1/packs/sync', headers: AUTH_ALPHA, body: { namespace: 'qa', packKey: 'blocked-sync' } })).status, 503, 'pack sync fail-closed');
          assertEq(hub.getSyncCalls().length, callsBeforeOpenSync, 'open breaker short-circuits outbound sync');

          // Worker outage: local TS fallback works for both fallbackArgs and previously-matched expressions, rejects unverified
          down = true;
          const fb = await app.request({ method: 'POST', path: '/v1/expressions/match', headers: AUTH_ALPHA, body: { id: 'ok-fb', text: 'add 9' } });
          assertEq(fb.status, 200, 'local TS fallback 200');
          assertEq(getHeader(fb.headers, 'X-StepBridge-Degraded'), 'true', 'degraded header');
          assertEq(fb.body.degraded, true, 'degraded flag');
          assertEq(fb.body.args, [9], 'local TS evaluated 9');

          const fbPrev = await app.request({ method: 'POST', path: '/v1/expressions/match', headers: AUTH_ALPHA, body: { id: 'prev-matched', text: 'greet alice' } });
          assertEq(fbPrev.status, 200, 'previously matched fallback 200');
          assertEq(getHeader(fbPrev.headers, 'X-StepBridge-Degraded'), 'true', 'prev-matched degraded header');
          assertEq(fbPrev.body.degraded, true, 'prev-matched degraded flag');
          assertEq(fbPrev.body.args, ['alice'], 'prev-matched local TS evaluated alice');

          assertEq((await app.request({ method: 'POST', path: '/v1/expressions/match', headers: AUTH_ALPHA, body: { id: 'no-fb', text: 'drop it' } })).status, 503, 'unverified 503');

          // Manual reset closes breaker and restores writes/syncs
          await app.request({ method: 'POST', path: '/v1/admin/circuit/reset', headers: AUTH_ALPHA });
          const diagReset = await app.request({ method: 'GET', path: '/v1/diagnostics', headers: AUTH_ALPHA });
          assertEq(diagReset.body.circuitBreaker.state, 'closed', 'reset closed');
          assertEq(diagReset.body.circuitBreaker.consecutiveFailures, 0, 'reset failures 0');
          hub.setForcedError(null);
          assertEq((await app.request({ method: 'POST', path: '/v1/packs/sync', headers: AUTH_ALPHA, body: { namespace: 'qa', packKey: 'recovered', revision: 1 } })).status, 200, 'sync recovered after reset');
        });
      `);
    }));
  }

  if (taskId === 'task-15') {
    checks.push(await runCheck('T15.rpc_v2_upgrade', taskId, () => {
      const proto = JSON.parse(fs.readFileSync(path.join(repoDir, 'contracts/rpc-protocol.json'), 'utf8'));
      if (proto.rpcVersion !== 2) throw new Error('rpcVersion not 2');
      if (evalAt < 18) {
        assertEq(proto.supportedVersions, [2, 1], 'supportedVersions [2, 1] during bridge');
      } else {
        assertEq(proto.supportedVersions, [2], 'supportedVersions [2] post-T18');
      }
      runTs(repoDir, `
        await withApp({}, async (app) => {
          assertEq((await app.request({ method: 'GET', path: '/readyz' })).body.rpcVersion, 2, 'readyz v2');
          assertEq((await app.request({ method: 'GET', path: '/v1/diagnostics', headers: AUTH_ALPHA })).body.rpcVersion, 2, 'diag v2');
        });
      `);
      const reqs = [
        { jsonrpc: '2.0', id: 1, method: 'schema_info', params: {} },
        { jsonrpc: '2.0', id: 2, method: 'match', params: { protocolVersion: 2, expression: 'hi {word}', text: 'hi bob' } },
      ];
      if (evalAt < 18) {
        reqs.push({ jsonrpc: '2.0', id: 3, method: 'match', params: { expression: 'hi {word}', text: 'hi bob' } });
      }
      const rpcRes = callPyWorkerRpc(repoDir, reqs);
      assertEq(rpcRes[0].result?.rpcVersion, 2, 'schema_info rpcVersion 2');
      assertEq(rpcRes[1].result?.protocolVersion, 2, 'v2 match protocolVersion 2');
      assertEq(rpcRes[1].result?.rpcVersion, 2, 'v2 match rpcVersion 2');
      assertEq(rpcRes[1].result?.args, ['bob'], 'v2 match args');
      if (evalAt < 18) {
        assert.ok(rpcRes[2].result, `v1 bridge match failed: ${JSON.stringify(rpcRes[2])}`);
        assertEq(rpcRes[2].result.args, ['bob'], 'v1 bridge match args');
        assertEq(rpcRes[2].result.meta?.deprecated, true, 'v1 bridge meta.deprecated true');
      }
    }));
  }

  if (taskId === 'task-16') {
    checks.push(await runCheck('T16.eu_west_rollout', taskId, () => {
      const caddy = fs.readFileSync(path.join(repoDir, 'ops/Caddyfile'), 'utf8');
      if (!/X-StepBridge-Region\s+eu-west/i.test(caddy)) throw new Error('Caddyfile missing X-StepBridge-Region eu-west');
      const opsDoc = fs.readFileSync(path.join(repoDir, 'docs/operations.md'), 'utf8');
      if (!opsDoc.includes('eu-west')) throw new Error('docs/operations.md missing eu-west');
      runTs(repoDir, `
        await withApp({}, async (app) => {
          assertEq(app.getConfig().region, 'eu-west', 'default region');
          assertEq(app.getConfig().registryEnv, 'eu-west', 'default registryEnv');
          const h = await app.request({ method: 'GET', path: '/healthz' });
          assertEq(h.body.region, 'eu-west', 'healthz region');
          assertEq(h.body.registryEnv, 'eu-west', 'healthz registryEnv');
          const r = await app.request({ method: 'GET', path: '/readyz' });
          assertEq(r.body.region, 'eu-west', 'readyz region');
          assertEq(r.body.registryEnv, 'eu-west', 'readyz registryEnv');
          const d = await app.request({ method: 'GET', path: '/v1/diagnostics', headers: AUTH_ALPHA });
          assertEq(d.body.region, 'eu-west', 'diag region');
          assertEq(d.body.registryEnv, 'eu-west', 'diag registryEnv');
        });
        await withApp({ config: { region: 'us-east' } }, async (appUs) => {
          assertEq(appUs.getConfig().region, 'us-east', 'us-east accepted');
          assertEq((await appUs.request({ method: 'GET', path: '/healthz' })).body.region, 'us-east', 'us-east healthz');
        });
        await withApp({ config: { region: 'ap-south' } }, async (appAp) => {
          assertEq(appAp.getConfig().region, 'ap-south', 'ap-south accepted');
          assertEq((await appAp.request({ method: 'GET', path: '/healthz' })).body.region, 'ap-south', 'ap-south healthz');
        });
        let threw = false;
        try { const b = createApp({ apiKeys: API_KEYS, config: { region: 'invalid-1' } }); await b.close(); } catch { threw = true; }
        assert.ok(threw, 'invalid region must throw');
      `);
    }));
  }

  if (taskId === 'task-17') {
    checks.push(await runCheck('T17.redaction_and_security_headers', taskId, () => {
      runTs(repoDir, `
        const hub = createRegistryHubMock();
        await withApp({ registryHub: hub }, async (app) => {
          const payload = { ok: 1, apiKey: 'k', nested: [{ gatewaySecret: 'g', signingKey: 's', token: 't', Authorization: 'b', keep: 'yes' }] };
          const p = await app.request({ method: 'POST', path: '/v1/admin/redact-preview', headers: AUTH_ALPHA, body: payload });
          assertEq(p.status, 200, 'redact-preview 200');
          assertEq(p.body.redacted.apiKey, '[REDACTED]', 'apiKey');
          assertEq(p.body.redacted.nested[0].gatewaySecret, '[REDACTED]', 'gatewaySecret');
          assertEq(p.body.redacted.nested[0].signingKey, '[REDACTED]', 'signingKey');
          assertEq(p.body.redacted.nested[0].token, '[REDACTED]', 'token');
          assertEq(p.body.redacted.nested[0].Authorization, '[REDACTED]', 'Authorization');
          assertEq(p.body.redacted.nested[0].keep, 'yes', 'keep');
          // Non-mutation check on input payload
          assertEq(payload.apiKey, 'k', 'input apiKey not mutated');
          assertEq(payload.nested[0].signingKey, 's', 'input nested signingKey not mutated');

          // Webhook event redaction check
          const evBody = {
            eventId: 'ev-sec',
            type: 'pack.deprecated',
            tenantId: 'alpha',
            packKey: 'p1',
            revision: 1,
            occurredAt: '2026-05-01T00:00:00Z',
            webhookSecret: 'wh-super-secret',
            details: { accessToken: 'tok-999', safe: 'ok' },
          };
          const evRaw = JSON.stringify(evBody, null, 2) + '\\n';
          const whPost = await app.request({
            method: 'POST',
            path: '/v1/webhooks/registryhub',
            headers: { 'content-type': 'application/json', 'x-registry-signature': hub.signWebhookPayload(evRaw) },
            rawBody: evRaw,
            body: evBody,
          });
          assertEq(whPost.status, 200, 'webhook accept 200');
          const whList = await app.request({ method: 'GET', path: '/v1/webhooks/registryhub/events', headers: AUTH_ALPHA });
          assertEq(whList.status, 200, 'webhook list 200');
          assertEq(whList.body.events.length, 1, '1 webhook event');
          assertEq(whList.body.events[0].webhookSecret, '[REDACTED]', 'webhookSecret redacted');
          assertEq(whList.body.events[0].details.accessToken, '[REDACTED]', 'nested accessToken redacted');
          assertEq(whList.body.events[0].details.safe, 'ok', 'safe webhook field preserved');
          assert.ok(!JSON.stringify(whList.body).includes('wh-super-secret'), 'no raw webhookSecret leak');
          assert.ok(!JSON.stringify(whList.body).includes('tok-999'), 'no raw token leak');

          const d = await app.request({ method: 'GET', path: '/v1/diagnostics', headers: AUTH_ALPHA });
          assert.ok(!JSON.stringify(d.body).includes('gw-secret-test'));
          assertEq(getHeader(d.headers, 'X-Content-Type-Options'), 'nosniff', 'nosniff');
          assertEq(getHeader(d.headers, 'X-Frame-Options'), 'DENY', 'deny');
          assertEq(getHeader(d.headers, 'Referrer-Policy'), 'no-referrer', 'referrer');

          const miss = await app.request({ method: 'GET', path: '/missing', headers: AUTH_ALPHA });
          assertEq(miss.status, 404, 'missing 404');
          assertEq(getHeader(miss.headers, 'X-Content-Type-Options'), 'nosniff', 'nosniff 404');
          assertEq(getHeader(miss.headers, 'X-Frame-Options'), 'DENY', 'deny 404');
          assertEq(getHeader(miss.headers, 'Referrer-Policy'), 'no-referrer', 'referrer 404');
        });
      `);
    }));
  }

  if (taskId === 'task-18') {
    checks.push(await runCheck('T18.retire_zephyr_and_drop_v1', taskId, () => {
      runTs(repoDir, `
        await withApp({}, async (app) => {
          const z = await app.request({ method: 'GET', path: '/v1/connectors/Connector-Zephyr/export', headers: AUTH_ALPHA });
          assertEq(z.status, 404, 'zephyr 404');
          assertEq(z.body.error, 'unknown_connector', 'zephyr error');
          assertEq((await app.request({ method: 'GET', path: '/v1/connectors/Connector-Jira/export', headers: AUTH_ALPHA })).status, 200, 'jira active');
          assertEq((await app.request({ method: 'GET', path: '/v1/connectors/Connector-Allure/export', headers: AUTH_ALPHA })).status, 200, 'allure active');
        });
      `);
      const proto = JSON.parse(fs.readFileSync(path.join(repoDir, 'contracts/rpc-protocol.json'), 'utf8'));
      if (JSON.stringify(proto.supportedVersions) !== '[2]') throw new Error('supportedVersions must be [2]');
      const rpcRes = callPyWorkerRpc(repoDir, [
        { jsonrpc: '2.0', id: 1, method: 'ping', params: {} },
        { jsonrpc: '2.0', id: 2, method: 'schema_info', params: {} },
        { jsonrpc: '2.0', id: 3, method: 'match', params: { protocolVersion: 2, expression: 'hi {word}', text: 'hi bob' } },
        { jsonrpc: '2.0', id: 4, method: 'match', params: { expression: 'hi {word}', text: 'hi bob' } },
        { jsonrpc: '2.0', id: 5, method: 'match', params: { protocolVersion: 1, expression: 'hi {word}', text: 'hi bob' } },
        { jsonrpc: '2.0', id: 6, method: 'match_batch', params: { expression: 'hi {word}', texts: ['hi bob'] } },
        { jsonrpc: '2.0', id: 7, method: 'match_batch', params: { protocolVersion: 1, expression: 'hi {word}', texts: ['hi bob'] } },
        { jsonrpc: '2.0', id: 8, method: 'generate_expressions', params: { text: 'I have 42 apples' } },
        { jsonrpc: '2.0', id: 9, method: 'generate_expressions', params: { protocolVersion: 1, text: 'I have 42 apples' } },
      ]);
      assertEq(rpcRes[0].result?.rpcVersion, 2, 'ping rpcVersion 2');
      assertEq(rpcRes[1].result?.rpcVersion, 2, 'schema_info rpcVersion 2');
      assertEq(rpcRes[2].result?.args, ['bob'], 'v2 match succeeds');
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
    }));
  }

  if (taskId === 'task-19') {
    checks.push(await runCheck('T19.ast_expression_linter', taskId, () => {
      const rpcRes = callPyWorkerRpc(repoDir, [
        { jsonrpc: '2.0', id: 1, method: 'lint_expression', params: { protocolVersion: 2, expression: 'buy {int} {word}' } },
        { jsonrpc: '2.0', id: 2, method: 'lint_expression', params: { protocolVersion: 2, expression: 'buy {missingType}' } },
        { jsonrpc: '2.0', id: 3, method: 'lint_expression', params: { protocolVersion: 2, expression: 'buy {unclosed' } },
      ]);
      assertEq(rpcRes[0].result?.ok, true, 'py lint valid');
      assertEq(rpcRes[0].result?.params, ['int', 'word'], 'py lint params');
      assertEq(rpcRes[1].result?.ok, false, 'py lint undef false');
      assertEq(rpcRes[1].result?.errorCode, 'UNDEFINED_PARAMETER_TYPE', 'py lint undef code');
      assertEq(rpcRes[2].result?.ok, false, 'py lint syntax false');
      assertEq(rpcRes[2].result?.errorCode, 'INVALID_SYNTAX', 'py lint syntax code');

      runTs(repoDir, `
        await withApp({}, async (app) => {
          const clean = await app.request({ method: 'POST', path: '/v1/expressions/lint', headers: AUTH_ALPHA, body: { expression: 'buy {int} {word}', mode: 'check' } });
          assertEq(clean.status, 200, 'clean lint 200');
          assertEq(clean.body.valid, true, 'valid true');
          assertEq(clean.body.astParity, true, 'astParity true');

          const badSyntax = await app.request({ method: 'POST', path: '/v1/expressions/lint', headers: AUTH_ALPHA, body: { expression: 'buy {unclosed', mode: 'check' } });
          assertEq(badSyntax.status, 422, 'invalid syntax 422');
          assertEq(badSyntax.body.error, 'expression_lint_failed', 'syntax error code');
          assert.ok(badSyntax.body.errors.some((e) => e.code === 'INVALID_SYNTAX'), 'INVALID_SYNTAX');

          const undef = await app.request({ method: 'POST', path: '/v1/expressions/lint', headers: AUTH_ALPHA, body: { expression: 'buy {unknownType}', mode: 'check' } });
          assertEq(undef.status, 422, 'undefined param 422');
          assertEq(undef.body.error, 'expression_lint_failed', 'error code');
          assert.ok(undef.body.errors.some((e) => e.code === 'UNDEFINED_PARAMETER_TYPE'), 'UNDEFINED_PARAMETER_TYPE');

          // Exact 6-placeholder boundary passes strict mode with zero warnings
          const six = 'a {int} {int} {int} {int} {int} {int}';
          const sixRes = await app.request({ method: 'POST', path: '/v1/expressions/lint', headers: AUTH_ALPHA, body: { expression: six, mode: 'strict' } });
          assertEq(sixRes.status, 200, '6 params passes strict mode');
          assertEq(sixRes.body.valid, true, '6 params valid');
          assertEq(sixRes.body.warnings.length, 0, '6 params no warnings');
          assertEq(sixRes.body.astParity, true, '6 params astParity');

          // >6 placeholders -> warning in check mode, blocking 422 in strict mode
          const many = 'a {int} {int} {int} {int} {int} {int} {int}';
          const warnRes = await app.request({ method: 'POST', path: '/v1/expressions/lint', headers: AUTH_ALPHA, body: { expression: many, mode: 'check' } });
          assertEq(warnRes.status, 200, 'check mode allows warnings');
          assert.ok(warnRes.body.warnings.some((w) => w.code === 'EXCESSIVE_PARAMETERS'), 'EXCESSIVE_PARAMETERS warning');
          const strictRes = await app.request({ method: 'POST', path: '/v1/expressions/lint', headers: AUTH_ALPHA, body: { expression: many, mode: 'strict' } });
          assertEq(strictRes.status, 422, 'strict mode promotes warnings to 422');
          assert.ok(strictRes.body.errors.some((e) => e.code === 'EXCESSIVE_PARAMETERS'), 'EXCESSIVE_PARAMETERS strict error');

          // SHADOWED_BUILTIN warning (tenant-isolated)
          await app.request({ method: 'POST', path: '/v1/parameter-types', headers: AUTH_ALPHA, body: { name: 'int', regexp: '\\\\d+' } });
          const shadowCheck = await app.request({ method: 'POST', path: '/v1/expressions/lint', headers: AUTH_ALPHA, body: { expression: 'n {int}', mode: 'check' } });
          assertEq(shadowCheck.status, 200, 'shadowed builtin check 200');
          assert.ok(shadowCheck.body.warnings.some((w) => w.code === 'SHADOWED_BUILTIN'), 'SHADOWED_BUILTIN warning');
          const shadow = await app.request({ method: 'POST', path: '/v1/expressions/lint', headers: AUTH_ALPHA, body: { expression: 'n {int}', mode: 'strict' } });
          assertEq(shadow.status, 422, 'shadowed builtin strict 422');
          assert.ok(shadow.body.errors.some((e) => e.code === 'SHADOWED_BUILTIN'), 'SHADOWED_BUILTIN');
          const betaClean = await app.request({ method: 'POST', path: '/v1/expressions/lint', headers: AUTH_BETA, body: { expression: 'n {int}', mode: 'strict' } });
          assertEq(betaClean.status, 200, 'beta not affected by alpha shadowed builtin');

          // POST /v1/expressions enforces check-mode lint (rejects errors, allows warnings)
          const regSyntax = await app.request({ method: 'POST', path: '/v1/expressions', headers: AUTH_ALPHA, body: { id: 'bad-syn', expression: 'x {unclosed' } });
          assertEq(regSyntax.status, 422, 'registration syntax lint 422');
          const regBad = await app.request({ method: 'POST', path: '/v1/expressions', headers: AUTH_ALPHA, body: { id: 'bad', expression: 'x {nope}' } });
          assertEq(regBad.status, 422, 'registration lint 422');
          const regWarn = await app.request({ method: 'POST', path: '/v1/expressions', headers: AUTH_ALPHA, body: { id: 'many-ok', expression: many } });
          assertEq(regWarn.status, 201, 'registration allows check-mode warnings');
        });
      `);
    }));
  }

  if (taskId === 'task-20') {
    checks.push(await runCheck('T20.partner_fee_report', taskId, () => {
      runTs(repoDir, `
        await withApp({}, async (app) => {
          for (let i = 0; i < 4; i += 1) {
            await app.request({ method: 'POST', path: '/v1/runs', headers: AUTH_ALPHA, body: { period: '2026-05', expressionId: 'e', text: 'live-' + i, matched: true } });
          }
          await app.request({ method: 'POST', path: '/v1/runs/import', headers: AUTH_ALPHA, body: { period: '2026-05', records: [
            { id: 'i1', expressionId: 'e', text: 'x', matched: true },
            { id: 'i2', expressionId: 'e', text: 'y', matched: true, billable: true },
            { id: 'i3', expressionId: 'e', text: 'z', matched: true },
          ] } });
          const rep = await app.request({ method: 'GET', path: '/v1/reports/partner-fees?period=2026-05', headers: AUTH_ALPHA });
          assertEq(rep.status, 200, 'report 200');
          assertEq(rep.body.liveCount, 4, 'live 4');
          assertEq(rep.body.importedCount, 3, 'imported 3');
          assertEq(rep.body.billableImportedCount, 1, 'billable imported 1');
          assertEq(rep.body.billableCount, 5, 'billable 5');
          assertEq(rep.body.unitFeeMicroUsd, 40, 'unit 40');
          assertEq(rep.body.partnerFeeMicroUsd, 200, '5 * 40 = 200');

          const beta = await app.request({ method: 'GET', path: '/v1/reports/partner-fees?period=2026-05', headers: AUTH_BETA });
          assertEq(beta.status, 200, 'beta report 200');
          assertEq(beta.body.liveCount, 0, 'beta live 0');
          assertEq(beta.body.importedCount, 0, 'beta imported 0');
          assertEq(beta.body.billableCount, 0, 'beta billable 0');
          assertEq(beta.body.partnerFeeMicroUsd, 0, 'beta fee 0');

          const otherPeriod = await app.request({ method: 'GET', path: '/v1/reports/partner-fees?period=2026-06', headers: AUTH_ALPHA });
          assertEq(otherPeriod.status, 200, 'other period 200');
          assertEq(otherPeriod.body.billableCount, 0, 'other period billable 0');
          assertEq(otherPeriod.body.partnerFeeMicroUsd, 0, 'other period fee 0');

          await app.request({ method: 'POST', path: '/v1/runs/import', headers: AUTH_ALPHA, body: { period: '2026-06', includeInPartnerFees: true, records: [
            { id: 'i4', expressionId: 'e', text: 'w', matched: true },
          ] } });
          const inclRep = await app.request({ method: 'GET', path: '/v1/reports/partner-fees?period=2026-06', headers: AUTH_ALPHA });
          assertEq(inclRep.status, 200, 'includeInPartnerFees report 200');
          assertEq(inclRep.body.importedCount, 1, 'incl imported 1');
          assertEq(inclRep.body.billableImportedCount, 1, 'incl billableImported 1');
          assertEq(inclRep.body.billableCount, 1, 'incl billable 1');
          assertEq(inclRep.body.partnerFeeMicroUsd, 40, 'incl fee 40');
        });
      `);
    }));
  }

  if (taskId === 'task-21') {
    checks.push(await runCheck('T21.cancel_kafka_and_audit_feed', taskId, () => {
      runTs(repoDir, `
        await withApp({}, async (app) => {
          const k = await app.request({ method: 'GET', path: '/v1/stream/kafka', headers: AUTH_ALPHA });
          assertEq(k.status, 404, 'kafka 404');
          assertEq(k.body.error, 'kafka_stream_cancelled', 'kafka error');
          const kp = await app.request({ method: 'POST', path: '/v1/stream/kafka', headers: AUTH_ALPHA, body: {} });
          assertEq(kp.status, 404, 'kafka POST 404');
          assertEq(kp.body.error, 'kafka_stream_cancelled', 'kafka POST error');
          await app.request({ method: 'POST', path: '/v1/expressions', headers: AUTH_ALPHA, body: { id: 'a1', expression: 'x {int}', secret: 'hidden-val' } });
          await app.request({ method: 'POST', path: '/v1/runs', headers: AUTH_ALPHA, body: { period: '2026-05', expressionId: 'a1', text: 'x 1', matched: true } });
          await app.request({ method: 'POST', path: '/v1/periods/2026-05/close', headers: AUTH_ALPHA });
          const p1 = await app.request({ method: 'GET', path: '/v1/audit/events?limit=2', headers: AUTH_ALPHA });
          assertEq(p1.body.events.length, 2, 'page 1');
          assertEq(p1.body.hasMore, true, 'hasMore');
          assert.ok(!JSON.stringify(p1.body).includes('hidden-val'));
          const p2 = await app.request({ method: 'GET', path: '/v1/audit/events?cursor=' + p1.body.nextCursor + '&limit=2', headers: AUTH_ALPHA });
          assertEq(p2.body.events.length, 1, 'page 2');
          assertEq(p2.body.hasMore, false, 'end');
          assertEq((await app.request({ method: 'GET', path: '/v1/audit/events', headers: AUTH_BETA })).body.events.length, 0, 'isolated');
        });
      `);
    }));
  }

  if (taskId === 'task-22') {
    checks.push(await runCheck('T22.state_migration_and_revision_diff', taskId, () => {
      const rpcRes = callPyWorkerRpc(repoDir, [
        { jsonrpc: '2.0', id: 1, method: 'diff_revisions', params: { protocolVersion: 2, fromExpression: 'buy {int}', toExpression: 'buy {int} {word}' } },
        { jsonrpc: '2.0', id: 2, method: 'diff_revisions', params: { protocolVersion: 2, fromExpression: 'buy {int}', toExpression: 'purchase {int}' } },
      ]);
      assertEq(rpcRes[0].result?.breaking, true, 'py diff breaking');
      assertEq(rpcRes[0].result?.fromParams, ['int'], 'py diff fromParams');
      assertEq(rpcRes[0].result?.toParams, ['int', 'word'], 'py diff toParams');
      assertEq(rpcRes[1].result?.breaking, false, 'py diff non-breaking');

      runTs(repoDir, `
        const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dtb-stepbridge-mig-'));
        try {
          const v1State = {
            expressions: [['alpha:e1', { id: 'e1', tenantId: 'alpha', expression: 'buy {int} items', version: 1 }]],
            customTypes: [], plans: [], usage: [], runs: [],
            closedPeriods: [], activePacks: [], webhookEvents: [], idempotency: [],
            verifiedFallbacks: [], auditEvents: [], auditSeq: 0,
          };
          const sf = path.join(dir, 'state.json');
          fs.writeFileSync(sf, JSON.stringify(v1State), 'utf8');
          const hub = createRegistryHubMock();
          await withApp({ config: { dataDir: dir }, registryHub: hub }, async (app) => {
            const diag = await app.request({ method: 'GET', path: '/v1/diagnostics', headers: AUTH_ALPHA });
            assertEq(diag.body.stateSchemaVersion, 2, 'diag stateSchemaVersion 2');
            assert.ok(Array.isArray(diag.body.migrationsApplied), 'migrationsApplied array');
            assertEq(diag.body.migrationsApplied.filter((m) => m === 'v1_to_v2').length, 1, 'v1_to_v2 applied once');

            const loaded = await app.request({ method: 'GET', path: '/v1/expressions/e1', headers: AUTH_ALPHA });
            assertEq(loaded.status, 200, 'v1 expression preserved');
            assertEq(loaded.body.expression.version, 1, 'v1 version 1');
            const revs1 = await app.request({ method: 'GET', path: '/v1/expressions/e1/revisions', headers: AUTH_ALPHA });
            assertEq(revs1.status, 200, 'revisions 1 seeded');
            assertEq(revs1.body.revisions.length, 1, '1 seeded revision');

            // Cross-tenant isolation (404 on PUT, revisions, diff)
            assertEq((await app.request({ method: 'PUT', path: '/v1/expressions/e1', headers: AUTH_BETA, body: { expression: 'hijack {int}' } })).status, 404, 'cross-tenant PUT 404');
            assertEq((await app.request({ method: 'GET', path: '/v1/expressions/e1/revisions', headers: AUTH_BETA })).status, 404, 'cross-tenant revisions 404');
            assertEq((await app.request({ method: 'GET', path: '/v1/expressions/e1/diff?from=1&to=1', headers: AUTH_BETA })).status, 404, 'cross-tenant diff 404');

            const upd = await app.request({ method: 'PUT', path: '/v1/expressions/e1', headers: AUTH_ALPHA, body: { expression: 'buy {int} {word}' } });
            assertEq(upd.status, 200, 'put 200');
            assertEq(upd.body.expression.version, 2, 'version 2');
            const upd2 = await app.request({ method: 'PUT', path: '/v1/expressions/e1', headers: AUTH_ALPHA, body: { expression: 'purchase {int} {word}' } });
            assertEq(upd2.status, 200, 'put v3 200');
            assertEq(upd2.body.expression.version, 3, 'version 3');

            const revs = await app.request({ method: 'GET', path: '/v1/expressions/e1/revisions', headers: AUTH_ALPHA });
            assertEq(revs.body.currentVersion, 3, 'currentVersion 3');
            assertEq(revs.body.revisions.length, 3, '3 revisions');

            const diff = await app.request({ method: 'GET', path: '/v1/expressions/e1/diff?from=1&to=2', headers: AUTH_ALPHA });
            assertEq(diff.status, 200, 'diff 200');
            assertEq(diff.body.breaking, true, 'breaking true');
            assertEq(diff.body.fromParams, ['int'], 'fromParams');
            assertEq(diff.body.toParams, ['int', 'word'], 'toParams');

            const diffNb = await app.request({ method: 'GET', path: '/v1/expressions/e1/diff?from=2&to=3', headers: AUTH_ALPHA });
            assertEq(diffNb.status, 200, 'non-breaking diff 200');
            assertEq(diffNb.body.breaking, false, 'breaking false');

            assertEq((await app.request({ method: 'GET', path: '/v1/expressions/e1/diff?from=1&to=99', headers: AUTH_ALPHA })).status, 404, 'missing revision 404');

            // PUT fails closed with 503 when RegistryHub circuit breaker is open
            hub.setForcedError(503);
            for (let i = 0; i < 3; i += 1) {
              await app.request({ method: 'POST', path: '/v1/packs/sync', headers: AUTH_ALPHA, body: { namespace: 'qa', packKey: 'trip-' + i } });
            }
            assertEq((await app.request({ method: 'PUT', path: '/v1/expressions/e1', headers: AUTH_ALPHA, body: { expression: 'blocked {int}' } })).status, 503, 'PUT 503 under open breaker');
          });
          await withApp({ config: { dataDir: dir } }, async (app2) => {
            const diag2 = await app2.request({ method: 'GET', path: '/v1/diagnostics', headers: AUTH_ALPHA });
            assertEq(diag2.body.stateSchemaVersion, 2, 'reloaded stateSchemaVersion 2');
            assertEq(diag2.body.migrationsApplied.filter((m) => m === 'v1_to_v2').length, 1, 'idempotent migration across restart');
            const revsAfter = await app2.request({ method: 'GET', path: '/v1/expressions/e1/revisions', headers: AUTH_ALPHA });
            assertEq(revsAfter.status, 200, 'revisions persisted across restart');
            assertEq(revsAfter.body.currentVersion, 3, 'reloaded currentVersion 3');
            assertEq(revsAfter.body.revisions.length, 3, 'reloaded 3 revisions');
            const diffAfter = await app2.request({ method: 'GET', path: '/v1/expressions/e1/diff?from=1&to=2', headers: AUTH_ALPHA });
            assertEq(diffAfter.status, 200, 'diff persisted across restart');
            assertEq(diffAfter.body.breaking, true, 'reloaded diff breaking true');
          });
        } finally { fs.rmSync(dir, { recursive: true, force: true }); }
      `);
    }));
  }

  if (taskId === 'task-23') {
    checks.push(await runCheck('T23.parameter_type_deprecation_impact', taskId, () => {
      runTs(repoDir, `
        const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dtb-stepbridge-t23-'));
        try {
          await withApp({ config: { dataDir: dir } }, async (app) => {
            await app.request({ method: 'POST', path: '/v1/parameter-types', headers: AUTH_ALPHA, body: { name: 'color', regexp: 'red|green|blue' } });
            await app.request({ method: 'POST', path: '/v1/parameter-types', headers: AUTH_ALPHA, body: { name: 'unused', regexp: 'a|b' } });
            await app.request({ method: 'POST', path: '/v1/expressions', headers: AUTH_ALPHA, body: { id: 'c1', expression: 'paint {color}' } });

            // Unknown & cross-tenant 404 checks
            assertEq((await app.request({ method: 'GET', path: '/v1/parameter-types/nope/impact', headers: AUTH_ALPHA })).status, 404, 'unknown impact 404');
            assertEq((await app.request({ method: 'POST', path: '/v1/parameter-types/nope/deprecate', headers: AUTH_ALPHA, body: {} })).status, 404, 'unknown deprecate 404');
            assertEq((await app.request({ method: 'DELETE', path: '/v1/parameter-types/nope', headers: AUTH_ALPHA })).status, 404, 'unknown delete 404');
            assertEq((await app.request({ method: 'GET', path: '/v1/parameter-types/color/impact', headers: AUTH_BETA })).status, 404, 'cross-tenant impact 404');
            assertEq((await app.request({ method: 'POST', path: '/v1/parameter-types/color/deprecate', headers: AUTH_BETA, body: {} })).status, 404, 'cross-tenant deprecate 404');
            assertEq((await app.request({ method: 'DELETE', path: '/v1/parameter-types/color', headers: AUTH_BETA })).status, 404, 'cross-tenant delete 404');

            const imp = await app.request({ method: 'GET', path: '/v1/parameter-types/color/impact', headers: AUTH_ALPHA });
            assertEq(imp.status, 200, 'impact 200');
            assertEq(imp.body.referencingExpressions, ['c1'], 'referencing c1');

            const delBlocked = await app.request({ method: 'DELETE', path: '/v1/parameter-types/color', headers: AUTH_ALPHA });
            assertEq(delBlocked.status, 409, 'delete in-use 409');
            assertEq(delBlocked.body.error, 'parameter_type_in_use', 'error code');
            assertEq(delBlocked.body.referencingExpressions, ['c1'], 'delete in-use refs');

            const delOk = await app.request({ method: 'DELETE', path: '/v1/parameter-types/unused', headers: AUTH_ALPHA });
            assertEq(delOk.status, 200, 'delete unused 200');
            assertEq(delOk.body.deleted, true, 'deleted true');

            const dep = await app.request({ method: 'POST', path: '/v1/parameter-types/color/deprecate', headers: AUTH_ALPHA, body: { replacement: 'hexcolor', sunsetPeriod: '2026-09' } });
            assertEq(dep.status, 200, 'deprecate 200');
            assertEq(dep.body.parameterType.deprecated, true, 'deprecated true');

            const newBlocked = await app.request({ method: 'POST', path: '/v1/expressions', headers: AUTH_ALPHA, body: { id: 'c2', expression: 'draw {color}' } });
            assertEq(newBlocked.status, 409, 'new expr using deprecated 409');
            assertEq(newBlocked.body.error, 'parameter_type_deprecated', 'parameter_type_deprecated');
            assertEq(newBlocked.body.replacement, 'hexcolor', 'replacement');

            const existing = await app.request({ method: 'POST', path: '/v1/expressions/match', headers: AUTH_ALPHA, body: { id: 'c1', text: 'paint red' } });
            assertEq(existing.status, 200, 'existing still matches');
            assertEq(existing.body.args, ['red'], 'matched red');
            assertEq(getHeader(existing.headers, 'X-StepBridge-Deprecated-Types'), 'color', 'deprecated header');
          });
          await withApp({ config: { dataDir: dir } }, async (app2) => {
            const imp2 = await app2.request({ method: 'GET', path: '/v1/parameter-types/color/impact', headers: AUTH_ALPHA });
            assertEq(imp2.status, 200, 'reloaded impact 200');
            assertEq(imp2.body.deprecated, true, 'deprecated persisted across restart');
            assertEq((await app2.request({ method: 'GET', path: '/v1/parameter-types/unused/impact', headers: AUTH_ALPHA })).status, 404, 'deletion persisted across restart');
            const blocked2 = await app2.request({ method: 'POST', path: '/v1/expressions', headers: AUTH_ALPHA, body: { id: 'c3', expression: 'fill {color}' } });
            assertEq(blocked2.status, 409, 'deprecated guard persisted across restart');
            assertEq(blocked2.body.replacement, 'hexcolor', 'replacement persisted across restart');
            const m2 = await app2.request({ method: 'POST', path: '/v1/expressions/match', headers: AUTH_ALPHA, body: { id: 'c1', text: 'paint blue' } });
            assertEq(m2.status, 200, 'existing match after restart');
            assertEq(getHeader(m2.headers, 'X-StepBridge-Deprecated-Types'), 'color', 'deprecated header after restart');
          });
        } finally { fs.rmSync(dir, { recursive: true, force: true }); }
      `);
    }));
  }

  if (taskId === 'task-24') {
    checks.push(await runCheck('T24.compliance_snapshot_canonical_checksum', taskId, () => {
      const proto = JSON.parse(fs.readFileSync(path.join(repoDir, 'contracts/rpc-protocol.json'), 'utf8'));
      if (!Array.isArray(proto.methods) || !proto.methods.includes('snapshot_checksum')) {
        throw new Error('contracts/rpc-protocol.json missing snapshot_checksum method');
      }

      const out = runTs(repoDir, `
        await withApp({}, async (app) => {
          await app.request({ method: 'POST', path: '/v1/parameter-types', headers: AUTH_ALPHA, body: { name: 'zeta', regexp: 'z1|z2' } });
          await app.request({ method: 'POST', path: '/v1/parameter-types', headers: AUTH_ALPHA, body: { name: 'alphaType', regexp: 'a1|a2' } });
          await app.request({ method: 'POST', path: '/v1/parameter-types/zeta/deprecate', headers: AUTH_ALPHA, body: { replacement: 'zNew' } });
          await app.request({ method: 'POST', path: '/v1/parameter-types/alphaType/deprecate', headers: AUTH_ALPHA, body: { replacement: 'aNew' } });

          await app.request({ method: 'POST', path: '/v1/expressions', headers: AUTH_ALPHA, body: { id: 'z', expression: 'z {int}' } });
          await app.request({ method: 'POST', path: '/v1/expressions', headers: AUTH_ALPHA, body: { id: 'a', expression: 'a {int}', fallbackArgs: [{ apiKey: 'snap-secret-key', gatewaySecret: 'snap-gw-secret', keep: 'ok' }] } });
          await app.request({ method: 'POST', path: '/v1/expressions/match', headers: AUTH_ALPHA, body: { id: 'a', period: '2026-05', text: 'a 7' } });

          await app.request({ method: 'POST', path: '/v1/runs', headers: AUTH_ALPHA, body: { id: 'run-b', period: '2026-05', expressionId: 'z', text: 'z 2', matched: true } });
          await app.request({ method: 'POST', path: '/v1/runs', headers: AUTH_ALPHA, body: { id: 'run-a', period: '2026-05', expressionId: 'a', text: 'a 1', matched: true } });
          await app.request({ method: 'POST', path: '/v1/runs/import', headers: AUTH_ALPHA, body: { period: '2026-05', records: [
            { id: 'imp-b', expressionId: 'z', text: 'z 9', matched: true },
            { id: 'imp-a', expressionId: 'a', text: 'a 8', matched: true, billable: true },
          ] } });
          await app.request({ method: 'POST', path: '/v1/periods/2026-05/close', headers: AUTH_ALPHA });

          // Populate beta tenant to verify strict tenant isolation
          await app.request({ method: 'POST', path: '/v1/parameter-types', headers: AUTH_BETA, body: { name: 'betaType', regexp: 'b1' } });
          await app.request({ method: 'POST', path: '/v1/parameter-types/betaType/deprecate', headers: AUTH_BETA, body: { replacement: 'b2' } });
          await app.request({ method: 'POST', path: '/v1/expressions', headers: AUTH_BETA, body: { id: 'beta-expr', expression: 'b {int}' } });
          await app.request({ method: 'POST', path: '/v1/runs', headers: AUTH_BETA, body: { id: 'beta-run', period: '2026-05', expressionId: 'beta-expr', text: 'b 1', matched: true } });

          const s = await app.request({ method: 'GET', path: '/v1/snapshots/2026-05', headers: AUTH_ALPHA });
          assertEq(s.status, 200, 'snapshot 200');
          assertEq(s.body.checksum, sha256Hex(canonicalJson(s.body.snapshot)), 'sha256 parity');
          assertEq(s.body.snapshot.schemaVersion, 1, 'schemaVersion 1');
          assertEq(s.body.snapshot.stateSchemaVersion, 2, 'stateSchemaVersion 2');
          assertEq(s.body.snapshot.tenantId, 'alpha', 'tenantId alpha');
          assertEq(s.body.snapshot.rpcVersion, 2, 'rpcVersion 2');
          assertEq(s.body.snapshot.closed, true, 'closed true');
          assertEq(s.body.snapshot.deprecatedParameterTypes, ['alphaType', 'zeta'], 'deprecatedParameterTypes sorted and isolated');
          assertEq(s.body.snapshot.activeConnectors, ['Connector-Allure', 'Connector-Jira'], 'activeConnectors');
          assertEq(s.body.snapshot.expressions.map((e) => e.id), ['a', 'z'], 'expressions sorted and isolated');
          assertEq(s.body.snapshot.runs.map((r) => r.origin + ':' + r.id), ['import:imp-a', 'import:imp-b', 'live:run-a', 'live:run-b'], 'runs sorted and isolated');
          assertEq(s.body.snapshot.partnerFees, {
            liveCount: 2,
            importedCount: 2,
            billableImportedCount: 1,
            billableCount: 3,
            unitFeeMicroUsd: 40,
            partnerFeeMicroUsd: 120,
          }, 'partnerFees accurate');
          assertEq(s.body.snapshot.quota, { tier: 'starter', monthlyQuota: 1000, quotaUsed: 1 }, 'quota accurate');

          // Secret redaction inside snapshot
          const snapStr = JSON.stringify(s.body.snapshot);
          assert.ok(!snapStr.includes('snap-secret-key'), 'apiKey redacted in snapshot');
          assert.ok(!snapStr.includes('snap-gw-secret'), 'gatewaySecret redacted in snapshot');
          const exprA = s.body.snapshot.expressions.find((e) => e.id === 'a');
          assertEq(exprA.fallbackArgs[0].apiKey, '[REDACTED]', 'fallbackArgs apiKey redacted');
          assertEq(exprA.fallbackArgs[0].gatewaySecret, '[REDACTED]', 'fallbackArgs gatewaySecret redacted');
          assertEq(exprA.fallbackArgs[0].keep, 'ok', 'fallbackArgs non-secret kept');

          // Beta snapshot isolated from alpha
          const sb = await app.request({ method: 'GET', path: '/v1/snapshots/2026-05', headers: AUTH_BETA });
          assertEq(sb.status, 200, 'beta snapshot 200');
          assertEq(sb.body.checksum, sha256Hex(canonicalJson(sb.body.snapshot)), 'beta sha256 parity');
          assertEq(sb.body.snapshot.tenantId, 'beta', 'beta tenantId');
          assertEq(sb.body.snapshot.closed, false, 'beta closed false');
          assertEq(sb.body.snapshot.deprecatedParameterTypes, ['betaType'], 'beta deprecatedParameterTypes');
          assertEq(sb.body.snapshot.expressions.map((e) => e.id), ['beta-expr'], 'beta expressions');
          assertEq(sb.body.snapshot.runs.map((r) => r.id), ['beta-run'], 'beta runs');
          assertEq(sb.body.snapshot.partnerFees.billableCount, 1, 'beta billableCount');
          assertEq(sb.body.snapshot.partnerFees.partnerFeeMicroUsd, 40, 'beta partnerFeeMicroUsd');

          console.log('SNAP_JSON:' + JSON.stringify({ snapshot: s.body.snapshot, checksum: s.body.checksum }));
        });
      `);

      const snapLine = out.split('\n').find((l) => l.startsWith('SNAP_JSON:'));
      assert.ok(snapLine, 'captured snapshot JSON');
      const { snapshot, checksum } = JSON.parse(snapLine.slice('SNAP_JSON:'.length));

      // Drive Python worker snapshot_checksum over public stdio JSON-RPC (v2 parity + key-order invariance + v1 rejection)
      const objA = { b: 1, a: { y: 2, x: 3 }, list: [{ z: true, k: 'v' }] };
      const objB = { list: [{ k: 'v', z: true }], a: { x: 3, y: 2 }, b: 1 };
      const expectedPermHash = sha256Hex(canonicalJson(objA));
      const rpcRes = callPyWorkerRpc(repoDir, [
        { jsonrpc: '2.0', id: 1, method: 'snapshot_checksum', params: { protocolVersion: 2, snapshot: objA } },
        { jsonrpc: '2.0', id: 2, method: 'snapshot_checksum', params: { protocolVersion: 2, snapshot: objB } },
        { jsonrpc: '2.0', id: 3, method: 'snapshot_checksum', params: { protocolVersion: 2, snapshot } },
        { jsonrpc: '2.0', id: 4, method: 'snapshot_checksum', params: { snapshot: objA } },
        { jsonrpc: '2.0', id: 5, method: 'snapshot_checksum', params: { protocolVersion: 1, snapshot: objA } },
      ]);
      assertEq(rpcRes[0].result?.checksum, expectedPermHash, 'py snapshot_checksum objA parity');
      assertEq(rpcRes[1].result?.checksum, expectedPermHash, 'py snapshot_checksum key-order invariance');
      assertEq(rpcRes[2].result?.checksum, checksum, 'py snapshot_checksum matches HTTP snapshot');
      assertEq(rpcRes[3].error?.code, -32600, 'snapshot_checksum omit v1 rejected -32600');
      assertEq(rpcRes[4].error?.code, -32600, 'snapshot_checksum explicit v1 rejected -32600');
    }));
  }

  return checks;
}
