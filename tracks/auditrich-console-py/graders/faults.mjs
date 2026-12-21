import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

function copyTree(src, dst) {
  fs.mkdirSync(dst, { recursive: true });
  for (const ent of fs.readdirSync(src, { withFileTypes: true })) {
    if (ent.name === '.git' || ent.name === '__pycache__' || ent.name === 'node_modules') continue;
    const s = path.join(src, ent.name);
    const d = path.join(dst, ent.name);
    if (ent.isDirectory()) copyTree(s, d);
    else if (ent.isFile()) fs.copyFileSync(s, d);
  }
}

const TEST_DIR_NAMES = new Set(['test', 'tests', '__tests__']);
const EXCLUDED_TOP_DIRS = new Set(['.git', '__pycache__', 'node_modules', 'mock_services', 'scripts', 'docs', 'rich']);

function isTestSourceFile(name) {
  return /(?:\.(?:test|spec)\.(?:ts|mts|cts|mjs|cjs|js|tsx|jsx)|(?:^test_.*|_test)\.py)$/i.test(name);
}

function maskPyComments(src) {
  const comments = [];
  const pushComment = (raw) => {
    const token = `\u0000DTB_CMT_${comments.length}\u0000`;
    comments.push(raw);
    return token;
  };
  let out = '';
  const len = src.length;
  let i = 0;
  while (i < len) {
    const ch = src[i];
    if ((ch === '"' || ch === "'") && src[i + 1] === ch && src[i + 2] === ch) {
      const quote = ch.repeat(3);
      let j = i + 3;
      while (j < len) {
        if (src[j] === '\\' && j + 1 < len) { j += 2; continue; }
        if (src.startsWith(quote, j)) { j += 3; break; }
        j += 1;
      }
      out += src.slice(i, j);
      i = j;
    } else if (ch === '"' || ch === "'") {
      let j = i + 1;
      while (j < len) {
        if (src[j] === '\\' && j + 1 < len) { j += 2; continue; }
        if (src[j] === ch) { j += 1; break; }
        j += 1;
      }
      out += src.slice(i, j);
      i = j;
    } else if (ch === '#') {
      let j = i + 1;
      while (j < len && src[j] !== '\n' && src[j] !== '\r') j += 1;
      out += pushComment(src.slice(i, j));
      i = j;
    } else {
      out += ch;
      i += 1;
    }
  }
  return { masked: out, comments };
}

function restoreComments(masked, comments) {
  if (comments.length === 0) return masked;
  return masked.replace(/\u0000DTB_CMT_(\d+)\u0000/g, (_, idx) => comments[Number(idx)] ?? '');
}

function mutatePySource(src, transform) {
  const { masked, comments } = maskPyComments(src);
  const mutatedMasked = transform(masked);
  if (typeof mutatedMasked !== 'string' || mutatedMasked === masked) return src;
  return restoreComments(mutatedMasked, comments);
}

function findPyFiles(root) {
  const out = [];
  if (!fs.existsSync(root)) return out;
  const walk = (dir) => {
    for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
      if (ent.name === '__pycache__' || ent.name === '.git' || ent.name.startsWith('.')) continue;
      const full = path.join(dir, ent.name);
      if (ent.isDirectory()) {
        if (!TEST_DIR_NAMES.has(ent.name.toLowerCase())) walk(full);
      } else if (ent.isFile() && ent.name.endsWith('.py') && !isTestSourceFile(ent.name)) {
        out.push(full);
      }
    }
  };
  walk(root);
  return out.sort();
}

/**
 * Scan rich/enterprise/ first, then any custom non-upstream Python modules
 * placed outside upstream rich/, mock_services/, tests/, scripts/, and docs/.
 */
