import fs from 'node:fs';
import path from 'node:path';
import { expect, test, type Page } from '@playwright/test';
import { catalog, locales, languageNames, type Locale } from '../src/i18n/catalog';
import { audit, button, chooseTheme, layout, shots } from './checks';
import { root, useStudio } from './server';

let base: string, id: string;
useStudio('ui', ready => { ({ base, id } = ready); });
const errors = new WeakMap<Page, string[]>();

test.beforeEach(async ({ page }) => {
  const problems: string[] = [];
  errors.set(page, problems);
  page.on('pageerror', error => problems.push(error.message));
  page.on('console', message => { if (message.type() === 'error') problems.push(message.text().slice(0, 160)); });
  await page.route('**/api/**', async route => {
    const request = route.request();
    const url = new URL(request.url());
    if (url.origin === base && (request.method() === 'GET' || url.pathname.startsWith('/api/profiles') ||
      url.pathname === '/api/runs/' + id + '/arms/agent-default/tasks/task-01/reply')) return route.continue();
    problems.push('Unexpected request to ' + url.pathname);
    return route.abort();
  });
});
test.afterEach(async ({ page }) => { expect(errors.get(page)).toEqual([]); });

const trigger = (page: Page) => page.locator('button.language-switch');
async function choose(page: Page, selector: string, name: string) {
  await page.locator(selector).click();
  await page.getByRole('option', { name, exact: true }).click();
}
async function language(page: Page, code: Locale) {
  await choose(page, '.language-switch', languageNames[code]);
  await expect(page.locator('html')).toHaveAttribute('lang', code);
  await expect(trigger(page)).toHaveAccessibleName(catalog[code].interfaceLanguage);
}

// Measure painted glyphs as well as layout boxes. A centered line box can
// still make a short uppercase label float above the neighboring icons.
async function opticalOffsets(page: Page) {
  const image = await trigger(page).screenshot({ animations: 'disabled' });
  return page.evaluate(async data => {
    const element = new Image();
    element.src = 'data:image/png;base64,' + data;
    await element.decode();
    const canvas = document.createElement('canvas');
    const w = canvas.width = element.width, h = canvas.height = element.height;
    const ctx = canvas.getContext('2d')!;
    ctx.drawImage(element, 0, 0);
    const pixels = ctx.getImageData(0, 0, w, h).data;
    const scale = h / 32;
    const background = pixels[(Math.round(4 * scale) * w + Math.round(w / 2)) * 4];
    const center = (x: number, radius: number) => {
      const rows = [];
      for (let y = Math.ceil(4 * scale); y < h - 4 * scale; y++) {
        for (let i = Math.round(x - radius * scale); i < x + radius * scale; i++) {
          if (Math.abs(pixels[(y * w + i) * 4] - background) > 66) { rows.push(y); break; }
        }
      }
      if (rows.length < 2) throw new Error('Missing visible language control content.');
      return (rows[0] + rows[rows.length - 1] + 1 - h) / (2 * scale);
    };
    return [center(w / 2 - 26 * scale, 9), center(w / 2, 13), center(w / 2 + 26 * scale, 9)];
  }, image.toString('base64'));
}

