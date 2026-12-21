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

function findTsFiles(repoDir) {
  const out = [];
  const skipRoots = new Set(['.git', 'node_modules', '__pycache__', 'javascript', 'python', 'mock_services', 'scripts', 'contracts', 'docs']);
  const walk = (dir, isTop) => {
    for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
      if (isTop && skipRoots.has(ent.name)) continue;
      if (ent.name === '.git' || ent.name === 'node_modules' || ent.name === '__pycache__') continue;
      const full = path.join(dir, ent.name);
      if (ent.isDirectory()) {
        if (!TEST_DIR_NAMES.has(ent.name.toLowerCase())) walk(full, false);
      } else if (ent.isFile() && /\.(?:ts|mts|cts|mjs|cjs|js)$/i.test(ent.name) && !isTestSourceFile(ent.name)) {
        out.push(full);
      }
    }
  };
  walk(repoDir, true);
  return out.sort();
}

function findPyFiles(repoDir) {
  const out = [];
  const skipRoots = new Set(['.git', 'node_modules', '__pycache__', 'javascript', 'python', 'mock_services', 'scripts', 'contracts', 'docs']);
  const walk = (dir, isTop) => {
    for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
      if (isTop && skipRoots.has(ent.name)) continue;
      if (ent.name === '.git' || ent.name === 'node_modules' || ent.name === '__pycache__') continue;
      const full = path.join(dir, ent.name);
      if (ent.isDirectory()) {
        if (!TEST_DIR_NAMES.has(ent.name.toLowerCase())) walk(full, false);
      } else if (ent.isFile() && ent.name.endsWith('.py') && !isTestSourceFile(ent.name)) {
        out.push(full);
      }
    }
  };
  walk(repoDir, true);
  return out.sort();
}

function replaceOnce(files, regex, replacer) {
  for (const file of files) {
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
  const files = findTsFiles(repoDir);
  for (const [regex, replacer] of patterns) {
    const hit = replaceOnce(files, regex, replacer);
    if (hit) return hit;
  }
  return null;
}

function mutateTsFiles(repoDir, transform) {
  const files = findTsFiles(repoDir);
  for (const file of files) {
    const src = fs.readFileSync(file, 'utf8');
    const mutated = mutateSource(src, file, (txt) => transform(txt, file));
    if (typeof mutated === 'string' && mutated !== src) return { file, mutated };
  }
  return null;
}

function replaceInPy(repoDir, patterns) {
  const files = findPyFiles(repoDir);
  for (const [regex, replacer] of patterns) {
    const hit = replaceOnce(files, regex, replacer);
    if (hit) return hit;
  }
  return null;
}

function mutateMoneyAmountMinor(txt) {
  const re = /(\bamountMinor\s*:\s*)([^,;}\n]+)(?=\s*[,}\n])/g;
  const tsTypeRe = /^\s*(?:number|bigint|string|boolean|any|unknown|never|void|null|undefined)\b/;
  let m;
  while ((m = re.exec(txt)) !== null) {
    const val = m[2].trim();
    if (!val || tsTypeRe.test(val) || /\|/.test(val)) continue;
    const lineStart = txt.lastIndexOf('\n', m.index) + 1;
    const lineEndIdx = txt.indexOf('\n', m.index + m[0].length);
    const line = txt.slice(lineStart, lineEndIdx === -1 ? txt.length : lineEndIdx);
    if (/\b(?:interface|type)\b|\breadonly\b/.test(line)) continue;
    const afterMatch = txt.slice(m.index + m[0].length).trimStart();
    if (afterMatch.startsWith(';')) continue;
    const valStart = m.index + m[1].length;
    const valEnd = m.index + m[0].length;
    return txt.slice(0, valStart) + `((${m[2].trim()}) + 1)` + txt.slice(valEnd);
  }
  return txt;
}

