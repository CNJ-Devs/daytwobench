import { locales } from '../src/i18n/catalog';
import { expect, test, type Page } from '@playwright/test';
import type { RunState } from '../src/types';
import { audit, button, chooseTheme, layout } from './checks';

let runs: RunState[];
let smoke: RunState | undefined;
const problems = new WeakMap<Page, string[]>();

test.beforeAll(async ({ request }) => {
  const health = await (await request.get('/api/health')).json();
  expect(health.app).toBe('DayTwoBench Studio');
  runs = (await (await request.get('/api/runs')).json()).runs;
  smoke = runs.find(r => r.hasVerdict && r.trackId === 'mini-oracle-ts' &&
    r.arms['agent-default']?.status === 'completed' && r.arms['fixture-alpha']?.status === 'completed');
});

test.beforeEach(async ({ page }) => {
  const errors: string[] = [];
  problems.set(page, errors);
  page.on('pageerror', e => errors.push(e.message));
  page.on('console', m => { if (m.type() === 'error') errors.push(m.text().slice(0, 120)); });
  // These read-only scenarios allow only a deterministic gate request to cross the write boundary.
  await page.route('**/api/**', async route => {
    const req = route.request();
    if (req.method() === 'GET' || (req.url().endsWith('/gate') && req.postDataJSON().skipLlmGate === true)) {
      return route.continue();
    }
    errors.push('Unexpected write request');
    return route.abort();
  });
});
test.afterEach(async ({ page }) => { expect(problems.get(page)).toEqual([]); });

const combo = (page: Page, name: string) => page.getByRole('combobox', { name, exact: true });
const tab = (page: Page, name: string) => page.getByRole('tab', { name, exact: true });
const url = (t: string, arm = 'agent-default') => `/?tab=${t}&run=${smoke?.runId ?? ''}&arm=${arm}`;
const shot = (page: Page, name: string) => layout(page, name, !name.startsWith('effort'));
async function checkSelect(page: Page, label: string) {
  const trigger = combo(page, label);
  const inset = await trigger.evaluate(el => el.getBoundingClientRect().right - el.lastElementChild!.getBoundingClientRect().right);
  await trigger.focus();
  await trigger.press('ArrowDown');
  await expect(page.getByRole('listbox')).toBeVisible();
  await expect(page.getByRole('option').first()).toBeVisible();
  expect(inset).toBeGreaterThanOrEqual(10);
  await expect(page.locator('select')).toHaveCount(0);
  await page.keyboard.press('Escape');
  await expect(trigger).toBeFocused();
}

