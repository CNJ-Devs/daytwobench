// These codes also name the bundled reports and the language choices in the UI.
export const locales = ['en', 'ja', 'ko', 'es', 'de', 'zh-CN'] as const;
export type Locale = typeof locales[number];
export const isLocale = (value: string | null): value is Locale => locales.some(code => code === value);

export function reportLocale(value: string | null) {
  return value === 'zh' ? 'zh-CN' : isLocale(value) ? value : undefined;
}

export function interpolate(template: string, values: Record<string, string | number>) {
  return template.replace(/\{(\w+)\}/g, (_, key: string) => String(values[key]));
}
