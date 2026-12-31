import { expect, test, type Page } from '@playwright/test';
import { catalog, locales, type Locale } from '../src/i18n/catalog';
import type { RunDetail, RunState, VerdictReport } from '../src/types';
import { check, layout } from './checks';

let fixture: RunDetail;
let report: VerdictReport;
test.beforeAll(async ({ request }) => {
  const { runs } = await (await request.get('/api/runs')).json() as { runs: RunState[] };
  const run = runs.find(r => r.trackId === 'mini-oracle-ts' && r.hasVerdict)!;
  fixture = await (await request.get('/api/runs/' + run.runId)).json();
  report = await (await request.get('/api/runs/' + run.runId + '/verdict')).json();
});

async function mockRuns(page: Page) {
  const detail = structuredClone(fixture);
  const { state } = detail;
  state.runId = 'current-trial';
  state.status = 'running';
  state.hasVerdict = false;
  state.config.trial = 2;
  state.config.trials = 3;
  detail.canCancel = true;
  detail.oracleExchanges = [];
  const [arm] = Object.values(state.arms);
  arm.status = 'running';
  arm.tasks[1].status = 'running';
  arm.tasks[2].status = 'pending';
  const blocked = Array.from({ length: 40 }, (_, i) => ({
    ...state, status: 'failed', gateStatus: 'BLOCKED', runId: 'blocked-' + i, trackId: 'archive-' + i,
    config: { ...state.config, trial: undefined, trials: undefined },
  }));
  await page.route('**/api/runs', route => route.fulfill({ json: { runs: [...blocked, state] } }));
  await page.route('**/api/runs/current-trial', route => route.fulfill({ json: detail }));
  await page.route('**/api/runs/current-trial/events', route => route.fulfill({ status: 204 }));
  return detail;
}

const mission = '/?tab=live&run=current-trial';

test('recent runs extend on document scroll and combine status with set search', async ({ page }) => {
  await mockRuns(page);
  await page.goto('/');
  const panel = page.locator('.recent');
  const rows = panel.locator('.recent-row');
  await expect(rows.first()).toHaveAttribute('href', /run=current-trial/);
  const initial = await rows.count();
  expect(initial).toBeGreaterThan(4);
  expect(initial).toBeLessThan(41);
  expect(await panel.evaluate(node => [node, ...node.querySelectorAll('*')].some(el =>
    /auto|scroll/.test(getComputedStyle(el).overflowY) && el.scrollHeight > el.clientHeight))).toBe(false);
  await page.evaluate(() => window.scrollTo(0, document.documentElement.scrollHeight));
  await expect.poll(() => rows.count()).toBeGreaterThan(initial);
  await panel.getByRole('combobox').click();
  await page.getByRole('option', { name: catalog.en.activeRuns }).click();
  await expect(rows).toHaveCount(1);
  await panel.getByRole('searchbox').fill('archive-39');
  await expect(rows).toHaveCount(0);
  await expect(panel).toContainText(catalog.en.noMatchingRuns);
  await panel.getByRole('combobox').click();
  await page.getByRole('option', { name: catalog.en.blockedRuns }).click();
  await expect(rows).toHaveCount(1);
  await expect(rows.first()).toContainText('archive-39');
  await panel.getByRole('button', { name: catalog.en.clearFilters }).click();
  await expect(panel.getByRole('searchbox')).toHaveValue('');
  await expect(panel.getByRole('combobox')).toHaveText(catalog.en.allStatuses);
  await expect(rows.first()).toHaveAttribute('href', /run=current-trial/);
});

test('picker shows status and identity in both locations and retains the current trial', async ({ page }) => {
  await mockRuns(page);
  await page.goto(mission);
  const picker = page.locator('.run-picker');
  const trigger = picker.getByRole('combobox');
  const prefix = trigger.locator('.run-prefix');
  await expect(prefix).toContainText('Running');
  await expect(prefix).toContainText('Trial 2/3');
  await picker.getByRole('button', { name: catalog.en.filterRuns }).click();
  const filters = page.locator('.run-filters');
  await filters.getByRole('combobox').click();
  await page.getByRole('option', { name: catalog.en.blockedRuns }).click();
  await filters.getByRole('searchbox').fill('archive-39');
  await page.keyboard.press('Escape');
  await expect(filters).toBeHidden();
  await expect(prefix).toContainText('Trial 2/3');
  const selected = await prefix.innerText();
  await trigger.press('ArrowDown');
  const options = page.getByRole('option');
  await expect(options).toHaveCount(2);
  await expect(options.first().locator('.run-prefix')).toHaveText(selected, { useInnerText: true });
  await expect(options.last().locator('.run-prefix')).toContainText('Blocked');
  await expect(options.last().locator('.run-prefix code')).toHaveText('#ked-39');
  await check(page);
  await page.keyboard.press('Escape');
  await expect(trigger).toBeFocused();
});

