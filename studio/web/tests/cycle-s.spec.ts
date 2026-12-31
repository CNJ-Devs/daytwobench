import { expect, test, type Page } from '@playwright/test';
import { catalog, languageNames, locales } from '../src/i18n/catalog';
import type { VerdictReport } from '../src/types';
import { button, check, chooseTheme, layout } from './checks';

const t = catalog.en;
const inspect = (page: Page, name: string) => button(page, t.inspectArm.replace('{name}', name));
const focus = (page: Page) => page.evaluate(() => window.dispatchEvent(new Event('focus')));
const frame = (page: Page) => page.evaluate(() => new Promise<void>(done =>
  requestAnimationFrame(() => requestAnimationFrame(() => done()))));
async function runId(page: Page) {
  const { runs } = await (await page.request.get('/api/runs')).json();
  return runs.find((r: { hasVerdict: boolean }) => r.hasVerdict).runId as string;
}

test('a supplement submitted after a verdict refresh runs only the checks still skipped', async ({ page }) => {
  const id = await runId(page);
  const detail = await (await page.request.get('/api/runs/' + id)).json();
  const state = detail.state;
  state.optionalChecks = { handoffQa: 'skipped', rework: 'skipped' };
  detail.supportsHandoffQa = true;
  state.profile.owner.model = 'other-judge';
  state.config.judgeModel = state.config.model;
  state.modelPins = { ...state.modelPins, 'other-judge': 'a'.repeat(64), [state.config.judgeModel]: 'b'.repeat(64) };
  await page.route('**/api/runs', route => route.fulfill({ json: { runs: [state] } }));
  await page.route('**/api/runs/' + id, route => route.fulfill({ json: detail }));
  await page.route('**/api/runs/*/grade', route => route.fulfill({ json: {} }));
  await page.goto('/?tab=live&run=' + id);
  await button(page, t.regradeRun).click();
  await page.locator('#runRework').click();
  await page.locator('#runHandoffQa').click();
  await expect(page.locator('#saved-judge')).toBeVisible();
  state.optionalChecks.handoffQa = 'completed';
  state.verdictSha256 = 'c'.repeat(64);
  const refreshed = page.waitForResponse('**/api/runs/' + id);
  await page.evaluate(() => window.dispatchEvent(new Event('daytwobench:refresh')));
  await refreshed;
  await expect(page.locator('#runHandoffQa')).toHaveCount(0);
  await expect(page.locator('#runRework')).toBeChecked();
  await expect.soft(page.locator('#saved-judge')).toHaveCount(0);
  const grading = page.waitForRequest('**/api/runs/*/grade');
  await button(page, t.startGrading).click();
  expect((await grading).postDataJSON()).toEqual({ runRework: true, runHandoffQa: false });
});

test('finishing a delayed hide leaves the new workflow editor and draft intact', async ({ page }) => {
  const release = Promise.withResolvers<void>();
  await page.route('**/api/catalog/hide', async route => {
    await release.promise;
    await route.fulfill({ json: {} });
  });
  await page.goto('/');
  await inspect(page, 'Agent Default').click();
  const started = page.waitForRequest('**/api/catalog/hide');
  await button(page, t.hideLocally).click();
  await started;
  await page.keyboard.press('Escape');
  await inspect(page, 'Fixture Alpha').click();
  await page.locator('#wf-displayName').fill('Still editing');
  const refreshed = page.waitForResponse('**/api/adapters');
  release.resolve();
  await refreshed;
  await expect(page.locator('#wf-displayName')).toHaveValue('Still editing');
});

