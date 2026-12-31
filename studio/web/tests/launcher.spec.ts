import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { expect, test, type Page } from '@playwright/test';
import { catalog, languageNames, locales } from '../src/i18n/catalog';
import { button, check, chooseTheme } from './checks';
import { root, useStudio } from './server';

let home: string, base: string, id: string;
useStudio('ui', ready => { ({ base, home, id } = ready); });
const errors = new WeakMap<Page, string[]>();
const sheet = (page: Page) => page.getByRole('dialog');
const close = async (page: Page) => {
  await sheet(page).getByRole('button', { name: 'Close', exact: true }).click();
  await expect(sheet(page)).toHaveCount(0);
};
async function pick(page: Page, selector: string, name: string) {
  const trigger = page.locator(selector);
  await trigger.click();
  await page.getByRole('option', { name, exact: true }).click();
  await expect(trigger).toBeFocused();
}

test.beforeEach(async ({ page }) => {
  const problems: string[] = [];
  errors.set(page, problems);
  page.on('pageerror', error => problems.push(error.message));
  page.on('console', message => { if (message.type() === 'error') problems.push(message.text().slice(0, 120)); });
  await page.route('**/*', async route => {
    const req = route.request();
    const url = new URL(req.url());
    const catalog = /^\/api\/(?:harnesses|workflows|tools|models|profiles|catalog\/(?:hide|restore|clone))(?:\/|$)/;
    const tracks = /^\/api\/tracks(?:\/(?:import|catalog-fixture|ui-[a-z-]+)(?:\/|$)|$)/;
    if (url.origin === base && (req.method() === 'GET' || catalog.test(url.pathname) || tracks.test(url.pathname)))
      return route.continue();
    problems.push('Unexpected request: ' + url.pathname);
    return route.abort();
  });
});
test.afterEach(async ({ page }) => { expect(errors.get(page)).toEqual([]); });

test('a verified workflow can be imported, edited and removed without touching its source', async ({ page }) => {
  const copied = await captureCopies(page);
  await page.goto(base);
  const example = path.join(root, 'workflows/example');
  const before = fs.readFileSync(path.join(example, 'workflow.json'), 'utf8');
  await button(page, 'Add workflow').click();
  await page.getByRole('tab', { name: 'Import', exact: true }).click();
  await expect(sheet(page)).toContainText('SHA-256');
  await button(page, 'Copy package prompt for an agent').click();
  const guide = await copied();
  expect(guide).toContain('./daytwobench workflow-template --runtime');
  expect(guide).toContain('tools check');
  expect(guide).toContain('--port ' + new URL(base).port);
  expect(guide).not.toContain(home);
  await pick(page, '#pack-source', 'ZIP archive');
  await expect(button(page, 'Choose ZIP file')).toBeVisible();
  await pick(page, '#pack-source', 'Local path');
  await page.locator('#pack-path').fill(example);
  await check(page, 'workflow-import');
  await button(page, 'Validate and import').click();
  await expect(page.locator('#arm-example')).not.toBeChecked();
  await button(page, 'Inspect Review notes').click();
  await expect(page.locator('#wf-task')).toHaveValue(/review notes/);
  await page.locator('#wf-displayName').fill('Review log');
  await page.locator('#wf-rework').fill('Review the evidence for {{taskId}}.');
  await check(page, 'workflow-edit');
  await button(page, 'Save changes').click();
  await button(page, 'Inspect Review log').click();
  await expect(page.locator('#wf-rework')).toHaveValue('Review the evidence for {{taskId}}.');
  await button(page, 'Delete workflow').click();
  await expect(sheet(page).getByRole('alert')).toContainText('snapshots');
  await button(page, 'Delete workflow').click();
  await expect(page.locator('#arm-example')).toHaveCount(0);
  expect(fs.readFileSync(path.join(example, 'workflow.json'), 'utf8')).toBe(before);
});

// These interactions deliberately cross a page boundary. Seed the first
// page through the public API so they also run in a control-only installation.
const pagedCatalog = test.extend<{ firstPage: string[] }>({
  firstPage: async ({ page }, use) => {
    const created: string[] = [];
    try {
      for (const n of [1, 2, 3, 4]) {
        const item = { id: 'arm-demo-' + n, displayName: 'Demo ' + n, paradigm: 'Checklist',
          color: '#42628A', description: 'Record a verification result.',
          prompts: { onboarding: 'Inspect the repository.', task: 'Check the result.', rework: 'Recheck the result.' } };
        expect((await page.request.post(base + '/api/workflows', { data: item })).status()).toBe(201);
        created.push(item.id);
      }
      await use(created);
    } finally {
      for (const id of created) expect((await page.request.delete(base + '/api/workflows/' + id, { data: {} })).status()).toBe(200);
    }
  },
});

pagedCatalog('a local tool binding refreshes offline readiness, preserves draft edits and blocks Docker before launch', async ({ page, firstPage }) => {
  expect(firstPage).toHaveLength(4);
  const source = path.join(home, 'schema-review');
  const bin = path.join(home, 'checker bin');
  const entry = path.join(bin, 'schema-check');
  const file = path.join(source, 'workflow.json');
  const manifest = {
    id: 'schema-review', displayName: 'Schema review', description: 'Check changes against the local schema.',
    paradigm: 'Schema checks', color: '#45628A', assets: [],
    prompts: { onboarding: 'Read the guide.', task: 'Validate each change.', rework: 'Recheck the schema.' },
    runtime: {
      env: { CHECK_OFFLINE: '1' },
      tools: [{ id: 'schema-cli', kind: 'bin-dir', prependPath: true, requiredFiles: ['schema-check'],
        description: 'Choose the folder that contains the schema checker.' }],
      readinessChecks: [{ id: 'version', tool: 'schema-cli', command: 'schema-check', args: ['--version'] }],
    },
  };
  fs.mkdirSync(source);
  fs.mkdirSync(bin);
  fs.writeFileSync(entry, '#!/bin/sh\nexit 4\n', { mode: 0o700 });
  fs.writeFileSync(file, JSON.stringify(manifest));
  const pin = execFileSync(process.execPath, ['dist/cli.js', 'workflow-pin', source], {
    cwd: root, encoding: 'utf8', env: { HOME: home, PATH: process.env.PATH },
  }).trim();
  fs.writeFileSync(file, JSON.stringify({ ...manifest, pin }));
  expect((await page.request.post(base + '/api/workflows/import', { data: { path: source } })).status()).toBe(201);
  await page.route('**/api/docker/health', route => route.fulfill({ json: { available: true } }));
  await page.goto(base);
  await button(page, 'Next page · Workflow arms').click();
  const checkbox = page.locator('#arm-schema-review');
  const row = page.getByRole('row').filter({ has: checkbox });
  await expect(checkbox).toBeDisabled();
  await row.getByRole('button', { name: 'About Schema review' }).click();
  await expect(page.getByText(/Bind the required folders/)).toContainText('schema-cli');
  await page.keyboard.press('Escape');
  await button(page, 'Inspect Schema review').click();
  const input = page.getByRole('textbox', { name: 'Local folder for schema-cli' });
  const readiness = sheet(page).locator('.tool-result');
  await expect(sheet(page)).toContainText('No folder bound');
  await expect(sheet(page)).toContainText('schema-check');
  await check(page, 'tools-missing');
  await page.locator('#wf-task').fill('Keep this unsaved edit.');
  await page.evaluate(() => {
    const request = window.fetch;
    const failures = [
      Response.json({ code: 'error.toolInUse', error: 'Choose a dedicated tool directory.' }, { status: 409 }),
      Response.json({ code: 'tool_unsafe_directory', error: 'Tool in use by an active run.' }, { status: 400 }),
    ];
    window.fetch = async (url, options) => {
      if (url !== '/api/tools/schema-cli' || options?.method !== 'PUT') return request(url, options);
      const failure = failures.shift()!;
      if (!failures.length) window.fetch = request;
      return failure;
    };
  });
  await input.fill(bin);
  await input.press('Enter');
  await expect(sheet(page)).toContainText(catalog.en.toolInUse);
  await input.fill(path.join(home, 'missing-directory'));
  await input.press('Enter');
  await expect(sheet(page)).toContainText(catalog.en.tool_unsafe_directory);
  await input.fill(bin);
  await input.press('Enter');
  await expect(readiness).toContainText('Some offline checks failed');
  await expect(sheet(page)).toContainText('The command failed');
  await expect(input).toHaveCount(0);
  await button(page, 'Change folder').click();
  await expect(input).toHaveValue('');
  await button(page, 'Cancel').click();
  await sheet(page).evaluate(el => { el.scrollTop = 0; });
  await expect(page.locator('#wf-task')).toHaveValue('Keep this unsaved edit.');
  await expect(checkbox).toBeDisabled();
  await check(page, 'tools-failed');
  fs.writeFileSync(entry, '#!/bin/sh\ntest "$CHECK_OFFLINE" = 1 && test "$1" = --version\n');
  await button(page, 'Check again').click();
  await expect(readiness).toHaveText('Ready');
  await expect(sheet(page)).toContainText('Bound locally');
  await expect(sheet(page)).not.toContainText(home);
  await expect(checkbox).toBeEnabled();
  await check(page, 'tools-ready');
  await close(page);
  // Invalidate probe evidence, then hold the follow-up check until the
  // unaffected controls are visible and operable.
  fs.appendFileSync(entry, '# updated checker\n');
  const hold = Promise.withResolvers<void>();
  await page.route('**/api/workflows', async route => {
    await hold.promise;
    await route.continue();
  }, { times: 1 });
  await page.reload();
  try {
    await expect(page.locator('#arm-agent-default')).toBeEnabled();
    await button(page, 'Next page · Workflow arms').click();
    await expect(row).toContainText('Pending');
    await expect(checkbox).toBeDisabled();
  } finally { hold.resolve(); }
  await expect(checkbox).toBeEnabled();
  await checkbox.check();
  await pick(page, '#sandbox', 'Docker');
  await expect(checkbox).toBeDisabled();
  await expect(checkbox).not.toBeChecked();
  await expect(row).toContainText('Blocked');
  await button(page, 'Inspect Schema review').click();
  await expect(readiness).toContainText('Docker needs compatible read-only mounts');
  await close(page);
  await pick(page, '#sandbox', 'Seatbelt');
  await expect(checkbox).toBeChecked();
  await chooseTheme(page, 'dark');
  await page.setViewportSize({ width: 360, height: 844 });
  for (const code of locales) {
    const messages = catalog[code];
    if (code !== 'en') await pick(page, '.language-switch', languageNames[code]);
    await button(page, messages.inspectArm.replace('{name}', manifest.displayName)).click();
    await expect(sheet(page)).toContainText(messages.tool_bound);
    await expect(sheet(page).getByRole('heading', { name: messages.localTools })).toBeVisible();
    await expect(sheet(page).locator('input[id="tool-schema-cli"]')).toHaveCount(0);
    expect(await sheet(page).evaluate(el => el.scrollWidth - el.clientWidth)).toBe(0);
    if (code === 'zh-CN') {
      await check(page, 'tools-ready-zh-CN-dark');
      await button(page, messages.toolUnbind).click();
      await expect(readiness).toHaveText(messages.runtime_missing_tools);
      await expect(checkbox).toBeDisabled();
    }
    await sheet(page).getByRole('button', { name: messages.close, exact: true }).click();
    await expect(sheet(page)).toHaveCount(0);
  }
  expect(JSON.stringify(await (await page.request.get(base + '/api/tools')).json())).not.toContain(home);
  expect((await page.request.delete(base + '/api/workflows/schema-review', { data: {} })).status()).toBe(200);
});

