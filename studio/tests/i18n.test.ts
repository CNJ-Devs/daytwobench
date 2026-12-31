import { request, RequestFailure, post } from '../web/src/lib/client.js';
import fs from 'node:fs';
import { expect, test, vi } from 'vitest';
import { catalog, languageNames, locales } from '../web/src/i18n/catalog';
import { shared } from '../src/grader/labels.js';
import { reportCatalog, reportLocales } from '../src/grader/report.js';

const expected = Object.keys(shared);
const fields = (text: string) => Array.from(text.matchAll(/\{(\w+)\}/g), match => match[1]).sort();
const readmePath = (locale: string) => locale === 'en' ? 'README.md' : `README.${locale}.md`;
const readme = (locale: string) => fs.readFileSync(readmePath(locale), 'utf8').trim().split(/\r?\n/);

test('the UI, reports and README navigation follow the same six-language order', () => {
  for (const codes of [locales, Object.keys(catalog), reportLocales, Object.keys(reportCatalog)]) expect(codes).toEqual(expected);
  expect(Object.values(languageNames)).toEqual(['English', '日本語', '한국어', 'Español', 'Deutsch', '简体中文']);
  for (const current of locales) {
    const links = locales.map(locale => current === locale ? languageNames[locale] :
      `[${languageNames[locale]}](${readmePath(locale)})`);
    expect(readme(current)[4]).toBe(links.join(' · '));
  }
});

function compare(source: Record<string, string>, translated: Record<string, string>) {
  expect(Object.keys(source).length).toBeGreaterThan(0);
  expect(Object.keys(translated).sort()).toEqual(Object.keys(source).sort());
  const errors = Object.keys(source).filter(key =>
    /\p{Script=Han}/u.test(source[key]) || !translated[key].trim() ||
    fields(translated[key]).join(',') !== fields(source[key]).join(','));
  expect(errors).toEqual([]);
}

test.each(locales)('%s preserves every English message and placeholder in the UI and reports', locale => {
  const labels = shared[locale];
  for (const [key, text] of Object.entries(labels)) {
    const field = key as keyof typeof labels;
    expect(catalog[locale][field], key).toBe(text);
    expect(reportCatalog[locale][0][field], key).toBe(text);
  }
  compare(shared.en, labels);
  compare(catalog.en, catalog[locale]);
  compare(reportCatalog.en[0], reportCatalog[locale][0]);
  compare(reportCatalog.en[1], reportCatalog[locale][1]);
});

test.each(locales)('%s labels pauses, Forge channels and unavailable answers without wire identifiers', locale => {
  const messages = catalog[locale];
  for (const key of ['status.paused', 'pause.operator', 'pause.budget_exceeded', 'pause.quota_exhausted',
    'pause.rate_limited', 'pause.mixed', 'forge_issue', 'forge_pr', 'qa.answer-timeout', 'qa.answer-failed',
    'qa.judge-timeout', 'qa.judge-failed', 'qaUnavailable', 'qaRetryScope', 'recordedStageTime'] as const) {
    expect(messages[key]).not.toBe(key.split('.').at(-1));
    if (locale !== 'en') expect(messages[key]).not.toBe(catalog.en[key]);
  }
  expect(messages.qaRetryScope).toContain('{arms}');
  expect(messages.recordedStageTime).not.toBe(messages.elapsedTime);
});

