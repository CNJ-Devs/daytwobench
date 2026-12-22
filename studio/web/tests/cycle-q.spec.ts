import { expect, test, type Page } from '@playwright/test';
import { catalog } from '../src/i18n/catalog';
import { button } from './checks';
import { useStudio } from './server';

let base: string;
useStudio('analysis', ready => { ({ base } = ready); });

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

test('SetForm clears stale error alert on retry across set_referenced and when toggling confirmation (S5 P2-3)', async ({ page }) => {
  const t = catalog.en;
  let step = 0;
  await page.route(base + '/api/tracks', async route => {
    if (route.request().method() !== 'POST') return route.continue();
    step += 1;
    if (step === 1) {
      await route.fulfill({ status: 409, json: { error: 'The set is busy.', code: 'set_busy' } });
    } else if (step === 2) {
      await route.fulfill({ status: 409, json: { error: 'Referenced.', code: 'set_referenced' } });
    } else {
      await route.fulfill({ status: 409, json: { error: 'The set is busy.', code: 'set_busy' } });
    }
  });

  await page.goto(base);
  await page.getByRole('button', { name: t.addSequence }).click();
  await page.locator('#set-name').fill('Custom check');
  await page.locator('#set-id').fill('custom-check');
  await page.locator('#set-language').fill('TypeScript');
  await page.locator('#task-title-0').fill('Task 1');
  await page.locator('#ticket-0').fill('# Task 1\n\nImplement it.');

  const saveBtn = button(page, t['profileEditor.save']);
  // 1) First save fails with set_busy -> error alert appears.
  await saveBtn.click();
  await expect(page.getByRole('alert')).toHaveText(t['error.busy']);

  // 2) Second save (without editing fields) hits set_referenced -> stale set_busy alert MUST clear!
  await saveBtn.click();
  await expect(page.locator('#overwrite-set')).toBeVisible();
  await expect(page.getByRole('alert')).toHaveCount(0);

  // 3) Check #overwrite-set, save fails with set_busy again, then uncheck #overwrite-set -> alert MUST clear!
  await page.locator('#overwrite-set').click();
  await saveBtn.click();
  await expect(page.getByRole('alert')).toHaveText(t['error.busy']);
  await page.locator('#overwrite-set').click();
  await expect(page.getByRole('alert')).toHaveCount(0);

  errors.set(page, (errors.get(page) ?? []).filter(msg => !msg.includes('409')));
});

test('HarnessSettings keeps Sheet open when Escape is pressed during an active save mutation (S5 P2-4)', async ({ page }) => {
  const t = catalog.en;
  let releasePost!: () => void;
  const postStarted = new Promise<void>(resolve => {
    void page.route(base + '/api/harnesses', async route => {
      if (route.request().method() !== 'POST') return route.continue();
      resolve();
      await new Promise<void>(done => { releasePost = done; });
      await route.fulfill({ status: 400, json: { error: 'Invalid harness', code: 'invalid_harness' } });
    });
  });

  await page.goto(base);
  await page.locator('.harness-trigger').click();
  const dialog = page.getByRole('dialog');
  await expect(dialog).toBeVisible();
  await dialog.getByRole('button', { name: t.harnessAdd }).click();
  await dialog.getByRole('tab', { name: t.manualDraft }).click();
  await dialog.getByRole('button', { name: t.harnessRegister }).click();
  await postStarted;

  // Press Escape while mutation is busy -> Sheet MUST remain open (data-state="open")!
  await page.keyboard.press('Escape');
  await page.waitForTimeout(300);
  await expect(dialog).toBeVisible();
  await expect(dialog).toHaveAttribute('data-state', 'open');

  releasePost();
  await expect(dialog.getByRole('alert')).toBeVisible();
  errors.set(page, (errors.get(page) ?? []).filter(msg => !msg.includes('400')));
});

test('WorkflowDraft localizes greenfield and brownfield options via apiLabel (S5 P2-5)', async ({ page }) => {
  const t = catalog['zh-CN'];
  await page.addInitScript(() => localStorage.setItem('daytwobench-locale', 'zh-CN'));
  await page.goto(base);
  await page.getByRole('button', { name: t.addWorkflow }).click();
  const dialog = page.getByRole('dialog');
  // Open Write manually tab and Compatibility rules disclosure.
  await dialog.getByRole('tab', { name: t.manualDraft }).click();
  await dialog.getByRole('button', { name: t.compatibilityRules }).click();
  await dialog.locator('#rule-kind').click();
  await expect(page.getByRole('option', { name: t['api.greenfield'], exact: true })).toBeVisible();
  await expect(page.getByRole('option', { name: t['api.brownfield'], exact: true })).toBeVisible();
});