for (const dirty of [false, true]) test('workflow refresh ' + (dirty ? 'flags a dirty draft conflict' : 'rebases every clean field'), async ({ page }) => {
  const data = await (await page.request.get('/api/adapters')).json();
  const entry = data.adapters.find((a: { id: string }) => a.id === 'fixture-alpha');
  await page.route('**/api/adapters', route => route.fulfill({ json: data }));
  await page.goto('/');
  await inspect(page, 'Fixture Alpha').click();
  const name = page.locator('#wf-displayName');
  const save = button(page, t['profileEditor.save']);
  await expect(name).toHaveValue('Fixture Alpha');
  if (dirty) await name.fill('My revision');
  entry.displayName = entry.workflow.displayName = 'Revised alpha';
  entry.vendor.digest = entry.workflow.pin = 'd'.repeat(64);
  entry.workflow.prompts.task = 'Updated task prompt';
  entry.workflow.compatibility = { languages: ['Rust'] };
  await focus(page);
  await expect(page.locator('.workflow-panel')).toContainText('Revised alpha');
  const dialog = page.locator('.workflow-details');
  await expect(name).toHaveValue(dirty ? 'My revision' : 'Revised alpha');
  if (dirty) {
    await expect(dialog.getByRole('alert')).toHaveText(t.workflowChanged);
    await expect(dialog).not.toContainText(entry.vendor.digest);
    await expect(button(page, t.workflowRemove)).toBeDisabled();
  } else {
    await expect(dialog).toContainText(entry.vendor.digest);
    await expect(page.locator('#wf-task')).toHaveValue('Updated task prompt');
    await button(page, t.compatibilityRules).click();
    await expect(page.locator('#rule-languages')).toHaveValue('Rust');
  }
  await expect(save).toBeDisabled();
});

test('browser Back preserves a dirty existing set until the user explicitly closes it', async ({ page }) => {
  const { tracks } = await (await page.request.get('/api/tracks')).json();
  const custom = { ...tracks[0], trackId: 'editable', custom: true, title: 'Editable set' };
  await page.route('**/api/tracks', route => route.fulfill({ json: { tracks: [tracks[0], custom] } }));
  await page.route('**/api/tracks/editable/draft', route => route.fulfill({ json: {
    ...custom, digest: 'e'.repeat(64), verifyCommands: ['node --test'],
    tasks: [{ id: 'task-01', title: 'Original ticket', ticket: 'Original text' }],
  } }));
  await page.goto('/?track=' + tracks[0].trackId);
  await page.evaluate(() => {
    history.pushState(null, '', '/?track=editable');
    window.dispatchEvent(new PopStateEvent('popstate'));
  });
  await button(page, t.editSequence).click();
  await page.locator('#set-name').fill('My unsaved title');
  await page.locator('#ticket-0').fill('My unsaved ticket');
  await page.goBack();
  await expect(page.locator('#set-name')).toHaveValue('My unsaved title');
  await expect(page.locator('#ticket-0')).toHaveValue('My unsaved ticket');
  await page.keyboard.press('Escape');
  await expect(page.getByRole('alertdialog')).toBeVisible();
});

test('workflow cloning rejects an uppercase slug with a localized hint', async ({ page }) => {
  await page.goto('/');
  await inspect(page, 'Agent Default').click();
  await button(page, t.catalogClone).click();
  await page.locator('#new-copy-id').fill('Uppercase');
  await expect(button(page, t.saveCustom)).toBeDisabled();
  await expect(page.getByText(t.workflowIdHint, { exact: true })).toBeVisible();
  await page.locator('#new-copy-id').fill('valid-copy');
  await expect(button(page, t.saveCustom)).toBeEnabled();
});

test('a delayed preflight stays available without opening above another page', async ({ page }) => {
  const release = Promise.withResolvers<void>();
  const { tracks } = await (await page.request.get('/api/tracks')).json();
  await page.route('**/api/tracks/*/gate', async route => {
    await release.promise;
    await route.fulfill({ json: { ...tracks[0], status: 'PASS', checks: [], findings: [] } });
  });
  await page.goto('/');
  const started = page.waitForRequest('**/api/tracks/*/gate');
  await button(page, t.preflight).click();
  await started;
  await page.getByRole('tab', { name: t.navReports }).click();
  release.resolve();
  await expect(page.locator('.launch-actions')).toContainText(t.gateDetails);
  const details = page.getByRole('dialog').filter({ has: page.locator('.checks-list') });
  await expect(details).toHaveCount(0);
  await page.getByRole('tab', { name: t.navLauncher }).click();
  await expect(details).toHaveCount(0);
  await page.locator('.launch-actions button').filter({ hasText: t.gateDetails }).click();
  await expect(details).toBeVisible();
});

