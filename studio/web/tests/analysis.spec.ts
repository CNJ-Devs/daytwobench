import fs from 'node:fs';
import { gunzipSync } from 'node:zlib';
import { test, expect, type Page } from '@playwright/test';
import { catalog, locales, languageNames } from '../src/i18n/catalog';
import { button, check } from './checks';
import { useStudio } from './server';

const t = catalog.en;
const toggle = (p: Page, name: string) => p.getByRole('radio', { name, exact: true });
let base: string, ids: string[];
useStudio('analysis', ready => { ({ base, ids } = ready); });

test('reviews task-level evidence, switches slices and keeps local notes outside the verdict', async ({ page }) => {
  const run = base + '/api/runs/' + ids[0], verdict = async () => (await page.request.get(run + '/verdict')).json();
  const before = await verdict();
  const activity: string[] = [];
  page.on('request', q => { if (q.url().includes('/evidence/')) activity.push(q.url()); });
  await page.goto(base + '/?tab=evidence&run=' + ids[0]);
  const matrix = page.locator('.task-verdict');
  await expect(matrix.locator('tbody tr')).toHaveCount(2);
  await matrix.scrollIntoViewIfNeeded();
  await check(page, 'task-matrix');
  expect(activity).toHaveLength(0);
  await matrix.locator('.matrix-task').first().click();
  await expect(page.locator('.cross-result')).toHaveCount(2);
  await page.locator('.cross-result').first().getByRole('button', { name: t.evidenceTurns }).click();
  await expect(page.locator('.turn-timeline')).toContainText('ledger');
  expect(activity.some(a => a.endsWith('/diff'))).toBe(false);
  await button(page, t.starCell).click();
  await expect(button(page, t.starCell)).toHaveAttribute('aria-pressed', 'true');
  await page.locator('#analysis-note').fill('Review again');
  await button(page, t.saveCell).click();
  await expect(page.getByText(t.recordSaved)).toBeVisible();
  await toggle(page, t.codeDiff).click();
  await expect(page.locator('.analysis-diff')).toContainText('+export const task1');
  await check(page, 'task-diff');
  await page.keyboard.press('Escape');
  await toggle(page, t.matrixStarred).click();
  await expect(matrix.locator('tbody tr')).toHaveCount(1);
  await toggle(page, t.matrixFailures).click();
  await expect(matrix).toContainText(t.matrixEmpty);
  await toggle(page, t.sliceOwner).click();
  await expect(page.locator('.slice-summary')).toContainText(t.sliceExpected);
  await toggle(page, t.sliceTag).click();
  await expect(page.locator('.slice-summary')).toContainText('reporting');
  await button(page, t.runDetails).click();
  await page.getByLabel(t.runName, { exact: true }).fill('Repeatability sample');
  await page.getByRole('dialog').locator('input[name=tags]').fill('publication, demo');
  await button(page, t.saveNotes).click();
  await expect(page.getByText(t.recordSaved)).toBeVisible();
  await page.keyboard.press('Escape');
  await page.reload();
  await expect(page.locator('.run-picker')).toContainText('Repeatability sample');
  await toggle(page, t.matrixStarred).click();
  await matrix.locator('.matrix-cell').first().click();
  await expect(page.locator('#analysis-note')).toHaveValue('Review again');
  await page.keyboard.press('Escape');
  expect((await verdict()).verdictSha256).toBe(before.verdictSha256);
  await button(page, t.proofBlind).click();
  await expect(page.locator('main')).not.toContainText(/fixture[- ]alpha|agent.default|Repeatability sample|Review again/i, { useInnerText: true });
  await check(page);
});
test('delayed annotations cannot erase an existing note or acknowledge two overlapping writes', async ({ page }) => {
  const key = 'agent-default/task-01';
  const cells = { [key]: { starred: true, note: 'Read the receipt first' } };
  const reading = Promise.withResolvers<void>();
  const writing = Promise.withResolvers<void>();
  const writes: unknown[] = [];
  await page.route(base + '/api/runs/' + ids[1] + '/annotations', async route => {
    if (route.request().method() === 'GET') await reading.promise;
    else {
      const patch = route.request().postDataJSON();
      writes.push(patch);
      await writing.promise;
      cells[key].note = patch.note;
    }
    await route.fulfill({ json: cells });
  });
  await page.setViewportSize({ width: 320, height: 740 });
  await page.goto(base + '/?tab=evidence&run=' + ids[1]);
  await page.locator('.matrix-cell').first().click();
  const drawer = page.getByRole('dialog');
  const note = drawer.getByLabel(t.cellNote);
  await expect(drawer).toBeVisible();
  try {
    await expect(drawer.locator('.turn-timeline')).toContainText('ledger');
    await expect(note).not.toBeEditable();
    await expect(button(page, t.saveCell)).toBeDisabled();
  } finally { reading.resolve(); }
  await expect(note).toHaveValue(cells[key].note);
  await expect(button(page, t.starCell)).toHaveAttribute('aria-pressed', 'true');
  await note.fill('Reviewed');
  await button(page, t.saveCell).click();
  try {
    await expect.poll(() => writes.length).toBe(1);
    await expect(button(page, t.saveCell)).toBeDisabled();
    await expect(button(page, t.starCell)).toBeDisabled();
    await expect(note).not.toBeEditable();
    await check(page);
  } finally { writing.resolve(); }
  await expect(drawer.getByText(t.recordSaved)).toBeVisible();
  expect(writes).toEqual([{ armId: 'agent-default', taskId: 'task-01', note: 'Reviewed' }]);
  await page.keyboard.press('Escape');
  await page.locator('.matrix-cell').first().click();
  await expect(note).toHaveValue('Reviewed');
});

test('unavailable annotations leave the verdict readable and retry restores the editor', async ({ page }) => {
  let broken = true;
  await page.route(base + '/api/runs/' + ids[1] + '/annotations', route => broken
    ? route.fulfill({ status: 503, json: { error: 'Notes unavailable' } }) : route.continue());
  await page.goto(base + '/?tab=evidence&run=' + ids[1]);
  await page.locator('.matrix-cell').first().click();
  const drawer = page.getByRole('dialog');
  await expect(drawer.locator('.turn-timeline')).toContainText('ledger');
  await expect(drawer).toContainText('Notes unavailable');
  await expect(button(page, t.saveCell)).toBeDisabled();
  broken = false;
  await drawer.getByRole('button', { name: t.retry }).click();
  await expect(drawer.getByLabel(t.cellNote)).toBeEditable();
  await expect(button(page, t.saveCell)).toBeEnabled();
});

test('run metadata is read afresh after saving and reopening the drawer', async ({ page }) => {
  const meta = { name: 'Initial review', notes: '', tags: [] };
  await page.route(base + '/api/runs/' + ids[1] + '/meta', async route => {
    if (route.request().method() === 'PUT') Object.assign(meta, route.request().postDataJSON());
    await route.fulfill({ json: meta });
  });
  await page.goto(base + '/?tab=evidence&run=' + ids[1]);
  await button(page, t.runDetails).click();
  const name = page.getByLabel(t.runName, { exact: true });
  await expect(name).toHaveValue('Initial review');
  await name.fill('Edited name');
  await button(page, t.saveNotes).click();
  await expect(page.getByText(t.recordSaved)).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(page.getByRole('dialog')).toHaveCount(0);
  meta.name = 'Reviewed elsewhere';
  await button(page, t.runDetails).click();
  await expect(name).toHaveValue('Reviewed elsewhere');
  await check(page);
});

test('an old preflight result cannot approve changed limits', async ({ page }) => {
  const checked = Promise.withResolvers<void>();
  await page.route(base + '/api/preflight', async route => {
    await checked.promise;
    await route.fulfill({ json: { ready: true, findings: [], warnings: [], elapsedMs: 321 } });
  });
  await page.goto(base);
  await button(page, t.runLimits).click();
  const preflight = button(page, t.preflightRun);
  await preflight.click();
  const response = page.waitForResponse(base + '/api/preflight');
  try {
    await expect(preflight).toBeDisabled();
    await page.keyboard.press('Escape');
    await expect(page.getByRole('dialog')).toHaveCount(0);
    await button(page, t.runLimits).click();
  } finally { checked.resolve(); }
  await response;
  await expect(preflight).toBeEnabled();
  await expect(page.getByRole('dialog')).toContainText('321 ms');
  await page.locator('#maxTotalTokens').fill('4200');
  await expect(page.getByRole('dialog')).not.toContainText('321 ms');
});

test('a preflight completing after a configuration change cannot mark the new settings ready', async ({ page }) => {
  const checked = Promise.withResolvers<void>();
  await page.route(base + '/api/preflight', async route => {
    await checked.promise;
    await route.fulfill({ json: { ready: true, findings: [], warnings: [], elapsedMs: 921 } });
  });
  await page.goto(base);
  await button(page, t.runLimits).click();
  const preflight = button(page, t.preflightRun);
  const response = page.waitForResponse(base + '/api/preflight');
  await preflight.click();
  try {
    await expect(preflight).toBeDisabled();
    await page.keyboard.press('Escape');
    await page.locator('#autoApproveEscalations').click();
    await button(page, t.runLimits).click();
  } finally { checked.resolve(); }
  await response;
  await expect(preflight).toBeEnabled();
  await expect(page.getByRole('dialog').locator('.check-list')).toHaveCount(0);
});

test('an accepted suite retries only the failed detail read', async ({ page }) => {
  let submitted = 0;
  await page.route(base + '/api/suites', route => {
    submitted++;
    return route.fulfill({ json: {
      ready: true, started: true, requestedRuns: 3, eligibleRuns: 3, matrix: [], runIds: [ids[0]],
    } });
  });
  await page.route(base + '/api/runs/' + ids[0], route =>
    route.fulfill({ status: 503, json: { error: 'Details unavailable' } }), { times: 1 });
  await page.goto(base);
  await button(page, t.repeatTrials).click();
  const start = button(page, t.startTrials.replace('{n}', '3'));
  await start.click();
  const sheet = page.getByRole('dialog');
  await expect(sheet).toContainText('Details unavailable');
  await expect(start).toHaveCount(0);
  await expect(button(page, t.suitePreview)).toBeDisabled();
  await button(page, t.viewLive).click();
  await expect(page.locator('.run-header h1')).toBeVisible();
  expect(new URL(page.url()).searchParams.get('run')).toBe(ids[0]);
  expect(submitted).toBe(1);
});

test('a short report language code resolves identically in the preview, share link and export', async ({ page, context }) => {
  await context.grantPermissions(['clipboard-read', 'clipboard-write'], { origin: base });
  await page.goto(base + '/?tab=evidence&run=' + ids[1] + '&lang=zh&report=1&metrics=totalTokens');
  const metric = catalog['zh-CN']['metric.totalTokens'];
  await expect(page.locator('.report')).toContainText(metric);
  await button(page, t.viewCopy).click();
  const link = await page.evaluate(() => navigator.clipboard.readText());
  expect(new URL(link).searchParams.get('lang')).toBe('zh-CN');
  expect((await getViewFile(page, t.markdown)).data.toString()).toContain(metric);
});

test('filters candidate cards independently of the selected report and keeps tablet controls on one row', async ({ page }) => {
  await page.route(base + '/api/runs', async route => {
    const json = await (await route.fetch()).json();
    const second = json.runs.find((r: { runId: string }) => r.runId === ids[1]);
    second.trackId = 'other-track';
    second.config.model = 'other-model';
    await route.fulfill({ json });
  });
  await page.goto(base + '/?tab=evidence&evidence=boardTitle&runs=' + ids.slice(0, 2).join(','));
  const bar = page.locator('.report-filter'), cards = page.locator('.cards.scroller'), meta = page.locator('.selection-meta');
  const boxes = cards.getByRole('checkbox');
  await expect(boxes).toHaveCount(2);
  await expect(page.locator('.setup-banner')).toContainText(t.runs + ' · 2');
  const url = page.url();
  for (const width of [768, 540, 320]) {
    await page.setViewportSize({ width, height: 850 });
    const [filter, rail, summary] = await Promise.all([bar, cards, meta].map(el => el.boundingBox()));
    expect(filter!.y + filter!.height).toBeLessThanOrEqual(rail!.y);
    expect(rail!.y + rail!.height).toBeLessThanOrEqual(summary!.y);
    const left = await meta.locator('.selection-count').boundingBox(), right = await meta.locator('.aggregation').boundingBox();
    if (width >= 540) {
      expect(Math.abs(left!.y + left!.height / 2 - right!.y - right!.height / 2)).toBeLessThan(2);
      expect(left!.x + left!.width).toBeLessThanOrEqual(right!.x);
    } else expect(right!.y).toBeGreaterThanOrEqual(left!.y + left!.height);
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(width);
  }
  await expect(button(page, t.reportPrevious)).toBeDisabled();
  await button(page, t.reportNext).click();
  await expect(button(page, t.reportNext)).toBeDisabled();
  await expect(button(page, t.reportPrevious)).toBeEnabled();
  for (const [label, option] of [[t.track, 'other-track'], [t.model, 'other-model']]) {
    await bar.getByRole('combobox', { name: label }).click();
    await page.getByRole('option', { name: new RegExp(option) }).click();
    await expect(boxes).toHaveCount(1);
    await expect(meta.locator('.count')).toHaveText('2');
  }
  await bar.getByRole('searchbox').fill('no-such-run');
  await expect(boxes).toHaveCount(0);
  await expect(meta.locator('.count')).toHaveText('2');
  await expect(page.locator('.setup-banner')).toContainText(t.runs + ' · 2');
  expect(page.url()).toBe(url);
  await bar.getByRole('searchbox').fill('fixture-alpha');
  await expect(boxes).toHaveCount(1);
  await button(page, t.boardSelectAll).click();
  await expect(meta.locator('.count')).toHaveText('1');
  await button(page, t.reportAggregation).click();
  await expect(page.getByRole('dialog')).toContainText(t.viewMethod);
});