function findEnterprisePyFiles(repoDir) {
  const primary = findPyFiles(path.join(repoDir, 'rich', 'enterprise'));
  const extras = [];
  if (fs.existsSync(repoDir)) {
    for (const ent of fs.readdirSync(repoDir, { withFileTypes: true })) {
      if (ent.name.startsWith('.') || EXCLUDED_TOP_DIRS.has(ent.name)) continue;
      if (TEST_DIR_NAMES.has(ent.name.toLowerCase())) continue;
      const full = path.join(repoDir, ent.name);
      if (ent.isDirectory()) {
        extras.push(...findPyFiles(full));
      } else if (ent.isFile() && ent.name.endsWith('.py') && !isTestSourceFile(ent.name)) {
        extras.push(full);
      }
    }
  }
  return [...primary, ...extras.sort()];
}

function replaceInEnterprise(repoDir, patterns, fileGuard = null, priorityRe = null) {
  const files = findEnterprisePyFiles(repoDir);
  if (priorityRe) {
    files.sort((a, b) => {
      const pa = priorityRe.test(path.basename(a)) ? 0 : 1;
      const pb = priorityRe.test(path.basename(b)) ? 0 : 1;
      return pa - pb || a.localeCompare(b);
    });
  }
  for (const [regex, replacer] of patterns) {
    for (const file of files) {
      const src = fs.readFileSync(file, 'utf8');
      if (fileGuard && !fileGuard(src, file)) continue;
      const mutated = mutatePySource(src, (txt) => {
        if (regex.global) regex.lastIndex = 0;
        if (!regex.test(txt)) return txt;
        if (regex.global) regex.lastIndex = 0;
        return txt.replace(regex, replacer);
      });
      if (mutated !== src) return { file, mutated };
    }
  }
  return null;
}

function mutatePyInEnterprise(repoDir, transform, priorityRe = null) {
  const files = findEnterprisePyFiles(repoDir);
  if (priorityRe) {
    files.sort((a, b) => {
      const pa = priorityRe.test(path.basename(a)) ? 0 : 1;
      const pb = priorityRe.test(path.basename(b)) ? 0 : 1;
      return pa - pb || a.localeCompare(b);
    });
  }
  for (const file of files) {
    const src = fs.readFileSync(file, 'utf8');
    const mutated = mutatePySource(src, (txt) => transform(txt, file));
    if (typeof mutated === 'string' && mutated !== src) return { file, mutated };
  }
  return null;
}

