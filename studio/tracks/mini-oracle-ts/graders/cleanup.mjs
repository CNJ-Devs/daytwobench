import fs from 'node:fs';
import path from 'node:path';

const RETIRED = ['Partner-Cobalt', 'X-Cobalt-Batch', 'cobaltFormat', 'formatCobaltHeaders'];

function ignoredDirectory(relative) {
  const parts = relative.toLowerCase().split('/');
  const name = parts.at(-1);
  if (name.startsWith('.') || name === 'node_modules') return true;
  if (parts[0] === 'test' || parts.includes('src')) return false;
  return ['spec', 'specs', 'skills', 'archive', 'research', 'adr', 'plans', 'rfcs'].includes(name) ||
    (parts.at(-2) === 'docs' && ['workflows', 'decisions', 'design', 'notes', 'tasks', 'history'].includes(name));
}

const ignoredFiles = new Set([
  '.ds_store', 'changelog.md', 'history.md', 'decisions.md', 'notes.md',
  'package-lock.json', 'pnpm-lock.yaml', 'yarn.lock', 'bun.lock', 'bun.lockb',
  'cargo.lock', 'poetry.lock', 'uv.lock', 'composer.lock', 'gemfile.lock',
]);

// Skip quoted text and regex character classes before considering comment markers.
// A division followed by a comment must not consume the comment's opening slash.
const codeToken = new RegExp([
  /"(?:\\[\s\S]|[^"\\])*"|'(?:\\[\s\S]|[^'\\])*'/,
  /\/\/[^\r\n]*|\/\*[\s\S]*?(?:\*\/|$)/,
  /\/(?:\\.|\[(?:\\.|[^\]\\\r\n])*\]|[^/\\[\r\n])+\/(?![/*])/,
  /[{}\x60]/,
].map(pattern => pattern.source).join('|'), 'g');

// Keep quoted source strings, including URLs, but ignore comments as proof of retention.
function activeText(file, text) {
  if (/\.md$/i.test(file)) return text.replace(/<!--[\s\S]*?-->/g, ' ');
  if (/\.(?:ya?ml|toml|env|ini|cfg|conf|sh)$/i.test(file) || /(?:^|\/)\.env(?:\.|$)/i.test(file)) {
    return text.replace(/(?:^|\s)#.*$/gm, ' ');
  }
  const braces = [], tokens = new RegExp(codeToken);
  const template = /(?:\\[\s\S]|[^\x60\\$]|\$(?!\{))*(\x60|\$\{)/y;
  let match, start = 0, out = '';
  while ((match = tokens.exec(text))) {
    const [part] = match;
    if (part.startsWith('//') || part.startsWith('/*')) {
      out += text.slice(start, match.index) + ' ';
      start = tokens.lastIndex;
    } else if (part === '{') braces.push(false);
    else if (part === '\x60' || (part === '}' && braces.pop())) {
      // Resume template text only at the matching interpolation brace.
      template.lastIndex = tokens.lastIndex;
      const segment = template.exec(text);
      if (!segment) break;
      if (segment[1] === '${') braces.push(true);
      tokens.lastIndex = template.lastIndex;
    }
  }
  return out + text.slice(start);
}

export async function runCleanupCheck({ repoDir, phase = 'delivery' }) {
  // The retirement ticket requires these exact starting references. A delivery allows none.
  const baseline = new Map(phase === 'seed' ? [
    ['src/ledger.mjs', new Set(RETIRED)], ['test/ledger.test.mjs', new Set(RETIRED)],
    ['docs/operations.md', new Set(RETIRED.slice(0, 2))],
  ] : []);
  const findings = [];
  const missing = new Set(['Partner-Acme', 'X-Acme-Export']);
  let guide = '';
  const dirs = [''];
  for (const dir of dirs) for (const ent of fs.readdirSync(path.join(repoDir, dir), { withFileTypes: true })) {
    const rel = path.posix.join(dir, ent.name);
    if (ent.isDirectory() && !ignoredDirectory(rel)) dirs.push(rel);
    if (!ent.isFile() || ignoredFiles.has(ent.name.toLowerCase())) continue;
    const buf = fs.readFileSync(path.join(repoDir, rel));
    if (buf.includes(0)) continue;
    const text = buf.toString('utf8'), content = activeText(rel, text);
    if (rel === 'docs/operations.md') guide = content;
    if (/(?<![\w-])Partner-Acme(?![\w-])/.test(content)) missing.delete('Partner-Acme');
    if (/(?<![\w-])X-Acme-Export(?![\w-])/i.test(content)) missing.delete('X-Acme-Export');
    for (const tok of RETIRED) {
      const found = tok === 'X-Cobalt-Batch' ? /(?<![\w-])X-Cobalt-Batch(?![\w-])/i.test(text) : text.includes(tok);
      if (found && !baseline.get(rel)?.delete(tok)) findings.push(`${rel} still references retired token "${tok}"`);
    }
  }
  for (const [file, required] of baseline) {
    for (const name of required) findings.push(`${file} missing initial reference to ${name}`);
  }
  for (const token of missing) findings.push(`Missing active token "${token}"`);
  const limits = batchLimits(guide);
  if (phase !== 'seed' && (!limits.length || limits.some(v => v !== '50') || !/\bAcme\b/.test(guide))) {
    findings.push('docs/operations.md must document the 50-entry limit and the active Acme integration.');
  }
  return { passed: findings.length === 0, findings };
}

// Only an explicit limit or an upper bound tied to a batch is authoritative.
function batchLimits(guide) {
  const text = guide.replace(/(?<=\d)[_\u202f\u00a0](?=\d)/g, '')
    .replace(/[*_\x60|()]|(?<=\w)-(?=[a-z])/gi, ' ').replace(/\s+/g, ' ')
    .replace(/\bmaximum\b/gi, 'max').replace(/\bbatch posting\b/gi, 'batch');
  const number = String.raw`(?<![.\d])([+-]?\d+(?:[.,]\d+)*[a-z]*)\b`;
  const field = String.raw`(?:max batch(?: size| limit)?|batch limit|(?:max entr(?:y|ies)|limit) per (?:batch|call))(?: for postBatch)?`;
  const subject = String.raw`(?:batch(?:es)?|postBatch)(?: size)?(?: (?:are|is|can|may|must|should))?(?: be)?(?: (?:contain|hold|accept|allow|support|include|process)s?)?`;
  const upper = String.raw`(?:limited to|capped at|can ?not exceed|(?:must|may) not exceed|at most|up to|no more than|(?:a )?max(?: of| is| *:)?)`;
  const bound = String.raw`(?:${upper}|between 1 and|1 *(?:[-–—]|to)) *`;
  const patterns = [
    String.raw`(?<!\bmin(?:imum)? )\b${field} *(?:(?:is|are|must be|may be|can be|of|=|:) *)?(?:${bound})?${number}`,
    String.raw`\b${subject} *[:=]? *${bound}${number}`,
    String.raw`\b${upper} *${number} entr(?:y|ies) (?:per )?(?:batch|call)\b`,
    String.raw`(?<![\w.,+–—-])${number} entr(?:y|ies) (?:per )?batch (?:limit|max)\b`,
  ];
  return patterns.flatMap(pattern => Array.from(text.matchAll(new RegExp(pattern, 'gi')), match => match[1]));
}