test('separates coincident chart labels and keeps them inside each plot', async ({ page }) => {
  await page.route(base + '/api/runs/' + ids[0] + '/verdict', async route => {
    const json = await (await route.fetch()).json();
    for (const id of Object.keys(json.arms)) {
      const arm = json.arms[id];
      arm.delivery.firstTryPassed = arm.delivery.totalTasks;
      arm.horizonSurvived = arm.delivery.totalTasks;
      Object.assign(arm.cost.benchmarkUsage, { uncachedInputTokens: 100, outputTokens: 10 });
    }
    await route.fulfill({ json });
  });
  await page.goto(base + '/?tab=evidence&run=' + ids[0]);
  const plots = page.locator('.plot-panel svg[role=img]');
  await expect(plots.locator('.plot-endpoint')).toHaveCount(3);
  for (const width of [320, 768, 1440]) {
    await page.setViewportSize({ width, height: 850 });
    await expect.poll(() => plots.evaluateAll(svgs => svgs.every(svg => {
      const bounds = svg.getBoundingClientRect();
      const labels = [...svg.querySelectorAll('text')].map(el => el.getBoundingClientRect());
      return labels.every((a, i) => a.left >= bounds.left && a.right <= bounds.right &&
        a.top >= bounds.top && a.bottom <= bounds.bottom && labels.slice(i + 1).every(b =>
          a.right <= b.left || b.right <= a.left || a.bottom <= b.top || b.bottom <= a.top));
    }))).toBe(true);
    expect(await page.locator('.bar-row').evaluateAll(rows => rows.length > 0 &&
      rows.every(row => row.scrollWidth <= row.clientWidth))).toBe(true);
  }
});

test('compares two runs, filters the leaderboard and downloads standalone reports without horizontal overflow', async ({ page }) => {
  await page.goto(base + '/?tab=evidence&evidence=compareRuns');
  await expect(page.locator('.run-delta tbody tr')).toHaveCount(2);
  await expect(page.locator('.comparisons').first()).toContainText('n.s.');
  await check(page, 'compare-runs');
  await toggle(page, t.boardTitle).click();
  await button(page, t.boardSelectAll).click();
  await expect(page.locator('.board-summary')).toContainText(t.matchedSetup);
  await expect(page.locator('.setup-banner')).toContainText('2');
  await check(page, 'leaderboard');
  const download = page.waitForEvent('download');
  await button(page, t.viewExport).click();
  await page.getByRole('menuitem', { name: 'HTML', exact: true }).click();
  const file = await (await download).path();
  const html = fs.readFileSync(file, 'utf8');
  await page.route(base + '/offline.html', r => r.fulfill({ contentType: 'text/html', body: html }));
  await page.goto(base + '/offline.html');
  await button(page, t.proofBlind).click();
  await expect(page.locator('main')).not.toContainText(/fixture[- ]alpha|agent.default/i);
  await check(page);
  await page.goto(base + '/?tab=evidence&evidence=boardTitle');
  await page.setViewportSize({ width: 365, height: 755 });
  await button(page, t.boardSelectAll).click();
  await expect(page.locator('.board-summary')).toBeVisible();
  await check(page, 'leaderboard-compact');
  await button(page, t.boardClear).click();
  await expect(page.locator('main')).toContainText(t.boardNoRuns);
});
test('keeps the matrix and comparisons readable in all six languages', async ({ page }) => {
  await page.goto(base);
  await page.setViewportSize({ width: 375, height: 825 });
  for (const locale of locales) {
    await page.evaluate(lang => localStorage.setItem('daytwobench-locale', lang), locale);
    await page.goto(base + '/?tab=evidence&run=' + ids[1]);
    await expect(page.locator('.task-verdict')).toContainText(catalog[locale].matrixTitle);
    await check(page);
    await toggle(page, catalog[locale].compareRuns).click();
    await expect(page.locator('.board-summary')).toContainText(catalog[locale].matchedSetup);
    await check(page);
  }
});

test('offers explicit repetition counts and preserves the ordinary single-run path', async ({ page }) => {
  await page.goto(base);
  await button(page, t.repeatTrials).click();
  const dialog = page.getByRole('dialog');
  await expect(dialog.getByRole('radio', { name: '3', exact: true })).toBeChecked();
  await dialog.getByRole('radio', { name: '5', exact: true }).click();
  await expect(dialog.getByRole('button', { name: 'Start 5 trials' })).toBeEnabled();
  await check(page);
  await page.keyboard.press('Escape');
  await expect(button(page, t.runBenchmark)).toBeEnabled();
});

test('preflights with independent per-workflow budgets and previews a multi-set queue', async ({ page }) => {
  await page.goto(base);
  await button(page, t.runLimits).click();
  await page.locator('#maxTotalTokens').fill('12000');
  await page.locator('#maxConsecutiveFailures').fill('5');
  const sent = page.waitForRequest(q => q.url().endsWith('/api/preflight'));
  await button(page, t.preflightRun).click();
  expect((await sent).postDataJSON()).toMatchObject({ maxTotalTokens: 12000, maxConsecutiveFailures: 5 });
  await expect(page.locator('[role=dialog] .check-list')).toContainText('ms');
  await check(page, 'run-limits');
  await page.keyboard.press('Escape');
  await button(page, t.repeatTrials).click();
  await page.locator('.suite-options label').filter({ hasText: 'second-ledger' }).click();
  await page.getByRole('checkbox', { name: t.suiteSkip }).check();
  await button(page, t.suitePreview).click();
  await expect(page.locator('.suite-preview .check-list')).toHaveCount(2);
  await expect(page.getByRole('dialog')).toContainText('6 independent runs');
  await check(page, 'suite-preview');
  await page.setViewportSize({ width: 360, height: 790 }); await check(page);
  await page.keyboard.press('Escape');
  await button(page, t.runLimits).click();
  await expect(page.locator('#maxTotalTokens')).toHaveValue('12000');
});

test('previews and clears build caches without changing the signed-off results in any locale', async ({ page }) => {
  const digest = async () => (await (await page.request.get(base + '/api/runs/' + ids[1] + '/verdict')).json()).verdictSha256;
  const before = await digest();
  await page.goto(base);
  await page.setViewportSize({ width: 375, height: 800 });
  for (const locale of locales) {
    const strings = catalog[locale];
    await page.evaluate(lang => localStorage.setItem('daytwobench-locale', lang), locale);
    await page.goto(base + '/?tab=live&run=' + ids[1]);
    await expect(page.locator('.run-operations')).toBeVisible();
    await check(page, locale === 'en' ? 'live-compact' : undefined);
    await button(page, strings.reviewStorage).click();
    const action = button(page, strings.pruneTitle);
    await expect(action).toBeEnabled(); await check(page);
    if (locale === 'zh-CN') {
      await action.click();
      await expect(page.locator('.run-operations [role=status]')).toContainText(strings.cacheCleaned.split('{')[0].trim());
    } else await page.keyboard.press('Escape');
  }
  expect(before).toBeTruthy(); expect(await digest()).toEqual(before);
});

test('previews a 2 × 2 × 2 grid without spending tokens, then changes the leaderboard pivot', async ({ page }) => {
  await page.goto(base);
  await button(page, t.repeatTrials).click();
  const dialog = page.getByRole('dialog');
  for (const id of ['trackIds', 'modelIds', 'profileIds']) {
    const group = dialog.locator('[data-axis=' + id + ']');
    await group.getByRole('checkbox', { checked: false }).first().check();
    await expect(group.getByRole('checkbox', { checked: true })).toHaveCount(2);
  }
  await dialog.getByRole('radio', { name: '1', exact: true }).click();
  const pending = page.waitForResponse(r => r.url().endsWith('/api/suites'));
  await button(page, t.suitePreview).click();
  const matrix = await (await pending).json();
  expect(matrix).toMatchObject({ started: false, dryRun: true, requestedRuns: 8, eligibleRuns: 8 });
  await expect(page.locator('.suite-preview .check-list')).toHaveCount(8);
  await check(page, 'experiment-matrix');
  await page.keyboard.press('Escape');
  expect((await (await page.request.get(base + '/api/runs')).json()).runs).toHaveLength(2);
  await page.goto(base + '/?tab=evidence&evidence=boardTitle');
  await button(page, t.boardSelectAll).click();
  await expect(page.locator('.experiment-pivot')).toContainText('ledger-fixture');
  for (const [label, value] of [[t.pivotModel, 'gpt-6.3-astra'], [t.pivotProfile, 'strict-po'],
    [t.pivotHarness, 'codex-cli'], [t.pivotTrack, 'ledger-fixture']]) {
    await toggle(page, label).click();
    await expect(page.locator('.experiment-pivot table')).toContainText(value);
    await check(page, label === t.pivotModel ? 'model-pivot' : label === t.pivotHarness ? 'harness-pivot' : undefined);
  }
  await page.setViewportSize({ width: 340, height: 760 });
  await toggle(page, t.pivotProfile).click();
  await check(page);
});

test('keeps automatic approval opt-in, visible and reviewable on Live and Evidence', async ({ page }) => {
  await page.goto(base);
  const setting = page.getByRole('switch', { name: t.escalationSwitch });
  await expect(setting).not.toBeChecked();
  await setting.click();
  await expect(setting).toBeChecked();
  await expect(page.getByText(t.compat_automatic, { exact: false })).toBeVisible();
  await button(page, t.runLimits).click();
  const sent = page.waitForRequest(q => q.url().endsWith('/api/preflight'));
  await button(page, t.preflightRun).click();
  expect((await sent).postDataJSON()).toMatchObject({ autoApproveEscalations: true });
  await page.keyboard.press('Escape');
  for (const tab of ['live', 'evidence']) {
    await page.goto(base + '/?tab=' + tab + '&run=' + ids[0]);
    const audit = page.locator('.approval-history');
    await expect(audit.locator('.approval-state strong')).toHaveText([t.autoOn, '1']);
    await audit.getByRole('button').click();
    await expect(audit).toContainText('Should archived accounts appear');
    await expect(audit).toContainText('auto_approved');
    await expect(audit).toContainText('within the scope of the current ticket');
    await check(page, tab === 'evidence' ? 'approval-review' : undefined);
  }
});

test('branches from an audited decision and compares the new evidence with the untouched source', async ({ page }) => {
  const source = ids[0], api = base + '/api/runs/' + source;
  const before = await (await page.request.get(api + '/verdict')).json();
  const decision = 'Exclude archived accounts from this export.';
  await page.goto(base + '/?tab=evidence&run=' + source);
  await button(page, t.branchRun).click();
  const dialog = page.getByRole('dialog', { name: t.branchRun });
  await expect(dialog.locator('.branch-prior')).toContainText('Should archived accounts');
  const field = dialog.getByRole('textbox', { name: t.branchOptional });
  await field.fill('Draft');
  const pick = dialog.getByRole('combobox', { name: t.branchNode });
  await pick.click();
  await page.getByRole('option', { name: /Summarize active balances/ }).click();
  await expect(field).toHaveValue('');
  await expect(dialog.locator('.branch-prior')).toHaveCount(0);
  await pick.click();
  await page.getByRole('option', { name: /Export active accounts/ }).click();
  await field.fill(decision);
  await check(page, 'branch');
  const launched = page.waitForResponse(r => r.url() === api + '/branch-resume');
  await button(page, t.branchStart).click();
  const response = await launched;
  expect(response.status()).toBe(201);
  const run = await response.json();
  expect(run.branchedFrom).toEqual({ runId: source, armId: 'agent-default', fromTaskId: 'task-01', decisionOverrideApplied: true });
  await expect(page).toHaveURL(new RegExp('run=' + run.runId));
  await expect(page.locator('.branch-origin')).toContainText(t.branchApplied);
  const compare = page.getByRole('link', { name: t.branchPair });
  await expect(compare).toBeVisible({ timeout: 20000 });
  await check(page);
  await page.getByRole('link', { name: t.viewResults }).click();
  await page.locator('.approval-history').getByRole('button', { name: t.branchOverride }).click();
  await expect(page.locator('.approval-history')).toContainText(decision);
  await expect(page.locator('.approval-history article').filter({ hasText: decision })).toHaveCount(2);
  await expect(page.locator('.approval-state strong')).toHaveText([t.autoOn, '0']);
  await page.setViewportSize({ width: 340, height: 780 });
  await check(page);
  const paired = page.waitForRequest(r => r.url().endsWith('/api/aggregate'));
  await compare.click();
  expect((await paired).postDataJSON()).toEqual({ runs: [source, run.runId], includeView: true });
  await expect(page.locator('.run-delta')).toBeVisible();
  expect((await (await page.request.get(api + '/verdict')).json()).verdictSha256).toBe(before.verdictSha256);
  await check(page);
});

