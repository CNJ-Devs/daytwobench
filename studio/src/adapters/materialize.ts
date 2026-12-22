import { hashBuffer } from '../core/hash.js';
import { ArmIdSchema } from '../core/types.js';
import type { ArmAdapter } from './base.js';
import { getAdapter, getAdapterReadiness } from './registry.js';
import { isWorkflowAdapter, pinnedPackage, workflowDigest, WorkflowSchema, type WorkflowStore } from './declarative.js';

export function workflowFingerprint(root: string, adapter: ArmAdapter) {
  const meta = getAdapterReadiness(root, adapter);
  return hashBuffer(JSON.stringify({ id: adapter.id, prompts: adapter.prompts, version: meta.version,
    vendor: meta.digest, ready: meta.ready }));
}

export async function cloneWorkflow(root: string, store: WorkflowStore, source: string, newId: string) {
  const adapter = getAdapter(ArmIdSchema.parse(source), store.list());
  const external = isWorkflowAdapter(adapter) ? pinnedPackage(adapter) : undefined;
  const files = external?.files ?? new Map<string, Buffer>();
  const fields = {
    ...(external?.workflow ?? { paradigm: adapter.paradigm, color: adapter.color, description: adapter.description,
      prompts: adapter.prompts, assets: [], reworkTemplate: 'complete' as const }),
    id: ArmIdSchema.parse(newId), displayName: adapter.displayName.slice(0, 97 - newId.length) + ' · ' + newId,
    forkedFrom: { id: source, officialDigest: external?.workflow.pin ?? workflowFingerprint(root, adapter) },
  };
  const workflow = WorkflowSchema.parse({ ...fields, pin: workflowDigest(files, fields) });
  files.set('workflow.json', Buffer.from(JSON.stringify(workflow, null, 2) + '\n'));
  return store.register(files);
}
