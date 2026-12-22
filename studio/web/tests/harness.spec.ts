import fs from 'node:fs';
import { gunzipSync } from 'node:zlib';
import { test, expect } from '@playwright/test';
import { catalog } from '../src/i18n/catalog';
import { button, check } from './checks';
import { useStudio } from './server';

const t = catalog.en;
let base: string, ids: Record<string, string>;
useStudio('harness-ui', ready => { ({ base, ids } = ready); });

test('uses three scored CLI histories in Live, blind QA, provenance, the leaderboard and offline publication', async ({ page, context }) => {
  test.setTimeout(75_000);
  const problems: string[] = [];
  page.on('pageerror', e => problems.push(e.message));
  const run = ids['fixture-agent'];
  await page.goto(base + '/?tab=live&run=' + run);
  await expect(page.getByText('fixture-agent · 7.1.2', { exact: true })).toBeVisible();
  await button(page, t.regradeRun).click();
  await page.locator('#runHandoffQa').check();
  await page.locator('#saved-judge').click();
  await page.getByRole('option', { name: 'gpt-6-luna', exact: true }).click();
  await check(page, 'harness-judge');
  const response = page.waitForResponse(r => r.url().endsWith('/' + run + '/grade'));
  await button(page, t.startGrading).click();
  const receipt = await (await response).json();
  expect(receipt).toMatchObject({ harness: 'fixture-agent', isolationMode: 'docker', optionalChecks: { handoffQa: 'completed' },
    provenance: { handoffJudge: { model: 'gpt-6-luna' } }, arms: { 'agent-default': { handoffQa: { passed: 1, total: 1 } } } });
  expect(JSON.stringify(receipt)).not.toMatch(/host-only-test-value|D2B_FIXTURE_API_KEY|127\.0\.0\.1/);
  await page.goto(base + '/?tab=evidence&run=' + run);
  await page.locator('.proofs .disclosure-title').filter({ hasText: t.proofRelease }).click();
  await expect(page.locator('.proofs')).toContainText(receipt.harnessDigest);
  await expect(page.locator('.proofs')).toContainText(t.judgeModel);
  await check(page, 'harness-proof');
  await page.goto(base + '/?tab=evidence&evidence=boardTitle');
  await button(page, t.boardSelectAll).click();
  await page.getByRole('radio', { name: t.pivotHarness, exact: true }).click();
  const labels = Object.keys(ids).sort();
  await expect(page.locator('.experiment-pivot thead code')).toHaveText(labels);
  await expect(page.locator('.experiment-pivot .pivot-value strong')).toHaveText(['100%', '100%', '100%']);
  await check(page, 'harness-comparison');
  const download = async (name: string) => {
    const saved = page.waitForEvent('download');
    await button(page, t.viewExport).click();
    await page.getByRole('menuitem', { name, exact: true }).click();
    return fs.readFileSync(await (await saved).path());
  };
  const files = gunzipSync(await download(t.assetsExport)).toString();
  expect(files).toContain('workflow-by-harness.tex');
  for (const id of labels) expect(files).toContain(id);
  const site = await download(t.siteExport);
  expect(site.toString()).not.toMatch(/host-only-test-value|D2B_FIXTURE_API_KEY|127\.0\.0\.1/);
  const requests: string[] = [];
  await page.route('**/*', route => {
    if (route.request().url() === base + '/index.html') return route.fulfill({ contentType: 'text/html', body: site });
    requests.push(route.request().url());
    return route.abort();
  });
  await page.goto(base + '/index.html');
  await context.setOffline(true);
  try {
    await button(page, t.pivotHarness).click();
    for (const id of labels) await expect(page.locator('.pivot table')).toContainText(id);
    await check(page, 'harness-publication');
    await page.setViewportSize({ width: 340, height: 786 });
    await check(page, 'harness-publication-compact');
    expect(requests).toEqual([]);
    expect(problems).toEqual([]);
  } finally { await context.setOffline(false); }
});