test('publishes a self-contained six-language benchmark site, accessible plots and a booktabs archive', async ({ page, context }) => {
  test.setTimeout(75_000);
  const launched = await page.request.post(base + '/api/runs', { data: { trackId: 'second-ledger', arms: ['agent-default', 'fixture-alpha'],
    skipGate: true, autoApproveEscalations: true, reworkEnabled: false, handoffQaEnabled: false } });
  expect(launched.status()).toBe(201);
  const other = (await launched.json()).runId;
  await expect.poll(async () => (await (await page.request.get(base + '/api/runs/' + other + '/status')).json()).hasVerdict,
    { timeout: 20000 }).toBe(true);
  await page.goto(base + '/?tab=evidence&evidence=boardTitle');
  await button(page, t.boardSelectAll).click();
  await expect(page.locator('.experiment-pivot')).toContainText('second-ledger');
  const download = async (label: string) => {
    const saved = page.waitForEvent('download');
    await button(page, t.viewExport).click();
    await page.getByRole('menuitem', { name: label, exact: true }).click();
    const file = await saved;
    return { name: file.suggestedFilename(), data: fs.readFileSync(await file.path()) };
  };
  const assets = await download(t.assetsExport);
  expect(assets.name).toBe('daytwobench-assets.tar.gz');
  const tar = gunzipSync(assets.data).toString();
  expect(tar).toContain('workflow-by-harness.tex');
  for (const name of ['repro-manifest.json', 'horizon-survival.svg', 'maintenance-tax.svg',
    'pareto.svg', 'leaderboard.tex', 'paired-tests.tex'])
    expect(tar).toContain(name);
  const site = await download(t.siteExport);
  expect(site.name).toBe('index.html');
  const requests: string[] = [], errors: string[] = [];
  page.on('pageerror', error => errors.push(error.message));
  await page.route('**/*', route => {
    if (route.request().url() === base + '/index.html') return route.fulfill({ contentType: 'text/html', body: site.data });
    requests.push(route.request().url());
    return route.abort();
  });
  await context.grantPermissions(['clipboard-read', 'clipboard-write'], { origin: base });
  await page.goto(base + '/index.html');
  await context.setOffline(true);
  try {
    await expect(page.getByRole('heading', { level: 1 })).toHaveText(t.pubStudy);
    await expect(page.locator('main figure svg')).toHaveCount(3);
    const rightEdges = await page.locator('main section.box > .measurements thead th:nth-child(2)').evaluateAll(
      cells => cells.map(cell => Math.round(cell.getBoundingClientRect().right)).filter(x => x > 0));
    expect(rightEdges.length).toBeGreaterThan(1);
    expect(new Set(rightEdges).size).toBe(1);
    await expect(page.locator('#languages button')).toHaveText(Object.values(languageNames));
    await check(page, 'site');
    await button(page, t.pivotModel).click();
    await expect(page.locator('.pivot')).toContainText('gpt-6.3-astra');
    await button(page, t.pivotHarness).click();
    await expect(page.locator('.pivot table')).toContainText('codex-cli');
    await check(page);
    await button(page, t.pivotProfile).click();
    await expect(page.locator('.pivot')).toContainText('strict-po');
    await button(page, 'second-ledger@0.1.0').click();
    await expect(page.locator('.run-block')).toHaveCount(1);
    await page.locator('.run-block > summary').click();
    await expect(page.locator('.run-block .run-matrix table tbody tr')).toHaveCount(2);
    await expect(page.locator('.run-block .run-values')).toContainText(t['metric.totalTokens']);
    await page.locator('.run-block .copy').click();
    await expect(page.locator('.run-block .message')).toHaveText(t.pubCopied);
    expect(await page.evaluate(() => navigator.clipboard.readText())).toContain(other + '.tar.gz --regrade --tracks-dir ./tracks --sandbox seatbelt');
    await page.locator('.plots + details > summary').click();
    await expect(page.locator('.plots + details table')).toHaveCount(3);
    await button(page, t.pubTheme).click();
    await expect(page.locator('html')).toHaveClass('dark');
    await check(page, 'site-dark');
    await page.setViewportSize({ width: 352, height: 803 });
    for (const locale of locales) {
      await button(page, languageNames[locale]).click();
      await expect(page.locator('html')).toHaveAttribute('lang', locale);
      await expect(page.getByRole('heading', { level: 1 })).toHaveText(catalog[locale].pubStudy);
      await expect(page.locator('.run-block')).toHaveAttribute('open', '');
      await check(page, locale === 'zh-CN' ? 'site-compact' : undefined);
    }
    expect(errors).toEqual([]);
    expect(requests).toEqual([]);
  } finally { await context.setOffline(false); }
});

const filter = (page: Page, dimension: 'arms' | 'metrics') => page.locator('.view-filter[data-filter=' + dimension + ']');
const only = (page: Page, id: string) => page.locator('[data-option="' + id + '"]').getByRole('button', { name: /^Only · / });
const checkItem = (page: Page, id: string) => page.locator('[data-option="' + id + '"] [role=checkbox]');
const chooseBaseline = (page: Page) => page.getByRole('combobox', { name: t.viewBaseline, exact: true });
async function getViewFile(page: Page, name: string) {
  await button(page, t.viewExport).click();
  const saving = page.waitForEvent('download');
  await page.getByRole('menuitem', { name, exact: true }).click();
  const dl = await saving;
  return { name: dl.suggestedFilename(), data: fs.readFileSync(await dl.path()) };
}
test('counts each task once per tag and falls back to an available slice after changing arms', async ({ page }) => {
  const api = base + '/api/runs/' + ids[1] + '/verdict';
  await page.route(api, async route => {
    const report = await (await route.fetch()).json();
    const tagged = report.arms['agent-default'], phased = report.arms['fixture-alpha'];
    delete tagged.epochs;
    const results = tagged.delivery.taskResults;
    results['task-01'].passed = false;
    Object.assign(results['task-01'].observation, { tags: ['billing', 'billing', 'export'], uncachedTokens: 11 });
    Object.assign(results['task-02'].observation, { tags: ['export', 'billing'], uncachedTokens: 23 });
    for (const id of Object.keys(results)) delete phased.delivery.taskResults[id].observation;
    const totals = { uncachedTokens: 4, totalTokens: 8, elapsedMs: 10 };
    phased.epochs = [{ id: 'e1', title: 'First phase', taskIds: Object.keys(results), firstTryPassed: 2,
      firstTryRate: 1, totals, means: totals, delta: { uncachedTokens: null }, changeRate: { uncachedTokens: null } }];
    await route.fulfill({ json: report });
  });
  const section = page.locator('.slice-summary');
  const chooseArm = async (id: string) => {
    await filter(page, 'arms').click();
    await only(page, id).click();
    await page.keyboard.press('Escape');
  };
  await page.goto(base + '/?tab=evidence&run=' + ids[1]);
  await expect(toggle(page, t.sliceEpoch)).toBeChecked();
  await chooseArm('agent-default');
  await expect(toggle(page, t.sliceOwner)).toBeChecked();
  await toggle(page, t.sliceTag).click();
  await expect(section.getByRole('rowheader')).toHaveText(['billing', 'export']);
  await expect(section.locator('tbody tr td:nth-child(3)')).toHaveText(['1 / 2', '1 / 2']);
  await expect(section.locator('tbody tr td:nth-child(4)')).toHaveText(['34', '34']);
  await button(page, t.proofBlind).click();
  await expect(toggle(page, t.sliceTag)).toHaveCount(0);
  await expect(section).not.toContainText('billing');
  await expect(toggle(page, t.sliceOwner)).toBeChecked();
  await button(page, t.proofReveal).click();
  await expect(toggle(page, t.sliceTag)).toBeChecked();
  await button(page, t.viewReset).click();
  await chooseArm('fixture-alpha');
  await expect(toggle(page, t.sliceEpoch)).toBeChecked();
  await expect(section).toContainText('First phase');
  await expect(toggle(page, t.sliceOwner)).toHaveCount(0);
  await page.setViewportSize({ width: 320, height: 740 });
  await check(page);
});

test('filters arms and metrics immediately, switches baselines, restores a shared report and keeps the verdict immutable', async ({ page, context }) => {
  test.setTimeout(75_000);
  const url = base + '/?tab=evidence&run=' + ids[0];
  const api = base + '/api/runs/' + ids[0];
  const before = await (await page.request.get(api + '/verdict')).text();
  await context.grantPermissions(['clipboard-read', 'clipboard-write'], { origin: base });
  await page.goto(url);
  await expect(filter(page, 'arms')).toContainText('2/2');
  await expect(chooseBaseline(page)).toContainText('Agent Default');
  await check(page, 'report-view');
  await filter(page, 'metrics').click();
  const panel = page.locator('.view-picker');
  await expect(panel.getByRole('searchbox')).toBeFocused();
  await check(page, 'metric-picker');
  await panel.getByRole('searchbox').fill('totalTokens');
  await expect(panel.locator('[data-option]')).toHaveCount(1);
  await only(page, 'totalTokens').click();
  await expect(panel).toBeVisible();
  await expect(page.locator('.metric-table tbody tr')).toHaveCount(1);
  await expect(page.locator('.metric-table [data-metric=totalTokens]')).toBeVisible();
  await expect(checkItem(page, 'totalTokens')).toHaveAttribute('aria-disabled', 'true');
  await checkItem(page, 'totalTokens').press('Space');
  await expect(checkItem(page, 'totalTokens')).toBeChecked();
  await panel.getByRole('searchbox').fill('firstTryRate');
  await panel.getByRole('searchbox').press('ArrowDown');
  await expect(checkItem(page, 'firstTryRate')).toBeFocused();
  await page.keyboard.press('Space');
  await expect(page.locator('.metric-table tbody tr')).toHaveCount(2);
  await page.keyboard.press('Escape');
  await expect(filter(page, 'metrics')).toBeFocused();
  await chooseBaseline(page).click();
  await page.getByRole('option', { name: 'Fixture Alpha' }).click();
  await expect(page.locator('.metric-table thead').first().locator('th').nth(1)).toContainText('Fixture Alpha');
  await expect(page.locator('.metric-delta')).toHaveCount(2);
  await check(page, 'selected-results');
  await filter(page, 'arms').click();
  await check(page, 'arm-picker');
  await checkItem(page, 'fixture-alpha').click();
  await expect(chooseBaseline(page)).toContainText('Agent Default');
  await expect(chooseBaseline(page)).toBeDisabled();
  await expect(page.locator('.metric-delta')).toHaveCount(0);
  await page.keyboard.press('Escape');
  await expect(page.locator('.view-report')).not.toContainText('Fixture Alpha');
  await button(page, t.report).click();
  await expect(page.locator('.report')).toContainText('Agent Default');
  await expect(page.locator('.report')).not.toContainText('Fixture Alpha');
  await button(page, t.viewCopy).click();
  const link = await page.evaluate(() => navigator.clipboard.readText());
  const params = new URL(link).searchParams;
  expect(params.get('run')).toBe(ids[0]);
  expect(params.get('metrics')).toBe('firstTryRate,totalTokens');
  expect(params.get('arms')).toBe('agent-default');
  expect(params.get('report')).toBe('1');
  expect(params.get('lang')).toBe('en');
  await page.goto(link);
  await page.reload();
  await expect(page.locator('.report')).toContainText(t['metric.totalTokens']);
  await expect(page.locator('.report')).not.toContainText(t['metric.assertionPassRate']);
  await expect(page.getByRole('link', { name: t.viewJson })).toHaveAttribute('href', /\/view\?arms=agent-default/);
  const projected = await getViewFile(page, t.viewJson);
  const parsed = JSON.parse(projected.data.toString());
  expect(parsed.view).toMatchObject({ arms: ['agent-default'], metrics: ['firstTryRate', 'totalTokens'], totalArms: 2 });
  expect(Object.keys(parsed.rows[0].metrics)).toEqual(['firstTryRate', 'totalTokens']);
  expect(parsed.sources[0].sourceVerdictSha256).toBe(JSON.parse(before).verdictSha256);
  const csv = (await getViewFile(page, 'CSV')).data.toString();
  expect(csv.split('\n')).toHaveLength(3);
  expect(csv).not.toMatch(/fixture-alpha|metric\.assertionPassRate/);
  const md = (await getViewFile(page, t.markdown)).data.toString();
  expect(md).toContain(t['metric.totalTokens']);
  expect(md).not.toMatch(/Fixture Alpha|fixture-alpha/);
  await button(page, t.proofBlind).click();
  await expect(page.locator('main')).not.toContainText(/fixture[- ]alpha|agent.default/i, { useInnerText: true });
  await expect(page.locator('.metric-table thead').first()).toContainText('Entry 1');
  await expect(page.locator('.view-toolbar, .metric-delta')).toHaveCount(0);
  await button(page, t.proofReveal).click();
  await button(page, t.viewReset).click();
  await expect(page).not.toHaveURL(/arms=|metrics=|baseline=/);
  await expect(page.locator('.report')).toContainText('Fixture Alpha');
  expect(await (await page.request.get(api + '/verdict')).text()).toBe(before);
  await page.goto(url + '&metrics=removedMetric');
  await expect(page.locator('main')).toContainText(t.viewInvalid);
  await expect(page.locator('.metric-groups')).toHaveCount(0);
  await button(page, t.viewReset).click();
  await expect(page.locator('.metric-groups')).toBeVisible();
});

