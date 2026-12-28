import { test, expect, type Page } from '@playwright/test';
import { catalog, locales } from '../src/i18n/catalog';
import { check, chooseTheme } from './checks';

type Scheme = 'light' | 'dark';

async function appearance(page: Page, mode: 'system' | Scheme, effective: Scheme, mounted = true) {
  const html = page.locator('html');
  await expect(html).toHaveAttribute('data-theme', mode);
  await expect(html).toHaveCSS('color-scheme', effective);
  await expect.poll(() => html.evaluate(el => el.classList.contains('dark'))).toBe(effective === 'dark');
  const path = '/daytwobench-mark-' + effective + '.svg';
  await expect(page.locator('link[rel=icon]')).toHaveAttribute('href', path);
  await expect(page.locator('meta[name=theme-color]')).toHaveAttribute('content', effective === 'dark' ? '#101113' : '#fafafa');
  if (mounted) {
    const logo = page.locator('.brand img');
    await expect(logo).toHaveAttribute('src', path);
    await expect.poll(() => logo.evaluate(el => (el as HTMLImageElement).naturalWidth)).toBeGreaterThan(0);
    const icon = page.locator('.theme-switch svg:visible');
    await expect(icon).toHaveCount(1);
    const offset = await icon.evaluate(el => {
      const control = el.closest('button')!.getBoundingClientRect();
      const rect = el.getBoundingClientRect();
      return Math.max(Math.abs(rect.x + rect.width / 2 - control.x - control.width / 2),
        Math.abs(rect.y + rect.height / 2 - control.y - control.height / 2));
    });
    expect(offset).toBeLessThanOrEqual(0.5);
  }
}

test('the theme and favicon are ready before the application module can render', async ({ page }) => {
  await page.emulateMedia({ colorScheme: 'dark' });
  let resume!: () => void;
  const hold = new Promise<void>(resolve => { resume = resolve; });
  await page.route('**/*', async route => {
    const request = route.request();
    if (request.resourceType() === 'script' && new URL(request.url()).pathname !== '/appearance.js') await hold;
    await route.continue();
  });
  await page.goto('/', { waitUntil: 'commit' });
  try {
    await expect(page.locator('#root')).toBeAttached();
    await expect(page.locator('#root')).toBeEmpty();
    await appearance(page, 'system', 'dark', false);
    await page.emulateMedia({ colorScheme: 'light' });
    await appearance(page, 'system', 'light', false);
    await expect(page.locator('#root')).toBeEmpty();
  } finally { resume(); }
  await appearance(page, 'system', 'light');
});

test('System tracks live OS changes, both overrides persist, and System can be restored', async ({ page }) => {
  await page.emulateMedia({ colorScheme: 'light' });
  await page.goto('/');
  await appearance(page, 'system', 'light');
  await page.emulateMedia({ colorScheme: 'dark' });
  await appearance(page, 'system', 'dark');
  expect(await page.evaluate(() => localStorage.getItem('daytwobench-theme'))).toBeNull();
  await chooseTheme(page, 'light');
  await page.reload();
  await appearance(page, 'light', 'light');
  await page.emulateMedia({ colorScheme: 'light' });
  await page.emulateMedia({ colorScheme: 'dark' });
  await appearance(page, 'light', 'light');
  await chooseTheme(page, 'dark');
  await page.emulateMedia({ colorScheme: 'light' });
  await page.reload();
  await appearance(page, 'dark', 'dark');
  await chooseTheme(page, 'system');
  await appearance(page, 'system', 'light');
  await page.emulateMedia({ colorScheme: 'dark' });
  await appearance(page, 'system', 'dark');
  expect(await page.evaluate(() => localStorage.getItem('daytwobench-theme'))).toBe('system');
});

test('two windows share explicit choices and resolve System against their own display', async ({ page, context }) => {
  const second = await context.newPage();
  try {
    await page.emulateMedia({ colorScheme: 'light' });
    await second.emulateMedia({ colorScheme: 'dark' });
    await Promise.all([page.goto('/'), second.goto('/')]);
    await appearance(page, 'system', 'light');
    await appearance(second, 'system', 'dark');
    await chooseTheme(page, 'light');
    await appearance(second, 'light', 'light');
    await chooseTheme(second, 'dark');
    await appearance(page, 'dark', 'dark');
    await chooseTheme(page, 'system');
    await appearance(page, 'system', 'light');
    await appearance(second, 'system', 'dark');
  } finally { await second.close(); }
});

test('privacy mode keeps choices in memory and restores System on reload', async ({ page }) => {
  const errors: string[] = [];
  page.on('pageerror', error => errors.push(error.message));
  await page.addInitScript(() => Object.defineProperty(window, 'localStorage', {
    get() { throw new DOMException('Storage denied', 'SecurityError'); },
  }));
  await page.emulateMedia({ colorScheme: 'dark' });
  await page.goto('/');
  await appearance(page, 'system', 'dark');
  await chooseTheme(page, 'light');
  await appearance(page, 'light', 'light');
  await page.reload();
  await appearance(page, 'system', 'dark');
  await check(page);
  expect(errors).toEqual([]);
});

for (const width of [1440, 320]) for (const locale of locales) {
  test('localized theme menu and all preferences at ' + width + 'px · ' + locale, async ({ page }) => {
    const t = catalog[locale];
    await page.setViewportSize({ width, height: width === 320 ? 820 : 960 });
    await page.emulateMedia({ colorScheme: 'light' });
    await page.addInitScript(code => localStorage.setItem('daytwobench-locale', code), locale);
    await page.goto('/');
    await expect(page.locator('html')).toHaveAttribute('lang', locale);
    await expect(page.getByRole('heading', { level: 1 }).first()).toBeVisible();
    await appearance(page, 'system', 'light');
    await check(page);
    await page.emulateMedia({ colorScheme: 'dark' });
    await appearance(page, 'system', 'dark');
    const trigger = page.locator('.theme-switch');
    await expect(trigger).toHaveAccessibleName(t.themeChoice.replace('{mode}', t.system));
    await check(page);
    await trigger.focus();
    await page.keyboard.press('Enter');
    const menu = page.getByRole('listbox', { name: t.themeMenu, exact: true });
    await expect(menu.getByRole('option')).toHaveText([t.system, t.light, t.dark]);
    await expect(menu.getByRole('option').first()).toHaveAttribute('data-state', 'checked');
    await check(page, 'theme-' + width + '-' + locale);
    await page.keyboard.press('Escape');
    await expect(trigger).toBeFocused();
    await trigger.press('Enter');
    await expect(menu).toBeVisible();
    await page.keyboard.press('End');
    await expect(menu.getByRole('option').last()).toBeFocused();
    await page.keyboard.press('Enter');
    await expect(trigger).toBeFocused();
    await page.emulateMedia({ colorScheme: 'light' });
    await appearance(page, 'dark', 'dark');
    await check(page);
    await chooseTheme(page, 'light');
    await page.emulateMedia({ colorScheme: 'dark' });
    await appearance(page, 'light', 'light');
    await check(page);
    await chooseTheme(page, 'system');
    await appearance(page, 'system', 'dark');
  });
}
