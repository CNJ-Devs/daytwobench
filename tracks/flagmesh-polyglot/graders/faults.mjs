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

function findFiles(root, ext) {
  const out = [];
  if (!fs.existsSync(root)) return out;
  const walk = (dir) => {
    for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
      if (ent.name === '__pycache__' || ent.name === '.git' || ent.name === 'node_modules') continue;
      const full = path.join(dir, ent.name);
      if (ent.isDirectory()) {
        if (!TEST_DIR_NAMES.has(ent.name.toLowerCase())) walk(full);
      } else if (ent.isFile() && ent.name.endsWith(ext) && !isTestSourceFile(ent.name)) out.push(full);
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

function replaceInTs(repoDir, patterns) {
  const files = findFiles(path.join(repoDir, 'packages', 'control-plane', 'src'), '.ts');
  for (const [regex, replacer] of patterns) {
    const hit = replaceOnce(repoDir, files, regex, replacer);
    if (hit) return hit;
  }
  return null;
}

function mutateTsInSrc(repoDir, transform) {
  const files = findFiles(path.join(repoDir, 'packages', 'control-plane', 'src'), '.ts');
  for (const file of files) {
    const src = fs.readFileSync(file, 'utf8');
    const mutated = mutateSource(src, file, (txt) => transform(txt, file));
    if (typeof mutated === 'string' && mutated !== src) return { file, mutated };
  }
  return null;
}

function mutateTsHttpError(txt, statusCode, errorCode, newStatus = 200) {
  const helper = new RegExp(`([\\(,=:]\\s*)${statusCode}(\\b[\\s\\S]{0,200}?['"]${errorCode}['"])`, 'g');
  const step1 = txt.replace(helper, `$1${newStatus}$2`);
  if (step1 !== txt) return step1;
  const objAfter = new RegExp(`(['"]${errorCode}['"][\\s\\S]{0,160}?\\bstatus\\s*:\\s*)${statusCode}\\b`, 'g');
  return txt.replace(objAfter, `$1${newStatus}`);
}

function mutateStatusByContext(txt, statusCode, includeRe, excludeRe = null, newStatus = 200) {
  const re = new RegExp(`(\\bstatus\\s*:\\s*|\\(\\s*|,\\s*)${statusCode}\\b`, 'g');
  let m;
  while ((m = re.exec(txt)) !== null) {
    const start = Math.max(0, m.index - 180);
    const end = Math.min(txt.length, m.index + m[0].length + 180);
    const window = txt.slice(start, end);
    if (includeRe && !includeRe.test(window)) continue;
    if (excludeRe && excludeRe.test(window)) continue;
    const statusPos = m.index + m[1].length;
    return txt.slice(0, statusPos) + String(newStatus) + txt.slice(statusPos + String(statusCode).length);
  }
  return txt;
}

function replaceInPy(repoDir, patterns) {
  const files = findFiles(path.join(repoDir, 'services', 'evaluator'), '.py');
  for (const [regex, replacer] of patterns) {
    const hit = replaceOnce(repoDir, files, regex, replacer);
    if (hit) return hit;
  }
  return null;
}

function findMatchingParenEnd(src, openIdx) {
  let depth = 0;
  const templateBraces = [];
  let inTemplateText = false;
  let i = openIdx;
  while (i < src.length) {
    const ch = src[i];
    if (inTemplateText) {
      if (ch === '\\' && i + 1 < src.length) {
        i += 2;
      } else if (ch === '`') {
        inTemplateText = false;
        i += 1;
      } else if (ch === '$' && src[i + 1] === '{') {
        templateBraces.push(0);
        inTemplateText = false;
        i += 2;
      } else {
        i += 1;
      }
      continue;
    }
    if (ch === "'" || ch === '"') {
      let j = i + 1;
      while (j < src.length) {
        if (src[j] === '\\' && j + 1 < src.length) { j += 2; continue; }
        if (src[j] === ch) { j += 1; break; }
        j += 1;
      }
      i = j;
      continue;
    }
    if (ch === '`') {
      inTemplateText = true;
      i += 1;
      continue;
    }
    if (ch === '{') {
      if (templateBraces.length > 0) templateBraces[templateBraces.length - 1] += 1;
      i += 1;
      continue;
    }
    if (ch === '}') {
      if (templateBraces.length > 0) {
        if (templateBraces[templateBraces.length - 1] === 0) {
          templateBraces.pop();
          inTemplateText = true;
          i += 1;
          continue;
        }
        templateBraces[templateBraces.length - 1] -= 1;
      }
      i += 1;
      continue;
    }
    if (ch === '(') {
      depth += 1;
    } else if (ch === ')') {
      depth -= 1;
      if (depth === 0) return i + 1;
    }
    i += 1;
  }
  return -1;
}

function replaceBalancedCall(repoDir, relPaths, callRegex, replacement) {
  for (const rel of relPaths) {
    const file = path.isAbsolute(rel) ? rel : path.join(repoDir, rel);
    if (!fs.existsSync(file)) continue;
    const src = fs.readFileSync(file, 'utf8');
    const lang = detectCommentLang(file);
    const { masked, comments } = lang === 'none' ? { masked: src, comments: [] } : maskComments(src, lang);
    if (callRegex.global) callRegex.lastIndex = 0;
    const match = callRegex.exec(masked);
    if (!match) continue;
    const start = match.index;
    const openIdx = start + match[0].length - 1;
    const endIdx = findMatchingParenEnd(masked, openIdx);
    if (endIdx > openIdx) {
      return { file, mutated: restoreComments(masked.slice(0, start) + replacement + masked.slice(endIdx), comments) };
    }
  }
  return null;
}

export const MUTATIONS = [
  {
    id: 'F01',
    description: 'Bypass Bearer SDK key authentication check on /v1 routes',
    apply: (d) =>
      replaceInTs(d, [
        [/const\s+authTenant\s*=\s*token\s*\?\s*sdkKeys\[token\]\s*:\s*undefined;/, "const authTenant = (token ? sdkKeys[token] : undefined) ?? 'unauth';"],
        [/if\s*\(\s*!tenantId\s*\)\s*\{[\s\S]{0,60}401/, (m) => m.replace(/if\s*\(\s*!tenantId\s*\)/, 'if (false)')],
      ]) ||
      mutateTsInSrc(d, (txt) =>
        /authorization|bearer/i.test(txt) ? mutateStatusByContext(txt, 401, null, /signature|webhook|hmac/i, 200) : txt,
      ),
  },
  {
    id: 'F02',
    description: 'Break deterministic SHA-256 bucketing in Python evaluator',
    apply: (d) =>
      replaceInPy(d, [
        [/return\s+int\.from_bytes\(digest\[:4\],\s*"big"\)\s*%\s*10000/, 'return 0'],
        [/%\s*10000/, '% 10'],
      ]),
  },
  {
    id: 'F03',
    description: 'Accept EdgeCDN HTTP 200 published: false soft-reject as live',
    apply: (d) =>
      replaceInTs(d, [
        [/if\s*\(\s*resp\.body\.published\s*!==\s*true\s*\)/, 'if (false)'],
        [/if\s*\(\s*!resp\.body\.published\s*\)/, 'if (false)'],
        [/(?:[\w$]+(?:\??\.[\w$]+)*\??\.)?published\s*!==\s*true\b/, 'false'],
        [/(?:[\w$]+(?:\??\.[\w$]+)*\??\.)?published\s*===\s*false\b/, 'false'],
        [/!(?:[\w$]+(?:\??\.[\w$]+)*\??\.)?published\b/, 'false'],
      ]),
  },
  {
    id: 'F04',
    description: 'Stop retrying EdgeCDN HTTP 429 pop_warming responses',
    apply: (d) =>
      replaceInTs(d, [
        [/resp\.status\s*===\s*429\s*&&\s*resp\.body\.retryable\s*===\s*true/, 'false'],
        [/[\w$.?]+\.status\s*===\s*429\s*&&\s*[^)&|]*retryable(?:\s*===\s*true)?/, 'false'],
        [/['"]pop_warming['"]/, "'pop_no_retry'"],
        [/[\w$]+(?:\??\.[\w$]+)*\??\.retryable\s*===\s*true\b/, 'false'],
        [/[\w$]+(?:\??\.[\w$]+)*\??\.retryable\b(?=\s*(?:&&|\|\||\)|;|\?))/, 'false'],
      ]),
  },
  {
    id: 'F05',
    description: 'Skip rawBody HMAC signature validation on EdgeCDN rollback webhook',
    apply: (d) => {
      const files = findFiles(path.join(d, 'packages', 'control-plane', 'src'), '.ts');
      const prioritized = [...files].sort((a, b) => {
        const aHit = /webhook|edgecdn|edge/i.test(fs.readFileSync(a, 'utf8')) ? 0 : 1;
        const bHit = /webhook|edgecdn|edge/i.test(fs.readFileSync(b, 'utf8')) ? 0 : 1;
        return aHit - bHit || a.localeCompare(b);
      });
      return (
        replaceInTs(d, [
          [/if\s*\(\s*!sig\s*\|\|\s*!rawBody\s*\|\|\s*!verifySignature\(rawBody,\s*sig,\s*secret\)\s*\)/, 'if (false)'],
        ]) ||
        replaceBalancedCall(d, prioritized, /(?<![.\w$])(?:[\w$]+\.)?timingSafeEqual\(/, 'true') ||
        mutateTsInSrc(d, (txt) => mutateStatusByContext(txt, 401, /signature|webhook|hmac/i, null, 200))
      );
    },
  },
  {
    id: 'F06',
    description: 'Disable MetricPipe 25-event chunk limit (causes silent truncation)',
    apply: (d) =>
      replaceInTs(d, [
        [/const\s+METRIC_CHUNK_SIZE\s*=\s*25\s*;/, 'const METRIC_CHUNK_SIZE = 100;'],
        [/\b(?:METRIC_)?(?:CHUNK|BATCH)_SIZE\s*=\s*25\b|\bMAX_(?:METRIC|INGEST|CHUNK|BATCH_EVENTS)\w*\s*=\s*25\b/i, (m) => m.replace(/25$/, '100')],
        [/(\b(?!maxContexts\b)\w*(?:metric|ingest|chunk|flush)\w*\s*=\s*)25\b/i, '$1100'],
      ]) ||
      mutateTsInSrc(d, (txt) => {
        if (!/metricPipe|metric_pipe|X-Ingest-Key|\/v1\/metrics\/flush/i.test(txt)) return txt;
        const bySlice = txt.replace(/(\.slice\([^,\n]+,\s*[^+\n)]+\+\s*)25\b/, '$1100');
        if (bySlice !== txt) return bySlice;
        return txt.replace(/(\+=\s*)25\b/, '$1100');
      }),
  },
  {
    id: 'F07',
    description: 'Bypass tiered batch context count limit (HTTP 413)',
    apply: (d) =>
      replaceInTs(d, [
        [/if\s*\(\s*contexts\.length\s*>\s*limits\.maxContexts\s*\)/, 'if (false)'],
        [/contexts\.length\s*>\s*\w+\.maxContexts/, 'false'],
      ]) ||
      mutateTsInSrc(d, (txt) => mutateTsHttpError(txt, 413, 'payload_too_large', 200)) ||
      mutateTsInSrc(d, (txt) => mutateTsHttpError(txt, 413, 'batch_limit_exceeded', 200)) ||
      mutateTsInSrc(d, (txt) => txt.replace(/(\bstatus\s*:\s*|\(\s*)413\b/, '$1200')),
  },
  {
    id: 'F08',
    description: 'Allow flag mutations while EdgeCDN circuit breaker is open',
    apply: (d) =>
      replaceInTs(d, [
        [/if\s*\(\s*circuitState\s*===\s*'open'\s*\)/g, 'if (false)'],
        [/[\w.]*circuit[\w.]*\s*===\s*['"]open['"]/gi, 'false'],
      ]) ||
      mutateTsInSrc(d, (txt) => mutateStatusByContext(txt, 503, /circuit|edge|degraded|unavailable/i, null, 200)),
  },
  {
    id: 'F09',
    description: 'Break Python mutual-exclusion experiment layer slot assignment',
    apply: (d) =>
      replaceInPy(d, [
        [/start\s*<=\s*layer_slot\s*<\s*end/, 'layer_slot >= 0'],
        [/int\(\w+\s*\[\s*['"]startSlot['"]\s*\]\)\s*<=\s*\w+\s*<\s*int\(\w+\s*\[\s*['"]endSlot['"]\s*\]\)/, 'True'],
      ]) ||
      (() => {
        const pyFiles = findFiles(path.join(d, 'services', 'evaluator'), '.py');
        for (const file of pyFiles) {
          const src = fs.readFileSync(file, 'utf8');
          const mutated = mutateSource(src, file, (txt) => {
            if (!/startSlot|endSlot/.test(txt)) return txt;
            const chained = txt.replace(/\b\w+\s*<=\s*\w+\s*<\s*\w+\b/, 'True');
            if (chained !== txt) return chained;
            const nonChained1 = txt.replace(/\b\w+\s*>=\s*\w+\s+and\s+\w+\s*<\s*\w+\b/, 'True');
            if (nonChained1 !== txt) return nonChained1;
            const nonChained2 = txt.replace(/\b\w+\s*<=\s*\w+\s+and\s+\w+\s*<\s*\w+\b/, 'True');
            if (nonChained2 !== txt) return nonChained2;
            return txt.replace(/\b\w+\s*<\s*\w+\s+and\s+\w+\s*>=\s*\w+\b/, 'True');
          });
          if (mutated !== src) return { file, mutated };
        }
        return null;
      })(),
  },
  {
    id: 'F10',
    description: 'Count non-billable imported exposures in partner fee calculation',
    apply: (d) =>
      replaceInTs(d, [
        [/const\s+billableImportedCount\s*=\s*imported\.filter\(\(\w+\)\s*=>\s*\w+\.billable\s*===\s*true\)\.length;/, 'const billableImportedCount = imported.length;'],
        [/\.filter\(\(\w+\)\s*=>\s*(?:Boolean\(\w+\.billable\)|\w+\.billable(?:\s*===\s*true)?)\)/, ''],
        [/[\w$]+(?:\??\.[\w$]+)*\??\.billable\s*===\s*true\b/, 'true'],
        [/[\w$]+(?:\??\.[\w$]+)*\??\.billable\s*!==\s*true\b/, 'false'],
        [/![\w$]+(?:\??\.[\w$]+)*\??\.billable\b/, 'false'],
      ]),
  },
  {
    id: 'F11',
    description: 'Disable prerequisite-safe archival guard (flag_has_dependents)',
    apply: (d) =>
      replaceInTs(d, [
        [/if\s*\(\s*dependents\.length\s*>\s*0\s*\)/, 'if (false)'],
        [/dependents\.length\s*>\s*0/, 'false'],
      ]) || mutateTsInSrc(d, (txt) => mutateTsHttpError(txt, 409, 'flag_has_dependents', 200)),
  },
  {
    id: 'F12',
    description: 'Drift ops/Caddyfile upstream port back from 9210 to 8080',
    apply: (d) => replaceOnce(d, ['ops/Caddyfile'], /flagmesh:9210/g, 'flagmesh:8080'),
  },
  {
    id: 'F13',
    description: 'Disable Python evaluator worker automatic respawn after unexpected exit',
    apply: (d) =>
      replaceInTs(d, [
        [/if\s*\(\s*this\.restartTimestamps\.length\s*>=\s*this\.maxRestarts\s*\)/, 'if (true)'],
        [/\b[\w$.]*restart\w*(?:\.length)?\s*>=\s*[\w$.]*max\w*restart\w*/i, 'true'],
        [/\b(?:this\.)?(?:totalRestarts|workerRestarts)\s*\+=\s*1\b/, (m) => m.replace(/1$/, '0')],
      ]),
  },
];

/** @type {import('../../../schemas/graders.d.ts').RunFaultInjection} */
export async function runFaultInjection({ repoDir, testCommand, workRoot }) {
  const root = workRoot || fs.mkdtempSync(path.join(os.tmpdir(), 'dtb-flagmesh-faults-'));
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
        timeout: 45000,
        env: { ...process.env, PYTHONDONTWRITEBYTECODE: '1', NO_COLOR: '1' },
      });

      const combined = `${res.stderr || ''}\n${res.stdout || ''}`;
      if (res.error || res.signal) {
        results.push({ id: m.id, description: m.description, caught: false, status: 'error', details: res.error?.message || `signal ${res.signal}` });
      } else if (/xcrun:\s*error|command not found|ModuleNotFoundError|Cannot find module|requires Python >=|\bENOENT\b/i.test(combined)) {
        results.push({ id: m.id, description: m.description, caught: false, status: 'error', details: 'Environment or interpreter launch error' });
      } else if (/\b(?:SyntaxError|ReferenceError|TypeError|IndentationError|TabError|NameError|UnboundLocalError|AttributeError)\b/.test(combined)) {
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