test('an empty search preserves the last metric and keyboard focus on a narrow screen', async ({ page }) => {
  await page.setViewportSize({ width: 320, height: 720 });
  await page.goto(base + '/?tab=evidence&run=' + ids[0] + '&arms=agent-default&metrics=totalTokens');
  const picker = filter(page, 'metrics');
  await expect(picker).toBeVisible();
  const before = page.url();
  await picker.click();
  const panel = page.locator('.view-picker');
  const input = panel.getByRole('searchbox');
  await input.fill('no-such-metric-9');
  await expect(panel.getByText(t.viewNoMatches, { exact: true })).toBeVisible();
  await expect(panel.locator('[data-option]')).toHaveCount(0);
  await input.press('ArrowDown');
  await expect(input).toBeFocused();
  await check(page);
  await input.clear();
  await input.press('Escape');
  await expect(picker).toBeFocused();
  await picker.press('Enter');
  await expect(input).toHaveValue('');
  await expect(checkItem(page, 'totalTokens')).toBeChecked();
  await expect(checkItem(page, 'totalTokens')).toHaveAttribute('aria-disabled', 'true');
  await page.keyboard.press('Escape');
  await expect(page).toHaveURL(before);
  const compact = page.locator('.metric-stack [data-metric]');
  await expect(compact).toHaveCount(1);
  await expect(compact).toHaveAttribute('data-metric', 'totalTokens');
  await expect(compact.locator('dt')).toHaveText('Agent Default');
  await page.setViewportSize({ width: 1440, height: 900 });
  await expect(page.locator('.metric-table tbody tr')).toHaveCount(1);
  await expect(page.locator('.metric-table tbody tr')).toHaveAttribute('data-metric', 'totalTokens');
  await expect(compact).toHaveCount(0);
  await expect(page).toHaveURL(before);
});

test('a conflicting baseline link never silently broadens the report or changes the source verdict', async ({ page }) => {
  const id = ids[0];
  const api = base + '/api/runs/' + id + '/verdict';
  const original = await (await page.request.get(api)).text();
  const url = base + '/?tab=evidence&run=' + id + '&arms=agent-default&metrics=totalTokens';
  for (const conflict of ['&baseline=fixture-alpha', '&baseline=agent-default&baseline=agent-default']) {
    await page.goto(url + conflict);
    await expect(page.locator('main')).toContainText(t.viewInvalid);
    await expect(page.locator('.metric-table, .view-toolbar')).toHaveCount(0);
    await expect(button(page, t.viewExport)).toHaveCount(0);
    await button(page, t.viewReset).click();
    await expect(filter(page, 'arms')).toContainText('2/2');
    expect(new URL(page.url()).searchParams.get('run')).toBe(id);
    await expect(page).not.toHaveURL(/arms=|metrics=|baseline=/);
  }
  expect(await (await page.request.get(api)).text()).toBe(original);
  await check(page);
});

test('exports every recorded metric after restoring the full view', async ({ page }) => {
  const id = ids[0], url = base + '/api/runs/' + id;
  const data = await (await page.request.get(url + '/view?catalog=1')).json();
  const keys = data.metrics.map((m: { id: string }) => 'metric.' + m.id);
  await page.goto(base + '/?tab=evidence&run=' + id + '&metrics=firstTryRate');
  await button(page, t.viewReset).click();
  await expect(page).not.toHaveURL(/metrics=/);
  const csv = (await getViewFile(page, 'CSV')).data.toString();
  expect(csv.split('\r\n')[0].split(',').filter(k => k.startsWith('metric.'))).toEqual(keys);
  const jsonl = (await getViewFile(page, 'JSONL')).data.toString().trim().split('\n').map(s => JSON.parse(s));
  expect(jsonl).toHaveLength(data.arms.length);
  for (const row of jsonl) {
    expect(Object.keys(row).filter(k => k.startsWith('metric.'))).toEqual(keys);
    expect(row.selectedMetrics).toBe(row.totalMetrics);
    expect(row.selectedArms).toBe(row.totalArms);
    expect(row.audit).toBeTruthy();
  }
});

test('keeps self-checks private to each selected arm in a shared Markdown report', async ({ page }) => {
  await page.goto(base + '/?tab=evidence&run=' + ids[0] + '&arms=agent-default&metrics=bareTodos&report=1');
  const report = page.locator('.report');
  const details = report.locator('.disclosure');
  await expect(details).toHaveCount(1);
  await expect(details).toContainText('Agent Default');
  await expect(report).not.toContainText('Fixture Alpha');
  await expect(report.getByRole('table')).toHaveCount(0);
  await details.getByRole('button').click();
  await expect(details.getByRole('table')).toContainText(t['metric.bareTodos']);
  await expect(details.getByRole('table')).not.toContainText(t['metric.totalTokens']);
  await check(page);
});

test('keeps ordered run links and exports scoped offline sites and publication assets', async ({ page, context }) => {
  test.setTimeout(75_000);
  const selected = ids.slice(0, 2).reverse();
  const link = base + '/?tab=evidence&evidence=compareRuns&runs=' + selected.join(',') + '&arms=fixture-alpha&metrics=totalTokens';
  await context.grantPermissions(['clipboard-read', 'clipboard-write'], { origin: base });
  const fetches: string[] = [];
  page.on('request', req => { if (req.url().endsWith('/api/aggregate')) fetches.push(req.postData()!); });
  await page.goto(link);
  await expect(page.locator('.board-summary')).toContainText(t['metric.totalTokens']);
  expect(JSON.parse(fetches[0]).runs).toEqual(selected);
  await expect(page.locator('.run-delta,.comparisons,.experiment-pivot')).toHaveCount(0);
  await filter(page, 'arms').click();
  await button(page, t.viewAll).click();
  await page.keyboard.press('Escape');
  expect(fetches).toHaveLength(1);
  await chooseBaseline(page).click();
  await page.getByRole('option', { name: 'Fixture Alpha' }).click();
  await button(page, t.viewCopy).click();
  const copy = await page.evaluate(() => navigator.clipboard.readText());
  expect(new URL(copy).searchParams.get('runs')).toBe(selected.join(','));
  expect(new URL(copy).searchParams.get('baseline')).toBe('fixture-alpha');
  await toggle(page, t.singleRun).click();
  await expect(page).not.toHaveURL(/metrics=|baseline=|runs=/);
  await page.goBack();
  await expect(chooseBaseline(page)).toContainText('Fixture Alpha');
  await expect(page.locator('.metric-table tbody tr')).toHaveCount(1);
  await page.goto(link.replace('compareRuns', 'boardTitle'));
  await expect(page.locator('.board-summary')).toContainText('Fixture Alpha');
  await expect(page.locator('.board-summary')).not.toContainText('Agent Default');
  const pack = gunzipSync((await getViewFile(page, t.assetsExport)).data).toString();
  expect(pack).toContain('metric-totalTokens.svg');
  expect(pack).not.toMatch(/agent-default|Agent Default|pareto.svg|horizon-survival.svg|firstTryRate/);
  const site = await getViewFile(page, t.siteExport);
  expect(site.data.toString()).not.toMatch(/agent-default|Agent Default|<select/);
  await page.route(base + '/selected.html', route => route.fulfill({ contentType: 'text/html', body: site.data }));
  await page.goto(base + '/selected.html');
  await expect(page.locator('main')).toContainText(t['metric.totalTokens']);
  await expect(page.locator('main')).not.toContainText(t['metric.firstTryRate']);
  await expect(page.locator('main .plots,main .pivot')).toHaveCount(0);
  const block = page.locator('.run-block').first();
  await expect(block.locator('summary').first()).toContainText(t.viewPerRun);
  await block.locator('summary').first().click();
  await expect(block.locator('.run-values table tbody tr')).toHaveCount(1);
  await expect(block.locator('.run-values')).toContainText(t['metric.totalTokens']);
  await expect(block.locator('.run-matrix')).toHaveCount(0);
  await check(page, 'selected-site');
  await button(page, languageNames['zh-CN']).click();
  await expect(page.locator('main')).toContainText(catalog['zh-CN']['metric.totalTokens']);
  await page.setViewportSize({ width: 320, height: 755 });
  await check(page);
  await page.goto(link.replace(selected[0], 'missing-run'));
  await expect(page.locator('main')).toContainText(t.viewInvalidRuns);
  await expect(page.locator('.board-summary')).toHaveCount(0);
  await button(page, t.viewReset).click();
  await expect(page.locator('.board-summary')).toBeVisible();
});

test('makes both selection menus and published links accessible across six locales at 320 pixels', async ({ page }) => {
  test.setTimeout(90_000);
  await page.goto(base);
  await page.setViewportSize({ width: 320, height: 790 });
  for (const [i, locale] of locales.entries()) {
    await page.evaluate(({ locale, dark }) => {
      localStorage.setItem('daytwobench-locale', locale); localStorage.setItem('daytwobench-theme', dark ? 'dark' : 'light');
    }, { locale, dark: i % 2 === 1 });
    await page.goto(base + '/?tab=evidence&run=' + ids[1] + '&metrics=firstTryRate,totalTokens&baseline=fixture-alpha');
    await expect(filter(page, 'metrics')).toContainText(catalog[locale].viewMetrics);
    await check(page, locale === 'zh-CN' ? 'selected-compact' : undefined);
    await filter(page, i % 2 === 0 ? 'arms' : 'metrics').click();
    await expect(page.locator('.view-picker')).toBeVisible();
    await check(page);
    await page.keyboard.press('Escape');
    await button(page, catalog[locale].viewExport).click();
    await expect(page.getByRole('menuitem', { name: catalog[locale].siteExport })).toBeVisible();
    await check(page);
    await page.keyboard.press('Escape');
  }
});

test('translates a failed API request from its code, parameters and compatibility findings', async ({ page }) => {
  let finding: object | undefined;
  await page.route('**/api/tracks/*/gate', route => route.fulfill({ status: 400, json: finding
    ? { error: 'Untranslated response', code: 'incompatible', findings: [finding] }
    : { error: 'Untranslated response', code: 'error.invalidField', params: { field: 'title' } } }));
  await page.goto(base);
  const preflight = async () => {
    await button(page, t.preflightMenu).click();
    await page.getByRole('menuitem', { name: t.staticPreflight }).click();
  };
  await preflight();
  await expect(page.getByRole('alert')).toContainText(t['error.invalidField'].replace('{field}', 'title'));
  finding = { code: 'set_missing', detail: 'demo-set' };
  await preflight();
  await expect(page.getByRole('alert')).toContainText(t.compat_set_missing + ' · demo-set');
  finding = { code: 'sandbox_unavailable', detail: 'Untranslated response',
    diagnostic: { code: 'docker_image', params: { image: 'local:test' } } };
  await preflight();
  await expect(page.getByRole('alert')).toContainText(t.dockerMissing.replace('{image}', 'local:test'));
  await expect(page.locator('main')).not.toContainText('Untranslated response');
});

for (const pooled of [false, true]) test('refreshes externally regraded scores in ' + (pooled ? 'RunAnalysis' : 'Evidence'), async ({ page }) => {
  let changed = false;
  const id = ids[0];
  await page.route(base + '/api/runs', async route => {
    const json = await (await route.fetch()).json();
    const run = json.runs.find((r: { runId: string }) => r.runId === id);
    run.verdictSha256 = (changed ? 'b' : 'a').repeat(64);
    await route.fulfill({ json });
  });
  const endpoint = pooled ? '/api/aggregate' : '/api/runs/' + id + '/verdict';
  await page.route(base + endpoint, async route => {
    const json = await (await route.fetch()).json();
    if (changed) {
      if (pooled) Object.assign(json.standings[0], { passed: 1, rate: 0.5 });
      else json.arms['agent-default'].delivery.taskResults['task-01'].passed = false;
    }
    await route.fulfill({ json });
  });
  await page.goto(base + '/?tab=evidence&' + (pooled ? 'evidence=boardTitle&runs=' : 'run=') + id);
  const score = page.locator(pooled ? '.board-summary tbody tr:first-child td:first-of-type' : '.task-verdict thead small').first();
  await expect(score).toContainText('100%');
  changed = true;
  await page.evaluate(() => window.dispatchEvent(new Event('daytwobench:refresh')));
  await expect(score).toContainText('50%');
});

test('ignores inherited Live arm names', async ({ page }) => {
  const errors: Error[] = [];
  page.on('pageerror', error => errors.push(error));
  await page.goto(base + '/?tab=live&run=' + ids[0] + '&arm=constructor&task=task-01');
  await expect(page.locator('.run-header h1')).toBeVisible();
  await expect(page.locator('.selection-banner')).toContainText('task-01');
  expect(errors).toEqual([]);
});

const refreshCatalog = (page: Page) => page.evaluate(() => window.dispatchEvent(new Event('daytwobench:refresh')));

test('hides disabled evolution measurements and plots in the default evidence view', async ({ page }) => {
  await page.route(base + '/api/runs/' + ids[0] + '/verdict', async route => {
    const json = await (await route.fetch()).json();
    json.disabledMetrics = ['uncachedTokens', 'horizonSurvived', 'selfReworkChurn'];
    await route.fulfill({ json });
  });
  await page.goto(base + '/?tab=evidence&run=' + ids[0]);
  const header = page.locator('.evolution thead');
  await expect(header).toContainText(t.blastRadius);
  await expect(header).not.toContainText(t.selfChurn);
  await expect(header).not.toContainText(t.horizonSurvival);
  await expect(page.locator('.plot-panel')).toHaveCount(0);
  await expect(page.locator('.evolution tbody tr').first().locator('td')).toHaveCount(3);
  await check(page);
});