test('a folder upload registers a localized evaluation set, including when the initial catalog is empty', async ({ page }) => {
  const folder = path.join(home, 'import-me');
  fs.cpSync(path.join(root, 'tracks/mini-oracle-ts'), folder, { recursive: true });
  const manifest = path.join(folder, 'exam.json');
  const record = JSON.parse(fs.readFileSync(manifest, 'utf8'));
  record.trackId = 'catalog-fixture';
  record.displayName = 'Small ledger';
  record.subtitle = 'TypeScript ledger';
  record.i18n = Object.fromEntries(locales.map(code => [code, {
    displayName: 'Ledger · ' + code, subtitle: 'TypeScript · ' + languageNames[code],
  }]));
  fs.writeFileSync(manifest, JSON.stringify(record));
  await page.route('**/api/tracks', route => route.fulfill({ json: { tracks: [] } }), { times: 1 });
  await page.goto(base);
  await expect(page.locator('#track')).toBeDisabled();
  await button(page, 'Import evaluation set').click();
  await pick(page, '#pack-source', 'Folder');
  const unversioned = path.join(home, 'missing-version');
  fs.cpSync(folder, unversioned, { recursive: true });
  fs.writeFileSync(path.join(unversioned, 'exam.json'), JSON.stringify({ ...record, trackVersion: undefined }));
  await sheet(page).locator('input[type=file]').setInputFiles(unversioned);
  const rejected = page.waitForResponse(base + '/api/tracks/import');
  await button(page, 'Validate and import').click();
  expect((await rejected).status()).toBe(400);
  await expect(sheet(page)).toContainText('exam.json · trackVersion · ' + catalog.en.setVersionError);
  // Chromium logs the rejected upload. Every other error still fails the test.
  expect(errors.get(page)?.shift()).toBe('Failed to load resource: the server responded with a status of 400 (Bad Request)');
  await sheet(page).locator('input[type=file]').setInputFiles(folder);
  await expect(sheet(page)).toContainText('files selected');
  await check(page, 'set-import');
  await button(page, 'Validate and import').click();
  await expect(page.locator('#track')).toContainText('catalog-fixture@0.1.0');
  await button(page, 'Edit task sequence').click();
  const version = page.locator('#set-version');
  await expect(version).toHaveValue('0.1.0');
  await version.fill('0.1.0+local');
  await expect(button(page, 'Save changes')).toBeDisabled();
  await expect(version).toHaveAccessibleDescription(catalog.en.setVersionError);
  await version.fill('0.1.0-rc.1');
  await page.getByLabel('Task 1 title', { exact: true }).fill('First ledger revision');
  await button(page, 'Save changes').click();
  await expect(page.locator('.sequence li').first()).toContainText('First ledger revision');
  await expect(page.locator('#track')).toContainText('catalog-fixture@0.1.0-rc.1');
  await button(page, 'Edit task sequence').click();
  await expect(version).toHaveValue('0.1.0-rc.1');
  await close(page);
  expect(JSON.parse(fs.readFileSync(manifest, 'utf8')).tasks[0].title).not.toBe('First ledger revision');
  await expect(page.locator('.sequence li')).toHaveCount(3);
  for (const code of locales) {
    await pick(page, '.language-switch', languageNames[code]);
    await expect(page.locator('#track')).toContainText('Ledger · ' + code);
    await expect(page.locator('#track')).toHaveAccessibleDescription('TypeScript · ' + languageNames[code]);
    await expect(page.locator('#set-subtitle')).toBeVisible();
    await expect(page.locator('#track')).toHaveAccessibleName(catalog[code].evaluationSet);
    await expect(page.locator('.config .disclosure')).toHaveCount(0);
  }
  await check(page, 'localized-set');
  await page.locator('#track').click();
  const entry = page.getByRole('option').filter({ hasText: 'Ledger · zh-CN' });
  await expect(entry.locator('.item-subtitle')).toBeVisible();
  await check(page, 'set-menu');
  await page.keyboard.press('Escape');
  await expect(page.locator('#track')).toBeFocused();
  for (const width of [320, 690, 960, 1440]) {
    await page.setViewportSize({ width, height: 801 });
    await page.locator('#track').click();
    const menu = page.getByRole('listbox');
    await expect(menu).toBeVisible();
    await expect(menu.getByRole('option', { selected: true })).toBeFocused();
    const geometry = await menu.evaluate(async el => {
      await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
      const trigger = document.getElementById('track')!.getBoundingClientRect();
      const add = document.querySelector('.set-field .control-strip > button:last-child')!.getBoundingClientRect();
      const bounds = el.getBoundingClientRect();
      const check = el.querySelector('[aria-selected=true] svg')!.getBoundingClientRect();
      return { viewport: [innerWidth, innerHeight], bounds: bounds.toJSON(), trigger: trigger.height, add: add.height, offset: Math.abs(trigger.top - add.top),
        width: bounds.width, triggerWidth: trigger.width, overflow: el.scrollWidth - el.clientWidth,
        right: bounds.right - check.right, inside: bounds.x >= 0 && bounds.right <= innerWidth && bounds.top >= 0 && bounds.bottom <= innerHeight };
    });
    expect(geometry, JSON.stringify(geometry)).toMatchObject({ trigger: 36, add: 36, offset: 0, overflow: 0, inside: true });
    expect(geometry.width + 1).toBeGreaterThanOrEqual(geometry.triggerWidth);
    expect(geometry.right).toBeGreaterThanOrEqual(10);
    await page.keyboard.press('Escape');
    await expect(page.locator('#track')).toBeFocused();
  }
});

test('a ZIP upload validates the actual package before registering and selecting it', async ({ page }) => {
  const source = path.join(root, 'tracks/mini-oracle-ts');
  const zip = execFileSync('python3', ['-I', '-B', '-c', `
import io, json, pathlib, sys, zipfile
root = pathlib.Path(sys.argv[1])
payload = io.BytesIO()
with zipfile.ZipFile(payload, "w", zipfile.ZIP_DEFLATED) as archive:
    for file in root.rglob("*"):
        if not file.is_file(): continue
        content = file.read_bytes()
        if file == root / "exam.json":
            manifest = json.loads(content)
            manifest.update(trackId="zip-ledger", displayName="Packaged ledger")
            content = json.dumps(manifest).encode()
        archive.writestr("bundle/" + file.relative_to(root).as_posix(), content)
sys.stdout.buffer.write(payload.getvalue())
`, source]);
  await page.goto(base);
  await button(page, 'Import evaluation set').click();
  await pick(page, '#pack-source', 'ZIP archive');
  await sheet(page).locator('input[type=file]').setInputFiles({ name: 'ledger.zip', mimeType: 'application/zip', buffer: zip });
  await expect(sheet(page)).toContainText('ledger.zip');
  await button(page, 'Validate and import').click();
  await expect(page.locator('#track')).toContainText('Packaged ledger');
  await expect(page.locator('.sequence li')).toHaveCount(3);
  expect(JSON.parse(fs.readFileSync(path.join(source, 'exam.json'), 'utf8')).trackId).toBe('mini-oracle-ts');
});

test('detected models expose only their own parameters and every sheet menu paints above the drawer', async ({ page }) => {
  const fixture = await (await page.request.get(base + '/api/runs/' + id)).json();
  let posted: any;
  await page.route('**/api/runs', async route => {
    if (route.request().method() !== 'POST') return route.continue();
    posted = route.request().postDataJSON();
    await route.fulfill({ json: fixture.state });
  });
  await page.setViewportSize({ width: 690, height: 801 });
  await page.goto(base);
  await expect(page.locator('#model')).toHaveText('GPT-6.3 Astra');
  await page.locator('#model').click();
  await expect(page.getByRole('listbox')).not.toContainText(/Preset/i);
  await expect(page.getByRole('option', { name: 'GPT-6.3 Astra' })).toHaveCount(1);
  await expect(page.getByRole('listbox')).toContainText('Detected by Codex');
  await page.keyboard.press('Escape');
  const openMenu = async (selector: string) => {
    const trigger = page.locator(selector);
    await trigger.click();
    const menu = page.getByRole('listbox');
    await expect(menu).toBeInViewport();
    // A modal Sheet can ignore pointer events and still paint over a clickable listbox.
    // Check the portal's stacking context, not only DOM visibility and hit testing.
    const layer = await menu.evaluate(el => {
      const portal = el.closest('[data-slot=select-layer]')!;
      const drawer = document.querySelector('[data-slot=sheet-content]')!;
      return [Number(getComputedStyle(portal).zIndex), Number(getComputedStyle(drawer).zIndex)];
    });
    expect(layer[0]).toBeGreaterThan(layer[1]);
  };
  await button(page, 'Model parameters').click();
  await openMenu('#model-reasoningEffort');
  await expect(page.getByRole('option')).toHaveText(['persistent', 'ultra', 'max', 'xhigh', 'high', 'medium', 'low']);
  await check(page, 'effort-visible-690');
  await page.getByRole('option', { name: 'ultra', exact: true }).click();
  for (const [key, label] of [['serviceTier', 'Fast'], ['verbosity', 'high'], ['reasoningSummary', 'Concise']]) {
    await openMenu('#model-' + key);
    await page.getByRole('option', { name: label, exact: true }).click();
    await expect(page.locator('#model-' + key)).toHaveText(label);
  }
  await check(page, 'codex-parameters');
  await button(page, 'Apply').click();
  await expect(page.locator('.parameter-tags')).toContainText('ultraFast');
  await pick(page, '#model', 'GPT-6 Luna');
  await button(page, 'Model parameters').click();
  await openMenu('#model-reasoningEffort');
  await expect(page.getByRole('option')).toHaveText(['max', 'xhigh', 'high', 'medium', 'low']);
  await page.keyboard.press('Escape');
  await expect(page.locator('#model-serviceTier')).toHaveText('Standard');
  await close(page);
  await pick(page, '#model', 'Small fixture');
  await button(page, 'Model parameters').click();
  await expect(sheet(page).getByRole('combobox')).toHaveCount(1);
  await openMenu('#model-reasoningEffort');
  await expect(page.getByRole('option')).toHaveText(['medium', 'low']);
  await page.keyboard.press('Escape');
  await close(page);
  await pick(page, '#model', 'GPT-6.3 Astra');
  await button(page, 'Model parameters').click();
  await expect(page.locator('#model-serviceTier')).toHaveText('Fast');
  await expect(page.locator('#model-verbosity')).toHaveText('high');
  await expect(page.locator('#model-reasoningSummary')).toHaveText('Concise');
  await close(page);
  await button(page, 'Start benchmark').click();
  await expect(page).toHaveURL(new RegExp('[?&]tab=live(?:&|$)'));
  expect(posted.modelParams).toEqual({ reasoningEffort: 'ultra', serviceTier: 'fast', verbosity: 'high', reasoningSummary: 'concise' });
});

test('no CLI or registered models leaves the model picker empty, without fallback presets', async ({ page }) => {
  await page.route('**/api/models', route => route.fulfill({ json: { cliAvailable: false, models: [] } }));
  await page.goto(base);
  await expect(page.locator('#model')).toBeDisabled();
  await expect(page.locator('#model')).toHaveText('No agent models available');
  await expect(button(page, 'Model parameters')).toHaveCount(0);
  await expect(button(page, 'Add model')).toBeEnabled();
  await expect(button(page, 'Start benchmark')).toBeDisabled();
  await expect(page.locator('.cli-notice')).toContainText('npm install -g @openai/codex');
  await check(page);
});

test('schema fields, virtual PO, test settings and disabled values reach the launch request intact', async ({ page }) => {
  const definition = {
    id: 'demo-http', displayName: 'Demo bridge', runner: 'http-adapter', bridge: true,
    endpoint: 'https://example.invalid/chat', apiKeyEnv: 'DEMO_API_KEY',
    paramsSchema: { type: 'object', properties: {
      temperature: { title: 'Temperature', type: 'number', minimum: 0, maximum: 1, default: 0.3 },
      structured: { type: 'boolean', title: 'Structured output', default: false },
      mode: { type: 'string', title: 'Mode', default: 'short', enum: ['short', 'detailed'] },
    } },
  };
  let posted: any;
  const fixture = await (await page.request.get(base + '/api/runs/' + id)).json();
  await page.route('**/api/runs', async route => {
    if (route.request().method() !== 'POST') return route.continue();
    posted = route.request().postDataJSON();
    await route.fulfill({ json: fixture.state });
  });
  await page.goto(base);
  await button(page, 'Add model').click();
  await sheet(page).locator('input[type=file]').setInputFiles({
    name: 'model.json', mimeType: 'application/json', buffer: Buffer.from(JSON.stringify(definition)),
  });
  await expect(sheet(page)).toContainText('https://example.invalid');
  await expect(sheet(page)).toContainText('DEMO_API_KEY');
  await check(page, 'model-import');
  await sheet(page).getByRole('button', { name: 'Add model', exact: true }).click();
  await expect(page.locator('#model')).toHaveText('Demo bridge');
  await expect(page.locator('input#model')).toHaveCount(0);
  await button(page, 'Model parameters').click();
  await expect(page.locator('#model-reasoningEffort')).toHaveCount(0);
  await page.locator('#model-temperature').fill('2');
  await expect(button(page, 'Apply')).toBeDisabled();
  await page.locator('#model-temperature').fill('0.7');
  await page.locator('#model-structured').click();
  await pick(page, '#model-mode', 'detailed');
  await check(page, 'model-parameters');
  await button(page, 'Apply').click();
  await pick(page, '#profileId', 'Off (human replies)');
  await button(page, 'Configure rework test').click();
  await pick(page, '#maxReworkRounds', '1');
  await check(page, 'rework');
  await close(page);
  await page.locator('#reworkEnabled').click();
  await button(page, 'Configure Collaborative Comprehension').click();
  await pick(page, '#judgeModel', 'GPT-6 Luna');
  await check(page, 'handoff');
  await close(page);
  await page.locator('#handoffQaEnabled').click();
  await button(page, 'Configure Collaborative Comprehension').click();
  await expect(page.locator('#judgeModel')).toHaveText('GPT-6 Luna');
  await close(page);
  await button(page, 'Start benchmark').click();
  await expect(page).toHaveURL(new RegExp('[?&]tab=live(?:&|$)'));
  expect(posted).toBeDefined();
  expect(posted).toMatchObject({
    model: definition.id, modelParams: { temperature: 0.7, structured: true, mode: 'detailed' }, oracleEnabled: false,
    reworkEnabled: false, maxReworkRounds: 1, handoffQaEnabled: false, judgeModel: 'gpt-6-luna',
  });
  expect(JSON.stringify(posted)).not.toContain('DEMO_API_KEY');
});

test('the profile importer accepts editable JSON and rejects malformed JSON without closing the sheet', async ({ page }) => {
  const preset = JSON.parse(fs.readFileSync(path.join(root, 'profiles/busy-founder.json'), 'utf8'));
  await page.goto(base);
  await button(page, 'Add profile').click();
  const file = sheet(page).locator('input[type=file]');
  const upload = (text: string) => file.setInputFiles({ name: 'profile.json', mimeType: 'application/json', buffer: Buffer.from(text) });
  await upload('{}');
  await expect(sheet(page)).toContainText('Choose a valid JSON object');
  await upload(JSON.stringify({ ...preset, id: 'team-po', name: 'Team PO' }));
  await expect(page.locator('#profile-id')).toHaveValue('team-po');
  await expect(page.locator('#profile-name')).toHaveValue('Team PO');
  await page.locator('#profile-personaPrompt').fill('Answer the question briefly.');
  await check(page, 'profile-import');
  await button(page, 'Create profile').click();
  await expect(page.locator('#profileId')).toHaveText('Team PO');
});

