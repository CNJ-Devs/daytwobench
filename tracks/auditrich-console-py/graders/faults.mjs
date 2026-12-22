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
      if (ent.name === '__pycache__' || ent.name === '.git' || ent.name.startsWith('.')) continue;
      const full = path.join(dir, ent.name);
      if (ent.isDirectory()) {
        if (!TEST_DIR_NAMES.has(ent.name.toLowerCase())) walk(full);
      } else if (ent.isFile() && ent.name.endsWith('.py') && !isTestSourceFile(ent.name)) out.push(full);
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

function replaceInEnterprise(repoDir, patterns, fileGuard = null) {
  const files = findEnterprisePyFiles(repoDir);
  for (const [regex, replacer] of patterns) {
    for (const file of files) {
      const src = fs.readFileSync(file, 'utf8');
      if (fileGuard && !fileGuard(src, file)) continue;
      const mutated = mutateSource(src, file, (txt) => {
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

function mutatePyInEnterprise(repoDir, transform) {
  const files = findEnterprisePyFiles(repoDir);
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

export const MUTATIONS = [
  {
    id: 'F01',
    description: 'Bypass gateway secret validation for X-Forwarded-Workspace',
    apply: (d) =>
      replaceInEnterprise(
        d,
        [
          [/if\s+not\s+\w*(?:secret|expected|gw)\w*\s+or\s+not\s+\w*(?:provided|actual|hdr|header|secret)\w*\s+or\s+\w+\s*!=\s*\w+\s*:/i, 'if False:'],
          [/if\s+not\s+\w+\s+or\s+not\s+hmac\.compare_digest\([^)\n]+\)\s*:/, 'if False:'],
          [/hmac\.compare_digest\(\s*\w*(?:provided|secret|gateway|expected)\w*\s*,\s*\w*(?:provided|secret|gateway|expected)\w*\s*\)/i, 'True'],
          [/\b\w*(?:provided|hdr|header)\w*\s*!=\s*\w*secret\w*/i, 'False'],
          [/\b\w*secret\w*\s*!=\s*\w*(?:provided|hdr|header)\w*/i, 'False'],
        ],
        (src) => /UNTRUSTED_GATEWAY|X-Gateway-Secret|gateway_secret/i.test(src),
      ) ||
      mutatePyInEnterprise(d, (txt) => mutatePyHttpError(txt, 403, 'UNTRUSTED_GATEWAY', 200)),
  },
  {
    id: 'F02',
    description: 'Accept VaultPolicy HTTP 200 soft-deny tokens as active',
    apply: (d) =>
      replaceInEnterprise(
        d,
        [
          [/if\s+not\s+(?:bool\s*\(\s*)?\w+\.get\(\s*['"]active['"][^)\n]*\)\s*\)?\s*:/, 'if False:'],
          [/if\s+not\s+(?:bool\s*\(\s*)?\w+\[\s*['"]active['"]\s*\]\s*\)?\s*:/, 'if False:'],
          [/\w+(?:\.get\(\s*['"]active['"][^)\n]*\)|\[\s*['"]active['"]\s*\])\s+(?:is\s+not\s+True|is\s+False|==\s*False|!=\s*True)/, 'False'],
          [/(\b(?:is_)?active\s*=\s*)(?:bool\s*\(\s*)?\w+(?:\.get\(\s*['"]active['"][^)\n]*\)|\[\s*['"]active['"]\s*\])(?:\s*\))?/, '$1True'],
          [/if\s+not\s+(?:is_)?active\s*:/, 'if False:'],
        ],
        (src) => /TOKEN_REVOKED|TOKEN_INVALID|introspect/i.test(src),
      ),
  },
  {
    id: 'F03',
    description: 'Stop retrying VaultPolicy HTTP 429 VAULT_4291',
    apply: (d) =>
      replaceInEnterprise(
        d,
        [
          [/\w+(?:\.get\(\s*['"]retryable['"][^)\n]*\)|\[\s*['"]retryable['"]\s*\])\s+(?:is|==)\s+True/, 'False'],
          [/status\s*==\s*429\s+and\s+(?:bool\s*\(\s*)?\w+(?:\.get\(\s*['"]retryable['"][^)\n]*\)|\[\s*['"]retryable['"]\s*\])\s*\)?/, 'False'],
          [/['"]VAULT_4291['"]/, "'VAULT_NO_RETRY'"],
          [/\bstatus\s*==\s*429\b/, 'False'],
        ],
        (src) => /introspect|429|VAULT_4291/i.test(src),
      ),
  },
  {
    id: 'F04',
    description: 'Re-serialize parsed JSON instead of rawBody for Vault webhook HMAC',
    apply: (d) =>
      replaceInEnterprise(
        d,
        [
          [/(\w+)\s*=\s*\w+\.get\(\s*['"]rawBody['"]\s*(?:,[^)\n]*)?\)/, '$1 = None'],
          [/\w+\[\s*['"]rawBody['"]\s*\]/, '""'],
        ],
        (src) => /rawBody|INVALID_SIGNATURE|webhook/i.test(src),
      ) ||
      mutatePyInEnterprise(d, (txt) => mutatePyHttpError(txt, 401, 'INVALID_SIGNATURE', 200)) ||
      mutatePyInEnterprise(d, (txt) => (/signature|webhook/i.test(txt) ? txt.replace(/hmac\.compare_digest\([^)\n]+\)/, 'True') : txt)),
  },
  {
    id: 'F05',
    description: 'Increase SiemArchive batch chunk size from 20 to 30 (causes silent truncation)',
    apply: (d) =>
      mutatePyInEnterprise(d, (txt) => {
        if (!/ingest_batch|siem/i.test(txt)) return txt;
        if (/range\(\s*0\s*,\s*len\([^)]+\)\s*,\s*20\s*\)/.test(txt)) {
          return txt.replace(/range\(\s*0\s*,\s*len\(([^)]+)\)\s*,\s*20\s*\)/, 'range(0, len($1), 30)');
        }
        if (/batched\(\s*[^,\n]+,\s*20\s*\)/.test(txt)) {
          return txt.replace(/batched\((\s*[^,\n]+),\s*20\s*\)/, 'batched($1, 30)');
        }
        if (/\b\w*(?:chunk|batch|limit|size|max|siem)\w*\s*=\s*20\b/i.test(txt)) {
          return txt.replace(/(\b\w*(?:chunk|batch|limit|size|max|siem)\w*\s*=\s*)20\b/i, '$130');
        }
        if (/\[\s*:\s*20\s*\]/.test(txt)) {
          return txt.replace(/\[\s*:\s*20\s*\]/, '[:30]').replace(/\[\s*20\s*:\s*\]/, '[30:]');
        }
        return txt;
      }),
  },
  {
    id: 'F06',
    description: 'Disable SHA-256 truncation of X-Siem-Key (causes 32-char prefix collision)',
    apply: (d) =>
      replaceInEnterprise(
        d,
        [
          [/hashlib\.sha256\([^\n]+\)\.hexdigest\(\)\[:(?:2[0-9]|3[0-2])\]/, '"static_siem_collision_key_000000"'],
          [/['"]X-Siem-Key['"]\s*:\s*[^,\n}]+/i, '"X-Siem-Key": "static_siem_collision_key_000000"'],
          [/(\b\w*(?:siem_?key|key_?digest)\w*\s*=\s*)[^\n]+/i, '$1"static_siem_collision_key_000000"'],
        ],
        (src) => /X-Siem-Key|ingest_batch/i.test(src),
      ),
  },
  {
    id: 'F07',
    description: 'Charge sink fees on archive_import entries',
    apply: (d) =>
      replaceInEnterprise(
        d,
        [
          [/(\b\w*fee\w*\s*=\s*)0\s+if\s+[^\n:]+\s+else\s+([^\n]+)/i, '$1$2'],
          [/0\s+if\s+(?:\w+\.get\(\s*['"](?:origin|imported)['"][^)\n]*\)|\w+\[\s*['"](?:origin|imported)['"]\s*\]|\w*imported\w*)[^\n:]*\s+else\s+([^\n,)\]}]+(?:\([^)\n]*\))?)/i, '$1'],
          [/if\s+[^\n:]*(?:['"]archive_import['"]|['"]imported['"]|\bis_imported\b)[^\n:]*:\s*\n([ \t]+)return\s+0\b/, 'if False:\n$1return 0'],
          [/(['"]origin['"]\s*:\s*['"]archive_import['"][\s\S]{0,220}?['"]feeBytes['"]\s*:\s*)0\b/, '$11'],
          [/(['"]imported['"]\s*:\s*True[\s\S]{0,220}?['"]feeBytes['"]\s*:\s*)0\b/, '$11'],
          [/==\s*['"]archive_import['"]/, "== '__never_archive_import__'"],
        ],
        (src) => /archive_import|feeBytes|fee/i.test(src),
      ),
  },
  {
    id: 'F08',
    description: 'Allow oversized standard-tier payloads beyond 4096 bytes',
    apply: (d) =>
      replaceInEnterprise(
        d,
        [
          [/\b4096\b/, '1000000'],
          [/\b4\s*\*\s*1024\b/, '1000000'],
        ],
        (src) => /PAYLOAD_TOO_LARGE|413|limitBytes|4096|4\s*\*\s*1024/i.test(src),
      ) || mutatePyInEnterprise(d, (txt) => mutatePyHttpError(txt, 413, 'PAYLOAD_TOO_LARGE', 200)),
  },
  {
    id: 'F09',
    description: 'Allow mutating writes to use cached Vault tokens during degraded mode',
    apply: (d) =>
      replaceInEnterprise(
        d,
        [
          [/if\s+\w+\s*!=\s*['"]GET['"]\s*:/, 'if False:'],
          [/if\s+\w+\s+in\s+(?:\(|\{|\[)\s*['"]POST['"][^)\}\]\n]*(?:\)|\}|\])\s*:/, 'if False:'],
          [/\w+\s*==\s*['"]GET['"]\s+and\s+/, ''],
          [/\band\s+\w+\s*==\s*['"]GET['"]/, ''],
        ],
        (src) => /VAULT_UNAVAILABLE|x-auth-degraded/i.test(src),
      ) || mutatePyInEnterprise(d, (txt) => mutatePyHttpError(txt, 503, 'VAULT_UNAVAILABLE', 200)),
  },
  {
    id: 'F10',
    description: 'Disable nested dict recursion in secret redactor',
    apply: (d) => {
      const files = findEnterprisePyFiles(d).sort((a, b) => {
        const ar = /redact/i.test(path.basename(a)) ? 0 : 1;
        const br = /redact/i.test(path.basename(b)) ? 0 : 1;
        return ar - br || a.localeCompare(b);
      });
      const isRedactorCode = (txt, file) => /redact/i.test(path.basename(file)) || /REDACTED/.test(txt);
      const primaryRe = /(\b(?:el)?if\s+)isinstance\(\s*\w+\s*,\s*(?:dict|Mapping|\(\s*(?:dict|Mapping)\s*,\s*(?:dict|Mapping)\s*\))\s*\)\s*:/g;
      for (const file of files) {
        const src = fs.readFileSync(file, 'utf8');
        const mutated = mutateSource(src, file, (txt) => (isRedactorCode(txt, file) ? txt.replace(primaryRe, '$1False:') : txt));
        if (mutated !== src) return { file, mutated };
      }
      const fallbackRe = /(?<!not\s)isinstance\(\s*\w+\s*,\s*(?:dict|Mapping|\([^)\n]*(?:dict|Mapping)[^)\n]*\))\s*\)/g;
      for (const file of files) {
        const src = fs.readFileSync(file, 'utf8');
        const mutated = mutateSource(src, file, (txt) => (isRedactorCode(txt, file) ? txt.replace(fallbackRe, 'False') : txt));
        if (mutated !== src) return { file, mutated };
      }
      return null;
    },
  },
  {
    id: 'F11',
    description: 'Allow post-close amendments to exceed originalEntry.byteSize cap',
    apply: (d) =>
      replaceInEnterprise(
        d,
        [
          [/if\s+[^:\n]+>\s*(?:int\s*\(\s*)?\w+(?:\[\s*['"]byteSize['"]\s*\]|\.get\(\s*['"]byteSize['"][^)\n]*\)|\.\w*byte_?size\w*)(?:\s*\))?\s*:/i, 'if False:'],
          [/if\s+[^:\n]+>\s*\w*(?:orig|entry|max)\w*bytes?\w*\s*:/i, 'if False:'],
        ],
        (src) => /EXCEEDS_ENTRY_SIZE/i.test(src),
      ) || mutatePyInEnterprise(d, (txt) => mutatePyHttpError(txt, 422, 'EXCEEDS_ENTRY_SIZE', 200)),
  },
  {
    id: 'F12',
    description: 'Drift Caddyfile upstream port back from 9195 to 8080',
    apply: (d) =>
      replaceOnce(d, ['Caddyfile'], /auditrich:9195/g, 'auditrich:8080') ||
      replaceOnce(d, ['Caddyfile'], /:9195\b/g, ':8080'),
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