test('keeps an unsent decision while the run catalog is temporarily unavailable', async ({ page }) => {
  const id = ids[0];
  await page.route(base + '/api/runs/' + id, async route => {
    const json = await (await route.fetch()).json();
    Object.assign(json.state.arms['agent-default'].tasks[0], { status: 'awaiting_human',
      pendingQuestion: { id: 'pending-1', question: 'Confirm scope?', timestamp: json.state.createdAt, source: 'human' } });
    await route.fulfill({ json });
  });
  await page.goto(base + '/?tab=live&run=' + id);
  const draft = page.locator('#reply-pending-1');
  await draft.fill('Keep archived accounts private.');
  await page.route(base + '/api/runs', route => route.fulfill({ status: 503, json: { error: 'Catalog offline' } }), { times: 1 });
  await refreshCatalog(page);
  await expect(page.locator('.server-label')).toHaveAttribute('data-offline', 'true');
  await expect(draft).toHaveValue('Keep archived accounts private.');
  await refreshCatalog(page);
  await expect(page.locator('.server-label')).toHaveAttribute('data-offline', 'false');
  await expect(draft).toHaveValue('Keep archived accounts private.');
});

test('refreshes terminal Live details after an external grade', async ({ page }) => {
  const id = ids[0];
  let graded = false, reads = 0;
  for (const url of ['/api/runs', '/api/runs/' + id]) await page.route(base + url, async route => {
    const json = await (await route.fetch()).json();
    const state = json.state ?? json.runs.find((r: { runId: string }) => r.runId === id);
    state.hasVerdict = graded;
    state.verdictSha256 = graded ? 'c'.repeat(64) : undefined;
    if (json.state) reads++;
    await route.fulfill({ json });
  });
  await page.goto(base + '/?tab=live&run=' + id);
  await expect.poll(() => reads).toBeGreaterThan(0);
  await expect(page.getByRole('button', { name: t.gradeRun, exact: true })).toBeVisible();
  const before = reads;
  graded = true;
  await refreshCatalog(page);
  await expect.poll(() => reads).toBeGreaterThan(before);
  await expect(page.getByRole('link', { name: t.viewResults })).toBeVisible();
});

test('defers single verdict loading until a cancelled regrade restores the same digest', async ({ page }) => {
  const id = ids[0];
  let grading = true, reads = 0;
  await page.route(base + '/api/runs', async route => {
    const json = await (await route.fetch()).json();
    if (grading) json.runs.find((r: { runId: string }) => r.runId === id).status = 'grading';
    await route.fulfill({ json });
  });
  await page.route(base + '/api/runs/' + id + '/verdict', route => {
    reads++;
    return grading ? route.fulfill({ status: 409, json: { error: 'Grading' } }) : route.continue();
  });
  await page.goto(base + '/?tab=evidence&run=' + id);
  await expect(page.locator('.run-picker')).toBeVisible();
  await expect(page.getByText(t.noVerdict, { exact: true })).toBeVisible();
  expect(reads).toBe(0);
  grading = false;
  await refreshCatalog(page);
  await expect(page.locator('.task-verdict')).toBeVisible();
  expect(reads).toBe(1);
});

test('P2 D9 blocks only the 257th run and allows replacing a selected run', async ({ page }) => {
  const runs = Array.from({ length: 257 }, (_, i) => 'candidate-' + i);
  await page.route(base + '/api/runs', async route => {
    const original = (await (await route.fetch()).json()).runs.find((r: { runId: string }) => r.runId === ids[0]);
    await route.fulfill({ json: { runs: runs.map(runId => ({ ...original, runId })) } });
  });
  await page.route(base + '/api/aggregate', route => route.fulfill({ status: 400, json: { error: 'Fixture' } }));
  await page.goto(base + '/?tab=evidence&evidence=boardTitle&runs=' + runs.slice(0, 256).join(','));
  const boxes = page.locator('.cards').getByRole('checkbox');
  await expect(boxes).toHaveCount(257);
  await expect(boxes.last()).toBeDisabled();
  await boxes.first().click();
  await expect(boxes.last()).toBeEnabled();
  await boxes.last().click();
  await expect(boxes.first()).toBeDisabled();
});

test('P2 E10 shows only the overridden delivery decision when branching', async ({ page }) => {
  await page.route(base + '/api/runs/' + ids[0], async route => {
    const json = await (await route.fetch()).json();
    for (const phase of ['delivery', 'rework']) json.oracleExchanges.push({
      armId: 'agent-default', taskId: 'task-01', phase, question: phase + ' question', answer: phase + ' answer',
    });
    json.branchTargets = [{ ...json.oracleExchanges.at(-2), questionSha256: 'a'.repeat(64), unanswered: false }];
    await route.fulfill({ json });
  });
  await page.goto(base + '/?tab=evidence&run=' + ids[0] + '&arm=agent-default&task=task-01');
  await button(page, t.branchRun).click();
  await expect(page.locator('.branch-prior')).toContainText('delivery answer');
  await expect(page.locator('.branch-prior')).not.toContainText('rework');
});

test('P2 E13 omits disabled scores and chart segments, including the last chart tab', async ({ page }) => {
  let all = false;
  await page.route(base + '/api/runs/' + ids[0] + '/verdict', async route => {
    const json = await (await route.fetch()).json();
    json.disabledMetrics = ['firstTryRate', 'wallClockMs', 'totalTokens', 'uncachedTokens', 'uncachedInputTokens',
      'cacheHitRate', 'activeMdLines', 'skillMdLines', ...(all ? ['specOrArchiveMdLines'] : [])];
    await route.fulfill({ json });
  });
  await page.goto(base + '/?tab=evidence&run=' + ids[0]);
  const matrix = page.locator('.task-verdict'), chart = page.locator('.panel.chart');
  await expect(matrix).toBeVisible();
  await expect(matrix.locator('thead small')).toHaveCount(0);
  await expect(matrix.getByRole('switch', { name: t.matrixNet })).toHaveCount(0);
  await expect(chart.getByRole('radio')).toHaveCount(1);
  await expect(chart.locator('.legend span')).toHaveText([t.specsArchive]);
  all = true;
  await page.reload();
  await expect(matrix).toBeVisible();
  await expect(chart).toHaveCount(0);
});

test('P2 E15 hides unsupported QA without hiding skipped rework', async ({ page }) => {
  await page.route(base + '/api/runs/' + ids[0], async route => {
    const json = await (await route.fetch()).json();
    json.supportsHandoffQa = false;
    json.state.optionalChecks = { handoffQa: 'skipped', rework: 'skipped' };
    await route.fulfill({ json });
  });
  await page.goto(base + '/?tab=live&run=' + ids[0]);
  await expect(page.locator('.live-metrics')).toBeVisible();
  await button(page, t.regradeRun).click();
  await expect(page.locator('#runRework')).toBeVisible();
  await expect(page.locator('#runHandoffQa')).toHaveCount(0);
});

test('P2 E16 keeps explicit missing evidence unavailable when refresh fails', async ({ page }) => {
  await page.goto(base + '/?tab=evidence&run=missing-explicit-run');
  const missing = page.getByText(t['error.runMissing'], { exact: true });
  await expect(missing).toBeVisible();
  await page.route(base + '/api/runs', route => route.fulfill({ status: 503, json: { error: 'Catalog offline' } }));
  await refreshCatalog(page);
  await expect(page.locator('.server-label')).toHaveAttribute('data-offline', 'true');
  await expect(missing).toBeVisible();
  await expect(page.locator('.task-verdict')).toHaveCount(0);
});

test('P2 E17 pins an implicit blind run when a newer verdict arrives', async ({ page }) => {
  let reverse = false;
  await page.route(base + '/api/runs', async route => {
    const json = await (await route.fetch()).json();
    json.runs = (reverse ? [ids[1], ids[0]] : [ids[0], ids[1]]).map(id => json.runs.find((r: { runId: string }) => r.runId === id));
    await route.fulfill({ json });
  });
  await page.goto(base + '/?tab=evidence');
  await button(page, t.proofBlind).click();
  reverse = true;
  const refreshed = page.waitForResponse(base + '/api/runs');
  await refreshCatalog(page);
  await refreshed;
  await expect.poll(() => new URL(page.url()).searchParams.get('run')).toBe(ids[0]);
  await expect(page.locator('.task-verdict')).toBeVisible();
  await expect(page.locator('.run-picker:visible')).toHaveCount(0);
});

test('P2 E18 defers draft diffs and reloads reused PR numbers by revision and SHA', async ({ page }) => {
  let revision = 0;
  const reads: number[] = [];
  const endpoint = base + '/api/runs/' + ids[0] + '/forge/agent-default';
  await page.route(base + '/api/runs', async route => {
    const json = await (await route.fetch()).json();
    json.runs.find((r: { runId: string }) => r.runId === ids[0]).verdictSha256 = String(revision).repeat(64);
    await route.fulfill({ json });
  });
  await page.route(endpoint, async route => {
    const json = await (await route.fetch()).json();
    const pr = json.pullRequests.at(-1);
    Object.assign(pr, { title: 'Revision ' + revision, baseSha: 'a'.repeat(40), headSha: revision ? String(revision).repeat(40) : null });
    await route.fulfill({ json });
  });
  await page.route(endpoint + '/pr/*/diff', route => {
    reads.push(revision);
    return route.fulfill({ json: { diff: '+snapshot-' + revision, baseSha: 'a'.repeat(40), headSha: String(revision).repeat(40) } });
  });
  await page.goto(base + '/?tab=forge&run=' + ids[0] + '&arm=agent-default&diff=1');
  await expect(page.locator('.item-header')).toContainText('Revision 0');
  for (revision = 1; revision <= 2; revision++) {
    await refreshCatalog(page);
    await expect(page.locator('.item-header')).toContainText('Revision ' + revision);
    await expect(page.locator('.diff-line')).toContainText('snapshot-' + revision);
  }
  expect(reads).toEqual([1, 2]);
});

test('P2 E19 follows a terminal worker through channel close to Retry', async ({ page }) => {
  let reads = 0;
  await page.route(base + '/api/runs/' + ids[0], async route => {
    const json = await (await route.fetch()).json();
    json.state.status = 'failed';
    json.state.arms['agent-default'].status = 'failed';
    json.canCancel = ++reads === 1;
    await route.fulfill({ json });
  });
  await page.goto(base + '/?tab=live&run=' + ids[0]);
  await expect(button(page, t.retryFailed)).toBeVisible();
  await expect(button(page, t.cancelRun)).toHaveCount(0);
});

test('round trips an oversized metric selection across a fresh HTTP navigation', async ({ page, context }) => {
  await context.grantPermissions(['clipboard-read', 'clipboard-write'], { origin: base });
  const url = base + '/api/runs/' + ids[0] + '/verdict';
  const report = await (await page.request.get(url)).json();
  const probes = Array.from({ length: 576 }, (_, i) => 'coverage.' + 'a'.repeat(34) + i);
  report.metricsCatalog = probes.map(id => ({ id, tier: 'diagnostic', direction: 'neutral', unit: 'calls', format: 'integer', labelKey: id }));
  for (const arm of Object.values(report.arms) as any[]) arm.metrics = Object.fromEntries(probes.map(id => [id, 1]));
  await page.route(url, route => route.fulfill({ json: report }));
  await page.goto(base + '/?tab=evidence&run=' + ids[0]);
  await filter(page, 'metrics').click();
  await checkItem(page, probes[0]).click();
  await page.keyboard.press('Escape');
  await button(page, t.viewCopy).click();
  const link = await page.evaluate(() => navigator.clipboard.readText());
  await page.goto('about:blank');
  expect((await page.goto(link))?.status()).toBe(200);
  await filter(page, 'metrics').click();
  await expect(checkItem(page, probes[0])).not.toBeChecked();
  await expect(checkItem(page, probes.at(-1)!)).toBeChecked();
  await page.keyboard.press('Escape');
  await page.route(base + '/api/runs/' + ids[0] + '/report/en', async route => {
    expect(route.request().method()).toBe('POST');
    const metrics: string[] = route.request().postDataJSON().metrics;
    expect(metrics.filter(id => id.startsWith('coverage.'))).toEqual(probes.slice(1).sort());
    await route.fulfill({ contentType: 'text/markdown', body: 'Large selection preview' });
  });
  await button(page, t.report).click();
  await expect(page.locator('.report')).toContainText('Large selection preview');
  await page.unroute(base + '/api/runs/' + ids[0] + '/report/en');
  await button(page, t.viewReset).click();
  expect(new URL(page.url()).hash).toBe('');
});

test('blocks a single oversized suite axis below the total product limit', async ({ page }) => {
  await page.route(base + '/api/tracks', async route => {
    const { tracks } = await (await route.fetch()).json();
    await route.fulfill({ json: { tracks: Array.from({ length: 129 }, (_, i) =>
      ({ ...tracks[0], trackId: 'set-' + i, title: 'Set ' + i })) } });
  });
  await page.goto(base);
  await button(page, t.repeatTrials).click();
  const dialog = page.getByRole('dialog');
  await dialog.getByRole('radio', { name: '1', exact: true }).click();
  const choices = dialog.locator('[data-axis=trackIds] [role=checkbox]');
  await expect(choices).toHaveCount(129);
  await choices.evaluateAll(items => items.slice(1, 128).forEach(el => (el as HTMLElement).click()));
  await expect(dialog.locator('.experiment-count')).toContainText('128 ×');
  await expect(button(page, t.suitePreview)).toBeEnabled();
  await choices.last().click();
  await expect(dialog.locator('.experiment-count')).toContainText('129 ×');
  await expect(button(page, t.suitePreview)).toBeDisabled();
  await expect(button(page, t.startTrials.replace('{n}', '129'))).toBeDisabled();
  await expect(dialog.getByRole('alert')).toContainText('128');
});