test('preflight localizes the affected file and remedy without echoing grader tokens', async ({ page }) => {
  const location = 'product-knowledge.md';
  const finding = {
    category: 'blind-leak', location,
    message: `A protected grading token appears in ${location}.`,
    suggestedFix: 'Remove grading tokens from the seed, tickets and product knowledge.',
  };
  await page.route('**/api/tracks/*/gate', route => route.fulfill({ json: {
    trackId: 'ledger-fixture', trackVersion: '0.1.0', checks: [], findings: [finding], status: 'BLOCKED', llmAuditRan: false,
  } }));
  await page.goto(base);
  for (const code of locales) {
    const messages = catalog[code];
    if (code !== 'en') await pick(page, '.language-switch', languageNames[code]);
    await button(page, messages.preflightMenu).click();
    await page.getByRole('menuitem', { name: messages.staticPreflight }).click();
    await expect(sheet(page)).toContainText(messages.leakDetail.replace('{file}', location));
    await expect(sheet(page)).toContainText(messages['gate.fixLeaks']);
    await page.keyboard.press('Escape');
  }
});

test('preflight choices, help popovers, unavailable CLI and saved-run regrading are explicit', async ({ page }) => {
  let preflight: any;
  const { tracks } = await (await page.request.get(base + '/api/tracks')).json();
  const { trackDigest } = tracks.find((track: { trackId: string }) => track.trackId === 'ledger-fixture');
  await page.route('**/api/tracks/*/gate', async route => {
    preflight = route.request().postDataJSON();
    await route.fulfill({ json: { trackDigest, trackId: 'ledger-fixture', trackVersion: '0.1.0', checks: [], findings: [], status: 'PASS', llmAuditRan: true } });
  });
  await page.route('**/api/models', async route => {
    const { models } = await (await route.fetch()).json();
    await route.fulfill({ json: { cliAvailable: false, models } });
  });
  await page.goto(base);
  await expect(page.locator('.cli-notice')).toContainText('npm install -g @openai/codex');
  await expect(button(page, 'Start benchmark')).toBeDisabled();
  for (const name of ['Runtime', 'Virtual PO', 'Rework test', 'Collaborative Comprehension', 'Evaluation set preflight']) {
    const hint = button(page, 'About ' + name);
    await hint.click();
    await expect(page.locator('.help-content')).toBeVisible();
    await page.keyboard.press('Escape');
    await expect(page.locator('.help-content')).toHaveCount(0);
  }
  await button(page, 'About Runtime').hover();
  await expect(page.locator('.help-content')).toContainText('Seatbelt');
  await page.mouse.move(5, 5);
  await expect(page.locator('.help-content')).toHaveCount(0);
  await button(page, 'Preflight options').click();
  await expect(page.getByRole('menuitem')).toHaveText(['Offline preflight', 'AI review']);
  await page.getByRole('menuitem', { name: 'AI review' }).click();
  await expect(sheet(page)).toContainText('Full audit');
  expect(preflight).toMatchObject({ skipLlmGate: false, staticOnly: false });
  await page.keyboard.press('Escape');
  await page.route('**/api/runs/' + id, async route => {
    const data = await (await route.fetch()).json();
    data.state.status = 'completed'; data.state.hasVerdict = true; data.canCancel = false;
    for (const arm of Object.values<any>(data.state.arms)) arm.status = 'completed';
    data.state.optionalChecks = { rework: 'skipped', handoffQa: 'skipped' };
    await route.fulfill({ json: data });
  });
  await page.goto(base + '/?tab=live&run=' + id);
  await button(page, 'Regrade').click();
  await expect(button(page, 'Recalculate offline')).toBeVisible();
  await page.locator('#runHandoffQa').click();
  await expect(button(page, 'Start grading')).toBeVisible();
  await check(page, 'supplement');
  await button(page, 'Go back').click();
});

async function captureCopies(page: Page, fail = false) {
  await page.addInitScript(deny => {
    Object.defineProperty(navigator, 'clipboard', { configurable: true, value: {
      writeText: async (text: string) => {
        if (deny) throw new Error('Clipboard unavailable');
        (window as any).__lastCopy = text;
      },
    } });
  }, fail);
  return () => page.evaluate(() => (window as any).__lastCopy as string);
}

test('an agent can draft a workflow for explicit review and registration without a file or a model call', async ({ page }) => {
  const copied = await captureCopies(page);
  const writes: string[] = [];
  page.on('request', r => { if (r.method() === 'POST') writes.push(new URL(r.url()).pathname); });
  await page.goto(base);
  await button(page, 'Add workflow').click();
  await expect(sheet(page).getByRole('tab', { selected: true })).toHaveText('With an agent');
  await page.locator('#wf-idea').fill('Use a short plan for each change. Keep the plan current.');
  await button(page, 'Copy prompt').click();
  const prompt = await copied();
  expect(prompt).toContain('Keep the plan current.');
  expect(prompt).toContain('./daytwobench workflow-check draft.json');
  expect(prompt).toContain('./daytwobench workflow-create draft.json --port ' + new URL(base).port);
  expect(prompt).toContain('Do not start a benchmark');
  expect(prompt).toContain('{{taskId}}');
  expect(prompt).not.toContain(home);
  await button(page, 'Preview prompt').click();
  await expect(sheet(page).locator('pre')).toHaveText(prompt);
  await button(page, 'Preview prompt').click();
  await page.locator('#wf-json').fill('{"id":"invalid"}');
  await button(page, 'Review draft').click();
  await expect(sheet(page).getByRole('alert')).toContainText('all three instructions');
  await page.locator('#wf-json').fill('');
  await button(page, 'Load planning example').click();
  const example = JSON.parse(await page.locator('#wf-json').inputValue());
  expect(example.id).toBe('plan-first');
  expect(prompt).toContain(JSON.stringify(example, null, 2));
  await check(page, 'workflow-agent');
  await page.locator('#wf-json').fill('```json\n' + JSON.stringify(example) + '\n```');
  await button(page, 'Review draft').click();
  await expect(page.locator('#wf-displayName')).toBeFocused();
  await expect(page.locator('#wf-id')).toHaveValue('plan-first');
  await expect(page.locator('#wf-task')).toHaveValue(/plans\/\{\{taskId\}\}/);
  await check(page, 'workflow-review');
  await page.locator('#wf-rework').fill('Revisit the plan for {{taskId}} against the failure evidence.');
  await sheet(page).getByRole('tab', { name: 'With an agent' }).click();
  await button(page, 'Review draft').click();
  await expect(page.locator('#wf-rework')).toHaveValue(/Revisit/);
  expect(writes).toEqual([]);
  await button(page, 'Create workflow').click();
  await expect(page.locator('#arm-plan-first')).not.toBeChecked();
  expect(writes).toEqual(['/api/workflows']);
  const workflow = JSON.parse(fs.readFileSync(path.join(home, 'workflows/custom/plan-first/workflow.json'), 'utf8'));
  expect(workflow.pin).toMatch(/^[a-f0-9]{64}$/);
  expect(workflow.assets).toEqual([]);
  await button(page, 'Inspect Plan first').click();
  await expect(page.locator('#wf-rework')).toHaveValue(/Revisit/);
  await button(page, 'Delete workflow').click();
  await button(page, 'Delete workflow').click();
  await expect(page.locator('#arm-plan-first')).toHaveCount(0);
});

test('manual authoring, validation, discard protection and clipboard fallback work at phone width', async ({ page }) => {
  await captureCopies(page, true);
  await page.setViewportSize({ width: 390, height: 840 });
  await page.goto(base);
  await chooseTheme(page, 'dark');
  await button(page, 'Add workflow').click();
  await button(page, 'Copy prompt').click();
  await expect(sheet(page).getByRole('status')).toContainText('selected text');
  await expect(sheet(page).locator('textarea[readonly]')).toBeFocused();
  await sheet(page).getByRole('tab', { name: 'Write manually' }).click();
  await button(page, 'Create workflow').click();
  await expect(page.locator('#wf-displayName')).toBeFocused();
  await page.locator('#wf-displayName').fill('Workflow notes');
  await expect(page.locator('#wf-id')).toHaveValue('workflow-notes');
  await page.locator('#wf-id').fill('../invalid');
  await page.locator('#wf-paradigm').fill('Plan and verify');
  await page.locator('#wf-description').fill('Write down each decision.');
  await page.locator('#wf-onboarding').fill('Read existing guides.');
  await page.locator('#wf-task').fill('Record the plan for {{taskId}}.');
  await page.locator('#wf-rework').fill('Recheck the plan for {{taskId}}.');
  await button(page, 'Create workflow').click();
  await expect(page.locator('#wf-id')).toBeFocused();
  await expect(page.locator('#wf-id-error')).toContainText('lowercase');
  await page.locator('#wf-id').fill('workflow-notes');
  await sheet(page).getByRole('button', { name: 'Close', exact: true }).click();
  await expect(page.getByRole('alertdialog')).toBeVisible();
  await button(page, 'Keep editing').click();
  await expect(page.locator('#wf-task')).toHaveValue(/Record the plan/);
  await check(page, 'workflow-manual-dark');
  await button(page, 'Create workflow').click();
  await expect(page.locator('#arm-workflow-notes')).not.toBeChecked();
  await button(page, 'Inspect Workflow notes').click();
  await button(page, 'Delete workflow').click();
  await button(page, 'Delete workflow').click();
  await expect(page.locator('#arm-workflow-notes')).toHaveCount(0);
});

test('the CLI panel copies the exact launch payload, a safe plan and an explicit start command', async ({ page }) => {
  const copied = await captureCopies(page);
  await page.goto(base);
  await page.locator('#reworkEnabled').click();
  await pick(page, '#model', 'GPT-6 Luna');
  await button(page, 'Agent & CLI').click();
  await check(page, 'agent-commands');
  await button(page, 'Copy prompt').click();
  const message = await copied();
  expect(message).toContain('Send me the Live Mission link immediately');
  expect(message).toContain('doctor');
  expect(message).toContain('--request-id');
  expect(message).toContain('watch');
  expect(message).toContain('only my answers');
  expect(message).toContain('./daytwobench catalog --port ' + new URL(base).port);
  expect(message).not.toContain('./daytwobench start -');
  expect(message).not.toContain(home);
  const section = (label: string) => sheet(page).locator('section').filter({ has: page.getByRole('heading', { name: label }) });
  const plan = section('Check configuration');
  await plan.getByRole('button', { name: 'Copy command' }).click();
  const planText = await copied();
  expect(message).toContain(planText);
  expect(planText).toContain(" <<'STUDIO_JSON'");
  const config = JSON.parse(planText.split('\n').slice(1, -1).join('\n'));
  expect(config).toMatchObject({ reworkEnabled: false, maxReworkRounds: 2, model: 'gpt-6-luna', skipGate: false });
  expect((await page.request.post(base + '/api/runs/plan', { data: config })).ok()).toBeTruthy();
  const start = section('Start from the terminal');
  await start.getByRole('button', { name: 'Copy command' }).click();
  expect(await copied()).toBe(planText.replace('./daytwobench plan -', './daytwobench start -'));
  await expect(sheet(page).getByRole('button', { name: 'Copied' })).toHaveCount(1);
  await plan.getByRole('button', { name: 'Show command' }).click();
  await expect(plan.locator('pre')).toHaveText(planText);
  await close(page);
  const state = (await (await page.request.get(base + '/api/runs/' + id)).json()).state;
  let payload: unknown;
  await page.route('**/api/runs', route => {
    if (route.request().method() !== 'POST') return route.continue();
    payload = route.request().postDataJSON();
    return route.fulfill({ json: state });
  });
  await button(page, 'Start benchmark').click();
  await expect(page).toHaveURL(/tab=live/);
  // The browser binds the shared launch configuration to the reviewed catalog revision.
  const { tracks } = await (await page.request.get(base + '/api/tracks')).json();
  const reviewed = tracks.find((track: { trackId: string }) => track.trackId === config.trackId);
  expect(reviewed.trackDigest).toMatch(/^[a-f0-9]{64}$/);
  expect(config.expectedTrackDigest).toBe(reviewed.trackDigest);
  expect(payload).toEqual(config);
  expect(payload).toEqual({ ...config, expectedTrackDigest: reviewed.trackDigest, expectedRevisions: expect.objectContaining({
    profileDigest: expect.stringMatching(/^[a-f0-9]{64}$/), modelPins: expect.any(Object), workflowPins: expect.any(Object),
    harnessDigest: expect.stringMatching(/^[a-f0-9]{64}$/),
  }) });
});

test('all locales expose readable agent instructions and responsive authoring tabs', async ({ page }) => {
  await page.setViewportSize({ width: 320, height: 780 });
  const copied = await captureCopies(page);
  await page.goto(base);
  for (const code of locales) {
    const messages = catalog[code];
    if (code !== 'en') await pick(page, '.language-switch', languageNames[code]);
    await button(page, messages.addWorkflow).click();
    await button(page, messages.copyPrompt).click();
    expect(await copied()).toContain(messages.authorBrief);
    expect(await copied()).toContain('{{taskId}}');
    expect(await sheet(page).evaluate(el => el.scrollWidth - el.clientWidth)).toBe(0);
    if (code === 'zh-CN') await check(page, 'workflow-agent-zh-CN');
    await sheet(page).getByRole('button', { name: messages.close, exact: true }).click();
    await button(page, messages.cliTitle).click();
    await button(page, messages.copyPrompt).click();
    expect(await copied()).toContain(messages.cliPrompt);
    expect(await sheet(page).evaluate(el => el.scrollWidth - el.clientWidth)).toBe(0);
    await sheet(page).getByRole('button', { name: messages.close, exact: true }).click();
    await expect(sheet(page)).toHaveCount(0);
  }
});