for (const mode of ['light', 'dark']) {
  test(`${mode} · launch, set preflight, keyboard navigation and configuration`, async ({ page }) => {
    await page.goto('/');
    await expect(page.locator('.workflow-panel .rail-card')).toHaveCount(5);
    await expect(page.locator('html')).not.toHaveClass(/dark/);
    if (mode === 'dark') await chooseTheme(page, 'dark');
    await page.reload();
    await expect(page.locator('#track')).toBeVisible();
    expect(await page.locator('html').evaluate(el => el.classList.contains('dark'))).toBe(mode === 'dark');
    await expect(combo(page, 'Model')).toContainText('GPT-6.3 Astra');
    await expect(page.locator('.brand img')).toHaveAttribute('src', '/daytwobench-mark-' + mode + '.svg');
    expect(await page.locator('.brand img').evaluate(img => (img as HTMLImageElement).naturalWidth > 0)).toBe(true);
    await expect(page.locator('link[rel=icon]')).toHaveAttribute('href', '/daytwobench-mark-' + mode + '.svg');
    await expect(button(page, 'Advanced')).toHaveCount(0);
    await expect(page.locator('.config .disclosure, .config input:not([type=hidden])')).toHaveCount(0);
    await shot(page, 'launcher-' + mode);
    await audit(page);
    const expand = page.locator('.task-panel .expand');
    await expand.press('Enter');
    await expect(page.getByRole('searchbox')).toBeFocused();
    await expect(page.getByRole('dialog').getByRole('radio', { checked: true })).toHaveCount(1);
    await page.keyboard.press('Escape');
    await expect(expand).toBeFocused();
    await checkSelect(page, 'Virtual PO');
    await checkSelect(page, 'Isolation');
    await checkSelect(page, 'Model');
    await button(page, 'Model parameters').click();
    await checkSelect(page, 'Reasoning effort');
    await combo(page, 'Reasoning effort').click();
    await expect(page.getByRole('option').first()).toBeFocused();
    const zIndex = (selector: string) => page.locator(selector).evaluate(el => Number(getComputedStyle(el).zIndex));
    expect(await zIndex('[data-slot=select-layer]:has([role=listbox])')).toBeGreaterThan(await zIndex('[data-slot=sheet-content]'));
    await shot(page, 'effort-' + mode);
    await page.keyboard.press('End');
    await expect(page.getByRole('option').last()).toBeFocused();
    await page.keyboard.press('Enter');
    await expect(combo(page, 'Reasoning effort')).toHaveText('low');
    await button(page, 'Apply').click();
    await expect(page.locator('.parameter-tags')).toContainText('low');
    await expect(page.locator('.workflow-panel [role=checkbox][aria-checked=true]')).toHaveCount(1);
    await expect(page.locator('#arm-agent-default')).toBeChecked();
    await button(page, 'Select all').click();
    await button(page, 'Clear all').click();
    await expect(button(page, 'Start benchmark')).toBeDisabled();
    await button(page, 'Select all').click();
    const slider = page.getByRole('slider', { name: 'Max concurrent sessions' });
    await slider.press('Home');
    await expect(slider).toHaveAttribute('aria-valuenow', '1');
    await expect(combo(page, 'Handoff QA')).toHaveText('Follow main');
    await combo(page, 'Handoff QA').click();
    await expect(page.getByRole('option').first()).toHaveText('Off');
    await page.getByRole('option').first().click();
    await combo(page, 'Virtual PO').click();
    await page.getByRole('option', { name: 'Off (human replies)' }).click();
    await expect(combo(page, 'Virtual PO')).toHaveText('Off (human replies)');
    await button(page, 'Reset configuration').click();
    await expect(page.locator('.workflow-panel [role=checkbox][aria-checked=true]')).toHaveCount(1);
    await expect(page.locator('#arm-agent-default')).toBeChecked();
    await expect(page.locator('.parameter-tags')).toContainText('persistent');
    await expect(combo(page, 'Virtual PO')).toHaveText('Strict Product Owner');
    await expect(combo(page, 'Handoff QA')).toHaveText('Follow main');
    await button(page, 'Inspect Agent Default').click();
    await expect(page.getByRole('dialog')).toContainText('Built-in control');
    await page.keyboard.press('Escape');
    await page.locator('#track').click();
    await expect(page.getByRole('dialog')).toContainText('Language');
    await page.keyboard.press('Escape');
    await button(page, 'Evaluation set preflight').click();
    await expect(page.getByRole('dialog')).toContainText('Offline preflight');
    await expect(page.locator('.checks-list')).toContainText('Pass');
    await audit(page);
    await page.keyboard.press('Escape');
    await tab(page, 'Launcher').focus();
    await page.keyboard.press('ArrowRight');
    await expect(tab(page, 'Forge')).toHaveAttribute('aria-selected', 'true');
  });

  test(`${mode} · real run, PR, checks, issue timeline, anchors and reports`, async ({ page }) => {
    expect(smoke, 'The offline two-arm evidence fixture must be available.').toBeDefined();
    await page.goto(url('live'));
    if (mode === 'dark') await chooseTheme(page, 'dark');
    await expect(page.locator('.event-stream .event-row').first()).toBeVisible();
    await shot(page, 'live-' + mode);
    await audit(page);
    await checkSelect(page, 'Run');
    await page.locator('.matrix-cell').nth(1).click();
    await expect(page.locator('.selection-banner')).toContainText('task-01');
    await button(page, 'Show all').click();
    await page.locator('summary').first().click();
    await expect(page.locator('.event-row[open] pre')).toBeVisible();
    await tab(page, 'Forge').click();
    await expect(page.locator('.board-entry')).toHaveCount(3);
    await expect(page.locator('.item-detail .markdown')).toBeVisible();
    await shot(page, 'forge-' + mode);
    await audit(page);
    await checkSelect(page, 'Run');
    await checkSelect(page, 'Forge arm');
    await expect(page.locator('.forge-toolbar')).toContainText(/commits/i);
    await expect(page.locator('.board-entry[aria-pressed=true]')).toHaveCount(1);
    await combo(page, 'Forge arm').click();
    await page.getByRole('option', { name: 'Fixture Alpha', exact: true }).click();
    await expect(combo(page, 'Forge arm')).toHaveText('Fixture Alpha');
    await page.locator('.board-entry').last().click();
    await button(page, /Host checks/).click();
    await expect(page.locator('.check-log')).toContainText('Exit 0');
    await button(page, /Unified diff/).click();
    await expect(page.locator('.diff')).toContainText('diff --git');
    await expect(page.locator('.diff-line[data-kind=add]').first()).toBeVisible();
    await shot(page, 'diff-' + mode);
    await audit(page);
    await button(page, /Closes #\d+/).first().click();
    await expect(page.locator('.timeline')).toContainText('Merged PR #1');
    await expect(page.locator('.anchors .source-link').first()).toBeVisible();
    await expect(page.locator('.item-header .issue-labels')).toContainText('status:');
    await expect(page.locator('.item-header .issue-labels')).toContainText('type:');
    await shot(page, 'issues-' + mode);
    await audit(page);
    const anchor = page.locator('.source-link').first();
    const link = await anchor.getAttribute('href');
    expect(link).toMatch(/sha=[0-9a-f]{40}/);
    await anchor.click();
    await expect(page.locator('.diff')).toContainText('diff --git');
    const line = page.locator('.diff-line[aria-current=location]');
    await expect(line).toBeFocused();
    await expect(line).toBeInViewport();
    expect(await line.innerText()).toContain(new URL(page.url()).searchParams.get('line')!);
    await page.reload();
    await expect(line).toBeFocused();
    await page.getByRole('tab', { name: /Issues/ }).click();
    await page.getByRole('radio', { name: 'Open', exact: true }).click();
    await expect(page.locator('.board-index [data-tone=merged]')).toHaveCount(0);
    await page.getByRole('radio', { name: 'Closed', exact: true }).click();
    await expect(page.locator('.board-entry').first()).toContainText('Closed');
    await button(page, /\d+ commits/).click();
    await expect(page.getByRole('dialog')).toContainText('Refs: #1');
    await page.keyboard.press('Escape');
    await tab(page, 'Reports').click();
    await expect(page.locator('.results').last()).toContainText('Verified closures');
    await shot(page, 'evidence-' + mode);
    await audit(page);
    await checkSelect(page, 'Run');
    await page.getByRole('radio', { name: 'Docs', exact: true }).click();
    await expect(page.locator('.legend')).toContainText('Active lines');
    await button(page, /Local Forge integrity/).click();
    await expect(page.locator('.audit-details')).toBeVisible();
    await button(page, 'Blind Collaborative Comprehension').click();
    await expect(page.locator('.qa-result').first()).toBeVisible();
    await button(page, 'Benchmark report').click();
    await expect(page.locator('.report')).toContainText('DayTwoBench');
    await combo(page, 'Report language').click();
    await page.getByRole('option', { name: '简体中文' }).click();
    await expect(page.locator('.report[lang=zh-CN]')).toContainText('DayTwoBench');
    await expect(page.getByRole('link', { name: 'Markdown' })).toHaveAttribute('href', /\/report\/zh-CN$/);
    const download = page.waitForEvent('download');
    await page.getByRole('link', { name: 'Results JSON' }).click();
    expect((await download).suggestedFilename()).toBe(smoke!.runId + '.json');
  });
}

test('a long track exposes every ticket without pushing configuration behind 24 rows', async ({ page }) => {
  const tasks = Array.from({ length: 24 }, (_, i) => ({
    id: 'task-' + String(i + 1).padStart(2, '0'), order: i + 1, title: 'Public ticket ' + (i + 1),
  }));
  const epochs = Array.from({ length: 4 }, (_, i) => ({
    id: 'e' + i, title: 'Phase ' + (i + 1), taskIds: tasks.slice(i * 6, i * 6 + 6).map(t => t.id),
  }));
  await page.route('**/api/tracks', async route => {
    const catalog = await (await route.fetch()).json();
    await route.fulfill({ json: { tracks: [{ ...catalog.tracks[0], tasks, epochs }, { ...catalog.tracks[0], trackId: 'short', title: 'Short set' }] } });
  });
  await page.setViewportSize({ width: 1440, height: 960 });
  await page.goto('/');
  const panel = page.locator('.task-panel');
  await expect(panel.locator('.rail-card')).toHaveCount(2);
  await expect(page.locator('#track')).toContainText('E1–E4');
  await expect(panel.locator('.sequence')).toHaveCount(0);
  expect((await page.locator('.config').boundingBox())!.y).toBeLessThan(950);
  for (const width of [1440, 1024, 690, 390, 320]) {
    await page.setViewportSize({ width, height: 900 });
    const geometry = () => page.evaluate(async () => {
      await document.fonts.ready;
      return Array.from(document.querySelectorAll('.workflow-panel, .task-panel, .config, .recent')).map(el => {
        const rect = el.getBoundingClientRect();
        return [rect.top + scrollY, rect.left, rect.width, rect.height].map(Math.round);
      });
    });
    await page.evaluate(() => new Promise<void>(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve()))));
    const initial = await geometry();
    await page.locator('#track').press('Enter');
    const drawer = page.getByRole('dialog');
    await expect(drawer.locator('.sequence li > span:first-of-type')).toHaveText(tasks.map(t => t.title));
    await expect(drawer.locator('.sequence [data-slot=badge]')).toHaveText(tasks.map(t => 'E' + Math.ceil(t.order / 6)));
    await drawer.locator('.sequence li').last().scrollIntoViewIfNeeded();
    await expect(drawer.locator('.sequence li').last()).toBeInViewport();
    await page.keyboard.press('Escape');
    await expect(page.locator('#track')).toBeFocused();
    expect(await geometry()).toEqual(initial);
    expect(await panel.locator('.rail').evaluate(el => el.scrollHeight - el.clientHeight)).toBe(0);
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
    if (width === 1440) { await shot(page, 'task-pages'); await audit(page); }
  }
  await panel.getByRole('radio').last().click();
  await expect(page.locator('#track')).toContainText('short');
  await panel.getByRole('radio').last().press('ArrowLeft');
  await expect(page.locator('#track')).toContainText('E1–E4');
});

