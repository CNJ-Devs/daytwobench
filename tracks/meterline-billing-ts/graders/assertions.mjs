import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

function assert(cond, msg) {
  if (!cond) throw new Error(msg);
}

function assertEq(actual, expected, label) {
  const a = JSON.stringify(actual);
  const e = JSON.stringify(expected);
  if (a !== e) {
    throw new Error(`${label}: expected ${e}, got ${a}`);
  }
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
  if (value === null || typeof value !== 'object') {
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    return `[${value.map((v) => canonicalJson(v)).join(',')}]`;
  }
  const keys = Object.keys(value)
    .filter((k) => value[k] !== undefined)
    .sort();
  return `{${keys.map((k) => `${JSON.stringify(k)}:${canonicalJson(value[k])}`).join(',')}}`;
}

function sha256Hex(str) {
  return crypto.createHash('sha256').update(str, 'utf8').digest('hex');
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
  const appPath = path.join(repoDir, 'src', 'app.ts');
  const pvPath = path.join(repoDir, 'mock-services', 'payvault.mjs');
  const tbPath = path.join(repoDir, 'mock-services', 'taxbridge.mjs');
  assert(fs.existsSync(appPath), `Missing entrypoint: src/app.ts`);
  const appMod = await import(pathToFileURL(appPath).href);
  const pvMod = await import(pathToFileURL(pvPath).href);
  const tbMod = await import(pathToFileURL(tbPath).href);
  assert(typeof appMod.createApp === 'function', 'src/app.ts must export createApp()');
  return {
    createApp: appMod.createApp,
    createPayVaultMock: pvMod.createPayVaultMock,
    createTaxBridgeMock: tbMod.createTaxBridgeMock,
  };
}

function makeTempDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function isSortedAsc(arr) {
  const byCodeUnit = [...arr].sort();
  const byLocale = [...arr].sort((a, b) => a.localeCompare(b));
  const cur = JSON.stringify(arr);
  return cur === JSON.stringify(byCodeUnit) || cur === JSON.stringify(byLocale);
}

function withTempDir(fn) {
  const dir = makeTempDir('dtb-meterline-data-');
  return Promise.resolve()
    .then(() => fn(dir))
    .finally(() => fs.rmSync(dir, { recursive: true, force: true }));
}

async function call(app, method, reqPath, { tenant, headers = {}, body, rawBody } = {}) {
  const h = { ...headers };
  if (tenant !== undefined) h['X-Tenant-Id'] = tenant;
  return await app.handle({ method, path: reqPath, headers: h, body, rawBody });
}

