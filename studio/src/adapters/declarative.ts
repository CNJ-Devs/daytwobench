import { packLimits, workflowLimits } from '../core/input-limits.js';
import { colorPattern, sha256Pattern } from '../core/patterns.js';
import { catalogMounts } from '../core/workspace.js';
import { compatibility, fork } from '../core/catalog-schema.js';
import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { z } from 'zod';
import { ArmIdSchema, BUILTIN_ARM_IDS } from '../core/types.js';
import { portableText, WorkflowRuntimeSchema, workflowEnvironment, provisionRuntime } from '../core/workflow-runtime.js';
import { overlapsProtectedPaths } from '../core/protected-paths.js';
import { checkedDirectory, withLocalFile, writeLocalFile } from '../core/safe-files.js';
import { CatalogError, directoryPack, importPack, packagePaths, registerPack, relativeFile,
  requireValid, validatePackFile, writePack, type Pack } from '../core/packs.js';
import { promptBuilders, type ArmAdapter } from './base.js';

const text = (max: number) => z.string().trim().min(1).max(max).refine(portableText);
const relative = text(384).refine(relativeFile);
const editable = z.object({
  displayName: text(workflowLimits.displayName), paradigm: text(workflowLimits.paradigm),
  description: text(workflowLimits.description),
  color: z.string().length(workflowLimits.color).regex(colorPattern),
  prompts: z.object({
    onboarding: text(workflowLimits.onboarding), task: text(workflowLimits.task), rework: text(workflowLimits.rework),
  }).strict(),
}).strict();
const definition = editable.extend({
  id: ArmIdSchema.refine(id => id !== 'custom' && portableText(id) && !BUILTIN_ARM_IDS.some(value => value === id)),
  assets: z.array(z.object({ source: relative, mount: relative }).strict()).max(48),
  runtime: WorkflowRuntimeSchema.optional(),
  compatibility: compatibility.optional(),
  forkedFrom: fork.optional(),
  reworkTemplate: z.literal('complete').optional(),
  executables: z.array(relative).max(128).optional(),
}).strict();
export const WorkflowSchema = definition.extend({ pin: z.string().regex(sha256Pattern) }).strict();
export type Workflow = z.infer<typeof WorkflowSchema>;
// Authoring accepts instructions only. A package with files always needs its original pin.
const draftSchema = definition.omit({
  runtime: true, forkedFrom: true, reworkTemplate: true, executables: true,
}).extend({ assets: z.tuple([]).default([]) }).strict();

export function prepareWorkflowDraft(input: unknown): Workflow {
  const result = draftSchema.safeParse(input);
  if (!result.success) {
    const issue = result.error.issues[0];
    const field = issue.path.join('.');
    if (field === 'id' && BUILTIN_ARM_IDS.includes((input as Workflow).id as typeof BUILTIN_ARM_IDS[number])) {
      throw new CatalogError('This workflow ID is reserved.', 409, 'importConflict');
    }
    if (field === 'assets' || issue.code === 'unrecognized_keys') {
      throw new CatalogError('Use only draft fields. Import a pinned package for files or runtime dependencies.');
    }
    throw new CatalogError(field ? 'Invalid workflow field ' + field + '.' : 'Invalid workflow draft.',
      400, 'invalid_workflow', { field });
  }
  const workflow = { ...result.data, pin: workflowDigest(new Map(), result.data) };
  validatePackFile('workflow.json', Buffer.from(JSON.stringify(workflow, null, 2) + '\n'));
  return workflow;
}
export type WorkflowOrigin = 'custom' | 'external' | 'snapshot';
export interface WorkflowAdapter extends ArmAdapter {
  origin: WorkflowOrigin;
  mountedFiles: string[];
  workflow: Workflow;
  source: string;
}

export function isWorkflowAdapter(adapter: ArmAdapter): adapter is WorkflowAdapter {
  return 'workflow' in adapter && 'origin' in adapter;
}

// Hash a canonical manifest and the exact bytes of all files. Manifest formatting is immaterial.
export function workflowDigest(files: Pack, input: unknown) {
  const { pin: _, ...fields } = input as Workflow;
  const canonical = definition.parse(fields);
  const hash = createHash('sha256').update(JSON.stringify(canonical)).update('\0');
  for (const name of [...files.keys()].filter(name => name !== 'workflow.json').sort()) {
    const data = files.get(name)!;
    hash.update(name).update('\0').update(String(data.length)).update('\0').update(data);
  }
  return hash.digest('hex');
}

