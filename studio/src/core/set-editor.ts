import { initialTrackVersion } from './track-identity.js';
import { isUtf8 } from 'node:buffer';
import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { customRoot, readSetSnapshot, requireAvailableTrack, requireCurrent, resolveCatalogTrack, withSetWrite } from './catalog.js';
import { CatalogError, directoryPack, portableKey, relativeFile, requireValid, writePack, validateText, type Pack } from './packs.js';
import { checkedDirectory } from './safe-files.js';
import { redactCredentials } from './codex-home.js';
import { hashDir, seedDigest } from './hash.js';
import { defaultKnowledgeFile, ExamManifestSchema, ownerKnowledgePath, type ExamManifest } from './types.js';
export { setTemplate } from './catalog-schema.js';
import { setId as id, draftSchema, updateDraftSchema, type SetDraft } from './catalog-schema.js';
import { loadExamManifest, runExamGate } from '../gate/exam-gate.js';

function textPath(file: string, manifest: ExamManifest) {
  const key = portableKey(file);
  requireValid(relativeFile(file) && /\.(md|txt|mdx)$/i.test(file) &&
    !key.startsWith(portableKey(manifest.seedDir) + '/') &&
    ![...Object.values(manifest.graders), ...manifest.metricProbes?.map(p => p.script) ?? []]
      .some(script => script && portableKey(script) === key),
    'Only standalone Markdown and text tickets and knowledge files can be edited here.');
  return file;
}

function editableText(bytes?: Buffer) {
  requireValid(!bytes || isUtf8(bytes), 'Editable text must be valid UTF-8.');
  return bytes?.toString('utf8') ?? '';
}

export function draftJson(value: unknown) {
  return JSON.stringify(value, (_, field) => typeof field === 'string' ? redactCredentials(field) : field);
}

function publicDraft(manifest: ExamManifest, files: Pack, { digest, seedIdentity }: SetRevision) {
  const { trackId, trackVersion, title, description, displayName, subtitle, kind, language,
    languages, capabilities, requirements, verifyCommands } = manifest;
  const read = (name: string) => editableText(files.get(textPath(name, manifest)));
  return {
    trackId, trackVersion, title, description, displayName, subtitle, kind, language, languages, capabilities, requirements,
    verifyCommands, digest, seedIdentity, knowledge: read(ownerKnowledgePath(manifest)),
    ...(manifest.graders.assertionsScript && { fixedTaskIds: true }),
    tasks: manifest.tasks.map(t => {
      const epoch = manifest.epochs?.find(e => e.taskIds.includes(t.id));
      return { id: t.id, title: t.title, ticket: read(t.file), tags: t.tags,
        expectsOwnerDecision: t.expectsOwnerDecision, epoch: epoch?.title, epochId: epoch?.id };
    }),
  };
}

// A client that echoes a masked preview has not requested a destructive replacement.
function retainMaskedFields(draft: SetDraft, saved: ReturnType<typeof publicDraft>) {
  function restore(fields: object, original: object) {
    for (const [key, value] of Object.entries(original)) {
      if (key === 'tasks' || !Object.hasOwn(fields, key)) continue;
      const masked = draftJson(value);
      const submitted = Reflect.get(fields, key);
      if (masked === JSON.stringify(submitted) || (typeof value === 'string' && key === 'title' &&
          redactCredentials(value).trim() === submitted)) Object.assign(fields, { [key]: value });
    }
  }
  restore(draft, saved);
  for (const task of draft.tasks) {
    const prior = saved.tasks.find(t => t.id === task.id);
    if (prior) restore(task, prior);
  }
}

