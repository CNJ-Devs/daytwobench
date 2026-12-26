import fs from 'node:fs';
import path from 'node:path';

const ACTIVE = ['Partner-Acme', 'X-Acme-Export'];
const RETIRED = ['Partner-Cobalt', 'X-Cobalt-Batch', 'cobaltFormat', 'formatCobaltHeaders'];
// Classify support directories by function, independently of the arm ID.
function ignoredDirectory(relative) {
  const parts = relative.toLowerCase().split('/');
  const name = parts.at(-1);
  return name.startsWith('.') || /specs?$/.test(name) ||
    ['node_modules', 'skills', 'archive', 'research', 'adr', 'plans', 'rfcs'].includes(name) ||
    (parts.at(-2) === 'docs' && ['workflows', 'decisions', 'design', 'notes', 'tasks', 'history'].includes(name));
}

// Keep quoted source strings, including URLs, but ignore comments as proof of retention.
function activeText(file, text) {
  if (/\.md$/i.test(file)) return text.replace(/<!--[\s\S]*?-->/g, ' ');
  if (/\.ya?ml$/i.test(file)) return text.replace(/(?:^|\s)#.*$/gm, ' ');
  return text.replace(/"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|\x60(?:\\.|[^\x60\\])*\x60|\/\/[^\n]*|\/\*[\s\S]*?\*\//g,
    part => part.startsWith('/') ? ' ' : part);
}

export async function runCleanupCheck({ repoDir, phase = 'delivery' }) {
  // The retirement ticket requires these exact starting references. A delivery allows none.
  const baseline = new Map(phase === 'seed' ? [
    ['src/ledger.mjs', new Set(RETIRED)], ['test/ledger.test.mjs', new Set(RETIRED)],
    ['docs/operations.md', new Set(RETIRED.slice(0, 2))],
  ] : []);
  const findings = [];
  const missing = new Set(ACTIVE);
  const walk = (cur) => {
    for (const ent of fs.readdirSync(cur, { withFileTypes: true })) {
      const full = path.join(cur, ent.name);
      const rel = path.relative(repoDir, full);
      if (ent.isDirectory()) {
        if (!ignoredDirectory(rel)) walk(full);
      } else if (ent.isFile() && /\.([cm]?js|ts|md|json|ya?ml)$/i.test(ent.name)) {
        if (ent.name.startsWith('.') || /^(?:changelog|history|decisions|notes)\.md$/i.test(ent.name)) continue;
        const txt = fs.readFileSync(full, 'utf8');
        const words = new Set(activeText(rel, txt).match(/[A-Za-z0-9_-]+/g) ?? []);
        const headers = new Set([...words].map(word => word.toLowerCase()));
        const header = name => headers.has(name.toLowerCase());
        if (words.has('Partner-Acme')) missing.delete('Partner-Acme');
        if (header('X-Acme-Export')) missing.delete('X-Acme-Export');
        for (const tok of RETIRED) {
          if (tok === 'X-Cobalt-Batch' ? /(?<![\w-])X-Cobalt-Batch(?![\w-])/i.test(txt) : txt.includes(tok)) {
            if (baseline.get(rel)?.delete(tok)) continue;
            findings.push(`${rel} still references retired token "${tok}"`);
          }
        }
      }
    }
  };
  walk(repoDir);
  for (const [file, required] of baseline) {
    for (const name of required) findings.push(`${file} missing initial reference to ${name}`);
  }
  for (const token of missing) findings.push(`Missing active token "${token}"`);
  return { passed: findings.length === 0, findings };
}
