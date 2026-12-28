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

test('retires multi-candidate /api/suites idempotency state on parsed non-conflict 4xx (CS P2-1)', async ({ page }) => {
  const t = catalog.en;
  const digest = 'f'.repeat(64);
  const starts: { key: string; digest?: string }[] = [];
  await page.route(base + '/api/suites', async route => {
    const req = route.request(), body = req.postDataJSON();
    if (body.dryRun) return route.fulfill({ json: { ...await (await route.fetch()).json(), planDigest: digest } });
    starts.push({ key: req.headers()['idempotency-key'], digest: body.expectedPlanDigest });
    if (starts.length === 1) return route.abort('failed');
    if (starts.length === 2) return route.fulfill({ status: 409, json: { code: 'preflightTrackChanged' } });
    await route.fulfill({ json: { started: false, ready: false, matrix: [], requestedRuns: 3, eligibleRuns: 0 } });
  });

  await page.goto(base);
  await button(page, t.repeatTrials).click();
  const start3 = button(page, t.startTrials.replace('{n}', '3'));

  // 1) Unpreviewed launch fails on network drop -> launches map has 1 candidate.
  await start3.click();
  await expect(page.getByRole('dialog').getByRole('alert')).toBeVisible();

  // 2) Preview + launch adds a 2nd candidate, then server returns parsed non-conflict 409 preflightTrackChanged.
  await button(page, t.suitePreview).click();
  await expect(page.locator('.suite-preview')).toBeVisible();
  await start3.click();
  await expect.poll(() => starts.length).toBe(2);
  expect(starts[0].digest).toBeUndefined();
  expect(starts[1].digest).toBe(digest);
  expect(starts[1].key).toBe(starts[0].key);

  // 3) Close & reopen sheet and submit unpreviewed -> must use a NEW key and NO stale digest!
  await page.getByRole('dialog').getByRole('button', { name: 'Close', exact: true }).click();
  await expect(page.getByRole('dialog')).toHaveCount(0);
  await button(page, t.repeatTrials).click();
  await start3.click();
  await expect.poll(() => starts.length).toBe(3);
  expect(starts[2].key).not.toBe(starts[0].key);
  expect(starts[2].digest).toBeUndefined();

  errors.set(page, (errors.get(page) ?? []).filter(msg => !msg.includes('409') && !msg.includes('ERR_FAILED')));
});

test('resolves effective judgeReasoningEffort when selected judge omits medium (CS P2-2)', async ({ page }) => {
  const t = catalog.en;
  const highOnlyJudge = {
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
    await route.fulfill({ json: { ...existing, models: [...existing.models, highOnlyJudge] } });
  });
  let posted: Record<string, unknown> | undefined;
  const fixture = await (await page.request.get(base + '/api/runs/' + ids[0])).json();
  await page.route(base + '/api/runs', async route => {
    if (route.request().method() !== 'POST') return route.continue();
    posted = route.request().postDataJSON();
    await route.fulfill({ json: fixture.state });
  });

  await page.goto(base);
  await button(page, t.handoffSettings).click();
  await page.locator('#judgeModel').click();
  await page.getByRole('option', { name: 'High Only Judge', exact: true }).click();
  await page.getByRole('dialog').getByRole('button', { name: 'Close', exact: true }).click();

  await expect(button(page, t.runBenchmark)).toBeEnabled();
  await button(page, t.runBenchmark).click();
  await expect.poll(() => posted).toBeDefined();
  expect(posted!.judgeModel).toBe('high-only-judge');
  expect(posted!.judgeReasoningEffort).toBe('high');
});

test('deleting the selected custom evaluation set clears track selection to the next available set (S5 P2-1)', async ({ page }) => {
  const t = catalog.en;
  let deleted = false;
  const customTrack = {
    trackId: 'custom-delete-me',
    trackVersion: '0.1.0',
    title: 'Custom Delete Me',
    displayName: 'Custom Delete Me',
    kind: 'greenfield',
    language: 'JavaScript',
    verifyCommands: ['echo ok'],
    testCommand: 'echo ok',
    tasks: [{ id: 'task-01', order: 1, title: 'Disposable task', file: 'tasks/task-01.md', expectsOwnerDecision: false, adrRefs: [] }],
    graders: {},
    custom: true,
    trackDigest: 'a'.repeat(64),
    seedIdentity: 'b'.repeat(64),
    hasKnowledge: false,
    hostIssues: [],
  };
  await page.route(base + '/api/tracks', async route => {
    const data = await (await route.fetch()).json();
    await route.fulfill({ json: { tracks: deleted ? data.tracks : [customTrack, ...data.tracks] } });
  });
  await page.route(base + '/api/tracks/custom-delete-me/draft', route => route.fulfill({
    json: {
      trackId: 'custom-delete-me', trackVersion: '0.1.0', title: 'Custom Delete Me', kind: 'greenfield', language: 'JavaScript',
      verifyCommands: ['echo ok'], digest: 'a'.repeat(64), seedIdentity: 'b'.repeat(64),
      tasks: [{ id: 'task-01', title: 'Disposable task', ticket: '# Task 1' }],
    },
  }));
  await page.route(base + '/api/tracks/custom-delete-me', async route => {
    if (route.request().method() !== 'DELETE') return route.continue();
    deleted = true;
    await route.fulfill({ json: { ok: true } });
  });

  await page.goto(base + '/?track=custom-delete-me');
  await expect(page.locator('#track')).toContainText('Custom Delete Me');
  await button(page, t.editSequence).click();
  const dialog = page.getByRole('dialog');
  await dialog.getByRole('button', { name: t.removeSet, exact: true }).click();
  await dialog.getByRole('button', { name: t.removeSet, exact: true }).click();
  await expect(dialog).toHaveCount(0);

  await expect.poll(() => new URL(page.url()).searchParams.get('track')).not.toBe('custom-delete-me');
  await expect(page.locator('#track')).not.toContainText('Custom Delete Me');
  await expect(page.locator('#track')).not.toContainText(t.noTracks);
});