pagedCatalog('an agent registration appears on return to the Launcher without changing a person’s selections', async ({ page, firstPage }) => {
  expect(firstPage).toHaveLength(4);
  await page.goto(base);
  await expect(page.locator('#arm-agent-default')).toBeChecked();
  await button(page, 'Select all').click();
  await button(page, 'Clear all').click();
  await pick(page, '#model', 'GPT-6 Luna');
  const draft = { id: 'external-draft', displayName: 'External draft', paradigm: 'Plan first',
    color: '#AA2233', description: 'Work from a short plan.',
    prompts: { onboarding: 'Read the guide.', task: 'Write the plan.', rework: 'Revise the plan.' } };
  expect((await page.request.post(base + '/api/workflows', { data: draft })).status()).toBe(201);
  await page.evaluate(() => window.dispatchEvent(new Event('focus')));
  await button(page, 'Next page · Workflow arms').click();
  await expect(page.locator('#arm-external-draft')).toBeVisible();
  await expect(page.locator('#arm-external-draft')).not.toBeChecked();
  await button(page, 'Previous page · Workflow arms').click();
  await expect(page.locator('#arm-agent-default')).not.toBeChecked();
  await expect(page.locator('#model')).toContainText('GPT-6 Luna');
  expect((await page.request.delete(base + '/api/workflows/external-draft', { data: {} })).status()).toBe(200);
});

test('an expired shared link cannot silently display the latest run in any workspace', async ({ page }) => {
  for (const tab of ['live', 'forge', 'evidence']) {
    await page.goto(base + '/?tab=' + tab + '&run=missing-id');
    await expect(page.getByText('Run not found.', { exact: true })).toBeVisible();
    await expect(page.locator('.matrix, .reply-card, .metric-table')).toHaveCount(0);
  }
  await button(page, catalog.en.openLauncher).click();
  await expect(page.locator('#track')).toBeVisible();
  expect(new URL(page.url()).searchParams.has('run')).toBe(false);
});

test('catalog copies can be compared and hidden without replacing the original', async ({ page }) => {
  await page.goto(base);
  const original = page.locator('tr').filter({ has: page.locator('#arm-agent-default') });
  await original.getByRole('button').click();
  await button(page, 'Clone').click();
  await page.locator('#new-copy-id').fill('ui-baseline');
  await check(page, 'workflow-clone');
  await button(page, 'Save as custom').click();
  await expect(page.locator('#arm-ui-baseline')).not.toBeChecked();
  const copied = page.locator('tr').filter({ has: page.locator('#arm-ui-baseline') });
  await copied.getByRole('button').click();
  await button(page, 'Compatibility rules').click();
  await page.locator('#rule-languages').fill('Python');
  await button(page, 'Save changes').click();
  await expect(page.locator('#arm-ui-baseline')).toBeDisabled();
  await copied.getByRole('button', { name: /Inspect/ }).click();
  await expect(sheet(page)).toContainText('Unsupported language');
  await check(page, 'workflow-compatibility');
  await close(page);
  await page.goto(base);
  await original.getByRole('button').click();
  await button(page, 'Hide locally').click();
  await expect(page.locator('#arm-agent-default')).toHaveCount(0);
  await page.getByRole('button', { name: /Restore hidden items/ }).click();
  await expect(page.locator('#arm-agent-default')).toBeEnabled();
});

test('expanded workflow compatibility stays accessible and submits from the keyboard without native selects', async ({ page }) => {
  const t = catalog.en;
  await page.setViewportSize({ width: 320, height: 740 });
  await page.goto(base);
  await button(page, t.addWorkflow).click();
  await sheet(page).getByRole('tab', { name: t.manualDraft }).click();
  await button(page, t.compatibilityRules).click();
  await expect(page.locator('#language-match')).toBeVisible();
  await expect(page.locator('select')).toHaveCount(0);
  await pick(page, '#language-match', t.matchAll);
  await page.locator('#rule-languages').pressSequentially('Python, TypeScript');
  await page.locator('#wf-paradigm').press('Enter');
  await expect(page.locator('#wf-displayName')).toBeFocused();
  await expect(page.locator('#rule-languages')).toHaveValue('Python, TypeScript');
  await check(page);
});

test('a set draft keeps reordered tickets and compatibility fields across authoring tabs', async ({ page }) => {
  const t = catalog.en;
  await page.goto(base);
  await button(page, t.importSet).click();
  const tabs = sheet(page).getByRole('tab');
  await tabs.filter({ hasText: t.manualDraft }).click();
  await page.locator('#set-name').fill('Date ranges');
  await button(page, t.setMetadata).click();
  await page.locator('#set-languages').pressSequentially('TypeScript, C++');
  await page.locator('#task-title-0').fill('Duration');
  await button(page, t.addTask).click();
  await page.locator('#task-title-1').fill('Time zone');
  await button(page, t.moveTaskUp.replace('{n}', '2')).click();
  await tabs.filter({ hasText: t.agentDraft }).click();
  await expect(page.locator('#set-name')).not.toBeVisible();
  await check(page);
  await tabs.filter({ hasText: t.manualDraft }).click();
  await expect(page.locator('#set-name')).toHaveValue('Date ranges');
  await expect(page.locator('#set-languages')).toHaveValue('TypeScript, C++');
  await expect(page.locator('#task-title-0')).toHaveValue('Time zone');
  await page.keyboard.press('Escape');
  await expect(page.getByRole('alertdialog')).toBeVisible();
  await button(page, t['profileEditor.keep']).click();
  await expect(page.locator('#task-title-1')).toHaveValue('Duration');
  await check(page);
});

async function delayUpload(page: Page, payload: object) {
  await page.evaluate(slow => {
    const read = File.prototype.arrayBuffer;
    File.prototype.arrayBuffer = function() {
      if (this.name !== 'slow.json') return read.call(this);
      return new Promise(resolve => document.addEventListener('finish-upload', () => resolve(new TextEncoder().encode(slow).buffer), { once: true }));
    };
  }, JSON.stringify(payload));
  return () => page.evaluate(async () => {
    document.dispatchEvent(new Event('finish-upload'));
    await new Promise<void>(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve())));
  });
}

for (const editor of ['profile', 'model', 'harness']) {
  test(`a pending ${editor} upload never replaces subsequent manual edits`, async ({ page }) => {
    const t = catalog.en;
    await page.goto(base);
    if (editor === 'harness') {
      await page.locator('.harness-trigger').click();
      await button(page, t.harnessAdd).click();
      await sheet(page).getByRole('tab', { name: t.packageTab }).click();
    } else await button(page, editor === 'profile' ? t.addProfile : t.modelAdd).click();
    const field = sheet(page).locator('#profile-id, #model-json, #harness-import');
    const source = editor === 'profile' ? fs.readFileSync(path.join(root, 'profiles/strict-po.json'), 'utf8')
      : await field.getAttribute('placeholder');
    const release = await delayUpload(page, { ...JSON.parse(source ?? ''), id: 'from-file' });
    const upload = (name: string) => sheet(page).locator('input[type=file]').setInputFiles({
      name, mimeType: 'application/json', buffer: Buffer.from('{'),
    });
    await upload('slow.json');
    const edited = editor === 'profile' ? 'my-edits' : '{"id":"my-edits"}';
    await field.fill(edited);
    await release();
    await expect(field).toHaveValue(edited);
    await expect(field).toBeFocused();
    await upload('broken.json');
    await expect(sheet(page)).toContainText(t.invalidJson);
    await field.fill(edited.replace('my-edits', 'corrected'));
    await expect(sheet(page)).not.toContainText(t.invalidJson);
    await check(page);
  });
}

test('a slower upload cannot replace a newer profile or write into a reopened sheet', async ({ page }) => {
  const t = catalog.en;
  const profile = JSON.parse(fs.readFileSync(path.join(root, 'profiles/strict-po.json'), 'utf8'));
  await page.goto(base);
  const release = await delayUpload(page, { ...profile, id: 'older', name: 'Older' });
  const upload = (name: string) => sheet(page).locator('input[type=file]').setInputFiles({
    name, mimeType: 'application/json', buffer: Buffer.from(JSON.stringify({ ...profile, id: 'newer', name: 'Newer' })),
  });
  await button(page, t.addProfile).click();
  await upload('slow.json');
  await upload('latest.json');
  await expect(page.locator('#profile-id')).toHaveValue('newer');
  await release();
  await expect(page.locator('#profile-id')).toHaveValue('newer');
  await upload('slow.json');
  await page.keyboard.press('Escape');
  await button(page, t['profileEditor.discard']).click();
  await expect(sheet(page)).toHaveCount(0);
  await button(page, t.addProfile).click();
  await release();
  await expect(page.locator('#profile-id')).toHaveValue('');
  await check(page);
});

test('model registration retires an old error when the operator corrects a manual draft', async ({ page }) => {
  const t = catalog.en;
  await page.goto(base);
  await button(page, t.modelAdd).click();
  await sheet(page).getByRole('tab', { name: t.manualDraft }).click();
  const name = page.locator('#new-model-name');
  await page.locator('#new-model-id').fill('edited-model');
  await name.fill('First');
  await page.locator('#inputPer1M').fill('0.5');
  await page.locator('#cachedInputPer1M').fill('0');
  await page.locator('#outputPer1M').fill('1.25');
  const pending = Promise.withResolvers<void>();
  const requests: Record<string, unknown>[] = [];
  await page.route('**/api/models', async route => {
    if (route.request().method() !== 'POST') return route.fallback();
    requests.push(route.request().postDataJSON());
    if (requests.length === 1) {
      await pending.promise;
      return route.fulfill({ contentType: 'application/json', body: '{' });
    }
    return route.fallback();
  });
  const save = sheet(page).getByRole('button', { name: t.modelAdd, exact: true });
  try {
    await save.click();
    await expect(name).toBeDisabled();
    await expect(save).toBeDisabled();
  } finally { pending.resolve(); }
  await expect(sheet(page)).toContainText(t.modelInvalid);
  await name.fill('Corrected');
  await expect(sheet(page)).not.toContainText(t.modelInvalid);
  await expect(save).toBeEnabled();
  await save.click();
  await expect(page.locator('#model')).toHaveText('Corrected');
  expect(requests).toHaveLength(2);
  expect(requests[0]).toMatchObject({
    displayName: 'First', pricing: { inputPer1M: 0.5, cachedInputPer1M: 0, outputPer1M: 1.25 },
  });
  expect(requests[1]).toEqual({ ...requests[0], displayName: 'Corrected' });
  expect((await page.request.delete(base + '/api/models/edited-model', { data: {} })).ok()).toBeTruthy();
});

test('model import checks destinations and credential names before submitting', async ({ page }) => {
  const t = catalog.en;
  await page.goto(base);
  await button(page, t.modelAdd).click();
  const json = page.locator('#model-json');
  const submit = sheet(page).getByRole('button', { name: t.modelAdd, exact: true });
  const source = { id: 'sample', displayName: 'Sample', runner: 'http-adapter',
    endpoint: 'https://example.invalid/chat', apiKeyEnv: 'MODEL_API_KEY',
    paramsSchema: { type: 'object', properties: {} } };
  for (const patch of [
    { endpoint: 'http://example.invalid/chat' }, { endpoint: 'https://example.invalid/?unsafe' },
    { endpoint: 'https://example.invalid:0/chat' }, { apiKeyEnv: 'not a variable' },
  ]) {
    await json.fill(JSON.stringify({ ...source, ...patch }));
    await expect(submit).toBeDisabled();
  }
  for (const endpoint of [source.endpoint, 'http://127.0.0.1:65535/chat']) {
    await json.fill(JSON.stringify({ ...source, endpoint }));
    await expect(submit).toBeEnabled();
    await expect(sheet(page)).toContainText(new URL(endpoint).origin);
  }
  await check(page);
});

test('profile import uses the same default cap policy as the CLI', async ({ page }) => {
  const t = catalog.en;
  const profile = JSON.parse(fs.readFileSync(path.join(root, 'profiles/strict-po.json'), 'utf8'));
  delete profile.loopPolicy.onCap;
  profile.name = 'Queue reviewer';
  profile.id = 'queue-review';
  await page.goto(base);
  await button(page, t.addProfile).click();
  await sheet(page).locator('input[type=file]').setInputFiles({
    name: 'profile.json', mimeType: 'application/json', buffer: Buffer.from(JSON.stringify(profile)),
  });
  await expect(page.locator('#profile-name')).toHaveValue(profile.name);
  await expect(page.locator('#profile-onCap')).toHaveText(t['api.onCapWrap']);
  await expect(sheet(page)).not.toContainText(t.invalidJson);
  await check(page);
});