test('toolbar glyphs and tablet configuration rows share their visible center lines', async ({ page }) => {
  await page.setViewportSize({ width: 690, height: 801 });
  await page.goto(base);
  await expect(page.locator('#sandbox')).toBeVisible();
  // Catalog controls mount after the static sandbox chooser.
  await expect(page.locator('#model')).toBeEnabled();
  await expect(page.locator('#model + button')).toBeVisible();
  await expect(page.locator('#profileId + button')).toBeVisible();
  await page.evaluate(() => document.fonts.ready);
  const issues: string[] = [];
  for (const code of locales) {
    if (code !== 'en') await language(page, code);
    const offsets = await opticalOffsets(page);
    if (offsets.some(value => Math.abs(value) > 0.5)) issues.push(code + ' painted offsets: ' + offsets.join(', '));
    const errors = await page.evaluate(() => {
      const problems = [];
      const rect = (selector: string) => document.querySelector(selector)!.getBoundingClientRect();
      const centerY = (selector: string) => { const r = rect(selector); return r.y + r.height / 2; };
      for (const [a, b] of [
        ['.language-switch', '.header-tools > .theme-switch'], ['.server-label i', '.language-switch'],
        ['.task-panel .expand', '.task-panel .rail-actions > button:last-child'], ['#model', '#model + button'],
        ['#profileId', '#profileId + button'], ['#sandbox', '.harness-trigger'], ['.quota-setting > button', '#parallel [role=slider]'],
        ['#parallel-label', '.parallel-field output'], ['#parallel [role=slider]', '[data-slot=slider-track]'],
      ]) if (Math.abs(centerY(a) - centerY(b)) > 0.5) problems.push(a + ' and ' + b);
      for (const selector of ['.task-panel .expand', '#profileId', '#sandbox', '.task-panel .rail-actions > button:last-child']) {
        if (rect(selector).height !== rect('#model').height) problems.push(selector + ' height');
      }
      if (Math.abs(rect('.header-tools').right - rect('.page-heading').right) > 0.5) problems.push('right edge');
      return problems;
    });
    if (errors.length) issues.push(code + ' misaligned: ' + errors.join(', '));
    if (shots && code === 'en') {
      await page.locator('.header-tools').screenshot({ path: path.join(shots, 'toolbar.png') });
      await page.locator('.config').screenshot({ path: path.join(shots, 'tablet-settings.png') });
    }
  }
  expect(issues).toEqual([]);
});

test.describe('high-density toolbar', () => {
  test.use({ deviceScaleFactor: 2 });
  test('uppercase labels stay centered next to the globe and chevron in dark mode', async ({ page }) => {
    await page.goto(base);
    await expect(page.locator('#sandbox')).toBeVisible();
    await page.evaluate(() => document.fonts.ready);
    await chooseTheme(page, 'dark');
    const issues: string[] = [];
    for (const code of locales) {
      if (code !== 'en') await language(page, code);
      const offsets = await opticalOffsets(page);
      if (offsets.some(value => Math.abs(value) > 0.5)) issues.push(code + ' painted offsets: ' + offsets.join(', '));
      if (shots && code === 'en') {
        await page.locator('.header-tools').screenshot({ path: path.join(shots, 'toolbar-retina-dark.png') });
      }
      for (const width of [320, 390, 690, 851, 976, 1081, 1161, 1440]) {
        await page.setViewportSize({ width, height: 801 });
        const fit = await page.evaluate(async () => {
          // Read after the first paint at the new breakpoint. A synchronous read
          // can combine the new viewport width with the preceding flex order.
          await new Promise<void>(done => requestAnimationFrame(() => requestAnimationFrame(() => done())));
          const bounds = (q: string) => document.querySelector(q)!.getBoundingClientRect();
          const tools = bounds('.header-tools');
          const brand = bounds('.brand span');
          const tabs = Array.from(document.querySelectorAll('.nav-tabs [role=tab]')).map(n => n.getBoundingClientRect());
          const intersects = (r: DOMRect) => r.right > tools.left && r.left < tools.right &&
            r.top < tools.bottom && r.bottom > tools.top;
          const violations = [];
          if ([brand, ...tabs].some(intersects)) violations.push('collision');
          if (Math.abs(tools.right - bounds('.page-heading').right) > 0.5) violations.push('right edge mismatch');
          if (tabs.some(r => r.left < 0 || r.right > innerWidth)) violations.push('clipped tab');
          return violations.length ? violations.join(', ') + ' · ' +
            [innerWidth, brand.right, tools.left, tools.right, bounds('.page-heading').right, ...tabs.flatMap(r => [r.left, r.right])]
              .map(n => Math.round(n)).join('/') : '';
        });
        if (fit) {
          issues.push(code + ' at ' + width + ' · ' + fit);
          if (shots) await page.locator('.site-header').screenshot({ path: path.join(shots, 'header-' + width + '-' + code + '.png') });
        }
      }
    }
    expect(issues).toEqual([]);
  });
});

