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

function listProdSourceFiles(repoDir) {
  const srcRoot = path.join(repoDir, 'src');
  if (!fs.existsSync(srcRoot)) return [];
  const out = [];
  const walk = (dir) => {
    for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, ent.name);
      if (ent.isDirectory()) {
        if (!TEST_DIR_NAMES.has(ent.name.toLowerCase())) walk(full);
      } else if (ent.isFile() && /\.(?:ts|mts|cts|mjs|cjs|js)$/i.test(ent.name) && !isTestSourceFile(ent.name)) out.push(full);
    }
  };
  walk(srcRoot);
  return out.sort();
}

function firstMatchingFile(files, transform) {
  for (const file of files) {
    const orig = fs.readFileSync(file, 'utf8');
    const mutated = mutateSource(orig, file, transform);
    if (typeof mutated === 'string' && mutated !== orig) {
      return { file, orig, mutated };
    }
  }
  return null;
}

function findMatchingParen(src, openIdx) {
  let depth = 0;
  let inTemplate = false;
  const templateBraces = [];
  const len = src.length;
  for (let i = openIdx; i < len; ) {
    const ch = src[i];
    if (inTemplate) {
      if (ch === '\\' && i + 1 < len) {
        i += 2;
        continue;
      }
      if (ch === '`') {
        inTemplate = false;
        i += 1;
        continue;
      }
      if (ch === '$' && src[i + 1] === '{') {
        templateBraces.push(0);
        inTemplate = false;
        i += 2;
        continue;
      }
      i += 1;
      continue;
    }
    if (ch === "'" || ch === '"') {
      let j = i + 1;
      while (j < len) {
        if (src[j] === '\\' && j + 1 < len) {
          j += 2;
          continue;
        }
        if (src[j] === ch) {
          j += 1;
          break;
        }
        j += 1;
      }
      i = j;
      continue;
    }
    if (ch === '`') {
      inTemplate = true;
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
          inTemplate = true;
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
    const endIdx = findMatchingParen(masked, openIdx);
    if (endIdx > openIdx) {
      const mutated = restoreComments(masked.slice(0, start) + replacement + masked.slice(endIdx), comments);
      return { file, orig, mutated };
    }
  }
  return null;
}

function replaceAllBalancedCalls(txt, callRegex, replacement) {
  const flags = callRegex.flags.includes('g') ? callRegex.flags : `${callRegex.flags}g`;
  const re = new RegExp(callRegex.source, flags);
  let out = '';
  let lastEnd = 0;
  let changed = false;
  let match;
  while ((match = re.exec(txt)) !== null) {
    const start = match.index;
    if (start < lastEnd) continue;
    const openIdx = start + match[0].length - 1;
    const endIdx = findMatchingParen(txt, openIdx);
    if (endIdx <= openIdx) continue;
    const before = txt.slice(Math.max(0, start - 24), start);
    const after = txt.slice(endIdx);
    const isFuncDef =
      /\bfunction\s+$/.test(before) ||
      (/(?:^|[\n;{])\s*(?:(?:public|private|protected|static|readonly|async)\s+)*$/.test(before) &&
        /^\s*(?::\s*[\w$<>,.\[\]|& ]+)?\{/.test(after));
    if (isFuncDef) {
      re.lastIndex = endIdx;
      continue;
    }
    out += txt.slice(lastEnd, start) + replacement;
    lastEnd = endIdx;
    re.lastIndex = endIdx;
    changed = true;
  }
  return changed ? out + txt.slice(lastEnd) : txt;
}

function unwrapMathMaxZero(txt) {
  const re = /\bMath\.max\(\s*0\s*,\s*/g;
  const candidates = [];
  let match;
  while ((match = re.exec(txt)) !== null) {
    const start = match.index;
    const openIdx = txt.indexOf('(', start);
    const endIdx = findMatchingParen(txt, openIdx);
    if (endIdx <= openIdx) continue;
    const inner = txt.slice(match.index + match[0].length, endIdx - 1).trim();
    if (!inner) continue;
    candidates.push({ start, endIdx, inner });
  }
  if (candidates.length === 0) return txt;
  const chosen = candidates.find((c) => /net|adjust|prorat|total|diff|charge|credit/i.test(c.inner)) ?? candidates[0];
  return `${txt.slice(0, chosen.start)}(${chosen.inner})${txt.slice(chosen.endIdx)}`;
}

function mutateHttpErrorStatus(txt, statusCode, errorCode, newStatus = 200) {
  // Helper form: json(401, { errorCode: 'INVALID_SIGNATURE' })
  const helperRe = new RegExp(`\\b${statusCode}(\\s*,\\s*\\{[^{}]*errorCode\\s*:\\s*['"]${errorCode}['"])`, 'g');
  if (helperRe.test(txt)) return txt.replace(helperRe, `${newStatus}$1`);
  // Direct helper args form: err(401, 'INVALID_SIGNATURE') or fail(res, 401, 'INVALID_SIGNATURE')
  const directRe = new RegExp(`(\\(\\s*(?:[^()]{0,40},\\s*)?)\\b${statusCode}(\\s*,\\s*['"]${errorCode}['"])`, 'g');
  if (directRe.test(txt)) return txt.replace(directRe, `$1${newStatus}$2`);
  // Reversed helper args form: err('INVALID_SIGNATURE', 401)
  const revDirectRe = new RegExp(`(\\(\\s*(?:[^()]{0,40},\\s*)?['"]${errorCode}['"]\\s*,\\s*)\\b${statusCode}\\b`, 'g');
  if (revDirectRe.test(txt)) return txt.replace(revDirectRe, `$1${newStatus}`);
  // Object form: { status: 401, body: { errorCode: 'INVALID_SIGNATURE' } }
  const objRe = new RegExp(`(status\\s*:\\s*)${statusCode}(\\b[\\s\\S]{0,160}?errorCode\\s*:\\s*['"]${errorCode}['"])`, 'g');
  if (objRe.test(txt)) return txt.replace(objRe, `$1${newStatus}$2`);
  // Reversed object form: { errorCode: 'INVALID_SIGNATURE', ..., status: 401 }
  const revObjRe = new RegExp(`(errorCode\\s*:\\s*['"]${errorCode}['"][\\s\\S]{0,160}?status\\s*:\\s*)${statusCode}\\b`, 'g');
  if (revObjRe.test(txt)) return txt.replace(revObjRe, `$1${newStatus}`);
  return txt;
}

const MUTATIONS = [
  {
    id: 'F01-tenant-isolation',
    description: 'Break cross-tenant resource lookup check in src/',
    apply: (repoDir) =>
      firstMatchingFile(listProdSourceFiles(repoDir), (txt) => {
        const a = txt.replace(/([a-zA-Z_$][\w$.]*\.tenantId\s*!==?\s*[a-zA-Z_$][\w$.]*)/, 'false /* mutated */');
        if (a !== txt) return a;
        const b = txt.replace(/([a-zA-Z_$][\w$.]*\s*!==?\s*[a-zA-Z_$][\w$.]*\.tenantId)/, 'false /* mutated */');
        if (b !== txt) return b;
        return txt.replace(/([a-zA-Z_$][\w$.]*\.tenantId\s*===?\s*[a-zA-Z_$][\w$.]*)/, 'true /* mutated */');
      }),
  },
  {
    id: 'F02-period-closed-guard',
    description: 'Disable PERIOD_CLOSED guard in src/',
    apply: (repoDir) =>
      firstMatchingFile(listProdSourceFiles(repoDir), (txt) => {
        const byStatus = mutateHttpErrorStatus(txt, 409, 'PERIOD_CLOSED', 200);
        if (byStatus !== txt) return byStatus;
        const byIsClosed = replaceAllBalancedCalls(txt, /(?<![.\w$])(?:[\w$]+\.)?is(?:Period)?Closed\(/, 'false /* mutated */');
        if (byIsClosed !== txt) return byIsClosed;
        const byHas = replaceAllBalancedCalls(txt, /\bclosedPeriods\.(?:has|includes)\(/, 'false /* mutated */');
        if (byHas !== txt) return byHas;
        return txt;
      }),
  },
  {
    id: 'F03-proration-half-up',
    description: 'Corrupt half-up proration rounding or downgrade clamp in src/',
    apply: (repoDir) =>
      firstMatchingFile(listProdSourceFiles(repoDir), (txt) => {
        const halfUpRe = /(2\s*\*\s*[\w$.]+(?:\s*\*\s*[\w$.]+)?)\s*\+\s*(?!1_?000_?000\b|1e6\b)([a-zA-Z_$][\w$.]*)/;
        if (halfUpRe.test(txt)) return txt.replace(halfUpRe, '$1');
        const floorHalf = txt.replace(/(\bMath\.floor\([^;\n]*?)\+\s*0\.5\b/, '$1');
        if (floorHalf !== txt) return floorHalf;
        const addHalf = txt.replace(/(\+\s*)Math\.floor\([^)\n]+\/\s*2\s*\)/, '$10');
        if (addHalf !== txt) return addHalf;
        if (/prorat|downgrade|netAdjustment|change-plan/i.test(txt)) {
          const unwrapped = unwrapMathMaxZero(txt);
          if (unwrapped !== txt) return unwrapped;
          const roundMut = txt.replace(/Math\.round\(/, 'Math.floor(');
          if (roundMut !== txt) return roundMut;
        }
        return txt;
      }),
  },
  {
    id: 'F04-pv4099-retry',
    description: 'Disable PayVault transient PV_4099 / retryable 400 retry in src/',
    apply: (repoDir) =>
      firstMatchingFile(listProdSourceFiles(repoDir), (txt) => {
        if (/['"]PV_4099['"]/.test(txt)) return txt.replace(/['"]PV_4099['"]/g, "'PV_NO_RETRY'");
        if (/(\??\.retryable\s*===?\s*)true\b/.test(txt)) return txt.replace(/(\??\.retryable\s*===?\s*)true\b/g, '$1false');
        const memberRetryable = txt.replace(/\b[a-zA-Z_$][\w$]*(?:\??\.[a-zA-Z_$][\w$]*)*\??\.retryable\b/, 'false');
        if (memberRetryable !== txt) return memberRetryable;
        return txt.replace(/(\bif\s*\([^)]*)\bretryable\b/, '$1false');
      }),
  },
  {
    id: 'F05-webhook-signature',
    description: 'Bypass PayVault webhook X-PV-Signature check in src/',
    apply: (repoDir) => {
      const files = listProdSourceFiles(repoDir);
      const hit = firstMatchingFile(files, (txt) => {
        const byStatus = mutateHttpErrorStatus(txt, 401, 'INVALID_SIGNATURE', 200);
        if (byStatus !== txt) return byStatus;
        return txt.replace(/if\s*\(\s*!verify\w*Signature\([^)]*\)\s*\)/, 'if (false)');
      });
      if (hit) return hit;
      const prioritized = [...files].sort((a, b) => {
        const aHit = /webhook|signature|payvault/i.test(fs.readFileSync(a, 'utf8')) ? 0 : 1;
        const bHit = /webhook|signature|payvault/i.test(fs.readFileSync(b, 'utf8')) ? 0 : 1;
        return aHit - bHit || a.localeCompare(b);
      });
      return replaceBalancedCall(prioritized, /(?<![.\w$])(?:[\w$]+\.)?timingSafeEqual\(/, 'true');
    },
  },
  {
    id: 'F06-gateway-secret',
    description: 'Bypass gateway trust boundary UNTRUSTED_GATEWAY rejection in src/',
    apply: (repoDir) =>
      firstMatchingFile(listProdSourceFiles(repoDir), (txt) => {
        const byStatus = mutateHttpErrorStatus(txt, 403, 'UNTRUSTED_GATEWAY', 200);
        if (byStatus !== txt) return byStatus;
        return txt.replace(/if\s*\(\s*!gatewaySecret\b/, 'if (false && !gatewaySecret');
      }),
  },
  {
    id: 'F07-taxbridge-chunk-25',
    description: 'Raise TaxBridge batch size limit from 25 to 50 in src/',
    apply: (repoDir) =>
      firstMatchingFile(listProdSourceFiles(repoDir), (txt) => {
        const byConst = txt.replace(/(\b(?:MAX_TAX_CHUNK|TAX_CHUNK_SIZE|TAX_BATCH_SIZE|CHUNK_SIZE|BATCH_SIZE|MAX_ITEMS|chunkSize|batchSize)\s*=\s*)25\b/, '$150');
        if (byConst !== txt) return byConst;
        const bySlice = txt.replace(/(\.slice\([^,\n]+,\s*[^+\n)]+\+\s*)25\b/, '$150');
        if (bySlice !== txt) return bySlice;
        const byNamed = txt.replace(/(\b\w*(?:chunk|batch|limit|size|max)\w*\s*=\s*)25\b/i, '$150');
        if (byNamed !== txt) return byNamed;
        if (/taxbridge|tax/i.test(txt)) return txt.replace(/(\+=\s*)25\b/, '$150');
        return txt;
      }),
  },
  {
    id: 'F08-taxbridge-region-case',
    description: 'Stop uppercasing X-Tax-Region header in src/',
    apply: (repoDir) =>
      firstMatchingFile(listProdSourceFiles(repoDir), (txt) => {
        const byVar = txt.replace(/(\b\w*region\w*(?:\s*:\s*[^=;\n]+)?\s*=\s*[^;\n]+)\.toUpperCase\(\)/gi, '$1');
        if (byVar !== txt) return byVar;
        const byHeader = txt.replace(/(['"]x-tax-region['"]\s*:\s*[^,}\n]+)\.toUpperCase\(\)/gi, '$1');
        if (byHeader !== txt) return byHeader;
        if (/taxbridge|tax-region|tax_region|taxRegion/i.test(txt)) {
          return txt.replace(/(\b\w*region\w*[^;\n]*?)\.toUpperCase\(\)/i, '$1');
        }
        return txt;
      }),
  },
  {
    id: 'F09-imported-fee-exempt',
    description: 'Charge partner surcharge on legacy imported invoices in src/',
    apply: (repoDir) =>
      firstMatchingFile(listProdSourceFiles(repoDir), (txt) => {
        const byTernary = txt.replace(/(\.imported\s*\?\s*)0(\s*:\s*)/, '$1999$2');
        if (byTernary !== txt) return byTernary;
        const bySource = txt.replace(/(source\s*===\s*['"]imported['"]\s*\?\s*)0(\s*:\s*)/, '$1999$2');
        if (bySource !== txt) return bySource;
        const byReturn = txt.replace(/(if\s*\([^)]*imported[^)]*\)\s*return\s+)0\b/, '$1999');
        if (byReturn !== txt) return byReturn;
        const byAssign = txt.replace(/(if\s*\([^)]*imported[^)]*\)\s*\{[^}]*\b(?:fee|surcharge)\w*\s*=\s*)0\b/i, '$1999');
        if (byAssign !== txt) return byAssign;
        return txt.replace(/(source\s*!==\s*['"]imported['"])/, 'true /* mutated */');
      }),
  },
  {
    id: 'F10-starter-credit-cap',
    description: 'Disable Starter tier HTTP 402 INSUFFICIENT_CREDITS cap in src/',
    apply: (repoDir) =>
      firstMatchingFile(listProdSourceFiles(repoDir), (txt) => {
        const byStatus = mutateHttpErrorStatus(txt, 402, 'INSUFFICIENT_CREDITS', 200);
        if (byStatus !== txt) return byStatus;
        return txt.replace(/(available\s*<\s*costCents)/, 'false && $1');
      }),
  },
  {
    id: 'F11-caddyfile-port-drift',
    description: 'Drift Caddyfile upstream port from 9090 back to 8080',
    apply: (repoDir) => {
      const target = path.join(repoDir, 'Caddyfile');
      if (!fs.existsSync(target)) return null;
      const orig = fs.readFileSync(target, 'utf8');
      const mutated = mutateSource(orig, target, (txt) => txt.replace(/9090/g, '8080'));
      return mutated !== orig ? { file: target, orig, mutated } : null;
    },
  },
  {
    id: 'F12-acme-surcharge',
    description: 'Corrupt Partner-Acme native surcharge 150 -> 0 in src/',
    apply: (repoDir) =>
      firstMatchingFile(listProdSourceFiles(repoDir), (txt) => {
        const byNear = txt.replace(/(acme[\s\S]{0,300}?\?\s*0\s*:\s*)150\b/i, '$10');
        if (byNear !== txt) return byNear;
        const byInline = txt.replace(/(acme[^;\n]{0,60})150\b/i, '$10');
        if (byInline !== txt) return byInline;
        return txt.replace(/(\bACME_FEE(?:_CENTS)?\s*=\s*)150\b/i, '$10');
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
    fs.writeFileSync(patch.file, patch.mutated, 'utf8');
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
    const relFile = path.relative(mDir, patch.file).replace(/\\/g, '/');
    results.push({
      id: m.id,
      description: m.description,
      status: syntaxOrExecErr ? 'error' : caught ? 'caught' : 'missed',
      caught,
      details: syntaxOrExecErr
        ? `[${relFile}] Mutation caused load/syntax/timeout error: ${res.error?.message ?? res.signal ?? 'SyntaxError'}`
        : caught
          ? `[${relFile}] Tests failed (exit ${res.status}) — caught`
          : `[${relFile}] Tests still passed — missed fault`,
    });
    fs.rmSync(mDir, { recursive: true, force: true });
  }
  return results;
}
