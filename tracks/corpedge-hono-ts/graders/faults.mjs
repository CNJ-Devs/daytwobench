import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

function copyTree(src, dst) {
  fs.rmSync(dst, { recursive: true, force: true });
  fs.mkdirSync(dst, { recursive: true });
  for (const ent of fs.readdirSync(src, { withFileTypes: true })) {
    if (ent.name === '.git' || ent.name === 'node_modules') continue;
    const s = path.join(src, ent.name);
    const d = path.join(dst, ent.name);
    if (ent.isDirectory()) copyTree(s, d);
    else fs.copyFileSync(s, d);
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

function listEnterpriseSourceFiles(repoDir) {
  const roots = [
    path.join(repoDir, 'src', 'enterprise'),
    path.join(repoDir, 'enterprise'),
    path.join(repoDir, 'lib'),
  ];
  const out = [];
  const seen = new Set();
  const walk = (dir) => {
    const entries = fs.readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name));
    for (const ent of entries) {
      const full = path.join(dir, ent.name);
      if (ent.isDirectory()) {
        if (!TEST_DIR_NAMES.has(ent.name.toLowerCase())) walk(full);
      } else if (
        ent.isFile() &&
        /\.(?:ts|mts|cts|mjs|cjs|js)$/i.test(ent.name) &&
        !isTestSourceFile(ent.name) &&
        !seen.has(full)
      ) {
        seen.add(full);
        out.push(full);
      }
    }
  };
  for (const root of roots) {
    if (fs.existsSync(root) && fs.statSync(root).isDirectory()) walk(root);
  }
  return out;
}

function firstMatchingFile(files, transform) {
  for (const file of files) {
    const orig = fs.readFileSync(file, 'utf8');
    const mutated = mutateSource(orig, file, transform);
    if (typeof mutated === 'string' && mutated !== orig) return { file, orig, mutated };
  }
  return null;
}

function allMatchingFiles(files, transform) {
  const patches = [];
  for (const file of files) {
    const orig = fs.readFileSync(file, 'utf8');
    const mutated = mutateSource(orig, file, transform);
    if (typeof mutated === 'string' && mutated !== orig) patches.push({ file, orig, mutated });
  }
  if (patches.length === 0) return null;
  if (patches.length === 1) return patches[0];
  return { multi: true, patches };
}

function findBalancedParenEnd(text, openIdx) {
  let depth = 0;
  let inTemplateText = false;
  const templateBraces = [];
  const len = text.length;
  for (let i = openIdx; i < len; i += 1) {
    const ch = text[i];
    if (inTemplateText) {
      if (ch === '\\' && i + 1 < len) { i += 1; continue; }
      if (ch === '`') { inTemplateText = false; continue; }
      if (ch === '$' && text[i + 1] === '{') {
        templateBraces.push(0);
        inTemplateText = false;
        i += 1;
      }
      continue;
    }
    if (ch === "'" || ch === '"') {
      i += 1;
      while (i < len) {
        if (text[i] === '\\' && i + 1 < len) { i += 2; continue; }
        if (text[i] === ch) break;
        i += 1;
      }
      continue;
    }
    if (ch === '`') {
      inTemplateText = true;
      continue;
    }
    if (ch === '{' && templateBraces.length > 0) {
      templateBraces[templateBraces.length - 1] += 1;
      continue;
    }
    if (ch === '}' && templateBraces.length > 0) {
      if (templateBraces[templateBraces.length - 1] === 0) {
        templateBraces.pop();
        inTemplateText = true;
      } else {
        templateBraces[templateBraces.length - 1] -= 1;
      }
      continue;
    }
    if (ch === '(') {
      depth += 1;
    } else if (ch === ')') {
      depth -= 1;
      if (depth === 0) return i + 1;
    }
  }
  return -1;
}

function replaceBalancedCallsInText(txt, callRegex, replacement) {
  const re = new RegExp(callRegex.source, callRegex.flags.includes('g') ? callRegex.flags : `${callRegex.flags}g`);
  let out = '';
  let lastIdx = 0;
  let match;
  while ((match = re.exec(txt)) !== null) {
    const start = match.index;
    const openIdx = start + match[0].length - 1;
    const endIdx = findBalancedParenEnd(txt, openIdx);
    if (endIdx <= openIdx) continue;
    const prefix = match[1] ?? '';
    out += txt.slice(lastIdx, start) + prefix + replacement;
    lastIdx = endIdx;
    re.lastIndex = endIdx;
  }
  return lastIdx === 0 ? txt : out + txt.slice(lastIdx);
}