test('the language menu is keyboard accessible, persistent and responsive in all six locales', async ({ page }) => {
  await page.goto(base);
  await expect(page.locator('#track')).toBeVisible();
  await expect(page.locator('html')).toHaveAttribute('lang', 'en');
  await trigger(page).press('ArrowDown');
  await expect(page.getByRole('option')).toHaveText(Object.values(languageNames));
  await layout(page, 'languages');
  await expect(page.getByRole('option').first()).toBeFocused();
  await page.keyboard.press('End');
  await expect(page.getByRole('option').last()).toBeFocused();
  await page.keyboard.press('Enter');
  await expect(page.locator('html')).toHaveAttribute('lang', 'zh-CN');
  await page.reload();
  await expect(page.locator('html')).toHaveAttribute('lang', 'zh-CN');
  await expect(trigger(page)).toHaveText('中文');
  for (const code of locales) {
    const t = catalog[code];
    await language(page, code);
    await expect(page.locator('.nav-tabs [role=tab]')).toHaveText([t.navLauncher, t.navForge, t.navReports]);
    await expect(page.locator('#sandbox')).toHaveAccessibleName(t.sandbox);
    await layout(page, code === 'ja' || code === 'ko' ? 'launch-' + code : undefined);
  }
  await chooseTheme(page, 'dark');
  await layout(page, 'launcher-zh-CN-dark');
  await page.setViewportSize({ width: 390, height: 844 });
  for (const code of locales) {
    await language(page, code);
    await expect(page.locator('html')).toHaveClass(/dark/);
    await layout(page, code === 'de' || code === 'es' ? 'mobile-' + code : undefined);
  }
});

test('header clicks keep the underline, keys show a compact focus indicator even in forced colors', async ({ page }) => {
  await page.goto(base);
  await expect(page.locator('#track')).toBeVisible();
  const header = page.locator('.site-header');
  const tabs = header.getByRole('tab');
  const theme = header.locator('.header-tools > .theme-switch');
  const shot = async (name: string) => {
    if (shots) await header.screenshot({ path: path.join(shots, 'focus-' + name + '.png'), animations: 'disabled' });
  };
  const focus = () => header.locator(':focus').evaluate(element => {
    const button = getComputedStyle(element);
    const marker = getComputedStyle(element, '::before');
    const underline = getComputedStyle(element, '::after');
    return {
      outline: button.outlineStyle, width: button.outlineWidth, shadow: button.boxShadow,
      marker: marker.outlineStyle, thickness: marker.outlineWidth, height: parseFloat(marker.height),
      active: underline.opacity, bottom: underline.height, radius: parseFloat(marker.borderRadius),
    };
  });
  for (const mode of ['light', 'dark', 'contrast']) {
    if (mode === 'dark') {
      await chooseTheme(page, 'dark');
      await expect(page.locator('html')).toHaveClass(/dark/);
      await page.setViewportSize({ width: 690, height: 801 });
    } else if (mode === 'contrast') {
      await page.emulateMedia({ forcedColors: 'active' });
      await page.setViewportSize({ width: 390, height: 844 });
    }
    await tabs.nth(1).click();
    await expect(tabs.nth(1)).toBeFocused();
    await expect(tabs.nth(1)).toHaveAttribute('aria-selected', 'true');
    await expect.poll(focus).toMatchObject({ outline: 'none', marker: 'none', shadow: 'none', active: '1', bottom: '2px' });
    await shot(mode + '-click');
    await page.keyboard.press('ArrowRight');
    await expect(tabs.nth(2)).toBeFocused();
    await expect(tabs.nth(2)).toHaveAttribute('aria-selected', 'true');
    await expect.poll(focus).toMatchObject({ marker: 'solid', thickness: '2px', active: '1' });
    const { height, radius } = await focus();
    expect(height).toBeGreaterThanOrEqual(24);
    expect(height).toBeLessThanOrEqual(34);
    expect(radius).toBeGreaterThan(0);
    await shot(mode + '-keyboard');
    await page.keyboard.press('Tab');
    await expect(trigger(page)).toBeFocused();
    await trigger(page).press('ArrowDown');
    await expect(page.getByRole('listbox')).toBeVisible();
    await page.keyboard.press('Escape');
    await expect(trigger(page)).toBeFocused();
    await expect.poll(focus).toMatchObject({ outline: 'solid', width: '2px' });
    await page.keyboard.press('Tab');
    await expect(theme).toBeFocused();
    await expect.poll(focus).toMatchObject({ outline: 'solid', width: '2px' });
    await tabs.nth(0).click();
    await expect.poll(focus).toMatchObject({ outline: 'none', marker: 'none', active: '1' });
    await page.keyboard.press('Shift+Tab');
    await expect(header.locator('.brand')).toBeFocused();
    await expect.poll(focus).toMatchObject({ outline: 'solid', width: '2px' });
    await page.keyboard.press('Tab');
    await expect(tabs.nth(0)).toBeFocused();
    await expect.poll(focus).toMatchObject({ marker: 'solid', thickness: '2px' });
    if (mode !== 'contrast') await audit(page);
  }
});