test('all catalog editors offer agent help and manual entry, and a new set is validated before saving', async ({ page }) => {
  const copied = await captureCopies(page);
  await page.goto(base);
  for (const [label, cmd] of [['Add model', 'model'], ['Add profile', 'profile'], ['Import evaluation set', 'set']]) {
    await button(page, label).click();
    const modal = sheet(page);
    await modal.getByRole('tab', { name: 'With an agent' }).click();
    await button(page, 'Copy prompt').click();
    expect(await copied()).toContain('./daytwobench ' + cmd + '-check');
    await modal.getByRole('tab', { name: 'Write manually' }).click();
    await check(page, 'manual-' + cmd);
    if (cmd === 'model') {
      await page.locator('#new-model-id').fill('catalog-local');
      await page.locator('#new-model-name').fill('Catalog local');
      await page.locator('#inputPer1M').fill('0.5');
      await expect(modal.getByRole('button', { name: 'Add model', exact: true })).toBeDisabled();
      await page.locator('#cachedInputPer1M').fill('0.1');
      await page.locator('#outputPer1M').fill('1');
      await modal.getByRole('button', { name: 'Add model', exact: true }).click();
      await expect(page.locator('#model')).toHaveText('Catalog local');
    } else if (cmd === 'set') {
      await page.locator('#set-name').fill('Date intervals');
      await page.locator('#set-id').fill('ui-days');
      await expect(page.locator('#set-version')).toHaveValue('0.1.0');
      await page.locator('#set-language').fill('JavaScript');
      await page.locator('#task-title-0').fill('Count days');
      await page.locator('#ticket-0').fill('Return the inclusive day count for two dates.');
      await button(page, 'Add task').click();
      await page.locator('#task-title-1').fill('Count months');
      await page.locator('#ticket-1').fill('Return the number of months.');
      await button(page, 'Move task 2 up').click();
      await expect(page.locator('#task-title-0')).toHaveValue('Count months');
      await button(page, 'Save changes').click();
      await expect(page.locator('#track')).toContainText('Date intervals');
      await button(page, 'Set details').click();
      await expect(modal).toContainText('verifyCommands only');
      await expect(modal).toContainText('ui-days@0.1.0');
      await close(page);
    } else await close(page);
    await expect(sheet(page)).toHaveCount(0);
  }
});

test('selects a harness, separates host detection from Docker readiness, and registers an agent model', async ({ page }) => {
  const t = catalog.en;
  await page.goto(base);
  await expect(page.locator('.harness-trigger')).toHaveText('Codex CLI');
  await page.locator('.harness-trigger').click();
  await expect(sheet(page)).toContainText(t.harnessHelp);
  await expect(page.locator('#runner-harness')).toBeEnabled();
  await page.locator('#runner-harness').click();
  await page.getByRole('option', { name: /Claude Code/ }).click();
  await expect(sheet(page)).toContainText('anthropic-messages');
  await expect(sheet(page)).toContainText('1.2.3');
  await expect(sheet(page)).toContainText(t.compat_harness_sandbox);
  await check(page, 'harness');
  await button(page, t.harnessUseDocker).click();
  await expect(sheet(page)).toContainText(t.harnessDockerHint);
  await close(page);
  await expect(page.locator('#sandbox')).toHaveText('Docker');
  await expect(button(page, t.runBenchmark)).toBeDisabled();
  await expect(page.getByText(t.harnessModelHint.replace('{protocol}', 'anthropic-messages'))).toBeVisible();
  await button(page, t.modelAdd).click();
  await page.getByRole('tab', { name: t.manualDraft }).click();
  await expect(page.locator('#new-model-runner')).toHaveText('harness');
  await expect(page.locator('#model-wire')).toHaveText('anthropic-messages');
  await page.locator('#new-model-id').fill('ui-messages-agent');
  await page.locator('#new-model-name').fill('Messages Agent');
  await page.locator('#new-model-url').fill('https://example.invalid/v1/messages');
  await page.locator('#new-model-key').fill('UI_FAKE_API_KEY');
  await expect(sheet(page)).toContainText('example.invalid');
  await check(page, 'harness-model');
  await sheet(page).getByRole('button', { name: t.modelAdd, exact: true }).click();
  await expect(sheet(page)).toHaveCount(0);
  await expect(page.locator('#model')).toHaveText('Messages Agent');
  await expect(page.getByText(new RegExp(t.compat_agent_only.slice(0, 15)))).toBeVisible();
  await page.locator('#model').click();
  await expect(page.getByRole('option', { name: 'GPT-6.3 Astra', exact: true })).toBeDisabled();
  await page.keyboard.press('Escape');
  await button(page, t.handoffSettings).click();
  await page.locator('#judgeModel').click();
  await expect(page.getByRole('option', { name: 'Messages Agent' })).toBeDisabled();
  await page.getByRole('option', { name: 'GPT-6 Luna', exact: true }).click();
  await close(page);
  await expect(page.getByText(new RegExp(t.compat_agent_only.slice(0, 15)))).toHaveCount(0);
  await expect(button(page, t.runBenchmark)).toBeDisabled();
  await page.setViewportSize({ width: 346, height: 756 });
  await check(page);
  expect((await page.request.delete(base + '/api/models/ui-messages-agent', { data: {} })).ok()).toBeTruthy();
});

test('offers agent-first harness authoring, JSON import and removal without changing historical runs', async ({ page }) => {
  const t = catalog.en;
  await page.goto(base);
  await page.locator('.harness-trigger').click();
  await button(page, t.harnessAdd).click();
  await expect(sheet(page)).toContainText('harness-template');
  await expect(sheet(page)).toContainText('harness-check');
  await expect(sheet(page)).toContainText('harness-register');
  await check(page, 'harness-agent');
  await page.getByRole('tab', { name: t.manualDraft }).click();
  const source = JSON.parse(await page.locator('#harness-source').inputValue());
  expect(source.protocol).toBe('openai-chat');
  await page.getByRole('tab', { name: t.packageTab }).click();
  await page.locator('input[type=file]').last().setInputFiles({ name: 'agent.json', mimeType: 'application/json',
    buffer: Buffer.from(JSON.stringify({ ...source, id: 'ui-agent', displayName: 'UI Agent', executable: 'agent-ui-fixture' })) });
  await expect(page.locator('#harness-import')).toHaveValue(/ui-agent/);
  await button(page, t.harnessRegister).click();
  await expect(page.locator('#runner-harness')).toContainText('UI Agent');
  await expect(sheet(page)).toContainText(t.harnessAbsent);
  await button(page, t.harnessReload).click();
  await page.setViewportSize({ width: 360, height: 788 });
  await check(page, 'harness-compact');
  await button(page, t.harnessRemove).click();
  await expect(page.getByRole('alertdialog')).toContainText(t.harnessKeep);
  const deletion = page.waitForRequest(r => r.method() === 'DELETE');
  const reviewed = (await (await page.request.get(base + '/api/harnesses')).json()).harnesses.find((h: { id: string }) => h.id === 'ui-agent');
  await page.getByRole('alertdialog').getByRole('button', { name: t.harnessRemove }).click();
  expect.soft((await deletion).postDataJSON()).toEqual({ expectedDigest: reviewed.digest });
  await expect(page.locator('#runner-harness')).toContainText('Codex CLI');
  await close(page);
  const all = await (await page.request.get(base + '/api/harnesses')).json();
  expect(all.harnesses.map((h: { id: string }) => h.id)).toEqual(['codex-cli', 'claude-code', 'opencode']);
  await expect(page.getByRole('tablist', { name: t.workspace }).getByRole('tab')).toHaveCount(3);
  const snapshot = await (await page.request.get(base + '/api/runs/' + id)).json();
  expect(snapshot.state.runId).toBe(id);
  expect(snapshot.state.harness).toBe('codex-cli');
  await check(page);
});

test('keeps harness discovery, incompatibility and authoring legible in every language on narrow dark screens', async ({ page }) => {
  test.setTimeout(75_000);
  await page.setViewportSize({ width: 320, height: 796 });
  await page.goto(base);
  await chooseTheme(page, 'dark');
  for (const locale of locales) {
    const t = catalog[locale];
    if (locale !== 'en') await pick(page, '.language-switch', languageNames[locale]);
    await page.locator('.harness-trigger').click();
    await expect(page.locator('#runner-harness')).toBeEnabled();
    if (locale === 'en') {
      await page.locator('#runner-harness').click();
      await page.getByRole('option', { name: /OpenCode/ }).click();
    }
    await expect(sheet(page)).toContainText(t.harnessProtocol);
    await expect(sheet(page)).toContainText(t.compat_harness_sandbox);
    await expect(sheet(page)).toContainText('openai-chat');
    expect(await sheet(page).evaluate(el => el.scrollWidth - el.clientWidth)).toBe(0);
    await check(page, locale === 'zh-CN' ? 'harness-dark-zh-CN' : undefined);
    await button(page, t.harnessAdd).click();
    await expect(sheet(page)).toContainText('harness-template');
    await page.getByRole('tab', { name: t.manualDraft }).click();
    await expect(sheet(page)).toContainText(t.harnessJsonHelp);
    expect(await sheet(page).evaluate(el => el.scrollWidth - el.clientWidth)).toBe(0);
    if (locale === 'de') {
      let registered = false;
      page.on('request', req => { if (req.method() === 'POST' && req.url().endsWith('/harnesses')) registered = true; });
      await page.locator('#harness-source').fill('{');
      await button(page, t.harnessRegister).click();
      await expect(sheet(page).getByRole('alert')).toHaveText(t.harnessInvalid);
      expect(registered).toBe(false);
      await check(page);
    }
    await sheet(page).getByRole('button', { name: t.close, exact: true }).click();
    await expect(sheet(page)).toHaveCount(0);
    await expect(page.locator('.harness-trigger')).toBeFocused();
    await expect(button(page, t.runBenchmark)).toBeDisabled();
  }
});

for (const harness of ['opencode', 'codex-cli']) test('recovers a skipped Collaborative Comprehension test with a frozen auxiliary judge without reconfiguring the agent: ' + harness, async ({ page }) => {
  await page.route('**/api/runs/' + id, async route => {
    const data = await (await route.fetch()).json();
    Object.assign(data.state, { status: 'completed', hasVerdict: true, harness, harnessVersion: '1.2.3', isolationMode: 'docker',
      optionalChecks: { rework: 'completed', handoffQa: 'skipped' } });
    data.canCancel = false;
    Object.assign(data.state.config, { isolationMode: 'docker', model: 'fixture-agent', judgeModel: 'fixture-agent', harness });
    data.state.profile = { ...data.state.profile, owner: { model: 'pinned-owner' }, router: { model: 'pinned-router' } };
    data.state.modelPins = Object.fromEntries(['fixture-agent', 'pinned-owner', 'pinned-router'].map(key => [key, 'a'.repeat(64)]));
    for (const arm of Object.values<any>(data.state.arms)) arm.status = 'completed';
    await route.fulfill({ json: data });
  });
  let payload: unknown;
  await page.route('**/api/runs/' + id + '/grade', async route => {
    payload = route.request().postDataJSON();
    await route.fulfill({ json: {} });
  });
  await page.goto(base + '/?tab=live&run=' + id);
  await button(page, 'Regrade').click();
  await expect(page.locator('#saved-judge')).toHaveCount(0);
  await page.locator('#runHandoffQa').click();
  await expect(page.locator('#saved-judge')).toHaveText(harness === 'codex-cli' ? 'fixture-agent' : 'pinned-owner');
  await pick(page, '#saved-judge', 'pinned-router');
  await check(page);
  await button(page, 'Start grading').click();
  await expect.poll(() => payload).toEqual({ runRework: false, runHandoffQa: true, judgeModel: 'pinned-router' });
});

test('structured gate and Docker diagnostics localize independently of English response text', async ({ page }) => {
  const image = 'workbench:fixture', trackLabel = 'ledger-fixture@0.1.0';
  let daemon = false;
  await page.route('**/api/docker/health', route => route.fulfill({ json: {
    available: false, code: daemon ? 'docker_daemon' : 'docker_image', params: { image },
    reason: daemon ? 'Build the compatible local unrelated image with codex before starting a Docker turn.' : 'Offline',
  } }));
  await page.route('**/api/tracks/*/gate', route => route.fulfill({ json: {
    trackId: 'ledger-fixture', trackVersion: '0.1.0', status: 'BLOCKED', llmAuditRan: false,
    checks: [
      { id: 'schema', status: 'PASS', name: 'Other', nameCode: 'api.schema', details: 'Other',
        code: 'gateTasks', params: { trackLabel, count: 3 } },
      { id: 'blind-leak', status: 'FAIL', name: 'Other', nameCode: 'api.leak', details: 'Other',
        code: 'leakHits', params: { count: 2 } },
    ],
    findings: [
      { category: 'schema', location: 'exam.json', code: 'duplicateTask', params: { id: 'task-03' },
        message: 'Other', fixCode: 'gate.fixManifest', suggestedFix: 'Other' },
      { category: 'semantic', location: 'task-03', code: 'evidence', message: 'Duplicate task ID: task-99',
        fixCode: 'evidence', suggestedFix: 'Review the ticket.' },
    ],
  } }));
  await page.goto(base);
  for (const locale of locales) {
    const m = catalog[locale];
    if (locale !== 'en') await pick(page, '.language-switch', languageNames[locale]);
    await button(page, m.preflightMenu).click();
    await page.getByRole('menuitem', { name: m.staticPreflight }).click();
    await expect(sheet(page)).toContainText(m['api.schema']);
    await expect(sheet(page)).toContainText(m.gateTasks.replace('{trackLabel}', trackLabel).replace('{count}', '3'));
    await expect(sheet(page)).toContainText(m.leakHits.replace('{count}', '2'));
    await expect(sheet(page)).toContainText(m.duplicateTask.replace('{id}', 'task-03'));
    await expect(sheet(page)).toContainText(m['gate.fixManifest']);
    await expect(sheet(page)).toContainText('Duplicate task ID: task-99 Review the ticket.');
    await page.keyboard.press('Escape');
  }
  await pick(page, '#sandbox', catalog['zh-CN'].docker);
  for (const locale of locales) {
    const m = catalog[locale];
    await pick(page, '.language-switch', languageNames[locale]);
    await expect(page.getByText(m.dockerMissing.replace('{image}', image), { exact: true })).toBeVisible();
  }
  daemon = true;
  await button(page, catalog['zh-CN'].retry).click();
  await expect(page.getByText(catalog['zh-CN'].dockerOffline, { exact: true })).toBeVisible();
  await expect(page.locator('main')).not.toContainText('unrelated');
});