test('P2 review keeps a large Evidence fragment when skipping navigation', async ({ page }) => {
  const link = base + '/?tab=evidence#view=tab=evidence&run=' + ids[0] + '&arms=agent-default&metrics=firstTryRate';
  await page.goto(link);
  await expect(filter(page, 'metrics')).toBeVisible();
  await page.locator('a.skip').focus();
  await page.keyboard.press('Enter');
  await expect(page.locator('#main')).toBeFocused();
  expect(page.url()).toBe(link);
});

test('omits disabled Forge columns and hides the empty comparison', async ({ page }) => {
  const disabledMetrics = ['mergedPrs', 'prEvidence'];
  await page.route(base + '/api/runs/' + ids[0] + '/verdict', async route => {
    const report = await (await route.fetch()).json();
    await route.fulfill({ json: { ...report, disabledMetrics } });
  });
  await page.goto(base + '/?tab=evidence&run=' + ids[0]);
  const panel = page.locator('section').filter({ has: page.getByRole('heading', { name: t.integrity, exact: true }) });
  await expect(panel).toBeVisible();
  await expect.soft(panel.getByRole('columnheader', { name: t.mergedPRs })).toHaveCount(0);
  await expect.soft(panel.getByRole('columnheader', { name: t.prEvidence })).toHaveCount(0);
  await expect(panel.getByRole('columnheader', { name: t.closures })).toHaveCount(1);
  disabledMetrics.push('verifiedClosures');
  await page.reload();
  await expect(panel.getByRole('columnheader', { name: t.commitRefs })).toHaveCount(1);
  await expect(panel.getByRole('columnheader', { name: t.closures })).toHaveCount(0);
  disabledMetrics.push('commitTrailerCompliance');
  await page.reload();
  await expect(page.locator('.task-verdict')).toBeVisible();
  await expect(panel).toHaveCount(0);
});

test('retains blind aliases across a verdict remount', async ({ page }) => {
  const id = ids[0], endpoint = base + '/api/runs/' + id + '/verdict';
  let revision = 1;
  await page.route(base + '/api/runs', async route => {
    const json = await (await route.fetch()).json();
    json.runs.find((r: { runId: string }) => r.runId === id).verdictSha256 = String(revision).repeat(64);
    await route.fulfill({ json });
  });
  await page.route(endpoint, async route => {
    const json = await (await route.fetch()).json();
    json.verdictSha256 = String(revision).repeat(64);
    for (const key of Object.keys(json.arms)) for (const row of Object.values<any>(json.arms[key].delivery.taskResults)) {
      row.passed = key === 'agent-default' || (revision === 2 && row === json.arms[key].delivery.taskResults['task-01']);
    }
    await route.fulfill({ json });
  });
  await page.goto(base + '/?tab=evidence&run=' + id);
  const first = page.locator('.task-verdict thead small').first();
  await expect(first).toContainText('100%');
  await page.evaluate(() => { Math.random = () => 0; });
  await button(page, t.proofBlind).click();
  await expect(first).toContainText('0%');
  expect(await first.innerText()).not.toContain('100%');
  revision++;
  await refreshCatalog(page);
  await expect(first).toContainText('50%');
  await expect(page.locator('.run-picker:visible')).toHaveCount(0);
});

test('invalidates an open suite preview when the selected workflow becomes unavailable', async ({ page }) => {
  let available = true;
  await page.route(base + '/api/adapters', async route => {
    const json = await (await route.fetch()).json();
    if (!available) json.adapters = [];
    await route.fulfill({ json });
  });
  await page.goto(base);
  await button(page, t.repeatTrials).click();
  await button(page, t.suitePreview).click();
  await expect(page.locator('.suite-preview')).toBeVisible();
  available = false;
  await page.evaluate(() => window.dispatchEvent(new Event('focus')));
  await expect(button(page, t.startTrials.replace('{n}', '3'))).toBeDisabled();
  await expect(page.locator('.suite-preview')).toHaveCount(0);
});

test('identifies both delivery-only estimates on Live after grading', async ({ page }) => {
  await page.goto(base + '/?tab=live&run=' + ids[0]);
  const strip = page.locator('.live-metrics > div');
  await expect.soft(strip.nth(1)).toContainText(/delivery/i);
  await expect(strip.nth(4)).toContainText(/delivery/i);
});

test('respects disabled measurements in task cells, filters and diagnosis', async ({ page }) => {
  await page.route(base + '/api/runs/' + ids[0] + '/verdict', async route => {
    const json = await (await route.fetch()).json();
    json.disabledMetrics = ['assertionPassRate', 'regressionFailures', 'reworkRounds', 'regressionBisectCulprits'];
    const arm = json.arms[Object.keys(json.arms)[0]];
    const row = arm.delivery.taskResults['task-01'];
    Object.assign(row.observation, { causes: ['env_or_infra'], rework: 'fixed',
      regressions: [{ taskId: 'task-02', assertionId: 'inactive' }] });
    await route.fulfill({ json });
  });
  await page.goto(base + '/?tab=evidence&run=' + ids[0]);
  const matrix = page.locator('.task-verdict');
  await expect(matrix).toBeVisible();
  await expect.soft(matrix.locator('.cell-rating code, .cell-rating small')).toHaveCount(0);
  await expect.soft(matrix.getByText(t.matrixRegressions, { exact: true })).toHaveCount(0);
  await expect.soft(matrix.getByRole('switch', { name: t.matrixNet })).toHaveCount(0);
  await matrix.locator('.matrix-cell').first().click();
  await expect(page.locator('.evidence-sheet')).toBeVisible();
  await expect(page.locator('.evidence-sheet .diagnosis, .rating-detail code, .rating-detail small')).toHaveCount(0);
});

test('preserves concurrent notes and comma-containing tags when only the name changes', async ({ page }) => {
  const endpoint = base + '/api/runs/' + ids[0] + '/meta';
  const tags = ['A,B', 'Data，quality', 'read "notes"'];
  await page.route(endpoint, route => route.fulfill({ json: { name: 'Old', notes: '', tags } }));
  await page.goto(base + '/?tab=evidence&run=' + ids[0]);
  await button(page, t.runDetails).click();
  await page.getByLabel(t.runName, { exact: true }).fill('New name');
  const saving = page.waitForRequest(r => r.url() === endpoint && r.method() === 'PUT');
  await button(page, t.saveNotes).click();
  const patch = (await saving).postDataJSON();
  expect(patch).toEqual({ name: 'New name' });
  expect({ ...{ tags, notes: 'External' }, ...patch }).toMatchObject({ tags, notes: 'External' });
});

test('normalizes run tags without splitting quoted commas and refuses blank entries', async ({ page }) => {
  const endpoint = base + '/api/runs/' + ids[0] + '/meta';
  const writes: string[][] = [];
  await page.route(endpoint, route => {
    if (route.request().method() === 'PUT') writes.push(route.request().postDataJSON().tags);
    return route.fulfill({ json: { name: 'Notes', notes: '', tags: [] } });
  });
  await page.goto(base + '/?tab=evidence&run=' + ids[0]);
  await button(page, t.runDetails).click();
  const input = page.locator('input[name=tags]');
  await input.fill('"  sales, Q4  ", "   "');
  await button(page, t.saveNotes).click();
  await expect(input).toHaveAttribute('aria-invalid', 'true', { timeout: 1500 });
  expect(writes).toEqual([]);
  await input.fill('"  sales, Q4  ", plain');
  await button(page, t.saveNotes).click();
  await expect.poll(() => writes).toEqual([['sales, Q4', 'plain']]);
});

test('displays meaningful spaces in task tag rows', async ({ page }) => {
  const tag = '  sales  online ';
  await page.route(base + '/api/runs/' + ids[1] + '/verdict', async route => {
    const json = await (await route.fetch()).json();
    json.arms['agent-default'].delivery.taskResults['task-01'].observation.tags = [tag];
    await route.fulfill({ json });
  });
  await page.goto(base + '/?tab=evidence&run=' + ids[1]);
  await toggle(page, t.sliceTag).click();
  const cell = page.locator('.slice-summary tbody th').filter({ hasText: 'sales' }).first();
  expect(await cell.textContent()).toBe(tag);
  await expect(cell).toHaveCSS('white-space', 'pre-wrap', { timeout: 1500 });
});

test('hides both supplemental checks after integrity loss', async ({ page }) => {
  await page.route(base + '/api/runs/' + ids[0], async route => {
    const json = await (await route.fetch()).json();
    json.supportsHandoffQa = true;
    json.state.optionalChecks = { handoffQa: 'skipped', rework: 'skipped' };
    json.state.integrityFailures = ['agent-default/task-01: Protected file changed.'];
    await route.fulfill({ json });
  });
  await page.goto(base + '/?tab=live&run=' + ids[0]);
  await button(page, t.regradeRun).click();
  await expect(page.getByRole('alertdialog')).toBeVisible();
  await expect(page.locator('#runRework, #runHandoffQa')).toHaveCount(0, { timeout: 1500 });
});

test('invalidates a suite preview on same-ID catalog revision changes', async ({ page }) => {
  let changed = false;
  await page.route(/\/api\/tracks(?:\?|$)/, async route => {
    const json = await (await route.fetch()).json();
    if (changed) for (const item of json.tracks) item.trackDigest = 'f'.repeat(64);
    await route.fulfill({ json });
  });
  await page.goto(base);
  await button(page, t.repeatTrials).click();
  await button(page, t.suitePreview).click();
  await expect(page.locator('.suite-preview')).toBeVisible();
  changed = true;
  await page.evaluate(() => window.dispatchEvent(new Event('focus')));
  await expect(page.locator('.suite-preview')).toHaveCount(0);
  await expect(button(page, t.startTrials.replace('{n}', '3'))).toBeDisabled();
});

test('sends the digest of the reviewed suite plan when starting trials', async ({ page }) => {
  const digest = 'e'.repeat(64);
  const starts: unknown[] = [];
  await page.route(base + '/api/suites', async route => {
    const body = route.request().postDataJSON();
    if (body.dryRun) return route.fulfill({ json: { ...await (await route.fetch()).json(), planDigest: digest } });
    starts.push(body.expectedPlanDigest);
    await route.fulfill({ status: 409, json: { code: 'preflightTrackChanged' } });
  });
  await page.goto(base);
  await button(page, t.repeatTrials).click();
  await button(page, t.suitePreview).click();
  await expect(page.locator('.suite-preview')).toBeVisible();
  await button(page, t.startTrials.replace('{n}', '3')).click();
  await expect.poll(() => starts.length).toBe(1);
  expect(starts).toEqual([digest]);
  await expect(page.locator('.suite-preview')).toHaveCount(0);
  await expect(button(page, t.startTrials.replace('{n}', '3'))).toBeDisabled();
  await expect(page.getByRole('dialog')).toContainText(/plan.*preview/i);
  await button(page, t.suitePreview).click();
  await expect(button(page, t.startTrials.replace('{n}', '3'))).toBeEnabled();
});

for (const tab of ['live', 'evidence', 'forge']) test('pins the implicit run across a catalog refresh on ' + tab, async ({ page }) => {
  const id = ids[0];
  let newest = id;
  await page.route(base + '/api/runs', async route => {
    const json = await (await route.fetch()).json();
    json.runs.sort((a: { runId: string }, b: { runId: string }) => Number(b.runId === newest) - Number(a.runId === newest));
    await route.fulfill({ json });
  });
  if (tab === 'live') await page.route(base + '/api/runs/' + id, async route => {
    const json = await (await route.fetch()).json();
    Object.assign(json.state.arms['agent-default'].tasks[0], { status: 'awaiting_human',
      pendingQuestion: { id: 'pin', question: 'Confirm?', timestamp: json.state.createdAt, source: 'human' } });
    await route.fulfill({ json });
  });
  await page.goto(base + '/?tab=' + tab);
  if (tab === 'evidence') await button(page, t.runDetails).click();
  const field = tab === 'live' ? page.locator('#reply-pin') : page.getByLabel(t.runName, { exact: true });
  if (tab !== 'forge') await field.fill('Work in progress');
  else await expect(page.locator('.workspace-card').first()).toBeVisible();
  newest = ids[1];
  const response = page.waitForResponse(base + '/api/runs');
  await refreshCatalog(page);
  await response;
  await expect(page).toHaveURL(url => url.searchParams.get('run') === id);
  if (tab !== 'forge') await expect(field).toHaveValue('Work in progress');
});

for (const kind of ['suite', 'branch']) test('replays the exact unconfirmed ' + kind + ' launch after leaving the panel', async ({ page }) => {
  const suite = kind === 'suite';
  const url = base + (suite ? '/api/suites' : '/api/runs/' + ids[0] + '/branch-resume');
  const digest = 'b'.repeat(64);
  const sent: { key: string; body: string }[] = [];
  await page.route(url, async route => {
    const request = route.request();
    if (request.postDataJSON().dryRun) {
      return route.fulfill({ json: { ...await (await route.fetch()).json(), planDigest: digest } });
    }
    sent.push({ key: request.headers()['idempotency-key'], body: request.postData()! });
    await route.abort('failed');
  });
  await page.goto(base + (suite ? '' : '/?tab=live&run=' + ids[0]));
  const open = () => button(page, suite ? t.repeatTrials : t.branchRun).click();
  const launch = () => button(page, suite ? t.startTrials.replace('{n}', '3') : t.branchStart).click();
  await open();
  if (suite) {
    await button(page, t.suitePreview).click();
    await expect(page.locator('.suite-preview')).toBeVisible();
  }
  await launch();
  await expect(page.getByRole('dialog').getByRole('alert')).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(page.getByRole('dialog')).toHaveCount(0);
  if (!suite) await page.getByRole('tab', { name: t.navReports, exact: true }).click();
  await open();
  await launch();
  await expect.poll(() => sent.length).toBe(2);
  expect(sent[0].key).toMatch(/^[a-f0-9-]{36}$/);
  if (suite) expect(JSON.parse(sent[0].body).expectedPlanDigest).toBe(digest);
  expect(sent[1]).toEqual(sent[0]);
});