test('skip link appears on keyboard focus and transfers focus to the workspace', async ({ page }) => {
  await page.goto('/');
  const skip = page.getByRole('link', { name: 'Skip to content' });
  await expect(skip).toHaveCSS('clip-path', 'inset(50%)');
  await page.keyboard.press('Tab');
  await expect(skip).toBeFocused();
  await expect(skip).toHaveCSS('clip-path', 'none');
  await page.keyboard.press('Enter');
  await expect(page.getByRole('main')).toBeFocused();
  await expect(skip).toHaveCSS('clip-path', 'inset(50%)');
});

test('schema constraints, focus recovery and unsaved changes never start an evaluation', async ({ page }) => {
  await page.goto('/');
  await expect(combo(page, 'Model')).toHaveAttribute('data-slot', 'select-trigger');
  await expect(page.locator('input#model')).toHaveCount(0);
  await button(page, 'Configure virtual PO').click();
  await button(page, 'Save as custom').click();
  await page.locator('#profile-name').fill('Test policy');
  await expect(page.locator('#profile-name')).toHaveValue('Test policy');
  await expect(page.locator('#profile-name')).toBeFocused();
  await page.locator('#profile-id').fill('test-policy');
  const timeout = page.locator('#profile-taskTimeoutSec');
  await expect(timeout).toHaveValue('0');
  await timeout.fill('-1');
  await button(page, 'Create profile').click();
  await expect(timeout).toBeFocused();
  await expect(timeout).toHaveAccessibleDescription('Enter a whole number of 0 or more.');
  await timeout.fill('7200');
  await expect(timeout).toHaveAttribute('aria-invalid', 'false');
  await timeout.fill('0');
  await expect(timeout).toHaveAttribute('aria-invalid', 'false');
  await page.keyboard.press('Escape');
  await button(page, 'Keep editing').click();
  await expect(timeout).toHaveValue('0');
  await page.keyboard.press('Escape');
  await button(page, 'Discard changes').click();
  const rounds = page.getByRole('radiogroup', { name: 'Rework rounds' });
  await expect(rounds.getByRole('radio')).toHaveText(['0', '1', '2']);
  const one = rounds.getByRole('radio', { name: '1' });
  await one.click();
  await expect(one).toBeFocused();
  await one.press('ArrowLeft');
  await expect(rounds.getByRole('radio', { name: '0' })).toBeChecked();
  await page.keyboard.press('ArrowRight');
  await expect(one).toBeChecked();
  await audit(page);
});

