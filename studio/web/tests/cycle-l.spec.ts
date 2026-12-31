import { expect, test, type Page } from '@playwright/test';
import { button } from './checks';
import { useStudio } from './server';

let base: string, id: string;
useStudio('ui', ready => { ({ base, id } = ready); });

const errors = new WeakMap<Page, string[]>();
test.beforeEach(async ({ page }) => {
  const problems: string[] = [];
  errors.set(page, problems);
  page.on('pageerror', error => problems.push(error.message));
  page.on('console', message => { if (message.type() === 'error') problems.push(message.text().slice(0, 120)); });
});
test.afterEach(async ({ page }) => {
  await page.unrouteAll({ behavior: 'ignoreErrors' });
  expect(errors.get(page)).toEqual([]);
});

test('navigating from Live to Forge during manual grading keeps the grade request alive (S5 P2-1)', async ({ page }) => {
  let gradeAborted = false;
  let gradeCompleted = false;
  let releaseGrade!: () => void;
  const gradeStarted = new Promise<void>(resolve => {
    void page.route(`**/api/runs/${id}/grade`, async route => {
      const req = route.request();
      req.frame().page().once('close', () => { gradeAborted = true; });
      resolve();
      await new Promise<void>(done => { releaseGrade = done; });
      gradeCompleted = true;
      await route.fulfill({ json: { runId: id } }).catch(() => { gradeAborted = true; });
    });
  });

  await page.route(`**/api/runs/${id}`, async route => {
    const data = await (await route.fetch()).json();
    data.state.status = 'completed';
    data.state.hasVerdict = true;
    data.canCancel = false;
    for (const arm of Object.values<any>(data.state.arms)) arm.status = 'completed';
    data.state.optionalChecks = { rework: 'skipped', handoffQa: 'skipped' };
    await route.fulfill({ json: data });
  });

  await page.goto(base + '/?tab=live&run=' + id);
  await page.evaluate(() => { (window as any).__d2bSameDocument = true; });
  await button(page, 'Regrade').click();
  await page.locator('#runRework').click();
  await button(page, 'Start grading').click();
  await gradeStarted;

  let abortedEvent = false;
  page.on('requestfailed', req => {
    if (req.url().endsWith(`/api/runs/${id}/grade`)) abortedEvent = true;
  });

  await page.locator('.matrix > .panel-heading').getByRole('link', { name: 'Forge' }).click();
  await expect(page).toHaveURL(new RegExp('[?&]tab=forge(?:&|$)'));
  expect(await page.evaluate(() => (window as any).__d2bSameDocument)).toBe(true);

  releaseGrade();
  await expect.poll(() => gradeCompleted).toBe(true);
  expect(abortedEvent).toBe(false);
  expect(gradeAborted).toBe(false);
});

test('integrity failure on one arm still permits independent retry on a healthy failed arm (S5 P2-3)', async ({ page }) => {
  const empty = { inputTokens: 0, cachedInputTokens: 0, uncachedInputTokens: 0, outputTokens: 0, reasoningOutputTokens: 0, totalTokens: 0 };
  let postedBody: unknown;
  await page.route(`**/api/runs/${id}/retry`, async route => {
    postedBody = route.request().postDataJSON();
    await route.fulfill({ status: 202, json: { ok: true, runId: id, armId: 'b' } });
  });
  await page.route(`**/api/runs/${id}`, async route => {
    const data = await (await route.fetch()).json();
    data.canCancel = false;
    data.state.status = 'failed';
    data.state.gateStatus = 'PASS';
    data.state.hasVerdict = false;
    data.state.optionalChecks = { rework: 'skipped', handoffQa: 'skipped' };
    data.state.integrityFailures = ['a/task-01: protected path changed'];
    data.state.config.arms = ['a', 'b'];
    data.state.arms = {
      a: { armId: 'a', displayName: 'Arm A', paradigm: 'direct', status: 'failed', onboarding: { status: 'passed', elapsedMs: 1, usage: empty }, tasks: [], error: 'integrity' },
      b: { armId: 'b', displayName: 'Arm B', paradigm: 'direct', status: 'failed', onboarding: { status: 'passed', elapsedMs: 1, usage: empty }, tasks: [], error: 'timeout' },
    };
    await route.fulfill({ json: data });
  });

  await page.goto(base + '/?tab=live&run=' + id);
  await expect(page.getByRole('button', { name: 'Resume Arm A' })).toHaveCount(0);
  const resumeB = page.getByRole('button', { name: 'Resume Arm B' });
  await expect(resumeB).toBeVisible();
  await resumeB.click();
  await page.getByRole('alertdialog').getByRole('button', { name: 'Resume Arm B' }).click();
  await expect.poll(() => postedBody).toEqual({ armId: 'b' });
});

