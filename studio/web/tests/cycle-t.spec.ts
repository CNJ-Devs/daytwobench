import { expect, test, type Page } from '@playwright/test';
import { catalog } from '../src/i18n/catalog';
import type { AdapterInfo, RunState, VerdictReport } from '../src/types';
import { button, check, layout } from './checks';

const t = catalog.en;
const inspect = (page: Page, name: string) => button(page, t.inspectArm.replace('{name}', name));
const frame = (page: Page) => page.evaluate(() => new Promise<void>(done =>
  requestAnimationFrame(() => requestAnimationFrame(() => done()))));
async function scoredRun(page: Page) {
  const { runs } = await (await page.request.get('/api/runs')).json();
  return runs.find((run: RunState) => run.hasVerdict) as RunState;
}

test('a delayed profile hide cannot close a new custom draft', async ({ page }) => {
  const catalog = await (await page.request.get('/api/profiles')).json();
  await page.route('**/api/profiles', route => route.fulfill({ json: catalog }));
  const release = Promise.withResolvers<void>();
  await page.route('**/api/catalog/hide', async route => {
    await release.promise;
    const { id } = route.request().postDataJSON();
    catalog.profiles = catalog.profiles.filter((p: { id: string }) => p.id !== id);
    delete catalog.profileDigests[id];
    await route.fulfill({ json: {} });
  });
  await page.goto('/');
  await button(page, t.configurePo).click();
  const started = page.waitForRequest('**/api/catalog/hide');
  await button(page, t.hideLocally).click();
  await started;
  await button(page, t.saveCustom).click();
  await page.locator('#profile-name').fill('My new policy');
  const refreshed = page.waitForResponse('**/api/profiles');
  release.resolve();
  await refreshed;
  await frame(page);
  await expect(page.locator('#profile-name')).toHaveValue('My new policy');
  await page.keyboard.press('Escape');
  await expect(page.getByRole('alertdialog')).toBeVisible();
});

async function setCatalog(page: Page) {
  const { tracks: [source] } = await (await page.request.get('/api/tracks')).json();
  const custom = { ...source, trackId: 'editable', title: 'Second set', displayName: 'Second set', custom: true };
  const third = { ...source, trackId: 'third', title: 'Third set', displayName: 'Third set' };
  const tracks = [source, custom, third];
  await page.route('**/api/tracks', route => route.fulfill({ json: { tracks } }));
  return { tracks, source, custom, third };
}

test('a late set clone refreshes the catalog without replacing a newer selection', async ({ page }) => {
  const { tracks, source, custom } = await setCatalog(page);
  const release = Promise.withResolvers<void>();
  await page.route('**/api/catalog/clone', async route => {
    await release.promise;
    tracks.push({ ...source, trackId: route.request().postDataJSON().newId, custom: true });
    await route.fulfill({ json: {} });
  });
  await page.goto('/?track=' + source.trackId);
  await button(page, t.setDetails).click();
  await button(page, t.catalogClone).click();
  const started = page.waitForRequest('**/api/catalog/clone');
  await button(page, t.saveCustom).click();
  await started;
  await page.keyboard.press('Escape');
  await page.locator('#track').click();
  await page.getByRole('option', { name: /Second set/ }).click();
  await expect(page.locator('#track')).toContainText(custom.title);
  const refreshed = page.waitForResponse('**/api/tracks');
  release.resolve();
  await refreshed;
  await expect(page).toHaveURL(/track=editable/);
  await expect(page.locator('#track')).toContainText(custom.title);
});

test('Back during deletion keeps the newly selected set', async ({ page }) => {
  const { tracks, custom, third } = await setCatalog(page);
  const release = Promise.withResolvers<void>();
  await page.route('**/api/tracks/editable/draft', route => route.fulfill({ json: {
    ...custom, digest: 'e'.repeat(64), verifyCommands: ['node --test'],
    tasks: [{ id: 'task-01', title: 'Ticket', ticket: 'Original text' }],
  } }));
  await page.route('**/api/tracks/editable', async route => {
    await release.promise;
    tracks.splice(tracks.indexOf(custom), 1);
    await route.fulfill({ json: {} });
  });
  await page.goto('/?track=third');
  await expect(page.locator('#track')).toContainText(third.title);
  await page.evaluate(() => {
    history.pushState(null, '', '/?track=editable');
    window.dispatchEvent(new PopStateEvent('popstate'));
  });
  await button(page, t.editSequence).click();
  await button(page, t.removeSet).click();
  const started = page.waitForRequest('**/api/tracks/editable');
  await button(page, t.removeSet).click();
  expect((await started).method()).toBe('DELETE');
  await page.goBack();
  await expect(page.locator('#track')).toContainText(third.title);
  const refreshed = page.waitForResponse('**/api/tracks');
  release.resolve();
  await refreshed;
  await expect(page).toHaveURL(/track=third/);
  await expect(page.locator('#track')).toContainText(third.title);
});