test('comparison follows live snapshots through grading and completion', async ({ page }) => {
  const detail = await mockRuns(page);
  const [arm] = Object.values(detail.state.arms);
  await page.clock.install();
  await page.goto(mission);
  await expect(page.getByRole('button', { name: catalog.en.cancelRun, exact: true })).toBeVisible();
  const rows = page.locator('.arm-metrics');
  await expect(rows).toHaveCount(2);
  const progress = rows.first().locator('dd').first();
  await expect(progress).toHaveText('1 / 3');
  await expect(rows.first().locator('.metric-bar').first().locator('span')).toHaveCSS('transform', /matrix\(0\.333/);
  const tokens = rows.first().locator('dl > div').nth(1).locator('dd').first();
  const previous = await tokens.textContent();
  arm.tasks[1].usage.totalTokens += 500;
  arm.tasks[1].status = 'passed';
  arm.tasks[2].status = 'waiting_oracle';
  arm.status = 'completed';
  detail.state.status = 'grading';
  await page.clock.fastForward(8500);
  await expect(tokens).not.toHaveText(previous!);
  await expect(progress).toHaveText('3 / 3');
  await expect(page.locator('.run-header .heading-cluster')).toContainText('Grading');
  arm.tasks[2].status = 'passed';
  detail.state.status = 'completed';
  detail.canCancel = false;
  await page.clock.fastForward(8500);
  await expect(page.locator('.run-header .heading-cluster')).toContainText('Completed');
  await expect(rows).toHaveCount(2);
  await expect(progress).toHaveText('3 / 3');
});

test('comparison supports empty and single-arm snapshots', async ({ page }) => {
  const detail = await mockRuns(page);
  const [arm] = Object.values(detail.state.arms);
  detail.state.arms = {};
  await page.goto(mission);
  await expect(page.locator('.live-comparison')).toContainText(catalog.en.noArmData);
  await expect(page.locator('.metric-bar')).toHaveCount(0);
  detail.state.arms = { [arm.armId]: arm };
  await page.reload();
  await expect(page.locator('.arm-metrics')).toHaveCount(1);
  await expect(page.locator('.arm-metrics dt')).toHaveCount(4);
  await expect(page.locator('.metric-bar')).toHaveCount(1);
  await check(page);
});

function pause(detail: RunDetail) {
  const { state } = detail;
  detail.canCancel = false;
  state.status = 'paused';
  state.pauseReason = 'mixed';
  const [arm, peer] = Object.values(state.arms);
  arm.status = peer.status = 'paused';
  arm.pauseReason = 'operator';
  peer.pauseReason = 'budget_exceeded';
  arm.tasks[1].status = 'pending';
  return { arm, peer };
}

test('an arm finishes between paused snapshots without exposing terminal actions', async ({ page }) => {
  const detail = await mockRuns(page);
  const { arm, peer } = pause(detail);
  detail.state.pauseReason = arm.pauseReason = peer.pauseReason;
  await page.clock.install();
  await page.goto(mission);
  const rows = page.locator('.arm-metrics');
  const progress = rows.first().locator('dd').first();
  await expect(progress).toHaveText('1 / 3');
  // Wait for the detail response, so the next snapshot must replace an existing cache entry.
  await expect(rows.first().locator('dd').last()).toHaveText('0');
  const usage = rows.first().locator('dd').nth(1);
  const previous = await usage.innerText();
  arm.status = 'completed';
  delete arm.pauseReason;
  arm.tasks[1].status = arm.tasks[2].status = 'passed';
  arm.tasks[1].usage.totalTokens += 500;
  await page.clock.fastForward(8500);
  await expect(progress).toHaveText('3 / 3');
  await expect(usage).not.toHaveText(previous);
  await expect(rows.last()).toContainText(catalog.en['pause.budget_exceeded']);
  await expect(page.locator('.run-header .heading-cluster')).toContainText(catalog.en['status.paused']);
  await expect(page.getByRole('button', { name: catalog.en.reviewStorage })).toHaveCount(0);
  await expect(page.getByRole('button', { name: catalog.en.branchRun })).toHaveCount(0);
  await page.goto('/?tab=evidence&run=current-trial');
  await expect(page.getByText(catalog.en.noVerdict)).toBeVisible();
  await expect(page.getByRole('button', { name: catalog.en.branchRun })).toHaveCount(0);
});

test('active onboarding shows zero recorded stage time and finite comparison bars', async ({ page }) => {
  const detail = await mockRuns(page);
  const [arm] = Object.values(detail.state.arms);
  arm.status = 'onboarding';
  arm.onboarding.status = 'running';
  arm.onboarding.elapsedMs = 0;
  for (const task of arm.tasks) {
    task.status = 'pending';
    task.elapsedMs = 0;
  }
  await page.goto(mission);
  const time = page.locator('.arm-metrics').first().locator('dl > div').nth(2);
  await expect(time.locator('dt')).toHaveText(catalog.en.recordedStageTime);
  await expect(time.locator('dd')).toHaveText(catalog.en.seconds.replace('{seconds}', '0'));
  await expect(page.locator('.arm-metrics').first()).not.toContainText(/NaN|Infinity|∞/);
  expect(await page.locator('.metric-bar > span').evaluateAll(bars => bars.every(bar => {
    const scale = new DOMMatrix(getComputedStyle(bar).transform).a;
    return Number.isFinite(scale) && scale >= 0 && scale <= 1;
  }))).toBe(true);
});

async function unavailableQa(page: Page) {
  const detail = structuredClone(fixture);
  const { state } = detail;
  const verdict = structuredClone(report);
  const [failed, scored] = Object.values(verdict.arms);
  failed.handoffQa = { unavailable: 'judge-timeout', total: 0, passed: 0, scores: [], citationValidityRate: null };
  delete failed.metrics?.handoffQaRate;
  verdict.optionalChecks = state.optionalChecks = { rework: 'skipped', handoffQa: 'skipped', handoffQaUnavailable: true };
  verdict.audit.checks.find(check => check.id === 6)!.notes.push(failed.armId + ': judge-timeout');
  detail.supportsHandoffQa = true;
  detail.canCancel = false;
  const url = '**/api/runs/' + state.runId;
  await page.route('**/api/runs', route => route.fulfill({ json: { runs: [state] } }));
  await page.route(url, route => route.fulfill({ json: detail }));
  await page.route(url + '/verdict', route => route.fulfill({ json: verdict }));
  await page.route(url + '/grade', route => route.fulfill({ json: {} }));
  return { state, failed, scored };
}

test('unavailable results stay visible when neither arm has scores', async ({ page }) => {
  const { state, failed, scored } = await unavailableQa(page);
  scored.handoffQa = { ...failed.handoffQa, unavailable: 'answer-failed' };
  delete scored.metrics?.handoffQaRate;
  await page.goto('/?tab=evidence&run=' + state.runId);
  const notice = page.locator('.handoff-notice');
  await expect(notice).toContainText(catalog.en['qa.answer-failed']);
  await expect(notice).toContainText(catalog.en['qa.judge-timeout']);
  await expect(page.getByRole('button', { name: catalog.en.blindQA })).toHaveCount(0);
});

test('a retry preserves the run-wide QA request and excludes arms without a delivery', async ({ page }) => {
  const { state, failed, scored } = await unavailableQa(page);
  const unstarted = structuredClone(state.arms[scored.armId]);
  unstarted.armId = 'unstarted';
  unstarted.displayName = 'No merged tasks';
  unstarted.status = 'failed';
  for (const task of unstarted.tasks) task.postCommit = null;
  state.arms[unstarted.armId] = unstarted;
  await page.goto('/?tab=live&run=' + state.runId);
  await page.getByRole('button', { name: catalog.en.regradeRun }).click();
  const dialog = page.getByRole('alertdialog');
  await expect(dialog).toContainText(catalog.en['qa.judge-timeout']);
  await expect(dialog).not.toContainText(catalog.en.addSkipped);
  const retry = dialog.locator('#runHandoffQa');
  await expect(retry).not.toBeChecked();
  await expect(dialog.locator('#qa-scope')).toHaveText(catalog.en.qaRetryScope.replace('{arms}',
    new Intl.ListFormat('en').format([failed.displayName, scored.displayName])));
  await retry.click();
  const request = page.waitForRequest('**/api/runs/*/grade');
  await dialog.getByRole('button', { name: catalog.en.startGrading }).click();
  expect((await request).postDataJSON()).toMatchObject({ runHandoffQa: true, runRework: false });
});

async function header(page: Page, locale: Locale, width: number, retry: boolean) {
  const t = catalog[locale];
  const label = retry ? t.retryFailed : t.cancelRun;
  const bar = page.locator('.live-actions');
  const action = bar.getByRole('button', { name: label, exact: true });
  await expect(action).toHaveAttribute('title', label);
  await expect(action.locator('svg')).toBeVisible();
  await expect(bar.getByRole('button', { name: t.runNotifications })).toBeVisible();
  await expect(bar.getByRole('button').first()).toHaveAccessibleName(t.runNotifications);
  expect((await action.boundingBox())!.width).toBeLessThanOrEqual(width === 320 ? 32 : 36);
  await expect(page.locator('.run-operations [aria-pressed]')).toHaveCount(0);
  expect(await bar.evaluate(el => {
    const centers = Array.from(el.children, child => {
      const box = child.getBoundingClientRect();
      return box.top + box.height / 2;
    });
    return el.scrollWidth <= el.clientWidth && Math.max(...centers) - Math.min(...centers) < 1;
  })).toBe(true);
}

for (const locale of locales) for (const theme of ['system', 'light', 'dark']) {
  test(`${locale} · ${theme} · recent runs and live actions at narrow and wide widths`, async ({ page }) => {
    const detail = await mockRuns(page);
    await page.addInitScript(({ locale, theme }) => {
      localStorage.setItem('daytwobench-locale', locale);
      localStorage.setItem('daytwobench-theme', theme);
    }, { locale, theme });
    await page.goto('/');
    await expect(page.locator('.recent-row').first()).toBeVisible();
    await expect(page.locator('html')).toHaveAttribute('lang', locale);
    await expect(page.locator('html')).toHaveAttribute('data-theme', theme);
    for (const width of [320, 1440]) {
      await page.setViewportSize({ width, height: 900 });
      await check(page);
    }
    for (const retry of [false, true]) {
      if (retry) {
        detail.state.status = 'failed';
        detail.state.gateStatus = 'PASS';
        detail.canCancel = false;
        Object.values(detail.state.arms)[0].status = 'failed';
      }
      await page.goto(mission);
      await expect(page.locator('.arm-metrics')).toHaveCount(2);
      for (const width of [320, 1440]) {
        await page.setViewportSize({ width, height: 900 });
        await header(page, locale, width, retry);
        await check(page);
        if (!retry && width === 320) {
          await page.locator('.run-picker').getByRole('combobox').click();
          await expect(page.getByRole('option').first().locator('.run-prefix')).toBeVisible();
          await layout(page);
          await page.keyboard.press('Escape');
        }
      }
    }
  });
}

for (const locale of locales) for (const theme of ['system', 'light', 'dark']) {
  const t = catalog[locale];
  test(`${locale} · ${theme} · paused runs, Forge replies and recorded time`, async ({ page }) => {
    const detail = await mockRuns(page);
    const { arm } = pause(detail);
    detail.oracleExchanges = (['forge_issue', 'forge_pr'] as const).map((requestChannel, index) => ({
      armId: arm.armId, taskId: arm.tasks[0].taskId, runId: detail.state.runId,
      timestamp: detail.state.createdAt, turn: index + 1, question: 'Proceed?', answer: 'Yes',
      channel: 'human', requestChannel, decisionClass: 'human_reply', citedAdrIds: [],
      confidence: 'high', usage: arm.onboarding.usage, elapsedMs: 0,
    }));
    await page.addInitScript(({ locale, theme }) => {
      localStorage.setItem('daytwobench-locale', locale);
      localStorage.setItem('daytwobench-theme', theme);
    }, { locale, theme });
    await page.goto('/?runStatus=paused');
    const heading = page.locator('.history-heading');
    await expect(heading.getByRole('searchbox')).toBeVisible();
    const filters = page.locator('.recent .history-filters');
    await expect(filters.getByRole('button', { name: t.clearFilters })).toBeVisible();
    await expect(filters.getByRole('combobox')).toHaveText(t['status.paused']);
    await expect(page.locator('.recent-row')).toHaveCount(1);
    await expect(page.locator('.recent-row')).toContainText(t['pause.mixed']);
    for (const width of [320, 1440]) {
      await page.setViewportSize({ width, height: 900 });
      await check(page);
    }
    await page.locator('.recent-row').click();
    await expect(page.locator('.run-prefix').first()).toContainText(t['pause.mixed']);
    const rows = page.locator('.arm-metrics');
    await expect(rows.first()).toContainText(t['pause.operator']);
    await expect(rows.last()).toContainText(t['pause.budget_exceeded']);
    await expect(rows.first()).toContainText(t.recordedStageTime);
    await page.locator('.approval-history').getByRole('button', { name: t['metric.humanReplies'] }).click();
    for (const list of ['.approval-history', '.oracle-list']) {
      await expect(page.locator(list + ' footer')).toHaveText([t.forge_issue, t.forge_pr]);
    }
    for (const width of [320, 1440]) {
      await page.setViewportSize({ width, height: 900 });
      await check(page);
    }
  });

  test(`${locale} · ${theme} · unavailable QA and retry scope`, async ({ page }) => {
    const { state, failed, scored } = await unavailableQa(page);
    await page.addInitScript(({ locale, theme }) => {
      localStorage.setItem('daytwobench-locale', locale);
      localStorage.setItem('daytwobench-theme', theme);
    }, { locale, theme });
    await page.goto('/?tab=live&run=' + state.runId);
    const notice = page.locator('.handoff-notice');
    await expect(notice).toContainText(t['qa.judge-timeout']);
    await expect(notice).toContainText(failed.displayName);
    await page.getByRole('button', { name: t.regradeRun }).click();
    const dialog = page.getByRole('alertdialog');
    await expect(dialog).toContainText(t.qaUnavailable);
    await expect(dialog).toContainText(t['qa.judge-timeout']);
    await expect(dialog).not.toContainText(t.addSkipped);
    await expect(dialog.locator('#qa-scope')).toContainText(failed.displayName);
    await expect(dialog.locator('#qa-scope')).toContainText(scored.displayName);
    for (const width of [320, 1440]) {
      await page.setViewportSize({ width, height: 900 });
      await check(page);
      expect(await dialog.evaluate(el => el.scrollWidth - el.clientWidth)).toBe(0);
    }
    await page.keyboard.press('Escape');
    await page.getByRole('link', { name: t.viewResults }).click();
    await expect(page.locator('.view-report')).toBeVisible();
    await expect(notice).toContainText(t['qa.judge-timeout']);
    await expect(notice).not.toContainText(scored.displayName);
    await expect(page.locator('[data-metric=handoffQaRate]')).toContainText(t['qa.judge-timeout']);
    await page.getByRole('button', { name: t.blindQA }).click();
    await expect(page.locator('.qa-group')).toHaveCount(1);
    await expect(page.locator('.qa-group')).toContainText(scored.displayName);
    for (const width of [320, 1440]) {
      await page.setViewportSize({ width, height: 900 });
      await check(page);
    }
  });
}

test('run controls pause after the current task and resume a parked run', async ({ page }) => {
  const detail = await mockRuns(page);
  const arm = Object.values(detail.state.arms)[0];
  detail.state.gateStatus = 'PASS';
  const bodies: unknown[] = [];
  await page.route('**/api/runs/current-trial/pause', route => {
    bodies.push(route.request().postDataJSON());
    arm.pauseRequested = true;
    return route.fulfill({ json: { ok: true } });
  });
  await page.route('**/api/runs/current-trial/resume', route => {
    bodies.push(route.request().postDataJSON());
    detail.state.status = arm.status = 'running';
    detail.canCancel = true;
    return route.fulfill({ status: 202, json: { ok: true } });
  });
  await page.goto(mission);
  await page.getByRole('button', { name: catalog.en.pauseRun }).click();
  await expect(page.getByRole('button', { name: catalog.en.pausePending })).toBeDisabled();
  delete arm.pauseRequested;
  detail.state.status = arm.status = 'paused';
  detail.state.pauseReason = arm.pauseReason = 'operator';
  detail.canCancel = false;
  await page.reload();
  await page.getByRole('button', { name: catalog.en.resumeRun }).click();
  await expect(page.getByRole('button', { name: catalog.en.pauseRun })).toBeEnabled();
  expect(bodies).toEqual([{}, {}]);
});

test('task ruler scrolls to both bounds and previews can be pinned and dismissed', async ({ page }) => {
  const { state } = await mockRuns(page);
  const arm = Object.values(state.arms)[0];
  arm.tasks = Array.from({ length: 24 }, (_, i) => ({ ...arm.tasks[0], taskId: 'task-' + (i + 1) }));
  await page.setViewportSize({ width: 390, height: 840 });
  await page.goto(mission);
  const ruler = page.locator('.task-ruler').first();
  const tick = ruler.locator('.task-cell').first();
  const preview = page.locator('.task-preview');
  await expect(ruler.getByRole('button', { name: catalog.en.earlierTasks })).toBeDisabled();
  await tick.hover();
  await preview.hover();
  await expect(preview).toContainText(catalog.en.taskAttempts);
  await tick.click();
  await page.locator('.run-header h1').hover();
  await expect(preview).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(preview).toBeHidden();
  await expect(tick).toBeFocused();
  await tick.press('Enter');
  await expect(preview).toBeFocused();
  await page.keyboard.press('Tab');
  await expect(preview.getByRole('link')).toBeFocused();
  await page.keyboard.press('Escape');
  await expect(tick).toBeFocused();
  await tick.click();
  await page.locator('.run-header h1').click();
  await expect(preview).toBeHidden();
  await ruler.getByRole('button', { name: catalog.en.laterTasks }).click();
  await expect(ruler.getByRole('button', { name: catalog.en.earlierTasks })).toBeEnabled();
  await ruler.locator('.task-cell').last().focus();
  await expect(ruler.getByRole('button', { name: catalog.en.laterTasks })).toBeDisabled();
  await layout(page);
});

test('budget-exhausted resume requires a higher limit and sends the selected budget', async ({ page }) => {
  const detail = await mockRuns(page);
  const { arm, peer } = pause(detail);
  detail.state.gateStatus = 'PASS';
  detail.state.pauseReason = 'budget_exceeded';
  arm.status = 'completed';
  delete arm.pauseReason;
  peer.maxTotalTokens = 1_000_000;
  await page.route('**/api/runs/current-trial/resume', route => route.fulfill({ status: 202, json: { ok: true } }));
  await page.goto(mission);
  await page.getByRole('button', { name: catalog.en.resumeRun }).click();
  const dialog = page.getByRole('alertdialog');
  const input = dialog.getByRole('spinbutton');
  const resume = dialog.getByRole('button', { name: catalog.en.resumeRun });
  await expect(input).toHaveAttribute('min', '1000001');
  await expect(resume).toBeDisabled();
  await input.fill('1000000');
  await expect(resume).toBeDisabled();
  await input.fill('1000001');
  await expect(resume).toBeEnabled();
  const request = page.waitForRequest('**/api/runs/current-trial/resume');
  await resume.click();
  expect((await request).postDataJSON()).toEqual({ maxTotalTokens: 1_000_001 });
});

test('partial task records and mobile run controls stay usable', async ({ page }) => {
  const { state } = await mockRuns(page);
  const [arm, peer] = Object.values(state.arms);
  Reflect.deleteProperty(arm.tasks[0], 'attempt');
  peer.tasks = [];
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto(mission);
  await expect(page.locator('.task-ruler')).toHaveCount(1);
  await expect(page.locator('.task-cell').first()).toHaveAccessibleName(/Attempts · 0$/);
  await expect(page.getByRole('button', { name: catalog.en.filterRuns })).toHaveCSS('height', '36px');
  await expect(page.locator('.run-header .heading-cluster')).toHaveCSS('gap', '5px');
  await layout(page);
});

test('notifications localize onboarding and omit empty event context', async ({ page }) => {
  const detail = await mockRuns(page);
  const event = { runId: detail.state.runId, ts: detail.state.createdAt, payload: {} };
  detail.recentEvents = [
    { ...event, seq: 1, type: 'run.status' },
    { ...event, seq: 2, type: 'task.status', armId: 'agent-default', taskId: 'onboarding' },
  ];
  await page.addInitScript(() => localStorage.setItem('daytwobench-locale', 'de'));
  await page.goto(mission);
  await page.getByRole('button', { name: catalog.de.runNotifications }).click();
  const notices = page.locator('.run-notices p');
  await expect(notices.first()).toContainText('agent-default · ' + catalog.de['api.onboarding']);
  await expect(notices.last().locator('br')).toHaveCount(0);
});
