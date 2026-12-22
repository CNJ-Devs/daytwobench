import { expect, test, type Page } from '@playwright/test';
import { catalog } from '../src/i18n/catalog';
import type { RunDetail, RunState, VerdictReport } from '../src/types';
import { button } from './checks';

const t = catalog.en;

async function scoredRun(page: Page) {
  const { runs }: { runs: RunState[] } = await (await page.request.get('/api/runs')).json();
  const run = runs.find(r => r.hasVerdict && r.trackId === 'mini-oracle-ts' &&
    r.arms['agent-default']?.status === 'completed' && r.arms['fixture-alpha']?.status === 'completed');
  if (!run) throw new Error('The browser fixture is missing its scored run.');
  return run;
}

test('a lost suite response and a busy receipt keep the same reviewed launch key', async ({ page }) => {
  const { runId } = await scoredRun(page);
  const digest = 'a'.repeat(64);
  const plan = { ready: true, matrix: [], requestedRuns: 3, eligibleRuns: 3, planDigest: digest };
  const sent: { key: string; body: string }[] = [];
  await page.route('**/api/suites', async route => {
    const req = route.request();
    if (req.postDataJSON().dryRun) return route.fulfill({ json: { ...plan, started: false } });
    sent.push({ key: req.headers()['idempotency-key'], body: req.postData()! });
    if (sent.length === 1) return route.abort('failed');
    if (sent.length === 2) return route.fulfill({ status: 409, json: { code: 'error.alreadyActive' } });
    await route.fulfill({ json: { ...plan, started: true, runIds: [runId] } });
  });
  await page.goto('/');
  await button(page, t.repeatTrials).click();
  await button(page, t.suitePreview).click();
  await expect(page.locator('.suite-preview')).toBeVisible();
  const start = button(page, t.startTrials.replace('{n}', '3'));
  const alert = page.getByRole('dialog').getByRole('alert');
  await start.click();
  await expect(alert).toBeVisible();
  await start.click();
  await expect(alert).toContainText(t['error.alreadyActive']);
  await page.keyboard.press('Escape');
  await expect(page.getByRole('dialog')).toHaveCount(0);
  await button(page, t.repeatTrials).click();
  await start.click();
  await expect(page).toHaveURL(/tab=live/);
  expect(sent[0].key).toMatch(/^[a-f0-9-]{36}$/);
  expect(JSON.parse(sent[0].body).expectedPlanDigest).toBe(digest);
  expect(sent).toEqual([sent[0], sent[0], sent[0]]);
});

for (const [scheme, port] of [['http', 80], ['https', 443]] as const) {
  test('CLI commands use the implicit ' + scheme + ' port', async ({ page }) => {
    // Serve the built UI at a default-port origin without binding a privileged port.
    const origin = scheme + '://localhost';
    await page.route(origin + '/**', async route => {
      const { pathname, search } = new URL(route.request().url());
      await route.fulfill({ response: await page.request.get(pathname + search) });
    });
    await page.goto(origin + '/');
    expect(new URL(page.url()).port).toBe('');
    await button(page, t.cliTitle).click();
    const commands = page.locator('.agent-sheet');
    await expect(commands).toContainText('./daytwobench catalog --port ' + port);
    await expect(commands).toContainText('./daytwobench watch "$RUN_ID" --port ' + port);
    await expect(commands).not.toContainText('--port 4179');
  });
}

test('revealing a shuffled review keeps every entry attached to its metrics and task results', async ({ page }) => {
  const { runId } = await scoredRun(page);
  await page.route('**/api/runs/*/verdict', async route => {
    const report: VerdictReport = await (await route.fetch()).json();
    const arm = report.arms['fixture-alpha'];
    arm.delivery.firstTryPassed = 0;
    for (const row of Object.values(arm.delivery.taskResults)) row.passed = false;
    await route.fulfill({ json: report });
  });
  await page.goto('/?tab=evidence&run=' + runId);
  const headings = page.locator('.metric-table[data-tier=primary] thead .metric-arm');
  const matrix = page.locator('.task-verdict thead th').nth(1);
  await expect(headings.first()).toContainText('Agent Default');
  await page.evaluate(() => { Math.random = () => 0; });
  await button(page, t.proofBlind).click();
  await expect(headings).toHaveText(['Entry 1', 'Entry 2']);
  await expect(matrix).toContainText('Entry 1');
  await expect(matrix).toContainText('0% (0/');
  await expect(page.locator('main')).not.toContainText(/Fixture Alpha|Agent Default/, { useInnerText: true });
  await button(page, t.proofReveal).click();
  await expect(page.locator('.view-report .proof-line[role=status]')).toHaveText('Fixture Alpha (Entry 1) · Agent Default (Entry 2)');
  // Comparisons retain their selected baseline, even when it was the second entry.
  await expect(headings).toContainText(['Agent Default (Entry 2)', 'Fixture Alpha (Entry 1)']);
  await expect(headings.first().locator('.baseline-label')).toBeVisible();
  await expect(page.locator('.metric-table[data-tier=primary] .metric-delta[data-change=negative]').first()).toBeVisible();
  await expect(matrix).toContainText('Fixture Alpha (Entry 1)');
  await expect(matrix).toContainText('0% (0/');
});