test('source-only installation keeps the control available and handles an empty run catalog', async ({ page }) => {
  await page.route('**/api/runs', route => route.fulfill({ json: { runs: [] } }));
  await page.route('**/api/adapters', async route => {
    const response = await route.fetch();
    const data = await response.json();
    for (const item of data.adapters) {
      item.vendor.ready = item.id === 'agent-default';
      item.readinessBySandbox = undefined;
    }
    await route.fulfill({ json: data });
  });
  await page.goto('/');
  await expect(page.getByRole('checkbox', { name: 'Agent Default' })).toBeChecked();
  await expect(page.getByRole('checkbox', { name: 'Fixture Alpha' })).toBeDisabled();
  await expect(page.getByRole('slider', { name: 'Max concurrent sessions' })).toHaveAttribute('aria-valuenow', '1');
  for (const name of ['Launcher', 'Forge', 'Reports']) {
    if (name === 'Launcher') await page.goto('/?tab=live');
    else await tab(page, name).click();
    await expect(tab(page, name)).toHaveAttribute('aria-selected', 'true');
    await expect(page.getByText('No runs yet', { exact: true })).toBeVisible();
    await expect(page.locator('h1:visible')).toHaveCount(1);
    await expect(combo(page, 'Run')).toHaveCount(0);
    await expect(page.locator('select')).toHaveCount(0);
    await audit(page);
  }
  await button(page, 'Open Launcher').click();
  await expect(tab(page, 'Launcher')).toHaveAttribute('aria-selected', 'true');
});

