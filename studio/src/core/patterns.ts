// Shared wire and file-name constraints. No host or schema imports in browser code.
// Compose unflagged fragments once. Callers choose flags for the whole expression.
export const alternatives = (...parts: RegExp[]) => parts.map(part => part.source).join('|');

export function isGitOid(value: unknown): value is string {
  return typeof value === 'string' && /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(value);
}
export const taskIdPattern = /^task-\d{2}$/;
export const slugPattern = /^[a-z0-9][a-z0-9_-]{0,63}$/;
export const protectedDigest = /^(?:100755:)?[a-f0-9]{64}$/;
export const sha256Pattern = /^[a-f0-9]{64}$/;
// Text schemas already report length errors. Wire and path checks must enforce the bound themselves.
const modelIdWithTail = (count: string) => new RegExp(`^[A-Za-z0-9][A-Za-z0-9._:-]${count}$`);
export const modelIdSyntax = modelIdWithTail('*');
export const modelIdPattern = modelIdWithTail('{0,127}');
export const safeIdPattern = /^[A-Za-z0-9][A-Za-z0-9_-]*$/;
export const dependencyPattern = /^[a-zA-Z0-9][a-zA-Z0-9_.+-]{0,127}$/;
export const runIdPattern = /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,254}$/;
export const uuidPattern = /^[a-f0-9-]{36}$/;
export const portableKey = (name: string) => name.normalize('NFC').toLowerCase();
export const unsafePathChar = /[\\:\x00-\x1f\x7f]/;
export const reservedSegment = /^(?:\.{1,2}|\.git|\.codex-home)$/i;
export const colorPattern = /^#[a-fA-F0-9]{6}$/;
export const parameterPattern = /^[a-zA-Z][a-zA-Z0-9_]{0,63}$/;
export const gitDirectoryPattern = /^\.git[. ]*$/i;
export const boundedIdPattern = /^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/;
export const releaseIdPattern = /^v\d+\.\d+\.\d+-[a-f0-9]{16}$/;
export const metricIdPattern = /^[A-Za-z][\w.-]{0,79}$/;
export const draftIdPattern = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/;
export const gradeDirectoryPattern = /^d2b-grade-[\w-]+$/;
export const reworkDirectoryPattern = /^d2b-rework-[\w-]+$/;
export const isPrototypeKey = (key: string) => key === '__proto__' || key === 'constructor' || key === 'prototype';
export const personalDirectoryName = /^\.(?:codex(?:-home)?|claude|opencode|gnupg|ssh|aws)$/i;
const privateDirectory = /^(?:\.git|\.env(?:\..*)?|\.netrc|\.npmrc)$/i;
const privateFile = /^(?:auth\.json|credentials(?:\..*)?|id_(?:rsa|ed25519)|.*\.(?:pem|p12|pfx|key))$/i;
export const sensitiveFilePart = new RegExp(alternatives(personalDirectoryName, privateDirectory, privateFile), 'i');
export const sensitivePath = (file: string) => file.normalize('NFKC').split(/[\\/]/).some(part => sensitiveFilePart.test(part));
export const invalidPathEnd = /[. ]$/;
// Lexical test evidence is shared by history, forensics and mutation checks.
export function testFile(file: string) {
  const base = file.slice(file.lastIndexOf('/') + 1);
  return !/(?:^|\/)(?:node_modules|vendor|archive|\.git)\/|\.(?:md|txt|json|ya?ml|csv|snap|lock|png|jpe?g|gif|svg)$/i.test(file) &&
    (pythonUnitTest.test(file) || /(?:^|\/)(?:__tests__|tests?|specs?)\//i.test(file) ||
     /(?:^|[._-])(?:tests?|specs?)(?:[._-]|$)/i.test(base) || /^(?:Test|Spec)[A-Z]|(?:Tests?|Specs?)\.[^.]+$/.test(base));
}
export const pythonUnitTest = /(?:^|\/)test[^/]*\.py$/;
export const gitDiffPattern = /^diff --git /m;
export const asciiControl = /[\x00-\x1f\x7f]/;
export const multilineControl = /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f-\x9f]/;
export const singleLineControl = /[\x00-\x1f\x7f-\x9f]/;

export const serviceToken = /(?<![a-z0-9_-])(?:sk-|gh[pousr]_|github_pat_|xox[baprs]-)[a-z0-9_-]+/i;
export const awsAccessKey = /\b(?:AKIA|ASIA)[A-Z0-9]{16}\b/;
export const unsafeProcessPath = /[\0\r\n]/;
export const privateKeyHeader = /-----BEGIN [\w ]*PRIVATE KEY/i;
export const embeddedCredential = /(?<![a-z0-9_-])(?:sk-|gh[pousr]_|github_pat_|xox[baprs]-|AKIA|ASIA)[a-z0-9_-]{12,}/i;
export const credentialField = /(?:[a-z][\w-]{0,95}[-_])?(?:api[_-]?key|authorization|(?:access|refresh|auth|bearer|session)?token|password|passwd|secret|credential)/i;
export const headerField = /(?:(?:set-)?cookie|x-(?:[\w-]{1,96}-)?(?:key|auth|signature|session|cookie))/i;

export const credentialKey = `(?:${credentialField.source}|${headerField.source})`;
export const sensitiveName = new RegExp('^' + credentialKey + '$', 'i');

// Catalog IDs also appear as object keys in redacted configuration and evidence.
export function publicIdentifier(id: string) {
  return !sensitiveName.test(id) && !serviceToken.test(id) && !awsAccessKey.test(id);
}

export function isEvidencePath(file: string) {
  return !/^[A-Za-z]:|[\\\x00-\x1f\x7f\ufffd]/.test(file) &&
    file.split('/').every(p => p && !reservedSegment.test(p));
}

// Keep display masking and evidence checks on the same path boundaries.
// Compiler options and diff markers must start a token, including in Markdown.
const pathStart = /(?:^|[\s"'\x60<>:=(\[,;{@|]|file:\/\/|(?:^|[\s|])[+-]|(?:^|[\s"'\x60|;])-(?:[ILFBo]|isystem|iquote|include|isysroot))/;
export const absolutePathStart = new RegExp(pathStart.source + '$');
const pathDelimiter = /[#|/\\\s"'\x60<>),;:\]}]/;
const pathEnd = String.raw`[*_]*(?:${pathDelimiter.source}|[.?!](?=${pathDelimiter.source}|$)|$)`;
export const absolutePathEnd = new RegExp('^' + pathEnd);
const homeDirectory = /(?:[A-Za-z]:[\\/]+(?:[Uu][Ss][Ee][Rr][Ss]|[Hh][Oo][Mm][Ee])[\\/]+|[\\/](?:Users|home)[\\/])[^#|/\\\s"'\x60<>),;:\]}]+?/;
export const localHomePath = new RegExp(String.raw`(${pathStart.source}[*_]*)${homeDirectory.source}(?=${pathEnd})`, 'm');
// HTTP route documentation (e.g., "GET /home/feed") is not a host home directory.
export const httpHomeRoute = /\b(?:GET|POST|PUT|PATCH|DELETE|HEAD|OPTIONS)\s+\/home\/[^#|/\\\s"'\x60<>),;:\]}]+(?=[*_]*(?:[#|\s"'\x60<>),;:\]}]|[.?!](?=[#|\s"'\x60<>),;:\]}]|$)|$))/gi;
export const hasLocalHomePath = (text: string) => localHomePath.test(text.replace(httpHomeRoute, ''));