test('dismissing a pending semantic review leaves workflow details as the only dialog', async ({ page }) => {
  const { tracks: [track] } = await (await page.request.get('/api/tracks')).json();
  const release = Promise.withResolvers<void>();
  await page.route('**/api/tracks/*/gate', async route => {
    const full = !route.request().postDataJSON().skipLlmGate;
    if (full) await release.promise;
    await route.fulfill({ json: { ...track, status: 'PASS', llmAuditRan: full, checks: [], findings: [] } });
  });
  await page.goto('/');
  await button(page, t.preflight).click();
  const started = page.waitForRequest('**/api/tracks/*/gate');
  await button(page, t.aiPreflight).click();
  await started;
  await page.keyboard.press('Escape');
  await inspect(page, 'Fixture Alpha').click();
  const response = page.waitForResponse('**/api/tracks/*/gate');
  release.resolve();
  await response;
  await frame(page);
  await expect(page.locator('.checks-list')).toHaveCount(0);
  await expect(page.locator('.workflow-details')).toBeVisible();
  await page.keyboard.press('Escape');
  await page.locator('.launch-actions button').filter({ hasText: t.gateDetails }).click();
  await expect(page.getByRole('dialog')).toContainText(t.fullAudit);
});

test('a focus refresh updates tool controls and readiness without resetting workflow edits', async ({ page }) => {
  const data = await (await page.request.get('/api/adapters')).json();
  const entry = data.adapters.find((a: AdapterInfo) => a.id === 'fixture-alpha');
  const id = 'ledger-tool';
  entry.workflow.runtime = { tools: [{ id }], readinessChecks: [] };
  const status = entry.readinessBySandbox?.seatbelt ?? entry.vendor;
  Object.assign(status, { ready: false, reasonCode: 'missing_tools', missingTools: [{ id, reason: 'unbound' }] });
  let bound = false;
  await page.route('**/api/adapters', route => route.fulfill({ json: data }));
  await page.route('**/api/tools', route => route.fulfill({ json: {
    tools: [{ id, bound, valid: bound, source: bound ? 'binding' : 'unbound' }],
  } }));
  await page.goto('/');
  await inspect(page, 'Fixture Alpha').click();
  await expect(page.locator('.tool-source')).toHaveText(t.tool_unbound);
  await page.locator('#wf-displayName').fill('My revision');
  bound = true;
  Object.assign(status, { ready: true, reasonCode: null, missingTools: [] });
  await page.evaluate(() => window.dispatchEvent(new Event('focus')));
  await expect(page.locator('.tool-result')).toHaveText(t.ready);
  await expect(page.locator('.tool-source')).toHaveText(t.tool_bound);
  await expect(button(page, t.toolUnbind)).toBeVisible();
  await expect(button(page, t.toolReplace)).toBeVisible();
  await expect(page.locator('#wf-displayName')).toHaveValue('My revision');
});

test('failed note saves survive dismissal and stay with the originating cell through retry', async ({ page }) => {
  const { runId } = await scoredRun(page);
  const release = Promise.withResolvers<void>();
  const key = 'agent-default/task-01';
  let failed = false;
  await page.route('**/api/runs/*/annotations', async route => {
    if (route.request().method() === 'GET') return route.fulfill({ json: {} });
    await release.promise;
    if (!failed) {
      failed = true;
      return route.fulfill({ status: 503, json: { error: 'Note write unavailable' } });
    }
    await route.fulfill({ json: { [key]: { note: route.request().postDataJSON().note } } });
  });
  await page.goto('/?tab=evidence&run=' + runId);
  const cell = (task: string) => page.locator('.task-verdict .matrix-cell').filter({ hasText: 'Agent Default · ' + task });
  await cell('task-01').click();
  const note = page.locator('#analysis-note');
  await note.fill('Review the ledger');
  const started = page.waitForRequest('**/api/runs/*/annotations');
  await button(page, t.saveCell).click();
  expect((await started).postDataJSON()).toEqual({ armId: 'agent-default', taskId: 'task-01', note: 'Review the ledger' });
  await page.keyboard.press('Escape');
  const response = page.waitForResponse('**/api/runs/*/annotations');
  release.resolve();
  expect((await response).status()).toBe(503);
  await cell('task-02').click();
  await expect(note).toBeEditable();
  await expect(note).toHaveValue('');
  await expect.soft(page.locator('.evidence-sheet')).not.toContainText('Note write unavailable');
  await page.keyboard.press('Escape');
  await cell('task-01').click();
  await expect(note).toHaveValue('Review the ledger');
  await expect(page.locator('.evidence-sheet')).toContainText('Note write unavailable');
  await button(page, t.saveCell).click();
  await expect(page.locator('.evidence-sheet')).toContainText(t.recordSaved);
  await expect(page.locator('.evidence-sheet')).not.toContainText('Note write unavailable');
});

