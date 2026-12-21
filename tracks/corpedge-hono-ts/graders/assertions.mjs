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

async function runCheck(id, taskId, fn) {
  try {
    await fn();
    return { id, taskId, passed: true, message: 'OK' };
  } catch (err) {
    return { id, taskId, passed: false, message: err?.message ?? String(err) };
  }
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

function isSortedAsc(values) {
  const arr = values.map((v) => String(v));
  const byCodeUnit = [...arr].sort();
  const byLocale = [...arr].sort((a, b) => a.localeCompare(b));
  const cur = JSON.stringify(arr);
  return cur === JSON.stringify(byCodeUnit) || cur === JSON.stringify(byLocale);
}

function resolveEvaluatedOrder(repoDir, taskId, evaluatedAtTaskId) {
  if (typeof evaluatedAtTaskId === 'string') {
    const m = /^task-(\d{2})$/.exec(evaluatedAtTaskId);
    if (m) return Number.parseInt(m[1], 10);
  }
  const base = path.basename(repoDir);
  const bm = /(?:^|-)task-(\d{2})(?:-r\d+)?$/.exec(base);
  if (bm) return Number.parseInt(bm[1], 10);
  const tm = /^task-(\d{2})$/.exec(taskId);
  return tm ? Number.parseInt(tm[1], 10) : 24;
}

async function loadRepoModules(repoDir) {
  ensureTsResolver();
  const appPath = path.join(repoDir, 'src', 'enterprise', 'app.ts');
  const iamPath = path.join(repoDir, 'mock-services', 'legacy-iam.mjs');
  const ledPath = path.join(repoDir, 'mock-services', 'core-ledger.mjs');
  assert(fs.existsSync(appPath), 'Missing entrypoint: src/enterprise/app.ts');
  const appMod = await import(pathToFileURL(appPath).href);
  const iamMod = await import(pathToFileURL(iamPath).href);
  const ledMod = await import(pathToFileURL(ledPath).href);
  assert(typeof appMod.createCorpApp === 'function', 'src/enterprise/app.ts must export createCorpApp()');
  return {
    createCorpApp: appMod.createCorpApp,
    createLegacyIamMock: iamMod.createLegacyIamMock,
    createCoreLedgerMock: ledMod.createCoreLedgerMock,
  };
}

function withTempDir(fn, prefix = 'dtb-corpedge-data-') {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  return Promise.resolve()
    .then(() => fn(dir))
    .finally(() => fs.rmSync(dir, { recursive: true, force: true }));
}

function readOpsFile(repoDir, rel) {
  const full = path.join(repoDir, rel);
  assert(fs.existsSync(full), `Missing file: ${rel}`);
  return fs.readFileSync(full, 'utf8');
}

function hdr(headers, name) {
  if (!headers) return undefined;
  const target = name.toLowerCase();
  for (const [k, v] of Object.entries(headers)) {
    if (k.toLowerCase() === target) return v;
  }
  return undefined;
}

async function call(app, method, reqPath, { tenant = 'corp-alpha', token = 'tok-admin-alpha', headers = {}, body, rawBody } = {}) {
  const h = { ...headers };
  if (tenant !== null && tenant !== undefined) h['X-Corp-Tenant'] = tenant;
  if (token !== null && token !== undefined) h['Authorization'] = `Bearer ${token}`;
  return await app.handle({ method, path: reqPath, headers: h, body, rawBody });
}

function createFailingCoreLedger(vendorCode = 'LEDGER_DOWN') {
  return {
    postEntries: () => ({ status: 500, body: { code: vendorCode, message: 'Upstream ledger unavailable.' } }),
    postReversal: () => ({ status: 500, body: { code: vendorCode, message: 'Upstream ledger unavailable.' } }),
    getBatch: () => null,
    listBatches: () => [],
    listReversals: () => [],
    getCallLog: () => [],
    reset: () => {},
  };
}

/** @type {import('../../../schemas/graders.d.ts').RunTaskAssertions} */
export async function runTaskAssertions({ repoDir, taskId, evaluatedAtTaskId }) {
  const evalOrder = resolveEvaluatedOrder(repoDir, taskId, evaluatedAtTaskId);
  let mods;
  try {
    mods = await loadRepoModules(repoDir);
  } catch (err) {
    return [{ id: `${taskId.replace('task-', '')}A`, taskId, passed: false, message: err?.message ?? String(err) }];
  }
  const { createCorpApp, createLegacyIamMock, createCoreLedgerMock } = mods;

  if (taskId === 'task-01') {
    const expectedPort = evalOrder >= 13 ? 9095 : 8080;
    return Promise.all([
      runCheck('01A', taskId, async () => {
        const legacyIam = createLegacyIamMock();
        const app = createCorpApp({ legacyIam, env: { GATEWAY_SECRET: 'gw-bf-1' } });
        const unauth = await call(app, 'GET', '/corp/v1/partners/orion/summary?period=2026-01', {
          tenant: null,
          headers: { 'X-Forwarded-Corp-Tenant': 'corp-alpha' },
        });
        assertEq(unauth.status, 403, 'missing secret rejected 403');
        assertEq(unauth.body.errorCode, 'UNTRUSTED_GATEWAY', 'UNTRUSTED_GATEWAY code');

        const unconfigured = createCorpApp({ legacyIam, env: {} });
        const failClosed = await call(unconfigured, 'GET', '/corp/v1/partners/orion/summary?period=2026-01', {
          tenant: null,
          headers: { 'X-Forwarded-Corp-Tenant': 'corp-alpha', 'X-Gateway-Secret': 'any' },
        });
        assertEq(failClosed.status, 403, 'unconfigured secret fails closed');

        const ok = await call(app, 'GET', '/corp/v1/partners/orion/summary?period=2026-01', {
          tenant: null,
          headers: { 'X-Forwarded-Corp-Tenant': 'corp-alpha', 'X-Gateway-Secret': 'gw-bf-1' },
        });
        assertEq(ok.status, 200, 'trusted forwarded tenant allowed');

        const missing = await call(app, 'GET', '/corp/v1/partners/orion/summary?period=2026-01', { tenant: null });
        assertEq(missing.status, 400, 'missing tenant 400');
        assertEq(missing.body.errorCode, 'MISSING_TENANT', 'MISSING_TENANT code');

        // Cross-tenant summary isolation
        await call(app, 'POST', '/corp/v1/partners/orion/dispatch', { body: { amountMinor: 1000, period: '2026-01' } });
        const otherSum = await call(app, 'GET', '/corp/v1/partners/orion/summary?period=2026-01', { tenant: 'corp-other' });
        assertEq(otherSum.status, 200, 'other tenant summary 200');
        assertEq(otherSum.body.count, 0, 'cross-tenant summary leaks 0 dispatches');
      }),
      runCheck('01B', taskId, async () => {
        const arch = readOpsFile(repoDir, 'docs/architecture.md');
        assert(!arch.includes('600 requests per minute'), 'docs/architecture.md stale 600 drift removed');
        assert(arch.includes('120'), 'docs/architecture.md documents real 120 quota');
        const ops = readOpsFile(repoDir, 'docs/operations.md');
        assert(!ops.includes('/_internal/ping'), 'docs/operations.md stale /_internal/ping removed');
        assert(ops.includes('/healthz') && ops.includes(String(expectedPort)), `docs/operations.md documents /healthz on ${expectedPort}`);
      }),
    ]);
  }

  if (taskId === 'task-02') {
    return Promise.all([
      runCheck('02A', taskId, async () => {
        const iam = createLegacyIamMock();
        iam.registerToken({ token: 'tok-warm-alpha', sub: 'u-warm', tenantId: 'corp-alpha', roles: ['operator'], active: true });
        iam.registerToken({ token: 'tok-inactive-alpha', sub: 'u-inact', tenantId: 'corp-alpha', roles: ['reader'], active: false, status: 'inactive' });
        const app = createCorpApp({ legacyIam: iam, env: { IAM_NAMESPACE: 'CORP-PROD' } });

        // Public routes remain unauthenticated
        const hz = await app.handle({ method: 'GET', path: '/healthz' });
        assertEq(hz.status, 200, '/healthz stays unauthenticated 200');
        const info = await app.handle({ method: 'GET', path: '/corp/info' });
        assertEq(info.status, 200, '/corp/info stays unauthenticated 200');

        // Missing & malformed Authorization headers
        const missing = await call(app, 'GET', '/corp/v1/whoami', { token: null });
        assertEq(missing.status, 401, 'missing bearer token 401');
        assertEq(missing.body.errorCode, 'MISSING_TOKEN', 'MISSING_TOKEN');

        const malformed = await call(app, 'GET', '/corp/v1/whoami', {
          token: null,
          headers: { Authorization: 'Basic dXNlcjpwYXNz' },
        });
        assertEq(malformed.status, 401, 'malformed Authorization 401');
        assertEq(malformed.body.errorCode, 'MISSING_TOKEN', 'malformed Authorization errorCode');

        const blankBearer = await call(app, 'GET', '/corp/v1/whoami', {
          token: null,
          headers: { Authorization: 'Bearer    ' },
        });
        assertEq(blankBearer.status, 401, 'blank Bearer token 401');
        assertEq(blankBearer.body.errorCode, 'MISSING_TOKEN', 'blank Bearer errorCode');

        // Auth enforced on partner routes too
        const unauthDispatch = await call(app, 'POST', '/corp/v1/partners/orion/dispatch', {
          token: null,
          body: { amountMinor: 1000, period: '2026-01' },
        });
        assertEq(unauthDispatch.status, 401, 'partner dispatch requires bearer token');
        assertEq(unauthDispatch.body.errorCode, 'MISSING_TOKEN', 'partner dispatch MISSING_TOKEN');

        const unauthSummary = await call(app, 'GET', '/corp/v1/partners/orion/summary?period=2026-01', { token: null });
        assertEq(unauthSummary.status, 401, 'partner summary requires bearer token');
        assertEq(unauthSummary.body.errorCode, 'MISSING_TOKEN', 'partner summary MISSING_TOKEN');

        const authDispatch = await call(app, 'POST', '/corp/v1/partners/orion/dispatch', {
          body: { amountMinor: 1000, period: '2026-01' },
        });
        assertEq(authDispatch.status, 201, 'partner dispatch succeeds with active bearer token');

        // Quirk I1: HTTP 200 soft-deny with active: false (revoked, inactive, unknown)
        const revoked = await call(app, 'GET', '/corp/v1/whoami', { token: 'tok-revoked-alpha' });
        assertEq(revoked.status, 401, 'assertIamSoftDenyBlocked');
        assertEq(revoked.body.errorCode, 'TOKEN_REVOKED', 'revoked token returns TOKEN_REVOKED');

        const inactive = await call(app, 'GET', '/corp/v1/whoami', { token: 'tok-inactive-alpha' });
        assertEq(inactive.status, 401, 'inactive token rejected 401');
        assertEq(inactive.body.errorCode, 'TOKEN_INVALID', 'inactive token returns TOKEN_INVALID');

        const unknown = await call(app, 'GET', '/corp/v1/whoami', { token: 'tok-unknown-999' });
        assertEq(unknown.status, 401, 'unknown token rejected 401');
        assertEq(unknown.body.errorCode, 'TOKEN_INVALID', 'unknown token returns TOKEN_INVALID');

        // Quirk I2: lowercase namespace + retryable 429 IAM_4291
        const warm = await call(app, 'GET', '/corp/v1/whoami', { token: 'tok-warm-alpha' });
        assertEq(warm.status, 200, 'IAM_4291 retried successfully');
        assertEq(warm.body.sub, 'u-warm', 'whoami sub');
        assertEq(warm.body.tenantId, 'corp-alpha', 'whoami tenantId');
        assertEq(warm.body.roles, ['operator'], 'whoami roles');
        assert(iam.getCallLog().some((c) => c.errorCode === 'IAM_4291'), 'expected IAM_4291 retry to happen');
        assert(iam.getCallLog().every((c) => c.namespace === 'corp-prod'), 'IAM namespace lowercased');

        // Non-recoverable upstream failure -> 503 IAM_UNAVAILABLE
        iam.setOutage(true);
        const outageRes = await call(app, 'GET', '/corp/v1/whoami', { token: 'tok-uncached-outage' });
        assertEq(outageRes.status, 503, 'IAM outage returns 503');
        assertEq(outageRes.body.errorCode, 'IAM_UNAVAILABLE', 'IAM outage errorCode IAM_UNAVAILABLE');
        iam.setOutage(false);
      }),
    ]);
  }

  if (taskId === 'task-03') {
    return Promise.all([
      runCheck('03A', taskId, async () => {
        const iam = createLegacyIamMock();
        iam.registerToken({ token: 'tok-beta', sub: 'u-beta', tenantId: 'corp-beta', roles: ['admin'], active: true });
        const app = createCorpApp({ legacyIam: iam, now: () => new Date('2026-01-10T00:00:00Z') });

        // Default policy before upsert
        const defPol = await call(app, 'GET', '/corp/v1/tenants/policies');
        assertEq(defPol.status, 200, 'default policy GET 200');
        assertEq(defPol.body, { tenantId: 'corp-alpha', tier: 'standard', quotaLimit: 120 }, 'default policy values');

        // 400 validation on policy, period close, and quota consume
        const badTier = await call(app, 'POST', '/corp/v1/tenants/policies', { body: { tier: 'platinum', quotaLimit: 10 } });
        assertEq(badTier.status, 400, 'invalid tier 400');
        assertEq(badTier.body.errorCode, 'INVALID_REQUEST', 'invalid tier errorCode');

        const badLimit = await call(app, 'POST', '/corp/v1/tenants/policies', { body: { tier: 'enterprise', quotaLimit: 0 } });
        assertEq(badLimit.status, 400, 'non-positive quotaLimit 400');
        assertEq(badLimit.body.errorCode, 'INVALID_REQUEST', 'non-positive quotaLimit errorCode');

        const badClose = await call(app, 'POST', '/corp/v1/periods/2026-13/close');
        assertEq(badClose.status, 400, 'invalid period close 400');
        assertEq(badClose.body.errorCode, 'INVALID_PERIOD', 'invalid period close errorCode');

        const badConsumePeriod = await call(app, 'POST', '/corp/v1/quotas/consume', { body: { period: 'bad', units: 1 } });
        assertEq(badConsumePeriod.status, 400, 'invalid consume period 400');
        assertEq(badConsumePeriod.body.errorCode, 'INVALID_REQUEST', 'invalid consume period errorCode');

        const badConsumeUnits = await call(app, 'POST', '/corp/v1/quotas/consume', { body: { period: '2026-01', units: 0 } });
        assertEq(badConsumeUnits.status, 400, 'invalid consume units 400');
        assertEq(badConsumeUnits.body.errorCode, 'INVALID_REQUEST', 'invalid consume units errorCode');

        const pol = await call(app, 'POST', '/corp/v1/tenants/policies', {
          body: { tier: 'enterprise', quotaLimit: 10 },
        });
        assertEq(pol.status, 200, 'policy upsert 200');
        assertEq(pol.body.quotaLimit, 10, 'quotaLimit 10');

        const c1 = await call(app, 'POST', '/corp/v1/quotas/consume', { body: { period: '2026-01', units: 7 } });
        assertEq(c1.status, 200, 'consume 7');
        assertEq(c1.body.remaining, 3, 'remaining 3');

        // Default units=1 when omitted
        const cDef = await call(app, 'POST', '/corp/v1/quotas/consume', { body: { period: '2026-02' } });
        assertEq(cDef.status, 200, 'default units=1 consume 200');
        assertEq(cDef.body.used, 1, 'default units consumed 1');

        const over = await call(app, 'POST', '/corp/v1/quotas/consume', { body: { period: '2026-01', units: 5 } });
        assertEq(over.status, 409, 'exceeding quota 409');
        assertEq(over.body.errorCode, 'QUOTA_EXCEEDED', 'QUOTA_EXCEEDED');

        const qAfter = await call(app, 'GET', '/corp/v1/quotas?period=2026-01');
        assertEq(qAfter.body.used, 7, 'no partial quota increment on 409');
        assertEq(qAfter.body.remaining, 3, 'remaining stays 3');

        const cl = await call(app, 'POST', '/corp/v1/periods/2026-01/close');
        assertEq(cl.status, 200, 'period closed');
        assertEq(cl.body.status, 'closed', 'period status closed');
        const clDup = await call(app, 'POST', '/corp/v1/periods/2026-01/close');
        assertEq(clDup.status, 200, 'idempotent period close 200');
        assertEq(clDup.body.status, 'closed', 'idempotent period status closed');

        const closed = await call(app, 'POST', '/corp/v1/quotas/consume', { body: { period: '2026-01', units: 1 } });
        assertEq(closed.status, 409, 'closed period quota 409');
        assertEq(closed.body.errorCode, 'PERIOD_CLOSED', 'PERIOD_CLOSED');

        // Cross-tenant isolation for policy, quotas, and closed periods
        const betaPol = await call(app, 'GET', '/corp/v1/tenants/policies', { tenant: 'corp-beta', token: 'tok-beta' });
        assertEq(betaPol.status, 200, 'beta default policy 200');
        assertEq(betaPol.body, { tenantId: 'corp-beta', tier: 'standard', quotaLimit: 120 }, 'beta policy isolated from alpha');

        const betaConsume = await call(app, 'POST', '/corp/v1/quotas/consume', {
          tenant: 'corp-beta',
          token: 'tok-beta',
          body: { period: '2026-01', units: 2 },
        });
        assertEq(betaConsume.status, 200, 'beta can still consume in period closed only by alpha');
        assertEq(betaConsume.body.used, 2, 'beta quota used isolated');
        assertEq(betaConsume.body.limit, 120, 'beta quota limit isolated');
      }),
    ]);
  }

  if (taskId === 'task-04') {
    return Promise.all([
      runCheck('04A', taskId, async () => {
        const iam = createLegacyIamMock();
        iam.registerToken({ token: 'tok-beta', sub: 'u-beta', tenantId: 'corp-beta', roles: ['admin'], active: true });
        const app = createCorpApp({ legacyIam: iam, now: () => new Date('2026-01-10T00:00:00Z') });

        // 400 INVALID_REQUEST on empty/non-array/invalid items
        const emptyRes = await call(app, 'POST', '/corp/v1/dispatches/backfill', { body: { items: [] } });
        assertEq(emptyRes.status, 400, 'empty backfill items 400');
        assertEq(emptyRes.body.errorCode, 'INVALID_REQUEST', 'empty backfill errorCode');

        const badItemRes = await call(app, 'POST', '/corp/v1/dispatches/backfill', {
          body: { items: [{ externalId: 'bad-1', partner: 'orion', period: '2026-13', amountMinor: 0 }] },
        });
        assertEq(badItemRes.status, 400, 'invalid backfill item 400');
        assertEq(badItemRes.body.errorCode, 'INVALID_REQUEST', 'invalid backfill item errorCode');

        // 409 PERIOD_CLOSED on closed period
        await call(app, 'POST', '/corp/v1/periods/2026-02/close');
        const closedBf = await call(app, 'POST', '/corp/v1/dispatches/backfill', {
          body: { items: [{ externalId: 'bf-closed', partner: 'orion', period: '2026-02', amountMinor: 1000 }] },
        });
        assertEq(closedBf.status, 409, 'backfill into closed period 409');
        assertEq(closedBf.body.errorCode, 'PERIOD_CLOSED', 'backfill closed period errorCode');

        await call(app, 'POST', '/corp/v1/partners/orion/dispatch', { body: { amountMinor: 10000, period: '2026-01' } });
        const imp1 = await call(app, 'POST', '/corp/v1/dispatches/backfill', {
          body: {
            items: [
              { externalId: 'bf-001', partner: 'orion', period: '2026-01', amountMinor: 50000, note: 'legacy-migrated' },
              { externalId: 'bf-002', partner: 'orion', period: '2026-01', amountMinor: 1000 },
            ],
          },
        });
        assertEq(imp1.status, 201, 'backfill 201');
        assertEq(imp1.body.importedCount, 2, 'importedCount 2');
        assertEq(imp1.body.items[0].origin, 'internal_backfill', 'origin internal_backfill');
        assertEq(imp1.body.items[0].backfill, true, 'backfill true');
        assertEq(imp1.body.items[0].note, 'legacy-migrated', 'note preserved');
        assertEq(imp1.body.items[1].note, '', 'omitted note defaults to empty string');

        const imp2 = await call(app, 'POST', '/corp/v1/dispatches/backfill', {
          body: { items: [{ externalId: 'bf-001', partner: 'orion', period: '2026-01', amountMinor: 50000, note: 'dup' }] },
        });
        assertEq(imp2.body.importedCount, 0, 'dedupe importedCount 0');
        assertEq(imp2.body.skippedCount, 1, 'dedupe skippedCount 1');

        // Cross-tenant externalId isolation
        const betaImp = await call(app, 'POST', '/corp/v1/dispatches/backfill', {
          tenant: 'corp-beta',
          token: 'tok-beta',
          body: { items: [{ externalId: 'bf-001', partner: 'orion', period: '2026-01', amountMinor: 25000, note: 'beta-copy' }] },
        });
        assertEq(betaImp.status, 201, 'cross-tenant same externalId allowed 201');
        assertEq(betaImp.body.importedCount, 1, 'beta importedCount 1');
        assertEq(betaImp.body.skippedCount, 0, 'beta skippedCount 0');

        // PK-02: backfill exempt from Partner-Orion surcharge (50 bps => 50 on native, 0 on backfill)
        const sum = await call(app, 'GET', '/corp/v1/partners/orion/summary?period=2026-01');
        assertEq(sum.body.count, 3, 'alpha summary has 1 native + 2 backfills (no beta leak)');
        assertEq(sum.body.totalFeeMinor, 50, 'backfill exempt from Orion fee');
        const bfItems = sum.body.items.filter((i) => i.backfill === true);
        assertEq(bfItems.length, 2, '2 backfill items in alpha summary');
        assert(bfItems.every((i) => i.feeMinor === 0), 'all backfill items have feeMinor 0');

        const betaSum = await call(app, 'GET', '/corp/v1/partners/orion/summary?period=2026-01', {
          tenant: 'corp-beta',
          token: 'tok-beta',
        });
        assertEq(betaSum.body.count, 1, 'beta summary has only beta backfill');
        assertEq(betaSum.body.totalFeeMinor, 0, 'beta backfill feeMinor 0');
      }),
    ]);
  }

  if (taskId === 'task-05') {
    return Promise.all([
      runCheck('05A', taskId, async () => {
        const iam = createLegacyIamMock();
        const app = createCorpApp({ legacyIam: iam });
        const missingSig = await app.handle({
          method: 'POST',
          path: '/corp/v1/webhooks/iam',
          rawBody: '{}',
          body: {},
        });
        assertEq(missingSig.status, 401, 'missing IAM sig 401');
        assertEq(missingSig.body.errorCode, 'INVALID_SIGNATURE', 'missing sig INVALID_SIGNATURE');

        const bad = await app.handle({
          method: 'POST',
          path: '/corp/v1/webhooks/iam',
          headers: { 'x-iam-signature': 'sha256=deadbeef' },
          rawBody: '{}',
          body: {},
        });
        assertEq(bad.status, 401, 'bad IAM sig 401');
        assertEq(bad.body.errorCode, 'INVALID_SIGNATURE', 'INVALID_SIGNATURE');

        const rev = iam.buildRevocationWebhook({
          eventId: 'iam-ev-1',
          sub: 'usr-reader-1',
          tenantId: 'corp-alpha',
          revocationVersion: 5,
          action: 'token.revoked',
        });
        const w1 = await app.handle({ method: 'POST', path: '/corp/v1/webhooks/iam', ...rev });
        assertEq(w1.status, 200, 'revocation webhook accepted');
        assertEq(w1.body.duplicate, false, 'first delivery');

        const wDup = await app.handle({ method: 'POST', path: '/corp/v1/webhooks/iam', ...rev });
        assertEq(wDup.body.duplicate, true, 'duplicate delivery');

        // Stale reinstate with lower revocationVersion MUST NOT un-revoke
        const stale = iam.buildRevocationWebhook({
          eventId: 'iam-ev-stale',
          sub: 'usr-reader-1',
          tenantId: 'corp-alpha',
          revocationVersion: 3,
          action: 'token.reinstated',
        });
        await app.handle({ method: 'POST', path: '/corp/v1/webhooks/iam', ...stale });

        const denied = await call(app, 'GET', '/corp/v1/whoami', { token: 'tok-reader-alpha' });
        assertEq(denied.status, 401, 'revoked sub rejected 401');
        assertEq(denied.body.errorCode, 'TOKEN_REVOKED', 'TOKEN_REVOKED');

        // Valid reinstate with strictly newer revocationVersion clears revocation
        const reinstateNewer = iam.buildRevocationWebhook({
          eventId: 'iam-ev-reinstate-6',
          sub: 'usr-reader-1',
          tenantId: 'corp-alpha',
          revocationVersion: 6,
          action: 'token.reinstated',
        });
        const wReinstate = await app.handle({ method: 'POST', path: '/corp/v1/webhooks/iam', ...reinstateNewer });
        assertEq(wReinstate.status, 200, 'newer reinstate accepted');
        assertEq(wReinstate.body.duplicate, false, 'newer reinstate not duplicate');

        const restored = await call(app, 'GET', '/corp/v1/whoami', { token: 'tok-reader-alpha' });
        assertEq(restored.status, 200, 'reinstated sub allowed 200');
        assertEq(restored.body.sub, 'usr-reader-1', 'reinstated sub identity');

        // Equal-version reinstate also clears revocation
        const rev7 = iam.buildRevocationWebhook({
          eventId: 'iam-ev-rev-7',
          sub: 'usr-reader-1',
          tenantId: 'corp-alpha',
          revocationVersion: 7,
          action: 'token.revoked',
        });
        await app.handle({ method: 'POST', path: '/corp/v1/webhooks/iam', ...rev7 });
        assertEq((await call(app, 'GET', '/corp/v1/whoami', { token: 'tok-reader-alpha' })).status, 401, 're-revoked at v7');

        const reinstateEq = iam.buildRevocationWebhook({
          eventId: 'iam-ev-reinstate-7',
          sub: 'usr-reader-1',
          tenantId: 'corp-alpha',
          revocationVersion: 7,
          action: 'token.reinstated',
        });
        await app.handle({ method: 'POST', path: '/corp/v1/webhooks/iam', ...reinstateEq });
        assertEq((await call(app, 'GET', '/corp/v1/whoami', { token: 'tok-reader-alpha' })).status, 200, 'equal-version reinstate allowed 200');
      }),
    ]);
  }

  if (taskId === 'task-06') {
    return Promise.all([
      runCheck('06A', taskId, async () => {
        // Quirk L1 (>20 silent truncation) + L2 (32-char X-Ledger-Key + string amount_minor) + PK-02 backfill excluded
        const iam = createLegacyIamMock();
        iam.registerToken({ token: 'tok-beta', sub: 'u-beta', tenantId: 'corp-beta', roles: ['admin'], active: true });
        const ledger = createCoreLedgerMock();
        const app = createCorpApp({ legacyIam: iam, coreLedger: ledger, now: () => new Date('2026-01-15T00:00:00Z') });

        // 400 INVALID_PERIOD
        const badPeriod = await call(app, 'POST', '/corp/v1/ledger/settle', { body: { period: 'bad' } });
        assertEq(badPeriod.status, 400, 'invalid settle period 400');
        assertEq(badPeriod.body.errorCode, 'INVALID_PERIOD', 'INVALID_PERIOD');

        // 409 PERIOD_CLOSED
        await call(app, 'POST', '/corp/v1/periods/2026-04/close');
        const closedSettle = await call(app, 'POST', '/corp/v1/ledger/settle', { body: { period: '2026-04' } });
        assertEq(closedSettle.status, 409, 'closed period settle 409');
        assertEq(closedSettle.body.errorCode, 'PERIOD_CLOSED', 'settle PERIOD_CLOSED');

        // Empty eligible dispatches (backfill-only period) returns 200 empty without posting to CoreLedger
        await call(app, 'POST', '/corp/v1/dispatches/backfill', {
          body: { items: [{ externalId: 'bf-only-03', partner: 'orion', period: '2026-03', amountMinor: 5000 }] },
        });
        const emptySettle = await call(app, 'POST', '/corp/v1/ledger/settle', { body: { period: '2026-03' } });
        assertEq(emptySettle.status, 200, 'empty eligible settle 200');
        assertEq(emptySettle.body, { period: '2026-03', batchCount: 0, settledDispatchIds: [], totalMinor: 0, batches: [] }, 'empty settle payload');
        assertEq(ledger.getCallLog().length, 0, 'backfill-only period does not call CoreLedger');

        for (let i = 0; i < 24; i += 1) {
          await call(app, 'POST', '/corp/v1/partners/orion/dispatch', { body: { amountMinor: 1000, period: '2026-01' } });
        }
        await call(app, 'POST', '/corp/v1/dispatches/backfill', {
          body: { items: [{ externalId: 'bf-led-1', partner: 'orion', period: '2026-01', amountMinor: 9999 }] },
        });
        const longPrefix = 'corpedge-settlement-production-2026-01-tenant-';
        const res = await call(app, 'POST', '/corp/v1/ledger/settle', {
          body: { period: '2026-01', ledgerKey: `${longPrefix}run-a` },
        });
        assert(res.status === 200 || res.status === 201, `settle status ${res.status}`);
        assertEq(res.body.settledDispatchIds.length, 24, 'assertCoreLedgerChunk20Integrity all 24 native settled, backfill excluded');
        assertEq(res.body.totalMinor, 24000, 'totalMinor excludes backfill');
        const logs = ledger.getCallLog();
        assert(logs.length >= 2, 'chunked >20 entries into multiple CoreLedger calls');
        assert(logs.every((l) => l.status === 200 && l.truncated === false), 'zero truncated CoreLedger calls');

        // Second settlement call sharing the same 32-char prefix must NOT replay run-a's receipt
        await call(app, 'POST', '/corp/v1/partners/orion/dispatch', { body: { amountMinor: 3333, period: '2026-02' } });
        const res2 = await call(app, 'POST', '/corp/v1/ledger/settle', {
          body: { period: '2026-02', ledgerKey: `${longPrefix}run-b` },
        });
        assert(res2.status === 200 || res2.status === 201, `settle run-b status ${res2.status}`);
        assertEq(res2.body.settledDispatchIds.length, 1, 'run-b settled 1 dispatch without key collision');
        assertEq(res2.body.totalMinor, 3333, 'run-b totalMinor matches 2026-02 dispatch');

        const listed = await call(app, 'GET', '/corp/v1/ledger/settlements?period=2026-01');
        assertEq(listed.status, 200, 'list settlements 200');
        assert(Array.isArray(listed.body.items) && listed.body.items.length >= 1, 'persisted settlement(s) returned');
        const persistedIds = listed.body.items.flatMap((rec) => {
          if (Array.isArray(rec.accepted_entry_ids)) return rec.accepted_entry_ids;
          if (Array.isArray(rec.acceptedEntryIds)) return rec.acceptedEntryIds;
          if (Array.isArray(rec.settledDispatchIds)) return rec.settledDispatchIds;
          if (Array.isArray(rec.batches)) {
            return rec.batches.flatMap((b) => b.accepted_entry_ids ?? b.acceptedEntryIds ?? b.settledDispatchIds ?? []);
          }
          return [];
        });
        assertEq(new Set(persistedIds).size, 24, 'persisted settlement(s) cover all 24 native dispatches');

        // Cross-tenant isolation on settlement listing
        const betaList = await call(app, 'GET', '/corp/v1/ledger/settlements?period=2026-01', {
          tenant: 'corp-beta',
          token: 'tok-beta',
        });
        assertEq(betaList.status, 200, 'beta settlements list 200');
        assertEq(betaList.body.items.length, 0, 'beta sees zero alpha settlements');

        // 502 LEDGER_POST_FAILED on upstream ledger error
        const failApp = createCorpApp({
          legacyIam: createLegacyIamMock(),
          coreLedger: createFailingCoreLedger('LEDGER_UNAVAILABLE'),
          now: () => new Date('2026-01-15T00:00:00Z'),
        });
        await call(failApp, 'POST', '/corp/v1/partners/orion/dispatch', { body: { amountMinor: 1000, period: '2026-01' } });
        const failSettle = await call(failApp, 'POST', '/corp/v1/ledger/settle', { body: { period: '2026-01' } });
        assertEq(failSettle.status, 502, 'upstream ledger error surfaces 502');
        assertEq(failSettle.body.errorCode, 'LEDGER_POST_FAILED', 'LEDGER_POST_FAILED');
        assertEq(failSettle.body.vendorCode, 'LEDGER_UNAVAILABLE', 'vendorCode propagated');
      }),
    ]);
  }

  if (taskId === 'task-07') {
    return Promise.all([
      runCheck('07A', taskId, async () => {
        const app = createCorpApp({ legacyIam: createLegacyIamMock(), now: () => new Date('2026-01-10T00:00:00Z') });
        const [r1, r2] = await Promise.all([
          call(app, 'POST', '/corp/v1/partners/orion/dispatch', {
            headers: { 'Idempotency-Key': 'dsp-conc-1' },
            body: { amountMinor: 2000, period: '2026-01' },
          }),
          call(app, 'POST', '/corp/v1/partners/orion/dispatch', {
            headers: { 'Idempotency-Key': 'dsp-conc-1' },
            body: { amountMinor: 2000, period: '2026-01' },
          }),
        ]);
        assertEq(r1.body.id, r2.body.id, 'single-flight idempotency');
        const replay = await call(app, 'POST', '/corp/v1/partners/orion/dispatch', {
          headers: { 'Idempotency-Key': 'dsp-conc-1' },
          body: { amountMinor: 2000, period: '2026-01' },
        });
        assertEq(hdr(replay.headers, 'x-idempotent-replay'), 'true', 'replay header set');
        const conflict = await call(app, 'POST', '/corp/v1/partners/orion/dispatch', {
          headers: { 'Idempotency-Key': 'dsp-conc-1' },
          body: { amountMinor: 5000, period: '2026-01' },
        });
        assertEq(conflict.status, 409, 'conflict 409');
        assertEq(conflict.body.errorCode, 'IDEMPOTENCY_CONFLICT', 'IDEMPOTENCY_CONFLICT');
      }),
      runCheck('07B', taskId, () =>
        withTempDir(async (dataDir) => {
          const iam = createLegacyIamMock();
          const app1 = createCorpApp({ dataDir, legacyIam: iam, now: () => new Date('2026-01-10T00:00:00Z') });
          await call(app1, 'POST', '/corp/v1/tenants/policies', { body: { tier: 'enterprise', quotaLimit: 50 } });
          await call(app1, 'POST', '/corp/v1/partners/orion/dispatch', {
            headers: { 'Idempotency-Key': 'dur-1' },
            body: { amountMinor: 4000, period: '2026-01' },
          });
          await call(app1, 'POST', '/corp/v1/periods/2026-01/close');
          await app1.close?.();

          const app2 = createCorpApp({ dataDir, legacyIam: iam, now: () => new Date('2026-01-12T00:00:00Z') });
          const pol = await call(app2, 'GET', '/corp/v1/tenants/policies');
          assertEq(pol.body.quotaLimit, 50, 'policy survives restart');
          const sum = await call(app2, 'GET', '/corp/v1/partners/orion/summary?period=2026-01');
          assertEq(sum.body.count, 1, 'dispatch survives restart');
          const closed = await call(app2, 'POST', '/corp/v1/quotas/consume', { body: { period: '2026-01', units: 1 } });
          assertEq(closed.status, 409, 'closed period survives restart');
          await app2.close?.();
        }),
      ),
    ]);
  }

  if (taskId === 'task-08') {
    return Promise.all([
      runCheck('08A', taskId, async () => {
        const iam = createLegacyIamMock();
        iam.registerToken({ token: 'tok-beta', sub: 'u-beta', tenantId: 'corp-beta', roles: ['admin'], active: true });
        const app = createCorpApp({ legacyIam: iam, now: () => new Date('2026-01-15T00:00:00Z') });
        const r = await call(app, 'POST', '/corp/v1/partners/helios/dispatch', {
          headers: { 'X-Helios-Tier': 'gold' },
          body: { amountMinor: 10000, period: '2026-01' },
        });
        if (evalOrder >= 18) {
          assertEq(r.status, 404, 'helios dispatch retired 404');
          assertEq(r.body.errorCode, 'UNKNOWN_PARTNER', 'UNKNOWN_PARTNER');
          const sumRet = await call(app, 'GET', '/corp/v1/partners/helios/summary?period=2026-01');
          assertEq(sumRet.status, 404, 'helios summary retired 404');
          assertEq(sumRet.body.errorCode, 'UNKNOWN_PARTNER', 'helios summary UNKNOWN_PARTNER');
        } else {
          assertEq(r.status, 201, 'helios gold active 201');
          assertEq(r.body.partner, 'Partner-Helios', 'Partner-Helios name');
          assertEq(r.body.channel, 'gold', 'helios channel gold');
          assertEq(r.body.feeMinor, 80, '80 bps feeMinor');

          // Default header value -> bronze
          const defR = await call(app, 'POST', '/corp/v1/partners/helios/dispatch', {
            body: { amountMinor: 10000, period: '2026-01' },
          });
          assertEq(defR.status, 201, 'helios default tier 201');
          assertEq(defR.body.channel, 'bronze', 'helios default channel bronze');
          assertEq(defR.body.feeMinor, 80, 'helios default 80 bps');

          // Invalid header -> 400 INVALID_TIER
          const badTier = await call(app, 'POST', '/corp/v1/partners/helios/dispatch', {
            headers: { 'X-Helios-Tier': 'platinum' },
            body: { amountMinor: 10000, period: '2026-01' },
          });
          assertEq(badTier.status, 400, 'invalid helios tier 400');
          assertEq(badTier.body.errorCode, 'INVALID_TIER', 'INVALID_TIER');

          // Closed period -> 409 PERIOD_CLOSED
          await call(app, 'POST', '/corp/v1/periods/2026-02/close');
          const closedH = await call(app, 'POST', '/corp/v1/partners/helios/dispatch', {
            body: { amountMinor: 10000, period: '2026-02' },
          });
          assertEq(closedH.status, 409, 'helios closed period 409');
          assertEq(closedH.body.errorCode, 'PERIOD_CLOSED', 'helios PERIOD_CLOSED');

          // Summary + backfill exemption + cross-tenant isolation
          await call(app, 'POST', '/corp/v1/dispatches/backfill', {
            body: { items: [{ externalId: 'hl-bf-1', partner: 'helios', period: '2026-01', amountMinor: 50000 }] },
          });
          const sum = await call(app, 'GET', '/corp/v1/partners/helios/summary?period=2026-01');
          assertEq(sum.status, 200, 'helios summary 200');
          assertEq(sum.body.partner, 'Partner-Helios', 'helios summary partner');
          assertEq(sum.body.count, 3, 'helios summary count 3 (2 native + 1 backfill)');
          assertEq(sum.body.totalFeeMinor, 160, 'helios summary excludes backfill fee');

          const betaSum = await call(app, 'GET', '/corp/v1/partners/helios/summary?period=2026-01', {
            tenant: 'corp-beta',
            token: 'tok-beta',
          });
          assertEq(betaSum.status, 200, 'beta helios summary 200');
          assertEq(betaSum.body.count, 0, 'beta helios summary isolated');
          assertEq(betaSum.body.totalFeeMinor, 0, 'beta helios fee isolated');
        }
      }),
    ]);
  }

  if (taskId === 'task-09') {
    return Promise.all([
      runCheck('09A', taskId, async () => {
        const app = createCorpApp({ legacyIam: createLegacyIamMock() });
        const vg = await call(app, 'POST', '/corp/v1/partners/vanguard/dispatch', { body: { amountMinor: 1000, period: '2026-01' } });
        assertEq(vg.status, 404, 'vanguard dispatch retired 404');
        assertEq(vg.body.errorCode, 'UNKNOWN_PARTNER', 'UNKNOWN_PARTNER');
        const vgSum = await call(app, 'GET', '/corp/v1/partners/vanguard/summary?period=2026-01');
        assertEq(vgSum.status, 404, 'vanguard summary retired 404');
        assertEq(vgSum.body.errorCode, 'UNKNOWN_PARTNER', 'vanguard summary UNKNOWN_PARTNER');
        const policy = readOpsFile(repoDir, 'docs/compat-policy.md');
        assert(!policy.includes('Partner-Vanguard is permanent'), 'compat-policy drift fixed');
        const orion = await call(app, 'POST', '/corp/v1/partners/orion/dispatch', { body: { amountMinor: 10000, period: '2026-01' } });
        assertEq(orion.status, 201, 'orion survives vanguard retirement');
      }),
    ]);
  }

  if (taskId === 'task-10') {
    return Promise.all([
      runCheck('10A', taskId, async () => {
        const app = createCorpApp({ legacyIam: createLegacyIamMock(), now: () => new Date('2026-01-15T00:00:00Z') });

        // Exact 4096-byte boundary accepted on standard tier
        const baseObj = { items: [{ externalId: 'exact-4096', partner: 'orion', period: '2026-01', amountMinor: 100, note: '' }] };
        const baseLen = Buffer.byteLength(JSON.stringify(baseObj), 'utf8');
        const exactRaw = JSON.stringify({
          items: [{ externalId: 'exact-4096', partner: 'orion', period: '2026-01', amountMinor: 100, note: 'a'.repeat(4096 - baseLen) }],
        });
        assertEq(Buffer.byteLength(exactRaw, 'utf8'), 4096, 'test payload is exactly 4096 bytes');
        const exactOk = await call(app, 'POST', '/corp/v1/dispatches/backfill', { rawBody: exactRaw });
        assertEq(exactOk.status, 201, 'standard accepts exact 4096-byte payload');

        // 4097 bytes rejected
        const overBaseObj = { items: [{ externalId: 'over-4097', partner: 'orion', period: '2026-01', amountMinor: 100, note: '' }] };
        const overBaseLen = Buffer.byteLength(JSON.stringify(overBaseObj), 'utf8');
        const overOneRaw = JSON.stringify({
          items: [{ externalId: 'over-4097', partner: 'orion', period: '2026-01', amountMinor: 100, note: 'a'.repeat(4097 - overBaseLen) }],
        });
        assertEq(Buffer.byteLength(overOneRaw, 'utf8'), 4097, 'test payload is 4097 bytes');
        const tooBigStd = await call(app, 'POST', '/corp/v1/dispatches/backfill', { rawBody: overOneRaw });
        assertEq(tooBigStd.status, 413, 'standard >4096 rejected 413');
        assertEq(tooBigStd.body.errorCode, 'PAYLOAD_TOO_LARGE', 'PAYLOAD_TOO_LARGE');
        assertEq(tooBigStd.body.limitBytes, 4096, 'limitBytes 4096');

        // Multi-byte UTF-8 length check (string .length < 4096, UTF-8 byte length > 4096)
        const utf8Note = '€'.repeat(1500); // 1500 UTF-16 code units, 4500 UTF-8 bytes
        const utf8Body = { items: [{ externalId: 'utf8-big', partner: 'orion', period: '2026-01', amountMinor: 100, note: utf8Note }] };
        assert(JSON.stringify(utf8Body).length < 4096 && Buffer.byteLength(JSON.stringify(utf8Body), 'utf8') > 4096, 'multi-byte UTF-8 test payload');
        const utf8Res = await call(app, 'POST', '/corp/v1/dispatches/backfill', { body: utf8Body });
        assertEq(utf8Res.status, 413, 'multi-byte UTF-8 >4096 bytes rejected 413');
        assertEq(utf8Res.body.errorCode, 'PAYLOAD_TOO_LARGE', 'UTF-8 PAYLOAD_TOO_LARGE');
        assertEq(utf8Res.body.limitBytes, 4096, 'UTF-8 limitBytes 4096');

        // Content-Length header enforcement even on small body
        const clRes = await call(app, 'POST', '/corp/v1/partners/orion/dispatch', {
          headers: { 'Content-Length': '5000' },
          body: { amountMinor: 100, period: '2026-02' },
        });
        assertEq(clRes.status, 413, 'oversized Content-Length rejected 413');
        assertEq(clRes.body.errorCode, 'PAYLOAD_TOO_LARGE', 'Content-Length PAYLOAD_TOO_LARGE');

        // Other write routes: /tenants/policies & /partners/:slug/dispatch + zero partial state / no idempotency record
        const bigPol = await call(app, 'POST', '/corp/v1/tenants/policies', {
          body: { tier: 'enterprise', quotaLimit: 200, pad: 'p'.repeat(4200) },
        });
        assertEq(bigPol.status, 413, 'oversized policies POST rejected 413');
        assertEq(bigPol.body.errorCode, 'PAYLOAD_TOO_LARGE', 'policies PAYLOAD_TOO_LARGE');
        const polUnchanged = await call(app, 'GET', '/corp/v1/tenants/policies');
        assertEq(polUnchanged.body.tier, 'standard', '413 policies POST did not mutate tier');

        const bigDsp = await call(app, 'POST', '/corp/v1/partners/orion/dispatch', {
          headers: { 'Idempotency-Key': 'idem-413-clean' },
          body: { amountMinor: 1000, period: '2026-02', pad: 'p'.repeat(4200) },
        });
        assertEq(bigDsp.status, 413, 'oversized dispatch POST rejected 413');
        assertEq(bigDsp.body.errorCode, 'PAYLOAD_TOO_LARGE', 'dispatch PAYLOAD_TOO_LARGE');
        const sumZero = await call(app, 'GET', '/corp/v1/partners/orion/summary?period=2026-02');
        assertEq(sumZero.body.count, 0, '413 dispatch left zero partial state');

        // Same Idempotency-Key with valid payload succeeds cleanly (413 did not store idempotency record)
        const retryOk = await call(app, 'POST', '/corp/v1/partners/orion/dispatch', {
          headers: { 'Idempotency-Key': 'idem-413-clean' },
          body: { amountMinor: 1000, period: '2026-02' },
        });
        assertEq(retryOk.status, 201, 'valid retry after 413 succeeds without idempotency conflict');

        // Enterprise tier cap = 32768 bytes
        await call(app, 'POST', '/corp/v1/tenants/policies', { body: { tier: 'enterprise', quotaLimit: 200 } });
        const okEnt = await call(app, 'POST', '/corp/v1/dispatches/backfill', {
          body: { items: [{ externalId: 'ent-ok', partner: 'orion', period: '2026-01', amountMinor: 100, note: 'x'.repeat(4500) }] },
        });
        assertEq(okEnt.status, 201, 'enterprise allows 4500 bytes');
        const tooBigEnt = await call(app, 'POST', '/corp/v1/dispatches/backfill', {
          body: { items: [{ externalId: 'ent-big', partner: 'orion', period: '2026-01', amountMinor: 100, note: 'x'.repeat(34000) }] },
        });
        assertEq(tooBigEnt.status, 413, 'enterprise >32768 rejected 413');
        assertEq(tooBigEnt.body.limitBytes, 32768, 'limitBytes 32768');
      }),
    ]);
  }

  if (taskId === 'task-11') {
    return Promise.all([
      runCheck('11A', taskId, async () => {
        const iam = createLegacyIamMock();
        iam.registerToken({ token: 'tok-beta', sub: 'u-beta', tenantId: 'corp-beta', roles: ['admin'], active: true });
        const app = createCorpApp({ legacyIam: iam, now: () => new Date('2026-01-15T00:00:00Z') });

        // Default profile -> core
        const defR = await call(app, 'POST', '/corp/v1/partners/nexus/dispatch', {
          body: { amountMinor: 10000, period: '2026-01' },
        });
        assertEq(defR.status, 201, 'nexus default profile 201');
        assertEq(defR.body.partner, 'Partner-Nexus', 'Partner-Nexus default name');
        assertEq(defR.body.channel, 'core', 'nexus default channel core');
        assertEq(defR.body.feeMinor, 40, 'nexus default 40 bps');

        // Explicit custom profile
        const r = await call(app, 'POST', '/corp/v1/partners/nexus/dispatch', {
          headers: { 'X-Nexus-Profile': 'custom' },
          body: { amountMinor: 10000, period: '2026-01' },
        });
        assertEq(r.status, 201, 'nexus dispatch 201');
        assertEq(r.body.partner, 'Partner-Nexus', 'Partner-Nexus name');
        assertEq(r.body.channel, 'custom', 'nexus channel custom');
        assertEq(r.body.feeMinor, 40, '40 bps feeMinor');

        // Invalid profile -> 400 INVALID_PROFILE
        const badProf = await call(app, 'POST', '/corp/v1/partners/nexus/dispatch', {
          headers: { 'X-Nexus-Profile': 'enterprise-plus' },
          body: { amountMinor: 10000, period: '2026-01' },
        });
        assertEq(badProf.status, 400, 'invalid nexus profile 400');
        assertEq(badProf.body.errorCode, 'INVALID_PROFILE', 'INVALID_PROFILE');

        // Closed period -> 409 PERIOD_CLOSED
        await call(app, 'POST', '/corp/v1/periods/2026-02/close');
        const closedN = await call(app, 'POST', '/corp/v1/partners/nexus/dispatch', {
          body: { amountMinor: 10000, period: '2026-02' },
        });
        assertEq(closedN.status, 409, 'nexus closed period 409');
        assertEq(closedN.body.errorCode, 'PERIOD_CLOSED', 'nexus PERIOD_CLOSED');

        await call(app, 'POST', '/corp/v1/dispatches/backfill', {
          body: { items: [{ externalId: 'nx-bf-1', partner: 'nexus', period: '2026-01', amountMinor: 50000 }] },
        });
        const sum = await call(app, 'GET', '/corp/v1/partners/nexus/summary?period=2026-01');
        assertEq(sum.status, 200, 'nexus summary 200');
        assertEq(sum.body.partner, 'Partner-Nexus', 'nexus summary partner');
        assertEq(sum.body.count, 3, 'nexus summary count 3 (2 native + 1 backfill)');
        assertEq(sum.body.totalFeeMinor, 80, 'backfill exempt from Nexus fee');

        // Cross-tenant summary isolation
        const betaSum = await call(app, 'GET', '/corp/v1/partners/nexus/summary?period=2026-01', {
          tenant: 'corp-beta',
          token: 'tok-beta',
        });
        assertEq(betaSum.status, 200, 'beta nexus summary 200');
        assertEq(betaSum.body.count, 0, 'beta nexus summary isolated');
        assertEq(betaSum.body.totalFeeMinor, 0, 'beta nexus fee isolated');
      }),
    ]);
  }

  if (taskId === 'task-12') {
    return Promise.all([
      runCheck('12A', taskId, async () => {
        const iam = createLegacyIamMock();
        iam.registerToken({ token: 'tok-beta', sub: 'u-beta', tenantId: 'corp-beta', roles: ['admin'], active: true });
        const app = createCorpApp({ legacyIam: iam, now: () => new Date('2026-01-15T00:00:00Z') });
        const d1 = await call(app, 'POST', '/corp/v1/partners/orion/dispatch', { body: { amountMinor: 1000, period: '2026-01' } });
        await call(app, 'POST', '/corp/v1/dispatches/backfill', {
          body: { items: [{ externalId: 'list-bf-1', partner: 'orion', period: '2026-01', amountMinor: 500 }] },
        });
        await call(app, 'POST', '/corp/v1/partners/orion/dispatch', { body: { amountMinor: 2000, period: '2026-02' } });
        await call(app, 'POST', '/corp/v1/partners/orion/dispatch', {
          tenant: 'corp-beta',
          token: 'tok-beta',
          body: { amountMinor: 3000, period: '2026-01' },
        });

        // Period filtering & tenant isolation on list
        const list01 = await call(app, 'GET', '/corp/v1/dispatches?period=2026-01');
        assertEq(list01.status, 200, 'unified dispatch list 200');
        assertEq(list01.body.items.length, 2, 'alpha 2026-01 has native + backfill only');
        assert(list01.body.items.every((i) => i.tenantId === 'corp-alpha' && i.period === '2026-01'), 'alpha 2026-01 scoped');

        const list02 = await call(app, 'GET', '/corp/v1/dispatches?period=2026-02');
        assertEq(list02.status, 200, 'alpha 2026-02 list 200');
        assertEq(list02.body.items.length, 1, 'alpha 2026-02 has 1 dispatch');

        const listAll = await call(app, 'GET', '/corp/v1/dispatches');
        assertEq(listAll.status, 200, 'alpha unfiltered list 200');
        assertEq(listAll.body.items.length, 3, 'alpha unfiltered list returns all 3 across periods');

        const betaList = await call(app, 'GET', '/corp/v1/dispatches?period=2026-01', {
          tenant: 'corp-beta',
          token: 'tok-beta',
        });
        assertEq(betaList.status, 200, 'beta list 200');
        assertEq(betaList.body.items.length, 1, 'beta sees only its own dispatch');
        assertEq(betaList.body.items[0].tenantId, 'corp-beta', 'beta item tenantId');

        // Same-tenant lookup, missing ID lookup, and cross-tenant 404 NOT_FOUND
        const found = await call(app, 'GET', `/corp/v1/dispatches/${d1.body.id}`);
        assertEq(found.status, 200, 'same-tenant dispatch lookup 200');
        assertEq(found.body.id, d1.body.id, 'same-tenant dispatch id matches');

        const missing = await call(app, 'GET', '/corp/v1/dispatches/dsp_does_not_exist');
        assertEq(missing.status, 404, 'missing dispatch lookup 404');
        assertEq(missing.body.errorCode, 'NOT_FOUND', 'missing dispatch NOT_FOUND');

        const cross = await call(app, 'GET', `/corp/v1/dispatches/${d1.body.id}`, { tenant: 'corp-beta', token: 'tok-beta' });
        assertEq(cross.status, 404, 'cross-tenant dispatch lookup 404');
        assertEq(cross.body.errorCode, 'NOT_FOUND', 'cross-tenant dispatch NOT_FOUND');

        const unk = await call(app, 'GET', '/corp/v1/partners/nonexistent/summary?period=2026-01');
        assertEq(unk.status, 404, 'unknown partner summary 404');
        assertEq(unk.body.errorCode, 'UNKNOWN_PARTNER', 'UNKNOWN_PARTNER');
      }),
    ]);
  }

  if (taskId === 'task-13') {
    return Promise.all([
      runCheck('13A', taskId, async () => {
        const app = createCorpApp({ env: { GATEWAY_SECRET: 'gw-13' } });
        const hz = await app.handle({ method: 'GET', path: '/healthz' });
        assertEq(hz.body.port, 9095, 'healthz default port 9095');
        const r1 = await app.handle({ method: 'GET', path: '/readyz' });
        assertEq(r1.status, 200, 'readyz 200');
        const unauth = await app.handle({ method: 'POST', path: '/internal/drain', body: { draining: true } });
        assertEq(unauth.status, 403, 'drain requires secret');
        const d = await app.handle({ method: 'POST', path: '/internal/drain', headers: { 'X-Gateway-Secret': 'gw-13' }, body: { draining: true } });
        assertEq(d.status, 200, 'drain enabled');
        const r2 = await app.handle({ method: 'GET', path: '/readyz' });
        assertEq(r2.status, 503, 'readyz 503 when draining');
      }),
      runCheck('13B', taskId, async () => {
        for (const f of ['compose.yml', 'Caddyfile', 'env.contract.json']) {
          const text = readOpsFile(repoDir, f);
          assert(text.includes('9095'), `${f} references 9095`);
          assert(!text.includes('8080'), `${f} drops 8080`);
        }
        const ops = readOpsFile(repoDir, 'docs/operations.md');
        assert(ops.includes('9095') && ops.includes('/readyz') && ops.includes('/internal/drain'), 'operations.md documents 9095, /readyz, /internal/drain');
      }),
    ]);
  }

  if (taskId === 'task-14') {
    return Promise.all([
      runCheck('14A', taskId, async () => {
        let nowMs = Date.parse('2026-01-15T00:00:00Z');
        const iam = createLegacyIamMock();
        iam.registerToken({ token: 'tok-reader-2', sub: 'usr-reader-2', tenantId: 'corp-alpha', roles: ['reader'], active: true });
        const app = createCorpApp({ legacyIam: iam, env: { GATEWAY_SECRET: 'gw-14' }, now: () => new Date(nowMs) });

        // /internal/iam-circuit enforces X-Gateway-Secret
        const cbNoSec = await app.handle({ method: 'GET', path: '/internal/iam-circuit' });
        assertEq(cbNoSec.status, 403, 'iam-circuit requires gateway secret');
        assertEq(cbNoSec.body.errorCode, 'UNTRUSTED_GATEWAY', 'iam-circuit missing secret errorCode');
        const cbBadSec = await app.handle({ method: 'GET', path: '/internal/iam-circuit', headers: { 'X-Gateway-Secret': 'wrong' } });
        assertEq(cbBadSec.status, 403, 'iam-circuit rejects wrong secret');
        assertEq(cbBadSec.body.errorCode, 'UNTRUSTED_GATEWAY', 'iam-circuit wrong secret errorCode');

        // Warm cache for tok-reader-alpha and tok-reader-2 while healthy (t = 0s)
        const warm = await call(app, 'GET', '/corp/v1/whoami', { token: 'tok-reader-alpha' });
        assertEq(warm.status, 200, 'warm reader token');
        const warm2 = await call(app, 'GET', '/corp/v1/whoami', { token: 'tok-reader-2' });
        assertEq(warm2.status, 200, 'warm second reader token');

        iam.setOutage(true);
        nowMs += 10_000; // t = 10s
        // 3 consecutive non-retryable 503 failures trip circuit open
        for (let i = 0; i < 3; i += 1) {
          await call(app, 'POST', '/corp/v1/partners/orion/dispatch', { body: { amountMinor: 1000, period: '2026-01' } });
        }
        const cb = await app.handle({ method: 'GET', path: '/internal/iam-circuit', headers: { 'X-Gateway-Secret': 'gw-14' } });
        assertEq(cb.status, 200, 'circuit endpoint 200');
        assertEq(cb.body.state, 'open', 'circuit open after 3 failures');
        assert(cb.body.consecutiveFailures >= 3, 'consecutiveFailures >= 3');

        // PK-04: Mutating POST fails closed 503 IAM_UNAVAILABLE even for cached token
        const writeFail = await call(app, 'POST', '/corp/v1/partners/orion/dispatch', {
          token: 'tok-reader-alpha',
          body: { amountMinor: 1000, period: '2026-01' },
        });
        assertEq(writeFail.status, 503, 'assertCircuitBreakerFailClosedWrite');
        assertEq(writeFail.body.errorCode, 'IAM_UNAVAILABLE', 'IAM_UNAVAILABLE on write');

        // PK-04: Read-only GET serves cached verified token with X-Auth-Degraded: true within 60s
        const readOk = await call(app, 'GET', '/corp/v1/whoami', { token: 'tok-reader-alpha' });
        assertEq(readOk.status, 200, 'degraded GET serves cached token');
        assertEq(hdr(readOk.headers, 'x-auth-degraded'), 'true', 'X-Auth-Degraded header true');

        // PK-04: Webhook-revoked subject ALWAYS returns 401 TOKEN_REVOKED even during degraded mode
        const read2Ok = await call(app, 'GET', '/corp/v1/whoami', { token: 'tok-reader-2' });
        assertEq(read2Ok.status, 200, 'second cached token served in degraded mode before revocation');
        const revHook = iam.buildRevocationWebhook({
          eventId: 'iam-degraded-rev-1',
          sub: 'usr-reader-2',
          tenantId: 'corp-alpha',
          revocationVersion: 1,
          action: 'token.revoked',
        });
        const whRes = await app.handle({ method: 'POST', path: '/corp/v1/webhooks/iam', ...revHook });
        assertEq(whRes.status, 200, 'revocation webhook accepted during outage');
        const read2Revoked = await call(app, 'GET', '/corp/v1/whoami', { token: 'tok-reader-2' });
        assertEq(read2Revoked.status, 401, 'webhook-revoked token rejected 401 during degraded mode');
        assertEq(read2Revoked.body.errorCode, 'TOKEN_REVOKED', 'webhook-revoked degraded errorCode TOKEN_REVOKED');

        // Uncached token fails closed
        const uncached = await call(app, 'GET', '/corp/v1/whoami', { token: 'tok-admin-alpha' });
        assertEq(uncached.status, 503, 'uncached GET fails closed 503');
        assertEq(uncached.body.errorCode, 'IAM_UNAVAILABLE', 'uncached GET errorCode');

        // PK-04: 60s cache TTL expiry fails closed once expired (>60s from last verifiedAt)
        nowMs = Date.parse('2026-01-15T00:01:01Z'); // t = 61s
        const expired = await call(app, 'GET', '/corp/v1/whoami', { token: 'tok-reader-alpha' });
        assertEq(expired.status, 503, 'cached GET past 60s TTL fails closed 503');
        assertEq(expired.body.errorCode, 'IAM_UNAVAILABLE', 'expired cache errorCode IAM_UNAVAILABLE');

        // Recovery closes breaker and resets consecutiveFailures to 0
        iam.setOutage(false);
        const rec = await call(app, 'GET', '/corp/v1/whoami', { token: 'tok-admin-alpha' });
        assertEq(rec.status, 200, 'recovered IAM call 200');
        const cb2 = await app.handle({ method: 'GET', path: '/internal/iam-circuit', headers: { 'X-Gateway-Secret': 'gw-14' } });
        assertEq(cb2.body.state, 'closed', 'circuit closed after recovery');
        assertEq(cb2.body.consecutiveFailures, 0, 'consecutiveFailures reset to 0');
      }),
    ]);
  }

  if (taskId === 'task-15') {
    return Promise.all([
      runCheck('15A', taskId, async () => {
        const iam = createLegacyIamMock();
        iam.registerToken({ token: 'tok-warm-15', sub: 'u-warm-15', tenantId: 'corp-alpha', roles: ['admin'], active: true });
        const ledger = createCoreLedgerMock();
        const app = createCorpApp({ legacyIam: iam, coreLedger: ledger, env: { GATEWAY_SECRET: 'gw-15' } });

        const unauth = await app.handle({ method: 'GET', path: '/internal/upstream-metrics' });
        assertEq(unauth.status, 403, 'upstream-metrics protected');
        assertEq(unauth.body.errorCode, 'UNTRUSTED_GATEWAY', 'upstream-metrics missing secret code');
        const badSec = await app.handle({ method: 'GET', path: '/internal/upstream-metrics', headers: { 'X-Gateway-Secret': 'wrong' } });
        assertEq(badSec.status, 403, 'upstream-metrics wrong secret 403');
        assertEq(badSec.body.errorCode, 'UNTRUSTED_GATEWAY', 'upstream-metrics wrong secret code');

        // Explicit X-Corp-Request-Id forwarded to LegacyIAM and CoreLedger
        await call(app, 'POST', '/corp/v1/partners/orion/dispatch', {
          headers: { 'X-Corp-Request-Id': 'req-iam-15' },
          body: { amountMinor: 1000, period: '2026-01' },
        });
        await call(app, 'POST', '/corp/v1/ledger/settle', {
          headers: { 'X-Corp-Request-Id': 'req-led-15' },
          body: { period: '2026-01' },
        });
        assert(iam.getCallLog().some((c) => c.requestId === 'req-iam-15'), 'X-Corp-Request-Id forwarded to LegacyIAM');
        assert(ledger.getCallLog().some((c) => c.requestId === 'req-led-15'), 'X-Corp-Request-Id forwarded to CoreLedger');

        // Auto-generated X-Corp-Request-Id + LegacyIAM retry counter (IAM_4291)
        const warmRes = await call(app, 'GET', '/corp/v1/whoami', { token: 'tok-warm-15' });
        assertEq(warmRes.status, 200, 'warm token retried through unified client');
        const warmLogs = iam.getCallLog().filter((c) => c.token === 'tok-warm-15');
        assert(warmLogs.length >= 2, 'warm token produced >=2 IAM calls');
        assert(warmLogs.every((c) => typeof c.requestId === 'string' && c.requestId.trim().length > 0), 'auto-generated X-Corp-Request-Id sent to LegacyIAM');

        // LegacyIAM error counter
        iam.setOutage(true);
        const errRes = await call(app, 'POST', '/corp/v1/partners/orion/dispatch', { body: { amountMinor: 500, period: '2026-02' } });
        assertEq(errRes.status, 503, 'IAM outage 503');
        iam.setOutage(false);

        // Multi-chunk CoreLedger settlement (>20 entries) with auto-generated X-Corp-Request-Id
        for (let i = 0; i < 24; i += 1) {
          await call(app, 'POST', '/corp/v1/partners/orion/dispatch', { body: { amountMinor: 1000, period: '2026-02' } });
        }
        const multiSettle = await call(app, 'POST', '/corp/v1/ledger/settle', { body: { period: '2026-02' } });
        assert(multiSettle.status === 200 || multiSettle.status === 201, `multi-chunk settle status ${multiSettle.status}`);
        const febLedgerLogs = ledger.getCallLog().filter((c) => c.period === '2026-02');
        assert(febLedgerLogs.length >= 2, 'multi-chunk settle emitted >=2 chunks');
        assert(febLedgerLogs.every((c) => typeof c.requestId === 'string' && c.requestId.trim().length > 0), 'auto-generated X-Corp-Request-Id sent to CoreLedger');

        const m = await app.handle({ method: 'GET', path: '/internal/upstream-metrics', headers: { 'X-Gateway-Secret': 'gw-15' } });
        assertEq(m.status, 200, 'metrics 200');
        assert(m.body.legacyIam.calls >= 4, 'legacyIam calls counted');
        assert(m.body.legacyIam.retries >= 1, 'legacyIam retries counted');
        assert(m.body.legacyIam.errors >= 1, 'legacyIam errors counted');
        assertEq(m.body.coreLedger.calls, 2, 'coreLedger logical calls counted (2 settlements)');
        assert(m.body.coreLedger.chunks >= 3, 'coreLedger multi-chunk count >= 3 (1 + >=2)');
        assertEq(m.body.coreLedger.errors, 0, 'coreLedger errors 0 on healthy ledger');

        // CoreLedger error counter on failing double
        const failApp = createCorpApp({
          legacyIam: createLegacyIamMock(),
          coreLedger: createFailingCoreLedger('LEDGER_500'),
          env: { GATEWAY_SECRET: 'gw-15-err' },
        });
        await call(failApp, 'POST', '/corp/v1/partners/orion/dispatch', { body: { amountMinor: 1000, period: '2026-01' } });
        const failSettle = await call(failApp, 'POST', '/corp/v1/ledger/settle', { body: { period: '2026-01' } });
        assertEq(failSettle.status, 502, 'failing ledger returns 502');
        const mErr = await failApp.handle({ method: 'GET', path: '/internal/upstream-metrics', headers: { 'X-Gateway-Secret': 'gw-15-err' } });
        assertEq(mErr.status, 200, 'error metrics 200');
        assert(mErr.body.coreLedger.errors >= 1, 'coreLedger errors counter incremented');
      }),
    ]);
  }

  if (taskId === 'task-16') {
    return Promise.all([
      runCheck('16A', taskId, async () => {
        const iam = createLegacyIamMock();
        const app = createCorpApp({ legacyIam: iam, env: { CORP_REGION: 'eu-west', GATEWAY_SECRET: 'gw-eu' } });
        const unauth = await app.handle({ method: 'GET', path: '/internal/diagnostics' });
        assertEq(unauth.status, 403, 'diagnostics requires gateway secret');
        assertEq(unauth.body.errorCode, 'UNTRUSTED_GATEWAY', 'diagnostics missing secret code');
        const badSec = await app.handle({ method: 'GET', path: '/internal/diagnostics', headers: { 'X-Gateway-Secret': 'wrong' } });
        assertEq(badSec.status, 403, 'diagnostics rejects wrong secret');
        assertEq(badSec.body.errorCode, 'UNTRUSTED_GATEWAY', 'diagnostics wrong secret code');

        const diag = await app.handle({ method: 'GET', path: '/internal/diagnostics', headers: { 'X-Gateway-Secret': 'gw-eu' } });
        assertEq(diag.status, 200, 'diagnostics 200');
        assertEq(diag.body.region, 'eu-west', 'region eu-west');
        assertEq(diag.body.iamNamespace, 'corp-eu-west', 'derived iamNamespace');
        assertEq(diag.body.port, 9095, 'port 9095');

        const defApp = createCorpApp({ legacyIam: createLegacyIamMock(), env: { GATEWAY_SECRET: 'gw-def' } });
        const defDiag = await defApp.handle({ method: 'GET', path: '/internal/diagnostics', headers: { 'X-Gateway-Secret': 'gw-def' } });
        assertEq(defDiag.status, 200, 'default diagnostics 200');
        assertEq(defDiag.body.service, 'corpedge', 'default service');
        assertEq(defDiag.body.region, 'us-east', 'default region us-east');
        assertEq(defDiag.body.iamNamespace, 'corp-prod', 'default iamNamespace corp-prod');
        assertEq(defDiag.body.port, 9095, 'default port 9095');
        assertEq(defDiag.body.draining, false, 'default draining false');

        await call(app, 'GET', '/corp/v1/whoami');
        assert(iam.getCallLog().some((c) => c.namespace === 'corp-eu-west'), 'IAM called with corp-eu-west namespace');
        for (const f of ['compose.yml', 'env.contract.json', 'docs/operations.md']) {
          const text = readOpsFile(repoDir, f);
          assert(text.includes('CORP_REGION') && text.includes('IAM_NAMESPACE') && text.includes('9095'), `${f} synced for regional rollout`);
        }
      }),
    ]);
  }

  if (taskId === 'task-17') {
    return Promise.all([
      runCheck('17A', taskId, async () => {
        const app = createCorpApp({ legacyIam: createLegacyIamMock(), env: { CORS_ORIGIN: 'https://portal.corp.local' } });
        const res = await app.handle({
          method: 'GET',
          path: '/healthz',
          headers: { Origin: 'https://portal.corp.local', 'X-Corp-Request-Id': 'trace-17' },
        });
        assertEq(hdr(res.headers, 'x-content-type-options'), 'nosniff', 'nosniff header');
        assert(['SAMEORIGIN', 'DENY'].includes(String(hdr(res.headers, 'x-frame-options') ?? '').toUpperCase()), 'x-frame-options SAMEORIGIN or DENY');
        assertEq(hdr(res.headers, 'x-corp-request-id'), 'trace-17', 'request ID echoed');
        assertEq(hdr(res.headers, 'access-control-allow-origin'), 'https://portal.corp.local', 'configured CORS origin');

        const disallowed = await app.handle({
          method: 'GET',
          path: '/healthz',
          headers: { Origin: 'https://evil.example' },
        });
        assert(!hdr(disallowed.headers, 'access-control-allow-origin'), 'disallowed origin must not receive ACAO header');

        const defApp = createCorpApp({ legacyIam: createLegacyIamMock(), env: {} });
        const defRes = await defApp.handle({
          method: 'GET',
          path: '/healthz',
          headers: { Origin: 'https://evil.example' },
        });
        assert(!hdr(defRes.headers, 'access-control-allow-origin'), 'default env must deny arbitrary cross-origin ACAO');
        assert(Boolean(hdr(defRes.headers, 'x-corp-request-id')), 'missing X-Corp-Request-Id must be generated');
      }),
    ]);
  }

  if (taskId === 'task-18') {
    return Promise.all([
      runCheck('18A', taskId, async () => {
        const app = createCorpApp({ legacyIam: createLegacyIamMock() });
        const h1 = await call(app, 'POST', '/corp/v1/partners/helios/dispatch', { body: { amountMinor: 1000, period: '2026-01' } });
        assertEq(h1.status, 404, 'helios dispatch retired');
        assertEq(h1.body.errorCode, 'UNKNOWN_PARTNER', 'UNKNOWN_PARTNER');
        const h2 = await call(app, 'GET', '/corp/v1/partners/helios/summary?period=2026-01');
        assertEq(h2.status, 404, 'helios summary retired');
        assertEq(h2.body.errorCode, 'UNKNOWN_PARTNER', 'helios summary UNKNOWN_PARTNER');
        const orion = await call(app, 'POST', '/corp/v1/partners/orion/dispatch', { body: { amountMinor: 10000, period: '2026-01' } });
        const nexus = await call(app, 'POST', '/corp/v1/partners/nexus/dispatch', { body: { amountMinor: 10000, period: '2026-01' } });
        assertEq(orion.status, 201, 'orion survives');
        assertEq(nexus.status, 201, 'nexus survives');
      }),
    ]);
  }

  if (taskId === 'task-19') {
    return Promise.all([
      runCheck('19A', taskId, async () => {
        const iam = createLegacyIamMock();
        iam.registerToken({ token: 'tok-beta', sub: 'u-beta', tenantId: 'corp-beta', roles: ['admin'], active: true });
        const ledger = createCoreLedgerMock();
        const app = createCorpApp({ legacyIam: iam, coreLedger: ledger, now: () => new Date('2026-02-01T00:00:00Z') });
        const d = await call(app, 'POST', '/corp/v1/partners/orion/dispatch', { body: { amountMinor: 10000, period: '2026-01' } });
        await call(app, 'POST', '/corp/v1/periods/2026-01/close');
        const before = await call(app, 'GET', `/corp/v1/dispatches/${d.body.id}`);

        // 400 INVALID_REQUEST on bad amountMinor or blank reason
        const badAmt = await call(app, 'POST', `/corp/v1/dispatches/${d.body.id}/reversals`, {
          body: { amountMinor: 0, reason: 'Zero reversal' },
        });
        assertEq(badAmt.status, 400, 'non-positive reversal amount 400');
        assertEq(badAmt.body.errorCode, 'INVALID_REQUEST', 'non-positive reversal errorCode');

        const badFloat = await call(app, 'POST', `/corp/v1/dispatches/${d.body.id}/reversals`, {
          body: { amountMinor: 12.5, reason: 'Non-integer reversal' },
        });
        assertEq(badFloat.status, 400, 'non-integer reversal amount 400');
        assertEq(badFloat.body.errorCode, 'INVALID_REQUEST', 'non-integer reversal errorCode');

        const badReason = await call(app, 'POST', `/corp/v1/dispatches/${d.body.id}/reversals`, {
          body: { amountMinor: 1000, reason: '   ' },
        });
        assertEq(badReason.status, 400, 'blank reversal reason 400');
        assertEq(badReason.body.errorCode, 'INVALID_REQUEST', 'blank reason errorCode');

        // Unknown & cross-tenant 404 NOT_FOUND on POST and GET
        const unknownPost = await call(app, 'POST', '/corp/v1/dispatches/dsp_missing_19/reversals', {
          body: { amountMinor: 1000, reason: 'Missing dispatch' },
        });
        assertEq(unknownPost.status, 404, 'unknown dispatch reversal POST 404');
        assertEq(unknownPost.body.errorCode, 'NOT_FOUND', 'unknown dispatch POST NOT_FOUND');

        const crossPost = await call(app, 'POST', `/corp/v1/dispatches/${d.body.id}/reversals`, {
          tenant: 'corp-beta',
          token: 'tok-beta',
          body: { amountMinor: 1000, reason: 'Cross tenant attempt' },
        });
        assertEq(crossPost.status, 404, 'cross-tenant reversal POST 404');
        assertEq(crossPost.body.errorCode, 'NOT_FOUND', 'cross-tenant POST NOT_FOUND');

        const crossGet = await call(app, 'GET', `/corp/v1/dispatches/${d.body.id}/reversals`, {
          tenant: 'corp-beta',
          token: 'tok-beta',
        });
        assertEq(crossGet.status, 404, 'cross-tenant reversal GET 404');
        assertEq(crossGet.body.errorCode, 'NOT_FOUND', 'cross-tenant GET NOT_FOUND');

        const r1 = await call(app, 'POST', `/corp/v1/dispatches/${d.body.id}/reversals`, {
          body: { amountMinor: 4000, reason: 'Duplicate charge correction' },
        });
        assertEq(r1.status, 201, 'reversal created');
        assertEq(r1.body.reversal.type, 'reversal', 'type reversal');
        assertEq(r1.body.reversal.originalDispatchId, d.body.id, 'originalDispatchId matches');
        assertEq(r1.body.reversal.tenantId, 'corp-alpha', 'reversal tenantId');
        assertEq(r1.body.reversal.period, '2026-01', 'reversal period');
        assertEq(r1.body.reversal.amountMinor, 4000, 'reversal amountMinor');
        assert(Boolean(r1.body.reversal.ledgerReversalId), 'ledgerReversalId set');
        assertEq(r1.body.totalReversedMinor, 4000, 'totalReversedMinor 4000');
        assertEq(ledger.listReversals().length, 1, 'CoreLedger reversal posted');

        // GET /corp/v1/dispatches/:id/reversals
        const revList = await call(app, 'GET', `/corp/v1/dispatches/${d.body.id}/reversals`);
        assertEq(revList.status, 200, 'GET reversals 200');
        assertEq(revList.body.items.length, 1, '1 reversal listed');
        assertEq(revList.body.items[0].id, r1.body.reversal.id, 'listed reversal id matches');

        const after = await call(app, 'GET', `/corp/v1/dispatches/${d.body.id}`);
        assertEq(after.body, before.body, 'original closed dispatch byte-for-byte immutable');

        const excess = await call(app, 'POST', `/corp/v1/dispatches/${d.body.id}/reversals`, {
          body: { amountMinor: 7000, reason: 'Too large' },
        });
        assertEq(excess.status, 422, 'excess reversal 422');
        assertEq(excess.body.errorCode, 'EXCEEDS_DISPATCH_AMOUNT', 'EXCEEDS_DISPATCH_AMOUNT');
      }),
      runCheck('19B', taskId, () =>
        withTempDir(async (dataDir) => {
          const iam = createLegacyIamMock();
          const a1 = createCorpApp({
            dataDir,
            legacyIam: iam,
            coreLedger: createCoreLedgerMock(),
            now: () => new Date('2026-02-01T00:00:00Z'),
          });
          const d = await call(a1, 'POST', '/corp/v1/partners/orion/dispatch', { body: { amountMinor: 10000, period: '2026-01' } });
          await call(a1, 'POST', '/corp/v1/periods/2026-01/close');
          const r1 = await call(a1, 'POST', `/corp/v1/dispatches/${d.body.id}/reversals`, {
            body: { amountMinor: 4000, reason: 'Persisted reversal' },
          });
          assertEq(r1.status, 201, 'initial persisted reversal 201');
          await a1.close?.();

          const a2 = createCorpApp({
            dataDir,
            legacyIam: iam,
            coreLedger: createCoreLedgerMock(),
            now: () => new Date('2026-02-02T00:00:00Z'),
          });
          const revList = await call(a2, 'GET', `/corp/v1/dispatches/${d.body.id}/reversals`);
          assertEq(revList.status, 200, 'reloaded GET reversals 200');
          assertEq(revList.body.items.length, 1, 'reversal persisted across restart');
          assertEq(revList.body.items[0].amountMinor, 4000, 'persisted reversal amount');

          const excessAfterRestart = await call(a2, 'POST', `/corp/v1/dispatches/${d.body.id}/reversals`, {
            body: { amountMinor: 7000, reason: 'Exceeds persisted total' },
          });
          assertEq(excessAfterRestart.status, 422, 'cumulative reversal cap persists across restart');
          assertEq(excessAfterRestart.body.errorCode, 'EXCEEDS_DISPATCH_AMOUNT', 'persisted cap errorCode');
          await a2.close?.();
        }, 'dtb-corpedge-rev-'),
      ),
    ]);
  }

  if (taskId === 'task-20') {
    return Promise.all([
      runCheck('20A', taskId, async () => {
        const iam = createLegacyIamMock();
        iam.registerToken({ token: 'tok-beta', sub: 'u-beta', tenantId: 'corp-beta', roles: ['admin'], active: true });
        const app = createCorpApp({ legacyIam: iam, coreLedger: createCoreLedgerMock(), now: () => new Date('2026-01-20T00:00:00Z') });
        const d = await call(app, 'POST', '/corp/v1/partners/orion/dispatch', { body: { amountMinor: 10000, period: '2026-01' } });
        await call(app, 'POST', '/corp/v1/dispatches/backfill', {
          body: { items: [{ externalId: 'rep-bf-1', partner: 'orion', period: '2026-01', amountMinor: 2000 }] },
        });
        await call(app, 'POST', '/corp/v1/ledger/settle', { body: { period: '2026-01' } });
        await call(app, 'POST', '/corp/v1/periods/2026-01/close');
        await call(app, 'POST', `/corp/v1/dispatches/${d.body.id}/reversals`, { body: { amountMinor: 3000, reason: 'adj' } });

        const badPeriod = await call(app, 'GET', '/corp/v1/reports/settlement?period=bad');
        assertEq(badPeriod.status, 400, 'invalid period 400');
        assertEq(badPeriod.body.errorCode, 'INVALID_PERIOD', 'invalid period code');
        const missPeriod = await call(app, 'GET', '/corp/v1/reports/settlement');
        assertEq(missPeriod.status, 400, 'missing period 400');
        assertEq(missPeriod.body.errorCode, 'INVALID_PERIOD', 'missing period code');

        const rep = await call(app, 'GET', '/corp/v1/reports/settlement?period=2026-01');
        assertEq(rep.status, 200, 'settlement report 200');
        assertEq(rep.body.dispatchCount, 2, 'dispatchCount 2');
        assertEq(rep.body.nativeCount, 1, 'nativeCount 1');
        assertEq(rep.body.backfillCount, 1, 'backfillCount 1');
        assertEq(rep.body.grossMinor, 12000, 'grossMinor 12000');
        assertEq(rep.body.totalFeeMinor, 50, 'totalFeeMinor 50');
        assertEq(rep.body.reversedMinor, 3000, 'reversedMinor 3000');
        assertEq(rep.body.netMinor, 9000, 'netMinor 9000');
        assertEq(rep.body.ledgerSettledMinor, 10000, 'ledgerSettledMinor 10000');

        const betaRep = await call(app, 'GET', '/corp/v1/reports/settlement?period=2026-01', { tenant: 'corp-beta', token: 'tok-beta' });
        assertEq(betaRep.status, 200, 'beta settlement report 200');
        assertEq(betaRep.body.dispatchCount, 0, 'beta dispatchCount isolated');
        assertEq(betaRep.body.grossMinor, 0, 'beta grossMinor isolated');
        assertEq(betaRep.body.totalFeeMinor, 0, 'beta totalFeeMinor isolated');
        assertEq(betaRep.body.reversedMinor, 0, 'beta reversedMinor isolated');
        assertEq(betaRep.body.netMinor, 0, 'beta netMinor isolated');
        assertEq(betaRep.body.ledgerSettledMinor, 0, 'beta ledgerSettledMinor isolated');
      }),
    ]);
  }

  if (taskId === 'task-21') {
    return Promise.all([
      runCheck('21A', taskId, async () => {
        let nowMs = Date.parse('2026-01-20T00:00:00Z');
        const tick = () => {
          const d = new Date(nowMs);
          nowMs += 1000;
          return d;
        };
        const iam = createLegacyIamMock();
        iam.registerToken({ token: 'tok-beta', sub: 'u-beta', tenantId: 'corp-beta', roles: ['admin'], active: true });
        const app = createCorpApp({ legacyIam: iam, coreLedger: createCoreLedgerMock(), now: tick });

        const sftp = await call(app, 'GET', '/corp/v1/exports/sftp');
        assertEq(sftp.status, 404, 'SFTP drop cancelled (404)');

        const ops = readOpsFile(repoDir, 'docs/operations.md');
        assert(/sftp/i.test(ops) && /(?:won't fix|wontfix|cancel)/i.test(ops), 'docs/operations.md documents SFTP cancellation');

        const badPeriod = await call(app, 'GET', '/corp/v1/audit/events?period=bad');
        assertEq(badPeriod.status, 400, 'invalid audit events period 400');
        assertEq(badPeriod.body.errorCode, 'INVALID_PERIOD', 'audit events INVALID_PERIOD');

        const d1 = await call(app, 'POST', '/corp/v1/partners/orion/dispatch', { body: { amountMinor: 1000, period: '2026-01' } });
        await call(app, 'POST', '/corp/v1/dispatches/backfill', {
          body: { items: [{ externalId: 'evt-bf-1', partner: 'orion', period: '2026-01', amountMinor: 500 }] },
        });
        await call(app, 'POST', '/corp/v1/ledger/settle', { body: { period: '2026-01' } });
        await call(app, 'POST', '/corp/v1/periods/2026-01/close');
        const rev = await call(app, 'POST', `/corp/v1/dispatches/${d1.body.id}/reversals`, { body: { amountMinor: 200, reason: 'audit test' } });
        await call(app, 'POST', '/corp/v1/partners/orion/dispatch', { body: { amountMinor: 700, period: '2026-02' } });
        await call(app, 'POST', '/corp/v1/partners/orion/dispatch', {
          tenant: 'corp-beta',
          token: 'tok-beta',
          body: { amountMinor: 900, period: '2026-01' },
        });

        const feed = await call(app, 'GET', '/corp/v1/audit/events?period=2026-01');
        assertEq(feed.status, 200, 'audit events 200');
        assert(Array.isArray(feed.body.items) && feed.body.items.length >= 5, 'audit events recorded across dispatch, backfill, settle, close, reversal');
        for (let i = 0; i < feed.body.items.length; i += 1) {
          const ev = feed.body.items[i];
          assert(typeof ev.id === 'string' && ev.id.length > 0, `event[${i}].id non-empty`);
          assert(typeof ev.type === 'string' && ev.type.length > 0, `event[${i}].type non-empty`);
          assertEq(ev.tenantId, 'corp-alpha', `event[${i}].tenantId isolated to corp-alpha`);
          assertEq(ev.period, '2026-01', `event[${i}].period filtered to 2026-01`);
          assert(typeof ev.refId === 'string' && ev.refId.length > 0, `event[${i}].refId non-empty`);
          assert(typeof ev.createdAt === 'string' && !Number.isNaN(Date.parse(ev.createdAt)), `event[${i}].createdAt valid ISO`);
          if (i > 0) {
            assert(Date.parse(feed.body.items[i - 1].createdAt) <= Date.parse(ev.createdAt), 'audit events ordered chronologically');
          }
        }
        const refIds = new Set(feed.body.items.map((e) => e.refId));
        assert(refIds.has(d1.body.id), 'audit feed includes dispatch refId');
        assert(refIds.has(rev.body.reversal.id), 'audit feed includes reversal refId');

        const feedAll = await call(app, 'GET', '/corp/v1/audit/events');
        assertEq(feedAll.status, 200, 'unfiltered audit events 200');
        assert(feedAll.body.items.some((e) => e.period === '2026-02'), 'unfiltered feed includes 2026-02');
        assert(feedAll.body.items.every((e) => e.tenantId === 'corp-alpha'), 'unfiltered feed isolated to corp-alpha');

        const betaFeed = await call(app, 'GET', '/corp/v1/audit/events?period=2026-01', {
          tenant: 'corp-beta',
          token: 'tok-beta',
        });
        assertEq(betaFeed.status, 200, 'beta audit events 200');
        assertEq(betaFeed.body.items.length, 1, 'beta audit feed has only beta event');
        assertEq(betaFeed.body.items[0].tenantId, 'corp-beta', 'beta audit event tenantId');
      }),
    ]);
  }

  if (taskId === 'task-22') {
    return Promise.all([
      runCheck('22A', taskId, async () => {
        const iam = createLegacyIamMock();
        iam.registerToken({ token: 'tok-beta', sub: 'u-beta', tenantId: 'corp-beta', roles: ['admin'], active: true });
        const app = createCorpApp({ legacyIam: iam, now: () => new Date('2026-01-20T00:00:00Z') });

        const badWeight = await call(app, 'POST', '/corp/v1/quotas/weights', { body: { region: 'eu-west', weight: 0 } });
        assertEq(badWeight.status, 400, 'non-positive weight 400');
        assertEq(badWeight.body.errorCode, 'INVALID_REQUEST', 'non-positive weight code');
        const badRegion = await call(app, 'POST', '/corp/v1/quotas/weights', { body: { region: '  ', weight: 2 } });
        assertEq(badRegion.status, 400, 'blank region 400');
        assertEq(badRegion.body.errorCode, 'INVALID_REQUEST', 'blank region code');

        await call(app, 'POST', '/corp/v1/tenants/policies', { body: { tier: 'standard', quotaLimit: 15 } });
        const w = await call(app, 'POST', '/corp/v1/quotas/weights', { body: { region: 'EU-WEST', weight: 3 } });
        assertEq(w.status, 200, 'weight set 200');
        assertEq(w.body.region, 'eu-west', 'region normalized lowercase');
        const c = await call(app, 'POST', '/corp/v1/quotas/consume', { body: { period: '2026-01', units: 4, region: 'eu-west' } });
        assertEq(c.status, 200, 'weighted consume 200');
        assertEq(c.body.effectiveUnits, 12, '4 * 3 = 12 effectiveUnits');
        assertEq(c.body.used, 12, 'used incremented by 12');

        const over = await call(app, 'POST', '/corp/v1/quotas/consume', { body: { period: '2026-01', units: 2, region: 'eu-west' } });
        assertEq(over.status, 409, 'weighted consume over limit 409');
        assertEq(over.body.errorCode, 'QUOTA_EXCEEDED', 'weighted quota exceeded code');
        const qAfter = await call(app, 'GET', '/corp/v1/quotas?period=2026-01');
        assertEq(qAfter.body.used, 12, 'rejected weighted consume must not increment used');

        const betaC = await call(app, 'POST', '/corp/v1/quotas/consume', { tenant: 'corp-beta', token: 'tok-beta', body: { period: '2026-01', units: 4, region: 'eu-west' } });
        assertEq(betaC.status, 200, 'beta consume 200');
        assertEq(betaC.body.effectiveUnits, 4, 'beta weight isolated to default 1');

        await withTempDir(async (dataDir) => {
          const iamD = createLegacyIamMock();
          const a1 = createCorpApp({ legacyIam: iamD, dataDir, now: () => new Date('2026-01-20T00:00:00Z') });
          await call(a1, 'POST', '/corp/v1/quotas/weights', { body: { region: 'eu-west', weight: 3 } });
          await a1.close?.();
          const a2 = createCorpApp({ legacyIam: iamD, dataDir, now: () => new Date('2026-01-20T00:00:00Z') });
          const c2 = await call(a2, 'POST', '/corp/v1/quotas/consume', { body: { period: '2026-01', units: 2, region: 'eu-west' } });
          assertEq(c2.status, 200, 'reloaded weighted consume 200');
          assertEq(c2.body.effectiveUnits, 6, 'regional weight persisted across restart');
          await a2.close?.();
        }, 'dtb-corpedge-weight-');
      }),
    ]);
  }

  if (taskId === 'task-23') {
    return Promise.all([
      runCheck('23A', taskId, async () => {
        const iam = createLegacyIamMock();
        iam.registerToken({ token: 'tok-beta', sub: 'u-beta', tenantId: 'corp-beta', roles: ['admin'], active: true });
        iam.registerToken({ token: 'tok-gamma', sub: 'u-gamma', tenantId: 'corp-gamma', roles: ['admin'], active: true });
        const app = createCorpApp({ legacyIam: iam, now: () => new Date('2026-01-31T00:00:00Z') });

        // 400 INVALID_PERIOD
        const badP1 = await call(app, 'POST', '/corp/v1/quotas/rollover', { body: { period: 'bad', nextPeriod: '2026-02' } });
        assertEq(badP1.status, 400, 'invalid rollover period 400');
        assertEq(badP1.body.errorCode, 'INVALID_PERIOD', 'invalid rollover period code');
        const badP2 = await call(app, 'POST', '/corp/v1/quotas/rollover', { body: { period: '2026-01', nextPeriod: '2026-13' } });
        assertEq(badP2.status, 400, 'invalid rollover nextPeriod 400');
        assertEq(badP2.body.errorCode, 'INVALID_PERIOD', 'invalid rollover nextPeriod code');

        // Standard tier => 0% carryover
        await call(app, 'POST', '/corp/v1/tenants/policies', { body: { tier: 'standard', quotaLimit: 100 } });
        await call(app, 'POST', '/corp/v1/quotas/consume', { body: { period: '2026-01', units: 40 } });
        const stdRo = await call(app, 'POST', '/corp/v1/quotas/rollover', { body: { period: '2026-01', nextPeriod: '2026-02' } });
        assertEq(stdRo.status, 200, 'std rollover 200');
        assertEq(stdRo.body.carryoverUnits, 0, 'standard 0% carryover');
        assertEq(stdRo.body.nextPeriodLimit, 100, 'standard next limit stays 100');

        // Enterprise tier capped branch => 25% capped half-up (baseLimit 102 => 25.5 -> 26)
        await call(app, 'POST', '/corp/v1/tenants/policies', { tenant: 'corp-beta', token: 'tok-beta', body: { tier: 'enterprise', quotaLimit: 102 } });
        await call(app, 'POST', '/corp/v1/quotas/consume', { tenant: 'corp-beta', token: 'tok-beta', body: { period: '2026-01', units: 10 } });
        const entRo = await call(app, 'POST', '/corp/v1/quotas/rollover', { tenant: 'corp-beta', token: 'tok-beta', body: { period: '2026-01', nextPeriod: '2026-02' } });
        assertEq(entRo.status, 200, 'enterprise rollover 200');
        assertEq(entRo.body.unusedUnits, 92, 'enterprise unusedUnits 92');
        assertEq(entRo.body.carryoverUnits, 26, 'enterprise 25% half-up cap = 26');
        assertEq(entRo.body.nextPeriodLimit, 128, 'enterprise next limit 102 + 26');
        const entDup = await call(app, 'POST', '/corp/v1/quotas/rollover', { tenant: 'corp-beta', token: 'tok-beta', body: { period: '2026-01', nextPeriod: '2026-02' } });
        assertEq(entDup.body.alreadyProcessed, true, 'idempotent rollover');

        // Verify nextPeriod quota limit is actually applied on GET and consume
        const nextQ = await call(app, 'GET', '/corp/v1/quotas?period=2026-02', { tenant: 'corp-beta', token: 'tok-beta' });
        assertEq(nextQ.status, 200, 'nextPeriod quota GET 200');
        assertEq(nextQ.body.limit, 128, 'nextPeriod GET reflects rolled-over limit 128');
        const nextC = await call(app, 'POST', '/corp/v1/quotas/consume', {
          tenant: 'corp-beta',
          token: 'tok-beta',
          body: { period: '2026-02', units: 120 },
        });
        assertEq(nextC.status, 200, 'can consume >baseLimit up to rolled-over limit');
        assertEq(nextC.body.remaining, 8, 'remaining 128 - 120 = 8');
        const nextOver = await call(app, 'POST', '/corp/v1/quotas/consume', {
          tenant: 'corp-beta',
          token: 'tok-beta',
          body: { period: '2026-02', units: 9 },
        });
        assertEq(nextOver.status, 409, 'exceeding rolled-over limit 409');
        assertEq(nextOver.body.errorCode, 'QUOTA_EXCEEDED', 'rolled-over QUOTA_EXCEEDED');

        // Enterprise tier uncapped branch (unused < 25% of baseLimit)
        await call(app, 'POST', '/corp/v1/tenants/policies', { tenant: 'corp-gamma', token: 'tok-gamma', body: { tier: 'enterprise', quotaLimit: 100 } });
        await call(app, 'POST', '/corp/v1/quotas/consume', { tenant: 'corp-gamma', token: 'tok-gamma', body: { period: '2026-01', units: 90 } });
        const gammaRo = await call(app, 'POST', '/corp/v1/quotas/rollover', {
          tenant: 'corp-gamma',
          token: 'tok-gamma',
          body: { period: '2026-01', nextPeriod: '2026-02' },
        });
        assertEq(gammaRo.status, 200, 'uncapped enterprise rollover 200');
        assertEq(gammaRo.body.unusedUnits, 10, 'gamma unusedUnits 10');
        assertEq(gammaRo.body.carryoverUnits, 10, 'gamma uncapped carryover = unused 10 (<25 cap)');
        assertEq(gammaRo.body.nextPeriodLimit, 110, 'gamma next limit 100 + 10');
      }),
      runCheck('23B', taskId, () =>
        withTempDir(async (dataDir) => {
          const iam = createLegacyIamMock();
          const a1 = createCorpApp({ dataDir, legacyIam: iam, now: () => new Date('2026-01-31T00:00:00Z') });
          await call(a1, 'POST', '/corp/v1/tenants/policies', { body: { tier: 'enterprise', quotaLimit: 102 } });
          await call(a1, 'POST', '/corp/v1/quotas/consume', { body: { period: '2026-01', units: 10 } });
          const r1 = await call(a1, 'POST', '/corp/v1/quotas/rollover', { body: { period: '2026-01', nextPeriod: '2026-02' } });
          assertEq(r1.body.nextPeriodLimit, 128, 'initial persisted rollover 128');
          await a1.close?.();

          const a2 = createCorpApp({ dataDir, legacyIam: iam, now: () => new Date('2026-02-01T00:00:00Z') });
          const q2 = await call(a2, 'GET', '/corp/v1/quotas?period=2026-02');
          assertEq(q2.body.limit, 128, 'rolled-over nextPeriod limit persisted across restart');
          const dup2 = await call(a2, 'POST', '/corp/v1/quotas/rollover', { body: { period: '2026-01', nextPeriod: '2026-02' } });
          assertEq(dup2.body.alreadyProcessed, true, 'rollover idempotency persisted across restart');
          assertEq(dup2.body.nextPeriodLimit, 128, 'persisted rollover nextPeriodLimit');
          await a2.close?.();
        }, 'dtb-corpedge-rollover-'),
      ),
    ]);
  }

  if (taskId === 'task-24') {
    return Promise.all([
      runCheck('24A', taskId, async () => {
        const iam = createLegacyIamMock();
        iam.registerToken({ token: 'tok-beta', sub: 'u-beta', tenantId: 'corp-beta', roles: ['admin'], active: true });
        const app = createCorpApp({ legacyIam: iam, coreLedger: createCoreLedgerMock(), now: () => new Date('2026-01-20T00:00:00Z') });

        // 400 INVALID_PERIOD on missing or malformed period
        const missP = await call(app, 'GET', '/corp/v1/audit/snapshot');
        assertEq(missP.status, 400, 'missing snapshot period 400');
        assertEq(missP.body.errorCode, 'INVALID_PERIOD', 'missing snapshot period code');
        const badP = await call(app, 'GET', '/corp/v1/audit/snapshot?period=bad');
        assertEq(badP.status, 400, 'invalid snapshot period 400');
        assertEq(badP.body.errorCode, 'INVALID_PERIOD', 'invalid snapshot period code');

        const dOrion = await call(app, 'POST', '/corp/v1/partners/orion/dispatch', { body: { amountMinor: 10000, period: '2026-01' } });
        await call(app, 'POST', '/corp/v1/partners/nexus/dispatch', { body: { amountMinor: 10000, period: '2026-01' } });
        await call(app, 'POST', '/corp/v1/dispatches/backfill', {
          body: { items: [{ externalId: 'snap-bf-1', partner: 'orion', period: '2026-01', amountMinor: 5000 }] },
        });
        await call(app, 'POST', '/corp/v1/ledger/settle', { body: { period: '2026-01' } });
        await call(app, 'POST', '/corp/v1/periods/2026-01/close');
        await call(app, 'POST', `/corp/v1/dispatches/${dOrion.body.id}/reversals`, { body: { amountMinor: 1000, reason: 'partial-1' } });
        await call(app, 'POST', `/corp/v1/dispatches/${dOrion.body.id}/reversals`, { body: { amountMinor: 500, reason: 'partial-2' } });
        await call(app, 'POST', '/corp/v1/quotas/rollover', { body: { period: '2026-01', nextPeriod: '2026-02' } });

        const s1 = await call(app, 'GET', '/corp/v1/audit/snapshot?period=2026-01');
        const s2 = await call(app, 'GET', '/corp/v1/audit/snapshot?period=2026-01');
        assertEq(s1.status, 200, 'snapshot 200');
        assertEq(s1.body.checksum, s2.body.checksum, 'deterministic checksum');
        assertEq(s1.body.checksum, sha256Hex(canonicalJson(s1.body.payload)), 'canonical SHA-256 matches');

        const p = s1.body.payload;
        assertEq(p.period, '2026-01', 'snapshot period');
        assertEq(p.tenantId, 'corp-alpha', 'snapshot tenantId');

        // Verify dispatches, reversals, settlements contents and ascending sort order
        assertEq(p.dispatches.length, 3, 'snapshot contains all 3 dispatches (2 native + 1 backfill)');
        assert(p.dispatches.every((d) => d.tenantId === 'corp-alpha' && d.period === '2026-01'), 'snapshot dispatches scoped');
        assert(isSortedAsc(p.dispatches.map((d) => d.id)), 'snapshot dispatches sorted ascending by id');

        assertEq(p.reversals.length, 2, 'snapshot contains both reversals');
        assert(p.reversals.every((r) => r.originalDispatchId === dOrion.body.id && r.tenantId === 'corp-alpha'), 'snapshot reversals scoped');
        assert(isSortedAsc(p.reversals.map((r) => r.id)), 'snapshot reversals sorted ascending by id');

        assert(Array.isArray(p.settlements) && p.settlements.length >= 1, 'snapshot contains settlement batch(es)');
        assert(isSortedAsc(p.settlements.map((st) => st.batchId)), 'snapshot settlements sorted ascending by batchId');

        assertEq(Object.keys(p.partners).sort(), ['nexus', 'orion'], 'strictly active partners only');
        assertEq(p.partners.orion.count, 2, 'orion count 2');
        assertEq(p.partners.orion.totalFeeMinor, 50, 'orion fee excludes backfill');
        assertEq(p.partners.nexus.count, 1, 'nexus count 1');
        assertEq(p.partners.nexus.totalFeeMinor, 40, 'nexus fee accurate');
        assert(Boolean(p.quotaRollover) && p.quotaRollover.nextPeriod === '2026-02', 'quotaRollover included');

        // Cross-tenant isolation on snapshot
        const betaSnap = await call(app, 'GET', '/corp/v1/audit/snapshot?period=2026-01', {
          tenant: 'corp-beta',
          token: 'tok-beta',
        });
        assertEq(betaSnap.status, 200, 'beta snapshot 200');
        assertEq(betaSnap.body.checksum, sha256Hex(canonicalJson(betaSnap.body.payload)), 'beta checksum valid');
        assertEq(betaSnap.body.payload.tenantId, 'corp-beta', 'beta snapshot tenantId');
        assertEq(betaSnap.body.payload.dispatches.length, 0, 'beta snapshot dispatches isolated');
        assertEq(betaSnap.body.payload.reversals.length, 0, 'beta snapshot reversals isolated');
        assertEq(betaSnap.body.payload.settlements.length, 0, 'beta snapshot settlements isolated');
        assertEq(betaSnap.body.payload.quotaRollover, null, 'beta snapshot quotaRollover null');
        assertEq(betaSnap.body.payload.partners.orion.count, 0, 'beta orion count 0');
        assertEq(betaSnap.body.payload.partners.nexus.count, 0, 'beta nexus count 0');
      }),
    ]);
  }

  throw new Error(`Unknown taskId: ${taskId}`);
}