test('plan review guidance follows the interface language while the actual policy remains in English', async ({ page }) => {
  await page.goto(base);
  await expect(page.locator('#profileId')).toBeVisible();
  const standard = JSON.parse(fs.readFileSync(path.join(root, 'profiles/strict-po.json'), 'utf8'));
  for (const code of locales) {
    const t = catalog[code];
    if (code !== 'en') await language(page, code);
    if (code === 'zh-CN') {
      await chooseTheme(page, 'dark');
      await page.setViewportSize({ width: 390, height: 844 });
    }
    const help = button(page, t.aboutItem.replace('{name}', t.virtualPo));
    await help.click();
    await expect(page.locator('.info-tip-content')).toHaveText(t.poHelp);
    await page.keyboard.press('Escape');
    const settings = button(page, t.configurePo);
    await settings.click();
    const sheet = page.locator('.profile-sheet');
    await expect(sheet.getByText(t['profileEditor.routingHint'], { exact: true })).toBeVisible();
    await expect(sheet.getByText(t['profileEditor.reviewHint'], { exact: true })).toBeVisible();
    await layout(page, code === 'en' || code === 'zh-CN' ? 'plan-review-' + code : undefined);
    const policy = button(page, t['profileEditor.noSpoilerRule']);
    await policy.press('Enter');
    await expect(policy).toHaveAttribute('aria-expanded', 'true');
    await expect(sheet.locator('.profile-prompt[lang=en][translate=no]')).toHaveText(standard.owner.noSpoilerRule);
    expect(await sheet.locator('.profile-body').evaluate(el => el.scrollWidth - el.clientWidth)).toBe(0);
    if (code === 'en' || code === 'zh-CN') await audit(page);
    await page.keyboard.press('Escape');
    await expect(settings).toBeFocused();
  }
});

test('a profile can be inspected, cloned, changed, saved and deleted in an isolated home', async ({ page }) => {
  await page.goto(base);
  await button(page, 'Configure virtual PO').click();
  const sheet = page.getByRole('dialog');
  await expect(sheet).toContainText('strict-po');
  await expect(sheet.getByRole('textbox')).toHaveCount(0);
  await audit(page);
  await layout(page, 'profile');
  await button(page, 'Save as custom').click();
  await page.locator('#profile-id').fill('local-team');
  await page.locator('#profile-name').fill('Local team');
  await choose(page, '#profile-routerModel', 'GPT-6.2 Sol');
  await page.locator('#profile-routerEffort').click();
  await expect(page.getByRole('option')).toHaveText(['ultra', 'max', 'xhigh', 'high', 'medium', 'low']);
  await page.getByRole('option', { name: 'medium', exact: true }).click();
  await page.locator('#profile-systemPrompt').fill('Classify the final response using only the supplied evidence.');
  await expect(page.getByText('Outer loop policy', { exact: true })).toBeVisible();
  await page.locator('#profile-maxOuterTurns').fill('23');
  await page.locator('#profile-idleStallMinutes').fill('7');
  await page.locator('#profile-taskTimeoutSec').fill('7260');
  await audit(page);
  await layout(page, 'profile-policy');
  await button(page, 'Create profile').click();
  await expect(sheet).toBeHidden();
  await expect(page.locator('#profileId')).toHaveText('Local team');
  await page.reload();
  await choose(page, '#profileId', 'Local team');
  await expect(button(page, 'Advanced')).toHaveCount(0);
  await button(page, 'Configure virtual PO').click();
  await expect(page.locator('#profile-routerModel')).toHaveText('GPT-6.2 Sol');
  await expect(page.locator('#profile-routerEffort')).toHaveText('medium');
  await expect(page.getByText('Outer loop policy', { exact: true })).toBeVisible();
  await expect(page.locator('#profile-maxOuterTurns')).toHaveValue('23');
  await expect(page.locator('#profile-taskTimeoutSec')).toHaveValue('7260');
  const download = page.waitForEvent('download');
  await page.getByRole('link', { name: 'Export JSON' }).click();
  expect((await download).suggestedFilename()).toBe('local-team.json');
  await page.locator('#profile-name').fill('Local review');
  await button(page, 'Save changes').click();
  await expect(page.locator('#profileId')).toHaveText('Local review');
  await button(page, 'Configure virtual PO').click();
  await button(page, 'Delete profile').click();
  await page.getByRole('alertdialog').getByRole('button', { name: 'Delete profile' }).click();
  await expect(page.locator('#profileId')).not.toHaveText('Local review');
  const list = await (await page.request.get(base + '/api/profiles')).json();
  expect(list.profiles).toHaveLength(3);
});