test('an explicit Forge issue remains selected when it leaves the open filter', async ({ page }) => {
  const run = await scoredRun(page);
  const url = '/api/runs/' + run.runId + '/forge/agent-default';
  const board = await (await page.request.get(url)).json();
  const issues = board.issues.slice(0, 2).map((issue: object, i: number) => ({
    ...issue, id: i + 1, title: 'Ticket ' + (i + 1), state: 'open',
  }));
  await page.route('**/api/runs', route => route.fulfill({ json: { runs: [run] } }));
  await page.route('**' + url, route => route.fulfill({ json: { ...board, issues } }));
  await page.goto('/?tab=forge&run=' + run.runId + '&arm=agent-default&view=issues&filter=open&issue=1');
  await expect(page.locator('.item-header')).toContainText('Ticket 1');
  issues[0].state = 'closed';
  run.verdictSha256 = 'e'.repeat(64);
  await page.evaluate(() => window.dispatchEvent(new Event('daytwobench:refresh')));
  await expect(page.locator('.board-entry')).toHaveCount(1);
  await expect(page.locator('.board-entry')).toContainText('Ticket 2');
  await expect(page.locator('.item-header')).toContainText('Ticket 1');
  await expect(page.locator('.item-header')).toContainText(t['status.closed']);
  await expect(page).toHaveURL(/issue=1/);
  await page.locator('.board-entry').click();
  await expect(page.locator('.item-header')).toContainText('Ticket 2');
});

for (const tab of ['live', 'evidence']) test('long workflow names leave ' + tab + ' columns reachable at 320px', async ({ page }) => {
  const { runId } = await scoredRun(page);
  const name = 'W'.repeat(96);
  const url = '/api/runs/' + runId + (tab === 'live' ? '' : '/verdict');
  const data = await (await page.request.get(url)).json();
  (data.state ?? data).arms['agent-default'].displayName = name;
  await page.route('**' + url, route => route.fulfill({ json: data }));
  await page.goto('/?tab=' + tab + '&run=' + runId);
  const cells = page.locator(tab === 'live' ? '.matrix td:first-child' : '.results td:first-child').filter({ hasText: name });
  await expect(cells).toHaveCount(tab === 'live' ? 1 : 1 + data.arms['agent-default'].epochs.length);
  await layout(page);
  await page.setViewportSize({ width: 320, height: 740 });
  for (const cell of await cells.all()) {
    await expect(cell).toHaveCSS('position', 'static');
    await expect(cell).toHaveCSS('white-space', 'normal');
    expect(await cell.evaluate(node => node.getBoundingClientRect().width)).toBeLessThan(200);
  }
  await check(page);
});

async function holdClipboard(page: Page) {
  await page.addInitScript(() => {
    const writes: string[] = [];
    Object.defineProperty(navigator, 'clipboard', { configurable: true, value: {
      writeText: (text: string) => new Promise<void>((resolve, reject) => {
        const i = writes.push(text) - 1;
        window.addEventListener('finish-copy-' + i, event => {
          if ((event as CustomEvent).detail) reject(new Error('Clipboard unavailable'));
          else resolve();
        }, { once: true });
      }),
    } });
    Object.assign(window, { writes });
  });
  return {
    texts: () => page.evaluate(() => Reflect.get(window, 'writes') as string[]),
    finish: async (i: number, fail = false) => {
      await page.evaluate(({ i, fail }) => window.dispatchEvent(new CustomEvent('finish-copy-' + i, { detail: fail })), { i, fail });
      await frame(page);
    },
  };
}