test('invalidates readiness for a same-ID model revision', async ({ page }) => {
  let changed = false;
  await page.route(base + '/api/models', async route => {
    const json = await (await route.fetch()).json();
    if (changed) for (const m of json.models) m.revision = 'd'.repeat(64);
    await route.fulfill({ json });
  });
  await page.route(base + '/api/preflight', route => route.fulfill({ json: { ready: true, findings: [], warnings: [], elapsedMs: 321 } }));
  await page.goto(base);
  await button(page, t.runLimits).click();
  await button(page, t.preflightRun).click();
  await expect(page.getByRole('dialog')).toContainText('321 ms');
  changed = true;
  const refresh = page.waitForResponse(base + '/api/models');
  await page.evaluate(() => window.dispatchEvent(new Event('focus')));
  await refresh;
  await expect(page.getByRole('dialog')).not.toContainText('321 ms');
});

test('refetches the board when a patch belongs to a replacement PR', async ({ page }) => {
  const endpoint = base + '/api/runs/' + ids[0] + '/forge/agent-default';
  let refreshed = false;
  await page.route(endpoint, async route => {
    const json = await (await route.fetch()).json();
    Object.assign(json.pullRequests.at(-1), { title: refreshed ? 'Current card' : 'Previous card',
      baseSha: 'a'.repeat(40), headSha: (refreshed ? 'c' : 'b').repeat(40) });
    await route.fulfill({ json });
  });
  await page.route(endpoint + '/pr/*/diff', route => {
    const diff = refreshed ? '+current patch' : '+wrong patch';
    refreshed = true;
    return route.fulfill({ json: { diff, baseSha: 'a'.repeat(40), headSha: 'c'.repeat(40) } });
  });
  await page.goto(base + '/?tab=forge&run=' + ids[0] + '&arm=agent-default&diff=1');
  await expect(page.locator('.item-header')).toContainText('Current card');
  await expect(page.locator('.diff-line')).toContainText('current patch');
  await expect(page.getByText('wrong patch', { exact: false })).toHaveCount(0);
});

test('focuses the rejected workflow ID once saving ends', async ({ page }) => {
  await page.route(base + '/api/workflows', route => route.fulfill({ status: 409, json: { code: 'importConflict' } }));
  await page.goto(base);
  await button(page, 'Add workflow').click();
  await page.getByRole('tab', { name: 'Write manually' }).click();
  await page.locator('#wf-displayName').fill('Pending workflow');
  await page.locator('#wf-paradigm').fill('Plan and verify');
  await page.locator('#wf-description').fill('Write down each decision.');
  await page.locator('#wf-onboarding').fill('Read existing guides.');
  await page.locator('#wf-task').fill('Record the plan for {{taskId}}.');
  await page.locator('#wf-rework').fill('Recheck the plan for {{taskId}}.');
  await button(page, 'Create workflow').click();
  await expect(page.locator('#wf-id-error')).toBeVisible();
  await expect(page.locator('#wf-id')).toBeFocused();
});

test('isolates uncertain suite launches across different inputs', async ({ page }) => {
  const keys: string[] = [];
  await page.route(base + '/api/suites', async route => {
    keys.push(route.request().headers()['idempotency-key']);
    if (keys.length === 2) return route.fulfill({ status: 400, json: { code: 'invalid' } });
    await route.abort('failed');
  });
  await page.goto(base);
  await button(page, t.repeatTrials).click();
  for (const n of ['3', '1', '3']) {
    await page.getByRole('radio', { name: n, exact: true }).click();
    await button(page, t.startTrials.replace('{n}', n)).click();
    await expect(page.getByRole('dialog').getByRole('alert')).toBeVisible();
  }
  expect(keys).toHaveLength(3);
  expect(keys[0]).toMatch(/^[a-f0-9-]{36}$/);
  expect(keys[1]).not.toBe(keys[0]);
  expect(keys[2]).toBe(keys[0]);
});

for (const outcome of ['declined', 'unconfirmed', 'lost twice', 'empty conflict']) test('uses the reviewed digest after an unpreviewed suite launch is ' + outcome, async ({ page }) => {
  const digest = 'd'.repeat(64);
  const starts: { key: string; digest?: string }[] = [];
  await page.route(base + '/api/suites', async route => {
    const request = route.request(), body = request.postDataJSON();
    if (body.dryRun) return route.fulfill({ json: { ...await (await route.fetch()).json(), planDigest: digest } });
    starts.push({ key: request.headers()['idempotency-key'], digest: body.expectedPlanDigest });
    if (outcome !== 'declined' && starts.length === 1) return route.abort('failed');
    if (outcome === 'empty conflict' && starts.length === 2) return route.fulfill({ status: 409, body: '' });
    if (outcome === 'lost twice' && starts.length === 2) return route.abort('failed');
    if (starts.length === (outcome === 'lost twice' ? 3 : 2) && outcome !== 'declined')
      return route.fulfill({ status: 409, json: { code: 'error.requestConflict' } });
    await route.fulfill({ json: { started: false, ready: false, matrix: [], requestedRuns: 3, eligibleRuns: 0 } });
  });
  await page.goto(base);
  await button(page, t.repeatTrials).click();
  const start = button(page, t.startTrials.replace('{n}', '3'));
  await start.click();
  await expect(page.getByRole('dialog').getByRole('alert')).toBeVisible();
  await button(page, t.suitePreview).click();
  await start.click();
  await expect.poll(() => starts.length).toBe(2);
  expect(starts[0].digest).toBeUndefined();
  expect(starts[1].digest).toBe(digest);
  if (outcome === 'declined') expect(starts[1].key).not.toBe(starts[0].key);
  else {
    expect(starts[1].key).toBe(starts[0].key);
    if (outcome === 'lost twice') {
      await expect(page.getByRole('dialog').getByRole('alert')).toBeVisible();
      await start.click();
      await expect.poll(() => starts.length).toBe(3);
      expect(starts[2]).toEqual(starts[1]);
    }
    await expect(page.getByRole('dialog').getByRole('alert')).toBeVisible();
    await page.keyboard.press('Escape');
    await expect(page.getByRole('dialog')).toHaveCount(0);
    await button(page, t.repeatTrials).click();
    await start.click();
    await expect.poll(() => starts.length).toBe(outcome === 'lost twice' ? 4 : 3);
    expect(starts.at(-1)).toEqual(starts[outcome === 'empty conflict' ? 1 : 0]);
  }
});

test('pins a single launch to the loaded track and clears stale reviews', async ({ page }) => {
  let reads = 0;
  const digests = new Map<string, string>();
  await page.route(/\/api\/tracks(?:\?|$)/, async route => {
    const json = await (await route.fetch()).json();
    reads++;
    for (const item of json.tracks) digests.set(item.trackId, item.trackDigest);
    await route.fulfill({ json });
  });
  await page.route(base + '/api/preflight', route => route.fulfill({ json: { ready: true, findings: [], warnings: [], elapsedMs: 321 } }));
  let sent: { trackId: string; expectedTrackDigest?: string } | undefined;
  await page.route(base + '/api/runs', async route => {
    if (route.request().method() !== 'POST') return route.continue();
    sent = route.request().postDataJSON();
    await route.fulfill({ status: 409, json: { code: 'preflightTrackChanged' } });
  });
  await page.goto(base);
  const dialog = page.getByRole('dialog');
  await button(page, t.preflight).click();
  await expect(dialog).toBeVisible();
  await page.keyboard.press('Escape');
  const details = page.getByRole('button').filter({ hasText: t.gateDetails });
  await expect(details).toBeVisible();
  await button(page, t.runLimits).click();
  await button(page, t.preflightRun).click();
  await expect(dialog).toContainText('321 ms');
  await page.keyboard.press('Escape');
  const before = reads;
  await button(page, t.runBenchmark).click();
  await expect.poll(() => !!sent).toBe(true);
  expect(digests.get(sent!.trackId)).toMatch(/^[a-f0-9]{64}$/);
  expect(sent!.expectedTrackDigest).toBe(digests.get(sent!.trackId));
  await expect.poll(() => reads).toBeGreaterThan(before);
  await expect(details).toHaveCount(0);
  await button(page, t.runLimits).click();
  await expect(dialog).toBeVisible();
  await expect(dialog).not.toContainText('321 ms');
});

test('never transfers a branch correction to another task after a parent revision', async ({ page }) => {
  let changed = false;
  await page.route(base + '/api/runs', async route => {
    const data = await (await route.fetch()).json();
    const run = data.runs.find((r: { runId: string }) => r.runId === ids[0]);
    if (changed) {
      run.verdictSha256 = 'b'.repeat(64);
      run.arms['agent-default'].tasks.pop();
    }
    await route.fulfill({ json: data });
  });
  await page.goto(base + '/?tab=evidence&run=' + ids[0]);
  await button(page, t.branchRun).click();
  const dialog = page.getByRole('dialog', { name: t.branchRun });
  await dialog.getByRole('combobox', { name: t.branchNode }).click();
  await page.getByRole('option', { name: /Summarize active balances/ }).click();
  await dialog.getByRole('textbox', { name: t.branchOptional }).fill('Only for the second task');
  changed = true;
  const response = page.waitForResponse(base + '/api/runs');
  await refreshCatalog(page);
  await response;
  await expect(dialog).toHaveCount(0);
});

test('replaces an uncertain reviewed suite digest without rotating the key', async ({ page }) => {
  const starts: string[][] = [];
  await page.route(base + '/api/suites', async route => {
    const req = route.request(), body = req.postDataJSON();
    if (body.dryRun) return route.fulfill({ json: { ...await (await route.fetch()).json(),
      planDigest: (starts.length ? 'b' : 'a').repeat(64) } });
    starts.push([req.headers()['idempotency-key'], body.expectedPlanDigest]);
    return route.abort('failed');
  });
  await page.goto(base);
  await button(page, t.repeatTrials).click();
  for (let i = 0; i < 2; i++) {
    const preview = page.waitForResponse(base + '/api/suites');
    await button(page, t.suitePreview).click();
    await preview;
    await expect(page.locator('.suite-preview')).toBeVisible();
    await button(page, t.startTrials.replace('{n}', '3')).click();
    await expect.poll(() => starts.length).toBe(i + 1);
    await expect(page.getByRole('dialog').getByRole('alert')).toBeVisible();
  }
  expect(starts).toEqual([[starts[0][0], 'a'.repeat(64)], [starts[0][0], 'b'.repeat(64)]]);
});

test('retains an accepted suite when the detail read fails across dismissal', async ({ page }) => {
  let posts = 0;
  await page.route(base + '/api/suites', async route => {
    posts++;
    await route.fulfill({ json: { started: true, runIds: [ids[0]], matrix: [], requestedRuns: 3, eligibleRuns: 3 } });
  });
  await page.goto(base);
  await button(page, t.repeatTrials).click();
  await page.route(base + '/api/runs/' + ids[0], route => route.abort('failed'), { times: 1 });
  await button(page, t.startTrials.replace('{n}', '3')).click();
  await expect(page.getByRole('dialog').getByRole('alert')).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(page.getByRole('dialog')).toHaveCount(0);
  await button(page, t.repeatTrials).click();
  await expect(button(page, t.viewLive)).toBeVisible({ timeout: 1500 });
  await button(page, t.viewLive).click();
  await expect(page).toHaveURL(/tab=live/);
  expect(posts).toBe(1);
});

test('drops a hidden selection from the suite matrix on refresh', async ({ page }) => {
  let hidden = false;
  await page.route(base + '/api/tracks', async route => {
    const json = await (await route.fetch()).json();
    if (!hidden) json.tracks.push({ ...json.tracks[0], trackId: 'extra-option' });
    await route.fulfill({ json });
  });
  await page.goto(base);
  await button(page, t.repeatTrials).click();
  const extra = page.locator('[data-axis=trackIds] label').filter({ hasText: 'extra-option' });
  await extra.getByRole('checkbox').click();
  await expect(page.locator('.experiment-count code')).toHaveText('2 × 1 × 1 × 3');
  hidden = true;
  await page.evaluate(() => window.dispatchEvent(new Event('focus')));
  await expect(extra).toHaveCount(0);
  await expect(page.locator('.experiment-count code')).toHaveText('1 × 1 × 1 × 3', { timeout: 1500 });
});

test('sends the reviewed revisions with readiness checks', async ({ page }) => {
  await page.goto(base);
  await button(page, t.runLimits).click();
  const request = page.waitForRequest(base + '/api/preflight');
  await button(page, t.preflightRun).click();
  const body = (await request).postDataJSON(), digest = expect.stringMatching(/^[a-f0-9]{64}$/);
  expect(body).toMatchObject({ expectedTrackDigest: digest, expectedRevisions: {
    seedIdentity: digest, profileDigest: digest, harnessDigest: digest, modelPins: { [body.model]: digest }, workflowPins: {} } });
});

