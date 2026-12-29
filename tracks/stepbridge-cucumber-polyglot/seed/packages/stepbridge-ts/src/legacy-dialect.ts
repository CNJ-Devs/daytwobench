export const ACTIVE_DIALECTS = ['Dialect-CucumberV20', 'LegacyRegexDialectV1'] as const;
export const LEGACY_RX1_PREFIX = 'rx1:';

export function isLegacyRegexPattern(pattern: string): boolean {
  return pattern.startsWith(LEGACY_RX1_PREFIX);
}

export function stripLegacyRx1Prefix(pattern: string): string {
  return pattern.startsWith(LEGACY_RX1_PREFIX) ? pattern.slice(LEGACY_RX1_PREFIX.length) : pattern;
}

export function matchLegacyDialectV1(
  pattern: string,
  text: string,
): { ok: true; dialect: string; matched: boolean; args: string[] } | { ok: false; error: { code: string; message: string } } {
  const raw = stripLegacyRx1Prefix(pattern);
  let re: RegExp;
  try {
    re = new RegExp(raw);
  } catch (err) {
    return { ok: false, error: { code: 'INVALID_LEGACY_REGEX', message: err instanceof Error ? err.message : String(err) } };
  }
  const m = re.exec(text);
  if (!m) {
    return { ok: true, dialect: 'LegacyRegexDialectV1', matched: false, args: [] };
  }
  return { ok: true, dialect: 'LegacyRegexDialectV1', matched: true, args: m.slice(1).map((v) => v ?? '') };
}