function editFiles(draft: SetDraft, files: Pack, old?: ExamManifest) {
  const json = files.get('exam.json');
  const { digest, seedIdentity, tasks, knowledge, fixedTaskIds, ...info } = draft;
  info.trackVersion ??= old?.trackVersion ?? initialTrackVersion;
  const raw = json ? JSON.parse(editableText(json)) : {
    schemaVersion: 1, trackId: info.trackId, trackVersion: info.trackVersion, seedDir: 'seed', graders: {},
  };
  const edit = (before: unknown, after: unknown, prose = false) => {
    if (after === undefined || JSON.stringify(before) === JSON.stringify(after)) return;
    const text = JSON.stringify(after);
    requireValid(!text.includes('[REDACTED]'), 'Cannot replace masked content. Reload the original field.', 'importUnsafe');
    validateText(text, prose);
  };
  for (const [key, value] of Object.entries(info)) edit(raw[key], value);
  if (old) requireValid(JSON.stringify(info.verifyCommands) === JSON.stringify(old.verifyCommands),
    'Change executable checks only by importing a reviewed package.');
  else {
    requireValid(info.kind === 'greenfield', 'Import a package with a seed for a brownfield evaluation.');
    files.set('seed/README.md', Buffer.from('# ' + info.title + '\n'));
    raw.testCommand = info.verifyCommands[0];
  }
  for (const key of ['languages', 'capabilities', 'requirements', 'displayName', 'subtitle', 'description'] as const) {
    if (!info[key]) delete raw[key];
  }
  Object.assign(raw, info);
  const existing = new Map(old?.tasks.map(t => [t.id, t]));
  if (old?.graders.assertionsScript) {
    requireValid(tasks.length === existing.size && tasks.every(task => existing.has(task.id)),
      'This assertion script requires the original task IDs. Edit existing tasks or import a revised package.');
  }
  // An unrelated file can already use the default name in an imported package.
  const hasBrief = raw.ownerKnowledgeFile || raw.ownerAdrFile || files.has(defaultKnowledgeFile);
  const owner = old && hasBrief ? textPath(ownerKnowledgePath(old), old)
    : knowledge?.trim() ? 'product-knowledge.md' : undefined;
  if (owner && !hasBrief) {
    requireValid(![...files.keys()].some(file => portableKey(file) === portableKey(owner)), 'The product knowledge path is already in use.');
    raw.ownerKnowledgeFile = owner;
  }
  const keys = new Set<string>();
  if (owner) keys.add(portableKey(owner));
  const original = new Map<string, string>();
  for (const t of old?.tasks ?? []) {
    const file = textPath(t.file, old!);
    requireValid(!keys.has(portableKey(file)), 'Overlapping ticket or knowledge paths.');
    keys.add(portableKey(file));
    original.set(t.id, editableText(files.get(file)));
    files.delete(file);
  }
  if (knowledge !== undefined && owner && knowledge !== editableText(files.get(owner))) {
    edit(editableText(files.get(owner)), knowledge, true);
    if (knowledge.trim()) files.set(owner, Buffer.from(knowledge));
    else {
      requireValid(owner === defaultKnowledgeFile || !files.has(defaultKnowledgeFile),
        'An undeclared knowledge fallback already exists. Resolve it in the source package.');
      files.delete(owner);
      delete raw.ownerKnowledgeFile;
      delete raw.ownerAdrFile;
    }
  }
  // Imported sets can use the default ticket directory for a seed or grader.
  const assets = [old?.seedDir ?? 'seed', ...Object.values(old?.graders ?? {}), ...old?.metricProbes?.map(p => p.script) ?? []];
  const reserved = new Set(assets.map(file => portableKey(file.split('/')[0])));
  for (const file of files.keys()) if (!file.includes('/')) reserved.add(portableKey(file));
  let folder = 'tasks';
  for (let n = 1; reserved.has(folder); n++) folder = 'tickets-' + n;
  const epochs: NonNullable<ExamManifest['epochs']> = [];
  const used = new Set<string>();
  const reservedEpochs = new Set(old?.epochs?.map(e => e.id));
  let nextEpoch = 1;
  const grouped = tasks.some(t => t.epoch);
  const epochTitles = new Map(tasks.map(t => [t.id, t.epoch]));
  // Resolve retained groups before processing additions in display order.
  const retained = new Map<string, string>();
  for (const group of old?.epochs ?? []) {
    const titles = group.taskIds.filter(id => epochTitles.has(id)).map(id => epochTitles.get(id));
    const title = titles.includes(group.title) ? group.title : titles[0];
    if (title && (title === group.title || group.taskIds.every(id => epochTitles.get(id) === title))) {
      retained.set(group.id, title);
    }
  }
  // A new leading ticket inherits the identity of the next saved member in its contiguous draft group.
  const nextMember = new Map<string, string>();
  let member: string | undefined;
  for (let i = tasks.length - 1; i >= 0; i--) {
    const task = tasks[i];
    if (task.epoch !== tasks[i + 1]?.epoch) member = undefined;
    if (existing.has(task.id)) {
      const source = old?.epochs?.find(e => e.taskIds.includes(task.id));
      if (source && retained.get(source.id) === task.epoch) member = task.id;
    } else if (member) nextMember.set(task.id, member);
  }
  raw.tasks = tasks.map((t, index) => {
    const prior = existing.get(t.id);
    const { ticket, epoch, epochId, ...fields } = t;
    requireValid(!used.has(t.id) && (!grouped || epoch), 'Use unique task IDs and assign every task to an epoch.');
    used.add(t.id);
    const file = prior?.file ?? textPath(folder + '/' + t.id + '.md', old ?? raw);
    if (!prior) requireValid(!keys.has(portableKey(file)), 'This ticket path is reserved.');
    requireValid(!files.has(file) && file !== owner, 'Ticket path is already in use.');
    edit(original.get(t.id), ticket, true);
    edit(prior?.title, t.title);
    edit(prior?.tags, t.tags);
    files.set(file, Buffer.from(ticket));
    if (epoch) {
      // The saved partition is authoritative even for clients that omit epochId.
      const memberId = prior ? t.id : nextMember.get(t.id);
      const source = old?.epochs?.find(e => memberId ? e.taskIds.includes(memberId) : e.id === epochId);
      const wholeGroup = source && source.taskIds.every(id => epochTitles.get(id) === epoch);
      // New titles must still describe a contiguous group. Only a saved title can name distinct groups.
      const named = old?.epochs?.find(e => e.title === epoch);
      const adjacent = !source && epochs.at(-1)?.title === epoch ? epochs.at(-1) : undefined;
      const candidate = source?.title === epoch || wholeGroup ? source : adjacent ?? named;
      // Appended tasks can still carry the original title of a renamed group.
      const before = candidate && (retained.get(candidate.id) ?? epoch) === epoch &&
        !epochs.some(e => e.id === candidate.id && e.title !== epoch) ? candidate : undefined;
      if (before?.title !== epoch) validateText(epoch);
      const sameGroup = (e: typeof epochs[number]) => named && before ? e.id === before.id : e.title === epoch;
      if (!epochs.length || !sameGroup(epochs.at(-1)!)) {
        requireValid(!epochs.some(sameGroup), 'Keep each epoch contiguous.');
        while (reservedEpochs.has('epoch-' + nextEpoch)) nextEpoch++;
        epochs.push({ id: before?.id ?? 'epoch-' + nextEpoch++, title: epoch, taskIds: [] });
      }
      epochs.at(-1)!.taskIds.push(t.id);
    }
    return { ...prior, ...fields, tags: t.tags, file, order: index + 1 };
  });
  if (grouped) raw.epochs = epochs;
  else delete raw.epochs;
  ExamManifestSchema.parse(raw);
  files.set('exam.json', Buffer.from(JSON.stringify(raw, null, 2) + '\n'));
}