test.each(locales)('%s README preserves English sections, code and links', locale => {
  function structure(lines: string[]) {
    let code = false;
    return lines.map((line, index) => {
      if (index === 4) return '';
      if (line.startsWith('```')) code = !code;
      if (code || !line || line.startsWith('```')) return line;
      return {
        level: /^(#+|[-*]|\d+\.) /.exec(line)?.[1] ?? 'text',
        code: (line.match(/`[^`]+`/g) ?? []).sort(),
        links: Array.from(line.matchAll(/\]\(([^)]+)\)/g), match => match[1]).sort(),
      };
    });
  }
  expect(structure(readme(locale))).toEqual(structure(readme('en')));
});

test('the workbench uses the owned Select for every choice', () => {
  const files = fs.readdirSync('web/src', { recursive: true, encoding: 'utf8' });
  expect(files.filter(file => /\.[jt]sx?$/.test(file) && /<select/.test(fs.readFileSync('web/src/' + file, 'utf8')))).toEqual([]);
});

test('the HTTP client preserves diagnostic codes, parameters and findings even without English text', async () => {
  const body = { error: 'Unavailable', code: 'incompatible', params: { field: 'model' },
    findings: [{ code: 'model_missing', role: 'agent', detail: 'fixture' }] };
  const fetch = vi.spyOn(global, 'fetch').mockResolvedValueOnce(Response.json(body, { status: 409 }))
    .mockResolvedValueOnce(new Response('Not JSON', { status: 502 }));
  try {
    const failure = await request('/api/runs').catch(error => error);
    expect(failure).toBeInstanceOf(RequestFailure);
    expect(failure).toMatchObject({ ...body, status: 409 });
    await expect(request('/api/runs')).rejects.toMatchObject({ status: 502, message: '' });
  } finally { fetch.mockRestore(); }
});

test.each(['/api/runs', '/api/suites', '/api/runs/parent/branch-resume'])('reuses the pending launch UUID after a lost response for %s', async url => {
  const keys: (string | null)[] = [];
  const fetcher = vi.spyOn(globalThis, 'fetch').mockImplementation(async (_, options) => {
    keys.push(new Headers(options?.headers).get('Idempotency-Key'));
    if (keys.length !== 2) throw new TypeError('Response lost');
    return Response.json({ started: true, runId: 'accepted' });
  });
  try {
    const launch = (route: string, body: object) => post(route, body);
    await expect(launch(url, { model: 'a' })).rejects.toThrow('Response lost');
    await launch(url, { model: 'a' });
    await expect(launch(url, { model: 'a' })).rejects.toThrow('Response lost');
    await expect(launch(url, { model: 'b' })).rejects.toThrow('Response lost');
    expect(keys[0]).toMatch(/^[a-f0-9-]{36}$/);
    expect(keys[1]).toBe(keys[0]);
    expect(new Set(keys).size).toBe(3);
  } finally { fetcher.mockRestore(); }
});

test('uses the last over first epoch direction in the Korean uncached factor', () => {
  expect(shared.ko.uncachedFactor).toBe(shared.ko['metric.tokenMultiplier']);
});

test('canonicalizes nested launch parameters but preserves array order', async () => {
  const keys: string[] = [];
  const fetcher = vi.spyOn(globalThis, 'fetch').mockImplementation(async (_, options) => {
    keys.push(new Headers(options?.headers).get('Idempotency-Key')!);
    throw new TypeError('Response lost');
  });
  try {
    for (const body of [{ arms: ['a', 'b'], params: { a: 1, b: 2 } }, { params: { b: 2, a: 1 }, arms: ['a', 'b'] },
      { params: { b: 2, a: 1 }, arms: ['b', 'a'] }]) await expect(post('/api/runs', body)).rejects.toThrow();
    expect(keys[1]).toBe(keys[0]);
    expect(keys[2]).not.toBe(keys[0]);
  } finally { fetcher.mockRestore(); }
});

test.each(['/api/suites', '/api/runs/retry-parent/branch-resume'])('remembers the exact unconfirmed launch across remounts at %s', async url => {
  const sent: { key: string; body: string }[] = [];
  const fetcher = vi.spyOn(globalThis, 'fetch').mockImplementation(async (_, options) => {
    sent.push({ key: new Headers(options?.headers).get('Idempotency-Key')!, body: String(options?.body) });
    if (sent.length === 1) throw new TypeError('Response lost');
    if (sent.length === 2) return Response.json({}, { status: 503 });
    if (sent.length === 3) return Response.json({ code: 'error.busy' }, { status: 409 });
    return Response.json({ runId: 'confirmed' });
  });
  try {
    const start = (expectedPlanDigest?: string) => post(url, { arms: ['retry-arm'], expectedPlanDigest });
    await expect(start(url === '/api/suites' ? 'a'.repeat(64) : undefined)).rejects.toThrow();
    await expect(start()).rejects.toThrow();
    await expect(start()).rejects.toThrow();
    await start();
    expect.soft(sent[1]).toEqual(sent[0]);
    expect.soft(sent[2]).toEqual(sent[0]);
    expect(sent[3].key).not.toBe(sent[2].key);
  } finally { fetcher.mockRestore(); }
});

test('retires a confirmed client rejection even when the launch panel stays open', async () => {
  const keys: string[] = [];
  const fetcher = vi.spyOn(globalThis, 'fetch').mockImplementation(async (_, options) => {
    keys.push(new Headers(options?.headers).get('Idempotency-Key')!);
    return Response.json({}, { status: 400 });
  });
  try {
    for (let i = 0; i < 2; i++) await expect(post('/api/runs', { model: 'rejected' })).rejects.toThrow();
    expect(new Set(keys).size).toBe(2);
  } finally { fetcher.mockRestore(); }
});

test.each([true, false])('recovers the original suite receipt after two lost responses with preview retained: %s', async keepPreview => {
  const sent: { key: string; body: string }[] = [];
  const fetcher = vi.spyOn(globalThis, 'fetch').mockImplementation(async (_, options) => {
    sent.push({ key: new Headers(options?.headers).get('Idempotency-Key')!, body: String(options?.body) });
    if (sent.length <= 2) throw new TypeError('Response lost');
    if (sent.length === 3) return Response.json({ code: 'error.requestConflict' }, { status: 409 });
    return Response.json({ suiteId: 'confirmed' });
  });
  try {
    const start = (expectedPlanDigest?: string) => post('/api/suites', { arms: ['lost-receipt'], expectedPlanDigest });
    const digest = 'b'.repeat(64);
    await expect(start()).rejects.toThrow();
    await expect(start(digest)).rejects.toThrow();
    await expect(start(digest)).rejects.toThrow();
    await start(keepPreview ? digest : undefined);
    expect(JSON.parse(sent[1].body).expectedPlanDigest).toBe(digest);
    expect(sent[2]).toEqual(sent[1]);
    expect(sent[3]).toEqual(sent[0]);
    expect(new Set(sent.map(row => row.key)).size).toBe(1);
  } finally { fetcher.mockRestore(); }
});

test.each([[409, ''], [409, '{}'], [422, '{']] as const)('retains unresolved suite keys for HTTP %s with body %j', async (status, text) => {
  const sent: { key: string; body: string }[] = [];
  const fetcher = vi.spyOn(globalThis, 'fetch').mockImplementation(async (_, options) => {
    sent.push({ key: new Headers(options?.headers).get('Idempotency-Key')!, body: String(options?.body) });
    if (sent.length === 1) throw new TypeError('Response lost');
    if (sent.length === 2) return new Response(text, { status });
    return Response.json({ suiteId: 'confirmed' });
  });
  try {
    const start = (expectedPlanDigest?: string) => post('/api/suites', { arms: ['partial-receipt'], expectedPlanDigest });
    await expect(start()).rejects.toThrow();
    await expect(start('c'.repeat(64))).rejects.toThrow();
    await start();
    expect(sent[2]).toEqual(sent[1]);
    expect(sent[2].key).toBe(sent[0].key);
    await start();
    expect(sent[3].key).not.toBe(sent[0].key);
  } finally { fetcher.mockRestore(); }
});

test('keeps a reviewed suite key on a conflict without a code', async () => {
  const keys: string[] = [];
  const fetcher = vi.spyOn(globalThis, 'fetch').mockImplementation(async (_, options) => {
    keys.push(new Headers(options?.headers).get('Idempotency-Key')!);
    return keys.length === 1 ? Response.json({}, { status: 409 }) : Response.json({ suiteId: 'confirmed' });
  });
  try {
    const launch = () => post('/api/suites', { arms: ['reviewed'], expectedPlanDigest: 'c'.repeat(64) });
    await expect(launch()).rejects.toThrow();
    await launch();
    expect(keys[1]).toBe(keys[0]);
  } finally { fetcher.mockRestore(); }
});

test('recovers the middle reviewed suite body after two confirmed conflicts', async () => {
  const sent: { key: string; digest: string }[] = [];
  const fetcher = vi.spyOn(globalThis, 'fetch').mockImplementation(async (_, options) => {
    sent.push({ key: new Headers(options?.headers).get('Idempotency-Key')!,
      digest: JSON.parse(String(options?.body)).expectedPlanDigest });
    if (sent.length < 4) throw new TypeError('Uncertain delivery');
    if (sent.length < 6) return Response.json({ code: 'error.requestConflict' }, { status: 409 });
    return Response.json({ suiteId: 'confirmed' });
  });
  try {
    const start = (digest: string) => post('/api/suites', { arms: ['middle'], expectedPlanDigest: digest.repeat(64) });
    for (const digest of ['a', 'b', 'b', 'c', 'c']) await expect(start(digest)).rejects.toThrow();
    await start('c');
    expect(sent.map(x => x.digest[0])).toEqual(['a', 'b', 'b', 'c', 'a', 'b']);
    expect(new Set(sent.map(x => x.key)).size).toBe(1);
  } finally { fetcher.mockRestore(); }
});