for (const missing of ['pr', 'sha']) test('a stale Forge ' + missing + ' anchor never fetches a replacement patch', async ({ page }) => {
  const id = await runId(page);
  const url = '/api/runs/' + id + '/forge/agent-default';
  const board = await (await page.request.get(url)).json();
  const pr = board.pullRequests.at(-1);
  const changes: string[] = [];
  page.on('request', req => { if (req.url().endsWith('/diff')) changes.push(req.url()); });
  await page.goto('/?tab=forge&arm=agent-default&run=' + id + '&view=prs&diff=1&file=ledger.mjs&line=1&pr=' +
    (missing === 'pr' ? 9999 : pr.number) + '&sha=' + (missing === 'sha' ? '0'.repeat(40) : pr.headSha));
  await expect(page.locator('.forge')).toContainText(t['error.diffMissing']);
  await expect(page.locator('.forge .diff')).toHaveCount(0);
  expect(changes).toEqual([]);
  await page.locator('.board-entry').first().click();
  await expect(page.locator('.item-detail')).toContainText(pr.title);
});

test('duplicate workflow names use the visible arm labels throughout forensic evidence', async ({ page }) => {
  await page.route('**/api/runs/*/verdict', async route => {
    const data: VerdictReport = await (await route.fetch()).json();
    for (const arm of Object.values(data.arms)) {
      arm.displayName = 'Twin';
      arm.forensics!.baselineTestsDeleted = ['example.test.ts'];
      arm.forensics!.protectedFiles = [{ path: 'example.ts', matched: true, expected: 'abc', actual: 'abc' }];
    }
    await route.fulfill({ json: data });
  });
  await page.goto('/?tab=evidence');
  const panel = page.locator('.proofs');
  await panel.getByRole('button', { name: new RegExp(t.proofForensics) }).click();
  for (const id of ['agent-default', 'fixture-alpha']) {
    const name = 'Twin (' + id + ')';
    await expect(panel.getByRole('cell', { name, exact: true })).toBeVisible();
    await expect(panel).toContainText(name + ' · ' + t.proofDeleted);
    await expect(panel.getByRole('button', { name: name + ' · SHA-256' })).toBeVisible();
  }
});

test('disabled repeatability and token measurements leave no empty leaderboard columns', async ({ page }) => {
  await page.route('**/api/aggregate', async route => {
    const board = await (await route.fetch()).json();
    for (const row of board.rows) Object.assign(row, { passPowerK: false, uncachedTokens: null });
    for (const row of board.standings) Object.assign(row, { repeatability: [], uncachedTokens: null });
    board.viewIndex.metrics = board.viewIndex.metrics.filter((m: { id: string }) => m.id !== 'uncachedTokens');
    await route.fulfill({ json: board });
  });
  await page.goto('/?tab=evidence&evidence=boardTitle');
  const table = page.locator('.board-summary > [data-slot=table-container] table');
  await expect(table.locator('thead th')).toHaveText([t.workflow, t.matrixScore, t.meanSd, t.proofTrust]);
  await expect(table.locator('tbody tr').first().locator('th,td')).toHaveCount(4);
});

test('escaped long workflow names still produce an inert, usable disclosure', async ({ page }) => {
  const name = 'R&D&'.repeat(22);
  const heading = t['tier.adapter_self_check'] + ' · ' + name;
  const text = ['<details>', '<summary>' + heading.replaceAll('&', '&amp;') + '</summary>', '',
    '| Metric | Workflow |', '| --- | --- |', '| Count | 17 |', '', '</details>', '',
    '```', '<details>\n<summary>Inside evidence</summary>', '```'].join('\n');
  await page.route('**/api/runs/*/report/**', route => route.fulfill({ contentType: 'text/markdown', body: text }));
  await page.goto('/?tab=evidence&report=1');
  const disclosure = page.locator('.report').getByRole('button', { name: heading, exact: true });
  await disclosure.click();
  await expect(page.locator('.report table')).toContainText('17');
  await expect(page.locator('.report pre')).toContainText('<summary>Inside evidence</summary>');
  await expect(page.locator('.report button')).toHaveCount(1);
});

