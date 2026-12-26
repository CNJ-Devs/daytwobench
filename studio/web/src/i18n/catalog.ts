import { locales, isLocale, type Locale } from '../../../src/core/locales.js';
import { en } from './en';
import { ja } from './ja';
import { ko } from './ko';
import { es } from './es';
import { de } from './de';
import { zhCN } from './zh-CN';

export { locales, isLocale, type Locale };
export const catalog = { en, ja, ko, es, de, 'zh-CN': zhCN } satisfies Record<Locale, Record<keyof typeof en, string>>;

// Endonyms remain recognizable even before a visitor can read the current UI.
export const languageNames = {
  en: 'English', ja: '日本語', ko: '한국어', es: 'Español', de: 'Deutsch', 'zh-CN': '简体中文',
} satisfies Record<Locale, string>;
export const abbreviations = {
  en: 'EN', ja: 'JA', ko: 'KO', es: 'ES', de: 'DE', 'zh-CN': '中文',
} satisfies Record<Locale, string>;