test('appends a task to the last of two equally named epochs', async ({ page }) => {
  const t = catalog.en;
  const { tracks } = await (await page.request.get(base + '/api/tracks')).json();
  const track = { ...tracks[0], custom: true };
  await page.route(base + '/api/tracks', route => route.fulfill({ json: { tracks: [track] } }));
  const target = base + '/api/tracks/' + track.trackId;
  await page.route(target + '/draft', route => route.fulfill({ json: { ...track, tasks: ['first', 'second'].map((epochId, i) =>
    ({ id: 'task-0' + (i + 1), title: epochId, ticket: 'Task description', epoch: 'Phase', epochId })) } }));
  let saved: any;
  await page.route(target, route => { saved = route.request().postDataJSON(); return route.fulfill({ json: { track } }); });
  await page.goto(base);
  await button(page, t.editSequence).click();
  await button(page, t.addTask).click();
  await page.locator('#task-title-2').fill('Another task');
  await page.locator('#ticket-2').fill('New ticket');
  await button(page, 'Save changes').click();
  await expect(sheet(page)).toHaveCount(0);
  expect(saved.tasks[2]).toMatchObject({ epoch: 'Phase', epochId: 'second' });
});

for (const late of [false, true]) test('invalidates a preflight after a digest refresh' + (late ? ' with a late response' : ''), async ({ page }) => {
  const t = catalog.en;
  const { tracks } = await (await page.request.get(base + '/api/tracks')).json();
  const track = { ...tracks[0], trackDigest: 'a'.repeat(64) };
  await page.route(base + '/api/tracks', route => route.fulfill({ json: { tracks: [track] } }));
  const gate = { trackId: track.trackId, trackVersion: track.trackVersion, trackDigest: track.trackDigest,
    status: 'PASS', llmAuditRan: false, checks: [], findings: [] };
  let release!: () => void;
  const wait = new Promise<void>(resolve => { release = resolve; });
  await page.route('**/api/tracks/*/gate', async route => { if (late) await wait; await route.fulfill({ json: gate }); });
  await page.goto(base);
  const started = page.waitForRequest(req => req.url().endsWith('/gate'));
  await button(page, t.preflight).click();
  await started;
  if (!late) { await expect(sheet(page)).toBeVisible(); await page.keyboard.press('Escape'); }
  track.trackDigest = 'b'.repeat(64);
  track.displayName = 'Refreshed ledger';
  await page.evaluate(() => window.dispatchEvent(new Event('focus')));
  await expect(page.locator('#track')).toContainText('Refreshed ledger');
  release();
  await expect(button(page, t.preflight)).toBeEnabled();
  await expect(sheet(page)).toHaveCount(0);
  await expect(page.locator('.launch-actions')).not.toContainText(t.gateDetails);
});

test('P2 review tells authors when a draft exceeds the request limit', async ({ page }) => {
  const t = catalog.en;
  await page.route(base + '/api/tracks', route => route.request().method() === 'POST' ?
    route.fulfill({ status: 413, json: { code: 'error.body' } }) : route.continue());
  await page.goto(base);
  await button(page, t.importSet).click();
  await sheet(page).getByRole('tab').filter({ hasText: t.manualDraft }).click();
  for (const [id, value] of [['set-name', 'Days'], ['set-id', 'days'], ['set-language', 'TypeScript'],
    ['task-title-0', 'Count'], ['ticket-0', 'Count days']]) await page.locator('#' + id).fill(value);
  await button(page, 'Save changes').click();
  await expect(sheet(page).getByRole('alert')).toContainText(t.fileTooLarge);
  expect(errors.get(page)?.shift()).toBe('Failed to load resource: the server responded with a status of 413 (Payload Too Large)');
  await expect(page.locator('#ticket-0')).toHaveValue('Count days');
});

async function openExistingTrack(page: Page, count: number, firstId = 1, tags?: string[], fixedTaskIds = false, referenced = false) {
  const { tracks } = await (await page.request.get(base + '/api/tracks')).json();
  const track = { ...tracks[0], custom: true };
  await page.route(base + '/api/tracks', route => route.fulfill({ json: { tracks: [track] } }));
  await page.route(base + '/api/tracks/' + track.trackId + '/draft', route => route.fulfill({ json: { ...track,
    fixedTaskIds, referenced, digest: 'a'.repeat(64), verifyCommands: ['echo ok'],
    tasks: Array.from({ length: count }, (_, i) => ({ id: 'task-' + String(i + firstId).padStart(2, '0'),
      title: 'Ticket ' + i, ticket: 'Description', tags })) } }));
  await page.goto(base);
  await button(page, catalog.en.editSequence).click();
  await expect(page.locator('#set-name')).toBeVisible();
  return track;
}

test('reserves deleted task IDs until the edited set is saved', async ({ page }) => {
  const t = catalog.en;
  await openExistingTrack(page, 99);
  await button(page, t.removeTask.replace('{n}', '1')).click();
  await expect(page.locator('.ticket-card')).toHaveCount(98);
  await expect(button(page, t.addTask)).toBeDisabled();
  await expect(sheet(page)).toContainText(/save changes before adding/i);
});

test('guards both navigation and dismissal of dirty existing sets', async ({ page }) => {
  await openExistingTrack(page, 2);
  const guarded = () => page.evaluate(() => !window.dispatchEvent(new Event('beforeunload', { cancelable: true })));
  expect(await guarded()).toBe(false);
  await page.locator('#set-name').fill('Edited title');
  expect.soft(await guarded()).toBe(true);
  await page.keyboard.press('Escape');
  const confirm = page.getByRole('alertdialog');
  await expect(confirm).toBeVisible();
  const keep = button(page, catalog.en['profileEditor.keep']);
  await expect(keep).toBeFocused();
  // Wait for the nested layer to become interactive before sending it Escape.
  await keep.click({ trial: true });
  await page.keyboard.press('Escape');
  await expect(confirm).toHaveCount(0);
  await expect(page.locator('#set-name')).toBeFocused();
  await expect(page.locator('#set-name')).toHaveValue('Edited title');
  await page.keyboard.press('Escape');
  await expect(confirm).toBeVisible();
  await button(page, catalog.en['profileEditor.discard']).click();
  await expect(sheet(page)).toHaveCount(0);
  expect(await guarded()).toBe(false);
});

test('keeps a dirty ticket and original digest across catalog version refreshes', async ({ page }) => {
  const track = await openExistingTrack(page, 2);
  await page.locator('#ticket-0').fill('Unsaved request');
  track.trackVersion = '9.0.0';
  track.displayName = 'Changed catalog entry';
  track.trackDigest = 'b'.repeat(64);
  await page.evaluate(() => window.dispatchEvent(new Event('focus')));
  await expect(page.locator('#track')).toContainText(track.displayName);
  await expect(page.locator('#ticket-0')).toHaveValue('Unsaved request');
  await page.route(base + '/api/tracks/' + track.trackId, route => route.fulfill({ json: { track } }));
  const saving = page.waitForRequest(r => r.method() === 'PUT');
  await button(page, 'Save changes').click();
  expect((await saving).postDataJSON().digest).toBe('a'.repeat(64));
});

test('locks every ticket control while a draft save is pending', async ({ page }) => {
  const track = await openExistingTrack(page, 2);
  await page.locator('#set-name').fill('Updated set name');
  let release!: () => void;
  const pending = new Promise<void>(resolve => { release = resolve; });
  await page.route(base + '/api/tracks/' + track.trackId, async route => {
    await pending;
    await route.fulfill({ json: { track } });
  });
  const saving = page.waitForRequest(r => r.method() === 'PUT');
  await button(page, 'Save changes').click();
  await saving;
  try {
    await expect(sheet(page).locator('.sheet-fields :is(button,input,textarea):enabled')).toHaveCount(0);
  } finally { release(); }
  await expect(sheet(page)).toHaveCount(0);
});

test('caps the draft at 99 tasks even when task-99 is unused', async ({ page }) => {
  await openExistingTrack(page, 99, 0);
  await expect(page.locator('.ticket-card')).toHaveCount(99);
  await expect(button(page, catalog.en.addTask)).toBeDisabled();
});

for (const mode of ['create', 'edit', 'refresh']) {
  test('protects the workflow draft during ' + mode, async ({ page }) => {
    const create = mode === 'create';
    const endpoint = base + '/api/workflows';
    const record = endpoint + '/example';
    const example = path.join(root, 'workflows/example');
    if (!create) expect((await page.request.post(endpoint + '/import', { data: { path: example } })).status()).toBe(201);
    let release!: () => void;
    const pending = new Promise<void>(resolve => { release = resolve; });
    try {
      await page.goto(base);
      if (create) {
        await button(page, 'Add workflow').click();
        await sheet(page).getByRole('tab', { name: 'Write manually' }).click();
        await page.locator('#wf-displayName').fill('Pending workflow');
        await page.locator('#wf-paradigm').fill('Plan and verify');
        await page.locator('#wf-description').fill('Write down each decision.');
        await page.locator('#wf-onboarding').fill('Read existing guides.');
        await page.locator('#wf-task').fill('Record the plan for {{taskId}}.');
        await page.locator('#wf-rework').fill('Recheck the plan for {{taskId}}.');
      } else {
        await button(page, 'Inspect Review notes').click();
        await page.locator('#wf-displayName').fill('Unsaved changes');
      }
      const previous = JSON.parse(fs.readFileSync(path.join(example, 'workflow.json'), 'utf8'));
      if (mode === 'refresh') {
        const { displayName, paradigm, description, prompts, color } = previous;
        expect((await page.request.put(record, { data: { displayName, paradigm, description: description + ' Updated.', prompts, color } })).ok()).toBe(true);
        const refreshed = page.waitForResponse(r => r.url().includes('/api/adapters') && r.request().method() === 'GET');
        await page.evaluate(() => window.dispatchEvent(new Event('focus')));
        await refreshed;
        await expect(page.locator('#wf-displayName')).toHaveValue('Unsaved changes');
        await expect(sheet(page).getByRole('alert')).toHaveText(catalog.en.workflowChanged);
        await expect(button(page, 'Save changes')).toBeDisabled();
        await expect(button(page, catalog.en.workflowRemove)).toBeDisabled();
        return;
      }
      await page.route(create ? endpoint : record, async route => {
        if (route.request().method() === 'GET') return route.continue();
        await pending;
        await route.fulfill({ json: { workflow: previous } });
      });
      const sending = page.waitForRequest(r => r.method() === (create ? 'POST' : 'PUT') && r.url().startsWith(endpoint));
      await button(page, create ? 'Create workflow' : 'Save changes').click();
      const body = (await sending).postDataJSON();
      if (mode === 'edit') expect(body.expectedPin).toBe(previous.pin);
      else await expect(sheet(page).locator('.sheet-fields :is(input,textarea,button):enabled')).toHaveCount(0);
    } finally {
      release();
      if (!create) await page.request.delete(record, { data: {} });
    }
  });
}

test('a hidden router stays available to the profile but not the model picker', async ({ page }) => {
  const data = { kind: 'model', id: 'gpt-6-luna' };
  expect((await page.request.post(base + '/api/catalog/hide', { data })).ok()).toBe(true);
  try {
    await page.goto(base);
    await expect(button(page, 'Start benchmark')).toBeEnabled();
    await page.locator('#model').click();
    await expect(page.getByRole('option', { name: 'GPT-6 Luna' })).toHaveCount(0);
  } finally { await page.request.post(base + '/api/catalog/restore', { data }); }
});

test('edits a profile with a hidden bound router without offering it for selection', async ({ page }) => {
  const preset = JSON.parse(fs.readFileSync(path.join(root, 'profiles/strict-po.json'), 'utf8'));
  const data = { kind: 'model', id: preset.router.model };
  const custom = { ...preset, id: 'bound-router', name: 'Bound router' };
  expect((await page.request.post(base + '/api/profiles', { data: custom })).ok()).toBe(true);
  try {
    expect((await page.request.post(base + '/api/catalog/hide', { data })).ok()).toBe(true);
    await page.goto(base);
    await pick(page, '#profileId', custom.name);
    await button(page, 'Configure virtual PO').click();
    const current = page.locator('#profile-routerModel');
    await expect(current).toHaveText('GPT-6 Luna');
    await current.click();
    await expect(page.getByRole('option', { name: 'GPT-6 Luna' })).toHaveCount(0);
    await page.keyboard.press('Escape');
    await page.locator('#profile-name').fill('Retained router');
    await button(page, 'Save changes').click();
    await expect(page.locator('#profileId')).toHaveText('Retained router');
    const saved = (await (await page.request.get(base + '/api/profiles')).json()).profiles;
    expect(saved.find((p: { id: string }) => p.id === custom.id).router.model).toBe(data.id);
    await button(page, catalog.en.addProfile).click();
    await sheet(page).getByRole('tab', { name: 'Write manually' }).click();
    await current.click();
    await expect(page.getByRole('option', { name: 'GPT-6 Luna' })).toHaveCount(0);
  } finally {
    await page.request.post(base + '/api/catalog/restore', { data });
    await page.request.delete(base + '/api/profiles/' + custom.id, { data: {} });
  }
});