test('a missing Docker daemon blocks launch and lets the operator explicitly choose Seatbelt', async ({ page }) => {
  await page.route('**/api/docker/health', route => route.fulfill({ json: { available: false, reason: 'Offline daemon' } }));
  await page.goto(base);
  await choose(page, '#sandbox', 'Docker');
  await expect(page.locator('.docker-notice')).toContainText(catalog.en.dockerOffline);
  await expect(button(page, 'Start benchmark')).toBeDisabled();
  await expect(page.locator('#sandbox')).toHaveText('Docker');
  await language(page, 'zh-CN');
  await expect(page.locator('.docker-notice')).toContainText(catalog['zh-CN'].dockerOffline);
  await button(page, catalog['zh-CN'].useSeatbelt).click();
  await expect(page.locator('#sandbox')).toHaveText('Seatbelt');
  await expect(page.locator('.docker-notice')).toHaveCount(0);
});

test('a real HTTP reply resumes a suspended arm, merges PRs and renders six reports and epoch trends', async ({ page }) => {
  const run = base + '/api/runs/' + id;
  const state = async () => (await (await page.request.get(run)).json()).state;
  await expect.poll(async () => (await state()).arms['fixture-alpha'].status, { timeout: 12_000 }).toBe('completed');
  const progress = async () => (await (await page.request.get(run + '/status')).json());
  const waiting = await progress();
  expect(waiting).toMatchObject({ schemaVersion: 1, ownedHere: true, terminal: false, progress: { total: 4, passed: 2 } });
  expect(waiting.pending[0].url).toBe(base + '/?tab=live&run=' + id + '&arm=agent-default&task=task-01');
  await page.goto(waiting.url);
  await expect(page.locator('.live-count')).toHaveAttribute('data-count', '1');
  await expect(page.locator('.live-count > span')).toHaveAttribute('data-count', '1');
  await expect(page.locator('#run-activity')).toContainText('1');
  await button(page, catalog.en.runNotifications).click();
  await expect(button(page, catalog.en.liveNotify)).toHaveAttribute('aria-pressed', 'false');
  await page.keyboard.press('Escape');
  await button(page, catalog.en.stopWorkflow.replace('{name}', (await state()).arms['agent-default'].displayName)).click();
  await expect(page.getByRole('alertdialog')).toContainText(catalog.en.stopOnly);
  await audit(page);
  await page.keyboard.press('Escape');
  await expect(page.locator('.matrix-cell[aria-pressed=true]')).toContainText('task-01');
  const card = page.locator('.reply-card');
  await expect(card).toContainText('Should archived accounts appear in the monthly export?');
  await expect(card.locator('button')).toBeDisabled();
  await language(page, 'zh-CN');
  await expect(card).toContainText(catalog['zh-CN'].decisionNeeded);
  await card.getByRole('textbox').fill('Exclude archived accounts.');
  await layout(page, 'reply-zh-CN');
  await audit(page);
  await chooseTheme(page, 'dark');
  await layout(page, 'reply-dark');
  await audit(page);
  const reply = page.waitForResponse(response => response.url().endsWith('task-01/reply'));
  await button(page, catalog['zh-CN'].sendReply).click();
  expect((await reply).status()).toBe(200);
  await expect(card).toHaveCount(0);
  await expect.poll(async () => (await state()).status, { timeout: 12_000 }).toBe('completed');
  for (const arm of ['agent-default', 'fixture-alpha']) {
    const board = await (await page.request.get(run + '/forge/' + arm)).json();
    expect(board.pullRequests.map((p: { state: string }) => p.state)).toEqual(['merged', 'merged']);
    expect(board.issues.map((i: { state: string }) => i.state)).toEqual(['closed', 'closed']);
  }
  await language(page, 'en');
  const finished = await progress();
  expect(finished).toMatchObject({ terminal: true, pending: [], progress: { total: 4, passed: 4, failed: 0 } });
  expect(finished.url).toBe(base + '/?tab=evidence&run=' + id);
  await page.goto(finished.url);
  await expect(page.locator('.epoch-trends tbody tr')).toHaveCount(4);
  await expect(page.locator('.epoch-trends')).toContainText('Reporting');
  await expect(page.locator('.epoch-trends')).toContainText('+100%');
  const primary = page.locator('.metric-table[data-tier=primary]');
  await expect(primary).toContainText('Seeded Doc Drift');
  await expect(primary).toContainText('Steps with fewer tests');
  await expect(primary).not.toContainText('TODO');
  const proofs = page.locator('.proofs');
  await expect(proofs).toContainText(catalog.en.custom_or_modified);
  await proofs.getByRole('button', { name: /Release ·/ }).click();
  await expect(proofs).toContainText('SHA-256');
  await proofs.getByRole('button', { name: catalog.en.proofForensics }).or(proofs.getByRole('button', { name: /Offline forensic signals/ })).first().click();
  await layout(page, 'provenance');
  await audit(page);
  await button(page, catalog.en.proofBlind).click();
  await expect(primary).toContainText('Entry 1');
  const review = page.getByRole('tabpanel', { name: catalog.en.navReports });
  await expect(page.getByRole('tabpanel')).toHaveCount(1);
  await expect(review).not.toContainText(/fixture[- ]alpha|agent.default/i);
  await expect(review.locator('[data-arm=fixture-alpha]')).toHaveCount(0);
  await expect(review.locator('a[download]')).toHaveCount(0);
  await expect(page.locator('main')).not.toContainText(/fixture[- ]alpha|agent.default/i, { useInnerText: true });
  await layout(page, 'blind-review');
  await audit(page);
  await button(page, catalog.en.proofReveal).click();
  await expect(primary).toContainText(/fixture[- ]alpha/i);
  await layout(page, 'metrics-dark');
  await page.locator('.epoch-trends').scrollIntoViewIfNeeded();
  await layout(page, 'epochs-dark');
  await audit(page);
  await chooseTheme(page, 'light');
  await page.evaluate(() => window.scrollTo(0, 0));
  await layout(page, 'metrics-light');
  await page.locator('.epoch-trends').evaluate(el => el.scrollIntoView({ block: 'start' }));
  await layout(page, 'epochs-light');
  await audit(page);
  for (const tier of ['efficiency', 'diagnostic'] as const) {
    await page.locator('.metric-groups button').filter({ hasText: catalog.en[`tier.${tier}`] }).click();
    await expect(page.locator('.metric-table[data-tier=' + tier + ']')).toBeVisible();
  }
  const diagnostics = page.locator('.metric-table[data-tier=diagnostic]');
  await expect(diagnostics).toContainText('Most lines changed in one file');
  await expect(diagnostics.locator('[data-winner], .metric-name svg')).toHaveCount(0);
  await expect(page.locator('.self-metrics')).toHaveCount(0);
  await page.locator('.workflow-checks button').first().click();
  await expect(page.locator('.self-metrics')).toHaveCount(1);
  await expect(page.locator('.self-metrics')).toContainText('Unlinked TODOs');
  await audit(page);
  await button(page, 'Benchmark report').click();
  for (const code of locales) {
    await choose(page, '.report-language', languageNames[code]);
    const report = page.locator('.report[lang="' + code + '"]');
    await expect(report).toContainText('DayTwoBench');
    await expect(report).toContainText('Reporting');
    await expect(report).toContainText(catalog[code]['tier.primary']);
    await expect(report.locator('.disclosure')).toHaveCount(2);
    await expect(report).not.toContainText(catalog[code]['metric.bareTodos']);
    await report.locator('.disclosure-title').first().click();
    await expect(report).toContainText(catalog[code]['metric.bareTodos']);
    await expect(page.locator('html')).toHaveAttribute('lang', 'en');
  }
  await audit(page);
});