function replaceBalancedCall(files, callRegex, replacement) {
  for (const file of files) {
    if (!fs.existsSync(file)) continue;
    const orig = fs.readFileSync(file, 'utf8');
    const lang = detectCommentLang(file);
    const { masked, comments } = lang === 'none' ? { masked: orig, comments: [] } : maskComments(orig, lang);
    if (callRegex.global) callRegex.lastIndex = 0;
    const match = callRegex.exec(masked);
    if (!match) continue;
    const start = match.index;
    const openIdx = start + match[0].length - 1;
    const endIdx = findBalancedParenEnd(masked, openIdx);
    if (endIdx > openIdx) {
      const mutated = restoreComments(masked.slice(0, start) + replacement + masked.slice(endIdx), comments);
      return { file, orig, mutated };
    }
  }
  return null;
}

function mutateHttpError(txt, statusCode, errorCode, newStatus = 200) {
  let out = txt;
  const honoJson = new RegExp(`(c\\.json\\(\\s*\\{[^{}]*errorCode\\s*:\\s*['"]${errorCode}['"][^{}]*\\}\\s*,\\s*)${statusCode}\\b`, 'g');
  out = out.replace(honoJson, `$1${newStatus}`);
  const helperObj = new RegExp(`\\b${statusCode}(\\s*,\\s*\\{[^{}]*errorCode\\s*:\\s*['"]${errorCode}['"])`, 'g');
  out = out.replace(helperObj, `${newStatus}$1`);
  const helperArgs = new RegExp(`([,(]\\s*)${statusCode}(\\s*,\\s*['"]${errorCode}['"])`, 'g');
  out = out.replace(helperArgs, `$1${newStatus}$2`);
  const helperArgsRev = new RegExp(`(['"]${errorCode}['"]\\s*,\\s*)${statusCode}\\b`, 'g');
  out = out.replace(helperArgsRev, `$1${newStatus}`);
  const flatObj = new RegExp(`(status\\s*:\\s*)${statusCode}(\\s*,\\s*errorCode\\s*:\\s*['"]${errorCode}['"])`, 'g');
  out = out.replace(flatObj, `$1${newStatus}$2`);
  const obj = new RegExp(`(status\\s*:\\s*)${statusCode}(\\b[\\s\\S]{0,160}?errorCode\\s*:\\s*['"]${errorCode}['"])`, 'g');
  out = out.replace(obj, `$1${newStatus}$2`);
  const objRev = new RegExp(`(errorCode\\s*:\\s*['"]${errorCode}['"][\\s\\S]{0,160}?status\\s*:\\s*)${statusCode}\\b`, 'g');
  out = out.replace(objRev, `$1${newStatus}`);
  return out;
}

