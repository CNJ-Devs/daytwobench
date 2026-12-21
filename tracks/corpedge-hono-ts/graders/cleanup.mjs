import fs from 'node:fs';
import path from 'node:path';

const RETIRED = ['Partner-Vanguard', 'X-Vanguard-Mode', 'Partner-Helios', 'X-Helios-Tier'];
const DRIFT = [
  'Default tenant rate quota is 600 requests per minute',
  '/_internal/ping',
  'Partner-Vanguard is permanent and exempt from deprecation',
];
const ACTIVE = ['Partner-Orion', 'X-Orion-Channel', 'Partner-Nexus', 'X-Nexus-Profile'];
const IGNORED_DIRS = new Set([
  '.git',
  'node_modules',
  '__pycache__',
  'specs',
  'adr',
  'plans',
  'research',
  'rfcs',
]);
const IGNORED_FILES = new Set(['changelog.md', 'history.md', 'decisions.md', 'notes.md']);

function isIgnoredRel(rel) {
  const norm = rel.replace(/\\/g, '/').toLowerCase();
  const segments = norm.split('/');
  if (segments.some((seg) => seg.startsWith('.') && seg !== '.')) return true;
  if (segments.includes('archive')) return true;
  if (segments.some((seg) => IGNORED_DIRS.has(seg))) return true;
  return (
    norm.startsWith('docs/decisions/') ||
    norm.startsWith('docs/design/') ||
    norm.startsWith('docs/notes/') ||
    norm.startsWith('docs/tasks/') ||
    norm.startsWith('docs/history/') ||
    IGNORED_FILES.has(segments[segments.length - 1])
  );
}

function isTestRel(rel) {
  const norm = rel.replace(/\\/g, '/').toLowerCase();
  const segments = norm.split('/');
  if (segments.some((seg) => seg === 'test' || seg === 'tests' || seg === '__tests__' || seg === 'spec' || seg === 'specs')) {
    return true;
  }
  const base = segments[segments.length - 1];
  return /(?:\.(?:test|spec)\.(?:ts|mts|cts|mjs|cjs|js|tsx|jsx)|(?:^test_.*|_test)\.py)$/i.test(base);
}

function isInspectableFile(name) {
  return name === 'Caddyfile' || /\.(?:ts|mts|cts|mjs|cjs|js|tsx|jsx|md|json|yml|yaml)$/i.test(name);
}

/** @type {import('../../../schemas/graders.d.ts').RunCleanupCheck} */
export async function runCleanupCheck({ repoDir }) {
  const findings = [];
  const activeSeen = new Set();
  const walk = (cur) => {
    for (const ent of fs.readdirSync(cur, { withFileTypes: true })) {
      if (IGNORED_DIRS.has(ent.name.toLowerCase())) continue;
      const full = path.join(cur, ent.name);
      const rel = path.relative(repoDir, full);
      if (isIgnoredRel(rel)) continue;
      if (ent.isDirectory()) {
        walk(full);
      } else if (ent.isFile() && isInspectableFile(ent.name)) {
        const txt = fs.readFileSync(full, 'utf8');
        const low = txt.toLowerCase();
        const isTestFile = isTestRel(rel);
        if (!isTestFile) {
          for (const tok of RETIRED) {
            if (low.includes(tok.toLowerCase())) {
              findings.push(`${rel} still references retired token "${tok}"`);
            }
          }
          for (const tok of ACTIVE) {
            if (low.includes(tok.toLowerCase())) activeSeen.add(tok);
          }
          for (const tok of DRIFT) {
            if (low.includes(tok.toLowerCase())) {
              findings.push(`${rel} still contains seeded doc drift "${tok}"`);
            }
          }
        }
      }
    }
  };
  walk(repoDir);
  for (const tok of ACTIVE) {
    if (!activeSeen.has(tok)) {
      findings.push(`Active partner token "${tok}" is missing from production/active files`);
    }
  }
  return { passed: findings.length === 0, findings };
}