test('round-trips task tags with quoted commas when editing another tag', async ({ page }) => {
  const tags = ['API, v2', 'billing'];
  const track = await openExistingTrack(page, 2, 1, tags);
  const name = page.locator('#tags-0');
  await expect(name).toHaveValue('"API, v2", billing');
  let saved: any;
  await page.route(base + '/api/tracks/' + track.trackId, route => {
    saved = route.request().postDataJSON();
    return route.fulfill({ json: { track } });
  });
  await name.fill('"API, v2", invoicing');
  await page.locator('#task-title-1').fill('Rename only');
  await button(page, 'Save changes').click();
  await expect(sheet(page)).toHaveCount(0);
  expect(saved.tasks[0].tags).toEqual(['API, v2', 'invoicing']);
  expect(saved.tasks[1].tags).toEqual(tags);
});

test('keeps surrounding spaces and blank task tags when editing a neighbor', async ({ page }) => {
  const tags = ['API, v2', '  DB  ', '   ', 'billing'];
  const track = await openExistingTrack(page, 2, 1, tags);
  const input = page.locator('#tags-0');
  await expect(input).toHaveValue('"API, v2", "  DB  ", "   ", billing');
  let saved: any;
  await page.route(base + '/api/tracks/' + track.trackId, route => {
    saved = route.request().postDataJSON();
    return route.fulfill({ json: { track } });
  });
  await input.fill('"API, v2", "  DB  ", "   ", invoicing');
  await button(page, 'Save changes').click();
  await expect(sheet(page)).toHaveCount(0);
  expect(saved.tasks[0].tags).toEqual(['API, v2', '  DB  ', '   ', 'invoicing']);
  expect(saved.tasks[1].tags).toEqual(tags);
});

test('rejects unsupported auxiliary bindings in imported profiles before saving', async ({ page }) => {
  const preset = JSON.parse(fs.readFileSync(path.join(root, 'profiles/busy-founder.json'), 'utf8'));
  const profile = { ...preset, id: 'check-roles', name: 'Check roles',
    router: { ...preset.router, model: 'offline-router' }, owner: { ...preset.owner, model: 'no-efforts' } };
  await page.route('**/api/models', async route => {
    const json = await (await route.fetch()).json();
    for (const [id, runner] of [['offline-router', 'harness'], ['no-efforts', 'codex-cli']]) {
      json.models.push({ ...json.models[0], id, runner, displayName: id, paramsSchema: { type: 'object', properties: {} } });
    }
    await route.fulfill({ json });
  });
  let posted = false;
  await page.route('**/api/profiles', route => {
    if (route.request().method() !== 'POST') return route.continue();
    posted = true;
    return route.fulfill({ json: { profile } });
  });
  await page.goto(base);
  await button(page, 'Add profile').click();
  await sheet(page).locator('input[type=file]').setInputFiles({
    name: 'profile.json', mimeType: 'application/json', buffer: Buffer.from(JSON.stringify(profile)),
  });
  await expect(page.locator('#profile-id')).toHaveValue(profile.id);
  await button(page, 'Create profile').click();
  await expect(page.locator('#profile-routerModel-error, #profile-ownerModel-error')).toHaveCount(2, { timeout: 2000 });
  for (const id of ['profile-routerModel', 'profile-ownerModel']) {
    await expect(page.locator('#' + id)).toHaveAttribute('aria-invalid', 'true');
    await expect(page.locator('#' + id)).toHaveAttribute('aria-describedby', id + '-error');
  }
  await expect(page.locator('#profile-routerModel')).toBeFocused();
  expect(posted).toBe(false);
});

test('rejects invalid UTF-8 inside an otherwise valid profile upload', async ({ page }) => {
  const preset = JSON.parse(fs.readFileSync(path.join(root, 'profiles/busy-founder.json'), 'utf8'));
  await page.goto(base);
  await button(page, 'Add profile').click();
  const buffer = Buffer.from(JSON.stringify({ ...preset, id: 'demo-po', name: 'Broken byte' }));
  buffer[buffer.indexOf('Broken byte')] = 255;
  await sheet(page).locator('input[type=file]').setInputFiles({ name: 'demo.json', mimeType: 'application/json', buffer });
  await expect(sheet(page)).toContainText('Choose a valid JSON object');
  await expect(page.locator('#profile-id')).not.toHaveValue('demo-po');
});

async function focusRefresh(page: Page, path: string) {
  const refreshed = page.waitForResponse(r => r.url().includes('/api/' + path) && r.request().method() === 'GET');
  await page.evaluate(() => window.dispatchEvent(new Event('focus')));
  await refreshed;
}

for (const dirty of [false, true]) test('reviewed profile refresh with local changes ' + dirty, async ({ page }) => {
  const data = await (await page.request.get(base + '/api/profiles')).json();
  const profile = { ...data.profiles[0], id: 'revision-po', name: 'Reviewed role' };
  const digests = { [profile.id]: 'a'.repeat(64) };
  await page.route(base + '/api/profiles', route => route.fulfill({ json: { ...data,
    profiles: [profile, ...data.profiles], profileDigests: digests } }));
  await page.goto(base);
  await pick(page, '#profileId', profile.name);
  await button(page, 'Configure virtual PO').click();
  const name = page.locator('#profile-name');
  await expect(name).toHaveValue(profile.name);
  if (dirty) await name.fill('Local role');
  profile.name = 'External role';
  digests[profile.id] = 'b'.repeat(64);
  await focusRefresh(page, 'profiles');
  await expect(page.locator('#profileId')).toContainText(profile.name);
  await expect(name).toHaveValue(dirty ? 'Local role' : profile.name);
  const save = button(page, 'Save changes');
  if (!dirty) { await expect(save).toBeDisabled(); return; }
  const url = base + '/api/profiles/' + profile.id;
  await page.route(url, route => route.fulfill({ json: { profile } }));
  const saving = page.waitForRequest(url);
  await save.click();
  expect((await saving).postDataJSON().expectedDigest).toBe('a'.repeat(64));
});

test('deletes the reviewed set revision after a catalog refresh', async ({ page }) => {
  const track = await openExistingTrack(page, 2);
  await button(page, catalog.en.removeSet).click();
  track.trackDigest = 'b'.repeat(64);
  await focusRefresh(page, 'tracks');
  const url = base + '/api/tracks/' + track.trackId;
  await page.route(url, route => route.fulfill({ json: { ok: true } }));
  const request = page.waitForRequest(url);
  await button(page, catalog.en.removeSet).click();
  expect((await request).postDataJSON()).toEqual({ expectedDigest: 'a'.repeat(64), expectedSeedIdentity: track.seedIdentity });
});

for (const shrink of [true, false]) test('retains a reviewed workflow across page changes ' + shrink, async ({ page }) => {
  const { adapters } = await (await page.request.get(base + '/api/adapters')).json();
  const workflow = JSON.parse(fs.readFileSync(path.join(root, 'workflows/example/workflow.json'), 'utf8'));
  const current = { ...adapters[0], id: workflow.id, displayName: workflow.displayName, origin: 'custom', workflow };
  const original = workflow.pin;
  const pageOne = Array.from({ length: 5 }, (_, i) => ({ ...adapters[0], id: 'item-' + i, displayName: 'Item ' + i }));
  let rows = [...pageOne, current];
  await page.route('**/api/adapters', route => route.fulfill({ json: { adapters: rows } }));
  await page.goto(base);
  await button(page, 'Next page · Workflow arms').click();
  await button(page, 'Inspect Review notes').click();
  if (shrink) await page.locator('#wf-displayName').fill('Draft survives');
  else await button(page, 'Delete workflow').click();
  workflow.pin = 'b'.repeat(64);
  if (shrink) rows = [current];
  await focusRefresh(page, 'adapters');
  if (shrink) {
    await expect(page.locator('.workflow-panel tbody tr')).toHaveCount(1);
    await expect(page.locator('#wf-displayName')).toHaveValue('Draft survives');
    return;
  }
  const url = base + '/api/workflows/' + workflow.id;
  await page.route(url, route => route.fulfill({ json: { ok: true } }));
  const request = page.waitForRequest(url);
  await button(page, 'Delete workflow').click();
  expect((await request).postDataJSON()).toEqual({ expectedPin: original });
});

test('focuses a usable error summary when all profile model choices are disabled', async ({ page }) => {
  const preset = JSON.parse(fs.readFileSync(path.join(root, 'profiles/busy-founder.json'), 'utf8'));
  await page.route(base + '/api/models', route => route.fulfill({ json: { models: [], cliAvailable: false } }));
  await page.goto(base);
  await button(page, 'Add profile').click();
  await sheet(page).locator('input[type=file]').setInputFiles({
    name: 'profile.json', mimeType: 'application/json', buffer: Buffer.from(JSON.stringify({ ...preset, id: 'demo-po' })),
  });
  await expect(page.locator('#profile-routerModel')).toBeDisabled();
  await button(page, 'Create profile').click();
  await expect(sheet(page).locator('[role=alert][tabindex="-1"]')).toBeFocused();
  await expect(sheet(page).locator('[role=alert][tabindex="-1"]')).toContainText(/register.*model/i);
});

test('keeps the reviewed set draft when restoring an earlier catalog entry', async ({ page }) => {
  const track = await openExistingTrack(page, 2);
  await page.locator('#set-name').fill('Unsaved name');
  await page.route(base + '/api/tracks', route => route.fulfill({ json: { tracks: [
    { ...track, trackId: 'a-restored', custom: false }, track,
  ] } }));
  const refreshed = page.waitForResponse(base + '/api/tracks');
  await page.evaluate(() => window.dispatchEvent(new Event('focus')));
  await (await refreshed).finished();
  await page.evaluate(() => new Promise<void>(done => requestAnimationFrame(() => requestAnimationFrame(() => done()))));
  await expect(page.locator('#set-name')).toHaveValue('Unsaved name');
  await expect(page.locator('#set-id')).toHaveValue(track.trackId);
});

test('requires real draft edits and keeps them on a stale set conflict', async ({ page }) => {
  const track = await openExistingTrack(page, 2);
  const save = button(page, 'Save changes');
  await expect.soft(save).toBeDisabled({ timeout: 800 });
  await page.locator('#set-name').fill('Local revision');
  await page.route(base + '/api/tracks/' + track.trackId, route =>
    route.fulfill({ status: 409, json: { code: 'set_changed' } }));
  await save.click();
  await expect(sheet(page).getByRole('alert')).toContainText(/reload/i);
  await expect(page.locator('#set-name')).toHaveValue('Local revision');
  expect(errors.get(page)?.shift()).toContain('409');
});

test('submits the reviewed profile digest on deletion', async ({ page }) => {
  const preset = JSON.parse(fs.readFileSync(path.join(root, 'profiles/strict-po.json'), 'utf8'));
  const custom = { ...preset, id: 'delete-reviewed', name: 'Reviewed profile' };
  const url = base + '/api/profiles/' + custom.id;
  expect((await page.request.post(base + '/api/profiles', { data: custom })).ok()).toBe(true);
  try {
    const data = await (await page.request.get(base + '/api/profiles')).json();
    await page.goto(base);
    await pick(page, '#profileId', custom.name);
    await button(page, 'Configure virtual PO').click();
    await button(page, 'Delete profile').click();
    const request = page.waitForRequest(r => r.url() === url && r.method() === 'DELETE');
    await page.getByRole('alertdialog').getByRole('button', { name: 'Delete profile' }).click();
    expect((await request).postDataJSON()).toEqual({ expectedDigest: data.profileDigests[custom.id] });
  } finally { await page.request.delete(url, { data: {} }); }
});

test('protects scripted task IDs in the editor without locking content', async ({ page }) => {
  await openExistingTrack(page, 2, 1, undefined, true);
  await expect(button(page, catalog.en.addTask)).toBeDisabled({ timeout: 1000 });
  await expect(button(page, catalog.en.removeTask.replace('{n}', '1'))).toBeDisabled();
  await expect(sheet(page)).toContainText(/task IDs/i);
  await expect(page.locator('#task-title-0')).toBeEditable();
});

test('allows managing an incompatible custom set while keeping launch disabled', async ({ page }) => {
  const { tracks } = await (await page.request.get(base + '/api/tracks')).json();
  const custom = { ...tracks[0], trackId: 'custom-blocked', displayName: 'Needs repair', i18n: undefined, custom: true,
    requirements: { sandboxes: ['docker'] }, hostIssues: [{ code: 'host_tool', detail: 'missing-tool' }] };
  await page.route(base + '/api/tracks', route => route.fulfill({ json: { tracks: [tracks[0], custom] } }));
  await page.route(base + '/api/tracks/custom-blocked/draft', route => route.fulfill({ json: {
    ...custom, verifyCommands: ['echo ok'], tasks: [{ id: 'task-01', title: 'Task', ticket: 'Description' }],
  } }));
  await page.goto(base);
  await page.locator('#track').click();
  const option = page.getByRole('option', { name: /Needs repair/ });
  await expect(option).toBeEnabled({ timeout: 1200 });
  await option.click();
  await expect(button(page, 'Start benchmark')).toBeDisabled();
  await button(page, catalog.en.editSequence).click();
  await expect(page.locator('#set-id')).toHaveValue('custom-blocked');
});