function layout(workflow: Workflow, files: Pack) {
  const mounted: Pack = new Map();
  const claimed = new Set<string>(['workflow.json']);
  const claimTarget = packagePaths();
  for (const { source, mount } of workflow.assets) {
    requireValid(source !== 'workflow.json' && !/^(\.git|\.codex|\.forge)(?:$|\/)/i.test(mount));
    let matched = false;
    for (const [file, bytes] of files) {
      if (file !== source && !file.startsWith(source + '/')) continue;
      const target = mount + file.slice(source.length);
      requireValid(!claimed.has(file));
      claimTarget(target);
      claimed.add(file);
      mounted.set(target, bytes);
      matched = true;
    }
    requireValid(matched, 'A workflow asset is missing.');
  }
  requireValid(claimed.size === files.size, 'Declare every workflow asset.');
  for (const executable of workflow.executables ?? []) requireValid(mounted.has(executable));
  return mounted;
}

function readPackage(dir: string, derivePin = false) {
  const files = directoryPack(dir);
  const input = JSON.parse(files.get('workflow.json')?.toString() ?? 'null');
  const actual = workflowDigest(files, input);
  const workflow = WorkflowSchema.parse(derivePin ? { ...input, pin: actual } : input);
  return { workflow, actual, assets: layout(workflow, files), files };
}

export function pinWorkflow(dir: string) {
  return readPackage(path.resolve(dir), true).actual;
}

// Check both the manifest pin and the content against the catalog entry before
// copying any files. Deriving a new pin is reserved for explicit authoring.
export function pinnedPackage(adapter: WorkflowAdapter) {
  const current = readPackage(adapter.source);
  requireValid(current.actual === adapter.workflow.pin && current.workflow.pin === current.actual,
    'Workflow package digest changed.');
  return current;
}

export function loadWorkflow(dir: string, origin: WorkflowOrigin, expected?: string): WorkflowAdapter {
  const { workflow, actual, assets } = readPackage(dir);
  const { id, pin, prompts } = workflow;
  requireValid(path.basename(dir) === id && (!expected || pin === expected), 'Workflow snapshot does not match its run.');
  const integrity = () => {
    const current = readPackage(dir);
    return { matched: current.actual === pin && current.workflow.pin === pin,
      expectedSha256: pin, actualSha256: current.actual, checkedAt: new Date().toISOString(), target: 'workflow/' + id };
  };
  return {
    ...workflow, origin, workflow, source: dir, mountedFiles: [...assets.keys()],
    getMetadata: () => ({ digest: pin, ready: pin === actual, version: 'snapshot-' + pin.slice(0, 12) }),
    getRuntimeEnv(ctx) {
      return workflowEnvironment(ctx.studioRoot, workflow.runtime, ctx.isolationMode ?? 'seatbelt', ctx.repoDir, ctx.armDir);
    },
    verifyIntegrity: () => [integrity()],
    async provision(ctx, protectedPaths = [], previousAssets) {
      ctx.abortSignal?.throwIfAborted();
      const start = performance.now();
      const current = pinnedPackage(this);
      // Exclusive creation prevents overwriting seed files or following a seed link.
      const runtime = this.getRuntimeEnv(ctx);
      const checks = this.verifyIntegrity(ctx);
      requireValid(checks.every(check => check.matched), 'Workflow or bundled runtime changed.');
      const mountedFiles = [...current.assets.keys()];
      requireValid(!overlapsProtectedPaths(mountedFiles, protectedPaths), 'Workflow assets overlap protected paths.');
      // An isolated pin upgrade can replace only regular files mounted by the verified predecessor.
      for (const name of mountedFiles) {
        if (!previousAssets?.has(name)) continue;
        const file = path.join(ctx.repoDir, name);
        if (withLocalFile(file, () => true)) fs.unlinkSync(file);
      }
      writePack(ctx.repoDir, current.assets);
      for (const file of workflow.executables ?? []) fs.chmodSync(path.join(ctx.repoDir, file), 0o700);
      await provisionRuntime(ctx, workflow.runtime);
      return { mountedFiles, provisioningMs: Math.round(performance.now() - start), ...runtime, integrity: checks, notes: [] };
    },
    ...promptBuilders(prompts, workflow.reworkTemplate),
  };
}

export function snapshotWorkflow(adapter: WorkflowAdapter, runDir: string) {
  const { files, actual } = pinnedPackage(adapter);
  const target = path.join(runDir, 'workflows', adapter.id);
  writePack(target, files);
  const saved = loadWorkflow(target, 'snapshot', actual);
  requireValid(saved.getMetadata().ready);
  return actual;
}