for (const fail of [false, true]) test('the most recent command owns ' + (fail ? 'manual fallback' : 'copy confirmation'), async ({ page }) => {
  const clipboard = await holdClipboard(page);
  await page.goto('/');
  await expect(button(page, t.runBenchmark)).toBeEnabled();
  await button(page, t.cliTitle).click();
  const section = (title: string) => page.locator('.agent-section').filter({ hasText: title });
  const plan = section(t.cliPlan), start = section(t.cliStart);
  await plan.getByRole('button', { name: t.copyCommand }).click();
  await start.getByRole('button', { name: t.copyCommand }).click();
  const writes = await clipboard.texts();
  expect(writes).toEqual([expect.stringContaining('daytwobench plan'), expect.stringContaining('daytwobench start')]);
  await clipboard.finish(0);
  expect(await plan.textContent()).not.toContain(t.copied);
  await clipboard.finish(1, fail);
  if (fail) {
    await expect(start.locator('textarea')).toHaveValue(writes[1]);
    await expect(start.locator('textarea')).toBeFocused();
  } else await expect(start.getByRole('button', { name: t.copied })).toBeVisible();
  await expect(plan.getByRole('button', { name: t.copyCommand })).toBeVisible();
});

for (const pending of [false, true]) test('changing Live tasks retires a ' + (pending ? 'pending' : 'confirmed') + ' SHA copy', async ({ page }) => {
  const { runId } = await scoredRun(page);
  const clipboard = await holdClipboard(page);
  await page.goto('/?tab=live&arm=agent-default&run=' + runId + '&task=task-01');
  const sha = page.locator('.selection-banner .sha');
  await sha.click();
  const [first] = await clipboard.texts();
  expect(first).toMatch(/^[a-f0-9]{40}$/);
  if (!pending) {
    await clipboard.finish(0);
    await expect(sha).toContainText(t.copied);
  }
  await page.locator('.matrix .matrix-cell').filter({ hasText: 'Agent Default task-02' }).click();
  await expect(sha).not.toHaveAttribute('title', first);
  if (pending) await clipboard.finish(0);
  expect(await sha.textContent()).not.toContain(t.copied);
  await sha.click();
  expect((await clipboard.texts())[1]).toBe(await sha.getAttribute('title'));
  await clipboard.finish(1);
  await expect(sha).toContainText(t.copied);
});

test('duplicate workflow names expose the ID on both actions and in the existing draft', async ({ page }) => {
  const data = await (await page.request.get('/api/adapters')).json();
  const baseline = data.adapters.find((a: AdapterInfo) => a.id === 'agent-default');
  const alpha = data.adapters.find((a: AdapterInfo) => a.id === 'fixture-alpha');
  const twins = ['twin-a', 'twin-b'].map(id => ({
    ...alpha, id, displayName: 'Twin', workflow: { ...alpha.workflow, id, displayName: 'Twin' },
  }));
  await page.route('**/api/adapters', route => route.fulfill({ json: { adapters: [baseline, alpha, ...twins] } }));
  await page.goto('/');
  await expect(page.getByRole('checkbox', { name: 'Fixture Alpha', exact: true })).toBeVisible();
  for (const { id } of twins) {
    const label = 'Twin (' + id + ')';
    await expect(page.getByRole('checkbox', { name: label, exact: true })).toBeVisible();
    await inspect(page, label).click();
    await expect(page.locator('#wf-id')).toHaveValue(id);
    await expect(page.locator('#wf-id')).not.toBeEditable();
    await expect(page.locator('#wf-displayName')).toHaveValue('Twin');
    await page.keyboard.press('Escape');
  }
  await check(page);
});

test('a built-in workflow without an editable draft still identifies itself in details', async ({ page }) => {
  await page.goto('/');
  await inspect(page, 'Agent Default').click();
  await expect(page.locator('.workflow-details .facts')).toContainText('agent-default');
});

test('copying a Seatbelt reproduction omits an unapplied agent effort and keeps the judge', async ({ page }) => {
  const { runId } = await scoredRun(page);
  const clipboard = await holdClipboard(page);
  const url = '/api/runs/' + runId + '/verdict';
  const report: VerdictReport = await (await page.request.get(url)).json();
  report.provenance.config = { ...report.provenance.config, model: 'basic-cli', modelParams: {},
    judgeModel: 'gpt-6.3-astra', judgeReasoningEffort: 'high', isolationMode: 'seatbelt', reasoningEffort: 'persistent' };
  await page.route('**' + url, route => route.fulfill({ json: report }));
  await page.goto('/?tab=evidence&run=' + runId);
  await button(page, t.proofConfig).click();
  await clipboard.finish(0);
  const { reasoningEffort: _, ...expected } = report.provenance.config;
  expect(JSON.parse((await clipboard.texts())[0])).toEqual(expected);
});
