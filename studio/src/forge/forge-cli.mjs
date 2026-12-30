#!/usr/bin/env node
// The bundled executable is copied by itself. Only the CLI entry point consults the environment.
import { fromMarkdown } from 'mdast-util-from-markdown';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { isDeepStrictEqual } from 'node:util';

function requireThat(condition, message) {
  if (!condition) throw new Error(message);
}

function record(value, keys, label) {
  requireThat(value && typeof value === 'object' && !Array.isArray(value) &&
    Object.keys(value).length === keys.length && keys.every(key => Object.hasOwn(value, key)),
    `Invalid ${label} schema`);
}

const nonempty = value => typeof value === 'string' && value.trim().length > 0;
const positive = value => Number.isSafeInteger(value) && value > 0;
const sha = value => typeof value === 'string' && /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/i.test(value);
const types = ['type:bug', 'type:improvement', 'type:feature'];
const statuses = ['status:unconfirmed', 'status:triage', 'status:ready', 'status:parked'];

function timestamp(value) {
  const match = typeof value === 'string' &&
    /^(\d{4}-\d\d-\d\d)T([01]\d|2[0-3]):[0-5]\d:[0-5]\d(?:\.\d{1,3})?(?:Z|[+-](?:[01]\d|2[0-3]):[0-5]\d)$/.exec(value);
  // Date.parse normalizes some impossible dates, so round-trip the local calendar day first.
  requireThat(match && Number.isFinite(Date.parse(value)) &&
    new Date(match[1]).toISOString().slice(0, 10) === match[1], 'Invalid ISO timestamp');
  return Date.parse(value);
}

function validateActivity(item) {
  requireThat(nonempty(item.title) && typeof item.body === 'string', 'Invalid title or body');
  let previous = timestamp(item.createdAt);
  const end = timestamp(item.updatedAt);
  requireThat(end >= previous && Array.isArray(item.comments), 'Invalid activity history');
  for (const comment of item.comments) {
    record(comment, ['body', 'createdAt'], 'comment');
    const time = timestamp(comment.createdAt);
    requireThat(nonempty(comment.body) && time >= previous && time <= end,
      'Empty comment or out-of-order comment timestamp');
    previous = time;
  }
}

function validateIssue(issue) {
  record(issue, ['id', 'title', 'body', 'labels', 'state', 'closeReason', 'comments', 'createdAt', 'updatedAt'], 'issue');
  validateActivity(issue);
  requireThat((issue.state === 'open' && issue.closeReason === null) ||
    (issue.state === 'closed' && ['completed', 'not_planned'].includes(issue.closeReason)),
    'Invalid issue state or closeReason');
  requireThat(Array.isArray(issue.labels) && issue.labels.length === 2 &&
    issue.labels.some(label => types.includes(label)) && issue.labels.some(label => statuses.includes(label)),
    'Expected exactly one type:* and one status:* label');
  requireThat(!issue.labels.includes('status:ready') || nonempty(issue.body), 'Ready issue requires a body');
}

const deliveryMarker = /^( {0,3})(PR_TITLE:|PR_BODY:|COMMIT_MESSAGE:|TASK_COMPLETE:?[ \t]*$)/;
const fieldStart = text => text.replace(/^ {1,3}(?=\S)/, '');

function* textNodes(node) {
  if (node.type === 'text') yield node;
  else if (node.children) for (const child of node.children) yield* textNodes(child);
}