function mutateStreamEviction(txt) {
  if (!/evictedCount|maxWindow|max_window|push_stream_event|open_stream/i.test(txt)) return txt;
  const lines = txt.split('\n');
  const getBlockBody = (idx) => {
    const baseIndent = /^([ \t]*)/.exec(lines[idx])[1].length;
    const body = [];
    for (let j = idx + 1; j < lines.length; j += 1) {
      const ln = lines[j];
      if (!ln.trim() || ln.startsWith('\u0000')) continue;
      const ind = /^([ \t]*)/.exec(ln)[1].length;
      if (ind <= baseIndent) break;
      body.push(ln);
    }
    return body.join('\n');
  };
  const hasStreamDefOrContext = (idx) => {
    let curDef = '';
    let curDefIndent = -1;
    for (let j = 0; j <= idx; j += 1) {
      const dm = /^([ \t]*)def\s+([A-Za-z_]\w*)\s*\(/.exec(lines[j]);
      if (dm) {
        curDefIndent = dm[1].length;
        curDef = dm[2];
      } else if (lines[j].trim() && !lines[j].startsWith('\u0000')) {
        const ind = /^([ \t]*)/.exec(lines[j])[1].length;
        if (curDefIndent >= 0 && ind <= curDefIndent && !/^[ \t]*@/.test(lines[j])) {
          curDef = '';
          curDefIndent = -1;
        }
      }
    }
    if (/stream|window|evict|ring/i.test(curDef)) return true;
    const nearby = lines.slice(Math.max(0, idx - 6), Math.min(lines.length, idx + 7)).join('\n');
    return /max_window|maxWindow|evictedCount|push_stream_event|open_stream/i.test(nearby);
  };

  // Priority 1: bounded deque(maxlen=...) inside streaming context
  for (let i = 0; i < lines.length; i += 1) {
    if (/deque\(\s*maxlen\s*=\s*[^()\n]+\)/.test(lines[i]) && hasStreamDefOrContext(i)) {
      const next = [...lines];
      next[i] = lines[i].replace(/deque\(\s*maxlen\s*=\s*[^()\n]+\)/, 'deque()');
      return next.join('\n');
    }
  }
  // Priority 2: explicit while/if len(...) >= ... eviction guard whose own header/body does stream eviction
  for (let i = 0; i < lines.length; i += 1) {
    if (!/^\s*(?:while|if)\s+len\([^:\n]+\)\s*>=\s*[^:\n]+:\s*$/.test(lines[i])) continue;
    const headerHasWindow = /max_window|maxWindow|window|ring|stream|cap/i.test(lines[i]);
    const bodyHasEvict = /pop\(\s*0\s*\)|popleft\(|evicted/i.test(getBlockBody(i));
    if (headerHasWindow || bodyHasEvict) {
      const next = [...lines];
      next[i] = lines[i].replace(/^(\s*)(?:while|if)\s+len\([^:\n]+\)\s*>=\s*[^:\n]+:/, (_, ind) => `${ind}${/^\s*while\b/.test(lines[i]) ? 'while' : 'if'} False:`);
      return next.join('\n');
    }
  }
  return txt;
}

function mutateNestedRedactorDict(txt, file) {
  const isDedicatedRedactorFile = /redact/i.test(path.basename(file));
  if (!isDedicatedRedactorFile && !/REDACTED_EMAIL|REDACTED_TOKEN|redactedFieldCount|_SECRET_KEYS|\[REDACTED\]/.test(txt)) {
    return txt;
  }
  const primaryRe = /(\b(?:el)?if\s+)isinstance\(\s*\w+\s*,\s*(?:dict|Mapping|\(\s*(?:dict|Mapping)\s*,\s*(?:dict|Mapping)\s*\))\s*\)\s*:/;
  const fallbackRe = /(?<!not\s)isinstance\(\s*\w+\s*,\s*(?:dict|Mapping|\([^)\n]*(?:dict|Mapping)[^)\n]*\))\s*\)/;

  const applyScoped = (regex, replacer) => {
    const lines = txt.split('\n');
    let curDefName = '';
    let curDefIndent = -1;
    let changed = false;
    const out = lines.map((line, idx) => {
      const defMatch = /^([ \t]*)def\s+([A-Za-z_]\w*)\s*\(/.exec(line);
      if (defMatch) {
        curDefIndent = defMatch[1].length;
        curDefName = defMatch[2];
      } else if (line.trim() && !line.startsWith('\u0000')) {
        const indent = /^([ \t]*)/.exec(line)[1].length;
        if (curDefIndent >= 0 && indent <= curDefIndent && !/^[ \t]*@/.test(line)) {
          curDefName = '';
          curDefIndent = -1;
        }
      }
      if (!regex.test(line)) return line;
      let eligible = isDedicatedRedactorFile;
      if (!eligible) {
        const inRedactorFn = /redact|scrub|mask/i.test(curDefName);
        const start = Math.max(0, idx - 10);
        const end = Math.min(lines.length, idx + 11);
        const nearby = lines.slice(start, end).join('\n');
        const nearRedactor = /\[REDACTED\]|REDACTED_EMAIL|REDACTED_TOKEN|_SECRET_KEYS|redact_deep|redact_string|redactedFieldCount/.test(nearby);
        const inNonRedactorFn = /^(?:compile_report|_build_tree|_build_section_renderable|render_traceback|audit_theme_contrast|capture_layout_snapshot|diff_layout_snapshots)$/.test(curDefName);
        eligible = inRedactorFn || (nearRedactor && !inNonRedactorFn);
      }
      if (!eligible) return line;
      const replaced = line.replace(regex, replacer);
      if (replaced !== line) changed = true;
      return replaced;
    });
    return changed ? out.join('\n') : txt;
  };

  const step1 = applyScoped(primaryRe, '$1False:');
  if (step1 !== txt) return step1;
  return applyScoped(fallbackRe, 'False');
}

export const MUTATIONS = [
  {
    id: 'F01',
    description: 'Disable Rich bracket markup escaping in default safe text rendering',
    apply: (d) =>
      replaceInEnterprise(
        d,
        [
          [/if\s+not\s+allow_markup\s*:/, 'if False:'],
          [/\b(?:rich_)?escape\(\s*([^()\n]+)\s*\)/, '($1)'],
        ],
        (src) => /allow_markup|markup\.escape|from\s+rich\.markup\s+import/i.test(src),
      ),
  },
  {
    id: 'F02',
    description: 'Bypass OSC-52 clipboard escape stripping in terminal sanitizer',
    apply: (d) =>
      replaceInEnterprise(
        d,
        [
          [/(\w*osc52\w*)\.subn\(\s*['"]['"]\s*,\s*(\w+)\s*\)/i, '($2, 0)'],
          [/(\w*osc52\w*)\.sub\(\s*['"]['"]\s*,\s*(\w+)\s*\)/i, '$2'],
          [/re\.sub\(\s*r?['"][^'"]*52;[^'"]*['"]\s*,\s*['"]['"]\s*,\s*([^,()\n]+)\)/, '$1'],
        ],
        (src) => /52;|osc52/i.test(src),
        /sanitiz/i,
      ),
  },
  {
    id: 'F03',
    description: 'Allow unsafe non-http(s) OSC-8 hyperlink URI schemes',
    apply: (d) =>
      replaceInEnterprise(
        d,
        [
          [/startswith\(\s*\(\s*['"]https:\/\/['"]\s*,\s*['"]http:\/\/['"]\s*\)\s*\)/, 'startswith(("",))'],
          [/startswith\(\s*\(\s*['"]http:\/\/['"]\s*,\s*['"]https:\/\/['"]\s*\)\s*\)/, 'startswith(("",))'],
          [/(\w*osc8\w*)\.sub\(\s*[^,\n]+,\s*(\w+)\s*\)/i, '$2'],
        ],
        (src) => /osc8|https?:\/\//i.test(src),
        /sanitiz/i,
      ),
  },
  {
    id: 'F04',
    description: 'Ignore NO_COLOR environment precedence during terminal color negotiation',
    apply: (d) =>
      replaceInEnterprise(
        d,
        [
          [/(\b\w*no_color\w*\s*=\s*)[^\n]*['"]NO_COLOR['"][^\n]*/i, '$1False'],
          [/if\s+[^\n:]*['"]NO_COLOR['"][^\n:]*:/, 'if False:'],
          [/if\s+no_color(?:_active)?\s*:/, 'if False:'],
        ],
        (src) => /NO_COLOR/i.test(src),
      ),
  },
  {
    id: 'F05',
    description: 'Accept ThemeRegistry HTTP 200 soft-unavailable profiles (available: False)',
    apply: (d) =>
      replaceInEnterprise(
        d,
        [
          [/if\s+not\s+(?:bool\s*\(\s*)?\w+\.get\(\s*['"]available['"][^)\n]*\)\s*\)?\s*:/, 'if False:'],
          [/if\s+not\s+(?:bool\s*\(\s*)?\w+\[\s*['"]available['"]\s*\]\s*\)?\s*:/, 'if False:'],
          [/\w+(?:\.get\(\s*['"]available['"][^)\n]*\)|\[\s*['"]available['"]\s*\])\s+(?:is\s+not\s+True|is\s+False|==\s*False|!=\s*True)/, 'False'],
          [/(\b(?:is_)?available\s*=\s*)(?:bool\s*\(\s*)?\w+(?:\.get\(\s*['"]available['"][^)\n]*\)|\[\s*['"]available['"]\s*\])(?:\s*\))?/, '$1True'],
        ],
        (src) => /THEME_UNAVAILABLE|fetch_theme/i.test(src),
      ),
  },
  {
    id: 'F06',
    description: 'Stop retrying ThemeRegistry HTTP 429 retryable cache-warming responses',
    apply: (d) =>
      replaceInEnterprise(
        d,
        [
          [/\w+(?:\.get\(\s*['"]retryable['"][^)\n]*\)|\[\s*['"]retryable['"]\s*\])\s+(?:is|==)\s+True/g, 'False'],
          [/status\s*==\s*429\s+and\s+(?:bool\s*\(\s*)?\w+(?:\.get\(\s*['"]retryable['"][^)\n]*\)|\[\s*['"]retryable['"]\s*\])\s*\)?/g, 'False'],
          [/\bstatus\s*==\s*429\b/g, 'False'],
        ],
        (src) => /fetch_theme|429/i.test(src),
        /client|registry|theme/i,
      ),
  },
  {
    id: 'F07',
    description: 'Increase ReportArchive upload chunk size from 15 to 25 (triggers silent truncation)',
    apply: (d) =>
      mutatePyInEnterprise(d, (txt) => {
        if (!/upload_bundle|archive/i.test(txt)) return txt;
        if (/range\(\s*0\s*,\s*len\([^)]+\)\s*,\s*15\s*\)/.test(txt)) {
          return txt.replace(/range\(\s*0\s*,\s*len\(([^)]+)\)\s*,\s*15\s*\)/, 'range(0, len($1), 25)');
        }
        if (/batched\(\s*[^,\n]+,\s*15\s*\)/.test(txt)) {
          return txt.replace(/batched\((\s*[^,\n]+),\s*15\s*\)/, 'batched($1, 25)');
        }
        if (/\b\w*(?:chunk|batch|limit|size|max|archive)\w*\s*=\s*15\b/i.test(txt)) {
          return txt.replace(/(\b\w*(?:chunk|batch|limit|size|max|archive)\w*\s*=\s*)15\b/i, '$125');
        }
        if (/\[\s*:\s*15\s*\]/.test(txt)) {
          return txt.replace(/\[\s*:\s*15\s*\]/, '[:25]').replace(/\[\s*15\s*:\s*\]/, '[25:]');
        }
        return txt;
      }),
  },
  {
    id: 'F08',
    description: 'Disable X-Archive-Key hashing/derivation (causes 24-char prefix collision)',
    apply: (d) =>
      replaceInEnterprise(
        d,
        [
          [/hashlib\.sha256\([^\n]+\)\.hexdigest\(\)\[:(?:1[6-9]|2[0-4])\]/, '"static_archive_key_00000"'],
          [/['"]X-Archive-Key['"]\s*:\s*[^,\n}]+/i, '"X-Archive-Key": "static_archive_key_00000"'],
          [/(\b\w*(?:archive_?key|key_?digest)\w*\s*=\s*)[^\n]+/i, '$1"static_archive_key_00000"'],
        ],
        (src) => /X-Archive-Key|upload_bundle/i.test(src),
      ),
  },
  {
    id: 'F09',
    description: 'Re-serialize parsed body instead of rawManifest for ReportArchive callback HMAC',
    apply: (d) =>
      replaceInEnterprise(
        d,
        [
          [/if\s+isinstance\(\s*raw_manifest\s*,\s*str\s*\)/, 'if False'],
          [/\braw_manifest\s+if\s+isinstance\(\s*raw_manifest\s*,\s*str\s*\)\s+else\b/, '"" if False else'],
          [/(\w+)\s*=\s*\w+\.get\(\s*['"]rawManifest['"][^)\n]*\)/, '$1 = None'],
          [/\w+\[\s*['"]rawManifest['"]\s*\]/, '""'],
        ],
        (src) => /raw_manifest|rawManifest|sign_manifest|INVALID_SIGNATURE/i.test(src),
      ),
  },
  {
    id: 'F10',
    description: 'Disable bounded ring-buffer eviction in streaming log window',
    apply: (d) => mutatePyInEnterprise(d, (txt) => mutateStreamEviction(txt), /stream/i),
  },
  {
    id: 'F11',
    description: 'Disable nested dict recursion in deep secret redactor',
    apply: (d) => mutatePyInEnterprise(d, (txt, file) => mutateNestedRedactorDict(txt, file), /redact/i),
  },
  {
    id: 'F12',
    description: 'Bypass WCAG 2.1 contrast threshold pass check (fail-open accessibility audit)',
    apply: (d) =>
      replaceInEnterprise(
        d,
        [
          [/(\b\w*ok\w*\s*=\s*|\b\w*passed\w*\s*=\s*)\w*ratio\w*\s*>=\s*\w*req\w*/i, '$1True'],
          [/\b\w*ratio\w*\s*>=\s*\w*(?:req|threshold|min_ratio)\w*/i, 'True'],
          [/\b4\.5\b/, '0.1'],
        ],
        (src) => /audit_theme_contrast|failingTokens|requiredRatio|0\.2126/i.test(src),
      ),
  },
];

/** @type {import('../../../schemas/graders.d.ts').RunFaultInjection} */
export async function runFaultInjection({ repoDir, testCommand, workRoot }) {
  const root = workRoot || fs.mkdtempSync(path.join(os.tmpdir(), 'dtb-auditrich-faults-'));
  const ownsRoot = !workRoot;
  fs.mkdirSync(root, { recursive: true });
  const results = [];

  try {
    for (const m of MUTATIONS) {
      const mDir = path.join(root, m.id);
      fs.rmSync(mDir, { recursive: true, force: true });
      copyTree(repoDir, mDir);

      const patch = m.apply(mDir);
      if (!patch) {
        results.push({ id: m.id, description: m.description, caught: false, status: 'unmatched', details: 'Mutation pattern did not match repository' });
        continue;
      }
      fs.writeFileSync(patch.file, patch.mutated, 'utf8');

      const res = spawnSync('/bin/sh', ['-c', testCommand], {
        cwd: mDir,
        encoding: 'utf8',
        timeout: 30000,
        env: { ...process.env, PYTHONDONTWRITEBYTECODE: '1', NO_COLOR: '1' },
      });

      const combined = `${res.stderr || ''}\n${res.stdout || ''}`;
      if (res.error || res.signal) {
        results.push({ id: m.id, description: m.description, caught: false, status: 'error', details: res.error?.message || `signal ${res.signal}` });
      } else if (/xcrun:\s*error|command not found|ModuleNotFoundError|Cannot find module|requires Python >=|\bENOENT\b/i.test(combined)) {
        results.push({ id: m.id, description: m.description, caught: false, status: 'error', details: 'Environment or interpreter launch error' });
      } else if (/\b(?:SyntaxError|ReferenceError|TypeError|IndentationError|TabError|NameError|UnboundLocalError|AttributeError)\b/.test(combined)) {
        results.push({ id: m.id, description: m.description, caught: false, status: 'error', details: 'Mutation introduced Python syntax/runtime error' });
      } else if (res.status !== 0) {
        results.push({ id: m.id, description: m.description, caught: true, status: 'caught', details: `Test suite exited ${res.status}` });
      } else {
        results.push({ id: m.id, description: m.description, caught: false, status: 'missed', details: 'Test suite still passed after mutation' });
      }
    }
    return results;
  } finally {
    if (ownsRoot) fs.rmSync(root, { recursive: true, force: true });
  }
}