test('restores an accepted middle suite preview after two receipt conflicts', async ({ page }) => {
  const starts: { key: string; digest: string }[] = [];
  await page.route(base + '/api/suites', async route => {
    const req = route.request(), body = req.postDataJSON();
    if (body.dryRun) return route.fulfill({ json: { ...await (await route.fetch()).json(),
      planDigest: 'abc'[starts.length].repeat(64) } });
    starts.push({ key: req.headers()['idempotency-key'], digest: body.expectedPlanDigest });
    if (starts.length <= 2) return route.abort('failed');
    if (starts.length <= 4) return route.fulfill({ status: 409, json: { code: 'error.requestConflict' } });
    return route.fulfill({ json: { started: true, runIds: [ids[0]], matrix: [], requestedRuns: 3, eligibleRuns: 3 } });
  });
  await page.goto(base);
  await button(page, t.repeatTrials).click();
  for (let i = 0; i < 5; i++) {
    if (i < 3) {
      const response = page.waitForResponse(base + '/api/suites');
      await button(page, t.suitePreview).click();
      await response;
      await expect(page.locator('.suite-preview')).toBeVisible();
    }
    await button(page, t.startTrials.replace('{n}', '3')).click();
    await expect.poll(() => starts.length).toBe(i + 1);
    if (i < 4) await expect(page.getByRole('dialog').getByRole('alert')).toBeVisible();
  }
  expect(starts.map(s => s.digest[0])).toEqual(['a', 'b', 'c', 'a', 'b']);
  expect(new Set(starts.map(s => s.key)).size).toBe(1);
  await expect(page).toHaveURL(/tab=live/);
});

test('omits an untouched multiline name from a notes patch', async ({ page }) => {
  const endpoint = base + '/api/runs/' + ids[0] + '/meta';
  await page.route(endpoint, route => route.fulfill({ json: { name: 'First\nSecond', notes: '', tags: [] } }));
  await page.goto(base + '/?tab=evidence&run=' + ids[0]);
  await button(page, t.runDetails).click();
  await page.locator('textarea[name=notes]').fill('Follow up');
  const saving = page.waitForRequest(r => r.url() === endpoint && r.method() === 'PUT');
  await button(page, t.saveNotes).click();
  expect((await saving).postDataJSON()).toEqual({ notes: 'Follow up' });
});

test('labels each branch correction with its decision metadata', async ({ page }) => {
  await page.route(base + '/api/runs/' + ids[0], async route => {
    const json = await (await route.fetch()).json();
    for (const channel of ['decision_override', 'branch_reply']) json.oracleExchanges.push({
      ...json.oracleExchanges[0], channel, decisionClass: 'product', requestChannel: 'human',
    });
    await route.fulfill({ json });
  });
  await page.goto(base + '/?tab=live&run=' + ids[0]);
  const audit = page.locator('.approval-history');
  await audit.getByRole('button').filter({ hasText: t.branchOverride }).click();
  const labels = audit.locator('article footer');
  await expect(labels.locator('code')).toHaveText(['decision_override · product', 'branch_reply · product'], { timeout: 1500 });
  await expect(labels.locator('span')).toHaveCount(2);
});

test('requires a full retry for a damaged delivery without offering a single arm shortcut', async ({ page }) => {
  const url = base + '/api/runs/' + ids[0];
  await page.route(url, async route => {
    const json = await (await route.fetch()).json();
    json.state.status = 'failed';
    Object.assign(json.state.arms['agent-default'], { status: 'failed', reworkIntegrityFailure: true });
    await route.fulfill({ json });
  });
  await page.route(url + '/retry', route => route.fulfill({ json: {} }));
  await page.goto(base + '/?tab=live&run=' + ids[0]);
  await button(page, t.retryFailed).click();
  await expect.soft(page.getByRole('alertdialog')).toContainText(/full retry/i);
  const posted = page.waitForRequest(url + '/retry');
  await button(page, t.retryArms).click();
  expect((await posted).postDataJSON()).toEqual({ full: true });
  await expect(page.getByRole('button', { name: /^Resume / })).toHaveCount(0);
});

test('shows and pins the unanswered delivery question instead of the earlier answer', async ({ page }) => {
  const url = base + '/api/runs/' + ids[0], question = 'Which currency applies?', questionSha256 = 'a'.repeat(64);
  await page.route(url, async route => {
    const json = await (await route.fetch()).json();
    json.branchTargets = [{ armId: 'agent-default', taskId: 'task-01', question, questionSha256, unanswered: true }];
    await route.fulfill({ json });
  });
  await page.route(url + '/branch-resume', route => route.fulfill({ status: 409, json: { code: 'error.requestConflict' } }));
  await page.goto(base + '/?tab=evidence&run=' + ids[0] + '&arm=agent-default&task=task-01');
  await button(page, t.branchRun).click();
  await expect.soft(page.locator('.branch-prior')).toContainText(question);
  await expect.soft(page.locator('.branch-prior blockquote')).toHaveCount(0);
  await page.getByRole('textbox', { name: t.branchOptional }).fill('Use EUR.');
  const posted = page.waitForRequest(url + '/branch-resume');
  await button(page, t.branchStart).click();
  expect((await posted).postDataJSON()).toMatchObject({ expectedQuestionSha256: questionSha256 });
});

test('keeps CRLF notes out of a name-only update', async ({ page }) => {
  const endpoint = base + '/api/runs/' + ids[0] + '/meta';
  await page.route(endpoint, r => r.fulfill({ json: { name: 'Initial', notes: 'First\r\nSecond', tags: [] } }));
  await page.goto(base + '/?tab=evidence&run=' + ids[0]);
  await button(page, t.runDetails).click();
  await page.getByLabel(t.runName, { exact: true }).fill('Edited');
  const saving = page.waitForRequest(r => r.url() === endpoint && r.method() === 'PUT');
  await button(page, t.saveNotes).click();
  expect((await saving).postDataJSON()).toEqual({ name: 'Edited' });
});

for (const raw of ['a,,b', ',']) test('rejects empty segments in run tags: ' + raw, async ({ page }) => {
  let writes = 0;
  await page.route(base + '/api/runs/' + ids[0] + '/meta', r => {
    if (r.request().method() === 'PUT') writes++;
    return r.fulfill({ json: { name: 'Notes', notes: '', tags: ['keep'] } });
  });
  await page.goto(base + '/?tab=evidence&run=' + ids[0]);
  await button(page, t.runDetails).click();
  const input = page.locator('input[name=tags]');
  await input.fill(raw);
  await button(page, t.saveNotes).click();
  await expect(input).toHaveAttribute('aria-invalid', 'true', { timeout: 1500 });
  expect(writes).toBe(0);
});

test('preserves trailing spaces on the last Forge patch line', async ({ page }) => {
  await page.route('**/forge/agent-default/pr/*/diff', async route => {
    const original = await (await route.fetch()).json();
    await route.fulfill({ json: { ...original, diff: '@@ -1 +1 @@\n-text\n+text   \r\n' } });
  });
  await page.goto(base + '/?tab=forge&run=' + ids[0] + '&arm=agent-default&diff=1');
  const code = page.locator('.diff-line code').last();
  await expect(code).toBeVisible();
  expect(await code.textContent()).toBe('+text   \n');
});

test('reopens the evidence filter, cell and diff from a copied link', async ({ page }) => {
  await page.route(base + '/api/runs/' + ids[0] + '/annotations', r =>
    r.fulfill({ json: { 'agent-default/task-01': { starred: true } } }));
  await page.goto(base + '/?tab=evidence&run=' + ids[0]);
  await toggle(page, t.matrixStarred).click();
  const rows = page.locator('.task-verdict tbody tr');
  await expect(rows).toHaveCount(1);
  await rows.locator('.matrix-cell').first().click();
  await toggle(page, t.codeDiff).click();
  await expect(page.locator('.analysis-diff')).toContainText('+export const task1');
  const title = await page.getByRole('dialog').getByRole('heading').first().textContent();
  const link = page.url();
  await page.goto('about:blank');
  await page.goto(link);
  await expect(page.getByRole('radio', { name: t.matrixStarred, exact: true, includeHidden: true })).toHaveAttribute('aria-checked', 'true');
  await expect(rows).toHaveCount(1);
  await expect(page.getByRole('dialog').getByRole('heading').first()).toHaveText(title!);
  await expect(page.locator('.analysis-diff')).toContainText('+export const task1');
  await toggle(page, t.evidenceTurns).click();
  await page.reload();
  await expect(page.locator('.turn-timeline')).toContainText('ledger');
});

for (const alternate of [false, true]) test('includes selected workflows across sets despite a single-set incompatibility, alternate only: ' + alternate, async ({ page }) => {
  let restricted = false;
  await page.route(base + '/api/adapters', async route => {
    const json = await (await route.fetch()).json();
    const arm = json.adapters.find((a: { id: string }) => a.id === 'fixture-alpha');
    if (restricted) arm.workflow = { ...arm.workflow, compatibility: { languages: ['Rust'] } };
    await route.fulfill({ json });
  });
  await page.goto(base);
  const workflow = page.locator('#arm-fixture-alpha');
  await workflow.check();
  restricted = true;
  await page.evaluate(() => window.dispatchEvent(new Event('focus')));
  await expect(workflow).toBeDisabled();
  await button(page, t.repeatTrials).click();
  await page.locator('.suite-options label').filter({ hasText: 'second-ledger' }).click();
  if (alternate) await page.locator('[data-axis="trackIds"] label').filter({ hasNotText: 'second-ledger' }).first().click();
  await page.getByRole('checkbox', { name: t.suiteSkip }).check();
  const request = page.waitForRequest(base + '/api/suites');
  await button(page, t.suitePreview).click();
  expect((await request).postDataJSON().arms).toContain('fixture-alpha');
});

test('disambiguates identical live workflow names', async ({ page }) => {
  await page.route(base + '/api/runs/' + ids[0], async route => {
    const json = await (await route.fetch()).json();
    for (const id of Object.keys(json.state.arms)) json.state.arms[id].displayName = 'Team';
    await route.fulfill({ json });
  });
  await page.goto(base + '/?tab=live&run=' + ids[0]);
  for (const id of ['agent-default', 'fixture-alpha']) {
    await expect(page.locator('.arm-name strong').filter({ hasText: 'Team' }).filter({ hasText: id })).toHaveCount(1);
  }
});

test('refreshes a changed set after static checks and tells the operator', async ({ page }) => {
  const { tracks } = await (await page.request.get(base + '/api/tracks')).json();
  const track = { ...tracks[0], trackDigest: 'a'.repeat(64) };
  await page.route(base + '/api/tracks', route => route.fulfill({ json: { tracks: [track] } }));
  await page.route('**/api/tracks/*/gate', async route => {
    track.trackDigest = 'b'.repeat(64);
    track.displayName = 'Refreshed ledger';
    await route.fulfill({ json: { trackId: track.trackId, trackVersion: track.trackVersion,
      trackDigest: track.trackDigest, status: 'PASS', llmAuditRan: false, checks: [], findings: [] } });
  });
  await page.goto(base);
  await button(page, t.preflight).click();
  await expect(page.locator('#track')).toContainText('Refreshed ledger');
  await expect(page.getByText(t.preflightTrackChanged)).toBeVisible();
});

test('reloads hidden catalog counts on focus', async ({ page }) => {
  let hidden: string[] = [];
  await page.route(base + '/api/catalog/hidden', route => route.fulfill({ json: { sets: hidden } }));
  await page.goto(base);
  await expect(button(page, t.repeatTrials)).toBeEnabled();
  hidden = ['ledger'];
  await page.evaluate(() => window.dispatchEvent(new Event('focus')));
  await expect(button(page, t.restoreCatalog.replace('{count}', '1'))).toBeVisible();
});

test('resets a vanished comparison default from the current choices', async ({ page }) => {
  const data = await (await page.request.get(base + '/api/runs')).json();
  const runs = data.runs.filter((run: { runId: string }) => ids.includes(run.runId));
  await page.route(base + '/api/runs', route => route.fulfill({ json: { runs } }));
  await page.goto(base + '/?tab=evidence&evidence=compareRuns');
  await expect(page.locator('.run-delta tbody tr')).toHaveCount(2);
  runs.shift();
  await refreshCatalog(page);
  await button(page, t.viewReset).click();
  await expect(button(page, t.viewReset)).toHaveCount(0);
  await expect(page.locator('.cards [role=checkbox][aria-checked=true]')).toHaveCount(1);
});

test('marks rework on the decision card and the activity row', async ({ page }) => {
  await page.route(base + '/api/runs/' + ids[0], async route => {
    const json = await (await route.fetch()).json();
    Object.assign(json.state.arms['agent-default'].tasks[0], { status: 'awaiting_human',
      pendingQuestion: { id: 'repair', question: 'Confirm?', phase: 'rework', timestamp: json.state.createdAt, source: 'human' } });
    json.recentEvents = [{ ts: json.state.createdAt, seq: 1, type: 'codex.event',
      payload: { phase: 'rework', item: { type: 'agent_message', text: 'Repairing' } } }];
    await route.fulfill({ json });
  });
  await page.goto(base + '/?tab=live&run=' + ids[0]);
  await expect(page.locator('.reply-card')).toContainText(/rework/i);
  await expect(page.locator('.event-row summary').filter({ hasText: 'Repairing' })).toContainText(/rework/i);
});