// Parse each field in its own Markdown context. A fence can start on the
// marker line, and a plain-text title cannot open a span in the body.
function deliveryFields(lines) {
  const fields = [], input = [...lines];
  let base = 0;
  while (base < input.length) {
    const source = input.slice(base).join('\n');
    const nodes = textNodes(fromMarkdown(source));
    let span = nodes.next().value?.position;
    let offset = 0, index = base;
    for (; index < input.length && span; offset += input[index++].length + 1) {
      const match = deliveryMarker.exec(input[index]);
      if (!match || index === fields.at(-1)?.index) continue;
      const start = offset + match[1].length;
      while (span && span.end.offset <= start) span = nodes.next().value?.position;
      if (!span || span.start.offset > start || span.end.offset < offset + match[0].trimEnd().length) continue;
      const value = input[index].slice(match[0].length);
      fields.push({ index, marker: match[2], value });
      input[index] = fieldStart(value);
      base = index;
      if (match[2] === 'PR_TITLE:') {
        while (base < input.length && !input[base].trim()) base++;
        if (base === index || base < input.length && !deliveryMarker.test(input[base])) base++;
      }
      break;
    }
    if (!span || index === input.length) break;
  }
  return fields;
}

// An optional wrapper must close for the first time on the last line.
function fieldText(lines, commit) {
  const text = fieldStart(lines.join('\n')).replace(/^(?:[ \t]*\n)+/, '').trimEnd();
  const parts = text.split('\n');
  const wrapper = commit ? /^\x60{3}[\w-]*$/ : /^\x60{3}(?:md|markdown|text|plaintext)?$/;
  if (parts.length > 1 && wrapper.test(parts[0]) && /^ {0,3}\x60{3,}$/.test(parts.at(-1))) {
    const block = fromMarkdown(text).children[0];
    if (block?.type === 'code' && block.position.start.line === 1 && block.position.end.line === parts.length) {
      return parts.slice(1, -1).join('\n').replace(/^(?:[ \t]*\n)+/, '').trimEnd();
    }
  }
  return text;
}

export function parseDelivery(message) {
  const result = { title: '', body: '', commit: '' };
  const lines = message.replace(/^\uFEFF/, '').split(/\r\n?|\n/);
  const fields = deliveryFields(lines);
  for (const [i, { index, marker, value }] of fields.entries()) {
    const content = [value, ...lines.slice(index + 1, fields[i + 1]?.index)];
    if (marker === 'PR_TITLE:') result.title = fieldText(content, false).trim().split('\n')[0];
    if (marker === 'PR_BODY:') result.body = fieldText(content, false);
    if (marker === 'COMMIT_MESSAGE:') result.commit = fieldText(content, true).trim();
  }
  return result;
}

