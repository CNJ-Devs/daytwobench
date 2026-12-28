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

test('TrialLaunch omits judgeReasoningEffort even when an explicit judgeModel is chosen (Cross P2-1)', async ({ page }) => {
  const t = catalog.en;
  const highOnly = {
    id: 'high-only-judge',
    displayName: 'High Only Judge',
    runner: 'codex-cli',
    origin: 'custom',
    detected: false,
    bridge: false,
    roles: ['agent', 'auxiliary'],
    revision: 'c'.repeat(64),
    paramsSchema: {
      type: 'object',
      properties: {
        reasoningEffort: { type: 'string', title: 'Reasoning effort', enum: ['high', 'xhigh'], default: 'high' },
      },
      additionalProperties: false,
    },
  };
  await page.route(base + '/api/models', async route => {
    const existing = await (await route.fetch()).json();
    await route.fulfill({ json: { ...existing, models: [highOnly, ...existing.models] } });
  });
  let suiteBody: Record<string, unknown> | undefined;
  await page.route(base + '/api/suites', async route => {
    suiteBody = route.request().postDataJSON();
    await route.fulfill({ json: { started: false, ready: true, matrix: [], requestedRuns: 3, eligibleRuns: 3, planDigest: 'a'.repeat(64) } });
  });

  await page.goto(base);
  await expect(page.locator('#model')).toHaveText('High Only Judge');
  // Open Collaborative Comprehension settings and pick an explicit judgeModel (followJudge === false).
  await page.getByRole('button', { name: t.handoffSettings }).click();
  await page.locator('#judgeModel').click();
  await page.getByRole('option', { name: 'High Only Judge' }).click();
  await page.getByRole('button', { name: 'Close' }).click();

  await button(page, t.repeatTrials).click();
  await button(page, t.suitePreview).click();
  await expect.poll(() => suiteBody).toBeDefined();
  expect(suiteBody!.judgeModel).toBe('high-only-judge');
  expect(Object.hasOwn(suiteBody!, 'judgeReasoningEffort')).toBe(false);
});

test('TrialLaunch disables Preview when Launcher becomes blocked while the sheet is open (S5 P2-3)', async ({ page }) => {
  const t = catalog.en;
  let blockLaunch = false;
  await page.route(base + '/api/models', async route => {
    const existing = await (await route.fetch()).json();
    await route.fulfill({ json: blockLaunch ? { ...existing, cliAvailable: false } : existing });
  });

  await page.goto(base);
  await button(page, t.repeatTrials).click();
  const previewBtn = button(page, t.suitePreview);
  await expect(previewBtn).toBeEnabled();

  // Trigger a focus refresh where Launcher becomes blocked (cliAvailable=false, invalid still false) while Repeat Trials remains open.
  blockLaunch = true;
  await page.evaluate(() => window.dispatchEvent(new Event('focus')));
  await expect(previewBtn).toBeDisabled();
  await page.unrouteAll({ behavior: 'ignoreErrors' });
});

test('SetForm maps 409 set_busy and 400 importUnsafe to their specific messages instead of importGate (S5 P2-2)', async ({ page }) => {
  const t = catalog.en;
  let mode: 'set_busy' | 'importUnsafe' = 'set_busy';
  await page.route(base + '/api/tracks', async route => {
    if (route.request().method() !== 'POST') return route.continue();
    if (mode === 'set_busy') {
      await route.fulfill({ status: 409, json: { error: 'The set is busy.', code: 'set_busy' } });
    } else {
      await route.fulfill({ status: 400, json: { error: 'Remove credentials before importing.', code: 'importUnsafe' } });
    }
  });

  await page.goto(base);
  // Open Add evaluation set (defaults to Write manually / SetForm).
  await page.getByRole('button', { name: t.addSequence }).click();
  await page.locator('#set-name').fill('Custom check');
  await page.locator('#set-id').fill('custom-check');
  await page.locator('#set-language').fill('TypeScript');
  await page.locator('#task-title-0').fill('Task 1');
  await page.locator('#ticket-0').fill('# Task 1\n\nImplement it.');

  const saveBtn = button(page, t['profileEditor.save']);
  await saveBtn.click();
  await expect(page.getByRole('alert')).toHaveText(t['error.busy']);

  mode = 'importUnsafe';
  await page.locator('#set-name').fill('Custom check 2');
  await saveBtn.click();
  await expect(page.getByRole('alert')).toHaveText(t.importUnsafe);

  errors.set(page, (errors.get(page) ?? []).filter(msg => !msg.includes('409') && !msg.includes('400')));
});