type SetRevision = Pick<ReturnType<typeof readSetSnapshot>, 'digest' | 'seedIdentity'>;

function checkRevision(dir: string, seedDir: string, expected: SetRevision) {
  requireCurrent(hashDir(dir) === expected.digest && seedDigest(path.join(dir, seedDir)) === expected.seedIdentity);
}

export class SetEditor {
  constructor(private root: string, private mounted: string, private active: (id: string) => boolean = () => false,
    private referenced: (id: string) => boolean = () => false) { }
  private custom(name: string) {
    id.parse(name);
    const dir = resolveCatalogTrack(this.root, this.mounted, name);
    requireValid(path.dirname(dir) === customRoot(this.root), 'The original evaluation set is read-only.');
    return dir;
  }
  read(name: string) {
    const dir = this.custom(name);
    const { manifest, ...revision } = readSetSnapshot(dir, name);
    const draft = publicDraft(manifest, directoryPack(dir, true), revision);
    checkRevision(dir, manifest.seedDir, revision);
    return this.referenced(name) ? { ...draft, referenced: true } : draft;
  }
  async clone(source: string, target: string) {
    const dir = resolveCatalogTrack(this.root, this.mounted, source);
    const { manifest: original, ...revision } = readSetSnapshot(dir, source);
    const officialDigest = revision.digest;
    const files = directoryPack(dir, true);
    checkRevision(dir, original.seedDir, revision);
    const raw = JSON.parse(files.get('exam.json')!.toString());
    raw.trackId = id.parse(target);
    raw.displayName = (original.displayName ?? original.title).slice(0, 112) + ' · ' + raw.trackId;
    raw.forkedFrom = { id: source, officialDigest };
    files.set('exam.json', Buffer.from(JSON.stringify(raw, null, 2) + '\n'));
    return this.publish(target, files);
  }
  async write(input: unknown, target?: string, dryRun = false) {
    const { referenced: _, allowOverwriteReferenced, ...draft } = (target ? updateDraftSchema : draftSchema).parse(input);
    const dir = target ? this.custom(target) : undefined;
    const original = dir && target ? readSetSnapshot(dir, target) : undefined;
    const saved = original?.manifest;
    if (original) requireCurrent(target === draft.trackId && (!draft.digest || draft.digest === original.digest) &&
      (!draft.seedIdentity || draft.seedIdentity === original.seedIdentity));
    const files = dir ? directoryPack(dir, true) : new Map<string, Buffer>();
    const before = saved && publicDraft(saved, files, original!);
    if (before && draft.digest) retainMaskedFields(draft, before);
    const previous = before && updateDraftSchema.safeParse(before);
    if (!previous?.success || JSON.stringify(draft) !== JSON.stringify(previous.data)) editFiles(draft, files, saved);
    return this.publish(draft.trackId, files, original, dryRun, allowOverwriteReferenced);
  }
  private async publish(name: string, files: Pack, original?: SetRevision, dryRun = false, confirmed = false) {
    id.parse(name);
    const root = checkedDirectory(customRoot(this.root), true)!;
    const dir = path.join(root, name);
    const stage = fs.mkdtempSync(path.join(root, '.d2b-edit-'));
    try {
      writePack(stage, files);
      directoryPack(stage, true);
      const gate = await runExamGate(stage, { studioRoot: this.root, expectedTrackId: name, staticOnly: true, skipLlmGate: true });
      requireValid(gate.status === 'PASS', 'Static preflight failed. Check the sequence, tickets and required files.', 'importGate');
      const manifest = loadExamManifest(stage, name);
      return withSetWrite(this.root, () => {
        if (dryRun) {
          if (original) checkRevision(dir, manifest.seedDir, original);
          return manifest;
        }
        requireValid(checkedDirectory(root) === root && !this.active(name), 'The set is busy.');
        if (!original) {
          requireAvailableTrack(this.root, this.mounted, name);
          requireValid(!fs.lstatSync(dir, { throwIfNoEntry: false }), 'The evaluation set ID is reserved or already registered.', 'importConflict');
          fs.renameSync(stage, dir);
        } else {
          if (!confirmed && this.referenced(name)) {
            throw new CatalogError('Previous runs use this set. Confirm the overwrite or clone it first.', 409, 'set_referenced');
          }
          requireCurrent(this.custom(name) === dir);
          checkRevision(dir, manifest.seedDir, original);
          const backup = path.join(root, '.d2b-previous-' + randomUUID());
          fs.renameSync(dir, backup);
          try { fs.renameSync(stage, dir); } catch (error) { fs.renameSync(backup, dir); throw error; }
          fs.rmSync(backup, { recursive: true, force: true });
        }
        return manifest;
      });
    } finally { fs.rmSync(stage, { recursive: true, force: true }); }
  }
  remove(name: string, expectedDigest?: string, allowDeleteReferenced = false, expectedSeedIdentity?: string) {
    withSetWrite(this.root, () => {
      const dir = this.custom(name);
      requireValid(!this.active(name), 'The set is busy.');
      const { manifest, ...revision } = readSetSnapshot(dir, name);
      directoryPack(dir, true);
      requireCurrent((expectedDigest === undefined || expectedDigest === revision.digest) &&
        (expectedSeedIdentity === undefined || expectedSeedIdentity === revision.seedIdentity));
      if (!allowDeleteReferenced && this.referenced(name)) {
        throw new CatalogError('Previous runs use this set. Confirm deletion first.', 409, 'set_referenced');
      }
      requireCurrent(this.custom(name) === dir);
      checkRevision(dir, manifest.seedDir, revision);
      fs.rmSync(dir, { recursive: true });
    });
  }
}