export function parseLinks(body) {
  requireThat(typeof body === 'string', 'Invalid PR body');
  const linked = new Set();
  const closing = new Set();
  for (const node of textNodes(fromMarkdown(body))) {
    for (const [, keyword, digits] of node.value.matchAll(/\b(closes|fixes|refs)[ \t]+#(\d+)\b/gi)) {
      const id = Number(digits);
      requireThat(positive(id), 'Invalid issue reference');
      linked.add(id);
      if (keyword.toLowerCase() !== 'refs') closing.add(id);
    }
  }
  return { linkedIssues: [...linked], closingIssues: [...closing] };
}

function validateChecks(checks) {
  requireThat(Array.isArray(checks), 'Expected checks array');
  for (const check of checks) {
    record(check, ['command', 'exitCode', 'passed', 'elapsedMs', 'output'], 'check');
    requireThat(nonempty(check.command) && typeof check.output === 'string' &&
      (check.exitCode === null || Number.isSafeInteger(check.exitCode)) &&
      check.passed === (check.exitCode === 0) && Number.isFinite(check.elapsedMs) && check.elapsedMs >= 0,
      'Invalid check result');
  }
}

function requirePassing(pr) {
  requireThat(pr.checks.length > 0 && pr.checks.every(check => check.passed),
    'Merge requires passing checks');
}

function validatePR(pr, issueIds) {
  record(pr, ['number', 'taskId', 'title', 'body', 'headBranch', 'baseBranch', 'state', 'headSha',
    'baseSha', 'mergeCommitSha', 'checks', 'linkedIssues', 'closingIssues', 'comments', 'createdAt',
    'updatedAt', 'mergedAt'], 'pull request');
  validateActivity(pr);
  requireThat(pr.baseBranch === 'main' && nonempty(pr.headBranch) && pr.headBranch !== 'main' &&
    !/[\s~^:?*\[\\\x00-\x1f\x7f]|\.{2}|@\{|\/\/|^[-./]|[./]$|\/\.|\.lock(?:\/|$)/.test(pr.headBranch),
    'Invalid PR branches');
  const links = parseLinks(pr.body);
  requireThat(isDeepStrictEqual(links.linkedIssues, pr.linkedIssues) &&
    isDeepStrictEqual(links.closingIssues, pr.closingIssues), 'PR links do not match body');
  for (const id of links.linkedIssues) requireThat(issueIds.has(id), `Unknown issue #${id}`);
  validateChecks(pr.checks);
  if (pr.taskId === null) {
    requireThat(pr.headSha === null && pr.baseSha === null && pr.checks.length === 0, 'Invalid draft');
  } else {
    requireThat(nonempty(pr.taskId) && sha(pr.headSha) && sha(pr.baseSha), 'Invalid task or commit SHA');
  }
  if (pr.state === 'merged') {
    requirePassing(pr);
    const merged = timestamp(pr.mergedAt);
    requireThat(sha(pr.mergeCommitSha) && merged >= timestamp(pr.createdAt) && merged <= timestamp(pr.updatedAt),
      'Invalid merge metadata');
  } else {
    requireThat(['open', 'closed'].includes(pr.state) && pr.mergeCommitSha === null && pr.mergedAt === null,
      'Invalid PR state or merge metadata');
  }
}

export function emptyForge() {
  return { nextId: 1, issues: [], nextPrNumber: 1, pullRequests: [] };
}

export function validateForge(store) {
  record(store, ['nextId', 'issues', 'nextPrNumber', 'pullRequests'], 'forge store');
  requireThat(positive(store.nextId) && positive(store.nextPrNumber) &&
    Array.isArray(store.issues) && Array.isArray(store.pullRequests), 'Invalid forge counters or collections');
  const ids = new Set();
  for (const issue of store.issues) {
    validateIssue(issue);
    requireThat(positive(issue.id) && issue.id < store.nextId && !ids.has(issue.id), 'Invalid or duplicate issue id');
    ids.add(issue.id);
  }
  const draftBranches = new Set();
  for (const [index, pr] of store.pullRequests.entries()) {
    validatePR(pr, ids);
    requireThat(positive(pr.number) && pr.number < store.nextPrNumber && pr.number > index,
      'Invalid or duplicate PR number');
    requireThat(pr.number === index + 1, 'Non-contiguous PR numbers');
    if (pr.state === 'open' && pr.taskId === null) {
      requireThat(!draftBranches.has(pr.headBranch), 'Duplicate open draft for this branch');
      draftBranches.add(pr.headBranch);
    }
  }
  requireThat(store.nextPrNumber === store.pullRequests.length + 1, 'Invalid next PR number');
  return store;
}

function activityTime(item) {
  return new Date(Math.max(Date.now(), Date.parse(item.updatedAt))).toISOString();
}

function touch(item, comment) {
  const time = activityTime(item);
  if (comment !== undefined) {
    requireThat(nonempty(comment), 'Non-empty comment required');
    item.comments.push({ body: comment, createdAt: time });
  }
  item.updatedAt = time;
}

function getPR(store, number) {
  const pr = positive(number) && store.pullRequests[number - 1];
  requireThat(pr, `PR #${number} not found`);
  return pr;
}

function requireOpen(pr) {
  requireThat(pr.state === 'open', `PR #${pr.number} is already ${pr.state}`);
}

function titleOf(title) {
  requireThat(nonempty(title), 'Non-empty title required');
  return title.trim();
}

function labelsOf(labels) {
  requireThat(Array.isArray(labels), 'Labels required');
  return [...labels].sort((a, b) => Number(statuses.includes(a)) - Number(statuses.includes(b)));
}

export function createIssue(store, input) {
  validateForge(store);
  const now = new Date().toISOString();
  const issue = {
    id: store.nextId, title: titleOf(input.title), body: input.body, labels: labelsOf(input.labels),
    state: 'open', closeReason: null, createdAt: now, updatedAt: now, comments: [],
  };
  validateIssue(issue);
  requireThat(positive(store.nextId + 1), 'Issue counter exhausted');
  store.issues.push(issue);
  store.nextId++;
  return issue;
}

function openPR(store, input, publication) {
  validateForge(store);
  const draft = store.pullRequests.find(pr =>
    pr.headBranch === input.headBranch && pr.state === 'open' && pr.taskId === null);
  requireThat(!draft || publication, 'An open draft already exists for this branch');
  const now = draft ? activityTime(draft) : new Date().toISOString();
  const pr = {
    number: draft?.number ?? store.nextPrNumber, title: titleOf(input.title), body: input.body,
    headBranch: input.headBranch, baseBranch: input.baseBranch, state: 'open',
    taskId: null, headSha: null, baseSha: null, checks: [], ...publication,
    ...parseLinks(input.body), comments: draft?.comments ?? [],
    createdAt: draft?.createdAt ?? now, updatedAt: now, mergedAt: null, mergeCommitSha: null,
  };
  validatePR(pr, new Set(store.issues.map(issue => issue.id)));
  if (draft) return Object.assign(draft, pr);
  requireThat(positive(store.nextPrNumber + 1), 'PR counter exhausted');
  store.pullRequests.push(pr);
  store.nextPrNumber++;
  return pr;
}

export function publishPR(store, input) {
  const { taskId, headSha, baseSha, checks } = input;
  requireThat(nonempty(taskId), 'Task id required');
  validateChecks(checks);
  return openPR(store, { ...input, baseBranch: 'main' }, {
    taskId, headSha, baseSha, checks: checks.map(check => ({ ...check })),
  });
}

export function checkReference(pr, mergeCommitSha) {
  const digest = createHash('sha256').update(JSON.stringify(pr.checks)).digest('hex');
  return `Merged PR #${pr.number} in ${mergeCommitSha}.\nSee PR for ${pr.checks.length} passing checks (SHA-256: ${digest}).`;
}

export function mergePR(store, number, mergeCommitSha) {
  validateForge(store);
  const pr = getPR(store, number);
  requireOpen(pr);
  requirePassing(pr);
  requireThat(sha(mergeCommitSha), 'Invalid merge commit SHA');
  const now = activityTime(pr);
  const evidence = pr.checks.map(check =>
    `$ ${check.command}\nPassed (exit ${check.exitCode}, ${check.elapsedMs} ms)\n${check.output}`).join('\n');
  const full = `Merged PR #${number} in ${mergeCommitSha}.\nChecks:\n${evidence}`;
  const comment = pr.closingIssues.length > 1 || Buffer.byteLength(full) > 4096
    ? checkReference(pr, mergeCommitSha) : full;
  Object.assign(pr, { state: 'merged', mergeCommitSha, mergedAt: now, updatedAt: now });
  for (const issue of store.issues) {
    if (!pr.closingIssues.includes(issue.id) || issue.state !== 'open') continue;
    issue.state = 'closed';
    issue.closeReason = 'completed';
    touch(issue, comment);
  }
  return pr;
}

// Resolve only the system aliases. Never use realpath to grant authority to a
// user-supplied symlink, even when it leads back to the correct directory.
function absolute(raw) {
  requireThat(typeof raw === 'string' && path.isAbsolute(raw) && !raw.includes('\0') &&
    !raw.split('/').some(part => part === '.' || part === '..'), 'Expected absolute path without traversal');
  const normalized = path.normalize(raw);
  if (process.platform === 'darwin' && /^\/(?:tmp|var)(?:\/|$)/.test(normalized)) {
    return '/private' + normalized;
  }
  return normalized;
}

function directory(raw) {
  const dir = absolute(raw).replace(/\/$/, '');
  requireThat(dir, 'Invalid directory');
  let current = '/';
  for (const part of dir.slice(1).split('/')) {
    current = path.join(current, part);
    requireThat(fs.lstatSync(current).isDirectory(), `Invalid or symlinked directory: ${current}`);
  }
  requireThat(fs.realpathSync(dir) === dir, `Noncanonical directory: ${dir}`);
  return dir;
}

function regular(file, stat) {
  requireThat(stat.isFile() && stat.nlink === 1, `Expected regular file without links: ${file}`);
}

function sameFile(stat, opened) {
  return stat && opened.dev === stat.dev && opened.ino === stat.ino;
}

function readJSON(file, optional = false) {
  const stat = fs.lstatSync(file, { throwIfNoEntry: false });
  if (!stat && optional) return undefined;
  requireThat(stat, `Missing file: ${file}`);
  regular(file, stat);
  const fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
  try {
    const opened = fs.fstatSync(fd);
    regular(file, opened);
    requireThat(sameFile(stat, opened), 'File changed while opening');
    return JSON.parse(fs.readFileSync(fd, 'utf8'));
  } finally {
    fs.closeSync(fd);
  }
}

function livePath(scriptDir) {
  return path.join(directory(path.join(directory(scriptDir), 'state')), 'issues.json');
}

function cliPath(scriptDir, requirePin = false) {
  const pin = readJSON(path.join(scriptDir, 'rework-pin.json'), !requirePin);
  let file;
  if (pin === undefined) {
    file = livePath(scriptDir);
  } else {
    record(pin, ['mode', 'allowedStore'], 'rework pin');
    const tmp = directory('/tmp');
    const stat = fs.lstatSync(scriptDir);
    // Docker preserves the macOS bind path. Its canonical /private/tmp
    // prefix is accepted only for a single host-created rework directory.
    const mounted = process.platform === 'linux' && /^\/private\/tmp\/d2b-rework-[\w-]+$/.test(scriptDir);
    requireThat(pin.mode === 'rework' && (scriptDir.startsWith(tmp + '/') || mounted) &&
      stat.uid === process.getuid() && (stat.mode & 0o077) === 0,
      'Rework requires a private directory under /tmp');
    file = path.join(scriptDir, 'issues.json');
    requireThat(absolute(pin.allowedStore) === file, 'Invalid rework pin allowedStore');
  }
  for (const key of ['ISSUE_STORE_PATH', 'FORGE_STORE_PATH']) {
    const raw = process.env[key];
    if (raw !== undefined) requireThat(absolute(raw) === file, `Unauthorized ${key}, expected ${file}`);
  }
  return file;
}

function load(file, cli) {
  const store = readJSON(file, cli);
  if (cli && store === undefined) return emptyForge();
  return validateForge(store);
}

export function readForge(scriptDir) {
  return load(livePath(scriptDir), false);
}

export function readReworkForge(scriptDir) {
  return load(cliPath(directory(scriptDir), true), false);
}

// A bind mount is shared across PID namespaces. A PID is evidence of liveness
// only in the namespace that issued it. Keep host details out of the filename.
function pidNamespace() {
  try {
    const scope = process.platform === 'linux'
      ? [fs.readFileSync('/proc/sys/kernel/random/boot_id', 'utf8').trim(), fs.readlinkSync('/proc/self/ns/pid')]
      : [os.hostname()];
    return createHash('sha256').update([process.platform, ...scope].join('\n')).digest('hex');
  } catch { return undefined; } // No procfs means the owner must be treated as foreign.
}
const namespace = pidNamespace();
const staleClaimMs = 5 * 60_000;

// Publish a nonempty directory atomically. The owner filename binds the PID
// and generation, so a delayed reaper cannot unlink a successor's claim.
function dropClaim(lock, owner) {
  directory(path.dirname(lock));
  const stat = fs.lstatSync(lock, { throwIfNoEntry: false });
  if (!stat) return;
  requireThat(stat.isDirectory(), 'Invalid Forge lock');
  try {
    fs.unlinkSync(path.join(lock, owner));
    fs.rmdirSync(lock); // A new generation is never empty.
  } catch (error) {
    if (!['ENOENT', 'ENOTEMPTY', 'EEXIST'].includes(error.code)) throw error;
  }
}

function acquire(lock) {
  const sleeper = new Int32Array(new SharedArrayBuffer(4));
  const deadline = performance.now() + 15000;
  const owner = process.pid + '-' + randomUUID() + (namespace ? '-' + namespace : '');
  const temp = lock + '.' + owner;
  fs.mkdirSync(temp, { mode: 0o700 });
  try {
    fs.writeFileSync(path.join(temp, owner), '', { flag: 'wx', mode: 0o600 });
    for (;;) {
      directory(path.dirname(lock));
      try { fs.renameSync(temp, lock); return owner; }
      catch (error) {
        if (!['ENOTEMPTY', 'EEXIST'].includes(error.code)) throw error;
      }
      requireThat(performance.now() < deadline, 'Forge store is locked');
      const stat = fs.lstatSync(lock, { throwIfNoEntry: false });
      if (!stat) continue;
      requireThat(stat.isDirectory(), 'Invalid Forge lock');
      let entries;
      try { entries = fs.readdirSync(lock); }
      catch (error) { if (error.code === 'ENOENT') continue; throw error; }
      if (!entries.length) continue;
      const match = /^([1-9]\d*)-[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}(?:-([a-f0-9]{64}))?$/.exec(entries[0]);
      requireThat(entries.length === 1 && match && positive(Number(match[1])), 'Invalid Forge lock owner');
      if (namespace && match[2] === namespace) {
        try { process.kill(Number(match[1]), 0); }
        catch (error) {
          if (error.code === 'ESRCH') { dropClaim(lock, entries[0]); continue; }
          if (error.code !== 'EPERM') throw error;
        }
      } else {
        // Age the exact claim, never a directory stat from a prior generation.
        const file = path.join(lock, entries[0]);
        const claim = fs.lstatSync(file, { throwIfNoEntry: false });
        if (!claim) continue;
        regular(file, claim);
        if (Date.now() - claim.mtimeMs >= staleClaimMs) { dropClaim(lock, entries[0]); continue; }
      }
      Atomics.wait(sleeper, 0, 0, 10);
    }
  } finally {
    dropClaim(temp, owner);
  }
}

// A failed update must not unlink a replacement lock or a file in a redirected directory.
function release(file, fd) {
  try {
    directory(path.dirname(file));
    const current = fs.lstatSync(file, { throwIfNoEntry: false });
    if (sameFile(current, fs.fstatSync(fd))) fs.unlinkSync(file);
  } finally {
    fs.closeSync(fd);
  }
}

function transaction(resolveFile, fn, cli = false) {
  const file = resolveFile();
  const lock = file + '.lock';
  const owner = acquire(lock);
  try {
    requireThat(resolveFile() === file, 'Forge path changed while waiting for lock');
    const store = load(file, cli);
    const result = fn(store);
    requireThat(typeof result?.then !== 'function', 'Expected synchronous update');
    const json = JSON.stringify(validateForge(store), null, 2) + '\n';
    requireThat(resolveFile() === file, 'Forge path changed during update');
    const stat = fs.lstatSync(file, { throwIfNoEntry: false });
    if (stat) regular(file, stat);
    const tmp = `${file}.tmp.${randomUUID()}`;
    const out = fs.openSync(tmp, 'wx', 0o600);
    try {
      fs.writeFileSync(out, json);
      requireThat(resolveFile() === file, 'Forge path changed before rename');
      const written = fs.lstatSync(tmp);
      regular(tmp, written);
      requireThat(sameFile(written, fs.fstatSync(out)), 'Temporary file changed before rename');
      requireThat(fs.lstatSync(path.join(directory(lock), owner), { throwIfNoEntry: false })?.isFile(),
        'Forge lock claim changed before rename');
      fs.renameSync(tmp, file);
    } finally {
      release(tmp, out);
    }
    return result;
  } finally {
    dropClaim(lock, owner);
  }
}

export function updateForge(scriptDir, fn) {
  return transaction(() => livePath(scriptDir), fn);
}

export function updateReworkForge(scriptDir, fn) {
  return transaction(() => cliPath(directory(scriptDir), true), fn);
}

// Host receipts bind the exact publication. Comments and timestamps may
// evolve afterward, but editing a checked title or body invalidates its proof.
export function receiptFor(pr, mergeCommitSha) {
  const { number, headSha, baseSha, checks, taskId, title, body, headBranch, baseBranch } = pr;
  const publicationSha256 = createHash('sha256')
    .update(JSON.stringify({ taskId, title, body, headBranch, baseBranch })).digest('hex');
  return { number, headSha, baseSha, mergeCommitSha, checks, publicationSha256 };
}

function mergeWithReceipt(scriptDir, store, pr) {
  requireOpen(pr);
  requirePassing(pr);
  const receipts = directory(path.join(scriptDir, 'receipts'));
  const receipt = readJSON(path.join(receipts, `${pr.number}.json`));
  requireThat(isDeepStrictEqual(receipt, receiptFor(pr, receipt?.mergeCommitSha)),
    'Merge receipt does not match checked PR');
  return mergePR(store, pr.number, receipt.mergeCommitSha);
}

const commands = {
  issue: {
    list: ['state'], view: ['id'], validate: [],
    create: ['title', 'body', 'labels'], update: ['id', 'title', 'body', 'labels', 'comment'],
    comment: ['id', 'body'], close: ['id', 'reason', 'comment'], reopen: ['id', 'comment'],
  },
  pr: {
    list: ['state'], view: ['number'], checks: ['number'], validate: [],
    create: ['head', 'base', 'title', 'body'], edit: ['number', 'title', 'body'],
    comment: ['number', 'body'], close: ['number', 'comment'], merge: ['number'],
  },
};

function argumentsFor(argv) {
  const group = ['issue', 'pr'].includes(argv[0]) ? argv.shift() : 'issue';
  const action = argv.shift();
  requireThat(Object.hasOwn(commands[group], action), `Unknown ${group} command`);
  const allowed = commands[group][action];
  const flags = Object.create(null);
  const idKey = group === 'issue' ? 'id' : 'number';
  for (let i = 0; i < argv.length; i++) {
    const token = argv[i];
    const flag = token.startsWith('--');
    const key = flag ? token.slice(2) : idKey;
    requireThat(allowed.includes(key) && !Object.hasOwn(flags, key), 'Unexpected or duplicated argument');
    const value = flag ? argv[++i] : token;
    requireThat(value !== undefined && !value.startsWith('--'), `Value required for --${key}`);
    flags[key] = value;
  }
  const id = Number(flags[idKey]);
  if (allowed.includes(idKey)) {
    requireThat(/^[1-9]\d*$/.test(flags[idKey]) && positive(id), `Valid ${group} ${idKey} required`);
  }
  return { group, action, flags, id };
}

export function comment(item, body) {
  requireThat(nonempty(body), 'Non-empty --body required');
  touch(item, body.trim());
  return item;
}

function issueAction(store, action, flags, id) {
  const labels = flags.labels?.split(',').map(label => label.trim());
  if (action === 'create') {
    return createIssue(store, { title: flags.title, body: flags.body ?? '', labels });
  }
  const issue = store.issues.find(item => item.id === id);
  requireThat(issue, `Issue #${id} not found`);
  switch (action) {
    case 'view': return issue;
    case 'update':
      if (flags.title !== undefined) issue.title = titleOf(flags.title);
      if (flags.body !== undefined) issue.body = flags.body;
      if (labels !== undefined) issue.labels = labelsOf(labels);
      break;
    case 'comment': return comment(issue, flags.body);
    case 'close':
      requireThat(issue.state === 'open', 'Issue already closed');
      issue.state = 'closed';
      issue.closeReason = flags.reason ?? 'completed';
      break;
    case 'reopen':
      requireThat(issue.state === 'closed', 'Issue already open');
      issue.state = 'open';
      issue.closeReason = null;
      break;
    default: throw new Error('Unknown issue action');
  }
  touch(issue, flags.comment);
  return issue;
}

function prAction(scriptDir, store, action, flags, id) {
  if (action === 'create') {
    return openPR(store, {
      headBranch: flags.head, baseBranch: flags.base ?? 'main', title: flags.title, body: flags.body ?? '',
    });
  }
  const pr = getPR(store, id);
  switch (action) {
    case 'view': return pr;
    case 'checks': return { number: id, checks: pr.checks };
    case 'merge': return mergeWithReceipt(scriptDir, store, pr);
    case 'comment': return comment(pr, flags.body);
    case 'edit':
      requireOpen(pr);
      requireThat(pr.taskId === null, 'Only unverified drafts can be edited');
      if (flags.title !== undefined) pr.title = titleOf(flags.title);
      if (flags.body !== undefined) Object.assign(pr, { body: flags.body }, parseLinks(flags.body));
      touch(pr);
      break;
    case 'close':
      requireOpen(pr);
      pr.state = 'closed';
      touch(pr, flags.comment);
      break;
    default: throw new Error('Unknown PR action');
  }
  return pr;
}

function run(scriptDir, argv) {
  const { group, action, flags, id } = argumentsFor(argv);
  const resolveFile = () => cliPath(directory(scriptDir));
  const execute = store => {
    const issues = group === 'issue';
    const key = issues ? 'issues' : 'pullRequests';
    const items = store[key];
    if (action === 'validate') {
      return issues ? { ok: true, count: items.length, nextId: store.nextId }
        : { ok: true, count: items.length, nextPrNumber: store.nextPrNumber };
    }
    if (action === 'list') {
      const state = flags.state ?? 'all';
      requireThat(['open', 'closed', 'all'].includes(state) || (!issues && state === 'merged'), 'Invalid state');
      return { [key]: state === 'all' ? items : items.filter(item => item.state === state) };
    }
    return issues ? issueAction(store, action, flags, id) : prAction(scriptDir, store, action, flags, id);
  };
  return ['validate', 'list', 'view', 'checks'].includes(action)
    ? execute(load(resolveFile(), true))
    : transaction(resolveFile, store => {
      const updated = execute(store);
      // Arguments were checked before acquiring the lock. A prior comment or
      // ticket can still contain private text. Return only a safe receipt then.
      if (hasPrivateText(JSON.stringify(updated)))
        return { ok: true, id: updated.id, number: updated.number, state: updated.state };
      return updated;
    }, true);
}

function hasPrivateText(value) {
  // This script also runs alone in the agent sandbox, without the host's provider configuration.
  return /(?:authorization|api[_-]?key|token|secret|credential|password|passwd|cookie)\b[^a-z0-9]{0,8}[:=]/i.test(value) ||
    /x-(?:[\w-]+-)?(?:key|auth|signature|session)\b[^a-z0-9]{0,8}[:=]/i.test(value) ||
    /\bBearer\s+\S+|sk-[\w-]{16,}|\b(?:sk-|gh[pousr]_|github_pat_|xox[baprs]-)[\w-]+/i.test(value) ||
    /\b(?:AKIA|ASIA)[A-Z0-9]{16}\b|-----BEGIN [\w ]*PRIVATE KEY/.test(value);
}

if (import.meta.main ?? (process.argv[1] === fileURLToPath(import.meta.url))) {
  try {
    const script = absolute(process.argv[1]);
    const dir = directory(path.dirname(script));
    regular(script, fs.lstatSync(script));
    requireThat(script === fileURLToPath(import.meta.url), 'Invalid script path');
    const argv = process.argv.slice(2);
    requireThat(!argv.some(value => hasPrivateText(value)), 'Do not put credentials in Forge arguments');
    const output = JSON.stringify(run(dir, argv));
    requireThat(!hasPrivateText(output), 'Forge output contains credential-like text');
    console.log(output);
  } catch (error) {
    console.error(JSON.stringify({ error: hasPrivateText(error.message) ? 'Invalid private input' : error.message }));
    process.exitCode = 1;
  }
}