for (const mode of ['no levels', 'external harness', 'applied', 'http bridge'] as const) {
  test('the evidence footer shows only applied reasoning effort for ' + mode, async ({ page }) => {
    const { runId } = await scoredRun(page);
    await page.route('**/api/runs/*/verdict', async route => {
      const report: VerdictReport = await (await route.fetch()).json();
      const config = report.provenance.config;
      report.reasoningEffort = 'persistent';
      config.reasoningEffort = 'persistent';
      config.modelParams = mode === 'no levels' || mode === 'http bridge' ? {} : { reasoningEffort: 'persistent' };
      if (mode === 'external harness') report.harness = report.provenance.harness = 'fixture-agent';
      if (mode === 'http bridge') report.provenance.httpBridge = true;
      await route.fulfill({ json: report });
    });
    await page.goto('/?tab=evidence&run=' + runId);
    const footer = page.locator('.view-report .table-footer code');
    await expect(footer).toBeVisible();
    if (mode === 'applied' || mode === 'http bridge') await expect(footer).toContainText(/persistent/i);
    else await expect(footer).not.toContainText(/persistent/i);
  });
}

for (const committed of [true, false]) {
  test('turns and diff use the displayed ' + (committed ? 'commit and digest' : 'failed verdict digest'), async ({ page }) => {
    const { runId } = await scoredRun(page);
    const digest = 'c'.repeat(64);
    const commit = committed ? 'd'.repeat(40) : null;
    await page.route('**/api/runs/*/verdict', async route => {
      const report: VerdictReport = await (await route.fetch()).json();
      report.verdictSha256 = digest;
      report.provenance.taskCommits['agent-default'].tasks['task-01'].postCommit = commit;
      if (!committed) Object.assign(report.arms['agent-default'].delivery.taskResults['task-01'], { passed: false, status: 'failed' });
      await route.fulfill({ json: report });
    });
    const evidence = '/api/runs/' + runId + '/evidence/agent-default/task-01/';
    const requests: URL[] = [];
    await page.route('**' + evidence + '**', async route => {
      requests.push(new URL(route.request().url()));
      await route.fulfill({ status: 409, json: { code: 'error.noEvidence' } });
    });
    await page.goto('/?tab=evidence&run=' + runId);
    await page.locator('.task-verdict .matrix-cell').first().click();
    const panel = page.locator('.evidence-sheet');
    await expect(panel.getByRole('alert')).toContainText(t['error.noEvidence']);
    await panel.getByRole('radio', { name: t.codeDiff, exact: true }).click();
    await expect.poll(() => requests.some(url => url.pathname.endsWith('/diff'))).toBe(true);
    await expect(panel.getByRole('alert')).toContainText(t['error.noEvidence']);
    expect(new Set(requests.map(url => url.pathname))).toEqual(new Set([evidence + 'turns', evidence + 'diff']));
    for (const url of requests) {
      expect(url.searchParams.get('verdictSha256')).toBe(digest);
      expect(url.searchParams.get('postCommit')).toBe(commit);
    }
  });
}

test('Live requires an explicit router override and sends a skipped QA check only once', async ({ page }) => {
  const { runId } = await scoredRun(page);
  const path = '/api/runs/' + runId;
  const detail: RunDetail = await (await page.request.get(path)).json();
  const { state } = detail;
  detail.supportsHandoffQa = true;
  state.optionalChecks.handoffQa = 'skipped';
  state.harness = 'fixture-agent';
  state.config.judgeModel = state.config.model;
  state.profile.router.model = 'router-only';
  state.modelPins = { 'router-only': 'e'.repeat(64), [state.config.model]: 'f'.repeat(64) };
  await page.route('**/api/runs', route => route.fulfill({ json: { runs: [state] } }));
  await page.route('**' + path, route => route.fulfill({ json: detail }));
  const sent: unknown[] = [];
  const release = Promise.withResolvers<void>();
  await page.route('**' + path + '/grade', async route => {
    sent.push(route.request().postDataJSON());
    await release.promise;
    state.optionalChecks.handoffQa = 'completed';
    state.verdictSha256 = '9'.repeat(64);
    await route.fulfill({ status: 409, json: { code: 'error.alreadyActive' } });
  });
  await page.goto('/?tab=live&run=' + runId);
  await button(page, t.regradeRun).click();
  await page.locator('#runHandoffQa').click();
  const judge = page.locator('#saved-judge');
  await expect(judge).not.toHaveText('router-only');
  const confirm = button(page, t.startGrading);
  await expect(confirm).toBeDisabled();
  await judge.click();
  await page.getByRole('option', { name: 'router-only' }).click();
  await expect(confirm).toBeEnabled();
  await confirm.evaluate((el: HTMLButtonElement) => { el.click(); el.click(); });
  try {
    await expect(button(page, t.grading)).toBeDisabled();
    await expect.poll(() => sent.length).toBe(1);
  } finally { release.resolve(); }
  await expect(button(page, t.regradeRun)).toBeEnabled();
  await button(page, t.regradeRun).click();
  await expect(page.locator('#runHandoffQa')).toHaveCount(0);
  await expect(page.getByRole('alert')).toHaveCount(0);
  expect(sent).toEqual([{ runRework: false, runHandoffQa: true, judgeModel: 'router-only' }]);
});