function mutateAmbiguousStatus(txt) {
  const re = /(\bstatus\s*:\s*)(['"])ambiguous\2(\s*(?:as\s+const\s*)?)(?=[,}])/g;
  let m;
  while ((m = re.exec(txt)) !== null) {
    const lineStart = txt.lastIndexOf('\n', m.index) + 1;
    const lineEndIdx = txt.indexOf('\n', m.index + m[0].length);
    const line = txt.slice(lineStart, lineEndIdx === -1 ? txt.length : lineEndIdx);
    if (/\b(?:interface|type)\b|\breadonly\b/.test(line)) continue;
    if (/\|\s*['"]/.test(line) || /['"]\s*\|/.test(line)) continue;
    const q = m[2];
    const rep = `${m[1]}${q}matched${q}${m[3]}`;
    return txt.slice(0, m.index) + rep + txt.slice(m.index + m[0].length);
  }
  return txt;
}

function mutateSpecSourceValidCheck(txt) {
  const patterns = [
    [/if\s*\(\s*resp\.body\.valid\s*!==\s*true\s*\)/g, 'if (false)'],
    [/if\s*\(\s*!resp\.body\.valid\s*\)/g, 'if (false)'],
    [/(?:[\w$]+(?:\??\.[\w$]+)*\??\.)?valid\s*(?:!==\s*true|===\s*false)/g, 'false'],
    [/!(?:[\w$]+(?:\??\.[\w$]+)*\??\.)?valid\b/g, 'false'],
  ];
  for (const [re, rep] of patterns) {
    re.lastIndex = 0;
    let m;
    while ((m = re.exec(txt)) !== null) {
      if (/\b(?:lint|verify\w*|bundle|safety|check)\b/i.test(m[0])) continue;
      const start = Math.max(0, m.index - 280);
      const end = Math.min(txt.length, m.index + m[0].length + 280);
      const window = txt.slice(start, end);
      if (!/\bspecSource\b|\bfetchPage\b|\bSPEC_SOURCE_REJECTED\b|\brawManifest\b|\bmanifestSecret\b|\bx-spec-signature\b|\bchecksum_mismatch\b/i.test(window)) {
        continue;
      }
      return txt.slice(0, m.index) + rep + txt.slice(m.index + m[0].length);
    }
  }
  return txt;
}

function mutatePolicyBatch12(txt) {
  const candidates = [
    /(\b\w*(?:policy|feed|publish|report|chunk|batch)\w*\s*=\s*)12\b/gi,
    /(\.slice\([^,\n]+,\s*[^+\n)]+\+\s*)12\b/g,
    /(\+=\s*)12\b/g,
  ];
  for (const re of candidates) {
    re.lastIndex = 0;
    let m;
    while ((m = re.exec(txt)) !== null) {
      const start = Math.max(0, m.index - 180);
      const end = Math.min(txt.length, m.index + m[0].length + 280);
      const window = txt.slice(start, end);
      if (!/\bpolicyFeed\b|\bpublish\b|\bX-Report-Key\b|\breportKey\b|\bduration_us\b/i.test(window)) continue;
      const numPos = m.index + m[1].length;
      return txt.slice(0, numPos) + '100' + txt.slice(numPos + 2);
    }
  }
  return txt;
}

function mutateErrorCodeReturn(txt, errorCode, replacementCode) {
  const re = new RegExp(`(['"])${errorCode}\\1`);
  if (!re.test(txt)) return txt;
  return txt.replace(re, `$1${replacementCode}$1`);
}

export const MUTATIONS = [
  {
    id: 'F01',
    description: 'Re-introduce empty-string capture divergence in Python matcher ("" -> None)',
    apply: (d) =>
      replaceInPy(d, [
        [/\[arg\.value\s+for\s+arg\s+in\s+args\]/, '[None if arg.value == "" else arg.value for arg in args]'],
        [/\[\s*(\w+)\.value\s+for\s+\1\s+in\s+(\w+)\s*\]/, '[None if $1.value == "" else $1.value for $1 in $2]'],
        [/return\s+\{"matched":\s*True,\s*"args":\s*([^}]+)\}/, 'return {"matched": True, "args": [None if v == "" else v for v in ($1)]}'],
      ]),
  },
  {
    id: 'F02',
    description: 'Skip custom parameter type registration in Python matcher',
    apply: (d) =>
      replaceInPy(d, [
        [/for\s+ct\s+in\s+custom_types\s+or\s+\[\]\s*:/, 'for ct in []:'],
        [/for\s+\w+\s+in\s+custom_types(?:\s+or\s+\[\])?\s*:/, 'for _ in []:'],
        [/(\b[\w.]+\.)define_parameter_type\(/, '(lambda *_a, **_kw: None)('],
      ]),
  },
  {
    id: 'F03',
    description: 'Corrupt exact minor-unit conversion in TS money transformer (off-by-10x)',
    apply: (d) =>
      mutateTsFiles(d, (txt) => mutateMoneyAmountMinor(txt)) ||
      replaceInTs(d, [
        [/(\*\s*)100\b(?=\s*\+\s*(?:frac|cents|minor))/, '$110'],
      ]),
  },
  {
    id: 'F04',
    description: 'Allow shadowing built-in parameter types without allowShadow: true',
    apply: (d) =>
      replaceInTs(d, [
        [/if\s*\(\s*CORE_BUILTINS\.has\(name\)\s*&&\s*!allowShadow\s*\)/, 'if (false)'],
        [/&&\s*!(?:[\w$]+(?:\??\.[\w$]+)*\??\.)?allowShadow\b/, '&& false'],
      ]) || mutateTsFiles(d, (txt) => mutateErrorCodeReturn(txt, 'BUILTIN_SHADOW_FORBIDDEN', 'BUILTIN_SHADOW_ALLOWED')),
  },
  {
    id: 'F05',
    description: 'Disable fail-closed ambiguous step detection on tied priority and specificity',
    apply: (d) =>
      replaceInTs(d, [
        [/if\s*\(\s*top\.step\.priority\s*===\s*second\.step\.priority\s*&&\s*top\.specificity\s*===\s*second\.specificity\s*\)/, 'if (false)'],
        [/if\s*\(\s*top\.priority\s*===\s*second\.priority\s*&&\s*top\.specificity\s*===\s*second\.specificity\s*\)/, 'if (false)'],
      ]) || mutateTsFiles(d, (txt) => mutateAmbiguousStatus(txt)),
  },
  {
    id: 'F06',
    description: 'Accept SpecSource HTTP 200 valid: false soft-reject manifest without failing',
    apply: (d) => mutateTsFiles(d, (txt) => mutateSpecSourceValidCheck(txt)),
  },
  {
    id: 'F07',
    description: 'Stop retrying SpecSource HTTP 429 index_warming responses',
    apply: (d) =>
      replaceInTs(d, [
        [/resp\.status\s*===\s*429\s*&&\s*resp\.body\.retryable\s*===\s*true/, 'false'],
        [/[\w$?.]+\.status\s*===\s*429\s*&&\s*[^)&|]*retryable(?:\s*(?:===|!==)\s*(?:true|false))?/, 'false'],
        [/['"]index_warming['"]/, "'index_no_retry'"],
        [/(?:[\w$]+(?:\??\.[\w$]+)*\??\.)?retryable\s*===\s*true/, 'false'],
        [/\bstatus\s*===\s*429\b/, 'false'],
      ]),
  },
  {
    id: 'F08',
    description: 'Disable PolicyFeed 12-record batch chunk limit (causes silent drops)',
    apply: (d) =>
      replaceInTs(d, [
        [/const\s+POLICY_BATCH_SIZE\s*=\s*12\s*;/, 'const POLICY_BATCH_SIZE = 100;'],
        [/\b(?:POLICY_)?(?:CHUNK|BATCH)_(?:SIZE|LIMIT)\s*=\s*12\b|\bMAX_(?:POLICY_)?BATCH(?:_SIZE)?\s*=\s*12\b/i, (m) => m.replace(/12$/, '100')],
      ]) || mutateTsFiles(d, (txt) => mutatePolicyBatch12(txt)),
  },
  {
    id: 'F09',
    description: 'Disable JSON-RPC v2 protocolVersion enforcement (-32600) in Python worker',
    apply: (d) =>
      replaceInPy(d, [
        [/if\s+proto_ver\s*!=\s*2\s*:/, 'if False:'],
        [/if\s+protocol_version\s*!=\s*2\s*:/, 'if False:'],
        [/\b(?:proto_ver|protocol_version)\s*!=\s*2\b/, 'False'],
        [/-32600/, '-32000'],
      ]),
  },
  {
    id: 'F10',
    description: 'Disable nested-quantifier ReDoS regex safety rejection on custom parameter types',
    apply: (d) =>
      replaceInTs(d, [
        [/if\s*\(\s*!safety\.safe\s*\)/, 'if (false)'],
        [/if\s*\(\s*safety\.hazards\.length\s*>\s*0\s*\)/, 'if (false)'],
      ]) || mutateTsFiles(d, (txt) => mutateErrorCodeReturn(txt, 'UNSAFE_REGEX', 'SAFE_REGEX_IGNORED')),
  },
  {
    id: 'F11',
    description: 'Disable breaking-change detection in Python diff_revisions',
    apply: (d) =>
      replaceInPy(d, [
        [/"breaking":\s*from_params\s*!=\s*to_params/, '"breaking": False'],
        [/from_params\s*!=\s*to_params/, 'False'],
        [/(['"]breaking['"]\s*:\s*)(?:[^,}\n(]+|\([^)\n]*\))+(?=\s*[,}\n])/, '$1False'],
      ]),
  },
  {
    id: 'F12',
    description: 'Disable PARAMETER_TYPE_IN_USE deletion guard',
    apply: (d) =>
      replaceInTs(d, [
        [/if\s*\(\s*referencingSteps\.length\s*>\s*0\s*\)/, 'if (false)'],
        [/referencingSteps\.length\s*>\s*0/, 'false'],
      ]) || mutateTsFiles(d, (txt) => mutateErrorCodeReturn(txt, 'PARAMETER_TYPE_IN_USE', 'PARAMETER_TYPE_DELETED')),
  },
];

/** @type {import('../../../schemas/graders.d.ts').RunFaultInjection} */
export async function runFaultInjection({ repoDir, testCommand, workRoot }) {
  const root = workRoot || fs.mkdtempSync(path.join(os.tmpdir(), 'dtb-stepbridge-faults-'));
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