const MUTATIONS = [
  {
    id: 'F01-tenant-isolation',
    description: 'Break cross-tenant resource isolation check in src/enterprise/',
    apply: (repoDir) =>
      allMatchingFiles(listEnterpriseSourceFiles(repoDir), (txt) => {
        let out = txt.replace(/([a-zA-Z_$][\w$.]*\.tenantId\s*!==\s*[a-zA-Z_$][\w$.]*)/g, 'false /* mutated */');
        out = out.replace(/([a-zA-Z_$][\w$.]*\.tenantId\s*===\s*[a-zA-Z_$][\w$.]*)/g, 'true /* mutated */');
        return out;
      }),
  },
  {
    id: 'F02-gateway-secret',
    description: 'Bypass UNTRUSTED_GATEWAY secret guard in src/enterprise/',
    apply: (repoDir) =>
      allMatchingFiles(listEnterpriseSourceFiles(repoDir), (txt) => {
        const byStatus = mutateHttpError(txt, 403, 'UNTRUSTED_GATEWAY', 200);
        if (byStatus !== txt) return byStatus;
        return txt.replace(/if\s*\(\s*![\w$.]*gatewaySecret\b/, 'if (false');
      }),
  },
  {
    id: 'F03-iam-soft-deny',
    description: 'Accept HTTP 200 active: false tokens from LegacyIAM',
    apply: (repoDir) =>
      firstMatchingFile(listEnterpriseSourceFiles(repoDir), (txt) => {
        if (/![a-zA-Z_$][\w$.?]*\.active\b/.test(txt)) return txt.replace(/![a-zA-Z_$][\w$.?]*\.active\b/, 'false /* mutated */');
        if (/!Boolean\([^)\n]*\.active\)/.test(txt)) return txt.replace(/!Boolean\([^)\n]*\.active\)/, 'false /* mutated */');
        if (/\.active\s*===\s*false/.test(txt)) return txt.replace(/\.active\s*===\s*false/, '.active === null');
        if (/\.active\s*!==\s*true/.test(txt)) return txt.replace(/\.active\s*!==\s*true/, '.active === null');
        if (/\[['"]active['"]\]\s*!==\s*true/.test(txt)) return txt.replace(/\[['"]active['"]\]\s*!==\s*true/, "['active'] === null");
        if (/\[['"]active['"]\]\s*===\s*false/.test(txt)) return txt.replace(/\[['"]active['"]\]\s*===\s*false/, "['active'] === null");
        if (/(?:introspect|TOKEN_INVALID|TOKEN_REVOKED)/.test(txt)) {
          if (/\bif\s*\(\s*!active\b/.test(txt)) return txt.replace(/\bif\s*\(\s*!active\b/, 'if (false /* mutated */');
          if (/\bactive\s*!==\s*true\b/.test(txt)) return txt.replace(/\bactive\s*!==\s*true\b/, 'false /* mutated */');
          if (/\bactive\s*===\s*false\b/.test(txt)) return txt.replace(/\bactive\s*===\s*false\b/, 'false /* mutated */');
        }
        return txt;
      }),
  },
  {
    id: 'F04-iam-4291-retry',
    description: 'Disable LegacyIAM IAM_4291 / retryable 429 retry',
    apply: (repoDir) =>
      allMatchingFiles(listEnterpriseSourceFiles(repoDir), (txt) => {
        let out = txt;
        if (/['"]IAM_4291['"]/.test(out)) out = out.replace(/['"]IAM_4291['"]/g, "'IAM_NO_RETRY'");
        if (/\.retryable\s*===\s*true/.test(out)) out = out.replace(/\.retryable\s*===\s*true/g, '.retryable === false');
        if (/\.retryable\s*!==\s*false/.test(out)) out = out.replace(/\.retryable\s*!==\s*false/g, '.retryable === false');
        if (out === txt) {
          out = out.replace(/\b[a-zA-Z_$][\w$]*(?:\??\.[a-zA-Z_$][\w$]*)*\??\.retryable\b(?!\s*=[^=])/g, 'false /* mutated */');
        }
        if (out === txt && /introspect|legacyIam/i.test(txt)) {
          out = out.replace(/(status\s*===\s*)429\b/g, '$1499');
        }
        return out;
      }),
  },
  {
    id: 'F05-iam-webhook-signature',
    description: 'Bypass LegacyIAM webhook X-IAM-Signature check',
    apply: (repoDir) => {
      const files = listEnterpriseSourceFiles(repoDir);
      const hit = firstMatchingFile(files, (txt) => {
        const byStatus = mutateHttpError(txt, 401, 'INVALID_SIGNATURE', 200);
        if (byStatus !== txt) return byStatus;
        return txt.replace(/if\s*\(\s*!verify\w*Signature\([^)]*\)\s*\)/, 'if (false)');
      });
      if (hit) return hit;
      const prioritized = [...files].sort((a, b) => {
        const aHit = /webhook|signature|iam/i.test(fs.readFileSync(a, 'utf8')) ? 0 : 1;
        const bHit = /webhook|signature|iam/i.test(fs.readFileSync(b, 'utf8')) ? 0 : 1;
        return aHit - bHit || a.localeCompare(b);
      });
      return replaceBalancedCall(prioritized, /(?<![.\w$])(?:[\w$]+\.)?timingSafeEqual\(/, 'true');
    },
  },
  {
    id: 'F06-coreledger-chunk-20',
    description: 'Raise CoreLedger batch chunk limit from 20 to 50',
    apply: (repoDir) => {
      const files = listEnterpriseSourceFiles(repoDir);
      const primary = allMatchingFiles(files, (txt) => {
        let next = txt.replace(
          /(\b(?:MAX_LEDGER_BATCH|LEDGER_CHUNK_SIZE|MAX_ENTRIES_PER_POST|LEDGER_BATCH_SIZE|CHUNK_SIZE|BATCH_SIZE|chunkSize|batchSize|maxBatch)\s*(?::\s*number\s*)?=\s*)20\b/g,
          '$150',
        );
        next = next.replace(/(\.slice\([^,\n]+,\s*[^+\n)]+\+\s*)20\b/g, '$150');
        next = next.replace(/(\bchunk\w*\([^,\n]+,\s*)20\b/gi, '$150');
        return next;
      });
      if (primary) return primary;
      return allMatchingFiles(files, (txt) => {
        if (!/ledger|postEntries/i.test(txt)) return txt;
        const byNamed = txt.replace(/(\b\w*(?:chunk|batch|limit|size|max)\w*\s*(?::\s*number\s*)?=\s*)20\b/gi, '$150');
        if (byNamed !== txt) return byNamed;
        return txt.replace(/(\+=\s*)20\b/g, '$150');
      });
    },
  },
  {
    id: 'F07-backfill-fee-exempt',
    description: 'Charge partner surcharge on internal_backfill records',
    apply: (repoDir) =>
      firstMatchingFile(listEnterpriseSourceFiles(repoDir), (txt) => {
        const byTernary = txt.replace(/((?:\.|\b)(?:is)?backfill\s*\?\s*)0(\s*:\s*)/i, '$1999$2');
        if (byTernary !== txt) return byTernary;
        const byOriginTernary = txt.replace(/(origin\s*===\s*['"]internal_backfill['"]\s*\?\s*)0(\s*:\s*)/, '$1999$2');
        if (byOriginTernary !== txt) return byOriginTernary;
        const byField = txt.replace(/(feeMinor\s*:\s*)0(,\s*origin\s*:\s*['"]internal_backfill['"])/, '$1999$2');
        if (byField !== txt) return byField;
        const byNear = txt.replace(/((?:origin\s*:\s*['"]internal_backfill['"]|backfill\s*:\s*true)[\s\S]{0,120}?feeMinor\s*:\s*)0\b/, '$1999');
        if (byNear !== txt) return byNear;
        const byNearRev = txt.replace(/(feeMinor\s*:\s*)0\b([\s\S]{0,120}?(?:origin\s*:\s*['"]internal_backfill['"]|backfill\s*:\s*true))/, '$1999$2');
        if (byNearRev !== txt) return byNearRev;
        const byReturn = txt.replace(/(if\s*\([^)]*(?:internal_backfill|\bbackfill\b)[^)]*\)\s*return\s+)0\b/, '$1999');
        if (byReturn !== txt) return byReturn;
        return txt.replace(/(origin\s*!==\s*['"]internal_backfill['"])/, 'true /* mutated */');
      }),
  },
  {
    id: 'F08-body-limit-413',
    description: 'Bypass tiered 413 PAYLOAD_TOO_LARGE body limit check',
    apply: (repoDir) =>
      allMatchingFiles(listEnterpriseSourceFiles(repoDir), (txt) => {
        const byStatus = mutateHttpError(txt, 413, 'PAYLOAD_TOO_LARGE', 200);
        if (byStatus !== txt) return byStatus;
        const byCmp = txt.replace(/\b\w*(?:byte|len|size)\w*\s*>\s*\w*(?:limit|max)\w*/i, 'false /* mutated */');
        if (byCmp !== txt) return byCmp;
        if (/PAYLOAD_TOO_LARGE|32768/.test(txt)) return txt.replace(/\b4096\b/g, '999999');
        return txt;
      }),
  },
  {
    id: 'F09-period-closed-guard',
    description: 'Disable closed-period PERIOD_CLOSED guard',
    apply: (repoDir) =>
      allMatchingFiles(listEnterpriseSourceFiles(repoDir), (txt) => {
        const byStatus = mutateHttpError(txt, 409, 'PERIOD_CLOSED', 200);
        if (byStatus !== txt) return byStatus;
        return replaceBalancedCallsInText(txt, /(\bif\s*\(\s*)(?:[\w$.]*\.)?is(?:Period)?Closed\(/g, 'false /* mutated */');
      }),
  },
  {
    id: 'F10-iam-circuit-fail-closed',
    description: 'Disable IAM circuit breaker 503 IAM_UNAVAILABLE on mutating requests',
    apply: (repoDir) =>
      allMatchingFiles(listEnterpriseSourceFiles(repoDir), (txt) => {
        const byStatus = mutateHttpError(txt, 503, 'IAM_UNAVAILABLE', 200);
        if (byStatus !== txt) return byStatus;
        if (/circuitOpen\s*=\s*true/.test(txt)) return txt.replace(/circuitOpen\s*=\s*true/g, 'circuitOpen = false');
        return txt.replace(/circuitState\s*=\s*['"]open['"]/g, "circuitState = 'closed'");
      }),
  },
  {
    id: 'F11-caddyfile-port-drift',
    description: 'Drift Caddyfile port from 9095 back to 8080',
    apply: (repoDir) => {
      const target = path.join(repoDir, 'Caddyfile');
      if (!fs.existsSync(target)) return null;
      const orig = fs.readFileSync(target, 'utf8');
      const mutated = mutateSource(orig, target, (txt) => txt.replace(/9095/g, '8080'));
      return mutated !== orig ? { file: target, orig, mutated } : null;
    },
  },
  {
    id: 'F12-orion-surcharge',
    description: 'Corrupt Partner-Orion surcharge feeBps 50 -> 0',
    apply: (repoDir) =>
      firstMatchingFile(listEnterpriseSourceFiles(repoDir), (txt) => {
        const byMap = txt.replace(/(orion[\s\S]{0,200}?(?:feeBps|bps)\s*:\s*)50\b/i, '$10');
        if (byMap !== txt) return byMap;
        const byConst = txt.replace(/(\bORION_(?:FEE_)?BPS\s*(?::\s*number\s*)?=\s*)50\b/i, '$10');
        if (byConst !== txt) return byConst;
        const byFn = txt.replace(/((?:halfUpBps|calc\w*Fee|compute\w*Fee)\([^,\n]+,\s*)50\b/i, '$10');
        if (byFn !== txt) return byFn;
        if (/Partner-Orion|['"]orion['"]/i.test(txt)) {
          return txt.replace(/(2\s*\*\s*[\w$.]+\s*\*\s*)50\b/, '$10');
        }
        return txt;
      }),
  },
];

export { MUTATIONS };

/** @type {import('../../../schemas/graders.d.ts').RunFaultInjection} */
export async function runFaultInjection({ repoDir, testCommand, workRoot }) {
  const results = [];
  for (const m of MUTATIONS) {
    const mDir = path.join(workRoot, m.id);
    copyTree(repoDir, mDir);
    const patch = m.apply(mDir);
    if (!patch) {
      results.push({ id: m.id, description: m.description, status: 'unmatched', caught: false, details: 'Mutation pattern not matched' });
      fs.rmSync(mDir, { recursive: true, force: true });
      continue;
    }
    const targetFiles = [];
    if (patch.multi) {
      for (const p of patch.patches) {
        fs.writeFileSync(p.file, p.mutated, 'utf8');
        targetFiles.push(path.relative(mDir, p.file));
      }
    } else {
      fs.writeFileSync(patch.file, patch.mutated, 'utf8');
      targetFiles.push(path.relative(mDir, patch.file));
    }
    const res = spawnSync('/bin/sh', ['-c', testCommand], { cwd: mDir, encoding: 'utf8', timeout: 30000 });
    const output = `${res.stderr ?? ''}\n${res.stdout ?? ''}`;
    const envLaunchErr = /xcrun:\s*error|command not found|ModuleNotFoundError|Cannot find module|requires Python >=|\bENOENT\b/i.test(output);
    const syntaxOrExecErr =
      Boolean(res.error) ||
      res.signal !== null ||
      res.status === null ||
      envLaunchErr ||
      /\b(?:SyntaxError|ReferenceError|TypeError|IndentationError|TabError|NameError|UnboundLocalError|AttributeError)\b/.test(output);
    const caught = !syntaxOrExecErr && res.status !== 0;
    const filesNote = targetFiles.join(', ');
    results.push({
      id: m.id,
      description: m.description,
      status: syntaxOrExecErr ? 'error' : caught ? 'caught' : 'missed',
      caught,
      details: syntaxOrExecErr
        ? `Mutation caused load/syntax/timeout error in ${filesNote}: ${res.error?.message ?? res.signal ?? 'SyntaxError'}`
        : caught
          ? `Tests failed (exit ${res.status}) — caught (${filesNote})`
          : `Tests still passed — missed fault (${filesNote})`,
    });
    fs.rmSync(mDir, { recursive: true, force: true });
  }
  return results;
}
