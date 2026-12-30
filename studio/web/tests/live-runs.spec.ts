import { expect, test, type Page } from '@playwright/test';
import { catalog, locales, type Locale } from '../src/i18n/catalog';
import type { RunDetail, RunState } from '../src/types';
import { check, layout } from './checks';

let fixture: RunDetail;
test.beforeAll(async ({ request }) => {
  const { runs } = await (await request.get('/api/runs')).json() as { runs: RunState[] };
  const run = runs.find(r => r.trackId === 'mini-oracle-ts' && r.hasVerdict)!;
  fixture = await (await request.get('/api/runs/' + run.runId)).json();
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
  await expect(page.locator('.page-heading .heading-cluster')).toContainText('Grading');
  arm.tasks[2].status = 'passed';
  detail.state.status = 'completed';
  detail.canCancel = false;
  await page.clock.fastForward(8500);
  await expect(page.locator('.page-heading .heading-cluster')).toContainText('Completed');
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

async function header(page: Page, locale: Locale, width: number, retry: boolean) {
  const t = catalog[locale];
  const label = retry ? t.retryFailed : t.cancelRun;
  const bar = page.locator('.live-actions');
  const action = bar.getByRole('button', { name: label, exact: true });
  await expect(action).toHaveAttribute('title', label);
  await expect(action.locator('span')).toBeVisible({ visible: width > 320 });
  await expect(bar.getByRole('button', { name: t.liveNotify })).toBeVisible();
  expect(await action.evaluate(el => el.nextElementSibling?.getAttribute('aria-label'))).toBe(t.liveNotify);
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