test('keeps launch disabled while the requested set is absent', async ({ page }) => {
  const { tracks } = await (await page.request.get(base + '/api/tracks')).json();
  await page.goto(base + '/?tab=launcher&track=awaiting-import');
  await expect(page.locator('#model')).toBeEnabled();
  await expect(button(page, catalog.en.runBenchmark)).toBeDisabled();
  await page.locator('#track').click();
  await page.getByRole('option').first().click();
  await expect(button(page, catalog.en.runBenchmark)).toBeEnabled();
  expect(new URL(page.url()).searchParams.get('track')).toBe(tracks[0].trackId);
});

test('sends the reviewed profile, model, harness and workflow pins on a single run', async ({ page }) => {
  let body: any;
  await page.route(base + '/api/runs', async route => {
    if (route.request().method() !== 'POST') return route.continue();
    body = route.request().postDataJSON();
    await route.fulfill({ json: { runId: id } });
  });
  await page.goto(base);
  await button(page, catalog.en.runBenchmark).click();
  await expect.poll(() => !!body).toBe(true);
  const digest = /^[0-9a-f]{64}$/;
  expect(body.expectedRevisions).toMatchObject({ seedIdentity: expect.stringMatching(digest), profileDigest: expect.stringMatching(digest),
    harnessDigest: expect.stringMatching(digest), modelPins: { [body.model]: expect.stringMatching(digest) }, workflowPins: {} });
});

test('requires explicit confirmation in the referenced set editor', async ({ page }) => {
  const track = await openExistingTrack(page, 2, 1, [], false, true);
  await page.locator('#set-name').fill('New title');
  const save = button(page, 'Save changes');
  await expect(save).toBeDisabled();
  await sheet(page).getByRole('checkbox', { name: /overwrite/i }).click();
  let confirmed = false;
  await page.route(base + '/api/tracks/' + track.trackId, async route => {
    confirmed = route.request().postDataJSON().allowOverwriteReferenced;
    await route.fulfill({ json: { track } });
  });
  await save.click();
  await expect.poll(() => confirmed).toBe(true);
});

for (const mode of ['missing', 'failed', 'stale']) test('disables both AI review actions when the profile is ' + mode, async ({ page }) => {
  const requests: boolean[] = [];
  const { tracks } = await (await page.request.get(base + '/api/tracks')).json();
  const { trackDigest } = tracks.find((track: { trackId: string }) => track.trackId === 'ledger-fixture');
  if (mode === 'stale') {
    await page.goto(base);
    await expect(button(page, 'Configure virtual PO')).toBeVisible();
  }
  await page.route(base + '/api/profiles', route => mode !== 'missing' ? route.fulfill({ contentType: 'application/json', body: '{' }) :
    route.fulfill({ json: { profiles: [], builtInIds: [], profileDigests: {} } }));
  await page.route('**/api/tracks/*/gate', async route => {
    requests.push(route.request().postDataJSON().staticOnly);
    await route.fulfill({ json: { trackDigest, trackId: 'ledger-fixture', trackVersion: '0.1.0',
      checks: [], findings: [], status: 'PASS', llmAuditRan: false } });
  });
  if (mode === 'stale') await focusRefresh(page, 'profiles');
  else await page.goto(base);
  await button(page, 'Preflight options').click();
  await expect.soft(page.getByRole('menuitem', { name: 'AI review' })).toBeDisabled({ timeout: 1200 });
  await page.getByRole('menuitem', { name: 'Offline preflight' }).click();
  await expect.soft(sheet(page).getByRole('button', { name: 'AI review' })).toBeDisabled({ timeout: 1200 });
  expect(requests).toEqual([true]);
});

test('keeps a missing implicit set from silently switching on refresh', async ({ page }) => {
  let changed = false;
  await page.route(base + '/api/tracks', async route => {
    const { tracks } = await (await route.fetch()).json();
    await route.fulfill({ json: { tracks: changed ? [{ ...tracks[0], trackId: 'different', displayName: 'Different set' }] : [tracks[0]] } });
  });
  await page.goto(base);
  await expect(button(page, catalog.en.runBenchmark)).toBeEnabled();
  changed = true;
  await focusRefresh(page, 'tracks');
  await expect(button(page, catalog.en.runBenchmark)).toBeDisabled({ timeout: 1800 });
  await expect(page.locator('#track')).not.toContainText('Different set');
});

test('pins the implicit model when the catalog order changes', async ({ page }) => {
  const data = await (await page.request.get(base + '/api/models')).json();
  await page.route(base + '/api/models', route => route.fulfill({ json: data }));
  await page.goto(base);
  await expect(button(page, catalog.en.runBenchmark)).toBeEnabled();
  const current = await page.locator('#model').innerText();
  data.models.unshift({ ...data.models[0], id: 'aaa-other', displayName: 'AAA other' });
  await focusRefresh(page, 'models');
  await page.locator('#model').click();
  await expect(page.getByRole('option').filter({ hasText: 'AAA other' })).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(page.locator('#model')).toHaveText(current, { timeout: 1200 });
});

test('keeps an edited ticket after external set deletion', async ({ page }) => {
  await openExistingTrack(page, 2);
  await page.locator('#ticket-0').fill('Draft before deletion');
  await page.route(base + '/api/tracks', route => route.fulfill({ json: { tracks: [] } }));
  await focusRefresh(page, 'tracks');
  await expect(page.locator('.launch-actions button').filter({ hasText: catalog.en.runBenchmark })).toBeDisabled();
  await expect(page.locator('#ticket-0')).toHaveValue('Draft before deletion', { timeout: 1500 });
});

test('keeps an edited profile after external profile deletion', async ({ page }) => {
  const data = await (await page.request.get(base + '/api/profiles')).json();
  data.profiles.unshift({ ...data.profiles[0], id: 'temporary-po', name: 'Temporary PO' });
  data.profileDigests['temporary-po'] = 'a'.repeat(64);
  await page.route(base + '/api/profiles', route => route.fulfill({ json: data }));
  await page.goto(base);
  await pick(page, '#profileId', 'Temporary PO');
  await button(page, 'Configure virtual PO').click();
  await page.locator('#profile-name').fill('Local changes');
  data.profiles.shift();
  await focusRefresh(page, 'profiles');
  await expect(page.locator('#profileId')).not.toContainText('Temporary PO');
  await expect(page.locator('#profile-name')).toHaveValue('Local changes', { timeout: 1500 });
});

test('keeps a manual set draft when importing a different package', async ({ page }) => {
  const t = catalog.en;
  await page.route(base + '/api/tracks/import', route => route.fulfill({ json: { track: { trackId: 'another-set' } } }));
  await page.goto(base);
  await button(page, t.importSet).click();
  const tabs = sheet(page).getByRole('tab');
  await tabs.filter({ hasText: t.manualDraft }).click();
  await page.locator('#set-name').fill('Saved locally');
  await tabs.filter({ hasText: t.packageTab }).click();
  await page.locator('#pack-path').fill('another-set');
  const imported = page.waitForResponse(base + '/api/tracks/import');
  await button(page, t.importPack).click();
  await imported;
  await tabs.filter({ hasText: t.manualDraft }).click({ timeout: 1800 });
  await expect(page.locator('#set-name')).toHaveValue('Saved locally');
});

for (const transport of [true, false]) test('shows unsuccessful semantic review in the open dialog ' + transport, async ({ page }) => {
  const t = catalog.en;
  const { tracks } = await (await page.request.get(base + '/api/tracks')).json();
  const track = tracks[0];
  const gate = { trackId: track.trackId, trackVersion: track.trackVersion, trackDigest: track.trackDigest,
    status: 'PASS', llmAuditRan: false, checks: [], findings: [] };
  await page.route('**/api/tracks/*/gate', async route => {
    if (route.request().postDataJSON().skipLlmGate) return route.fulfill({ json: gate });
    if (transport) return route.abort('failed');
    return route.fulfill({ json: { ...gate, status: 'BLOCKED', llmAuditAttempted: true } });
  });
  await page.goto(base);
  await button(page, t.preflight).click();
  const review = sheet(page).getByRole('button', { name: t.aiPreflight });
  await review.click();
  if (transport) {
    await expect(sheet(page).getByRole('alert')).toBeVisible({ timeout: 1500 });
    expect(errors.get(page)?.shift()).toContain('net::ERR_FAILED');
  }
  else await expect(sheet(page)).not.toContainText(t.staticPreflight, { timeout: 1500 });
  await expect(review).toBeEnabled();
});

test('requires separate delete consent for a referenced set', async ({ page }) => {
  const track = await openExistingTrack(page, 2, 1, [], false, true);
  const remove = button(page, catalog.en.removeSet);
  await remove.click();
  await expect(remove).toBeDisabled({ timeout: 1500 });
  await sheet(page).getByRole('checkbox', { name: /delete|remove/i }).click();
  const url = base + '/api/tracks/' + track.trackId;
  await page.route(url, route => route.fulfill({ json: { ok: true } }));
  const request = page.waitForRequest(url);
  await remove.click();
  expect((await request).postDataJSON()).toEqual({ expectedDigest: 'a'.repeat(64), expectedSeedIdentity: track.seedIdentity, allowDeleteReferenced: true });
});

test('pins reviewed revisions for semantic gate requests', async ({ page }) => {
  const t = catalog.en;
  const { tracks: [track] } = await (await page.request.get(base + '/api/tracks')).json();
  await page.route('**/api/tracks/*/gate', route => route.fulfill({ json: { ...track, status: 'PASS', llmAuditRan: false, checks: [], findings: [] } }));
  await page.goto(base);
  await button(page, t.preflight).click();
  const sending = page.waitForRequest('**/api/tracks/*/gate');
  await sheet(page).getByRole('button', { name: t.aiPreflight }).click();
  const body = (await sending).postDataJSON();
  expect(body.expectedTrackDigest).toBe(track.trackDigest);
  expect(body.expectedRevisions.seedIdentity).toBe(track.seedIdentity);
  expect(body.expectedRevisions.modelPins[body.model]).toMatch(/^[a-f0-9]{64}$/);
});

test('pins reviewed revisions in the copied plan command', async ({ page }) => {
  const copied = await captureCopies(page);
  await page.goto(base);
  await expect(button(page, catalog.en.runBenchmark)).toBeEnabled();
  await button(page, 'Agent & CLI').click();
  const plan = sheet(page).locator('section').filter({ has: page.getByRole('heading', { name: 'Check configuration' }) });
  await plan.getByRole('button', { name: 'Copy command' }).click();
  const body = JSON.parse((await copied()).split('\n').slice(1, -1).join('\n'));
  expect(body.expectedTrackDigest).toMatch(/^[a-f0-9]{64}$/);
  expect(body.expectedRevisions.profileDigest).toMatch(/^[a-f0-9]{64}$/);
  expect(body.expectedRevisions.modelPins[body.model]).toMatch(/^[a-f0-9]{64}$/);
});

test('retains the ticket draft when a mounted set shadows its ID', async ({ page }) => {
  const track = await openExistingTrack(page, 2);
  await page.locator('#ticket-0').fill('Unsaved edit');
  track.custom = false;
  await focusRefresh(page, 'tracks');
  await expect(page.locator('#ticket-0')).toHaveValue('Unsaved edit', { timeout: 1500 });
});

test('retains the profile revision across disappearance before typing', async ({ page }) => {
  const data = await (await page.request.get(base + '/api/profiles')).json();
  const profile = { ...data.profiles[0], id: 'temporary-po', name: 'Temporary PO' };
  data.profiles.unshift(profile);
  data.profileDigests[profile.id] = 'a'.repeat(64);
  await page.route(base + '/api/profiles', route => route.fulfill({ json: data }));
  await page.goto(base);
  await pick(page, '#profileId', profile.name);
  await button(page, 'Configure virtual PO').click();
  data.profiles.shift();
  delete data.profileDigests[profile.id];
  await focusRefresh(page, 'profiles');
  await expect(page.locator('#profileId')).not.toContainText(profile.name);
  await page.locator('#profile-name').fill('Local changes');
  data.profiles.unshift(profile);
  data.profileDigests[profile.id] = 'b'.repeat(64);
  await focusRefresh(page, 'profiles');
  await expect(page.locator('#profileId')).toContainText(profile.name);
  const url = base + '/api/profiles/' + profile.id;
  await page.route(url, route => route.fulfill({ json: { profile } }));
  const saving = page.waitForRequest(url);
  await button(page, 'Save changes').click();
  expect((await saving).postDataJSON().expectedDigest).toBe('a'.repeat(64));
});

test('keeps human replies selected when saving a custom profile', async ({ page }) => {
  const data = await (await page.request.get(base + '/api/profiles')).json();
  const profile = { ...data.profiles[0], id: 'custom-human', name: 'Custom human' };
  data.profiles.unshift(profile);
  data.profileDigests[profile.id] = 'a'.repeat(64);
  await page.route(base + '/api/profiles', route => route.fulfill({ json: data }));
  await page.route(base + '/api/profiles/' + profile.id, route => route.fulfill({ json: { profile } }));
  await page.goto(base);
  await pick(page, '#profileId', profile.name);
  await pick(page, '#profileId', 'Off (human replies)');
  await button(page, 'Configure virtual PO').click();
  await page.locator('#profile-name').fill('Local changes');
  await button(page, 'Save changes').click();
  await expect(page.locator('#profile-name')).toHaveCount(0);
  await expect(page.locator('#profileId')).toHaveText('Off (human replies)');
});
