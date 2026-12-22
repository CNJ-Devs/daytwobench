import { expect, test, type Page } from '@playwright/test';
import { catalog } from '../src/i18n/catalog';
import { button } from './checks';
import { useStudio } from './server';

let base: string, ids: string[];
useStudio('analysis', ready => { ({ base, ids } = ready); });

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

test('TrialLaunch clears sticky preflightTrackChanged lock on sheet reopen and selection change (S5 P2-2)', async ({ page }) => {
  const t = catalog.en;
  const digest = 'e'.repeat(64);
  await page.route(base + '/api/suites', async route => {
    const body = route.request().postDataJSON();
    if (body.dryRun) return route.fulfill({ json: { ...await (await route.fetch()).json(), planDigest: digest } });
    await route.fulfill({ status: 409, json: { code: 'preflightTrackChanged' } });
  });

  await page.goto(base);
  await button(page, t.repeatTrials).click();
  await button(page, t.suitePreview).click();
  await expect(page.locator('.suite-preview')).toBeVisible();
  const start3 = button(page, t.startTrials.replace('{n}', '3'));
  await start3.click();
  await expect(start3).toBeDisabled();

  // Changing trial count clears the stale lock.
  await page.getByRole('dialog').getByRole('radio', { name: '5', exact: true }).click();
  await expect(button(page, t.startTrials.replace('{n}', '5'))).toBeEnabled();

  // Trigger 409 again, then close & reopen sheet -> Start button must be enabled again.
  await button(page, t.suitePreview).click();
  await expect(page.locator('.suite-preview')).toBeVisible();
  await button(page, t.startTrials.replace('{n}', '5')).click();
  await expect(button(page, t.startTrials.replace('{n}', '5'))).toBeDisabled();

  await page.getByRole('dialog').getByRole('button', { name: 'Close', exact: true }).click();
  await expect(page.getByRole('dialog')).toHaveCount(0);
  await button(page, t.repeatTrials).click();
  await expect(button(page, t.startTrials.replace('{n}', '5'))).toBeEnabled();
  // Discard expected 409 resource error console entries from the mocked conflict responses.
  const remaining = (errors.get(page) ?? []).filter(msg => !msg.includes('409'));
  errors.set(page, remaining);
});

test('ReportBody decodes HTML entities in Disclosure summary titles (S5 P2-3)', async ({ page }) => {
  const id = ids[0];
  const md = [
    '# DayTwoBench Report',
    '',
    '<details>',
    '<summary>Workflow self-checks · Plan &amp; Code &lt;v1&gt; &quot;ok&quot; &#39;a&#39;</summary>',
    '',
    '| Metric | Plan &amp; Code |',
    '| --- | ---: |',
    '| Bare TODOs | 0 |',
    '',
    '</details>',
    '',
  ].join('\n');
  await page.route(`**/api/runs/${id}/report/en*`, route =>
    route.fulfill({ contentType: 'text/markdown; charset=utf-8', body: md }));

  await page.goto(base + `/?tab=evidence&run=${id}&report=1`);
  const trigger = page.locator('#view-markdown .disclosure-title').first();
  await expect(trigger).toBeVisible();
  await expect(trigger).toHaveText(`Workflow self-checks · Plan & Code <v1> "ok" 'a'`);
});

test('ProfileEditor create=true strips forkedFrom inherited from a selected forked profile (S5 P2-4)', async ({ page }) => {
  const t = catalog.en;
  await page.route(base + '/api/profiles', async route => {
    if (route.request().method() !== 'GET') return route.continue();
    const data = await (await route.fetch()).json();
    const baseProfile = data.profiles[0];
    const forked = {
      ...baseProfile,
      id: 'forked-po',
      name: 'Forked PO',
      forkedFrom: { id: baseProfile.id, officialDigest: 'a'.repeat(64) },
    };
    await route.fulfill({
      json: {
        ...data,
        profiles: [forked, ...data.profiles],
        profileDigests: { ...data.profileDigests, 'forked-po': 'b'.repeat(64) },
      },
    });
  });

  let postedBody: Record<string, unknown> | undefined;
  await page.route(base + '/api/profiles', async route => {
    if (route.request().method() !== 'POST') return route.fallback();
    postedBody = route.request().postDataJSON();
    await route.fulfill({ status: 201, json: { profile: postedBody } });
  });

  await page.goto(base);
  await page.locator('#profileId').click();
  await page.getByRole('option', { name: 'Forked PO', exact: true }).click();
  await button(page, t.addProfile).click();
  const dialog = page.getByRole('dialog');
  await dialog.getByRole('tab', { name: 'Write manually', exact: true }).click();
  await dialog.locator('#profile-id').fill('fresh-manual-po');
  await dialog.locator('#profile-name').fill('Fresh Manual PO');
  await button(page, 'Create profile').click();
  await expect.poll(() => postedBody).toBeDefined();
  expect(postedBody!.id).toBe('fresh-manual-po');
  expect(Object.hasOwn(postedBody!, 'forkedFrom')).toBe(false);
});

test('SliceBreakdown hides metric-less owner/tag tables when all three slice metrics are disabled (S5 P2-5)', async ({ page }) => {
  const id = ids[0];
  let disabledMetrics: string[] = ['firstTryRate', 'uncachedTokens', 'wallClockMs'];
  await page.route(`**/api/runs/${id}/verdict`, async route => {
    const report = await (await route.fetch()).json();
    report.disabledMetrics = disabledMetrics;
    for (const arm of Object.values<any>(report.arms)) {
      delete arm.epochs;
      for (const row of Object.values<any>(arm.delivery.taskResults ?? {})) {
        row.observation = {
          ...(row.observation ?? { uncachedTokens: 100, elapsedMs: 100 }),
          expectsOwnerDecision: true,
          tags: ['api'],
        };
      }
    }
    await route.fulfill({ json: report });
  });

  await page.goto(base + `/?tab=evidence&run=${id}`);
  await expect(page.locator('.view-report')).toBeVisible();
  await expect(page.locator('.slice-summary')).toHaveCount(0);

  // Re-enabling one slice metric restores SliceBreakdown.
  disabledMetrics = ['firstTryRate', 'uncachedTokens'];
  await page.reload();
  await expect(page.locator('.slice-summary')).toBeVisible();
});