test('a failed grade can be reviewed without resetting completed arms', async ({ page }) => {
  expect(smoke, 'The offline two-arm evidence fixture must be available.').toBeDefined();
  await page.route('**/api/runs/' + smoke!.runId, async route => {
    const details = await (await route.fetch()).json();
    details.state.status = 'failed';
    details.state.error = 'Previous grading pass was interrupted.';
    await route.fulfill({ json: details });
  });
  await page.goto(url('live'));
  await expect(button(page, 'Grade run')).toBeVisible();
  await expect(button(page, 'Retry failed arms')).toHaveCount(0);
  await button(page, 'Grade run').click();
  await expect(page.getByRole('alertdialog')).toContainText('previous verdict will be archived');
  await button(page, 'Go back').click();
  await expect(button(page, 'Grade run')).toBeFocused();
});

for (const width of [320, 390, 768, 1024]) {
  test(`${width}px · responsive navigation, tables and controls`, async ({ page }) => {
    await page.setViewportSize({ width, height: 844 });
    await page.goto(smoke ? url('launcher') : '/');
    await expect(page.locator('.workflow-panel')).toBeVisible();
    for (const [label, key, target] of [
      ['Launcher', 'launcher', '.workflow-panel'], ['Launcher', 'live', '.event-stream'],
      ['Forge', 'forge', '.item-detail .markdown'], ['Reports', 'evidence', '.audit'],
    ]) {
      if (!smoke && key !== 'launcher') continue;
      if (key === 'live') await page.goto(url('live'));
      else await tab(page, label).click();
      await expect(tab(page, label)).toHaveAttribute('aria-selected', 'true');
      await expect(page.locator(target)).toBeVisible();
      await expect(page.locator('h1:visible')).toHaveCount(1);
      await shot(page, key + '-' + width);
      // The tab keeps the pointer hit area. Measure the visible keyboard
      // indicator against the label after switching input methods in place.
      if (width === 390) await audit(page);
      await tab(page, label).press('Enter');
      const clearance = await tab(page, label).evaluate(el => {
        const style = getComputedStyle(el);
        const ring = getComputedStyle(el, '::before');
        if (ring.outlineStyle !== 'solid' || parseFloat(ring.outlineWidth) < 2) return 0;
        return Math.min(parseFloat(style.paddingLeft) - parseFloat(ring.left),
          parseFloat(style.paddingRight) - parseFloat(ring.right)) + parseFloat(ring.outlineOffset);
      });
      expect(clearance, 'Keep the focus ring clear of the tab label').toBeGreaterThanOrEqual(2);
      if (key === 'live') await expect(page.locator('.workflow-panel')).toBeVisible();
    }
  });
}