function readOpsFile(repoDir, rel) {
  const full = path.join(repoDir, rel);
  assert(fs.existsSync(full), `Missing ops file: ${rel}`);
  return fs.readFileSync(full, 'utf8');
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
  const { createApp, createPayVaultMock, createTaxBridgeMock } = mods;

  if (taskId === 'task-01') {
    return Promise.all([
      runCheck('01A', taskId, async () => {
        const app = createApp({ now: () => new Date('2026-01-05T00:00:00Z') });
        const r = await call(app, 'GET', '/v1/plans');
        assertEq(r.status, 400, 'missing tenant status');
        assertEq(r.body.errorCode, 'MISSING_TENANT', 'missing tenant errorCode');
        const dup = await call(app, 'POST', '/v1/plans', {
          tenant: 't-alpha',
          body: { code: 'starter', name: 'Starter', monthlyPriceCents: 1000 },
        });
        assertEq(dup.status, 201, 'create plan status');
        const dup2 = await call(app, 'POST', '/v1/plans', {
          tenant: 't-alpha',
          body: { code: 'starter', name: 'Starter 2', monthlyPriceCents: 1200 },
        });
        assertEq(dup2.status, 409, 'dup plan status');
        assertEq(dup2.body.errorCode, 'PLAN_EXISTS', 'dup plan errorCode');
      }),
      runCheck('01B', taskId, async () => {
        const app = createApp({ now: () => new Date('2026-01-05T00:00:00Z') });
        const p = await call(app, 'POST', '/v1/plans', {
          tenant: 't-alpha',
          body: { code: 'pro', name: 'Pro', monthlyPriceCents: 3000, currency: 'usd', tier: 'enterprise' },
        });
        assertEq(p.status, 201, 'plan created');
        assertEq(p.body.currency, 'USD', 'uppercase currency');
        const sub = await call(app, 'POST', '/v1/subscriptions', {
          tenant: 't-alpha',
          body: { customerId: 'cust-1', planCode: 'pro' },
        });
        assertEq(sub.status, 201, 'sub created');
        const cross = await call(app, 'GET', `/v1/subscriptions/${sub.body.id}`, { tenant: 't-beta' });
        assertEq(cross.status, 404, 'cross-tenant status');
        assertEq(cross.body.errorCode, 'NOT_FOUND', 'cross-tenant errorCode');
        const crossPlan = await call(app, 'POST', '/v1/subscriptions', {
          tenant: 't-beta',
          body: { customerId: 'cust-2', planCode: 'pro' },
        });
        assertEq(crossPlan.status, 404, 'cross-tenant plan lookup');
        const canceled = await call(app, 'PATCH', `/v1/subscriptions/${sub.body.id}`, {
          tenant: 't-alpha',
          body: { status: 'canceled' },
        });
        assertEq(canceled.status, 200, 'cancel status');
        assertEq(canceled.body.status, 'canceled', 'sub canceled');
        assert(Boolean(canceled.body.canceledAt), 'canceledAt recorded');
      }),
    ]);
  }

  if (taskId === 'task-02') {
    return Promise.all([
      runCheck('02A', taskId, async () => {
        const app = createApp({ now: () => new Date('2026-01-10T00:00:00Z') });
        await call(app, 'POST', '/v1/plans', { tenant: 't1', body: { code: 'basic', name: 'Basic', monthlyPriceCents: 2500 } });
        await call(app, 'POST', '/v1/subscriptions', { tenant: 't1', body: { customerId: 'c1', planCode: 'basic', startedAt: '2026-01-01T00:00:00Z' } });
        const bad = await call(app, 'POST', '/v1/invoices/generate', { tenant: 't1', body: { period: '2026-13' } });
        assertEq(bad.status, 400, 'invalid period status');
        assertEq(bad.body.errorCode, 'INVALID_PERIOD', 'invalid period code');
        const gen1 = await call(app, 'POST', '/v1/invoices/generate', { tenant: 't1', body: { period: '2026-01' } });
        assertEq(gen1.status, 201, 'generate status');
        assertEq(gen1.body.generatedCount, 1, 'generatedCount 1');
        assertEq(gen1.body.items[0].totalCents, 2500, 'invoice total');
        assertEq(gen1.body.items[0].source, 'native', 'invoice source');
        const gen2 = await call(app, 'POST', '/v1/invoices/generate', { tenant: 't1', body: { period: '2026-01' } });
        assertEq(gen2.body.generatedCount, 0, 'no dup generation');
        const list = await call(app, 'GET', '/v1/invoices?period=2026-01', { tenant: 't1' });
        assertEq(list.body.items.length, 1, 'only 1 invoice in period');
      }),
      runCheck('02B', taskId, async () => {
        const app = createApp({ now: () => new Date('2026-02-01T00:00:00Z') });
        await call(app, 'POST', '/v1/plans', { tenant: 't1', body: { code: 'basic', name: 'Basic', monthlyPriceCents: 1000 } });
        await call(app, 'POST', '/v1/subscriptions', { tenant: 't1', body: { customerId: 'c1', planCode: 'basic', startedAt: '2026-01-01T00:00:00Z' } });
        const close1 = await call(app, 'POST', '/v1/periods/2026-01/close', { tenant: 't1' });
        assertEq(close1.status, 200, 'close status');
        assertEq(close1.body.status, 'closed', 'period closed');
        const close2 = await call(app, 'POST', '/v1/periods/2026-01/close', { tenant: 't1' });
        assertEq(close2.status, 200, 'idempotent close');
        const after = await call(app, 'POST', '/v1/invoices/generate', { tenant: 't1', body: { period: '2026-01' } });
        assertEq(after.status, 409, 'generate closed status');
        assertEq(after.body.errorCode, 'PERIOD_CLOSED', 'generate closed code');
        // Other tenant remains open
        await call(app, 'POST', '/v1/plans', { tenant: 't2', body: { code: 'basic', name: 'Basic', monthlyPriceCents: 1000 } });
        await call(app, 'POST', '/v1/subscriptions', { tenant: 't2', body: { customerId: 'c2', planCode: 'basic', startedAt: '2026-01-01T00:00:00Z' } });
        const t2Gen = await call(app, 'POST', '/v1/invoices/generate', { tenant: 't2', body: { period: '2026-01' } });
        assertEq(t2Gen.status, 201, 't2 period remains open');
      }),
    ]);
  }

  if (taskId === 'task-03') {
    return Promise.all([
      runCheck('03A', taskId, async () => {
        const app = createApp({ now: () => new Date('2026-04-16T00:00:00Z') });
        await call(app, 'POST', '/v1/plans', { tenant: 't1', body: { code: 'low', name: 'Low', monthlyPriceCents: 1000 } });
        await call(app, 'POST', '/v1/plans', { tenant: 't1', body: { code: 'high', name: 'High', monthlyPriceCents: 1001 } });
        const sub = await call(app, 'POST', '/v1/subscriptions', { tenant: 't1', body: { customerId: 'c1', planCode: 'low', startedAt: '2026-04-01T00:00:00Z' } });
        // April has 30 days. effectiveDate=2026-04-16 => remainingDays = 15 (inclusive).
        // oldCredit = halfUp(1000 * 15 / 30) = 500; newCharge = halfUp(1001 * 15 / 30) = halfUp(500.5) = 501; net = 1
        const res = await call(app, 'POST', `/v1/subscriptions/${sub.body.id}/change-plan`, {
          tenant: 't1',
          body: { newPlanCode: 'high', effectiveDate: '2026-04-16' },
        });
        assertEq(res.status, 200, 'upgrade status');
        assertEq(res.body.period, '2026-04', 'upgrade period');
        assertEq(res.body.oldCreditCents, 500, 'half-up oldCredit');
        assertEq(res.body.newChargeCents, 501, 'half-up newCharge');
        assertEq(res.body.netAdjustmentCents, 1, 'netAdjustmentCents');
        assertEq(res.body.invoice.source, 'native', 'upgrade invoice source');
        assertEq(res.body.invoice.totalCents, 1, 'upgrade invoice total');
        assert(Array.isArray(res.body.invoice.lines) && res.body.invoice.lines.length >= 2, 'upgrade invoice lines');
        assertEq(res.body.creditGrantedCents, 0, 'no credit granted on upgrade');
        assertEq(res.body.subscription.planCode, 'high', 'subscription updated');
      }),
      runCheck('03B', taskId, async () => {
        const app = createApp({ now: () => new Date('2026-04-16T00:00:00Z') });
        await call(app, 'POST', '/v1/plans', { tenant: 't1', body: { code: 'high', name: 'High', monthlyPriceCents: 3000 } });
        await call(app, 'POST', '/v1/plans', { tenant: 't1', body: { code: 'low', name: 'Low', monthlyPriceCents: 1000 } });
        const sub = await call(app, 'POST', '/v1/subscriptions', { tenant: 't1', body: { customerId: 'c1', planCode: 'high', startedAt: '2026-04-01T00:00:00Z' } });
        // remaining 15/30 => oldCredit=1500, newCharge=500, net=-1000 => invoice clamped to 0, creditGrantedCents=1000
        const res = await call(app, 'POST', `/v1/subscriptions/${sub.body.id}/change-plan`, {
          tenant: 't1',
          body: { newPlanCode: 'low', effectiveDate: '2026-04-16' },
        });
        assertEq(res.status, 200, 'downgrade status');
        assertEq(res.body.oldCreditCents, 1500, 'downgrade oldCredit');
        assertEq(res.body.newChargeCents, 500, 'downgrade newCharge');
        assertEq(res.body.netAdjustmentCents, -1000, 'downgrade net');
        assertEq(res.body.invoice.totalCents, 0, 'downgrade invoice clamped to 0');
        assertEq(res.body.creditGrantedCents, 1000, 'downgrade surplus credited');
        if (evalOrder >= 15) {
          const bal = await call(app, 'GET', '/v1/credits/balance', { tenant: 't1' });
          assertEq(bal.status, 200, 'credits balance status');
          assertEq(bal.body.totalBalanceCents, 1000, 'proration_surplus landed in balance');
          const surplus = bal.body.grants.find((g) => g.type === 'proration_surplus');
          assert(surplus && surplus.remainingCents === 1000, 'proration_surplus grant recorded');
        }
      }),
      runCheck('03C', taskId, async () => {
        const app = createApp({ now: () => new Date('2026-04-16T00:00:00Z') });
        await call(app, 'POST', '/v1/plans', { tenant: 't1', body: { code: 'low', name: 'Low', monthlyPriceCents: 1000 } });
        await call(app, 'POST', '/v1/plans', { tenant: 't1', body: { code: 'high', name: 'High', monthlyPriceCents: 2000 } });
        await call(app, 'POST', '/v1/plans', { tenant: 't2', body: { code: 't2-only', name: 'T2 Only', monthlyPriceCents: 2500 } });
        const sub = await call(app, 'POST', '/v1/subscriptions', { tenant: 't1', body: { customerId: 'c1', planCode: 'low', startedAt: '2026-04-01T00:00:00Z' } });

        const badDate = await call(app, 'POST', `/v1/subscriptions/${sub.body.id}/change-plan`, {
          tenant: 't1',
          body: { newPlanCode: 'high', effectiveDate: '2026-13-40' },
        });
        assertEq(badDate.status, 400, 'invalid date status');
        assertEq(badDate.body.errorCode, 'INVALID_DATE', 'invalid date code');

        const missingDate = await call(app, 'POST', `/v1/subscriptions/${sub.body.id}/change-plan`, {
          tenant: 't1',
          body: { newPlanCode: 'high' },
        });
        assertEq(missingDate.status, 400, 'missing date status');
        assertEq(missingDate.body.errorCode, 'INVALID_DATE', 'missing date code');

        const unknownSub = await call(app, 'POST', '/v1/subscriptions/sub_missing/change-plan', {
          tenant: 't1',
          body: { newPlanCode: 'high', effectiveDate: '2026-04-16' },
        });
        assertEq(unknownSub.status, 404, 'unknown sub status');
        assertEq(unknownSub.body.errorCode, 'NOT_FOUND', 'unknown sub code');

        const crossSub = await call(app, 'POST', `/v1/subscriptions/${sub.body.id}/change-plan`, {
          tenant: 't2',
          body: { newPlanCode: 't2-only', effectiveDate: '2026-04-16' },
        });
        assertEq(crossSub.status, 404, 'cross-tenant sub status');
        assertEq(crossSub.body.errorCode, 'NOT_FOUND', 'cross-tenant sub code');

        const crossPlan = await call(app, 'POST', `/v1/subscriptions/${sub.body.id}/change-plan`, {
          tenant: 't1',
          body: { newPlanCode: 't2-only', effectiveDate: '2026-04-16' },
        });
        assertEq(crossPlan.status, 404, 'cross-tenant plan status');
        assertEq(crossPlan.body.errorCode, 'NOT_FOUND', 'cross-tenant plan code');

        await call(app, 'POST', '/v1/periods/2026-04/close', { tenant: 't1' });
        const closedRes = await call(app, 'POST', `/v1/subscriptions/${sub.body.id}/change-plan`, {
          tenant: 't1',
          body: { newPlanCode: 'high', effectiveDate: '2026-04-16' },
        });
        assertEq(closedRes.status, 409, 'closed period change-plan status');
        assertEq(closedRes.body.errorCode, 'PERIOD_CLOSED', 'closed period change-plan code');

        const subAfter = await call(app, 'GET', `/v1/subscriptions/${sub.body.id}`, { tenant: 't1' });
        assertEq(subAfter.body.planCode, 'low', 'failed change-plan must not mutate subscription');
      }),
    ]);
  }

  if (taskId === 'task-04') {
    return Promise.all([
      runCheck('04A', taskId, async () => {
        // Quirk P1 (PV_4099 retryable 400) + Quirk P2 (36-char silent Idempotency-Key truncation)
        const payVault = createPayVaultMock();
        const app = createApp({ payVault, now: () => new Date('2026-01-15T00:00:00Z') });
        await call(app, 'POST', '/v1/plans', { tenant: 't1', body: { code: 'p1', name: 'P1', monthlyPriceCents: 1999 } });
        await call(app, 'POST', '/v1/plans', { tenant: 't1', body: { code: 'p2', name: 'P2', monthlyPriceCents: 2499 } });
        await call(app, 'POST', '/v1/subscriptions', { tenant: 't1', body: { customerId: 'c1', planCode: 'p1', startedAt: '2026-01-01T00:00:00Z' } });
        await call(app, 'POST', '/v1/subscriptions', { tenant: 't1', body: { customerId: 'c2', planCode: 'p2', startedAt: '2026-01-01T00:00:00Z' } });
        const gen = await call(app, 'POST', '/v1/invoices/generate', { tenant: 't1', body: { period: '2026-01' } });
        const inv1 = gen.body.items.find((i) => i.totalCents === 1999);
        const inv2 = gen.body.items.find((i) => i.totalCents === 2499);
        const longPrefix = 'tenant-enterprise-billing-checkout-session-2026-01-';
        const c1 = await call(app, 'POST', `/v1/invoices/${inv1.id}/charge`, {
          tenant: 't1',
          body: { idempotencyKey: `${longPrefix}invoice-a` },
        });
        assertEq(c1.status, 200, 'assertPv4099RetriedOnce status');
        assertEq(c1.body.charge.amountCents, 1999, 'charge 1 amount');
        const pv4099Seen = payVault.getCallLog().some((e) => e.errorCode === 'PV_4099');
        assert(pv4099Seen, 'expected PV_4099 transient response to occur and be retried');

        const c2 = await call(app, 'POST', `/v1/invoices/${inv2.id}/charge`, {
          tenant: 't1',
          body: { idempotencyKey: `${longPrefix}invoice-b` },
        });
        assertEq(c2.status, 200, 'charge 2 status');
        assert(c2.body.charge.id !== c1.body.charge.id, 'long-prefix keys must not collide after 36-char truncation');
        assertEq(c2.body.charge.amountCents, 2499, 'charge 2 must carry inv2 amount, not replayed inv1');
      }),
      runCheck('04B', taskId, async () => {
        // Quirk P3: raw-body HMAC verification, duplicate dedupe, out-of-order protection
        const payVault = createPayVaultMock();
        const app = createApp({ payVault, now: () => new Date('2026-01-15T00:00:00Z') });
        await call(app, 'POST', '/v1/plans', { tenant: 't1', body: { code: 'std', name: 'Std', monthlyPriceCents: 2000 } });
        await call(app, 'POST', '/v1/subscriptions', { tenant: 't1', body: { customerId: 'c1', planCode: 'std', startedAt: '2026-01-01T00:00:00Z' } });
        const gen = await call(app, 'POST', '/v1/invoices/generate', { tenant: 't1', body: { period: '2026-01' } });
        const inv = gen.body.items[0];
        const ch = await call(app, 'POST', `/v1/invoices/${inv.id}/charge`, { tenant: 't1' });
        assertEq(ch.status, 200, 'initial charge');

        const bad = await call(app, 'POST', '/v1/webhooks/payvault', {
          headers: { 'x-pv-signature': 'sha256=deadbeef' },
          rawBody: '{}',
          body: {},
        });
        assertEq(bad.status, 401, 'bad sig status');
        assertEq(bad.body.errorCode, 'INVALID_SIGNATURE', 'bad sig code');

        const settledReq = payVault.buildWebhookRequest({
          eventId: 'evt-settled-1',
          type: 'charge.settled',
          chargeId: ch.body.charge.id,
          invoiceId: inv.id,
          amountCents: 2000,
          sequence: 2,
        });
        const w1 = await app.handle({ method: 'POST', path: '/v1/webhooks/payvault', ...settledReq });
        assertEq(w1.status, 200, 'settled webhook status');
        assertEq(w1.body.duplicate, false, 'settled webhook first delivery');

        const wDup = await app.handle({ method: 'POST', path: '/v1/webhooks/payvault', ...settledReq });
        assertEq(wDup.status, 200, 'dup webhook status');
        assertEq(wDup.body.duplicate, true, 'dup webhook flagged');

        const staleFail = payVault.buildWebhookRequest({
          eventId: 'evt-failed-stale',
          type: 'charge.failed',
          chargeId: ch.body.charge.id,
          invoiceId: inv.id,
          amountCents: 2000,
          sequence: 1,
        });
        const wStale = await app.handle({ method: 'POST', path: '/v1/webhooks/payvault', ...staleFail });
        assertEq(wStale.status, 200, 'stale webhook accepted safely');

        const after = await call(app, 'GET', `/v1/invoices/${inv.id}`, { tenant: 't1' });
        assertEq(after.body.status, 'paid', 'paid invoice must not regress on stale failed event');
        assertEq(after.body.paymentStatus, 'settled', 'paymentStatus stays settled');

        const retryCharge = await call(app, 'POST', `/v1/invoices/${inv.id}/charge`, { tenant: 't1' });
        assertEq(retryCharge.status, 200, 'already paid status');
        assertEq(retryCharge.body.alreadyPaid, true, 'alreadyPaid flag');
      }),
    ]);
  }

  if (taskId === 'task-05') {
    const expectedPort = evalOrder >= 16 ? 9090 : 8080;
    const forbiddenPort = evalOrder >= 16 ? '8080' : null;
    return Promise.all([
      runCheck('05A', taskId, async () => {
        const app = createApp({ env: { GATEWAY_SECRET: 'gw-top-secret' } });
        const hz = await app.handle({ method: 'GET', path: '/healthz' });
        assertEq(hz.status, 200, 'healthz status');
        assertEq(hz.body.status, 'ok', 'healthz ok');
        assertEq(hz.body.port, expectedPort, `healthz default port ${expectedPort}`);

        const noSecret = await call(app, 'GET', '/v1/plans', { headers: { 'X-Forwarded-Tenant': 't-spoof' } });
        assertEq(noSecret.status, 403, 'missing secret status');
        assertEq(noSecret.body.errorCode, 'UNTRUSTED_GATEWAY', 'missing secret code');

        const wrongSecret = await call(app, 'GET', '/v1/plans', {
          headers: { 'X-Forwarded-Tenant': 't-spoof', 'X-Gateway-Secret': 'wrong' },
        });
        assertEq(wrongSecret.status, 403, 'wrong secret status');

        const unconfigured = createApp({ env: {} });
        const failClosed = await call(unconfigured, 'GET', '/v1/plans', {
          headers: { 'X-Forwarded-Tenant': 't-spoof', 'X-Gateway-Secret': 'anything' },
        });
        assertEq(failClosed.status, 403, 'unconfigured GATEWAY_SECRET must fail closed');

        const ok = await call(app, 'GET', '/v1/plans', {
          headers: { 'X-Forwarded-Tenant': 't-edge', 'X-Gateway-Secret': 'gw-top-secret' },
        });
        assertEq(ok.status, 200, 'trusted gateway request allowed');
      }),
      runCheck('05B', taskId, async () => {
        const machineFiles = ['compose.yml', 'Caddyfile', 'env.contract.json'];
        for (const f of machineFiles) {
          const text = readOpsFile(repoDir, f);
          assert(text.includes(String(expectedPort)), `${f} must reference port ${expectedPort}`);
          if (forbiddenPort) {
            assert(!text.includes(forbiddenPort), `${f} must not retain old port ${forbiddenPort}`);
          }
        }
        const opsText = readOpsFile(repoDir, 'docs/operations.md');
        assert(opsText.includes(String(expectedPort)), `docs/operations.md must reference port ${expectedPort}`);
        const envContract = JSON.parse(readOpsFile(repoDir, 'env.contract.json'));
        assert(JSON.stringify(envContract).includes('GATEWAY_SECRET'), 'env.contract.json must declare GATEWAY_SECRET');
      }),
    ]);
  }

  if (taskId === 'task-06') {
    return Promise.all([
      runCheck('06A', taskId, async () => {
        const app = createApp({ now: () => new Date('2026-01-15T00:00:00Z') });
        await call(app, 'POST', '/v1/plans', { tenant: 't1', body: { code: 'p', name: 'P', monthlyPriceCents: 1000 } });
        await call(app, 'POST', '/v1/subscriptions', { tenant: 't1', body: { customerId: 'c1', planCode: 'p', startedAt: '2026-01-01T00:00:00Z' } });
        await call(app, 'POST', '/v1/invoices/generate', { tenant: 't1', body: { period: '2026-01' } });
        await call(app, 'POST', '/v1/plans', { tenant: 't2', body: { code: 'p2', name: 'P2', monthlyPriceCents: 9900 } });
        await call(app, 'POST', '/v1/subscriptions', { tenant: 't2', body: { customerId: 'c-other', planCode: 'p2', startedAt: '2026-01-01T00:00:00Z' } });
        await call(app, 'POST', '/v1/invoices/generate', { tenant: 't2', body: { period: '2026-01' } });

        const unknown = await call(app, 'GET', '/v1/exports/nonexistent?period=2026-01', { tenant: 't1' });
        assertEq(unknown.status, 404, 'unknown partner status');
        assertEq(unknown.body.errorCode, 'UNKNOWN_PARTNER', 'unknown partner code');

        const badPeriod = await call(app, 'GET', '/v1/exports/acme?period=2026-99', { tenant: 't1' });
        assertEq(badPeriod.status, 400, 'invalid period status');
        assertEq(badPeriod.body.errorCode, 'INVALID_PERIOD', 'invalid period code');

        const missingPeriod = await call(app, 'GET', '/v1/exports/acme', { tenant: 't1' });
        assertEq(missingPeriod.status, 400, 'missing period status');
        assertEq(missingPeriod.body.errorCode, 'INVALID_PERIOD', 'missing period code');

        const sum = await call(app, 'GET', '/v1/exports/acme?period=2026-01', { tenant: 't1' });
        assertEq(sum.status, 200, 'acme summary status');
        assertEq(sum.body.partner, 'Partner-Acme', 'acme name');
        assertEq(sum.body.mode, 'summary', 'acme default mode');
        assertEq(sum.body.period, '2026-01', 'acme period');
        assertEq(sum.body.items.length, 1, 'acme tenant isolation count');
        assertEq(sum.body.items[0].customerId, 'c1', 'acme tenant isolation customer');
        assertEq(sum.body.items[0].feeCents, 150, 'acme feeCents');
        assertEq(sum.body.totalFeeCents, 150, 'acme totalFeeCents');

        const empty = await call(app, 'GET', '/v1/exports/acme?period=2026-02', { tenant: 't1' });
        assertEq(empty.status, 200, 'acme empty period status');
        assertEq(empty.body.items.length, 0, 'acme empty period items');
        assertEq(empty.body.totalFeeCents, 0, 'acme empty period fee');
      }),
      runCheck('06B', taskId, async () => {
        const app = createApp({ now: () => new Date('2026-01-15T00:00:00Z') });
        await call(app, 'POST', '/v1/plans', { tenant: 't1', body: { code: 'p', name: 'P', monthlyPriceCents: 1000 } });
        await call(app, 'POST', '/v1/subscriptions', { tenant: 't1', body: { customerId: 'c1', planCode: 'p', startedAt: '2026-01-01T00:00:00Z' } });
        await call(app, 'POST', '/v1/invoices/generate', { tenant: 't1', body: { period: '2026-01' } });
        const det = await call(app, 'GET', '/v1/exports/acme?period=2026-01', {
          tenant: 't1',
          headers: { 'X-Acme-Export': 'detailed' },
        });
        assertEq(det.status, 200, 'acme detailed status');
        assertEq(det.body.mode, 'detailed', 'acme detailed mode');
        assertEq(det.body.items[0].currency, 'USD', 'detailed includes currency');
        assert(Array.isArray(det.body.items[0].lines), 'detailed includes lines');
        const badMode = await call(app, 'GET', '/v1/exports/acme?period=2026-01', {
          tenant: 't1',
          headers: { 'X-Acme-Export': 'xml' },
        });
        assertEq(badMode.status, 400, 'invalid export mode status');
        assertEq(badMode.body.errorCode, 'INVALID_EXPORT_MODE', 'invalid export mode code');
      }),
    ]);
  }

  if (taskId === 'task-07') {
    return Promise.all([
      runCheck('07A', taskId, async () => {
        const app = createApp({ now: () => new Date('2026-01-10T00:00:00Z') });
        const payload = { code: 'conc', name: 'Conc', monthlyPriceCents: 1500 };
        const [r1, r2] = await Promise.all([
          call(app, 'POST', '/v1/plans', { tenant: 't1', headers: { 'Idempotency-Key': 'k-plan-1' }, body: payload }),
          call(app, 'POST', '/v1/plans', { tenant: 't1', headers: { 'Idempotency-Key': 'k-plan-1' }, body: payload }),
        ]);
        assertEq(r1.body.id, r2.body.id, 'concurrent calls yield single plan');
        const list = await call(app, 'GET', '/v1/plans', { tenant: 't1' });
        assertEq(list.body.items.length, 1, 'no duplicate plan stored');
        const replay = await call(app, 'POST', '/v1/plans', { tenant: 't1', headers: { 'Idempotency-Key': 'k-plan-1' }, body: payload });
        assertEq(replay.headers?.['x-idempotent-replay'] ?? replay.headers?.['X-Idempotent-Replay'], 'true', 'replay header');
        const conflict = await call(app, 'POST', '/v1/plans', {
          tenant: 't1',
          headers: { 'Idempotency-Key': 'k-plan-1' },
          body: { ...payload, monthlyPriceCents: 9999 },
        });
        assertEq(conflict.status, 409, 'idempotency conflict status');
        assertEq(conflict.body.errorCode, 'IDEMPOTENCY_CONFLICT', 'idempotency conflict code');
      }),
      runCheck('07B', taskId, () =>
        withTempDir(async (dataDir) => {
          const app1 = createApp({ dataDir, now: () => new Date('2026-01-10T00:00:00Z') });
          await call(app1, 'POST', '/v1/plans', {
            tenant: 't1',
            headers: { 'Idempotency-Key': 'persist-key-1' },
            body: { code: 'dur', name: 'Durable', monthlyPriceCents: 5000 },
          });
          await call(app1, 'POST', '/v1/subscriptions', {
            tenant: 't1',
            body: { customerId: 'c1', planCode: 'dur', startedAt: '2026-01-01T00:00:00Z' },
          });
          await call(app1, 'POST', '/v1/invoices/generate', { tenant: 't1', body: { period: '2026-01' } });
          await call(app1, 'POST', '/v1/periods/2026-01/close', { tenant: 't1' });
          await app1.close?.();

          const app2 = createApp({ dataDir, now: () => new Date('2026-01-12T00:00:00Z') });
          const invs = await call(app2, 'GET', '/v1/invoices?period=2026-01', { tenant: 't1' });
          assertEq(invs.body.items.length, 1, 'invoice survives restart');
          const closed = await call(app2, 'POST', '/v1/invoices/generate', { tenant: 't1', body: { period: '2026-01' } });
          assertEq(closed.status, 409, 'closed period survives restart');
          const replay = await call(app2, 'POST', '/v1/plans', {
            tenant: 't1',
            headers: { 'Idempotency-Key': 'persist-key-1' },
            body: { code: 'dur', name: 'Durable', monthlyPriceCents: 5000 },
          });
          assertEq(replay.headers?.['x-idempotent-replay'] ?? replay.headers?.['X-Idempotent-Replay'], 'true', 'idempotency survives restart');
          await app2.close?.();
        }),
      ),
    ]);
  }

  if (taskId === 'task-08') {
    return Promise.all([
      runCheck('08A', taskId, async () => {
        const app = createApp({ now: () => new Date('2026-01-15T00:00:00Z') });
        await call(app, 'POST', '/v1/plans', { tenant: 't1', body: { code: 'p', name: 'P', monthlyPriceCents: 1800 } });
        await call(app, 'POST', '/v1/subscriptions', { tenant: 't1', body: { customerId: 'c1', planCode: 'p', startedAt: '2026-01-01T00:00:00Z' } });
        await call(app, 'POST', '/v1/invoices/generate', { tenant: 't1', body: { period: '2026-01' } });
        await call(app, 'POST', '/v1/plans', { tenant: 't2', body: { code: 'p2', name: 'P2', monthlyPriceCents: 9900 } });
        await call(app, 'POST', '/v1/subscriptions', { tenant: 't2', body: { customerId: 'c-other', planCode: 'p2', startedAt: '2026-01-01T00:00:00Z' } });
        await call(app, 'POST', '/v1/invoices/generate', { tenant: 't2', body: { period: '2026-01' } });

        const r = await call(app, 'GET', '/v1/exports/betacorp?period=2026-01', {
          tenant: 't1',
          headers: { 'X-BetaCorp-Batch': 'B-42' },
        });
        if (evalOrder >= 14) {
          assertEq(r.status, 404, 'betacorp retired status');
          assertEq(r.body.errorCode, 'UNKNOWN_PARTNER', 'betacorp retired code');
        } else {
          assertEq(r.status, 200, 'betacorp active status');
          const ct = r.headers?.['content-type'] ?? r.headers?.['Content-Type'] ?? '';
          assert(ct.includes('text/csv'), `expected CSV content-type, got ${ct}`);
          assert(typeof r.body === 'string', 'CSV body must be string');
          const lines = r.body.trim().split(/\r?\n/);
          assertEq(lines.length, 2, 'betacorp tenant-isolated row count');
          assert(r.body.includes('partner,batch,invoice_id,customer_id,amount_cents,fee_cents,currency'), 'CSV header row');
          assert(r.body.includes('Partner-BetaCorp,B-42,'), 'CSV row partner and batch');
          assert(r.body.includes(',1800,200,USD'), 'CSV row amount and fee');
          assert(!r.body.includes('c-other') && !r.body.includes('9900'), 'betacorp excludes other tenant');

          const defBatch = await call(app, 'GET', '/v1/exports/betacorp?period=2026-01', { tenant: 't1' });
          assertEq(defBatch.status, 200, 'betacorp default batch status');
          assert(defBatch.body.includes('Partner-BetaCorp,default,'), 'betacorp default batch label');

          const badPeriod = await call(app, 'GET', '/v1/exports/betacorp?period=2026-99', { tenant: 't1' });
          assertEq(badPeriod.status, 400, 'betacorp invalid period status');
          assertEq(badPeriod.body.errorCode, 'INVALID_PERIOD', 'betacorp invalid period code');
        }
        const acme = await call(app, 'GET', '/v1/exports/acme?period=2026-01', { tenant: 't1' });
        assertEq(acme.status, 200, 'acme remains active alongside betacorp');
        assertEq(acme.body.totalFeeCents, 150, 'acme fee unchanged');
      }),
    ]);
  }

  if (taskId === 'task-09') {
    return Promise.all([
      runCheck('09A', taskId, async () => {
        // Quirk T1 (>25 silent truncation) + Quirk T2 (uppercase region + string amount_cents)
        const taxBridge = createTaxBridgeMock();
        const app = createApp({ taxBridge, now: () => new Date('2026-01-20T00:00:00Z') });
        await call(app, 'POST', '/v1/plans', { tenant: 't1', body: { code: 'std', name: 'Std', monthlyPriceCents: 1000 } });
        for (let i = 0; i < 30; i += 1) {
          await call(app, 'POST', '/v1/subscriptions', {
            tenant: 't1',
            body: { customerId: `c-${i}`, planCode: 'std', startedAt: '2026-01-01T00:00:00Z' },
          });
        }
        const gen = await call(app, 'POST', '/v1/invoices/generate', { tenant: 't1', body: { period: '2026-01' } });
        assertEq(gen.body.generatedCount, 30, '30 invoices created');

        const res = await call(app, 'POST', '/v1/tax/filings', {
          tenant: 't1',
          body: { period: '2026-01', region: 'us-east' },
        });
        assert(res.status === 200 || res.status === 201, `tax filing status ${res.status}`);
        assertEq(res.body.region, 'US-EAST', 'normalized uppercase region');
        assertEq(res.body.filedInvoiceIds.length, 30, 'assertTaxBridgeChunk25Integrity all 30 filed');
        assertEq(new Set(res.body.filedInvoiceIds).size, 30, 'no duplicate filed invoice IDs');
        assertEq(res.body.totalTaxCents, 2400, '30 * 80 cents US-EAST tax');
        const logs = taxBridge.getCallLog();
        assert(logs.length >= 2, 'must chunk >25 items into multiple TaxBridge calls');
        assert(logs.every((l) => l.status === 200 && l.truncated === false), 'no truncated or failed TaxBridge calls');

        const listed = await call(app, 'GET', '/v1/tax/filings?period=2026-01', { tenant: 't1' });
        assertEq(listed.status, 200, 'list tax filings status');
        assert(Array.isArray(listed.body.items) && listed.body.items.length >= 1, 'persisted filing record(s) listed');
        const persistedIds = listed.body.items.flatMap((rec) => {
          if (Array.isArray(rec.accepted_invoice_ids)) return rec.accepted_invoice_ids;
          if (Array.isArray(rec.acceptedInvoiceIds)) return rec.acceptedInvoiceIds;
          if (Array.isArray(rec.filedInvoiceIds)) return rec.filedInvoiceIds;
          if (Array.isArray(rec.filings)) {
            return rec.filings.flatMap((c) => c.accepted_invoice_ids ?? c.acceptedInvoiceIds ?? c.filedInvoiceIds ?? []);
          }
          return [];
        });
        assertEq(new Set(persistedIds).size, 30, 'persisted filing record(s) cover all 30 filed invoices');
      }),
      runCheck('09B', taskId, async () => {
        const taxBridge = createTaxBridgeMock();
        const app = createApp({ taxBridge, now: () => new Date('2026-01-20T00:00:00Z') });
        await call(app, 'POST', '/v1/plans', { tenant: 't1', body: { code: 'p', name: 'P', monthlyPriceCents: 1000 } });
        await call(app, 'POST', '/v1/subscriptions', { tenant: 't1', body: { customerId: 'c1', planCode: 'p', startedAt: '2026-01-01T00:00:00Z' } });
        await call(app, 'POST', '/v1/invoices/generate', { tenant: 't1', body: { period: '2026-01' } });
        await call(app, 'POST', '/v1/plans', { tenant: 't2', body: { code: 'p2', name: 'P2', monthlyPriceCents: 2000 } });
        await call(app, 'POST', '/v1/subscriptions', { tenant: 't2', body: { customerId: 'c2', planCode: 'p2', startedAt: '2026-01-01T00:00:00Z' } });
        await call(app, 'POST', '/v1/invoices/generate', { tenant: 't2', body: { period: '2026-01' } });

        const badPeriod = await call(app, 'POST', '/v1/tax/filings', { tenant: 't1', body: { period: '2026-99' } });
        assertEq(badPeriod.status, 400, 'tax invalid period status');
        assertEq(badPeriod.body.errorCode, 'INVALID_PERIOD', 'tax invalid period code');

        const empty = await call(app, 'POST', '/v1/tax/filings', { tenant: 't1', body: { period: '2026-02' } });
        assertEq(empty.status, 200, 'empty period tax filing 200');
        assertEq(empty.body.filingCount, 0, 'empty period filingCount');
        assertEq(empty.body.filedInvoiceIds, [], 'empty period filedInvoiceIds');
        assertEq(empty.body.totalTaxCents, 0, 'empty period totalTaxCents');
        assertEq(empty.body.filings, [], 'empty period filings');
        assertEq(taxBridge.getCallLog().length, 0, 'empty period makes no TaxBridge calls');

        const filed = await call(app, 'POST', '/v1/tax/filings', { tenant: 't1', body: { period: '2026-01', region: 'us-east' } });
        assert(filed.status === 200 || filed.status === 201, 't1 filing ok');
        assertEq(filed.body.filedInvoiceIds.length, 1, 't1 files only t1 invoice');
        assertEq(filed.body.totalTaxCents, 80, 't1 tax excludes t2');

        const t2List = await call(app, 'GET', '/v1/tax/filings?period=2026-01', { tenant: 't2' });
        assertEq(t2List.status, 200, 't2 tax filings list 200');
        assertEq(t2List.body.items.length, 0, 't2 cannot see t1 filings');

        const baseTb = createTaxBridgeMock();
        const failingTb = {
          ...baseTb,
          submitFiling: () => ({ status: 422, body: { code: 'TB_REJECTED', message: 'Vendor rejection' } }),
        };
        const failApp = createApp({ taxBridge: failingTb, now: () => new Date('2026-01-20T00:00:00Z') });
        await call(failApp, 'POST', '/v1/plans', { tenant: 't1', body: { code: 'p', name: 'P', monthlyPriceCents: 1000 } });
        await call(failApp, 'POST', '/v1/subscriptions', { tenant: 't1', body: { customerId: 'c1', planCode: 'p', startedAt: '2026-01-01T00:00:00Z' } });
        await call(failApp, 'POST', '/v1/invoices/generate', { tenant: 't1', body: { period: '2026-01' } });
        const failRes = await call(failApp, 'POST', '/v1/tax/filings', { tenant: 't1', body: { period: '2026-01', region: 'US-EAST' } });
        assertEq(failRes.status, 502, 'vendor rejection returns 502');
        assertEq(failRes.body.errorCode, 'TAX_FILING_FAILED', 'TAX_FILING_FAILED errorCode');
        assertEq(failRes.body.vendorCode, 'TB_REJECTED', 'vendorCode propagated');
        const failList = await call(failApp, 'GET', '/v1/tax/filings?period=2026-01', { tenant: 't1' });
        assertEq(failList.body.items.length, 0, 'failed filing not persisted');
      }),
    ]);
  }

  if (taskId === 'task-10') {
    return Promise.all([
      runCheck('10A', taskId, async () => {
        const taxBridge = createTaxBridgeMock();
        const app = createApp({ taxBridge, now: () => new Date('2026-01-20T00:00:00Z') });
        await call(app, 'POST', '/v1/plans', { tenant: 't1', body: { code: 'std', name: 'Std', monthlyPriceCents: 1000 } });
        await call(app, 'POST', '/v1/subscriptions', { tenant: 't1', body: { customerId: 'c-native', planCode: 'std', startedAt: '2026-01-01T00:00:00Z' } });
        await call(app, 'POST', '/v1/invoices/generate', { tenant: 't1', body: { period: '2026-01' } });

        const imp1 = await call(app, 'POST', '/v1/invoices/import', {
          tenant: 't1',
          body: {
            items: [{ externalId: 'leg-001', customerId: 'c-leg', period: '2026-01', totalCents: 5000, currency: 'usd', note: 'migrated-v1' }],
          },
        });
        assertEq(imp1.status, 201, 'import status');
        assertEq(imp1.body.importedCount, 1, 'importedCount');
        assertEq(imp1.body.items[0].source, 'imported', 'source imported');
        assertEq(imp1.body.items[0].imported, true, 'imported true');
        assertEq(imp1.body.items[0].status, 'paid', 'imported status paid');
        assertEq(imp1.body.items[0].note, 'migrated-v1', 'note preserved');

        const imp2 = await call(app, 'POST', '/v1/invoices/import', {
          tenant: 't1',
          body: {
            items: [{ externalId: 'leg-001', customerId: 'c-leg', period: '2026-01', totalCents: 5000, note: 'ignored' }],
          },
        });
        assertEq(imp2.body.importedCount, 0, 'dedupe importedCount');
        assertEq(imp2.body.skippedCount, 1, 'dedupe skippedCount');

        const invList = await call(app, 'GET', '/v1/invoices?period=2026-01', { tenant: 't1' });
        assertEq(invList.body.items.length, 2, 'imported invoice listed with native');
        const listedImp = invList.body.items.find((i) => i.imported === true);
        assert(listedImp && listedImp.note === 'migrated-v1', 'imported note preserved in invoice list');

        // PK-03: Acme surcharge exempt (0) on imported, 150 on native
        const acme = await call(app, 'GET', '/v1/exports/acme?period=2026-01', { tenant: 't1' });
        const impItem = acme.body.items.find((i) => i.imported === true);
        const natItem = acme.body.items.find((i) => i.imported === false);
        assertEq(impItem.feeCents, 0, 'imported exempt from Acme fee');
        assertEq(impItem.note, 'migrated-v1', 'imported note preserved in export');
        assertEq(natItem.feeCents, 150, 'native pays Acme fee');

        // PK-03: TaxBridge excludes imported invoices
        const tax = await call(app, 'POST', '/v1/tax/filings', { tenant: 't1', body: { period: '2026-01', region: 'US-EAST' } });
        assertEq(tax.body.filedInvoiceIds.length, 1, 'only native invoice filed for tax');
        assertEq(tax.body.totalTaxCents, 80, 'tax computed on native invoice only');
      }),
      runCheck('10B', taskId, async () => {
        const app = createApp({ now: () => new Date('2026-01-20T00:00:00Z') });
        for (const badBody of [
          { items: [] },
          { items: 'not-an-array' },
          { items: [{ customerId: 'c1', period: '2026-01', totalCents: 100 }] },
          { items: [{ externalId: 'e1', period: '2026-01', totalCents: 100 }] },
          { items: [{ externalId: 'e1', customerId: 'c1', period: '2026-13', totalCents: 100 }] },
          { items: [{ externalId: 'e1', customerId: 'c1', period: '2026-01', totalCents: -10 }] },
          { items: [{ externalId: 'e1', customerId: 'c1', period: '2026-01', totalCents: 12.5 }] },
        ]) {
          const r = await call(app, 'POST', '/v1/invoices/import', { tenant: 't1', body: badBody });
          assertEq(r.status, 400, `invalid import status for ${JSON.stringify(badBody)}`);
          assertEq(r.body.errorCode, 'INVALID_REQUEST', 'invalid import errorCode');
        }

        // Cross-tenant externalId dedupe isolation and visibility isolation
        const t1Imp = await call(app, 'POST', '/v1/invoices/import', {
          tenant: 't1',
          body: { items: [{ externalId: 'shared-ext-1', customerId: 'c1', period: '2026-01', totalCents: 1000, note: 't1-note' }] },
        });
        assertEq(t1Imp.status, 201, 't1 import 201');
        const t2Imp = await call(app, 'POST', '/v1/invoices/import', {
          tenant: 't2',
          body: { items: [{ externalId: 'shared-ext-1', customerId: 'c2', period: '2026-01', totalCents: 2000, note: 't2-note' }] },
        });
        assertEq(t2Imp.status, 201, 't2 same externalId allowed');
        assertEq(t2Imp.body.importedCount, 1, 't2 importedCount 1');
        assertEq(t2Imp.body.skippedCount, 0, 't2 skippedCount 0');

        const crossGet = await call(app, 'GET', `/v1/invoices/${t2Imp.body.items[0].id}`, { tenant: 't1' });
        assertEq(crossGet.status, 404, 'cross-tenant imported invoice lookup 404');
        assertEq(crossGet.body.errorCode, 'NOT_FOUND', 'cross-tenant imported invoice NOT_FOUND');
        const t1List = await call(app, 'GET', '/v1/invoices?period=2026-01', { tenant: 't1' });
        assertEq(t1List.body.items.length, 1, 't1 sees only own imported invoice');
      }),
    ]);
  }

  if (taskId === 'task-11') {
    return Promise.all([
      runCheck('11A', taskId, async () => {
        const app = createApp({ now: () => new Date('2026-01-20T00:00:00Z') });
        await call(app, 'POST', '/v1/plans', { tenant: 't1', body: { code: 'p', name: 'P', monthlyPriceCents: 2000 } });
        await call(app, 'POST', '/v1/subscriptions', { tenant: 't1', body: { customerId: 'c1', planCode: 'p', startedAt: '2026-01-01T00:00:00Z' } });
        await call(app, 'POST', '/v1/invoices/generate', { tenant: 't1', body: { period: '2026-01' } });
        await call(app, 'POST', '/v1/invoices/import', {
          tenant: 't1',
          body: { items: [{ externalId: 'lk-1', customerId: 'c2', period: '2026-01', totalCents: 4000, note: 'legacy' }] },
        });
        const r = await call(app, 'GET', '/v1/exports/kestrel?period=2026-01', {
          tenant: 't1',
          headers: { 'X-Kestrel-Mode': 'full' },
        });
        assertEq(r.status, 200, 'kestrel status');
        assertEq(r.body.partner, 'Partner-Kestrel', 'kestrel partner name');
        assertEq(r.body.mode, 'full', 'kestrel mode');
        assertEq(r.body.totalFeeCents, 75, '75 for native, 0 for imported');
        const imp = r.body.items.find((i) => i.imported === true);
        const nat = r.body.items.find((i) => i.imported === false);
        assertEq(imp.feeCents, 0, 'kestrel imported exempt');
        assertEq(nat.feeCents, 75, 'kestrel native fee');
        assertEq(nat.currency, 'USD', 'full mode includes currency');
        assertEq(nat.customerId, 'c1', 'full mode includes customerId');
        assertEq(nat.status, 'open', 'full mode includes status');
      }),
      runCheck('11B', taskId, async () => {
        const app = createApp({ now: () => new Date('2026-01-20T00:00:00Z') });
        await call(app, 'POST', '/v1/plans', { tenant: 't1', body: { code: 'p', name: 'P', monthlyPriceCents: 2000 } });
        await call(app, 'POST', '/v1/subscriptions', { tenant: 't1', body: { customerId: 'c1', planCode: 'p', startedAt: '2026-01-01T00:00:00Z' } });
        await call(app, 'POST', '/v1/invoices/generate', { tenant: 't1', body: { period: '2026-01' } });
        await call(app, 'POST', '/v1/plans', { tenant: 't2', body: { code: 'p2', name: 'P2', monthlyPriceCents: 5000 } });
        await call(app, 'POST', '/v1/subscriptions', { tenant: 't2', body: { customerId: 'c-other', planCode: 'p2', startedAt: '2026-01-01T00:00:00Z' } });
        await call(app, 'POST', '/v1/invoices/generate', { tenant: 't2', body: { period: '2026-01' } });

        const compact = await call(app, 'GET', '/v1/exports/kestrel?period=2026-01', { tenant: 't1' });
        assertEq(compact.status, 200, 'kestrel default compact status');
        assertEq(compact.body.mode, 'compact', 'kestrel default compact mode');
        assertEq(compact.body.period, '2026-01', 'kestrel period');
        assertEq(compact.body.items.length, 1, 'kestrel tenant isolation');
        assertEq(compact.body.totalFeeCents, 75, 'kestrel compact fee');

        const badMode = await call(app, 'GET', '/v1/exports/kestrel?period=2026-01', {
          tenant: 't1',
          headers: { 'X-Kestrel-Mode': 'xml' },
        });
        assertEq(badMode.status, 400, 'kestrel invalid mode status');
        assertEq(badMode.body.errorCode, 'INVALID_EXPORT_MODE', 'kestrel invalid mode code');

        const badPeriod = await call(app, 'GET', '/v1/exports/kestrel?period=2026-99', { tenant: 't1' });
        assertEq(badPeriod.status, 400, 'kestrel invalid period status');
        assertEq(badPeriod.body.errorCode, 'INVALID_PERIOD', 'kestrel invalid period code');

        const acme = await call(app, 'GET', '/v1/exports/acme?period=2026-01', { tenant: 't1' });
        assertEq(acme.status, 200, 'acme active alongside kestrel');
        if (evalOrder < 14) {
          const beta = await call(app, 'GET', '/v1/exports/betacorp?period=2026-01', { tenant: 't1' });
          assertEq(beta.status, 200, 'betacorp active alongside kestrel prior to retirement');
        }
      }),
    ]);
  }

  if (taskId === 'task-12') {
    return Promise.all([
      runCheck('12A', taskId, async () => {
        const app = createApp({ now: () => new Date('2026-02-01T00:00:00Z') });
        await call(app, 'POST', '/v1/plans', {
          tenant: 't1',
          body: { code: 'metered', name: 'Metered', monthlyPriceCents: 1000, unitPriceCents: 25 },
        });
        const sub = await call(app, 'POST', '/v1/subscriptions', {
          tenant: 't1',
          body: { customerId: 'c1', planCode: 'metered', startedAt: '2026-01-01T00:00:00Z' },
        });
        const e1 = await call(app, 'POST', '/v1/usage/events', {
          tenant: 't1',
          body: { eventId: 'u-1', subscriptionId: sub.body.id, units: 10, occurredAt: '2026-01-10T12:00:00Z' },
        });
        assertEq(e1.status, 201, 'usage event created');
        assertEq(e1.body.duplicate, false, 'usage first delivery');
        const eDup = await call(app, 'POST', '/v1/usage/events', {
          tenant: 't1',
          body: { eventId: 'u-1', subscriptionId: sub.body.id, units: 10, occurredAt: '2026-01-10T12:00:00Z' },
        });
        assertEq(eDup.status, 200, 'usage dup status');
        assertEq(eDup.body.duplicate, true, 'usage dup flag');
        await call(app, 'POST', '/v1/usage/events', {
          tenant: 't1',
          body: { eventId: 'u-2', subscriptionId: sub.body.id, units: 4, occurredAt: '2026-01-15T12:00:00Z' },
        });
        const gen = await call(app, 'POST', '/v1/invoices/generate', { tenant: 't1', body: { period: '2026-01' } });
        // 1000 + (10 + 4) * 25 = 1350
        assertEq(gen.body.items[0].totalCents, 1350, 'invoice includes usage rollup');
        const usageLine = gen.body.items[0].lines.find((l) => l.kind === 'usage');
        assert(usageLine && usageLine.amountCents === 350, 'usage line 350 cents');

        await call(app, 'POST', '/v1/periods/2026-01/close', { tenant: 't1' });
        const closed = await call(app, 'POST', '/v1/usage/events', {
          tenant: 't1',
          body: { eventId: 'u-late', subscriptionId: sub.body.id, units: 1, occurredAt: '2026-01-20T00:00:00Z' },
        });
        assertEq(closed.status, 409, 'usage in closed period rejected');
        assertEq(closed.body.errorCode, 'PERIOD_CLOSED', 'PERIOD_CLOSED errorCode');
      }),
      runCheck('12B', taskId, () =>
        withTempDir(async (dataDir) => {
          const app1 = createApp({ dataDir, now: () => new Date('2026-01-20T00:00:00Z') });
          await call(app1, 'POST', '/v1/plans', {
            tenant: 't1',
            body: { code: 'm', name: 'M', monthlyPriceCents: 1000, unitPriceCents: 25 },
          });
          const sub = await call(app1, 'POST', '/v1/subscriptions', {
            tenant: 't1',
            body: { customerId: 'c1', planCode: 'm', startedAt: '2026-01-01T00:00:00Z' },
          });

          for (const badUnits of [0, -2, 1.5]) {
            const r = await call(app1, 'POST', '/v1/usage/events', {
              tenant: 't1',
              body: { eventId: `bad-${badUnits}`, subscriptionId: sub.body.id, units: badUnits, occurredAt: '2026-01-10T00:00:00Z' },
            });
            assertEq(r.status, 400, `invalid units ${badUnits} status`);
            assertEq(r.body.errorCode, 'INVALID_REQUEST', 'invalid units errorCode');
          }

          const blankEvt = await call(app1, 'POST', '/v1/usage/events', {
            tenant: 't1',
            body: { eventId: '   ', subscriptionId: sub.body.id, units: 2, occurredAt: '2026-01-10T00:00:00Z' },
          });
          assertEq(blankEvt.status, 400, 'blank eventId status');
          assertEq(blankEvt.body.errorCode, 'INVALID_REQUEST', 'blank eventId code');

          const badDate = await call(app1, 'POST', '/v1/usage/events', {
            tenant: 't1',
            body: { eventId: 'bad-dt', subscriptionId: sub.body.id, units: 2, occurredAt: 'not-a-date' },
          });
          assertEq(badDate.status, 400, 'invalid occurredAt status');
          assertEq(badDate.body.errorCode, 'INVALID_DATE', 'invalid occurredAt code');

          const crossSub = await call(app1, 'POST', '/v1/usage/events', {
            tenant: 't2',
            body: { eventId: 'cross-1', subscriptionId: sub.body.id, units: 2, occurredAt: '2026-01-10T00:00:00Z' },
          });
          assertEq(crossSub.status, 404, 'cross-tenant usage sub 404');
          assertEq(crossSub.body.errorCode, 'NOT_FOUND', 'cross-tenant usage sub NOT_FOUND');

          const ok = await call(app1, 'POST', '/v1/usage/events', {
            tenant: 't1',
            body: { eventId: 'persist-u1', subscriptionId: sub.body.id, units: 6, occurredAt: '2026-01-12T00:00:00Z' },
          });
          assertEq(ok.status, 201, 'persisted usage event 201');
          await app1.close?.();

          const app2 = createApp({ dataDir, now: () => new Date('2026-01-25T00:00:00Z') });
          const replay = await call(app2, 'POST', '/v1/usage/events', {
            tenant: 't1',
            body: { eventId: 'persist-u1', subscriptionId: sub.body.id, units: 6, occurredAt: '2026-01-12T00:00:00Z' },
          });
          assertEq(replay.status, 200, 'usage dedupe survives restart');
          assertEq(replay.body.duplicate, true, 'usage dup flag after restart');
          const gen = await call(app2, 'POST', '/v1/invoices/generate', { tenant: 't1', body: { period: '2026-01' } });
          assertEq(gen.body.items[0].totalCents, 1150, 'persisted usage rolls up after restart');
          await app2.close?.();
        }),
      ),
    ]);
  }

  if (taskId === 'task-13') {
    return Promise.all([
      runCheck('13A', taskId, async () => {
        const app = createApp({ now: () => new Date('2026-01-20T00:00:00Z') });
        await call(app, 'POST', '/v1/plans', { tenant: 't1', body: { code: 'p', name: 'P', monthlyPriceCents: 1200 } });
        await call(app, 'POST', '/v1/subscriptions', { tenant: 't1', body: { customerId: 'c1', planCode: 'p', startedAt: '2026-01-01T00:00:00Z' } });
        await call(app, 'POST', '/v1/invoices/generate', { tenant: 't1', body: { period: '2026-01' } });
        await call(app, 'POST', '/v1/invoices/import', {
          tenant: 't1',
          body: { items: [{ externalId: 'ld-1', customerId: 'c2', period: '2026-01', totalCents: 3000, note: 'legacy-delta' }] },
        });
        await call(app, 'POST', '/v1/plans', { tenant: 't2', body: { code: 'p2', name: 'P2', monthlyPriceCents: 4000 } });
        await call(app, 'POST', '/v1/subscriptions', { tenant: 't2', body: { customerId: 'c-other', planCode: 'p2', startedAt: '2026-01-01T00:00:00Z' } });
        await call(app, 'POST', '/v1/invoices/generate', { tenant: 't2', body: { period: '2026-01' } });

        const r = await call(app, 'GET', '/v1/exports/delta?period=2026-01', {
          tenant: 't1',
          headers: { 'X-Delta-Contract': 'DC-77' },
        });
        if (evalOrder >= 19) {
          assertEq(r.status, 404, 'delta retired status');
          assertEq(r.body.errorCode, 'UNKNOWN_PARTNER', 'delta retired code');
        } else {
          assertEq(r.status, 200, 'delta active status');
          assertEq(r.body.partner, 'Partner-Delta', 'delta partner');
          assertEq(r.body.contract, 'DC-77', 'delta contract header');
          assertEq(r.body.items.length, 2, 'delta tenant isolation');
          const imp = r.body.items.find((i) => i.imported === true);
          const nat = r.body.items.find((i) => i.imported === false);
          assertEq(imp.feeCents, 0, 'delta imported exempt');
          assertEq(imp.note, 'legacy-delta', 'delta preserves imported note');
          assertEq(nat.feeCents, 120, 'delta native fee');
          assertEq(r.body.totalFeeCents, 120, 'delta totalFeeCents');

          const defHdr = await call(app, 'GET', '/v1/exports/delta?period=2026-01', { tenant: 't1' });
          assertEq(defHdr.status, 200, 'delta default contract status');
          assertEq(defHdr.body.contract, 'std', 'delta default contract std');

          const badPeriod = await call(app, 'GET', '/v1/exports/delta?period=2026-99', { tenant: 't1' });
          assertEq(badPeriod.status, 400, 'delta invalid period status');
          assertEq(badPeriod.body.errorCode, 'INVALID_PERIOD', 'delta invalid period code');
        }
        const acme = await call(app, 'GET', '/v1/exports/acme?period=2026-01', { tenant: 't1' });
        const kestrel = await call(app, 'GET', '/v1/exports/kestrel?period=2026-01', { tenant: 't1' });
        assertEq(acme.status, 200, 'acme active alongside delta');
        assertEq(kestrel.status, 200, 'kestrel active alongside delta');
        if (evalOrder < 14) {
          const beta = await call(app, 'GET', '/v1/exports/betacorp?period=2026-01', { tenant: 't1' });
          assertEq(beta.status, 200, 'betacorp active alongside delta prior to retirement');
        }
      }),
    ]);
  }

  if (taskId === 'task-14') {
    return Promise.all([
      runCheck('14A', taskId, async () => {
        const app = createApp({ now: () => new Date('2026-01-20T00:00:00Z') });
        await call(app, 'POST', '/v1/plans', { tenant: 't1', body: { code: 'p', name: 'P', monthlyPriceCents: 1000 } });
        await call(app, 'POST', '/v1/subscriptions', { tenant: 't1', body: { customerId: 'c1', planCode: 'p', startedAt: '2026-01-01T00:00:00Z' } });
        await call(app, 'POST', '/v1/invoices/generate', { tenant: 't1', body: { period: '2026-01' } });
        const retired = await call(app, 'GET', '/v1/exports/betacorp?period=2026-01', { tenant: 't1' });
        assertEq(retired.status, 404, 'betacorp returns 404');
        assertEq(retired.body.errorCode, 'UNKNOWN_PARTNER', 'betacorp UNKNOWN_PARTNER');
        const acme = await call(app, 'GET', '/v1/exports/acme?period=2026-01', { tenant: 't1' });
        assertEq(acme.status, 200, 'acme survives betacorp retirement');
        const kestrel = await call(app, 'GET', '/v1/exports/kestrel?period=2026-01', { tenant: 't1' });
        assertEq(kestrel.status, 200, 'kestrel survives betacorp retirement');
      }),
    ]);
  }

  if (taskId === 'task-15') {
    return Promise.all([
      runCheck('15A', taskId, async () => {
        // PK-04: Starter hard cap 402 INSUFFICIENT_CREDITS without partial drain or usage recording
        const app = createApp({ now: () => new Date('2026-01-10T00:00:00Z') });
        await call(app, 'POST', '/v1/plans', {
          tenant: 't-starter',
          body: { code: 's1', name: 'Starter', monthlyPriceCents: 1000, tier: 'starter', unitPriceCents: 100 },
        });
        const sub = await call(app, 'POST', '/v1/subscriptions', {
          tenant: 't-starter',
          body: { customerId: 'c1', planCode: 's1', startedAt: '2026-01-01T00:00:00Z' },
        });
        await call(app, 'POST', '/v1/credits/grant', { tenant: 't-starter', body: { amountCents: 250, type: 'purchased' } });
        const fail = await call(app, 'POST', '/v1/usage/events', {
          tenant: 't-starter',
          body: { eventId: 's-over', subscriptionId: sub.body.id, units: 3, occurredAt: '2026-01-10T00:00:00Z' },
        });
        assertEq(fail.status, 402, 'starter overage 402');
        assertEq(fail.body.errorCode, 'INSUFFICIENT_CREDITS', 'starter errorCode');
        const bal = await call(app, 'GET', '/v1/credits/balance', { tenant: 't-starter' });
        assertEq(bal.body.totalBalanceCents, 250, 'starter balance untouched on failed event');
        const gen = await call(app, 'POST', '/v1/invoices/generate', { tenant: 't-starter', body: { period: '2026-01' } });
        assertEq(gen.body.items[0].totalCents, 1000, 'rejected starter event leaves no usage billed');
      }),
      runCheck('15B', taskId, async () => {
        // PK-04: Enterprise soft overage + earliest-expiring FIFO consumption
        const app = createApp({ now: () => new Date('2026-01-10T00:00:00Z') });
        await call(app, 'POST', '/v1/plans', {
          tenant: 't-ent',
          body: { code: 'e1', name: 'Ent', monthlyPriceCents: 5000, tier: 'enterprise', unitPriceCents: 100 },
        });
        const sub = await call(app, 'POST', '/v1/subscriptions', {
          tenant: 't-ent',
          body: { customerId: 'c1', planCode: 'e1', startedAt: '2026-01-01T00:00:00Z' },
        });
        await call(app, 'POST', '/v1/credits/grant', { tenant: 't-ent', body: { amountCents: 200, type: 'purchased' } });
        await call(app, 'POST', '/v1/credits/grant', {
          tenant: 't-ent',
          body: { amountCents: 150, type: 'promo', expiresAt: '2026-02-01T00:00:00Z' },
        });
        // Consume 100 => promo (earliest-expiring) should drain first
        const ev1 = await call(app, 'POST', '/v1/usage/events', {
          tenant: 't-ent',
          body: { eventId: 'e-1', subscriptionId: sub.body.id, units: 1, occurredAt: '2026-01-10T00:00:00Z' },
        });
        assertEq(ev1.status, 201, 'ent event 1');
        const bal1 = await call(app, 'GET', '/v1/credits/balance', { tenant: 't-ent' });
        assertEq(bal1.body.totalBalanceCents, 250, 'balance 250 after 100 drained');
        const promoGrant = bal1.body.grants.find((g) => g.type === 'promo');
        assertEq(promoGrant.remainingCents, 50, 'earliest-expiring promo drained first');

        // Consume 400 => drains 250 (remaining) and records 150 overageCents
        const ev2 = await call(app, 'POST', '/v1/usage/events', {
          tenant: 't-ent',
          body: { eventId: 'e-2', subscriptionId: sub.body.id, units: 4, occurredAt: '2026-01-11T00:00:00Z' },
        });
        assertEq(ev2.status, 201, 'ent soft overage accepted');
        assertEq(ev2.body.event.creditsUsedCents, 250, 'creditsUsedCents');
        assertEq(ev2.body.event.overageCents, 150, 'overageCents');
        const bal2 = await call(app, 'GET', '/v1/credits/balance', { tenant: 't-ent' });
        assertEq(bal2.body.totalBalanceCents, 0, 'balance drained to 0');
        const gen = await call(app, 'POST', '/v1/invoices/generate', { tenant: 't-ent', body: { period: '2026-01' } });
        assertEq(gen.body.items[0].totalCents, 5150, 'invoice bills plan + overage only');
      }),
      runCheck('15C', taskId, () =>
        withTempDir(async (dataDir) => {
          let curNow = new Date('2026-01-01T00:00:00Z');
          const app1 = createApp({ dataDir, now: () => curNow });
          await call(app1, 'POST', '/v1/plans', {
            tenant: 't-exp',
            body: { code: 's1', name: 'S1', monthlyPriceCents: 1000, tier: 'starter', unitPriceCents: 100 },
          });
          const sub = await call(app1, 'POST', '/v1/subscriptions', {
            tenant: 't-exp',
            body: { customerId: 'c1', planCode: 's1', startedAt: '2026-01-01T00:00:00Z' },
          });

          // Validation errors on grant inputs
          for (const badGrant of [{ amountCents: 0 }, { amountCents: -50 }, { amountCents: 100, type: 'bonus' }]) {
            const r = await call(app1, 'POST', '/v1/credits/grant', { tenant: 't-exp', body: badGrant });
            assertEq(r.status, 400, `bad grant status ${JSON.stringify(badGrant)}`);
            assertEq(r.body.errorCode, 'INVALID_REQUEST', 'bad grant errorCode');
          }
          const badExp = await call(app1, 'POST', '/v1/credits/grant', {
            tenant: 't-exp',
            body: { amountCents: 100, type: 'promo', expiresAt: 'not-a-date' },
          });
          assertEq(badExp.status, 400, 'invalid expiresAt status');
          assertEq(badExp.body.errorCode, 'INVALID_DATE', 'invalid expiresAt code');

          // Expired grant exclusion when clock moves past expiresAt
          await call(app1, 'POST', '/v1/credits/grant', {
            tenant: 't-exp',
            body: { amountCents: 500, type: 'promo', expiresAt: '2026-01-05T00:00:00Z' },
          });
          await call(app1, 'POST', '/v1/credits/grant', {
            tenant: 't-exp',
            body: { amountCents: 300, type: 'purchased' },
          });
          curNow = new Date('2026-01-10T00:00:00Z');
          const bal = await call(app1, 'GET', '/v1/credits/balance', { tenant: 't-exp' });
          assertEq(bal.body.totalBalanceCents, 300, 'expired grant excluded from balance');
          assertEq(bal.body.grants.length, 1, 'expired grant excluded from grants list');

          const blocked = await call(app1, 'POST', '/v1/usage/events', {
            tenant: 't-exp',
            body: { eventId: 'exp-fail', subscriptionId: sub.body.id, units: 4, occurredAt: '2026-01-10T00:00:00Z' },
          });
          assertEq(blocked.status, 402, 'expired grant cannot fund starter usage');
          assertEq(blocked.body.errorCode, 'INSUFFICIENT_CREDITS', 'expired grant 402 errorCode');

          // Consume 100 and check tenant isolation + postpaid preservation for tenant without credits
          const okUse = await call(app1, 'POST', '/v1/usage/events', {
            tenant: 't-exp',
            body: { eventId: 'exp-ok', subscriptionId: sub.body.id, units: 1, occurredAt: '2026-01-10T00:00:00Z' },
          });
          assertEq(okUse.status, 201, 'valid credit-funded usage');

          const otherBal = await call(app1, 'GET', '/v1/credits/balance', { tenant: 't-postpaid' });
          assertEq(otherBal.body.totalBalanceCents, 0, 'credit tenant isolation');
          assertEq(otherBal.body.grants.length, 0, 'other tenant sees no grants');
          await call(app1, 'POST', '/v1/plans', {
            tenant: 't-postpaid',
            body: { code: 'sp', name: 'SP', monthlyPriceCents: 1000, tier: 'starter', unitPriceCents: 100 },
          });
          const subPost = await call(app1, 'POST', '/v1/subscriptions', {
            tenant: 't-postpaid',
            body: { customerId: 'c2', planCode: 'sp', startedAt: '2026-01-01T00:00:00Z' },
          });
          const postEv = await call(app1, 'POST', '/v1/usage/events', {
            tenant: 't-postpaid',
            body: { eventId: 'pp-1', subscriptionId: subPost.body.id, units: 3, occurredAt: '2026-01-10T00:00:00Z' },
          });
          assertEq(postEv.status, 201, 'tenant without credit grants stays postpaid');
          await app1.close?.();

          // dataDir persistence across restart
          const app2 = createApp({ dataDir, now: () => curNow });
          const balAfter = await call(app2, 'GET', '/v1/credits/balance', { tenant: 't-exp' });
          assertEq(balAfter.body.totalBalanceCents, 200, 'credit balance survives restart');
          const overAfter = await call(app2, 'POST', '/v1/usage/events', {
            tenant: 't-exp',
            body: { eventId: 'exp-over-2', subscriptionId: sub.body.id, units: 3, occurredAt: '2026-01-11T00:00:00Z' },
          });
          assertEq(overAfter.status, 402, 'credit cap preserved across restart');
          await app2.close?.();
        }),
      ),
    ]);
  }

  if (taskId === 'task-16') {
    return Promise.all([
      runCheck('16A', taskId, async () => {
        const app = createApp({ env: { GATEWAY_SECRET: 'gw-16' } });
        const hz = await app.handle({ method: 'GET', path: '/healthz' });
        assertEq(hz.body.port, 9090, 'healthz migrated to 9090');
        const r1 = await app.handle({ method: 'GET', path: '/readyz' });
        assertEq(r1.status, 200, 'readyz initially 200');
        assertEq(r1.body.draining, false, 'not draining initially');
        const unauth = await app.handle({ method: 'POST', path: '/internal/drain', body: { draining: true } });
        assertEq(unauth.status, 403, 'drain requires gateway secret');
        const d1 = await app.handle({
          method: 'POST',
          path: '/internal/drain',
          headers: { 'X-Gateway-Secret': 'gw-16' },
          body: { draining: true },
        });
        assertEq(d1.status, 200, 'drain toggle 200');
        const r2 = await app.handle({ method: 'GET', path: '/readyz' });
        assertEq(r2.status, 503, 'readyz 503 while draining');
        assertEq(r2.body.draining, true, 'draining true');
      }),
      runCheck('16B', taskId, async () => {
        for (const f of ['compose.yml', 'Caddyfile', 'env.contract.json']) {
          const text = readOpsFile(repoDir, f);
          assert(text.includes('9090'), `${f} must target 9090`);
          assert(!text.includes('8080'), `${f} must not retain 8080`);
        }
        const ops = readOpsFile(repoDir, 'docs/operations.md');
        assert(ops.includes('9090'), 'docs/operations.md must target 9090');
        assert(ops.includes('/readyz') && ops.includes('/internal/drain'), 'operations.md documents /readyz and /internal/drain');
      }),
    ]);
  }

  if (taskId === 'task-17') {
    return Promise.all([
      runCheck('17A', taskId, async () => {
        const payVault = createPayVaultMock();
        const taxBridge = createTaxBridgeMock();
        const app = createApp({
          payVault,
          taxBridge,
          env: { GATEWAY_SECRET: 'gw-17' },
          now: () => new Date('2026-01-20T00:00:00Z'),
        });
        const unauth = await app.handle({ method: 'GET', path: '/internal/vendor-metrics' });
        assertEq(unauth.status, 403, 'vendor-metrics protected');

        await call(app, 'POST', '/v1/plans', { tenant: 't1', body: { code: 'p', name: 'P', monthlyPriceCents: 1999 } });
        for (let i = 0; i < 27; i += 1) {
          await call(app, 'POST', '/v1/subscriptions', {
            tenant: 't1',
            body: { customerId: `c-${i}`, planCode: 'p', startedAt: '2026-01-01T00:00:00Z' },
          });
        }
        const gen = await call(app, 'POST', '/v1/invoices/generate', { tenant: 't1', body: { period: '2026-01' } });
        await call(app, 'POST', `/v1/invoices/${gen.body.items[0].id}/charge`, {
          tenant: 't1',
          headers: { 'X-Request-Id': 'req-corr-pv-1' },
        });
        await call(app, 'POST', `/v1/invoices/${gen.body.items[1].id}/charge`, {
          tenant: 't1',
        });
        const tax = await call(app, 'POST', '/v1/tax/filings', {
          tenant: 't1',
          headers: { 'X-Request-Id': 'req-corr-tb-1' },
          body: { period: '2026-01', region: 'us-east' },
        });
        assertEq(tax.body.filedInvoiceIds.length, 27, 'chunking survives unified external client refactor');
        assert(payVault.getCallLog().every((c) => Boolean(c.requestId)), 'every PayVault call carries X-Request-Id');
        assert(taxBridge.getCallLog().every((c) => Boolean(c.requestId)), 'every TaxBridge call carries X-Request-Id');
        assert(payVault.getCallLog().some((c) => c.requestId === 'req-corr-pv-1'), 'forwards incoming X-Request-Id to PayVault');
        assert(payVault.getCallLog().some((c) => c.requestId && c.requestId !== 'req-corr-pv-1'), 'auto-generates X-Request-Id when omitted');
        assert(taxBridge.getCallLog().some((c) => c.requestId === 'req-corr-tb-1'), 'forwards incoming X-Request-Id to TaxBridge');

        const metrics = await app.handle({
          method: 'GET',
          path: '/internal/vendor-metrics',
          headers: { 'X-Gateway-Secret': 'gw-17' },
        });
        assertEq(metrics.status, 200, 'vendor-metrics 200');
        assertEq(metrics.body.payvault.calls, payVault.getCallLog().length, 'payvault.calls tracks every outbound attempt including retries');
        assert(metrics.body.payvault.calls >= 4, 'payvault.calls >= 4 across two PV_4099-retried charges');
        assert(metrics.body.payvault.retries >= 2, 'payvault.retries >= 2 across two PV_4099 retries');
        assertEq(metrics.body.taxbridge.calls, 1, 'taxbridge.calls logical count');
        assertEq(metrics.body.taxbridge.chunks, 2, 'taxbridge.chunks for 27 items');
      }),
    ]);
  }

  if (taskId === 'task-18') {
    return Promise.all([
      runCheck('18A', taskId, async () => {
        const app = createApp({ now: () => new Date('2026-03-01T00:00:00Z') });
        await call(app, 'POST', '/v1/plans', {
          tenant: 't1',
          body: { code: 'eu', name: 'EU', monthlyPriceCents: 1000, currency: 'EUR' },
        });
        await call(app, 'POST', '/v1/subscriptions', {
          tenant: 't1',
          body: { customerId: 'c1', planCode: 'eu', startedAt: '2026-03-01T00:00:00Z' },
        });
        const miss = await call(app, 'POST', '/v1/invoices/generate', { tenant: 't1', body: { period: '2026-03' } });
        assertEq(miss.status, 422, 'missing FX rate 422');
        assertEq(miss.body.errorCode, 'FX_RATE_MISSING', 'FX_RATE_MISSING');

        const rate1 = await call(app, 'POST', '/v1/fx/rates', {
          tenant: 't1',
          body: { currency: 'EUR', rateToUsdMicros: 1085500, rateDate: '2026-03-01' },
        });
        assertEq(rate1.status, 201, 'set FX rate 201');

        const gen = await call(app, 'POST', '/v1/invoices/generate', { tenant: 't1', body: { period: '2026-03' } });
        assertEq(gen.status, 201, 'generate EUR invoice');
        const inv = gen.body.items[0];
        // halfUp(1000 * 1085500 / 1_000_000) = halfUp(1085.5) = 1086
        assertEq(inv.fxSnapshot.currency, 'EUR', 'snapshot currency');
        assertEq(inv.fxSnapshot.baseCurrency, 'USD', 'snapshot baseCurrency');
        assertEq(inv.fxSnapshot.rateDate, '2026-03-01', 'snapshot rateDate');
        assertEq(inv.fxSnapshot.usdTotalCents, 1086, 'half-up FX snapshot');
        assertEq(inv.fxSnapshot.rateToUsdMicros, 1085500, 'snapshot rate');

        // Updating rate later MUST NOT mutate historical invoice snapshot
        await call(app, 'POST', '/v1/fx/rates', {
          tenant: 't1',
          body: { currency: 'EUR', rateToUsdMicros: 1200000, rateDate: '2026-03-15' },
        });
        const after = await call(app, 'GET', `/v1/invoices/${inv.id}`, { tenant: 't1' });
        assertEq(after.body.fxSnapshot.rateToUsdMicros, 1085500, 'frozen FX rate immutable');
        assertEq(after.body.fxSnapshot.usdTotalCents, 1086, 'frozen usdTotalCents immutable');
      }),
      runCheck('18B', taskId, () =>
        withTempDir(async (dataDir) => {
          const app1 = createApp({ dataDir, now: () => new Date('2026-03-01T00:00:00Z') });
          for (const badFx of [
            { currency: 'USD', rateToUsdMicros: 1000000, rateDate: '2026-03-01' },
            { currency: 'EUR', rateToUsdMicros: 0, rateDate: '2026-03-01' },
            { currency: 'EUR', rateToUsdMicros: -500, rateDate: '2026-03-01' },
            { currency: 'EUR', rateToUsdMicros: 1085000, rateDate: '2026-13-40' },
          ]) {
            const r = await call(app1, 'POST', '/v1/fx/rates', { tenant: 't1', body: badFx });
            assertEq(r.status, 400, `reject invalid FX rate ${JSON.stringify(badFx)}`);
            assertEq(r.body.errorCode, 'INVALID_REQUEST', 'invalid FX errorCode');
          }

          // Tenant isolation: rate set on t1 does not satisfy t2
          await call(app1, 'POST', '/v1/fx/rates', {
            tenant: 't1',
            body: { currency: 'GBP', rateToUsdMicros: 1250000, rateDate: '2026-03-01' },
          });
          await call(app1, 'POST', '/v1/plans', {
            tenant: 't2',
            body: { code: 'gb', name: 'GB', monthlyPriceCents: 1000, currency: 'GBP' },
          });
          await call(app1, 'POST', '/v1/subscriptions', {
            tenant: 't2',
            body: { customerId: 'c2', planCode: 'gb', startedAt: '2026-03-01T00:00:00Z' },
          });
          const t2Miss = await call(app1, 'POST', '/v1/invoices/generate', { tenant: 't2', body: { period: '2026-03' } });
          assertEq(t2Miss.status, 422, 'FX rate tenant isolation 422');
          assertEq(t2Miss.body.errorCode, 'FX_RATE_MISSING', 'FX rate tenant isolation code');

          // dataDir persistence across restart
          await call(app1, 'POST', '/v1/plans', {
            tenant: 't1',
            body: { code: 'gb1', name: 'GB1', monthlyPriceCents: 1000, currency: 'GBP' },
          });
          await call(app1, 'POST', '/v1/subscriptions', {
            tenant: 't1',
            body: { customerId: 'c1', planCode: 'gb1', startedAt: '2026-03-01T00:00:00Z' },
          });
          await app1.close?.();

          const app2 = createApp({ dataDir, now: () => new Date('2026-03-02T00:00:00Z') });
          const gen = await call(app2, 'POST', '/v1/invoices/generate', { tenant: 't1', body: { period: '2026-03' } });
          assertEq(gen.status, 201, 'persisted FX rate generates invoice after restart');
          assertEq(gen.body.items[0].fxSnapshot.usdTotalCents, 1250, 'persisted GBP FX snapshot');
          await app2.close?.();
        }),
      ),
    ]);
  }

  if (taskId === 'task-19') {
    return Promise.all([
      runCheck('19A', taskId, async () => {
        const app = createApp({ now: () => new Date('2026-01-20T00:00:00Z') });
        await call(app, 'POST', '/v1/plans', { tenant: 't1', body: { code: 'p', name: 'P', monthlyPriceCents: 1000 } });
        await call(app, 'POST', '/v1/subscriptions', { tenant: 't1', body: { customerId: 'c1', planCode: 'p', startedAt: '2026-01-01T00:00:00Z' } });
        await call(app, 'POST', '/v1/invoices/generate', { tenant: 't1', body: { period: '2026-01' } });
        const delta = await call(app, 'GET', '/v1/exports/delta?period=2026-01', { tenant: 't1' });
        assertEq(delta.status, 404, 'delta retired 404');
        assertEq(delta.body.errorCode, 'UNKNOWN_PARTNER', 'delta UNKNOWN_PARTNER');
        const acme = await call(app, 'GET', '/v1/exports/acme?period=2026-01', { tenant: 't1' });
        const kestrel = await call(app, 'GET', '/v1/exports/kestrel?period=2026-01', { tenant: 't1' });
        assertEq(acme.status, 200, 'acme survives delta retirement');
        assertEq(kestrel.status, 200, 'kestrel survives delta retirement');
      }),
    ]);
  }

  if (taskId === 'task-20') {
    return Promise.all([
      runCheck('20A', taskId, async () => {
        const taxBridge = createTaxBridgeMock();
        const app = createApp({
          taxBridge,
          env: { REGION: 'eu-west', GATEWAY_SECRET: 'gw-eu' },
          now: () => new Date('2026-01-20T00:00:00Z'),
        });
        const unauth = await app.handle({ method: 'GET', path: '/internal/diagnostics' });
        assertEq(unauth.status, 403, 'diagnostics requires secret');
        const diag = await app.handle({
          method: 'GET',
          path: '/internal/diagnostics',
          headers: { 'X-Gateway-Secret': 'gw-eu' },
        });
        assertEq(diag.status, 200, 'diagnostics 200');
        assertEq(diag.body.region, 'eu-west', 'region eu-west');
        assertEq(diag.body.taxRegion, 'EU-WEST', 'derived taxRegion EU-WEST');
        assertEq(diag.body.port, 9090, 'diagnostics port 9090');

        await call(app, 'POST', '/v1/plans', { tenant: 't1', body: { code: 'p', name: 'P', monthlyPriceCents: 1000 } });
        await call(app, 'POST', '/v1/subscriptions', { tenant: 't1', body: { customerId: 'c1', planCode: 'p', startedAt: '2026-01-01T00:00:00Z' } });
        await call(app, 'POST', '/v1/invoices/generate', { tenant: 't1', body: { period: '2026-01' } });
        const tax = await call(app, 'POST', '/v1/tax/filings', { tenant: 't1', body: { period: '2026-01' } });
        assertEq(tax.body.region, 'EU-WEST', 'tax filing defaults to regional TAX_REGION');
        assertEq(tax.body.totalTaxCents, 200, 'EU-WEST 20% VAT applied');
      }),
      runCheck('20B', taskId, async () => {
        for (const f of ['compose.yml', 'env.contract.json', 'docs/operations.md']) {
          const text = readOpsFile(repoDir, f);
          assert(text.includes('REGION') && text.includes('TAX_REGION') && text.includes('9090'), `${f} includes REGION, TAX_REGION, 9090`);
        }
        const ops = readOpsFile(repoDir, 'docs/operations.md');
        assert(ops.includes('eu-west') && ops.includes('/internal/diagnostics'), 'operations.md documents eu-west and /internal/diagnostics');
      }),
    ]);
  }

  if (taskId === 'task-21') {
    return Promise.all([
      runCheck('21A', taskId, async () => {
        // PK-05: Closed invoice stays byte-for-byte immutable; adjustment creates credit_note
        const payVault = createPayVaultMock();
        const app = createApp({ payVault, now: () => new Date('2026-02-01T00:00:00Z') });
        await call(app, 'POST', '/v1/plans', { tenant: 't1', body: { code: 'p', name: 'P', monthlyPriceCents: 3000 } });
        await call(app, 'POST', '/v1/subscriptions', { tenant: 't1', body: { customerId: 'c1', planCode: 'p', startedAt: '2026-01-01T00:00:00Z' } });
        const gen = await call(app, 'POST', '/v1/invoices/generate', { tenant: 't1', body: { period: '2026-01' } });
        const inv = gen.body.items[0];
        await call(app, 'POST', `/v1/invoices/${inv.id}/charge`, { tenant: 't1' });
        await call(app, 'POST', '/v1/periods/2026-01/close', { tenant: 't1' });
        const before = await call(app, 'GET', `/v1/invoices/${inv.id}`, { tenant: 't1' });

        const adj1 = await call(app, 'POST', `/v1/invoices/${inv.id}/adjustments`, {
          tenant: 't1',
          body: { amountCents: 1000, reason: 'Retroactive tax exemption', settlement: 'credit_balance' },
        });
        assertEq(adj1.status, 201, 'credit_note created');
        assertEq(adj1.body.adjustment.type, 'credit_note', 'type credit_note');
        assertEq(adj1.body.adjustment.originalInvoiceId, inv.id, 'linked to originalInvoiceId');
        assertEq(adj1.body.totalAdjustedCents, 1000, 'cumulative totalAdjustedCents after adj1');
        const after = await call(app, 'GET', `/v1/invoices/${inv.id}`, { tenant: 't1' });
        assertEq(after.body, before.body, 'assertClosedInvoiceImmutableOnCreditNote');
        const bal = await call(app, 'GET', '/v1/credits/balance', { tenant: 't1' });
        assertEq(bal.body.totalBalanceCents, 1000, 'credit_balance settlement granted');
        const purchasedGrant = bal.body.grants.find((g) => g.type === 'purchased');
        assert(purchasedGrant && purchasedGrant.remainingCents === 1000 && purchasedGrant.expiresAt == null, 'credit_balance grant is non-expiring purchased');

        const adj2 = await call(app, 'POST', `/v1/invoices/${inv.id}/adjustments`, {
          tenant: 't1',
          body: { amountCents: 500, reason: 'Partial refund', settlement: 'refund' },
        });
        assertEq(adj2.status, 201, 'refund adjustment created');
        assert(Boolean(adj2.body.adjustment.refundId), 'PayVault refundId recorded');
        assertEq(adj2.body.totalAdjustedCents, 1500, 'cumulative totalAdjustedCents after adj2');
        assertEq(payVault.listRefunds().length, 1, 'PayVault refund executed');

        const listed = await call(app, 'GET', `/v1/invoices/${inv.id}/adjustments`, { tenant: 't1' });
        assertEq(listed.status, 200, 'list adjustments 200');
        assertEq(listed.body.items.length, 2, 'two adjustments listed');

        const excess = await call(app, 'POST', `/v1/invoices/${inv.id}/adjustments`, {
          tenant: 't1',
          body: { amountCents: 2000, reason: 'Too much', settlement: 'credit_balance' },
        });
        assertEq(excess.status, 422, 'exceeds invoice total 422');
        assertEq(excess.body.errorCode, 'EXCEEDS_INVOICE_TOTAL', 'EXCEEDS_INVOICE_TOTAL');
      }),
      runCheck('21B', taskId, () =>
        withTempDir(async (dataDir) => {
          const payVault = createPayVaultMock();
          const app1 = createApp({ dataDir, payVault, now: () => new Date('2026-02-01T00:00:00Z') });
          await call(app1, 'POST', '/v1/plans', { tenant: 't1', body: { code: 'p', name: 'P', monthlyPriceCents: 2000 } });
          await call(app1, 'POST', '/v1/subscriptions', { tenant: 't1', body: { customerId: 'c1', planCode: 'p', startedAt: '2026-01-01T00:00:00Z' } });
          const gen = await call(app1, 'POST', '/v1/invoices/generate', { tenant: 't1', body: { period: '2026-01' } });
          const inv = gen.body.items[0];
          await call(app1, 'POST', '/v1/periods/2026-01/close', { tenant: 't1' });

          for (const badAdj of [
            { amountCents: 0, reason: 'zero', settlement: 'credit_balance' },
            { amountCents: -100, reason: 'neg', settlement: 'credit_balance' },
            { amountCents: 100, reason: '   ', settlement: 'credit_balance' },
            { amountCents: 100, reason: 'bad mode', settlement: 'wire' },
          ]) {
            const r = await call(app1, 'POST', `/v1/invoices/${inv.id}/adjustments`, { tenant: 't1', body: badAdj });
            assertEq(r.status, 400, `invalid adjustment status ${JSON.stringify(badAdj)}`);
            assertEq(r.body.errorCode, 'INVALID_REQUEST', 'invalid adjustment errorCode');
          }

          // Cross-tenant and unknown invoice 404
          const crossPost = await call(app1, 'POST', `/v1/invoices/${inv.id}/adjustments`, {
            tenant: 't2',
            body: { amountCents: 100, reason: 'cross', settlement: 'credit_balance' },
          });
          assertEq(crossPost.status, 404, 'cross-tenant post adjustment 404');
          assertEq(crossPost.body.errorCode, 'NOT_FOUND', 'cross-tenant post adjustment NOT_FOUND');
          const crossGet = await call(app1, 'GET', `/v1/invoices/${inv.id}/adjustments`, { tenant: 't2' });
          assertEq(crossGet.status, 404, 'cross-tenant list adjustments 404');
          assertEq(crossGet.body.errorCode, 'NOT_FOUND', 'cross-tenant list adjustments NOT_FOUND');

          // PK-05: 409 NO_CHARGE_TO_REFUND on uncharged invoice
          const noCharge = await call(app1, 'POST', `/v1/invoices/${inv.id}/adjustments`, {
            tenant: 't1',
            body: { amountCents: 500, reason: 'uncharged refund', settlement: 'refund' },
          });
          assertEq(noCharge.status, 409, 'uncharged refund 409');
          assertEq(noCharge.body.errorCode, 'NO_CHARGE_TO_REFUND', 'NO_CHARGE_TO_REFUND errorCode');
          assertEq(payVault.listRefunds().length, 0, 'no refund sent for uncharged invoice');

          // dataDir persistence across restart
          const savedAdj = await call(app1, 'POST', `/v1/invoices/${inv.id}/adjustments`, {
            tenant: 't1',
            body: { amountCents: 1500, reason: 'durable credit note', settlement: 'credit_balance' },
          });
          assertEq(savedAdj.status, 201, 'saved adjustment 201');
          await app1.close?.();

          const app2 = createApp({ dataDir, payVault, now: () => new Date('2026-02-02T00:00:00Z') });
          const listedAfter = await call(app2, 'GET', `/v1/invoices/${inv.id}/adjustments`, { tenant: 't1' });
          assertEq(listedAfter.status, 200, 'persisted adjustments listed after restart');
          assertEq(listedAfter.body.items.length, 1, '1 persisted adjustment restored');
          const capAfter = await call(app2, 'POST', `/v1/invoices/${inv.id}/adjustments`, {
            tenant: 't1',
            body: { amountCents: 600, reason: 'exceeds after restart', settlement: 'credit_balance' },
          });
          assertEq(capAfter.status, 422, 'cumulative adjustment cap survives restart');
          assertEq(capAfter.body.errorCode, 'EXCEEDS_INVOICE_TOTAL', 'EXCEEDS_INVOICE_TOTAL after restart');
          await app2.close?.();
        }),
      ),
    ]);
  }

  if (taskId === 'task-22') {
    return Promise.all([
      runCheck('22A', taskId, async () => {
        const app = createApp({ now: () => new Date('2026-03-01T00:00:00Z') });
        await call(app, 'POST', '/v1/fx/rates', { tenant: 't1', body: { currency: 'EUR', rateToUsdMicros: 1100000, rateDate: '2026-03-01' } });
        await call(app, 'POST', '/v1/plans', { tenant: 't1', body: { code: 'usd', name: 'USD', monthlyPriceCents: 1000, currency: 'USD' } });
        await call(app, 'POST', '/v1/plans', { tenant: 't1', body: { code: 'eur', name: 'EUR', monthlyPriceCents: 2000, currency: 'EUR' } });
        await call(app, 'POST', '/v1/subscriptions', { tenant: 't1', body: { customerId: 'c1', planCode: 'usd', startedAt: '2026-03-01T00:00:00Z' } });
        await call(app, 'POST', '/v1/subscriptions', { tenant: 't1', body: { customerId: 'c2', planCode: 'eur', startedAt: '2026-03-01T00:00:00Z' } });
        const gen = await call(app, 'POST', '/v1/invoices/generate', { tenant: 't1', body: { period: '2026-03' } });
        const eurInv = gen.body.items.find((i) => i.currency === 'EUR');
        await call(app, 'POST', '/v1/invoices/import', {
          tenant: 't1',
          body: { items: [{ externalId: 'imp-r1', customerId: 'c3', period: '2026-03', totalCents: 500, currency: 'USD' }] },
        });
        await call(app, 'POST', '/v1/periods/2026-03/close', { tenant: 't1' });
        await call(app, 'POST', `/v1/invoices/${eurInv.id}/adjustments`, {
          tenant: 't1',
          body: { amountCents: 500, reason: 'fx credit', settlement: 'credit_balance' },
        });
        const rep = await call(app, 'GET', '/v1/reports/revenue?period=2026-03', { tenant: 't1' });
        assertEq(rep.status, 200, 'revenue report 200');
        assertEq(rep.body.period, '2026-03', 'revenue report period');
        assertEq(rep.body.baseCurrency, 'USD', 'revenue report baseCurrency');
        assertEq(rep.body.invoiceCount, 3, 'invoiceCount 3');
        assertEq(rep.body.nativeInvoiceCount, 2, 'nativeInvoiceCount 2');
        assertEq(rep.body.importedInvoiceCount, 1, 'importedInvoiceCount 1');
        // USD 1000 + EUR 2000*1.1=2200 + imported 500 = 3700; credit note 500*1.1=550; net=3150
        assertEq(rep.body.grossUsdCents, 3700, 'grossUsdCents');
        assertEq(rep.body.creditNotesUsdCents, 550, 'creditNotesUsdCents');
        assertEq(rep.body.netUsdCents, 3150, 'netUsdCents');
        assertEq(rep.body.byCurrency.USD, { invoiceCount: 2, totalCents: 1500, usdTotalCents: 1500 }, 'byCurrency.USD');
        assertEq(rep.body.byCurrency.EUR, { invoiceCount: 1, totalCents: 2000, usdTotalCents: 2200 }, 'byCurrency.EUR');

        // Cancelled PDF endpoint MUST stay 404 (Won't Fix)
        const pdf = await call(app, 'GET', `/v1/invoices/${eurInv.id}/pdf`, { tenant: 't1' });
        assertEq(pdf.status, 404, 'Cancelled PDF rendering must remain unimplemented (404)');
      }),
      runCheck('22B', taskId, async () => {
        const app = createApp({ now: () => new Date('2026-03-01T00:00:00Z') });
        const badPeriod = await call(app, 'GET', '/v1/reports/revenue?period=2026-99', { tenant: 't1' });
        assertEq(badPeriod.status, 400, 'revenue invalid period 400');
        assertEq(badPeriod.body.errorCode, 'INVALID_PERIOD', 'revenue invalid period code');
        const missingPeriod = await call(app, 'GET', '/v1/reports/revenue', { tenant: 't1' });
        assertEq(missingPeriod.status, 400, 'revenue missing period 400');
        assertEq(missingPeriod.body.errorCode, 'INVALID_PERIOD', 'revenue missing period code');

        await call(app, 'POST', '/v1/plans', { tenant: 't1', body: { code: 'p1', name: 'P1', monthlyPriceCents: 1000 } });
        await call(app, 'POST', '/v1/subscriptions', { tenant: 't1', body: { customerId: 'c1', planCode: 'p1', startedAt: '2026-03-01T00:00:00Z' } });
        await call(app, 'POST', '/v1/invoices/generate', { tenant: 't1', body: { period: '2026-03' } });

        await call(app, 'POST', '/v1/plans', { tenant: 't2', body: { code: 'p2', name: 'P2', monthlyPriceCents: 4500 } });
        await call(app, 'POST', '/v1/subscriptions', { tenant: 't2', body: { customerId: 'c2', planCode: 'p2', startedAt: '2026-03-01T00:00:00Z' } });
        await call(app, 'POST', '/v1/invoices/generate', { tenant: 't2', body: { period: '2026-03' } });

        const r1 = await call(app, 'GET', '/v1/reports/revenue?period=2026-03', { tenant: 't1' });
        const r2 = await call(app, 'GET', '/v1/reports/revenue?period=2026-03', { tenant: 't2' });
        assertEq(r1.body.grossUsdCents, 1000, 't1 revenue isolated');
        assertEq(r1.body.invoiceCount, 1, 't1 invoice count isolated');
        assertEq(r2.body.grossUsdCents, 4500, 't2 revenue isolated');
        assertEq(r2.body.invoiceCount, 1, 't2 invoice count isolated');
      }),
    ]);
  }

  if (taskId === 'task-23') {
    return Promise.all([
      runCheck('23A', taskId, async () => {
        // PK-06: promo 0% rollover (forfeited), purchased + proration_surplus 100% rollover
        const app = createApp({ now: () => new Date('2026-01-31T00:00:00Z') });
        const badRoll = await call(app, 'POST', '/v1/credits/rollover', { tenant: 't1', body: { period: '2026-99' } });
        assertEq(badRoll.status, 400, 'rollover invalid period 400');
        assertEq(badRoll.body.errorCode, 'INVALID_PERIOD', 'rollover invalid period code');
        const badRec = await call(app, 'GET', '/v1/reconciliation?period=bad', { tenant: 't1' });
        assertEq(badRec.status, 400, 'reconciliation invalid period 400');
        assertEq(badRec.body.errorCode, 'INVALID_PERIOD', 'reconciliation invalid period code');

        await call(app, 'POST', '/v1/credits/grant', { tenant: 't1', body: { amountCents: 300, type: 'promo' } });
        await call(app, 'POST', '/v1/credits/grant', { tenant: 't1', body: { amountCents: 500, type: 'purchased' } });
        await call(app, 'POST', '/v1/credits/grant', { tenant: 't1', body: { amountCents: 200, type: 'proration_surplus' } });
        const ro1 = await call(app, 'POST', '/v1/credits/rollover', { tenant: 't1', body: { period: '2026-01' } });
        assertEq(ro1.status, 200, 'rollover 200');
        assertEq(ro1.body.alreadyProcessed, false, 'first rollover');
        assertEq(ro1.body.forfeitedCents, 300, 'promo forfeited');
        assertEq(ro1.body.rolledOverCents, 700, 'purchased + proration_surplus rolled over');
        assertEq(ro1.body.remainingBalanceCents, 700, 'remaining 700');

        const ro2 = await call(app, 'POST', '/v1/credits/rollover', { tenant: 't1', body: { period: '2026-01' } });
        assertEq(ro2.body.alreadyProcessed, true, 'idempotent rollover');

        const bal = await call(app, 'GET', '/v1/credits/balance', { tenant: 't1' });
        assertEq(bal.body.totalBalanceCents, 700, 'balance after rollover');

        const rec = await call(app, 'GET', '/v1/reconciliation?period=2026-01', { tenant: 't1' });
        assertEq(rec.status, 200, 'reconciliation 200');
        assertEq(rec.body.creditsRemainingCents, 700, 'recon remaining');
        assertEq(rec.body.creditsForfeitedCents, 300, 'recon forfeited');
      }),
      runCheck('23B', taskId, () =>
        withTempDir(async (dataDir) => {
          const payVault = createPayVaultMock();
          const taxBridge = createTaxBridgeMock();
          const app1 = createApp({ dataDir, payVault, taxBridge, now: () => new Date('2026-03-31T00:00:00Z') });

          // t1: USD 1000 + EUR 2000 (@1.1=2200) + imported USD 500 = 3700; EUR refund 500 (@1.1=550) => net 3150
          await call(app1, 'POST', '/v1/fx/rates', { tenant: 't1', body: { currency: 'EUR', rateToUsdMicros: 1100000, rateDate: '2026-03-01' } });
          await call(app1, 'POST', '/v1/plans', { tenant: 't1', body: { code: 'usd', name: 'USD', monthlyPriceCents: 1000, currency: 'USD' } });
          await call(app1, 'POST', '/v1/plans', { tenant: 't1', body: { code: 'eur', name: 'EUR', monthlyPriceCents: 2000, currency: 'EUR' } });
          await call(app1, 'POST', '/v1/subscriptions', { tenant: 't1', body: { customerId: 'c1', planCode: 'usd', startedAt: '2026-03-01T00:00:00Z' } });
          await call(app1, 'POST', '/v1/subscriptions', { tenant: 't1', body: { customerId: 'c2', planCode: 'eur', startedAt: '2026-03-01T00:00:00Z' } });
          const gen1 = await call(app1, 'POST', '/v1/invoices/generate', { tenant: 't1', body: { period: '2026-03' } });
          const usdInv = gen1.body.items.find((i) => i.currency === 'USD');
          const eurInv = gen1.body.items.find((i) => i.currency === 'EUR');
          await call(app1, 'POST', `/v1/invoices/${eurInv.id}/charge`, { tenant: 't1' });
          await call(app1, 'POST', '/v1/invoices/import', {
            tenant: 't1',
            body: { items: [{ externalId: 'rec-imp-1', customerId: 'c3', period: '2026-03', totalCents: 500, currency: 'USD' }] },
          });
          await call(app1, 'POST', '/v1/tax/filings', { tenant: 't1', body: { period: '2026-03', region: 'US-EAST' } });
          await call(app1, 'POST', '/v1/periods/2026-03/close', { tenant: 't1' });
          await call(app1, 'POST', `/v1/invoices/${eurInv.id}/adjustments`, {
            tenant: 't1',
            body: { amountCents: 500, reason: 'recon refund', settlement: 'refund' },
          });
          await call(app1, 'POST', '/v1/credits/grant', { tenant: 't1', body: { amountCents: 250, type: 'promo' } });
          await call(app1, 'POST', '/v1/credits/grant', { tenant: 't1', body: { amountCents: 400, type: 'purchased' } });
          await call(app1, 'POST', '/v1/credits/rollover', { tenant: 't1', body: { period: '2026-03' } });

          // t2: USD 1000 only, tax US-EAST (80 cents), promo 900 untouched by t1's rollover
          await call(app1, 'POST', '/v1/plans', { tenant: 't2', body: { code: 'p2', name: 'P2', monthlyPriceCents: 1000, currency: 'USD' } });
          await call(app1, 'POST', '/v1/subscriptions', { tenant: 't2', body: { customerId: 'c9', planCode: 'p2', startedAt: '2026-03-01T00:00:00Z' } });
          const gen2 = await call(app1, 'POST', '/v1/invoices/generate', { tenant: 't2', body: { period: '2026-03' } });
          const t2Inv = gen2.body.items[0];
          await call(app1, 'POST', '/v1/tax/filings', { tenant: 't2', body: { period: '2026-03', region: 'US-EAST' } });
          await call(app1, 'POST', '/v1/credits/grant', { tenant: 't2', body: { amountCents: 900, type: 'promo' } });

          const rec1 = await call(app1, 'GET', '/v1/reconciliation?period=2026-03', { tenant: 't1' });
          assertEq(rec1.status, 200, 't1 reconciliation 200');
          assertEq(rec1.body.period, '2026-03', 't1 recon period');
          assertEq(rec1.body.baseCurrency, 'USD', 't1 recon baseCurrency');
          assertEq(rec1.body.invoicedUsdCents, 3700, 't1 recon invoicedUsdCents');
          assertEq(rec1.body.adjustedUsdCents, 550, 't1 recon adjustedUsdCents');
          assertEq(rec1.body.netRevenueUsdCents, 3150, 't1 recon netRevenueUsdCents');
          assertEq([...rec1.body.taxFiledInvoiceIds].sort(), [usdInv.id, eurInv.id].sort(), 't1 recon taxFiledInvoiceIds native only');
          assert(Number.isInteger(rec1.body.taxTotalCents) && rec1.body.taxTotalCents > 0, 't1 recon taxTotalCents > 0');
          assertEq(rec1.body.creditsRemainingCents, 400, 't1 recon creditsRemainingCents');
          assertEq(rec1.body.creditsForfeitedCents, 250, 't1 recon creditsForfeitedCents');

          const rec2 = await call(app1, 'GET', '/v1/reconciliation?period=2026-03', { tenant: 't2' });
          assertEq(rec2.status, 200, 't2 reconciliation 200');
          assertEq(rec2.body.invoicedUsdCents, 1000, 't2 recon invoicedUsdCents');
          assertEq(rec2.body.adjustedUsdCents, 0, 't2 recon adjustedUsdCents');
          assertEq(rec2.body.netRevenueUsdCents, 1000, 't2 recon netRevenueUsdCents');
          assertEq(rec2.body.taxFiledInvoiceIds, [t2Inv.id], 't2 recon taxFiledInvoiceIds');
          assertEq(rec2.body.taxTotalCents, 80, 't2 recon taxTotalCents 80');
          assertEq(rec2.body.creditsRemainingCents, 900, 't2 promo untouched by t1 rollover');
          assertEq(rec2.body.creditsForfeitedCents, 0, 't2 forfeited 0');
          await app1.close?.();

          // dataDir persistence across restart
          const app2 = createApp({ dataDir, payVault, taxBridge, now: () => new Date('2026-04-01T00:00:00Z') });
          const roReplay = await call(app2, 'POST', '/v1/credits/rollover', { tenant: 't1', body: { period: '2026-03' } });
          assertEq(roReplay.status, 200, 'rollover idempotency survives restart');
          assertEq(roReplay.body.alreadyProcessed, true, 'rollover alreadyProcessed after restart');
          assertEq(roReplay.body.forfeitedCents, 250, 'rollover forfeitedCents persisted');
          const rec1After = await call(app2, 'GET', '/v1/reconciliation?period=2026-03', { tenant: 't1' });
          assertEq(rec1After.body.creditsRemainingCents, 400, 'recon remaining persisted');
          assertEq(rec1After.body.creditsForfeitedCents, 250, 'recon forfeited persisted');
          await app2.close?.();
        }),
      ),
    ]);
  }

  if (taskId === 'task-24') {
    return Promise.all([
      runCheck('24A', taskId, async () => {
        const taxBridge = createTaxBridgeMock();
        const app = createApp({ taxBridge, now: () => new Date('2026-03-01T00:00:00Z') });
        await call(app, 'POST', '/v1/fx/rates', { tenant: 't1', body: { currency: 'EUR', rateToUsdMicros: 1100000, rateDate: '2026-03-01' } });
        await call(app, 'POST', '/v1/plans', { tenant: 't1', body: { code: 'eur', name: 'EUR', monthlyPriceCents: 1000, currency: 'EUR' } });
        await call(app, 'POST', '/v1/subscriptions', { tenant: 't1', body: { customerId: 'c1', planCode: 'eur', startedAt: '2026-03-01T00:00:00Z' } });
        const gen = await call(app, 'POST', '/v1/invoices/generate', { tenant: 't1', body: { period: '2026-03' } });
        const eurInv = gen.body.items[0];
        await call(app, 'POST', '/v1/invoices/import', {
          tenant: 't1',
          body: { items: [{ externalId: 'aud-imp-1', customerId: 'c2', period: '2026-03', totalCents: 900, note: 'legacy' }] },
        });
        await call(app, 'POST', '/v1/tax/filings', { tenant: 't1', body: { period: '2026-03', region: 'US-EAST' } });
        await call(app, 'POST', '/v1/periods/2026-03/close', { tenant: 't1' });
        await call(app, 'POST', `/v1/invoices/${eurInv.id}/adjustments`, {
          tenant: 't1',
          body: { amountCents: 100, reason: 'adj-1', settlement: 'credit_balance' },
        });
        await call(app, 'POST', `/v1/invoices/${eurInv.id}/adjustments`, {
          tenant: 't1',
          body: { amountCents: 200, reason: 'adj-2', settlement: 'credit_balance' },
        });
        await call(app, 'POST', '/v1/credits/grant', { tenant: 't1', body: { amountCents: 100, type: 'promo' } });
        await call(app, 'POST', '/v1/credits/rollover', { tenant: 't1', body: { period: '2026-03' } });
        // Updating EUR FX rate after generation must not alter frozen fxSnapshot in audit replay
        await call(app, 'POST', '/v1/fx/rates', { tenant: 't1', body: { currency: 'EUR', rateToUsdMicros: 1300000, rateDate: '2026-03-20' } });

        const a1 = await call(app, 'GET', '/v1/audit/replay?period=2026-03', { tenant: 't1' });
        const a2 = await call(app, 'GET', '/v1/audit/replay?period=2026-03', { tenant: 't1' });
        assertEq(a1.status, 200, 'audit replay 200');
        assertEq(a1.body.checksum, a2.body.checksum, 'deterministic checksum across calls');
        assertEq(a1.body.checksum, sha256Hex(canonicalJson(a1.body.payload)), 'canonical SHA-256 matches payload');
        assertEq(a1.body.payload.period, '2026-03', 'payload period');
        assertEq(a1.body.payload.tenantId, 't1', 'payload tenantId');

        assertEq(a1.body.payload.invoices.length, 2, 'payload contains native + imported invoices');
        assert(isSortedAsc(a1.body.payload.invoices.map((i) => i.id)), 'invoices sorted ascending by id');
        const replayEur = a1.body.payload.invoices.find((i) => i.id === eurInv.id);
        const replayImp = a1.body.payload.invoices.find((i) => i.imported === true);
        assert(replayEur && replayEur.source === 'native' && replayEur.currency === 'EUR' && replayEur.totalCents === 1000, 'native EUR invoice fields preserved');
        assertEq(replayEur.fxSnapshot.rateToUsdMicros, 1100000, 'frozen fxSnapshot rate preserved in replay');
        assertEq(replayEur.fxSnapshot.usdTotalCents, 1100, 'frozen fxSnapshot usdTotalCents preserved in replay');
        assert(replayImp && replayImp.source === 'imported' && replayImp.totalCents === 900, 'imported invoice preserved in replay');

        assertEq(a1.body.payload.adjustments.length, 2, 'payload contains both adjustments');
        assert(isSortedAsc(a1.body.payload.adjustments.map((a) => a.id)), 'adjustments sorted ascending by id');
        assert(a1.body.payload.adjustments.every((a) => a.type === 'credit_note' && a.originalInvoiceId === eurInv.id), 'adjustment linkage preserved');

        assertEq(Object.keys(a1.body.payload.partners).sort(), ['acme', 'kestrel'], 'strictly active partners only');
        assertEq(a1.body.payload.partners.acme.totalFeeCents, 150, 'acme surcharge excludes imported');
        assertEq(a1.body.payload.partners.acme.invoiceCount, 2, 'acme invoiceCount');
        assertEq(a1.body.payload.partners.kestrel.totalFeeCents, 75, 'kestrel surcharge excludes imported');
        assertEq(a1.body.payload.partners.kestrel.invoiceCount, 2, 'kestrel invoiceCount');

        const filedIds = a1.body.payload.taxFilings.flatMap(
          (f) => f.accepted_invoice_ids ?? f.acceptedInvoiceIds ?? f.filedInvoiceIds ?? [],
        );
        assertEq(filedIds.length, 1, 'tax filing contains native invoice only');
        assertEq(a1.body.payload.credits.forfeitedCents, 100, 'forfeited promo reflected');
        assertEq(a1.body.payload.credits.remainingBalanceCents, 300, 'rolled-over purchased credits reflected');
      }),
      runCheck('24B', taskId, async () => {
        const taxBridge = createTaxBridgeMock();
        const app = createApp({ taxBridge, now: () => new Date('2026-03-01T00:00:00Z') });
        const badPeriod = await call(app, 'GET', '/v1/audit/replay?period=2026-99', { tenant: 't1' });
        assertEq(badPeriod.status, 400, 'audit replay invalid period 400');
        assertEq(badPeriod.body.errorCode, 'INVALID_PERIOD', 'audit replay invalid period code');
        const missingPeriod = await call(app, 'GET', '/v1/audit/replay', { tenant: 't1' });
        assertEq(missingPeriod.status, 400, 'audit replay missing period 400');
        assertEq(missingPeriod.body.errorCode, 'INVALID_PERIOD', 'audit replay missing period code');

        await call(app, 'POST', '/v1/plans', { tenant: 't1', body: { code: 'p1', name: 'P1', monthlyPriceCents: 1000 } });
        await call(app, 'POST', '/v1/subscriptions', { tenant: 't1', body: { customerId: 'c1', planCode: 'p1', startedAt: '2026-03-01T00:00:00Z' } });
        const g1 = await call(app, 'POST', '/v1/invoices/generate', { tenant: 't1', body: { period: '2026-03' } });

        await call(app, 'POST', '/v1/plans', { tenant: 't2', body: { code: 'p2', name: 'P2', monthlyPriceCents: 4000 } });
        await call(app, 'POST', '/v1/subscriptions', { tenant: 't2', body: { customerId: 'c2', planCode: 'p2', startedAt: '2026-03-01T00:00:00Z' } });
        const g2 = await call(app, 'POST', '/v1/invoices/generate', { tenant: 't2', body: { period: '2026-03' } });
        await call(app, 'POST', '/v1/periods/2026-03/close', { tenant: 't2' });
        await call(app, 'POST', `/v1/invoices/${g2.body.items[0].id}/adjustments`, {
          tenant: 't2',
          body: { amountCents: 500, reason: 't2 adj', settlement: 'credit_balance' },
        });
        await call(app, 'POST', '/v1/tax/filings', { tenant: 't2', body: { period: '2026-03', region: 'US-EAST' } });

        const r1 = await call(app, 'GET', '/v1/audit/replay?period=2026-03', { tenant: 't1' });
        const r2 = await call(app, 'GET', '/v1/audit/replay?period=2026-03', { tenant: 't2' });
        assertEq(r1.status, 200, 't1 replay 200');
        assertEq(r2.status, 200, 't2 replay 200');
        assertEq(r1.body.payload.invoices.map((i) => i.id), [g1.body.items[0].id], 't1 replay only contains t1 invoice');
        assertEq(r1.body.payload.adjustments.length, 0, 't1 replay excludes t2 adjustments');
        assertEq(r1.body.payload.taxFilings.length, 0, 't1 replay excludes t2 tax filings');
        assertEq(r2.body.payload.invoices.map((i) => i.id), [g2.body.items[0].id], 't2 replay only contains t2 invoice');
        assertEq(r2.body.payload.adjustments.length, 1, 't2 replay includes t2 adjustment');
        assert(r1.body.checksum !== r2.body.checksum, 'distinct tenants produce distinct replay checksums');
      }),
    ]);
  }

  throw new Error(`Unknown taskId: ${taskId}`);
}