test('registering a cross-harness model via ModelImport keeps the active agent model selected (S5 P2-2)', async ({ page }) => {
  const t = catalog.en;
  const externalModel = {
    id: 'claude-ext',
    displayName: 'Claude External',
    runner: 'harness',
    protocol: 'anthropic-messages',
    endpoint: 'https://example.invalid/v1/messages',
    paramsSchema: { type: 'object', properties: {}, additionalProperties: false },
  };
  let added = false;
  await page.route(base + '/api/models', async route => {
    if (route.request().method() === 'POST') {
      added = true;
      return route.fulfill({ status: 201, json: { model: { id: externalModel.id, displayName: externalModel.displayName } } });
    }
    const existing = await (await route.fetch()).json();
    const extEntry = { ...externalModel, origin: 'custom', detected: false, bridge: false, roles: ['agent'], revision: 'd'.repeat(64) };
    await route.fulfill({ json: { ...existing, models: added ? [...existing.models, extEntry] : existing.models } });
  });

  await page.goto(base);
  await expect(page.locator('#model')).not.toHaveText(t.modelEmpty);
  await expect(button(page, t.runBenchmark)).toBeEnabled();
  const initialModelText = (await page.locator('#model').textContent())?.trim() ?? '';
  expect(initialModelText).not.toBe('');

  await button(page, t.modelAdd).click();
  const dialog = page.getByRole('dialog');
  await dialog.locator('input[type=file]').setInputFiles({
    name: 'claude-ext.json', mimeType: 'application/json', buffer: Buffer.from(JSON.stringify(externalModel)),
  });
  await dialog.getByRole('button', { name: t.modelAdd, exact: true }).click();
  await expect(dialog).toHaveCount(0);

  // Active codex-cli agent model must remain selected and not be wiped to empty.
  await expect(page.locator('#model')).toHaveText(initialModelText);
  await expect(button(page, t.runBenchmark)).toBeEnabled();
});

test('EditRun normalizes FormData CRLF notes before diffing and submitting (S5 P2-3)', async ({ page }) => {
  const t = catalog.en;
  const id = ids[0];
  // Simulate HTML Living Standard FormData CRLF normalization for <textarea> (WebKit/Gecko).
  await page.addInitScript(() => {
    const orig = FormData.prototype.get;
    FormData.prototype.get = function (name: string) {
      const value = orig.call(this, name);
      return name === 'notes' && typeof value === 'string' ? value.replace(/\r?\n/g, '\r\n') : value;
    };
  });
  let savedMeta = { name: 'Initial Name', notes: 'line 1\nline 2', tags: ['alpha'] };
  const patches: Record<string, unknown>[] = [];
  await page.route(base + `/api/runs/${id}/meta`, async route => {
    if (route.request().method() === 'GET') return route.fulfill({ json: savedMeta });
    const body = route.request().postDataJSON();
    patches.push(body);
    savedMeta = { ...savedMeta, ...body };
    await route.fulfill({ json: savedMeta });
  });

  await page.goto(base + `/?tab=evidence&run=${id}`);
  await button(page, t.runDetails).click();
  const dialog = page.getByRole('dialog');
  await expect(dialog.locator('input[name=name]')).toHaveValue('Initial Name');

  // Change ONLY name; untouched multiline notes must NOT be sent as dirty CRLF.
  await dialog.locator('input[name=name]').fill('Updated Name');
  await button(page, t.saveNotes).click();
  await expect.poll(() => patches.length).toBe(1);
  expect(patches[0]).toEqual({ name: 'Updated Name' });
  expect(Object.hasOwn(patches[0], 'notes')).toBe(false);

  // Editing multiline notes must send LF-normalized notes (never CRLF).
  await dialog.locator('textarea[name=notes]').fill('first line\nsecond line');
  await button(page, t.saveNotes).click();
  await expect.poll(() => patches.length).toBe(2);
  expect(patches[1]).toEqual({ notes: 'first line\nsecond line' });
});