test('workflow rails keep a stable footprint and selection spans the filtered grid', async ({ page }) => {
  await page.route('**/api/adapters', async route => {
    const { adapters } = await (await route.fetch()).json();
    const base = adapters[0];
    const rows = Array.from({ length: 32 }, (_, i) => ({ ...base, id: 'arm-' + i, displayName: 'Method ' + i,
      readinessBySandbox: undefined, vendor: { ...base.vendor, ready: i !== 31 } }));
    await route.fulfill({ json: { adapters: rows } });
  });
  await page.goto('/');
  const panel = page.locator('.workflow-panel');
  await expect(panel.locator('.counter')).toHaveText('0 / 31');
  await button(page, 'Select all').click();
  await expect(panel.locator('.counter')).toHaveText('31 / 31');
  await expect(panel.locator('.rail-card')).toHaveCount(32);
  const before = (await panel.boundingBox())!.height;
  await button(page, 'Clear all').click();
  await button(page, 'Next page · Workflow arms').press('End');
  await expect(panel.locator('#arm-arm-31')).toBeInViewport();
  await expect(button(page, 'Next page · Workflow arms')).toBeDisabled();
  await expect(panel.locator('.counter')).toHaveText('0 / 31');
  await panel.locator('.expand').click();
  const grid = page.getByRole('dialog');
  await grid.getByRole('searchbox').fill('Method 31');
  await expect(grid.locator('.rail-card')).toHaveCount(1);
  await grid.getByRole('button', { name: 'Select all' }).click();
  await expect(grid.locator('footer')).toContainText('31 selected');
  await grid.getByRole('button', { name: 'Done' }).click();
  await expect(panel.locator('#arm-arm-31')).toBeDisabled();
  await expect(panel.locator('#arm-arm-30')).toBeChecked();
  await expect(panel.locator('.counter')).toHaveText('31 / 31');
  expect((await panel.boundingBox())!.height).toBe(before);
  await page.mouse.move(360, 370);
  await page.mouse.wheel(0, 400);
  await expect.poll(() => page.evaluate(() => scrollY)).toBeGreaterThan(0);
  await audit(page);
});