test('rework waiting_oracle keeps passed delivery counts and avoids false inactivity warning (S5 P2-4)', async ({ page }) => {
  const stale = new Date(Date.now() - 10 * 60_000).toISOString();
  const empty = { inputTokens: 0, cachedInputTokens: 0, uncachedInputTokens: 0, outputTokens: 0, reasoningOutputTokens: 0, totalTokens: 0 };
  await page.route(`**/api/runs/${id}`, async route => {
    const data = await (await route.fetch()).json();
    data.canCancel = false;
    data.state.status = 'grading';
    data.state.config.arms = ['agent-default'];
    data.state.arms = {
      'agent-default': {
        armId: 'agent-default', displayName: 'Agent Default', paradigm: 'direct', status: 'completed',
        startedAt: stale, finishedAt: stale, repoDir: '/tmp/unused', error: null,
        onboarding: { status: 'passed', elapsedMs: 1000, usage: empty, lastActivityAt: stale },
        tasks: [{
          taskId: 'task-01', order: 1, title: 'Task 1', status: 'waiting_oracle', postCommit: 'b'.repeat(40),
          elapsedMs: 1000, usage: empty, lastActivityAt: stale, startedAt: stale, finishedAt: stale,
        }],
      },
    };
    data.estimate.activity = [];
    await route.fulfill({ json: data });
  });

  await page.goto(base + '/?tab=live&run=' + id);
  await expect(page.locator('.live-metrics')).toContainText('1 / 1');
  await expect(page.locator('.silent-warning')).toHaveCount(0);
});

test('refreshing a model that removed a parameter drops stale Launcher overrides (S5 P2-7)', async ({ page }) => {
  const withSummary = {
    cliAvailable: true,
    models: [{
      id: 'custom-params',
      displayName: 'Custom Params',
      runner: 'codex-cli',
      origin: 'custom',
      detected: false,
      bridge: false,
      roles: ['agent'],
      revision: 'a'.repeat(64),
      paramsSchema: {
        type: 'object',
        properties: {
          reasoningEffort: { type: 'string', title: 'Reasoning effort', enum: ['low', 'medium'], default: 'medium' },
          reasoningSummary: { type: 'string', title: 'Reasoning summary', enum: ['auto', 'concise'], default: 'auto' },
        },
        additionalProperties: false,
      },
    }],
  };
  const withoutSummary = {
    ...withSummary,
    models: [{
      ...withSummary.models[0],
      revision: 'b'.repeat(64),
      paramsSchema: {
        type: 'object',
        properties: {
          reasoningEffort: { type: 'string', title: 'Reasoning effort', enum: ['low', 'medium'], default: 'medium' },
        },
        additionalProperties: false,
      },
    }],
  };
  let refreshed = false;
  await page.route('**/api/models', async route => {
    const existing = await (await route.fetch()).json();
    const custom = refreshed ? withoutSummary.models[0] : withSummary.models[0];
    await route.fulfill({ json: { ...existing, models: [custom, ...existing.models] } });
  });
  let launched: Record<string, any> | undefined;
  const fixture = await (await page.request.get(base + '/api/runs/' + id)).json();
  await page.route('**/api/runs', async route => {
    if (route.request().method() !== 'POST') return route.continue();
    launched = route.request().postDataJSON();
    await route.fulfill({ json: fixture.state });
  });

  await page.goto(base);
  await button(page, 'Model parameters').click();
  await page.locator('#model-reasoningSummary').click();
  await page.getByRole('option', { name: 'Concise', exact: true }).click();
  await button(page, 'Apply').click();

  refreshed = true;
  await page.evaluate(() => window.dispatchEvent(new Event('focus')));
  await button(page, 'Model parameters').click();
  await expect(page.locator('#model-reasoningSummary')).toHaveCount(0);
  await button(page, 'Apply').click();
  await button(page, 'Start benchmark').click();
  await expect.poll(() => launched).toBeDefined();
  expect(launched!.modelParams).toEqual({ reasoningEffort: 'medium' });
  expect(Object.hasOwn(launched!.modelParams, 'reasoningSummary')).toBe(false);
});

test('Evidence search keeps the selected run label visible when filtered out (S5 P2-9)', async ({ page }) => {
  const fixture = await (await page.request.get(base + '/api/runs/' + id)).json();
  const runA = { ...fixture.state, runId: 'run-alpha', status: 'completed', hasVerdict: false, meta: { name: 'Alpha Run', tags: [], notes: '' } };
  const runB = { ...fixture.state, runId: 'run-beta', status: 'completed', hasVerdict: false, meta: { name: 'Beta Run', tags: [], notes: '' } };
  await page.route('**/api/runs', route => route.fulfill({ json: { runs: [runA, runB] } }));

  await page.goto(base + '/?tab=evidence&run=run-alpha');
  const picker = page.locator('.run-picker').getByRole('combobox');
  await expect(picker).toContainText('Alpha Run');

  const search = page.getByRole('searchbox', { name: 'Search runs' });
  await search.fill('Beta Run');
  await expect(picker).toContainText('Alpha Run');
  await expect(picker).toBeEnabled();

  await search.fill('no-matching-run-xyz');
  await expect(picker).toContainText('Alpha Run');
  await expect(picker).not.toContainText('No runs yet');
});