export class WorkflowStore {
  private custom: string;
  public readonly external?: string;
  constructor(root: string, override: string | null | undefined = catalogMounts().workflowsDir) {
    this.custom = path.resolve(root, 'workflows/custom');
    if (override != null) {
      requireValid(override.trim() && !override.includes('\0'), 'Invalid workflows directory.');
      this.external = checkedDirectory(path.resolve(override));
      requireValid(this.external, 'Workflows directory not found.');
    }
  }
  list() {
    const items = new Map<string, WorkflowAdapter>();
    for (const [dir, origin] of [[checkedDirectory(this.custom), 'custom'], [this.external, 'external']] as const) {
      if (!dir) continue;
      for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        if (!entry.isDirectory() || !ArmIdSchema.safeParse(entry.name).success || items.has(entry.name)) continue;
        try {
          const adapter = loadWorkflow(path.join(dir, entry.name), origin);
          items.set(adapter.id, adapter);
        } catch { /* Invalid or linked packages cannot register an arm. */ }
      }
    }
    return [...items.values()];
  }
  async create(body: unknown) {
    return this.register(importPack(body, 'workflow.json'));
  }
  async createDraft(body: unknown) {
    const workflow = prepareWorkflowDraft(body);
    return this.register(new Map([['workflow.json', Buffer.from(JSON.stringify(workflow, null, 2) + '\n')]]));
  }
  async register(files: Pack) {
    return registerPack(this.custom, files, async stage => {
      const { workflow, actual } = readPackage(stage);
      requireValid(actual === workflow.pin, 'Workflow digest mismatch.', 'importPin');
      if (this.external && fs.lstatSync(path.join(this.external, workflow.id), { throwIfNoEntry: false })) {
        throw new CatalogError('This ID is already registered.', 409, 'importConflict');
      }
      return { id: workflow.id, data: workflow };
    });
  }
  private customPackage(id: string) {
    requireValid(ArmIdSchema.safeParse(id).success && !BUILTIN_ARM_IDS.some(name => name === id));
    const folder = path.join(this.custom, id);
    try {
      const data = readPackage(folder);
      requireValid(data.workflow.id === id && data.actual === data.workflow.pin);
      return { ...data, folder };
    } catch { throw new CatalogError('Cannot edit this workflow. Check its ID and pin.'); }
  }
  update(id: string, body: unknown) {
    const { files, workflow, folder } = this.customPackage(id);
    const patch = editable.extend({ compatibility: compatibility.nullish(), expectedPin: WorkflowSchema.shape.pin.optional() }).safeParse(body);
    requireValid(patch.success, 'Invalid workflow settings.');
    const { expectedPin, ...edits } = patch.data;
    if (expectedPin !== undefined && expectedPin !== workflow.pin) throw new CatalogError('Workflow changed. Reload before saving.', 409);
    const changed = { ...workflow, ...edits,
      compatibility: edits.compatibility === null ? undefined : edits.compatibility ?? workflow.compatibility };
    changed.pin = workflowDigest(files, changed);
    const manifest = JSON.stringify(changed, null, 2) + '\n';
    const manifestBytes = Buffer.from(manifest);
    const size = manifestBytes.length;
    let total = size;
    for (const [file, content] of files) if (file !== 'workflow.json') total += content.length;
    requireValid(size <= packLimits.fileBytes && total <= packLimits.bytes, 'The edited workflow exceeds the package size limit.');
    validatePackFile('workflow.json', manifestBytes);
    writeLocalFile(path.join(folder, 'workflow.json'), manifest, false);
    return changed;
  }
  delete(id: string, expectedPin?: string) {
    const { folder, files, workflow } = this.customPackage(id);
    if (expectedPin !== undefined && expectedPin !== workflow.pin) throw new CatalogError('Workflow changed. Reload it.', 409);
    // Only remove files that passed validation and belong to the pinned package.
    const directories = new Set<string>();
    const targets = [...files.keys()];
    for (const entry of [...targets, ...(files.directories ?? [])]) {
      requireValid(relativeFile(entry));
      const target = path.join(folder, entry);
      requireValid(target.startsWith(folder + path.sep));
      const parent = files.directories?.has(entry) ? target : path.dirname(target);
      for (let p = parent; p !== folder; p = path.dirname(p)) directories.add(p);
    }
    for (const dir of directories) requireValid(checkedDirectory(dir));
    for (const file of targets) fs.unlinkSync(path.join(folder, file));
    for (const dir of [...directories].sort((a, b) => b.length - a.length)) fs.rmdirSync(dir);
    fs.rmdirSync(folder);
  }
}