for (const width of [1440, 320]) for (const locale of locales) {
  test('run pages in all theme modes at ' + width + 'px · ' + locale, async ({ page }) => {
    expect(smoke).toBeDefined();
    await page.setViewportSize({ width, height: width === 320 ? 820 : 960 });
    await page.addInitScript(code => {
      localStorage.setItem('daytwobench-locale', code);
      localStorage.removeItem('daytwobench-theme');
    }, locale);
    for (const [view, ready] of [
      ['live', '.event-stream .event-row'],
      ['forge', '.item-detail .markdown'],
      ['evidence', '.task-verdict tbody tr'],
    ] as const) {
      await page.emulateMedia({ colorScheme: 'dark' });
      await page.goto(url(view));
      await expect(page.locator('html')).toHaveAttribute('lang', locale);
      await expect(page.locator(ready).first()).toBeVisible();
      await page.evaluate(() => document.fonts.ready);
      for (const mode of ['system', 'light', 'dark'] as const) {
        await test.step(view + ' · ' + mode, async () => {
          if (mode !== 'system') await chooseTheme(page, mode);
          await expect(page.locator('html')).toHaveAttribute('data-theme', mode);
          await expect(page.locator('html')).toHaveCSS('color-scheme', mode === 'light' ? 'light' : 'dark');
          await expect(page.locator('select')).toHaveCount(0);
          expect(await page.evaluate(() => document.documentElement.scrollWidth - innerWidth)).toBe(0);
          await audit(page);
        });
      }
    }
  });
}

test('a missing run never falls back to a different verdict', async ({ page }) => {
  const verdicts: string[] = [];
  page.on('request', request => {
    if (new URL(request.url()).pathname.endsWith('/verdict')) verdicts.push(request.url());
  });
  await page.goto('/?tab=evidence&run=missing-run');
  await expect(page.getByRole('heading', { level: 1, name: 'Evidence Lab' })).toBeVisible();
  await expect(page.getByText('Run not found.', { exact: true })).toBeVisible();
  await expect(page.locator('h1:visible')).toHaveCount(1);
  expect(verdicts).toEqual([]);
  await button(page, 'Open Launcher').click();
  await expect(page.getByRole('tab', { name: 'Launcher' })).toHaveAttribute('aria-selected', 'true');
  expect(new URL(page.url()).searchParams.has('run')).toBe(false);
});

test('offline HTML remains interactive, anonymous on demand and accessible without network access', async ({ page, request }) => {
  const { portableHtml, singleData } = await import('../../src/grader/portable-html');
  const report = await (await request.get('/api/runs/' + smoke!.runId + '/verdict')).json();
  const data = singleData(report, 'en');
  data.title += ' </script><img src=x onerror=alert(1)>';
  const html = portableHtml(data, 'en');
  expect(html).toEqual(portableHtml(data, 'en'));
  await page.route('**/standalone.html', r => r.fulfill({ contentType: 'text/html', body: html }));
  await page.goto('/standalone.html');
  await page.context().setOffline(true);
  await expect(page.locator('main img')).toHaveCount(0);
  await expect(page.locator('main')).toContainText(/fixture[- ]alpha/i);
  await button(page, 'Blind review').click();
  await expect(page.locator('main')).not.toContainText(/fixture[- ]alpha|agent.default/i);
  await expect(page.locator('main')).toContainText('Entry 1');
  await button(page, 'Switch theme').click();
  await audit(page);
  await page.setViewportSize({ width: 380, height: 800 });
  await shot(page, 'offline-review');
  await button(page, 'Reveal workflows').click();
  await expect(page.locator('main')).toContainText(/fixture[- ]alpha/i);
  await expect(page.locator('main thead').first()).toContainText(/\(Entry 1\)/);
  await audit(page);
});