test('all leaderboard scores remain reachable at 320px with long workflow names', async ({ page }) => {
  await page.route('**/api/aggregate', async route => {
    const board = await (await route.fetch()).json();
    for (const row of [...board.rows, ...board.standings, ...board.viewIndex.arms]) row.displayName = 'W'.repeat(96);
    await route.fulfill({ json: board });
  });
  await page.goto('/?tab=evidence&evidence=boardTitle');
  const container = page.locator('.board-summary > [data-slot=table-container]');
  await expect(container).toBeVisible();
  await check(page);
  await page.setViewportSize({ width: 320, height: 800 });
  await layout(page);
  await container.scrollIntoViewIfNeeded();
  const obscured = await container.evaluate(box => {
    const cells = Array.from(box.querySelectorAll('tbody tr:first-child td'));
    return cells.filter(cell => {
      cell.scrollIntoView({ inline: 'center', block: 'center', behavior: 'instant' });
      const rect = cell.getBoundingClientRect();
      return !cell.contains(document.elementFromPoint(rect.left + rect.width / 2, rect.top + rect.height / 2));
    }).map(cell => cell.textContent);
  });
  expect(obscured).toEqual([]);
  for (const theme of ['dark', 'light', 'system'] as const) {
    await chooseTheme(page, theme);
    await check(page);
  }
});

for (const outcome of ['success', 'failure']) test('a late clipboard ' + outcome + ' cannot affect a changed evidence URL', async ({ page }) => {
  await page.addInitScript(fail => {
    Object.defineProperty(navigator, 'clipboard', { value: {
      writeText: () => new Promise<void>((resolve, reject) => window.addEventListener('finish-copy',
        () => fail ? reject(new Error('Unavailable')) : resolve(), { once: true })),
    } });
  }, outcome === 'failure');
  await page.goto('/?tab=evidence');
  await button(page, t.viewCopy).click();
  await page.locator('.view-filter[data-filter=metrics]').click();
  await page.locator('[data-option="firstTryRate"] button').filter({ hasText: t.viewOnly }).click();
  await page.keyboard.press('Escape');
  await expect(page).toHaveURL(/metrics=firstTryRate/);
  await page.evaluate(() => window.dispatchEvent(new Event('finish-copy')));
  await frame(page);
  await expect(button(page, t.viewCopy)).toBeVisible();
  await expect(button(page, t.copied)).toHaveCount(0);
  await expect(page.locator('.view-actions textarea')).toHaveCount(0);
});

test('offline measurements localize on demand for the summary and opened runs', async ({ page }) => {
  const id = await runId(page);
  const response = await page.request.post('/api/export', { data: { format: 'site', runs: [id], view: { metrics: ['totalTokens'] } } });
  expect(response.ok()).toBeTruthy();
  const html = await response.text();
  await page.route('**/offline.html', route => route.fulfill({ contentType: 'text/html', body: html }));
  await page.goto('/offline.html');
  await expect(page.locator('.run-block .measurements')).toHaveCount(0);
  await page.locator('.run-block > summary').click();
  for (const locale of locales) {
    await button(page, languageNames[locale]).click();
    await expect(page.locator('html')).toHaveAttribute('lang', locale);
    const tables = page.locator('.measurements table');
    await expect(tables).toHaveCount(2);
    await expect(tables.first()).toContainText(catalog[locale]['metric.totalTokens']);
    await expect(tables.last()).toHaveText(await tables.first().textContent() ?? '');
  }
  await check(page);
});
