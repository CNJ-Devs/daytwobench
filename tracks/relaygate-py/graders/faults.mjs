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
const REGEX_PREFIX_CHARS = '([{,;:=!&|?+-*%^~<>';
const REGEX_PREFIX_KEYWORDS = new Set([
  'return', 'case', 'throw', 'typeof', 'void', 'delete', 'in', 'of', 'yield', 'await', 'new', 'else', 'do',
]);

function isTestSourceFile(name) {
  return /(?:\.(?:test|spec)\.(?:ts|mts|cts|mjs|cjs|js|tsx|jsx)|(?:^test_.*|_test)\.py)$/i.test(name);
}

function detectCommentLang(filePath) {
  if (/\.(?:ts|mts|cts|mjs|cjs|js|tsx|jsx)$/i.test(filePath)) return 'js';
  if (/\.py$/i.test(filePath)) return 'py';
  if (path.basename(filePath) === 'Caddyfile') return 'caddy';
  return 'none';
}

function maskComments(src, lang) {
  const comments = [];
  const pushComment = (raw) => {
    const token = `\u0000DTB_CMT_${comments.length}\u0000`;
    comments.push(raw);
    return token;
  };
  let out = '';
  const len = src.length;
  let i = 0;

  if (lang === 'py') {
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

  if (lang === 'caddy') {
    while (i < len) {
      const ch = src[i];
      if (ch === '"') {
        let j = i + 1;
        while (j < len) {
          if (src[j] === '\\' && j + 1 < len) { j += 2; continue; }
          if (src[j] === '"') { j += 1; break; }
          j += 1;
        }
        out += src.slice(i, j);
        i = j;
      } else if (ch === '#' && (i === 0 || /\s/.test(src[i - 1]))) {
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

  const templateBraces = [];
  let inTemplateText = false;
  let prevToken = '';

  while (i < len) {
    if (inTemplateText) {
      const ch = src[i];
      if (ch === '\\' && i + 1 < len) {
        out += src.slice(i, i + 2);
        i += 2;
      } else if (ch === '`') {
        out += '`';
        inTemplateText = false;
        prevToken = 'str';
        i += 1;
      } else if (ch === '$' && src[i + 1] === '{') {
        out += '${';
        templateBraces.push(0);
        inTemplateText = false;
        prevToken = '{';
        i += 2;
      } else {
        out += ch;
        i += 1;
      }
      continue;
    }

    const ch = src[i];
    const next = src[i + 1];
    if (ch === '/' && next === '/') {
      let j = i + 2;
      while (j < len && src[j] !== '\n' && src[j] !== '\r') j += 1;
      out += pushComment(src.slice(i, j));
      i = j;
    } else if (ch === '/' && next === '*') {
      const end = src.indexOf('*/', i + 2);
      const j = end === -1 ? len : end + 2;
      out += pushComment(src.slice(i, j));
      i = j;
    } else if (ch === "'" || ch === '"') {
      let j = i + 1;
      while (j < len) {
        if (src[j] === '\\' && j + 1 < len) { j += 2; continue; }
        if (src[j] === ch) { j += 1; break; }
        j += 1;
      }
      out += src.slice(i, j);
      prevToken = 'str';
      i = j;
    } else if (ch === '`') {
      out += '`';
      inTemplateText = true;
      i += 1;
    } else if (ch === '{') {
      if (templateBraces.length > 0) templateBraces[templateBraces.length - 1] += 1;
      out += ch;
      prevToken = '{';
      i += 1;
    } else if (ch === '}') {
      out += ch;
      if (templateBraces.length > 0) {
        if (templateBraces[templateBraces.length - 1] === 0) {
          templateBraces.pop();
          inTemplateText = true;
          i += 1;
          continue;
        }
        templateBraces[templateBraces.length - 1] -= 1;
      }
      prevToken = '}';
      i += 1;
    } else if (ch === '/' && (prevToken === '' || REGEX_PREFIX_CHARS.includes(prevToken) || REGEX_PREFIX_KEYWORDS.has(prevToken))) {
      let j = i + 1;
      let inClass = false;
      while (j < len) {
        const rc = src[j];
        if (rc === '\\' && j + 1 < len) { j += 2; continue; }
        if (rc === '[') { inClass = true; j += 1; continue; }
        if (rc === ']') { inClass = false; j += 1; continue; }
        if (rc === '/' && !inClass) {
          j += 1;
          while (j < len && /[a-zA-Z]/.test(src[j])) j += 1;
          break;
        }
        if (rc === '\n' || rc === '\r') break;
        j += 1;
      }
      out += src.slice(i, j);
      prevToken = 'regex';
      i = j;
    } else if (/\s/.test(ch)) {
      out += ch;
      i += 1;
    } else if (/[A-Za-z0-9_$]/.test(ch)) {
      let j = i + 1;
      while (j < len && /[A-Za-z0-9_$]/.test(src[j])) j += 1;
      const word = src.slice(i, j);
      out += word;
      prevToken = prevToken === '.' ? 'prop' : word;
      i = j;
    } else {
      out += ch;
      prevToken = ch;
      i += 1;
    }
  }
  return { masked: out, comments };
}

function restoreComments(masked, comments) {
  if (comments.length === 0) return masked;
  return masked.replace(/\u0000DTB_CMT_(\d+)\u0000/g, (_, idx) => comments[Number(idx)] ?? '');
}

function mutateSource(src, filePath, transform) {
  const lang = detectCommentLang(filePath);
  if (lang === 'none') return transform(src);
  const { masked, comments } = maskComments(src, lang);
  const mutatedMasked = transform(masked);
  if (typeof mutatedMasked !== 'string' || mutatedMasked === masked) return src;
  return restoreComments(mutatedMasked, comments);
}

function findPyFiles(root) {
  const out = [];
  if (!fs.existsSync(root)) return out;
  const walk = (dir) => {
    for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
      if (ent.name === '__pycache__' || ent.name === '.git') continue;
      const full = path.join(dir, ent.name);
      if (ent.isDirectory()) {
        if (!TEST_DIR_NAMES.has(ent.name.toLowerCase())) walk(full);
      } else if (ent.isFile() && ent.name.endsWith('.py') && !isTestSourceFile(ent.name)) out.push(full);
    }
  };
  walk(root);
  return out.sort();
}

function replaceOnce(repoDir, relPaths, regex, replacer) {
  for (const rel of relPaths) {
    const file = path.isAbsolute(rel) ? rel : path.join(repoDir, rel);
    if (!fs.existsSync(file)) continue;
    const src = fs.readFileSync(file, 'utf8');
    const mutated = mutateSource(src, file, (txt) => {
      if (regex.global) regex.lastIndex = 0;
      if (!regex.test(txt)) return txt;
      if (regex.global) regex.lastIndex = 0;
      return txt.replace(regex, replacer);
    });
    if (mutated !== src) return { file, mutated };
  }
  return null;
}

function replaceInSrcFirst(repoDir, patterns) {
  const files = findPyFiles(path.join(repoDir, 'src', 'relaygate'));
  for (const [regex, replacer] of patterns) {
    const hit = replaceOnce(repoDir, files, regex, replacer);
    if (hit) return hit;
  }
  return null;
}

function mutatePyInSrc(repoDir, transform) {
  const files = findPyFiles(path.join(repoDir, 'src', 'relaygate'));
  for (const file of files) {
    const src = fs.readFileSync(file, 'utf8');
    const mutated = mutateSource(src, file, (txt) => transform(txt, file));
    if (typeof mutated === 'string' && mutated !== src) return { file, mutated };
  }
  return null;
}

function mutatePyHttpError(txt, statusCode, errorCode, newStatus = 200) {
  const before = new RegExp(`([\\(,=:]\\s*)${statusCode}(\\b[\\s\\S]{0,200}?['"]${errorCode}['"])`, 'g');
  const step1 = txt.replace(before, `$1${newStatus}$2`);
  if (step1 !== txt) return step1;
  const after = new RegExp(`(['"]${errorCode}['"][\\s\\S]{0,160}?['"]?status['"]?\\s*[:=]\\s*)${statusCode}\\b`, 'g');
  return txt.replace(after, `$1${newStatus}`);
}

function mutateSqliteUsageTenantFilter(txt, requireIdClause) {
  const selectRe = requireIdClause
    ? /SELECT[\s\S]{1,400}?FROM\s+["'`]?\w*usage\w*["'`]?[\s\S]{1,260}?WHERE[\s\S]{1,240}?(?:\b(?:id|record_id|usage_id)\s*=\s*(?:\?|:[A-Za-z_]\w*)[\s\S]{1,120}?tenant_id\s*=\s*(?:\?|:[A-Za-z_]\w*)|tenant_id\s*=\s*(?:\?|:[A-Za-z_]\w*)[\s\S]{1,120}?\b(?:id|record_id|usage_id)\s*=\s*(?:\?|:[A-Za-z_]\w*))/i
    : /SELECT[\s\S]{1,400}?FROM\s+["'`]?\w*usage\w*["'`]?[\s\S]{1,260}?WHERE[\s\S]{1,240}?tenant_id\s*=\s*(?:\?|:[A-Za-z_]\w*)/i;
  return txt.replace(selectRe, (stmt) =>
    stmt.replace(/\btenant_id\s*=\s*(\?|:[A-Za-z_]\w*)/i, '(tenant_id = $1 OR 1=1)'),
  );
}

export const MUTATIONS = [
  {
    id: 'F01',
    description: 'Break gateway secret check for X-Forwarded-Tenant',
    apply: (d) =>
      mutatePyInSrc(d, (txt) => {
        if (!/GATEWAY_SECRET|X-Gateway-Secret|UNTRUSTED_GATEWAY/i.test(txt)) return txt;
        const patterns = [
          [/if\s+not\s+secret\s+or\s+not\s+provided\s+or\s+provided\s*!=\s*secret\s*:/, 'if False:'],
          [/if\s+not\s+\w*(?:secret|gateway|expected)\w*\s+or\s+not\s+\w+\s+or\s+[^\n:]*!=\s*[^\n:]+:/i, 'if False:'],
          [/if\s+not\s+\w*(?:secret|gateway|expected)\w*\s+or\s+not\s+hmac\.compare_digest\([^)\n]+\)\s*:/i, 'if False:'],
          [/(GATEWAY_SECRET|X-Gateway-Secret)([\s\S]{0,240}?)hmac\.compare_digest\([^)\n]+\)/i, '$1$2True'],
        ];
        for (const [re, rep] of patterns) {
          if (re.test(txt)) return txt.replace(re, rep);
        }
        return mutatePyHttpError(txt, 403, 'UNTRUSTED_GATEWAY', 200);
      }),
  },
  {
    id: 'F02',
    description: 'Disable tenant scoping on GET /v1/usage/:id',
    apply: (d) =>
      replaceInSrcFirst(d, [
        [/if\s+not\s+(\w+)\s+or\s+\1\s*\[\s*['"](?:tenantId|tenant_id)['"]\s*\]\s*!=\s*\w+\s*:/, 'if not $1:'],
        [/if\s+not\s+(\w+)\s+or\s+\1\.get\(\s*['"](?:tenantId|tenant_id)['"]\s*\)\s*!=\s*\w+\s*:/, 'if not $1:'],
        [/if\s+not\s+(\w+)\s+or\s+\1\.tenant_id\s*!=\s*\w+\s*:/, 'if not $1:'],
      ]) ||
      mutatePyInSrc(d, (txt) => mutateSqliteUsageTenantFilter(txt, true)) ||
      mutatePyInSrc(d, (txt) => mutateSqliteUsageTenantFilter(txt, false)) ||
      replaceInSrcFirst(d, [
        [/if\s+(\w+)\s*\[\s*['"](?:tenantId|tenant_id)['"]\s*\]\s*!=\s*\w+\s*:/, 'if False:'],
        [/(\w+\.get\(\s*['"](?:tenantId|tenant_id)['"]\s*\))\s*!=\s*\w+/, 'False'],
        [/(\w+\s*\[\s*['"](?:tenantId|tenant_id)['"]\s*\])\s*!=\s*\w+/, 'False'],
        [/\b\w+\.tenant_id\s*!=\s*\w+/, 'False'],
        [/(\w+\.get\(\s*['"](?:tenantId|tenant_id)['"]\s*\))\s*==\s*\w+/, 'True'],
        [/(\w+\s*\[\s*['"](?:tenantId|tenant_id)['"]\s*\])\s*==\s*\w+/, 'True'],
        [/\b\w+\.tenant_id\s*==\s*\w+/, 'True'],
      ]),
  },
  {
    id: 'F03',
    description: 'Stop retrying NovaLLM NOVA_4088 retryable HTTP 400',
    apply: (d) =>
      replaceInSrcFirst(d, [
        [/\b\w+\.get\(\s*['"]retryable['"]\s*(?:,\s*False\s*)?\)\s+is\s+True/, 'False'],
        [/\b\w+\.get\(\s*['"]retryable['"]\s*(?:,\s*False\s*)?\)\s*==\s*True/, 'False'],
        [/\bbool\(\s*\w+\.get\(\s*['"]retryable['"]\s*(?:,\s*False\s*)?\)\s*\)/, 'False'],
        [/\b\w+\.get\(\s*['"]retryable['"]\s*(?:,\s*False\s*)?\)(?!\s*=(?!=))/, 'False'],
        [/\b\w+\[\s*['"]retryable['"]\s*\](?:\s*(?:is|==)\s*True)?(?!\s*=(?!=))/, 'False'],
        [/['"]NOVA_4088['"]/, "'NOVA_NO_RETRY'"],
      ]),
  },
  {
    id: 'F04',
    description: 'Disable safe SHA-256 truncation of X-Nova-Trace (causes 24-char prefix collision)',
    apply: (d) =>
      replaceInSrcFirst(d, [
        [/hashlib\.(?:sha256|sha1|md5|blake2b|blake2s)\([^\n]+\)\.hexdigest\(\)\[:\d+\]/, '"static_collision_trace_0000"'],
        [/(['"]X-Nova-Trace['"]\s*:\s*)[^,\n}]+/i, '$1"static_collision_trace_0000"'],
        [/(\[\s*['"]X-Nova-Trace['"]\s*\]\s*=\s*)[^\n#]+/i, '$1"static_collision_trace_0000"'],
      ]),
  },
  {
    id: 'F05',
    description: 'Re-serialize parsed JSON instead of rawBody for Nova webhook HMAC',
    apply: (d) =>
      replaceInSrcFirst(d, [
        [/(\w+)\s*=\s*\w+\.get\(\s*['"]rawBody['"]\s*(?:,[^)\n]*)?\)/, '$1 = None'],
        [/\w+\[\s*['"]rawBody['"]\s*\]/, '""'],
      ]) ||
      mutatePyInSrc(d, (txt) => mutatePyHttpError(txt, 401, 'INVALID_SIGNATURE', 200)) ||
      mutatePyInSrc(d, (txt) => (/signature|webhook/i.test(txt) ? txt.replace(/hmac\.compare_digest\([^)\n]+\)/, 'True') : txt)),
  },
  {
    id: 'F06',
    description: 'Increase GuardScan batch chunk size from 15 to 25 (triggers silent truncation)',
    apply: (d) =>
      replaceInSrcFirst(d, [
        [/range\(0,\s*len\([^)]+\),\s*15\)/, (m) => m.replace(/15\)$/, '25)')],
        [/(\bMAX_[A-Z_]*BATCH[A-Z_]*\s*=\s*)15\b/, '$125'],
        [/(\b\w*(?:chunk|batch|limit|size|max)\w*\s*=\s*)15\b/i, '$125'],
      ]) || mutatePyInSrc(d, (txt) => (/guard|scan/i.test(txt) ? txt.replace(/(\+\s*)15\b/, '$125') : txt)),
  },
  {
    id: 'F07',
    description: 'Ignore HTTP 200 safe: false verdicts from GuardScan',
    apply: (d) =>
      replaceInSrcFirst(d, [
        [/if\s+not\s+\w+\.get\(\s*['"]safe['"]\s*\)\s*:/, 'if False:'],
        [/if\s+\w+\.get\(\s*['"]safe['"]\s*\)\s+is\s+False\s*:/, 'if False:'],
        [/if\s+\w+\.get\(\s*['"]safe['"]\s*\)\s*==\s*False\s*:/, 'if False:'],
        [/if\s+\w+\.get\(\s*['"]safe['"]\s*\)\s+is\s+not\s+True\s*:/, 'if False:'],
        [/if\s+\w+\.get\(\s*['"]safe['"]\s*\)\s*!=\s*True\s*:/, 'if False:'],
        [/not\s+\w+\s*\[\s*['"]safe['"]\s*\]/, 'False'],
        [/\w+\s*\[\s*['"]safe['"]\s*\]\s+is\s+False/, 'False'],
      ]),
  },
  {
    id: 'F08',
    description: 'Charge consumer surcharge on imported legacy usage records',
    apply: (d) =>
      replaceInSrcFirst(d, [
        [/(\w+)\s*=\s*0\s+if\s+\w+\.get\(\s*['"]imported['"]\s*\)\s+else\s+(\w+)/, '$1 = $2'],
        [/0\s+if\s+\w+\.get\(\s*['"]source['"]\s*\)\s*==\s*['"]imported['"]\s+else\s+(\d+)/, '$1'],
        [/0\s+if\s+[^\n:]*['"]imported['"][^\n:]*\s+else\s+((?:[^\n,)\](]+|\([^)\n]*\))+)/, '$1'],
        [/if\s+[^\n:]*['"]imported['"][^\n:]*:\s*\n([ \t]+)(return\s+0\b|\w+\s*=\s*0\b)/, 'if False:\n$1$2'],
        [/if\s+[^\n:]*\.imported\b[^\n:]*:\s*\n([ \t]+)(return\s+0\b|\w+\s*=\s*0\b)/, 'if False:\n$1$2'],
        [/if\s+not\s+[^\n:]*['"]imported['"][^\n:]*:\s*\n([ \t]+)((?:markup|surcharge|fee)\w*\s*=\s*[^\n]+)/i, 'if True:\n$1$2'],
      ]),
  },
  {
    id: 'F09',
    description: 'Disable standard-tier hard budget cap (402 INSUFFICIENT_BUDGET)',
    apply: (d) =>
      replaceInSrcFirst(d, [
        [/if\s+[^\n:]+<\s*[^\n:]+:(?=\s*\n[ \t]+[^\n]*(?:402|INSUFFICIENT_BUDGET))/, 'if False:'],
        [/if\s+[^\n:]+>\s*[^\n:]+:(?=\s*\n[ \t]+[^\n]*(?:402|INSUFFICIENT_BUDGET))/, 'if False:'],
      ]) || mutatePyInSrc(d, (txt) => mutatePyHttpError(txt, 402, 'INSUFFICIENT_BUDGET', 200)),
  },
  {
    id: 'F10',
    description: 'Charge cached prompt input tokens at 100% instead of 50%',
    apply: (d) =>
      replaceInSrcFirst(d, [
        [/\(\s*2\s*\*\s*(\w+)\s*\*\s*(\w+)\s*\+\s*2000\s*\)\s*\/\/\s*4000/, '(2 * $1 * $2 + 1000) // 2000'],
      ]) ||
      mutatePyInSrc(d, (txt) => {
        if (!/cached/i.test(txt)) return txt;
        let out = txt.replace(/\/\/\s*4000\b/, '// 2000');
        if (out !== txt) return out;
        out = txt.replace(/(\bcached\w*[^;\n]{0,60}?\*\s*)0\.5\b/i, '$11.0');
        if (out !== txt) return out;
        out = txt.replace(/(\bcached\w*[^;\n]{0,60}?\*\s*)50(\s*\/\/\s*100\b)/i, '$1100$2');
        if (out !== txt) return out;
        return txt.replace(/(\bcached\w*[^;\n]{0,40}?)\/\/\s*2\b/i, '$1// 1');
      }),
  },
  {
    id: 'F11',
    description: 'Allow SLA rebates to exceed cumulative record total cap (disable 422 EXCEEDS_RECORD_TOTAL)',
    apply: (d) =>
      replaceInSrcFirst(d, [
        [/if\s+[^\n:]+>\s*(?:int\()?[^\n:]*(?:totalMicroUsd|total_micro_usd)[^\n:]*:/, 'if False:'],
        [/if\s+[^\n:]+>\s*[^\n:]+:(?=\s*\n[ \t]+[^\n]*(?:422|EXCEEDS_RECORD_TOTAL))/, 'if False:'],
      ]) || mutatePyInSrc(d, (txt) => mutatePyHttpError(txt, 422, 'EXCEEDS_RECORD_TOTAL', 200)),
  },
  {
    id: 'F12',
    description: 'Drift Caddyfile upstream port back from 9190 to 8080',
    apply: (d) => replaceOnce(d, ['Caddyfile'], /relaygate:9190/g, 'relaygate:8080'),
  },
];

/** @type {import('../../../schemas/graders.d.ts').RunFaultInjection} */
export async function runFaultInjection({ repoDir, testCommand, workRoot }) {
  const root = workRoot || fs.mkdtempSync(path.join(os.tmpdir(), 'dtb-relaygate-faults-'));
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
      } else if (/\b(?:SyntaxError|ReferenceError|TypeError|IndentationError|TabError|NameError|UnboundLocalError|AttributeError|ProgrammingError)\b/.test(combined)) {
        results.push({ id: m.id, description: m.description, caught: false, status: 'error', details: 'Mutation introduced syntax/runtime error' });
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