test('renders an unavailable document count for an arm without a merge', async ({ page }) => {
  await page.route('**/api/runs/*/verdict', async route => {
    const report = await (await route.fetch()).json();
    delete report.arms['agent-default'].evaluatedHead;
    await route.fulfill({ json: report });
  });
  await page.goto(url('evidence'));
  await page.locator('.chart').getByText('Docs', { exact: true }).click();
  const row = page.locator('.bar-row').filter({ hasText: 'Agent Default' });
  await expect(row.locator('code')).toHaveText('—');
  await expect(row.locator('[data-segment]')).toHaveCount(0);
});

test('Forge grid, workspace navigation and source-aware return', async ({ page }) => {
  await page.goto('/?tab=forge');
  const card = page.locator('.workspace-card').first();
  await expect(card.locator('.workspace-counts')).toContainText('Open');
  await audit(page);
  await card.click();
  await expect(page.locator('.workspace-header')).toBeVisible();
  await expect(page.locator('.half-capsule-return')).toHaveCount(0);
  await button(page, 'Back to Forge').click();
  await expect(card).toBeVisible();
  await page.goto(url('live'));
  const workspace = page.locator('.arm-metrics a').first();
  const arm = new URL((await workspace.getAttribute('href'))!, page.url()).searchParams.get('arm')!;
  await workspace.click();
  await expect(page).toHaveURL(/from=run/);
  await page.locator('.board-entry').last().click();
  await button(page, /Unified diff/).click();
  await page.locator('.half-capsule-return').click();
  await expect(page).toHaveURL(url('live', arm));
  await button(page, 'Back to launcher').click();
  await expect(page.locator('.workflow-panel')).toBeVisible();
});

test('Forge grid keeps the run picker compact on mobile', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto('/?tab=forge');
  await expect(page.locator('.workspace-card').first()).toBeVisible();
  const picker = page.locator('.page-heading .run-picker');
  await expect(picker).toBeVisible();
  expect((await picker.boundingBox())!.height).toBeLessThanOrEqual(44);
  await layout(page);
});

test('Forge board run switching keeps a matching arm or falls back to the first arm', async ({ page }) => {
  const source = smoke!;
  const matching = { ...source, runId: 'matching-run' };
  const fallback = { ...source, runId: 'fallback-run', arms: { 'agent-default': source.arms['agent-default'] } };
  await page.route('**/api/runs', route => route.fulfill({ json: { runs: [source, matching, fallback] } }));
  for (const target of [matching, fallback]) {
    await page.route('**/api/runs/' + target.runId + '/forge/*', async route => {
      const arm = route.request().url().split('/').pop();
      const board = await page.request.get('/api/runs/' + source.runId + '/forge/' + arm);
      await route.fulfill({ json: { ...await board.json(), runId: target.runId } });
    });
  }
  await page.goto(url('forge', 'fixture-alpha') + '&pr=1&diff=1&view=prs&from=run');
  for (const [id, arm] of [[matching.runId, 'fixture-alpha'], [fallback.runId, 'agent-default']]) {
    await combo(page, 'Run').click();
    await page.getByRole('option').filter({ hasText: id.slice(-6) }).click();
    await expect(page).toHaveURL('/?tab=forge&run=' + id + '&arm=' + arm);
    await expect(page.locator('.workspace-header')).toBeVisible();
    await expect(page.locator('.forge-toolbar')).toBeVisible();
  }
});
