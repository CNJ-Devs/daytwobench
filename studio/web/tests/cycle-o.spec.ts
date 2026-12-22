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

test('TrialLaunch omits judgeReasoningEffort when followJudge is true (CS P2-1 UI)', async ({ page }) => {
  const t = catalog.en;
  const highOnly = {
    id: 'high-only-agent',
    displayName: 'High Only Agent',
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
  await expect(page.locator('#model')).toHaveText('High Only Agent');
  // followJudge is true (default "@main" judge follows main model).
  await button(page, t.repeatTrials).click();
  await button(page, t.suitePreview).click();
  await expect.poll(() => suiteBody).toBeDefined();
  expect(Object.hasOwn(suiteBody!, 'judgeModel')).toBe(false);
  expect(Object.hasOwn(suiteBody!, 'judgeReasoningEffort')).toBe(false);
});

test('Live disables Retry during grading and preserves grading busy state when Cancel finishes first (S5 P2-3 & S5 P2-2)', async ({ page }) => {
  const t = catalog.en;
  const id = ids[0];
  let canCancel = false;
  let releaseGrade!: () => void;
  const gradeStarted = new Promise<void>(resolve => {
    void page.route(base + `/api/runs/${id}/grade`, async route => {
      resolve();
      await new Promise<void>(done => { releaseGrade = done; });
      await route.fulfill({ status: 409, json: { error: 'Cancelled.', code: 'cancelled' } });
    });
  });
  await page.route(base + `/api/runs/${id}/cancel`, async route => {
    await route.fulfill({ json: { ok: true } });
  });
  await page.route(base + `/api/runs/${id}`, async route => {
    const data = await (await route.fetch()).json();
    data.canCancel = canCancel;
    data.state.status = 'failed';
    data.state.gateStatus = 'PASS';
    data.state.hasVerdict = false;
    data.state.arms['agent-default'].status = 'failed';
    await route.fulfill({ json: data });
  });

  await page.goto(base + `/?tab=live&run=${id}`);
  const retryBtn = button(page, t.retryFailed);
  const gradeBtn = button(page, t.gradeRun);
  await expect(retryBtn).toBeEnabled();
  await expect(gradeBtn).toBeEnabled();

  // Start grading while canCancel is still false (fetch race): Retry must be disabled immediately.
  await gradeBtn.click();
  await button(page, t.startGrading).click();
  await gradeStarted;
  await expect(retryBtn).toBeDisabled();
  await expect(button(page, t.grading)).toBeDisabled();

  // Once server reports canCancel=true, Cancel must be clickable.
  canCancel = true;
  const cancelBtn = button(page, t.cancelRun);
  await expect(cancelBtn).toBeEnabled({ timeout: 10_000 });
  await cancelBtn.click();
  await page.getByRole('alertdialog').getByRole('button', { name: t.cancelRun, exact: true }).click();

  // /cancel finished while /grade is STILL in flight -> Grade button must STILL show "Grading…" and stay disabled!
  await expect(button(page, t.grading)).toBeDisabled();

  // Now release /grade with 409 cancelled -> Grading ends cleanly with NO error.localEvidence banner!
  canCancel = false;
  releaseGrade();
  await expect(button(page, t.gradeRun)).toBeVisible();
  await expect(page.locator('[role=alert]')).toHaveCount(0);
  await page.unrouteAll({ behavior: 'ignoreErrors' });

  errors.set(page, (errors.get(page) ?? []).filter(msg => !msg.includes('409')));
});
