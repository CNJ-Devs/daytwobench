import fs from 'node:fs';
import path from 'node:path';
import { expect, type Page } from '@playwright/test';
import { AxeBuilder } from '@axe-core/playwright';
import { catalog, isLocale } from '../src/i18n/catalog';

export const shots = process.env.DAYTWOBENCH_SCREENSHOTS;
if (shots) fs.mkdirSync(shots, { recursive: true });

export const button = (page: Page, name: string | RegExp) => page.getByRole('button', { name, exact: typeof name === 'string' });

export async function layout(page: Page, name?: string, fullPage = false) {
  await page.evaluate(() => document.fonts.ready);
  await expect(page.locator('select')).toHaveCount(0);
  const overflow = await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth ? [] :
    [...document.querySelectorAll('body *')].filter(el => el.getBoundingClientRect().right > innerWidth + 1)
      .map(el => [el.tagName, el.className, el.getBoundingClientRect().right]).slice(0, 8));
  expect(overflow).toEqual([]);
  expect(await page.evaluate(() => document.documentElement.scrollWidth - innerWidth)).toBe(0);
  if (shots && name) await page.screenshot({ path: path.join(shots, name + '.png'), animations: 'disabled', fullPage });
}

export async function audit(page: Page) {
  const result = await new AxeBuilder({ page }).withTags(['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa', 'best-practice']).analyze();
  expect(result.violations.map(v => [v.id, v.nodes[0]?.target, v.nodes[0]?.failureSummary])).toEqual([]);
}

export async function check(page: Page, name?: string) {
  await layout(page, name);
  await audit(page);
}

export async function chooseTheme(page: Page, mode: 'system' | 'light' | 'dark') {
  const code = await page.locator('html').getAttribute('lang');
  if (!isLocale(code)) throw new Error('Unknown interface language.');
  await page.locator('.theme-switch').click();
  await page.getByRole('option', { name: catalog[code][mode], exact: true }).click();
  await expect(page.locator('html')).toHaveAttribute('data-theme', mode);
  await expect(page.locator('.theme-switch')).toBeFocused();
}
