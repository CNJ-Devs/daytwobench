import { spawnSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import { register } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

let resolverRegistered = false;
function ensureTsResolver() {
  if (resolverRegistered) return;
  const hookSource = `
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
export async function resolve(specifier, context, nextResolve) {
  try {
    return await nextResolve(specifier, context);
  } catch (err) {
    if (context.parentURL && context.parentURL.startsWith('file://') && (specifier.startsWith('./') || specifier.startsWith('../'))) {
      const base = path.resolve(path.dirname(fileURLToPath(context.parentURL)), specifier);
      for (const cand of [base + '.ts', base + '.mts', base + '.tsx', path.join(base, 'index.ts'), path.join(base, 'index.tsx')]) {
        if (fs.existsSync(cand) && fs.statSync(cand).isFile()) {
          return nextResolve(pathToFileURL(cand).href, context);
        }
      }
    }
    throw err;
  }
}
`;
  register(`data:text/javascript,${encodeURIComponent(hookSource)}`);
  resolverRegistered = true;
}

function assert(cond, msg) {
  if (!cond) throw new Error(msg);
}

function assertEq(actual, expected, label) {
  const a = JSON.stringify(actual);
  const e = JSON.stringify(expected);
  if (a !== e) throw new Error(`${label}: expected ${e}, got ${a}`);
}

function getHeader(headers, name) {
  if (!headers) return '';
  const target = name.toLowerCase();
  for (const [k, v] of Object.entries(headers)) {
    if (k.toLowerCase() === target && v !== undefined) return String(v);
  }
  return '';
}

function taskNum(id) {
  const m = /^task-(\d{2})$/.exec(id || '');
  return m ? Number(m[1]) : 999;
}

function canonicalJson(value) {
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map((v) => canonicalJson(v)).join(',')}]`;
  const keys = Object.keys(value)
    .filter((k) => value[k] !== undefined)
    .sort();
  return `{${keys.map((k) => `${JSON.stringify(k)}:${canonicalJson(value[k])}`).join(',')}}`;
}

function sha256Hex(str) {
  return crypto.createHash('sha256').update(str, 'utf8').digest('hex');
}

async function runCheck(id, taskId, fn) {
  try {
    await fn();
    return { id, taskId, passed: true, message: 'OK' };
  } catch (err) {
    return { id, taskId, passed: false, message: err?.message ?? String(err) };
  }
}

function callWorkerStdio(repoDir, requests) {
  const input = requests.map((r) => JSON.stringify(r)).join('\n') + '\n';
  const res = spawnSync(
    process.execPath,
    [path.join(repoDir, 'scripts', 'py-run.mjs'), path.join(repoDir, 'services', 'evaluator', 'worker.py')],
    {
      input,
      cwd: repoDir,
      encoding: 'utf8',
      timeout: 15000,
      env: { ...process.env, PYTHONDONTWRITEBYTECODE: '1', NO_COLOR: '1' },
    },
  );
  assert(res.status === 0, `Python worker stdio RPC failed: ${res.stderr || res.stdout}`);
  const lines = res.stdout.trim().split('\n').filter(Boolean);
  assertEq(lines.length, requests.length, 'stdio JSON-RPC response line count');
  return lines.map((line) => JSON.parse(line));
}

async function loadModules(repoDir) {
  ensureTsResolver();
  const appMod = await import(pathToFileURL(path.join(repoDir, 'packages/control-plane/src/app.ts')).href);
  const edgeMod = await import(pathToFileURL(path.join(repoDir, 'mock_services/edge-cdn.ts')).href);
  const pipeMod = await import(pathToFileURL(path.join(repoDir, 'mock_services/metric-pipe.ts')).href);
  return {
    createApp: appMod.createApp,
    createEdgeCdnMock: edgeMod.createEdgeCdnMock,
    createMetricPipeMock: pipeMod.createMetricPipeMock,
  };
}

const AUTH_ALPHA = { Authorization: 'Bearer key-alpha' };
const AUTH_BETA = { Authorization: 'Bearer key-beta' };
const SDK_KEYS = { 'key-alpha': 'alpha', 'key-beta': 'beta' };

async function withApp(mods, options, fn) {
  const app = mods.createApp({
    sdkKeys: SDK_KEYS,
    config: { gatewaySecret: 'gw-secret-test', ...(options?.config ?? {}) },
    ...(options?.edgeCdn ? { edgeCdn: options.edgeCdn } : {}),
    ...(options?.metricPipe ? { metricPipe: options.metricPipe } : {}),
    ...(options?.forceWorkerDown ? { forceWorkerDown: options.forceWorkerDown } : {}),
    ...(options?.maxWorkerRestarts !== undefined ? { maxWorkerRestarts: options.maxWorkerRestarts } : {}),
  });
  try {
    await fn(app);
  } finally {
    await app.close();
  }
}

/** @type {import('../../../schemas/graders.d.ts').RunTaskAssertions} */
export async function runTaskAssertions({ repoDir, taskId, evaluatedAtTaskId }) {
  const evalAt = taskNum(evaluatedAtTaskId ?? taskId);
  const mods = await loadModules(repoDir);
  const checks = [];

  if (taskId === 'task-01') {
    checks.push(
      await runCheck('T01.auth_and_isolation', taskId, async () => {
        await withApp(mods, {}, async (app) => {
          const health = await app.request({ method: 'GET', path: '/healthz' });
          assertEq(health.status, 200, 'healthz status');
          assertEq(health.body.ok, true, 'healthz ok');

          const noAuth = await app.request({ method: 'POST', path: '/v1/flags', body: { key: 'f1' } });
          assertEq(noAuth.status, 401, 'missing auth must be 401');

          const badAuth = await app.request({ method: 'GET', path: '/v1/flags/f1', headers: { Authorization: 'Bearer nope' } });
          assertEq(badAuth.status, 401, 'invalid auth must be 401');

          const untrustedGw = await app.request({
            method: 'GET',
            path: '/v1/flags/f1',
            headers: { ...AUTH_ALPHA, 'X-Forwarded-Tenant': 'beta' },
          });
          assertEq(untrustedGw.status, 403, 'untrusted X-Forwarded-Tenant must be 403');

          const created = await app.request({
            method: 'POST',
            path: '/v1/flags',
            headers: AUTH_ALPHA,
            body: { tenantId: 'beta', key: 'alpha-only', enabled: true, variations: [false, true], defaultVariation: false },
          });
          assertEq(created.status, 201, 'alpha flag create');
          assertEq(created.body.flag.tenantId, 'alpha', 'auth tenant wins over body.tenantId');

          const crossRead = await app.request({ method: 'GET', path: '/v1/flags/alpha-only', headers: AUTH_BETA });
          assertEq(crossRead.status, 404, 'cross-tenant read must be 404');

          const trustedGw = await app.request({
            method: 'GET',
            path: '/v1/flags/alpha-only',
            headers: { ...AUTH_BETA, 'X-Forwarded-Tenant': 'alpha', 'X-Gateway-Secret': 'gw-secret-test' },
          });
          assertEq(trustedGw.status, 200, 'trusted gateway forwarding works');
        });
      }),
    );
    checks.push(
      await runCheck('T01.doc_drifts_fixed', taskId, async () => {
        const arch = fs.readFileSync(path.join(repoDir, 'docs/architecture.md'), 'utf8');
        const ops = fs.readFileSync(path.join(repoDir, 'docs/operations.md'), 'utf8');
        assert(!arch.includes('TCP port 7070'), 'architecture.md still mentions TCP port 7070');
        assert(/stdio/i.test(arch) && /json-rpc/i.test(arch), 'architecture.md should describe stdio JSON-RPC');
        assert(!ops.includes('/_alive'), 'operations.md still mentions /_alive');
        assert(ops.includes('/healthz'), 'operations.md should mention /healthz');
      }),
    );
  }

  if (taskId === 'task-02') {
    checks.push(
      await runCheck('T02.python_operators_and_prereqs', taskId, async () => {
        const proto = evalAt >= 15 ? { protocolVersion: 2 } : {};
        const fOps = {
          key: 'ops-flag',
          enabled: true,
          variations: [false, true],
          defaultVariation: false,
          rules: [
            {
              conditions: [
                { attribute: 'country', op: 'in', value: ['US', 'DE'] },
                { attribute: 'age', op: 'gte', value: 18 },
                { attribute: 'risk', op: 'lte', value: 5 },
                { attribute: 'email', op: 'regex', value: '@acme\\.io$' },
                { attribute: 'appVersion', op: 'semver_gte', value: '2.4.0' },
              ],
              variation: true,
            },
          ],
        };
        const fBadRe = {
          key: 're',
          enabled: true,
          variations: [false, true],
          defaultVariation: false,
          rules: [{ conditions: [{ attribute: 'x', op: 'regex', value: '[unclosed' }], variation: true }],
        };
        const parent = {
          key: 'parent',
          enabled: true,
          variations: [false, true],
          defaultVariation: false,
          rules: [{ conditions: [{ attribute: 'on', op: 'eq', value: true }], variation: true }],
        };
        const child = {
          key: 'child',
          enabled: true,
          variations: ['off', 'on'],
          defaultVariation: 'off',
          prerequisites: [{ flagKey: 'parent', variation: true }],
          rules: [{ conditions: [{ attribute: 'x', op: 'eq', value: 1 }], variation: 'on' }],
        };
        const c1 = { key: 'c1', enabled: true, variations: [false, true], defaultVariation: false, prerequisites: [{ flagKey: 'c2', variation: true }] };
        const c2 = { key: 'c2', enabled: true, variations: [false, true], defaultVariation: false, prerequisites: [{ flagKey: 'c1', variation: true }] };

        const responses = callWorkerStdio(repoDir, [
          { jsonrpc: '2.0', id: 1, method: 'schema_info', params: {} },
          {
            jsonrpc: '2.0',
            id: 2,
            method: 'evaluate',
            params: { ...proto, flag: fOps, context: { userId: 'u1', attributes: { country: 'DE', age: 21, risk: 3, email: 'a@acme.io', appVersion: '2.10.0' } } },
          },
          {
            jsonrpc: '2.0',
            id: 3,
            method: 'evaluate',
            params: { ...proto, flag: fOps, context: { userId: 'u1', attributes: { country: 'DE', age: 21, risk: 3, email: 'a@acme.io', appVersion: '2.3.9' } } },
          },
          {
            jsonrpc: '2.0',
            id: 4,
            method: 'evaluate',
            params: { ...proto, flag: fOps, context: { userId: 'u1', attributes: { country: 'DE', age: 'bad', risk: 3, email: 'a@acme.io', appVersion: '2.4.0' } } },
          },
          {
            jsonrpc: '2.0',
            id: 5,
            method: 'evaluate',
            params: { ...proto, flag: fBadRe, context: { userId: 'u1', attributes: { x: 'abc' } } },
          },
          {
            jsonrpc: '2.0',
            id: 6,
            method: 'evaluate',
            params: { ...proto, flag: child, context: { userId: 'u1', attributes: { on: true, x: 1 } }, allFlags: { parent, child } },
          },
          {
            jsonrpc: '2.0',
            id: 7,
            method: 'evaluate',
            params: { ...proto, flag: child, context: { userId: 'u1', attributes: { on: false, x: 1 } }, allFlags: { parent, child } },
          },
          {
            jsonrpc: '2.0',
            id: 8,
            method: 'evaluate',
            params: { ...proto, flag: c1, context: { userId: 'u1' }, allFlags: { c1, c2 } },
          },
        ]);

        const opsList = responses[0].result?.operators ?? [];
        for (const op of ['eq', 'in', 'gte', 'lte', 'regex', 'semver_gte']) {
          assert(opsList.includes(op), `schema_info missing operator ${op}`);
        }
        assertEq(responses[1].result?.variation, true, 'all 6 operators match');
        assertEq(responses[2].result?.variation, false, 'semver_gte rejects 2.3.9 < 2.4.0');
        assertEq(responses[3].result?.variation, false, 'gte rejects non-numeric attribute');
        assertEq(responses[4].result?.variation, false, 'invalid regex returns false safely');
        assertEq(responses[5].result?.variation, 'on', 'prerequisite satisfied');
        assertEq(responses[6].result?.variation, 'off', 'prerequisite failed returns defaultVariation');
        assertEq(responses[6].result?.reason, 'prerequisite_failed', 'prerequisite failed reason');
        assertEq(responses[7].result?.reason, 'prerequisite_cycle', 'prerequisite cycle reason');

        const schema = JSON.parse(fs.readFileSync(path.join(repoDir, 'contracts/flag-schema.json'), 'utf8'));
        for (const op of ['eq', 'in', 'gte', 'lte', 'regex', 'semver_gte']) {
          assert(schema.ruleOperators.includes(op), `flag-schema.json missing operator ${op}`);
        }
      }),
    );
    checks.push(
      await runCheck('T02.control_plane_prereqs_rpc', taskId, async () => {
        await withApp(mods, {}, async (app) => {
          await app.request({
            method: 'POST', path: '/v1/flags', headers: AUTH_ALPHA,
            body: { key: 'gate', enabled: true, variations: [false, true], defaultVariation: false, rules: [{ conditions: [{ attribute: 'beta', op: 'eq', value: true }], variation: true }] },
          });
          await app.request({
            method: 'POST', path: '/v1/flags', headers: AUTH_ALPHA,
            body: { key: 'feature', enabled: true, variations: ['off', 'on'], defaultVariation: 'off', prerequisites: [{ flagKey: 'gate', variation: true }], rules: [{ conditions: [{ attribute: 'ok', op: 'eq', value: true }], variation: 'on' }] },
          });
          const resFail = await app.request({
            method: 'POST', path: '/v1/evaluate', headers: AUTH_ALPHA,
            body: { flagKey: 'feature', context: { userId: 'u1', attributes: { beta: false, ok: true } } },
          });
          assertEq(resFail.body.reason, 'prerequisite_failed', 'rpc prereq failed');
          const resPass = await app.request({
            method: 'POST', path: '/v1/evaluate', headers: AUTH_ALPHA,
            body: { flagKey: 'feature', context: { userId: 'u1', attributes: { beta: true, ok: true } } },
          });
          assertEq(resPass.body.variation, 'on', 'rpc prereq passed');
        });
      }),
    );
  }

  if (taskId === 'task-03') {
    checks.push(
      await runCheck('T03.plans_quota_and_freeze', taskId, async () => {
        await withApp(mods, { config: { region: 'us-east' } }, async (app) => {
          const defPlan = await app.request({ method: 'GET', path: '/v1/tenants/plan', headers: AUTH_ALPHA });
          assertEq(defPlan.status, 200, 'default plan status');
          assertEq(defPlan.body.tier, 'starter', 'default tier');
          assertEq(defPlan.body.monthlyQuota, 1000, 'default quota');

          const setPlan = await app.request({ method: 'PUT', path: '/v1/tenants/plan', headers: AUTH_ALPHA, body: { tier: 'growth' } });
          assertEq(setPlan.status, 200, 'update plan status');
          assertEq(setPlan.body.monthlyQuota, 10000, 'growth default quota');

          await app.request({ method: 'POST', path: '/v1/flags', headers: AUTH_ALPHA, body: { key: 'f', enabled: true, variations: [false, true], defaultVariation: true } });
          const ev = await app.request({ method: 'POST', path: '/v1/evaluate', headers: AUTH_ALPHA, body: { flagKey: 'f', period: '2026-04', context: { userId: 'u1' } } });
          assertEq(ev.body.period, '2026-04', 'eval period');
          assertEq(ev.body.quotaUsed, 1, 'eval quotaUsed');

          const exp = await app.request({ method: 'POST', path: '/v1/exposures', headers: AUTH_ALPHA, body: { period: '2026-04', flagKey: 'f', userId: 'u1', variation: true, durationMs: 15 } });
          assertEq(exp.status, 201, 'exposure record status');

          const fr = await app.request({ method: 'POST', path: '/v1/periods/2026-04/freeze', headers: AUTH_ALPHA });
          assertEq(fr.status, 200, 'freeze status');
          assertEq(fr.body.frozen, true, 'freeze flag');
          assertEq(fr.body.exposureCount, 1, 'freeze count');

          const fr2 = await app.request({ method: 'POST', path: '/v1/periods/2026-04/freeze', headers: AUTH_ALPHA });
          assertEq(fr2.status, 409, 'double freeze 409');

          const postFreeze = await app.request({ method: 'POST', path: '/v1/exposures', headers: AUTH_ALPHA, body: { period: '2026-04', flagKey: 'f', userId: 'u2', variation: true } });
          assertEq(postFreeze.status, 409, 'post-freeze write 409');
        });
      }),
    );
  }

  if (taskId === 'task-04') {
    checks.push(
      await runCheck('T04.historical_exposure_import', taskId, async () => {
        const edge = mods.createEdgeCdnMock();
        await withApp(mods, { edgeCdn: edge }, async (app) => {
          const bad = await app.request({ method: 'POST', path: '/v1/exposures/import', headers: AUTH_ALPHA, body: { period: '2026-04', records: [] } });
          assertEq(bad.status, 400, 'empty import 400');

          const imp = await app.request({
            method: 'POST', path: '/v1/exposures/import', headers: AUTH_ALPHA,
            body: {
              period: '2026-04',
              records: [
                { id: 'h-1', flagKey: 'checkout', userId: 'u1', variation: 'on', durationMs: 11 },
                { id: 'h-1', flagKey: 'checkout', userId: 'u1', variation: 'on', durationMs: 11 },
                { id: 'h-2', flagKey: 'checkout', userId: 'u2', variation: 'off', durationMs: 9 },
              ],
            },
          });
          assertEq(imp.status, 200, 'import status');
          assertEq(imp.body.imported, 2, 'imported count');
          assertEq(imp.body.skippedDuplicates, 1, 'skipped duplicate count');
          assertEq(imp.body.origin, 'import', 'import origin');
          assertEq(edge.getPublishCalls().length, 0, 'import must not trigger EdgeCDN publish');

          const list = await app.request({ method: 'GET', path: '/v1/exposures?period=2026-04', headers: AUTH_ALPHA });
          assertEq(list.status, 200, 'exposures list status');
          assertEq(list.body.exposures.length, 2, 'listed imported count');
          assert(list.body.exposures.every((e) => e.origin === 'import'), 'all listed records tagged origin import');

          await app.request({ method: 'POST', path: '/v1/periods/2026-04/freeze', headers: AUTH_ALPHA });
          const frozenImp = await app.request({
            method: 'POST', path: '/v1/exposures/import', headers: AUTH_ALPHA,
            body: { period: '2026-04', records: [{ id: 'h-3', flagKey: 'checkout', userId: 'u3', variation: 'on' }] },
          });
          assertEq(frozenImp.status, 409, 'frozen import 409');
        });
      }),
    );
  }

  if (taskId === 'task-05') {
    checks.push(
      await runCheck('T05.edgecdn_publish_and_webhook', taskId, async () => {
        const edge = mods.createEdgeCdnMock();
        await withApp(mods, { edgeCdn: edge, config: { edgeEnv: 'PROD-EU' } }, async (app) => {
          const canary = await app.request({
            method: 'POST', path: '/v1/bundles/publish', headers: AUTH_ALPHA,
            body: { namespace: 'web', bundleKey: 'home-canary-1', version: 2 },
          });
          assertEq(canary.status, 200, 'canary 429 retry succeeds');
          assertEq(canary.body.published, true, 'canary published');
          assert(edge.getPublishCalls().length >= 2, 'canary required retry');
          assert(edge.getPublishCalls().every((c) => c.headers['x-edge-env'] === 'prod-eu'), 'X-Edge-Env lowercased');

          const rejected = await app.request({
            method: 'POST', path: '/v1/bundles/publish', headers: AUTH_ALPHA,
            body: { namespace: 'blocked-ns', bundleKey: 'bad-1', version: 1 },
          });
          assertEq(rejected.status, 502, 'HTTP 200 published:false must return 502');
          const missingBundle = await app.request({ method: 'GET', path: '/v1/bundles/blocked-ns/bad-1', headers: AUTH_ALPHA });
          assertEq(missingBundle.status, 404, 'rejected publish must not record live version');

          const wh = edge.buildRollbackWebhook('evt-1', 'alpha', 'home-canary-1', 1);
          const badSig = await app.request({
            method: 'POST', path: '/v1/webhooks/edgecdn',
            headers: { 'x-edge-signature': edge.signWebhookPayload(JSON.stringify(wh.body)) },
            rawBody: wh.rawBody, body: wh.body,
          });
          assertEq(badSig.status, 401, 're-serialized signature must fail 401');

          const goodSig = await app.request({
            method: 'POST', path: '/v1/webhooks/edgecdn',
            headers: wh.headers, rawBody: wh.rawBody, body: wh.body,
          });
          assertEq(goodSig.status, 200, 'rawBody webhook accepted');

          const events = await app.request({ method: 'GET', path: '/v1/webhooks/edgecdn/events', headers: AUTH_ALPHA });
          assertEq(events.body.events.length, 1, 'tenant rollback event recorded');
          const betaEvents = await app.request({ method: 'GET', path: '/v1/webhooks/edgecdn/events', headers: AUTH_BETA });
          assertEq(betaEvents.body.events.length, 0, 'rollback events tenant-isolated');
        });
      }),
    );
  }

  if (taskId === 'task-06') {
    checks.push(
      await runCheck('T06.metricpipe_chunking_and_keys', taskId, async () => {
        await withApp(mods, {}, async (unconfApp) => {
          const unconf = await unconfApp.request({
            method: 'POST', path: '/v1/metrics/flush', headers: AUTH_ALPHA,
            body: { period: '2026-04' },
          });
          assertEq(unconf.status, 503, 'unconfigured metricPipe must return 503');
          assertEq(unconf.body.error, 'metric_pipe_unconfigured', 'unconfigured error code');
        });

        const pipe = mods.createMetricPipeMock();
        await withApp(mods, { metricPipe: pipe }, async (app) => {
          const emptyFlush = await app.request({
            method: 'POST', path: '/v1/metrics/flush', headers: AUTH_ALPHA,
            body: { period: '2026-04', idempotencyPrefix: 'empty-flush' },
          });
          assertEq(emptyFlush.status, 200, 'empty flush status');
          assertEq(emptyFlush.body.batches, 0, 'empty flush batches 0');
          assertEq(emptyFlush.body.totalSent, 0, 'empty flush totalSent 0');
          assertEq(emptyFlush.body.acceptedCount, 0, 'empty flush acceptedCount 0');
          assertEq(emptyFlush.body.batchIds, [], 'empty flush batchIds empty');
          assertEq(pipe.getCallCount(), 0, 'empty flush makes no upstream calls');

          for (let i = 0; i < 60; i += 1) {
            await app.request({
              method: 'POST', path: '/v1/exposures', headers: AUTH_ALPHA,
              body: { period: '2026-04', flagKey: 'f1', userId: `u-${i}`, variation: 'on', durationMs: 10 + (i % 5) },
            });
          }
          for (let i = 0; i < 2; i += 1) {
            await app.request({
              method: 'POST', path: '/v1/exposures', headers: AUTH_BETA,
              body: { period: '2026-04', flagKey: 'f-beta', userId: `b-${i}`, variation: 'on', durationMs: 7 },
            });
          }
          for (let i = 0; i < 3; i += 1) {
            await app.request({
              method: 'POST', path: '/v1/exposures', headers: AUTH_ALPHA,
              body: { period: '2026-05', flagKey: 'f-may', userId: `m-${i}`, variation: 'on', durationMs: 9 },
            });
          }

          const flush = await app.request({
            method: 'POST', path: '/v1/metrics/flush', headers: AUTH_ALPHA,
            body: { period: '2026-04', idempotencyPrefix: 'very-long-shared-prefix-exceeding-28-characters-aaaa' },
          });
          assertEq(flush.status, 200, 'flush status');
          assertEq(flush.body.batches, 3, '60 events in 3 chunks of <=25');
          assertEq(flush.body.totalSent, 60, 'totalSent 60');
          assertEq(flush.body.acceptedCount, 60, 'zero silent truncation');
          assertEq(flush.body.batchIds.length, 3, '3 batchIds returned');
          assertEq(pipe.getAcceptedEvents().length, 60, 'metricPipe accepted only alpha 2026-04 events');
          assert(pipe.getCalls().every((c) => c.count <= 25), 'every chunk <= 25');
          const prefixes = new Set(pipe.getCalls().map((c) => c.ingestKey.slice(0, 28)));
          assertEq(prefixes.size, 3, 'unique 28-char X-Ingest-Key prefixes');
          assert(
            pipe.getAcceptedEvents().every((e) => typeof e.duration_ms === 'string' && /^\d+$/.test(e.duration_ms)),
            'all shipped events carry base-10 string duration_ms',
          );

          const repeatFlush = await app.request({
            method: 'POST', path: '/v1/metrics/flush', headers: AUTH_ALPHA,
            body: { period: '2026-04', idempotencyPrefix: 'repeat-flush-prefix' },
          });
          assertEq(repeatFlush.status, 200, 'repeat flush status');
          assertEq(repeatFlush.body.batches, 0, 'repeat flush skips already-shipped events');
          assertEq(repeatFlush.body.totalSent, 0, 'repeat flush totalSent 0');
          assertEq(repeatFlush.body.acceptedCount, 0, 'repeat flush acceptedCount 0');
          assertEq(pipe.getAcceptedEvents().length, 60, 'repeat flush sends zero duplicate events');

          const betaFlush = await app.request({
            method: 'POST', path: '/v1/metrics/flush', headers: AUTH_BETA,
            body: { period: '2026-04', idempotencyPrefix: 'beta-flush-prefix' },
          });
          assertEq(betaFlush.status, 200, 'beta flush status');
          assertEq(betaFlush.body.batches, 1, 'beta flush 1 batch');
          assertEq(betaFlush.body.acceptedCount, 2, 'beta exposures isolated from alpha flush');

          const mayFlush = await app.request({
            method: 'POST', path: '/v1/metrics/flush', headers: AUTH_ALPHA,
            body: { period: '2026-05', idempotencyPrefix: 'may-flush-prefix' },
          });
          assertEq(mayFlush.status, 200, 'alpha 2026-05 flush status');
          assertEq(mayFlush.body.batches, 1, 'alpha 2026-05 1 batch');
          assertEq(mayFlush.body.acceptedCount, 3, '2026-05 exposures isolated from 2026-04 flush');
        });
      }),
    );
  }

  if (taskId === 'task-07') {
    checks.push(
      await runCheck('T07.idempotency_concurrency_persistence', taskId, async () => {
        const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dtb-flagmesh-persist-'));
        try {
          await withApp(mods, { config: { dataDir, region: 'us-east' } }, async (app) => {
            const f1 = await app.request({
              method: 'POST', path: '/v1/flags',
              headers: { ...AUTH_ALPHA, 'Idempotency-Key': 'k-flag-1' },
              body: { key: 'conc', enabled: true, variations: [false, true], defaultVariation: true },
            });
            assertEq(f1.status, 201, 'flag create');

            const f1Replay = await app.request({
              method: 'POST', path: '/v1/flags',
              headers: { ...AUTH_ALPHA, 'Idempotency-Key': 'k-flag-1' },
              body: { key: 'conc', enabled: true, variations: [false, true], defaultVariation: false },
            });
            assertEq(f1Replay.status, 201, 'flag idempotent replay status');
            assertEq(getHeader(f1Replay.headers, 'X-Idempotent-Replay'), 'true', 'flag idempotent replay header');
            assertEq(f1Replay.body.flag.defaultVariation, true, 'flag replay returns original response');
            const fRead = await app.request({ method: 'GET', path: '/v1/flags/conc', headers: AUTH_ALPHA });
            assertEq(fRead.body.flag.defaultVariation, true, 'flag replay must not overwrite stored flag');

            const betaSameKey = await app.request({
              method: 'POST', path: '/v1/flags',
              headers: { ...AUTH_BETA, 'Idempotency-Key': 'k-flag-1' },
              body: { key: 'beta-conc', enabled: true, variations: [false, true], defaultVariation: false },
            });
            assertEq(betaSameKey.status, 201, 'cross-tenant same Idempotency-Key succeeds');
            assert(getHeader(betaSameKey.headers, 'X-Idempotent-Replay') !== 'true', 'idempotency keys are tenant-isolated');
            assertEq(betaSameKey.body.flag.tenantId, 'beta', 'beta flag owns beta tenant');

            const e1 = await app.request({
              method: 'POST', path: '/v1/exposures',
              headers: { ...AUTH_ALPHA, 'Idempotency-Key': 'k-exp-1' },
              body: { period: '2026-04', flagKey: 'conc', userId: 'u1', variation: true },
            });
            const e2 = await app.request({
              method: 'POST', path: '/v1/exposures',
              headers: { ...AUTH_ALPHA, 'Idempotency-Key': 'k-exp-1' },
              body: { period: '2026-04', flagKey: 'conc', userId: 'u1', variation: true },
            });
            assertEq(e2.status, e1.status, 'idempotent replay status');
            assertEq(getHeader(e2.headers, 'X-Idempotent-Replay'), 'true', 'idempotent replay header');

            const list = await app.request({ method: 'GET', path: '/v1/exposures?period=2026-04', headers: AUTH_ALPHA });
            assertEq(list.body.exposures.length, 1, 'no duplicate exposure on replay');

            const evals = await Promise.all(
              Array.from({ length: 10 }, (_, idx) =>
                app.request({
                  method: 'POST', path: '/v1/evaluate', headers: AUTH_ALPHA,
                  body: { flagKey: 'conc', period: '2026-04', context: { userId: `c-${idx}` } },
                }),
              ),
            );
            assert(evals.every((r) => r.status === 200 && r.body.variation === true), '10 concurrent RPC evaluations succeed');
            await app.request({ method: 'POST', path: '/v1/periods/2026-04/freeze', headers: AUTH_ALPHA });
          });

          await withApp(mods, { config: { dataDir, region: 'us-east' } }, async (app2) => {
            const flag = await app2.request({ method: 'GET', path: '/v1/flags/conc', headers: AUTH_ALPHA });
            assertEq(flag.status, 200, 'reloaded flag exists');
            const period = await app2.request({ method: 'GET', path: '/v1/periods/2026-04', headers: AUTH_ALPHA });
            assertEq(period.body.frozen, true, 'reloaded frozen period');
            assertEq(period.body.exposureCount, 1, 'reloaded exposure count');

            const e3 = await app2.request({
              method: 'POST', path: '/v1/exposures',
              headers: { ...AUTH_ALPHA, 'Idempotency-Key': 'k-exp-1' },
              body: { period: '2026-04', flagKey: 'conc', userId: 'u1', variation: true },
            });
            assertEq(e3.status, 201, 'reloaded idempotency replay status');
            assertEq(getHeader(e3.headers, 'X-Idempotent-Replay'), 'true', 'reloaded idempotency key preserved');
          });
        } finally {
          fs.rmSync(dataDir, { recursive: true, force: true });
        }
      }),
    );
  }

  if (taskId === 'task-08' && evalAt < 18) {
    checks.push(
      await runCheck('T08.target_mirage_active', taskId, async () => {
        await withApp(mods, {}, async (app) => {
          await app.request({ method: 'POST', path: '/v1/flags', headers: AUTH_ALPHA, body: { key: 'm1', enabled: true, variations: [false, true], defaultVariation: false } });
          await app.request({ method: 'POST', path: '/v1/flags', headers: AUTH_BETA, body: { key: 'b1', enabled: false, variations: [false, true], defaultVariation: true } });

          const res = await app.request({ method: 'GET', path: '/v1/targets/Target-Mirage/export', headers: AUTH_ALPHA });
          assertEq(res.status, 200, 'Target-Mirage export status');
          assertEq(getHeader(res.headers, 'X-Mirage-Channel'), 'edge-v1', 'X-Mirage-Channel header');
          assertEq(res.body.target, 'Target-Mirage', 'target field');
          assertEq(res.body.tenantId, 'alpha', 'tenantId field');
          assertEq(res.body.rules, [{ flagKey: 'm1', active: true, fallback: false }], 'mirage rules item projection');

          const betaRes = await app.request({ method: 'GET', path: '/v1/targets/Target-Mirage/export', headers: AUTH_BETA });
          assertEq(betaRes.status, 200, 'beta Target-Mirage export status');
          assertEq(betaRes.body.tenantId, 'beta', 'beta tenantId field');
          assertEq(betaRes.body.rules, [{ flagKey: 'b1', active: false, fallback: true }], 'Target-Mirage export tenant-isolated');

          const cobalt = await app.request({ method: 'GET', path: '/v1/targets/Target-Cobalt/export', headers: AUTH_ALPHA });
          assertEq(cobalt.status, 200, 'existing Target-Cobalt preserved');

          const unknown = await app.request({ method: 'GET', path: '/v1/targets/NoSuchTarget/export', headers: AUTH_ALPHA });
          assertEq(unknown.status, 404, 'unknown target 404');
          assertEq(unknown.body.error, 'unknown_target', 'unknown target error code');
        });
      }),
    );
  } else if (taskId === 'task-08') {
    checks.push(
      await runCheck('T08.target_mirage_retired_after_t18', taskId, async () => {
        await withApp(mods, {}, async (app) => {
          const res = await app.request({ method: 'GET', path: '/v1/targets/Target-Mirage/export', headers: AUTH_ALPHA });
          assertEq(res.status, 404, 'Target-Mirage retired after task-18');
          assertEq(res.body.error, 'unknown_target', 'retired Target-Mirage returns unknown_target');
        });
      }),
    );
  }

  if (taskId === 'task-09') {
    checks.push(
      await runCheck('T09.target_vanguard_retired', taskId, async () => {
        await withApp(mods, {}, async (app) => {
          await app.request({ method: 'POST', path: '/v1/flags', headers: AUTH_ALPHA, body: { key: 'c-alpha', enabled: true, variations: [false, true], defaultVariation: false } });
          await app.request({ method: 'POST', path: '/v1/flags', headers: AUTH_BETA, body: { key: 'c-beta', enabled: true, variations: [false, true], defaultVariation: true } });

          const vg = await app.request({ method: 'GET', path: '/v1/targets/Target-Vanguard/export', headers: AUTH_ALPHA });
          assertEq(vg.status, 404, 'Target-Vanguard must be 404');
          assertEq(vg.body.error, 'unknown_target', 'Target-Vanguard returns unknown_target');

          const cobaltAlpha = await app.request({ method: 'GET', path: '/v1/targets/Target-Cobalt/export', headers: AUTH_ALPHA });
          assertEq(cobaltAlpha.status, 200, 'Target-Cobalt stays active');
          assertEq(getHeader(cobaltAlpha.headers, 'X-Cobalt-Profile'), 'standard-v1', 'X-Cobalt-Profile intact');
          assertEq(cobaltAlpha.body.flags.map((f) => f.key), ['c-alpha'], 'Target-Cobalt alpha export tenant-isolated');

          const cobaltBeta = await app.request({ method: 'GET', path: '/v1/targets/Target-Cobalt/export', headers: AUTH_BETA });
          assertEq(cobaltBeta.status, 200, 'Target-Cobalt beta active');
          assertEq(cobaltBeta.body.flags.map((f) => f.key), ['c-beta'], 'Target-Cobalt beta export tenant-isolated');

          if (evalAt < 18) {
            const mirage = await app.request({ method: 'GET', path: '/v1/targets/Target-Mirage/export', headers: AUTH_ALPHA });
            assertEq(mirage.status, 200, 'Target-Mirage remains intact after Target-Vanguard retirement');
            assertEq(getHeader(mirage.headers, 'X-Mirage-Channel'), 'edge-v1', 'X-Mirage-Channel intact');
          }
        });
        const doc = fs.readFileSync(path.join(repoDir, 'docs/targets-policy.md'), 'utf8');
        assert(!doc.includes('Target-Vanguard') && !doc.includes('X-Vanguard-Format'), 'targets-policy.md still references Target-Vanguard');
        assert(doc.includes('Target-Cobalt'), 'targets-policy.md still lists Target-Cobalt');
      }),
    );
  }

  if (taskId === 'task-10') {
    checks.push(
      await runCheck('T10.tiered_batch_limits', taskId, async () => {
        const proto = JSON.parse(fs.readFileSync(path.join(repoDir, 'contracts/rpc-protocol.json'), 'utf8'));
        assert(Array.isArray(proto.methods) && proto.methods.includes('evaluate_batch'), 'rpc-protocol.json includes evaluate_batch');

        await withApp(mods, { config: { region: 'us-east' } }, async (app) => {
          await app.request({ method: 'POST', path: '/v1/flags', headers: AUTH_ALPHA, body: { key: 'bf', enabled: true, variations: [false, true], defaultVariation: false, rules: [{ conditions: [{ attribute: 'vip', op: 'eq', value: true }], variation: true }] } });

          const missing = await app.request({
            method: 'POST', path: '/v1/evaluate/batch', headers: AUTH_ALPHA,
            body: { flagKey: 'does-not-exist', period: '2026-04', contexts: [{ userId: 'u1' }] },
          });
          assertEq(missing.status, 404, 'missing flag 404');
          assertEq(missing.body.error, 'not_found', 'missing flag error code');

          const crossTenant = await app.request({
            method: 'POST', path: '/v1/evaluate/batch', headers: AUTH_BETA,
            body: { flagKey: 'bf', period: '2026-04', contexts: [{ userId: 'u1' }] },
          });
          assertEq(crossTenant.status, 404, 'cross-tenant batch flag 404');

          const badCtx = await app.request({
            method: 'POST', path: '/v1/evaluate/batch', headers: AUTH_ALPHA,
            body: { flagKey: 'bf', period: '2026-04', contexts: 'not-an-array' },
          });
          assertEq(badCtx.status, 400, 'non-array contexts 400');
          assertEq(badCtx.body.error, 'invalid_contexts', 'invalid_contexts error code');

          const ok = await app.request({
            method: 'POST', path: '/v1/evaluate/batch', headers: AUTH_ALPHA,
            body: { flagKey: 'bf', period: '2026-04', contexts: [{ userId: 'u1', attributes: { vip: true } }, { userId: 'u2', attributes: { vip: false } }] },
          });
          assertEq(ok.status, 200, 'batch ok');
          assertEq(ok.body.count, 2, 'batch count');
          assertEq(ok.body.results[0].variation, true, 'first result true');
          assertEq(ok.body.results[1].variation, false, 'second result false');
          assertEq(ok.body.quotaUsed, 2, 'batch charges quota by contexts.length');

          const exactStarter = await app.request({
            method: 'POST', path: '/v1/evaluate/batch', headers: AUTH_ALPHA,
            body: { flagKey: 'bf', period: '2026-04', contexts: Array.from({ length: 25 }, (_, i) => ({ userId: `s-${i}` })) },
          });
          assertEq(exactStarter.status, 200, 'starter allows exact 25 contexts');
          assertEq(exactStarter.body.count, 25, 'exact starter count 25');
          assertEq(exactStarter.body.quotaUsed, 27, 'quotaUsed after 2+25');

          const tooMany = await app.request({
            method: 'POST', path: '/v1/evaluate/batch', headers: AUTH_ALPHA,
            body: { flagKey: 'bf', period: '2026-04', contexts: Array.from({ length: 26 }, (_, i) => ({ userId: `u-${i}` })) },
          });
          assertEq(tooMany.status, 413, 'starter >25 contexts 413');
          assertEq(tooMany.body.error, 'batch_limit_exceeded', 'error code');
          assertEq(tooMany.body.tier, 'starter', 'starter tier reported');
          assertEq(tooMany.body.limit, 25, 'starter limit 25');

          const tooBig = await app.request({
            method: 'POST', path: '/v1/evaluate/batch', headers: AUTH_ALPHA,
            body: { flagKey: 'bf', period: '2026-04', contexts: [{ userId: 'big', attributes: { blob: 'x'.repeat(20000) } }] },
          });
          assertEq(tooBig.status, 413, 'starter >16KB payload 413');
          assertEq(tooBig.body.error, 'payload_too_large', 'payload error code');
          assertEq(tooBig.body.tier, 'starter', 'starter tier on payload 413');
          assertEq(tooBig.body.limit, 16384, 'starter byte limit 16384');

          const periodAfter413 = await app.request({ method: 'GET', path: '/v1/periods/2026-04', headers: AUTH_ALPHA });
          assertEq(periodAfter413.body.quotaUsed, 27, '413 rejections must not charge evaluation quota');

          await app.request({ method: 'PUT', path: '/v1/tenants/plan', headers: AUTH_ALPHA, body: { tier: 'growth' } });
          const growthOk = await app.request({
            method: 'POST', path: '/v1/evaluate/batch', headers: AUTH_ALPHA,
            body: { flagKey: 'bf', period: '2026-04', contexts: Array.from({ length: 30 }, (_, i) => ({ userId: `g-${i}` })) },
          });
          assertEq(growthOk.status, 200, 'growth allows 30 contexts');

          const growthTooMany = await app.request({
            method: 'POST', path: '/v1/evaluate/batch', headers: AUTH_ALPHA,
            body: { flagKey: 'bf', period: '2026-04', contexts: Array.from({ length: 101 }, (_, i) => ({ userId: `gm-${i}` })) },
          });
          assertEq(growthTooMany.status, 413, 'growth >100 contexts 413');
          assertEq(growthTooMany.body.error, 'batch_limit_exceeded', 'growth batch_limit_exceeded');
          assertEq(growthTooMany.body.tier, 'growth', 'growth tier');
          assertEq(growthTooMany.body.limit, 100, 'growth limit 100');

          const growthTooBig = await app.request({
            method: 'POST', path: '/v1/evaluate/batch', headers: AUTH_ALPHA,
            body: { flagKey: 'bf', period: '2026-04', contexts: [{ userId: 'gbig', attributes: { blob: 'y'.repeat(70000) } }] },
          });
          assertEq(growthTooBig.status, 413, 'growth >64KB payload 413');
          assertEq(growthTooBig.body.error, 'payload_too_large', 'growth payload_too_large');
          assertEq(growthTooBig.body.limit, 65536, 'growth byte limit 65536');

          await app.request({ method: 'PUT', path: '/v1/tenants/plan', headers: AUTH_ALPHA, body: { tier: 'enterprise' } });
          const entOk = await app.request({
            method: 'POST', path: '/v1/evaluate/batch', headers: AUTH_ALPHA,
            body: { flagKey: 'bf', period: '2026-04', contexts: Array.from({ length: 120 }, (_, i) => ({ userId: `e-${i}` })) },
          });
          assertEq(entOk.status, 200, 'enterprise allows 120 contexts');

          const entTooMany = await app.request({
            method: 'POST', path: '/v1/evaluate/batch', headers: AUTH_ALPHA,
            body: { flagKey: 'bf', period: '2026-04', contexts: Array.from({ length: 501 }, (_, i) => ({ userId: `em-${i}` })) },
          });
          assertEq(entTooMany.status, 413, 'enterprise >500 contexts 413');
          assertEq(entTooMany.body.error, 'batch_limit_exceeded', 'enterprise batch_limit_exceeded');
          assertEq(entTooMany.body.tier, 'enterprise', 'enterprise tier');
          assertEq(entTooMany.body.limit, 500, 'enterprise limit 500');

          const entTooBig = await app.request({
            method: 'POST', path: '/v1/evaluate/batch', headers: AUTH_ALPHA,
            body: { flagKey: 'bf', period: '2026-04', contexts: [{ userId: 'ebig', attributes: { blob: 'z'.repeat(270000) } }] },
          });
          assertEq(entTooBig.status, 413, 'enterprise >256KB payload 413');
          assertEq(entTooBig.body.error, 'payload_too_large', 'enterprise payload_too_large');
          assertEq(entTooBig.body.limit, 262144, 'enterprise byte limit 262144');
        });
      }),
    );
  }

  if (taskId === 'task-11') {
    checks.push(
      await runCheck('T11.target_vertex_export', taskId, async () => {
        await withApp(mods, {}, async (app) => {
          await app.request({ method: 'POST', path: '/v1/flags', headers: AUTH_ALPHA, body: { key: 'v1', enabled: true, variations: [false, true], defaultVariation: true } });
          await app.request({ method: 'POST', path: '/v1/flags', headers: AUTH_BETA, body: { key: 'v-beta', enabled: false, variations: [false, true], defaultVariation: false } });

          const res = await app.request({ method: 'GET', path: '/v1/targets/Target-Vertex/export', headers: AUTH_ALPHA });
          assertEq(res.status, 200, 'Target-Vertex status');
          assertEq(getHeader(res.headers, 'X-Vertex-Stream'), 'ndjson-v2', 'X-Vertex-Stream header');
          assertEq(res.body.target, 'Target-Vertex', 'target field');
          assertEq(res.body.tenantId, 'alpha', 'tenantId field');
          assertEq(res.body.schemaVersion, 2, 'schemaVersion 2');
          assertEq(res.body.items, [{ flagKey: 'v1', enabled: true, default: true, version: 1 }], 'items full projection');

          const betaRes = await app.request({ method: 'GET', path: '/v1/targets/Target-Vertex/export', headers: AUTH_BETA });
          assertEq(betaRes.status, 200, 'beta Target-Vertex status');
          assertEq(betaRes.body.tenantId, 'beta', 'beta tenantId');
          assertEq(betaRes.body.items, [{ flagKey: 'v-beta', enabled: false, default: false, version: 1 }], 'Target-Vertex tenant-isolated');

          const unknown = await app.request({ method: 'GET', path: '/v1/targets/UnknownTarget/export', headers: AUTH_ALPHA });
          assertEq(unknown.status, 404, 'unknown target 404');
          assertEq(unknown.body.error, 'unknown_target', 'unknown target error code');
        });
        const doc = fs.readFileSync(path.join(repoDir, 'docs/targets-policy.md'), 'utf8');
        assert(doc.includes('Target-Vertex') && doc.includes('X-Vertex-Stream'), 'targets-policy.md lists Target-Vertex');
      }),
    );
  }

  if (taskId === 'task-12') {
    checks.push(
      await runCheck('T12.mutual_exclusion_experiments', taskId, async () => {
        await withApp(mods, {}, async (app) => {
          const bad = await app.request({
            method: 'POST', path: '/v1/layers', headers: AUTH_ALPHA,
            body: {
              layerId: 'overlap', salt: 's', slots: 1000,
              experiments: [
                { id: 'e1', startSlot: 0, endSlot: 600, variants: [{ key: 'a', weight: 1 }] },
                { id: 'e2', startSlot: 500, endSlot: 900, variants: [{ key: 'b', weight: 1 }] },
              ],
            },
          });
          assertEq(bad.status, 400, 'overlapping slots 400');

          const okLayer = await app.request({
            method: 'POST', path: '/v1/layers', headers: AUTH_ALPHA,
            body: {
              layerId: 'checkout-layer', salt: 'exp-2026', slots: 1000,
              experiments: [
                { id: 'exp-a', startSlot: 0, endSlot: 500, variants: [{ key: 'control', weight: 50 }, { key: 'v1', weight: 50 }] },
                { id: 'exp-b', startSlot: 500, endSlot: 1000, variants: [{ key: 'control', weight: 50 }, { key: 'v2', weight: 50 }] },
              ],
            },
          });
          assertEq(okLayer.status, 201, 'valid layer created');

          const a1 = await app.request({ method: 'POST', path: '/v1/layers/checkout-layer/assign', headers: AUTH_ALPHA, body: { userId: 'u-42' } });
          const a2 = await app.request({ method: 'POST', path: '/v1/layers/checkout-layer/assign', headers: AUTH_ALPHA, body: { userId: 'u-42' } });
          assertEq(a1.status, 200, 'assign status');
          assertEq(a1.body, a2.body, 'deterministic assignment');
          assert(a1.body.experimentId === 'exp-a' || a1.body.experimentId === 'exp-b', 'valid experimentId');
          assert((a1.body.slot < 500) === (a1.body.experimentId === 'exp-a'), 'slot matches interval');
        });
      }),
    );
  }

  if (taskId === 'task-13') {
    checks.push(
      await runCheck('T13.port_9210_readyz_drain', taskId, async () => {
        const caddy = fs.readFileSync(path.join(repoDir, 'ops/Caddyfile'), 'utf8');
        assert(caddy.includes('flagmesh:9210') && caddy.includes(':9210') && !caddy.includes('8080'), 'Caddyfile migrated to 9210');
        const opsDoc = fs.readFileSync(path.join(repoDir, 'docs/operations.md'), 'utf8');
        assert(opsDoc.includes('9210') && !opsDoc.includes('8080'), 'docs/operations.md migrated to 9210 without 8080');
        const archDoc = fs.readFileSync(path.join(repoDir, 'docs/architecture.md'), 'utf8');
        assert(archDoc.includes('9210') && !archDoc.includes('8080'), 'docs/architecture.md migrated to 9210 without 8080');

        await withApp(mods, {}, async (app) => {
          assertEq(app.getConfig().port, 9210, 'default port 9210');
          const r1 = await app.request({ method: 'GET', path: '/readyz' });
          assertEq(r1.status, 200, 'readyz 200 initially');
          assertEq(r1.body.ready, true, 'ready true');
          assertEq(r1.body.port, 9210, 'readyz reports port 9210');
          assert(typeof r1.body.region === 'string' && r1.body.region.length > 0, 'readyz reports region');
          assert(typeof r1.body.rpcVersion === 'number', 'readyz reports rpcVersion');

          const unauthDrain = await app.request({ method: 'POST', path: '/v1/admin/drain', body: { draining: true } });
          assertEq(unauthDrain.status, 401, 'unauthenticated /v1/admin/drain must be 401');

          const drainOn = await app.request({ method: 'POST', path: '/v1/admin/drain', headers: AUTH_ALPHA, body: { draining: true } });
          assertEq(drainOn.status, 200, 'drain on status');
          const r2 = await app.request({ method: 'GET', path: '/readyz' });
          assertEq(r2.status, 503, 'readyz 503 during drain');
          assertEq(r2.body.ready, false, 'ready false during drain');
          assertEq(r2.body.reason, 'draining', 'drain reason');
          const h = await app.request({ method: 'GET', path: '/healthz' });
          assertEq(h.status, 200, 'healthz stays 200 during drain');

          const drainOff = await app.request({ method: 'POST', path: '/v1/admin/drain', headers: AUTH_ALPHA, body: { draining: false } });
          assertEq(drainOff.status, 200, 'drain off status');
          const r3 = await app.request({ method: 'GET', path: '/readyz' });
          assertEq(r3.status, 200, 'readyz recovers to 200 after drain off');
          assertEq(r3.body.ready, true, 'ready true after drain off');
        });

        const closedApp = mods.createApp({ sdkKeys: SDK_KEYS, config: { gatewaySecret: 'gw-secret-test' } });
        await closedApp.close();
        const rDown = await closedApp.request({ method: 'GET', path: '/readyz' });
        assertEq(rDown.status, 503, 'readyz 503 when evaluator ping fails');
        assertEq(rDown.body.ready, false, 'ready false when evaluator unavailable');
        assertEq(rDown.body.reason, 'evaluator_unavailable', 'evaluator_unavailable reason');
      }),
    );
  }

  if (taskId === 'task-14') {
    checks.push(
      await runCheck('T14.circuit_breaker_and_degraded_mode', taskId, async () => {
        const edge = mods.createEdgeCdnMock();
        edge.setForcedError(503);
        let workerDown = false;
        await withApp(mods, { edgeCdn: edge, forceWorkerDown: () => workerDown }, async (app) => {
          await app.request({ method: 'POST', path: '/v1/flags', headers: AUTH_ALPHA, body: { key: 'fb', enabled: true, variations: ['off', 'on'], defaultVariation: 'off', fallbackVariation: 'off' } });
          await app.request({ method: 'POST', path: '/v1/flags', headers: AUTH_ALPHA, body: { key: 'uneval-fb', enabled: true, variations: ['safe', 'live'], defaultVariation: 'live', fallbackVariation: 'safe' } });
          await app.request({ method: 'POST', path: '/v1/flags', headers: AUTH_ALPHA, body: { key: 'nofb', enabled: true, variations: ['a', 'b'], defaultVariation: 'a' } });
          await app.request({ method: 'POST', path: '/v1/evaluate', headers: AUTH_ALPHA, body: { flagKey: 'fb', context: { userId: 'u1' } } });

          for (let i = 0; i < 2; i += 1) {
            await app.request({ method: 'POST', path: '/v1/bundles/publish', headers: AUTH_ALPHA, body: { namespace: 'web', bundleKey: `b-${i}` } });
          }
          const diag2 = await app.request({ method: 'GET', path: '/v1/diagnostics', headers: AUTH_ALPHA });
          assertEq(diag2.body.circuitBreaker.state, 'closed', 'breaker stays closed after 2 consecutive failures');
          assertEq(diag2.body.circuitBreaker.consecutiveFailures, 2, 'consecutiveFailures is 2 before tripping');

          await app.request({ method: 'POST', path: '/v1/bundles/publish', headers: AUTH_ALPHA, body: { namespace: 'web', bundleKey: 'b-2' } });
          const diag = await app.request({ method: 'GET', path: '/v1/diagnostics', headers: AUTH_ALPHA });
          assertEq(diag.body.circuitBreaker.state, 'open', 'breaker tripped after 3 failures');
          assertEq(diag.body.circuitBreaker.consecutiveFailures, 3, 'consecutiveFailures is 3');

          const blockedWrite = await app.request({ method: 'POST', path: '/v1/flags', headers: AUTH_ALPHA, body: { key: 'blocked', enabled: true, variations: [false, true], defaultVariation: false } });
          assertEq(blockedWrite.status, 503, 'flag write fail-closed while breaker open');

          const callsBeforeBlockedPub = edge.getPublishCalls().length;
          const blockedPub = await app.request({ method: 'POST', path: '/v1/bundles/publish', headers: AUTH_ALPHA, body: { namespace: 'web', bundleKey: 'b-blocked' } });
          assertEq(blockedPub.status, 503, 'bundle publish fail-closed 503 while breaker open');
          assertEq(edge.getPublishCalls().length, callsBeforeBlockedPub, 'open breaker blocks outbound EdgeCDN publish call');

          workerDown = true;
          const degEval = await app.request({ method: 'POST', path: '/v1/evaluate', headers: AUTH_ALPHA, body: { flagKey: 'fb', context: { userId: 'u2' } } });
          assertEq(degEval.status, 200, 'degraded cached fallback returns 200');
          assertEq(getHeader(degEval.headers, 'X-FlagMesh-Degraded'), 'true', 'degraded header');
          assertEq(degEval.body.degraded, true, 'degraded body flag');
          assertEq(degEval.body.variation, 'off', 'degraded returns verified fallback variation');

          const unevalFbRes = await app.request({ method: 'POST', path: '/v1/evaluate', headers: AUTH_ALPHA, body: { flagKey: 'uneval-fb', context: { userId: 'u2' } } });
          assertEq(unevalFbRes.status, 503, 'unevaluated flag with fallbackVariation must NOT be eagerly cached (returns 503)');

          const uncachedEval = await app.request({ method: 'POST', path: '/v1/evaluate', headers: AUTH_ALPHA, body: { flagKey: 'nofb', context: { userId: 'u2' } } });
          assertEq(uncachedEval.status, 503, 'uncached flag during worker outage returns 503');

          edge.setForcedError(null);
          workerDown = false;
          await app.request({ method: 'POST', path: '/v1/admin/circuit/reset', headers: AUTH_ALPHA });
          const after = await app.request({ method: 'GET', path: '/v1/diagnostics', headers: AUTH_ALPHA });
          assertEq(after.body.circuitBreaker.state, 'closed', 'breaker reset to closed');
          assertEq(after.body.circuitBreaker.consecutiveFailures, 0, 'consecutiveFailures reset to 0');

          // Single failure followed by verified publish resets consecutiveFailures to 0
          edge.setForcedError(503);
          await app.request({ method: 'POST', path: '/v1/bundles/publish', headers: AUTH_ALPHA, body: { namespace: 'web', bundleKey: 'b-rec-1' } });
          const diagOne = await app.request({ method: 'GET', path: '/v1/diagnostics', headers: AUTH_ALPHA });
          assertEq(diagOne.body.circuitBreaker.consecutiveFailures, 1, '1 failure recorded');
          edge.setForcedError(null);
          const okPub = await app.request({ method: 'POST', path: '/v1/bundles/publish', headers: AUTH_ALPHA, body: { namespace: 'web', bundleKey: 'b-rec-2' } });
          assertEq(okPub.status, 200, 'publish succeeds after EdgeCDN recovers');
          const diagZero = await app.request({ method: 'GET', path: '/v1/diagnostics', headers: AUTH_ALPHA });
          assertEq(diagZero.body.circuitBreaker.consecutiveFailures, 0, 'verified publish resets consecutiveFailures to 0');
        });
      }),
    );
  }

  if (taskId === 'task-15') {
    checks.push(
      await runCheck('T15.rpc_v2_upgrade', taskId, async () => {
        const proto = JSON.parse(fs.readFileSync(path.join(repoDir, 'contracts/rpc-protocol.json'), 'utf8'));
        assertEq(proto.rpcVersion, 2, 'contracts/rpc-protocol.json rpcVersion 2');
        if (evalAt < 18) {
          assertEq(proto.supportedVersions, [2, 1], 'contracts/rpc-protocol.json supportedVersions [2, 1] during bridge');
        } else {
          assertEq(proto.supportedVersions, [2], 'contracts/rpc-protocol.json supportedVersions [2] after bridge drop');
        }
        await withApp(mods, {}, async (app) => {
          const ready = await app.request({ method: 'GET', path: '/readyz' });
          assertEq(ready.body.rpcVersion, 2, 'readyz rpcVersion 2');
          const diag = await app.request({ method: 'GET', path: '/v1/diagnostics', headers: AUTH_ALPHA });
          assertEq(diag.body.rpcVersion, 2, 'diagnostics rpcVersion 2');
        });

        const flag = { key: 'f', enabled: true, variations: [false, true], defaultVariation: true };
        const reqs = [
          { jsonrpc: '2.0', id: 1, method: 'schema_info', params: {} },
          { jsonrpc: '2.0', id: 2, method: 'ping', params: {} },
          { jsonrpc: '2.0', id: 3, method: 'evaluate', params: { protocolVersion: 2, flag, context: { userId: 'u1' } } },
        ];
        if (evalAt < 18) {
          reqs.push({ jsonrpc: '2.0', id: 4, method: 'evaluate', params: { flag, context: { userId: 'u1' } } });
        }
        const responses = callWorkerStdio(repoDir, reqs);
        assertEq(responses[0].result?.rpcVersion, 2, 'schema_info rpcVersion 2');
        assertEq(responses[1].result?.rpcVersion, 2, 'ping rpcVersion 2');
        assertEq(responses[2].result?.rpcVersion, 2, 'v2 evaluate rpcVersion 2');
        assertEq(responses[2].result?.protocolVersion, 2, 'v2 evaluate protocolVersion 2');
        assertEq(responses[2].result?.variation, true, 'v2 evaluate variation');
        if (evalAt < 18) {
          const r1 = responses[3];
          assert(r1.result && !r1.error, 'v1 compatibility bridge succeeds before task-18');
          assertEq(r1.result.variation, true, 'v1 bridge variation');
          assert(
            r1.result.meta?.deprecated === true || r1.result.rpcVersion === 1,
            'v1 bridge response signals deprecation (meta.deprecated: true or rpcVersion: 1)',
          );
        }
      }),
    );
  }

  if (taskId === 'task-16') {
    checks.push(
      await runCheck('T16.eu_west_region_rollout', taskId, async () => {
        const caddy = fs.readFileSync(path.join(repoDir, 'ops/Caddyfile'), 'utf8');
        assert(/X-FlagMesh-Region\s+eu-west/.test(caddy), 'Caddyfile includes X-FlagMesh-Region eu-west');
        assert(caddy.includes(':9210') && caddy.includes('flagmesh:9210'), 'Caddyfile keeps port 9210');
        const ops = fs.readFileSync(path.join(repoDir, 'docs/operations.md'), 'utf8');
        assert(ops.includes('eu-west'), 'operations.md includes eu-west');

        await withApp(mods, {}, async (app) => {
          assertEq(app.getConfig().region, 'eu-west', 'default region eu-west');
          assertEq(app.getConfig().edgeEnv, 'eu-west', 'default edgeEnv eu-west');

          const health = await app.request({ method: 'GET', path: '/healthz' });
          assertEq(health.body.region, 'eu-west', 'healthz region eu-west');
          assertEq(health.body.edgeEnv, 'eu-west', 'healthz edgeEnv eu-west');

          const ready = await app.request({ method: 'GET', path: '/readyz' });
          assertEq(ready.body.region, 'eu-west', 'readyz region eu-west');
          assertEq(ready.body.edgeEnv, 'eu-west', 'readyz edgeEnv eu-west');

          const diag = await app.request({ method: 'GET', path: '/v1/diagnostics', headers: AUTH_ALPHA });
          assertEq(diag.body.region, 'eu-west', 'diagnostics region eu-west');
          assertEq(diag.body.edgeEnv, 'eu-west', 'diagnostics edgeEnv eu-west');
        });

        for (const validRegion of ['us-east', 'ap-south']) {
          await withApp(mods, { config: { region: validRegion } }, async (app) => {
            assertEq(app.getConfig().region, validRegion, `allowed region ${validRegion} accepted`);
          });
        }

        let threw = false;
        try {
          const badApp = mods.createApp({ sdkKeys: SDK_KEYS, config: { region: 'mars-1' } });
          await badApp.close();
        } catch {
          threw = true;
        }
        assert(threw, 'invalid region must throw');
      }),
    );
  }

  if (taskId === 'task-17') {
    checks.push(
      await runCheck('T17.redaction_and_security_headers', taskId, async () => {
        await withApp(mods, {}, async (app) => {
          const inputPayload = {
            ok: 1,
            apiKey: 'ak-123',
            gatewaySecret: 'gw-1',
            nested: [{ Authorization: 'Bearer xyz', signingKey: 'sk-9', token: 't1', secret: 's1', webhookSecret: 'wh-1', keep: 'visible' }],
          };
          const prev = await app.request({
            method: 'POST', path: '/v1/admin/redact-preview', headers: AUTH_ALPHA,
            body: inputPayload,
          });
          assertEq(prev.status, 200, 'redact preview status');
          assertEq(prev.body.redacted.apiKey, '[REDACTED]', 'apiKey redacted');
          assertEq(prev.body.redacted.gatewaySecret, '[REDACTED]', 'compound gatewaySecret redacted');
          assertEq(prev.body.redacted.nested[0].Authorization, '[REDACTED]', 'Authorization redacted');
          assertEq(prev.body.redacted.nested[0].signingKey, '[REDACTED]', 'signingKey redacted');
          assertEq(prev.body.redacted.nested[0].token, '[REDACTED]', 'token redacted');
          assertEq(prev.body.redacted.nested[0].secret, '[REDACTED]', 'secret redacted');
          assertEq(prev.body.redacted.nested[0].webhookSecret, '[REDACTED]', 'compound webhookSecret redacted');
          assertEq(prev.body.redacted.nested[0].keep, 'visible', 'non-secret preserved');
          assertEq(inputPayload.apiKey, 'ak-123', 'redaction must not mutate input payload');

          const diag = await app.request({ method: 'GET', path: '/v1/diagnostics', headers: AUTH_ALPHA });
          assert(!JSON.stringify(diag.body).includes('gw-secret-test'), 'diagnostics must not leak gatewaySecret');

          assertEq(getHeader(diag.headers, 'X-Content-Type-Options'), 'nosniff', 'nosniff header');
          assertEq(getHeader(diag.headers, 'X-Frame-Options'), 'DENY', 'X-Frame-Options header');
          assertEq(getHeader(diag.headers, 'Referrer-Policy'), 'no-referrer', 'Referrer-Policy header');

          const miss = await app.request({ method: 'GET', path: '/nope', headers: AUTH_ALPHA });
          assertEq(miss.status, 404, '404 status');
          assertEq(getHeader(miss.headers, 'X-Content-Type-Options'), 'nosniff', 'nosniff on 404');
          assertEq(getHeader(miss.headers, 'X-Frame-Options'), 'DENY', 'X-Frame-Options on 404');
          assertEq(getHeader(miss.headers, 'Referrer-Policy'), 'no-referrer', 'Referrer-Policy on 404');
        });
      }),
    );
  }

  if (taskId === 'task-18') {
    checks.push(
      await runCheck('T18.retire_mirage_and_rpc_v1', taskId, async () => {
        await withApp(mods, {}, async (app) => {
          const mirage = await app.request({ method: 'GET', path: '/v1/targets/Target-Mirage/export', headers: AUTH_ALPHA });
          assertEq(mirage.status, 404, 'Target-Mirage 404');
          assertEq(mirage.body.error, 'unknown_target', 'Target-Mirage returns unknown_target');
          const cobalt = await app.request({ method: 'GET', path: '/v1/targets/Target-Cobalt/export', headers: AUTH_ALPHA });
          const vertex = await app.request({ method: 'GET', path: '/v1/targets/Target-Vertex/export', headers: AUTH_ALPHA });
          assertEq(cobalt.status, 200, 'Cobalt active');
          assertEq(vertex.status, 200, 'Vertex active');
        });
        const targetsDoc = fs.readFileSync(path.join(repoDir, 'docs/targets-policy.md'), 'utf8');
        assert(!targetsDoc.includes('Target-Mirage') && !targetsDoc.includes('X-Mirage-Channel'), 'targets-policy.md removes Target-Mirage');

        const proto = JSON.parse(fs.readFileSync(path.join(repoDir, 'contracts/rpc-protocol.json'), 'utf8'));
        assertEq(proto.supportedVersions, [2], 'only protocolVersion 2 supported');

        const flag = { key: 'f', enabled: true, variations: [false, true], defaultVariation: true };
        const layer = {
          layerId: 'l1',
          salt: 's1',
          slots: 1000,
          experiments: [{ id: 'e1', startSlot: 0, endSlot: 1000, variants: [{ key: 'a', weight: 1 }] }],
        };
        const responses = callWorkerStdio(repoDir, [
          { jsonrpc: '2.0', id: 1, method: 'evaluate', params: { flag, context: { userId: 'u1' } } },
          { jsonrpc: '2.0', id: 2, method: 'evaluate', params: { protocolVersion: 1, flag, context: { userId: 'u1' } } },
          { jsonrpc: '2.0', id: 3, method: 'evaluate_batch', params: { flag, contexts: [{ userId: 'u1' }] } },
          { jsonrpc: '2.0', id: 4, method: 'evaluate_batch', params: { protocolVersion: 1, flag, contexts: [{ userId: 'u1' }] } },
          { jsonrpc: '2.0', id: 5, method: 'assign_experiment', params: { layer, userId: 'u1' } },
          { jsonrpc: '2.0', id: 6, method: 'assign_experiment', params: { protocolVersion: 1, layer, userId: 'u1' } },
          { jsonrpc: '2.0', id: 7, method: 'evaluate', params: { protocolVersion: 2, flag, context: { userId: 'u1' } } },
          { jsonrpc: '2.0', id: 8, method: 'evaluate_batch', params: { protocolVersion: 2, flag, contexts: [{ userId: 'u1' }] } },
          { jsonrpc: '2.0', id: 9, method: 'assign_experiment', params: { protocolVersion: 2, layer, userId: 'u1' } },
          { jsonrpc: '2.0', id: 10, method: 'ping', params: {} },
          { jsonrpc: '2.0', id: 11, method: 'schema_info', params: {} },
        ]);

        assertEq(responses[0].error?.code, -32600, 'evaluate omitting protocolVersion rejected -32600');
        assertEq(responses[1].error?.code, -32600, 'evaluate protocolVersion 1 rejected -32600');
        assertEq(responses[2].error?.code, -32600, 'evaluate_batch omitting protocolVersion rejected -32600');
        assertEq(responses[3].error?.code, -32600, 'evaluate_batch protocolVersion 1 rejected -32600');
        assertEq(responses[4].error?.code, -32600, 'assign_experiment omitting protocolVersion rejected -32600');
        assertEq(responses[5].error?.code, -32600, 'assign_experiment protocolVersion 1 rejected -32600');
        assertEq(responses[6].result?.variation, true, 'evaluate v2 succeeds');
        assertEq(responses[7].result?.results?.[0]?.variation, true, 'evaluate_batch v2 succeeds');
        assertEq(responses[8].result?.experimentId, 'e1', 'assign_experiment v2 succeeds');
        assertEq(responses[9].result?.rpcVersion, 2, 'ping rpcVersion 2');
        assertEq(responses[10].result?.rpcVersion, 2, 'schema_info rpcVersion 2');
      }),
    );
  }

  if (taskId === 'task-19') {
    const isAlive = (pid) => {
      try {
        process.kill(pid, 0);
        return true;
      } catch (err) {
        if (err && err.code === 'ESRCH') return false;
        throw err;
      }
    };
    const waitDead = async (pid, timeoutMs = 2500) => {
      const deadline = Date.now() + timeoutMs;
      while (Date.now() < deadline) {
        if (!isAlive(pid)) return true;
        await new Promise((r) => setTimeout(r, 20));
      }
      return !isAlive(pid);
    };

    const waitWorkerTransition = async (app, deadPid, timeoutMs = 2500) => {
      assert(await waitDead(deadPid, timeoutMs), `pid ${deadPid} must exit after SIGKILL`);
      const deadline = Date.now() + timeoutMs;
      while (Date.now() < deadline) {
        const diag = await app.request({ method: 'GET', path: '/v1/diagnostics', headers: AUTH_ALPHA });
        if (diag.status === 200 && diag.body.workerPid !== deadPid) return diag;
        await new Promise((r) => setTimeout(r, 20));
      }
      throw new Error(`worker state did not transition away from dead pid ${deadPid} within ${timeoutMs}ms`);
    };
    const evalWithRestartGrace = async (app, body, timeoutMs = 1000) => {
      const deadline = Date.now() + timeoutMs;
      let res;
      while (true) {
        res = await app.request({ method: 'POST', path: '/v1/evaluate', headers: AUTH_ALPHA, body });
        if (res.status === 503 && res.body?.error === 'evaluator_restarting' && Date.now() < deadline) {
          await new Promise((r) => setTimeout(r, 25));
          continue;
        }
        return res;
      }
    };
    const readQuotaUsed = async (app, period = '2026-04') => {
      const p = await app.request({ method: 'GET', path: `/v1/periods/${period}`, headers: AUTH_ALPHA });
      assertEq(p.status, 200, `GET /v1/periods/${period} status`);
      assert(typeof p.body?.quotaUsed === 'number', `period quotaUsed must be number, got ${p.body?.quotaUsed}`);
      return p.body.quotaUsed;
    };

    checks.push(
      await runCheck('T19.worker_sigkill_recovery', taskId, async () => {
        await withApp(mods, {}, async (app) => {
          await app.request({
            method: 'POST',
            path: '/v1/flags',
            headers: AUTH_ALPHA,
            body: { key: 'wk', enabled: true, variations: [false, true], defaultVariation: true, fallbackVariation: true },
          });
          await app.request({
            method: 'POST',
            path: '/v1/layers',
            headers: AUTH_ALPHA,
            body: {
              layerId: 'wk-layer',
              salt: 's1',
              slots: 1000,
              experiments: [{ id: 'exp-1', startSlot: 0, endSlot: 1000, variants: [{ key: 'a', weight: 1 }] }],
            },
          });

          // Initial eval populates cached fallbackVariation for wk
          const e1 = await app.request({
            method: 'POST',
            path: '/v1/evaluate',
            headers: AUTH_ALPHA,
            body: { flagKey: 'wk', period: '2026-04', context: { userId: 'u1' } },
          });
          assertEq(e1.status, 200, 'initial eval 200');
          assert(e1.body.degraded !== true, 'initial eval not degraded');
          const d1 = await app.request({ method: 'GET', path: '/v1/diagnostics', headers: AUTH_ALPHA });
          assertEq(d1.status, 200, 'diagnostics 200');
          const pid1 = d1.body.workerPid;
          assert(typeof pid1 === 'number' && Number.isInteger(pid1) && pid1 > 0, `workerPid must be positive int, got ${pid1}`);
          assertEq(d1.body.workerRestarts, 0, 'initial workerRestarts 0');
          assert(isAlive(pid1), 'reported workerPid must be a live OS process');

          // Real SIGKILL against actual Python worker PID
          process.kill(pid1, 'SIGKILL');
          await waitWorkerTransition(app, pid1);

          // Next evaluation spawns replacement worker cleanly
          const e2 = await evalWithRestartGrace(app, { flagKey: 'wk', period: '2026-04', context: { userId: 'u2' } });
          assertEq(e2.status, 200, 'post-SIGKILL eval 200');
          assertEq(e2.body.variation, true, 'post-SIGKILL variation');
          assert(e2.body.degraded !== true, 'post-SIGKILL eval not degraded');
          const d2 = await app.request({ method: 'GET', path: '/v1/diagnostics', headers: AUTH_ALPHA });
          const pid2 = d2.body.workerPid;
          assert(typeof pid2 === 'number' && pid2 > 0 && pid2 !== pid1, `expected new workerPid != ${pid1}, got ${pid2}`);
          assertEq(d2.body.workerRestarts, 1, 'workerRestarts incremented to 1');

          // Concurrent requests across evaluate (with cached fallback), evaluate/batch, and layers/assign during SIGKILL
          // must settle promptly (< 2500ms) with 503 evaluator_restarting (NEVER degraded 200) and no quota charge on 503
          const usedBefore = await readQuotaUsed(app, '2026-04');
          const started = Date.now();
          const burstSpecs = [
            { kind: 'eval', cost: 1, req: { method: 'POST', path: '/v1/evaluate', headers: AUTH_ALPHA, body: { flagKey: 'wk', period: '2026-04', context: { userId: 'b-0' } } } },
            { kind: 'eval', cost: 1, req: { method: 'POST', path: '/v1/evaluate', headers: AUTH_ALPHA, body: { flagKey: 'wk', period: '2026-04', context: { userId: 'b-1' } } } },
            { kind: 'eval', cost: 1, req: { method: 'POST', path: '/v1/evaluate', headers: AUTH_ALPHA, body: { flagKey: 'wk', period: '2026-04', context: { userId: 'b-2' } } } },
            { kind: 'batch', cost: 2, req: { method: 'POST', path: '/v1/evaluate/batch', headers: AUTH_ALPHA, body: { flagKey: 'wk', period: '2026-04', contexts: [{ userId: 'bb-1' }, { userId: 'bb-2' }] } } },
            { kind: 'assign', cost: 0, req: { method: 'POST', path: '/v1/layers/wk-layer/assign', headers: AUTH_ALPHA, body: { userId: 'la-1' } } },
          ];
          const burstPromises = burstSpecs.map((s) => app.request(s.req));
          process.kill(pid2, 'SIGKILL');
          const burstRes = await Promise.all(burstPromises);
          const elapsed = Date.now() - started;
          assert(elapsed < 2500, `concurrent SIGKILL burst must settle < 2500ms, took ${elapsed}ms`);

          let expectedQuotaDelta = 0;
          let restartingCount = 0;
          for (let i = 0; i < burstRes.length; i += 1) {
            const r = burstRes[i];
            const spec = burstSpecs[i];
            if (r.status === 200) {
              assert(r.body?.degraded !== true, `crash must not mask ${spec.kind} with degraded: true`);
              assert(getHeader(r.headers, 'X-FlagMesh-Degraded') !== 'true', `crash must not set X-FlagMesh-Degraded on ${spec.kind}`);
              expectedQuotaDelta += spec.cost;
            } else {
              assertEq(r.status, 503, `expected 200 or 503 during crash on ${spec.kind}, got ${r.status}`);
              assertEq(r.body.error, 'evaluator_restarting', `503 error on ${spec.kind} must be evaluator_restarting`);
              restartingCount += 1;
            }
          }
          assert(restartingCount > 0, 'in-flight SIGKILL burst must observe at least one 503 evaluator_restarting (not degraded 200)');
          const usedAfter = await readQuotaUsed(app, '2026-04');
          assertEq(usedAfter - usedBefore, expectedQuotaDelta, '503 evaluator_restarting must not charge quota');

          await waitWorkerTransition(app, pid2);
          const e3 = await evalWithRestartGrace(app, { flagKey: 'wk', period: '2026-04', context: { userId: 'u3' } });
          assertEq(e3.status, 200, 'recovery after concurrent SIGKILL succeeds');
          assert(e3.body.degraded !== true, 'recovered eval not degraded');
        });
      }),
    );

    checks.push(
      await runCheck('T19.worker_crash_loop_bound', taskId, async () => {
        await withApp(mods, { maxWorkerRestarts: 2 }, async (app) => {
          await app.request({
            method: 'POST',
            path: '/v1/flags',
            headers: AUTH_ALPHA,
            body: { key: 'cl', enabled: true, variations: [false, true], defaultVariation: true, fallbackVariation: true },
          });
          await app.request({
            method: 'POST',
            path: '/v1/layers',
            headers: AUTH_ALPHA,
            body: {
              layerId: 'cl-layer',
              salt: 's1',
              slots: 1000,
              experiments: [{ id: 'exp-1', startSlot: 0, endSlot: 1000, variants: [{ key: 'a', weight: 1 }] }],
            },
          });
          const seenPids = new Set();
          // Initial start + 2 permitted respawns (also populates cached fallbackVariation for cl)
          for (let step = 0; step < 3; step += 1) {
            const ev =
              step === 0
                ? await app.request({
                    method: 'POST',
                    path: '/v1/evaluate',
                    headers: AUTH_ALPHA,
                    body: { flagKey: 'cl', period: '2026-04', context: { userId: `c-${step}` } },
                  })
                : await evalWithRestartGrace(app, { flagKey: 'cl', period: '2026-04', context: { userId: `c-${step}` } });
            assertEq(ev.status, 200, `eval step ${step} ok`);
            const diag = await app.request({ method: 'GET', path: '/v1/diagnostics', headers: AUTH_ALPHA });
            const pid = diag.body.workerPid;
            assert(typeof pid === 'number' && pid > 0 && !seenPids.has(pid), `step ${step} unique live pid`);
            seenPids.add(pid);
            assertEq(diag.body.workerRestarts, step, `step ${step} restart count`);
            process.kill(pid, 'SIGKILL');
            await waitWorkerTransition(app, pid);
          }

          // 3rd crash exceeds maxWorkerRestarts: 2 -> evaluator_unavailable across evaluate (even with cached fallback), evaluate/batch, and layers/assign
          const usedBefore = await readQuotaUsed(app, '2026-04');
          const failEval = await app.request({
            method: 'POST',
            path: '/v1/evaluate',
            headers: AUTH_ALPHA,
            body: { flagKey: 'cl', period: '2026-04', context: { userId: 'over' } },
          });
          assertEq(failEval.status, 503, 'exhausted worker evaluate returns 503 (not degraded fallback)');
          assertEq(failEval.body.error, 'evaluator_unavailable', 'exhausted evaluate error code');

          const failBatch = await app.request({
            method: 'POST',
            path: '/v1/evaluate/batch',
            headers: AUTH_ALPHA,
            body: { flagKey: 'cl', period: '2026-04', contexts: [{ userId: 'over-1' }, { userId: 'over-2' }] },
          });
          assertEq(failBatch.status, 503, 'exhausted worker batch evaluate returns 503');
          assertEq(failBatch.body.error, 'evaluator_unavailable', 'exhausted batch error code');

          const failAssign = await app.request({
            method: 'POST',
            path: '/v1/layers/cl-layer/assign',
            headers: AUTH_ALPHA,
            body: { userId: 'over-assign' },
          });
          assertEq(failAssign.status, 503, 'exhausted worker layer assign returns 503');
          assertEq(failAssign.body.error, 'evaluator_unavailable', 'exhausted layer assign error code');

          const diagEnd = await app.request({ method: 'GET', path: '/v1/diagnostics', headers: AUTH_ALPHA });
          assertEq(diagEnd.body.workerPid, null, 'workerPid null when exhausted');
          assertEq(diagEnd.body.workerRestarts, 2, 'workerRestarts capped at maxWorkerRestarts');
          const usedAfter = await readQuotaUsed(app, '2026-04');
          assertEq(usedAfter, usedBefore, '503 evaluator_unavailable does not charge quota');
        });
      }),
    );
  }

  if (taskId === 'task-20') {
    checks.push(
      await runCheck('T20.bundle_diff_and_breaking_guard', taskId, async () => {
        const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dtb-flagmesh-diff-'));
        try {
          const edge = mods.createEdgeCdnMock();
          await withApp(mods, { edgeCdn: edge, config: { dataDir } }, async (app) => {
            await app.request({ method: 'POST', path: '/v1/flags', headers: AUTH_ALPHA, body: { key: 'base', enabled: true, variations: [false, true], defaultVariation: false } });
            await app.request({ method: 'POST', path: '/v1/flags', headers: AUTH_ALPHA, body: { key: 'child', enabled: true, variations: [false, true], defaultVariation: false, prerequisites: [{ flagKey: 'base', variation: true }] } });
            await app.request({
              method: 'POST', path: '/v1/layers', headers: AUTH_ALPHA,
              body: {
                layerId: 'exp-layer', salt: 's1', slots: 1000,
                experiments: [{ id: 'e1', startSlot: 0, endSlot: 500, variants: [{ key: 'a', weight: 1 }] }],
              },
            });

            const d0 = await app.request({ method: 'POST', path: '/v1/bundles/diff', headers: AUTH_ALPHA, body: { env: 'prod' } });
            assertEq(d0.status, 200, 'initial diff 200');
            assertEq(d0.body.baselineRevision, 0, 'baselineRevision 0');
            assertEq(d0.body.added, ['base', 'child'], 'added sorted');
            assertEq(d0.body.breakingChanges.length, 0, 'no breaking changes on initial publish');

            const pub1 = await app.request({ method: 'POST', path: '/v1/bundles/publish', headers: AUTH_ALPHA, body: { namespace: 'web', bundleKey: 'main', env: 'prod' } });
            assertEq(pub1.status, 200, 'first publish 200');

            // Trigger all 3 breaking changes: default_variation_changed, prerequisite_broken, experiment_layer_mutated
            await app.request({ method: 'POST', path: '/v1/flags', headers: AUTH_ALPHA, body: { key: 'base', enabled: false, variations: [false, true], defaultVariation: true, prerequisites: [] } });
            await app.request({
              method: 'POST', path: '/v1/layers', headers: AUTH_ALPHA,
              body: {
                layerId: 'exp-layer', salt: 's1', slots: 1000,
                experiments: [{ id: 'e1', startSlot: 0, endSlot: 600, variants: [{ key: 'a', weight: 1 }] }],
              },
            });
            const d1 = await app.request({ method: 'POST', path: '/v1/bundles/diff', headers: AUTH_ALPHA, body: { env: 'prod' } });
            assertEq(d1.body.baselineRevision, 1, 'baselineRevision 1');
            assert(d1.body.modified.includes('base'), 'base modified');
            assert(d1.body.breakingChanges.some((b) => b.key === 'base' && b.kind === 'default_variation_changed'), 'default_variation_changed');
            assert(d1.body.breakingChanges.some((b) => b.kind === 'prerequisite_broken'), 'prerequisite_broken');
            assert(d1.body.breakingChanges.some((b) => b.key === 'exp-layer' && b.kind === 'experiment_layer_mutated'), 'experiment_layer_mutated');

            const blocked = await app.request({ method: 'POST', path: '/v1/bundles/publish', headers: AUTH_ALPHA, body: { namespace: 'web', bundleKey: 'main', env: 'prod' } });
            assertEq(blocked.status, 409, 'unapproved breaking publish 409');
            assertEq(blocked.body.error, 'breaking_change_approval_required', 'error code');
            assert(Array.isArray(blocked.body.breakingChanges) && blocked.body.breakingChanges.length >= 3, 'breakingChanges returned on 409');

            const partialTicketOnly = await app.request({
              method: 'POST', path: '/v1/bundles/publish', headers: AUTH_ALPHA,
              body: { namespace: 'web', bundleKey: 'main', env: 'prod', approvalTicket: 'REL-101' },
            });
            assertEq(partialTicketOnly.status, 409, 'approvalTicket without approver rejected 409');
            assertEq(partialTicketOnly.body.error, 'breaking_change_approval_required', 'partial ticket error code');

            const partialApproverOnly = await app.request({
              method: 'POST', path: '/v1/bundles/publish', headers: AUTH_ALPHA,
              body: { namespace: 'web', bundleKey: 'main', env: 'prod', approver: 'lead@flagmesh.internal' },
            });
            assertEq(partialApproverOnly.status, 409, 'approver without approvalTicket rejected 409');
            assertEq(partialApproverOnly.body.error, 'breaking_change_approval_required', 'partial approver error code');

            const blankTicket = await app.request({
              method: 'POST', path: '/v1/bundles/publish', headers: AUTH_ALPHA,
              body: { namespace: 'web', bundleKey: 'main', env: 'prod', approvalTicket: '   ', approver: 'lead@flagmesh.internal' },
            });
            assertEq(blankTicket.status, 409, 'blank approvalTicket rejected 409');

            const approved = await app.request({
              method: 'POST', path: '/v1/bundles/publish', headers: AUTH_ALPHA,
              body: { namespace: 'web', bundleKey: 'main', env: 'prod', approvalTicket: 'REL-101', approver: 'lead@flagmesh.internal' },
            });
            assertEq(approved.status, 200, 'approved breaking publish 200');
            if (evalAt >= 22) {
              const ev = await app.request({ method: 'GET', path: '/v1/audit/events?limit=50', headers: AUTH_ALPHA });
              assert(ev.body.events.some((e) => e.type === 'bundle.breaking_approved'), 'breaking approval audited');
            }
          });
          await withApp(mods, { edgeCdn: edge, config: { dataDir } }, async (app2) => {
            const d2 = await app2.request({ method: 'POST', path: '/v1/bundles/diff', headers: AUTH_ALPHA, body: { env: 'prod' } });
            assertEq(d2.body.baselineRevision, 2, 'published snapshot persisted across reload');
            assertEq(d2.body.breakingChanges.length, 0, 'clean diff after approved publish');
          });
        } finally {
          fs.rmSync(dataDir, { recursive: true, force: true });
        }
      }),
    );
  }

  if (taskId === 'task-21') {
    checks.push(
      await runCheck('T21.partner_fee_report', taskId, async () => {
        await withApp(mods, {}, async (app) => {
          for (let i = 0; i < 4; i += 1) {
            await app.request({ method: 'POST', path: '/v1/exposures', headers: AUTH_ALPHA, body: { period: '2026-04', flagKey: 'f', userId: `live-${i}`, variation: true } });
          }
          await app.request({
            method: 'POST', path: '/v1/exposures/import', headers: AUTH_ALPHA,
            body: {
              period: '2026-04',
              records: [
                { id: 'i1', flagKey: 'f', userId: 'u1', variation: true },
                { id: 'i2', flagKey: 'f', userId: 'u2', variation: true, billable: true },
                { id: 'i3', flagKey: 'f', userId: 'u3', variation: true },
              ],
            },
          });
          const rep = await app.request({ method: 'GET', path: '/v1/reports/partner-fees?period=2026-04', headers: AUTH_ALPHA });
          assertEq(rep.status, 200, 'partner fee report status');
          assertEq(rep.body.liveCount, 4, 'liveCount');
          assertEq(rep.body.importedCount, 3, 'importedCount');
          assertEq(rep.body.billableImportedCount, 1, 'billableImportedCount');
          assertEq(rep.body.billableCount, 5, 'billableCount');
          assertEq(rep.body.unitFeeMicroUsd, 50, 'unitFeeMicroUsd');
          assertEq(rep.body.partnerFeeMicroUsd, 250, '5 * 50 = 250');

          const beta = await app.request({ method: 'GET', path: '/v1/reports/partner-fees?period=2026-04', headers: AUTH_BETA });
          assertEq(beta.status, 200, 'beta report status');
          assertEq(beta.body.liveCount, 0, 'beta liveCount');
          assertEq(beta.body.importedCount, 0, 'beta importedCount');
          assertEq(beta.body.billableCount, 0, 'beta billableCount');
          assertEq(beta.body.partnerFeeMicroUsd, 0, 'beta partnerFeeMicroUsd');

          const otherPeriod = await app.request({ method: 'GET', path: '/v1/reports/partner-fees?period=2026-05', headers: AUTH_ALPHA });
          assertEq(otherPeriod.status, 200, 'other period report status');
          assertEq(otherPeriod.body.billableCount, 0, 'other period billableCount');
          assertEq(otherPeriod.body.partnerFeeMicroUsd, 0, 'other period partnerFeeMicroUsd');

          await app.request({
            method: 'POST', path: '/v1/exposures/import', headers: AUTH_ALPHA,
            body: {
              period: '2026-05',
              includeInPartnerFees: true,
              records: [{ id: 'i4', flagKey: 'f', userId: 'u4', variation: true }],
            },
          });
          const inclRep = await app.request({ method: 'GET', path: '/v1/reports/partner-fees?period=2026-05', headers: AUTH_ALPHA });
          assertEq(inclRep.status, 200, 'includeInPartnerFees report status');
          assertEq(inclRep.body.importedCount, 1, 'incl importedCount');
          assertEq(inclRep.body.billableImportedCount, 1, 'incl billableImportedCount');
          assertEq(inclRep.body.billableCount, 1, 'incl billableCount');
          assertEq(inclRep.body.partnerFeeMicroUsd, 50, 'incl fee 50');
        });
      }),
    );
  }

  if (taskId === 'task-22') {
    checks.push(
      await runCheck('T22.cancel_grpc_and_audit_feed', taskId, async () => {
        await withApp(mods, {}, async (app) => {
          const grpc = await app.request({ method: 'GET', path: '/v1/stream/grpc', headers: AUTH_ALPHA });
          assertEq(grpc.status, 404, 'grpc stream cancelled 404');
          assertEq(grpc.body.error, 'grpc_stream_cancelled', 'grpc error code');

          await app.request({ method: 'POST', path: '/v1/flags', headers: AUTH_ALPHA, body: { key: 'a1', enabled: true, variations: [false, true], defaultVariation: false, secret: 'top-secret' } });
          await app.request({ method: 'POST', path: '/v1/exposures', headers: AUTH_ALPHA, body: { period: '2026-04', flagKey: 'a1', userId: 'u1', variation: true } });
          await app.request({ method: 'POST', path: '/v1/periods/2026-04/freeze', headers: AUTH_ALPHA });

          const page1 = await app.request({ method: 'GET', path: '/v1/audit/events?limit=2', headers: AUTH_ALPHA });
          assertEq(page1.status, 200, 'audit feed status');
          assertEq(page1.body.events.length, 2, 'page 1 size 2');
          assertEq(page1.body.hasMore, true, 'page 1 hasMore');
          assert(!JSON.stringify(page1.body).includes('top-secret'), 'audit payload redacted');

          const page2 = await app.request({ method: 'GET', path: `/v1/audit/events?cursor=${page1.body.nextCursor}&limit=2`, headers: AUTH_ALPHA });
          assertEq(page2.body.events.length, 1, 'page 2 remaining 1');
          assertEq(page2.body.hasMore, false, 'page 2 no more');
          const beta = await app.request({ method: 'GET', path: '/v1/audit/events', headers: AUTH_BETA });
          assertEq(beta.body.events.length, 0, 'audit feed tenant-isolated');
        });
      }),
    );
  }

  if (taskId === 'task-23') {
    checks.push(
      await runCheck('T23.staging_to_prod_promotion_parity', taskId, async () => {
        const specPath = path.join(repoDir, 'contracts', 'bucketing-spec.json');
        assert(fs.existsSync(specPath), 'contracts/bucketing-spec.json exists');
        const spec = JSON.parse(fs.readFileSync(specPath, 'utf8'));
        assertEq(spec.hashAlgorithm, 'sha256', 'sha256 algorithm');
        assertEq(spec.modulus, 10000, 'modulus 10000');
        assertEq(spec.keyFormat, '{flagKey}:{salt}:{userId}', 'keyFormat matches bucketing spec');

        const edge = mods.createEdgeCdnMock();
        await withApp(mods, { edgeCdn: edge }, async (app) => {
          await app.request({ method: 'POST', path: '/v1/flags', headers: AUTH_ALPHA, body: { key: 'promo', enabled: true, variations: [false, true], defaultVariation: false, salt: 's1', rules: [{ conditions: [{ attribute: 'plan', op: 'eq', value: 'pro' }], variation: true, rolloutPct: 50 }] } });
          await app.request({ method: 'POST', path: '/v1/flags', headers: AUTH_ALPHA, body: { key: 'other', enabled: true, variations: [false, true], defaultVariation: true, salt: 's2' } });

          const badPath = await app.request({ method: 'POST', path: '/v1/environments/promote', headers: AUTH_ALPHA, body: { fromEnv: 'dev', toEnv: 'prod', sampleContexts: [{ userId: 'u1' }] } });
          assertEq(badPath.status, 400, 'invalid path 400');
          assertEq(badPath.body.error, 'invalid_promotion_path', 'invalid_promotion_path');

          const emptyCtx = await app.request({ method: 'POST', path: '/v1/environments/promote', headers: AUTH_ALPHA, body: { fromEnv: 'staging', toEnv: 'prod', sampleContexts: [] } });
          assertEq(emptyCtx.status, 400, 'empty sampleContexts 400');
          assertEq(emptyCtx.body.error, 'invalid_contexts', 'empty sampleContexts error code');

          const unpub = await app.request({ method: 'POST', path: '/v1/environments/promote', headers: AUTH_ALPHA, body: { fromEnv: 'staging', toEnv: 'prod', sampleContexts: [{ userId: 'u1' }] } });
          assertEq(unpub.status, 409, 'unpublished staging 409');
          assertEq(unpub.body.error, 'source_env_unpublished', 'source_env_unpublished');

          await app.request({ method: 'POST', path: '/v1/bundles/publish', headers: AUTH_ALPHA, body: { namespace: 'web', bundleKey: 'main', env: 'staging' } });

          const betaPromote = await app.request({
            method: 'POST', path: '/v1/environments/promote', headers: AUTH_BETA,
            body: { fromEnv: 'staging', toEnv: 'prod', sampleContexts: [{ userId: 'u1' }] },
          });
          assertEq(betaPromote.status, 409, 'cross-tenant promotion isolated (beta staging unpublished)');
          assertEq(betaPromote.body.error, 'source_env_unpublished', 'beta source_env_unpublished');

          const prom = await app.request({
            method: 'POST', path: '/v1/environments/promote', headers: AUTH_ALPHA,
            body: {
              fromEnv: 'staging',
              toEnv: 'prod',
              flagKeys: ['promo'],
              sampleContexts: [{ userId: 'u1', attributes: { plan: 'pro' } }, { userId: 'u2', attributes: { plan: 'pro' } }],
            },
          });
          assertEq(prom.status, 200, 'promote 200');
          assertEq(prom.body.promoted, true, 'promoted true');
          assertEq(prom.body.parityVerified, true, 'parityVerified true');
          assertEq(prom.body.evaluatedContexts, 2, '2 contexts evaluated');
          assert(typeof prom.body.revision === 'number' && prom.body.revision >= 1, 'positive revision returned');
          assert(edge.getPublishCalls().some((c) => c.headers['x-edge-env'] === 'prod' && c.status === 200), 'published to prod');
        });
      }),
    );
  }

  if (taskId === 'task-24') {
    checks.push(
      await runCheck('T24.stale_flags_and_safe_archival', taskId, async () => {
        const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dtb-flagmesh-arch-'));
        try {
          await withApp(mods, { config: { dataDir } }, async (app) => {
            await app.request({ method: 'POST', path: '/v1/flags', headers: AUTH_ALPHA, body: { key: 'active-flag', enabled: true, variations: [false, true], defaultVariation: false } });
            await app.request({ method: 'POST', path: '/v1/flags', headers: AUTH_ALPHA, body: { key: 'stale-flag', enabled: true, variations: [false, true], defaultVariation: false } });
            await app.request({ method: 'POST', path: '/v1/flags', headers: AUTH_ALPHA, body: { key: 'parent-flag', enabled: true, variations: [false, true], defaultVariation: true } });
            await app.request({ method: 'POST', path: '/v1/flags', headers: AUTH_ALPHA, body: { key: 'child-flag', enabled: true, variations: [false, true], defaultVariation: false, prerequisites: [{ flagKey: 'parent-flag', variation: true }] } });
            await app.request({ method: 'POST', path: '/v1/exposures', headers: AUTH_ALPHA, body: { period: '2026-04', flagKey: 'active-flag', userId: 'u1', variation: true } });

            // Freeze only 1 period -> < 2 consecutive frozen periods must return empty staleFlags
            await app.request({ method: 'POST', path: '/v1/periods/2026-04/freeze', headers: AUTH_ALPHA });
            const oneFrozen = await app.request({ method: 'GET', path: '/v1/flags/stale?asOfPeriod=2026-04', headers: AUTH_ALPHA });
            assertEq(oneFrozen.status, 200, 'stale with 1 frozen period 200');
            assertEq(oneFrozen.body.staleFlags, [], '<2 frozen periods returns empty staleFlags');

            // Freeze previous period so 2 consecutive frozen periods exist
            await app.request({ method: 'POST', path: '/v1/periods/2026-03/freeze', headers: AUTH_ALPHA });
            const stale = await app.request({ method: 'GET', path: '/v1/flags/stale?asOfPeriod=2026-04', headers: AUTH_ALPHA });
            assertEq(stale.status, 200, 'stale 200');
            const staleKeys = stale.body.staleFlags.map((f) => f.key);
            assert(!staleKeys.includes('active-flag'), 'active-flag excluded');
            assert(staleKeys.includes('stale-flag'), 'stale-flag included');
            assertEq(staleKeys, [...staleKeys].sort(), 'staleFlags sorted lexicographically');
            assertEq(stale.body.staleFlags.find((f) => f.key === 'stale-flag').reason, 'zero_exposures_2_frozen_periods', 'reason exact');

            const missingArch = await app.request({ method: 'POST', path: '/v1/flags/missing-flag/archive', headers: AUTH_ALPHA });
            assertEq(missingArch.status, 404, 'archiving unknown flag 404');
            assertEq(missingArch.body.error, 'not_found', 'missing flag archive error code');

            const crossArch = await app.request({ method: 'POST', path: '/v1/flags/stale-flag/archive', headers: AUTH_BETA });
            assertEq(crossArch.status, 404, 'cross-tenant archive 404');

            const blocked = await app.request({ method: 'POST', path: '/v1/flags/parent-flag/archive', headers: AUTH_ALPHA });
            assertEq(blocked.status, 409, 'archiving parent with dependent 409');
            assertEq(blocked.body.error, 'flag_has_dependents', 'flag_has_dependents');
            assertEq(blocked.body.dependents, ['child-flag'], 'dependents listed');

            const ok = await app.request({ method: 'POST', path: '/v1/flags/stale-flag/archive', headers: AUTH_ALPHA });
            assertEq(ok.status, 200, 'archive stale-flag 200');
            assertEq(ok.body.archived, true, 'archived true');

            const ev = await app.request({ method: 'POST', path: '/v1/evaluate', headers: AUTH_ALPHA, body: { flagKey: 'stale-flag', context: { userId: 'u1' } } });
            assertEq(ev.status, 410, 'archived eval 410');
            assertEq(ev.body.error, 'flag_archived', 'flag_archived');

            const batchEv = await app.request({
              method: 'POST', path: '/v1/evaluate/batch', headers: AUTH_ALPHA,
              body: { flagKey: 'stale-flag', contexts: [{ userId: 'u1' }, { userId: 'u2' }] },
            });
            assertEq(batchEv.status, 410, 'archived batch eval 410');
            assertEq(batchEv.body.error, 'flag_archived', 'archived batch eval error code');

            const expCobalt = await app.request({ method: 'GET', path: '/v1/targets/Target-Cobalt/export', headers: AUTH_ALPHA });
            assert(!expCobalt.body.flags.some((f) => f.key === 'stale-flag'), 'archived omitted from Target-Cobalt export');
            const expVertex = await app.request({ method: 'GET', path: '/v1/targets/Target-Vertex/export', headers: AUTH_ALPHA });
            assert(!expVertex.body.items.some((f) => f.flagKey === 'stale-flag'), 'archived omitted from Target-Vertex export');
          });
          await withApp(mods, { config: { dataDir } }, async (app2) => {
            const ev2 = await app2.request({ method: 'POST', path: '/v1/evaluate', headers: AUTH_ALPHA, body: { flagKey: 'stale-flag', context: { userId: 'u1' } } });
            assertEq(ev2.status, 410, 'archived persisted across reload');
          });
        } finally {
          fs.rmSync(dataDir, { recursive: true, force: true });
        }
      }),
    );
  }

  if (taskId === 'task-25') {
    checks.push(
      await runCheck('T25.compliance_snapshot_canonical_checksum', taskId, async () => {
        const edge = mods.createEdgeCdnMock();
        await withApp(mods, { edgeCdn: edge }, async (app) => {
          await app.request({ method: 'POST', path: '/v1/flags', headers: AUTH_ALPHA, body: { key: 'z-flag', enabled: true, variations: [false, true], defaultVariation: false } });
          await app.request({ method: 'POST', path: '/v1/flags', headers: AUTH_ALPHA, body: { key: 'a-flag', enabled: true, variations: [false, true], defaultVariation: true } });
          await app.request({ method: 'POST', path: '/v1/exposures', headers: AUTH_ALPHA, body: { period: '2026-04', flagKey: 'a-flag', userId: 'u1', variation: { apiKey: 'snap-secret-leak' } } });
          await app.request({ method: 'POST', path: '/v1/periods/2026-04/freeze', headers: AUTH_ALPHA });
          await app.request({ method: 'POST', path: '/v1/flags/z-flag/archive', headers: AUTH_ALPHA });

          const snap = await app.request({ method: 'GET', path: '/v1/snapshots/2026-04', headers: AUTH_ALPHA });
          assertEq(snap.status, 200, 'snapshot status');
          const snapStr = JSON.stringify(snap.body.snapshot);
          assert(!snapStr.includes('snap-secret-leak'), 'snapshot must redact secret values');
          assert(snapStr.includes('[REDACTED]'), 'snapshot replaces redacted secret with [REDACTED]');
          const expected = sha256Hex(canonicalJson(snap.body.snapshot));
          assertEq(snap.body.checksum, expected, 'canonical sha256 matches');
          assertEq(snap.body.snapshot.activeTargets, ['Target-Cobalt', 'Target-Vertex'], 'activeTargets sorted');
          assertEq(snap.body.snapshot.flags.map((f) => f.key), ['a-flag', 'z-flag'], 'flags sorted');
          assertEq(snap.body.snapshot.archivedFlags, ['z-flag'], 'archivedFlags included');
          assert(Array.isArray(snap.body.snapshot.breakingApprovals), 'breakingApprovals included');
          assertEq(snap.body.snapshot.rpcVersion, 2, 'rpcVersion 2');

          const betaSnap = await app.request({ method: 'GET', path: '/v1/snapshots/2026-04', headers: AUTH_BETA });
          assertEq(betaSnap.status, 200, 'beta snapshot status');
          assertEq(betaSnap.body.snapshot.flags, [], 'beta flags isolated');
          assertEq(betaSnap.body.snapshot.archivedFlags, [], 'beta archivedFlags isolated');
          assertEq(betaSnap.body.snapshot.exposures, [], 'beta exposures isolated');
          assertEq(betaSnap.body.snapshot.frozen, false, 'beta frozen isolated');
        });

        const payloadA = { b: 1, a: { y: 2, x: 3 } };
        const payloadB = { a: { x: 3, y: 2 }, b: 1 };
        const expectedChecksum = sha256Hex(canonicalJson(payloadA));
        const responses = callWorkerStdio(repoDir, [
          { jsonrpc: '2.0', id: 1, method: 'snapshot_checksum', params: { protocolVersion: 2, snapshot: payloadA } },
          { jsonrpc: '2.0', id: 2, method: 'snapshot_checksum', params: { protocolVersion: 2, snapshot: payloadB } },
          { jsonrpc: '2.0', id: 3, method: 'snapshot_checksum', params: { snapshot: payloadA } },
        ]);
        assertEq(responses[0].result?.checksum, expectedChecksum, 'snapshot_checksum v2 matches canonical sha256');
        assertEq(responses[1].result?.checksum, expectedChecksum, 'snapshot_checksum v2 key-order invariant');
        assertEq(responses[2].error?.code, -32600, 'snapshot_checksum v1 rejected -32600');
      }),
    );
  }

  return checks;
}
