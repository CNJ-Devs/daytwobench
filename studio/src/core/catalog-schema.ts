import { initialTrackVersion, trackVersionPattern } from './track-identity.js';
import { z } from 'zod';
import { publicIdentifier, serviceToken, isPrototypeKey, modelIdPattern, safeIdPattern, sha256Pattern, slugPattern, taskIdPattern } from './patterns.js';
import { unchangedByRedaction } from './codex-home.js';
import { sandboxModes } from './tool-contract.js';

export const Sandbox = z.enum(sandboxModes);
export const sandboxes = z.array(Sandbox).min(1).max(sandboxModes.length);
export const HarnessId = z.string().regex(slugPattern)
  .refine(id => !isPrototypeKey(id) && id !== 'custom' && publicIdentifier(id) && unchangedByRedaction(id));
export const EntryId = z.string().regex(modelIdPattern);

const name = z.string().trim().min(1).max(96).regex(/^[\p{L}\d][\p{L}\d_.:+# -]*$/u);
const names = z.array(name).max(96);
// Track metadata is descriptive. Keep the narrower identifier rules for executable integrations.
export const capabilities = z.array(z.string().min(1));
export const languages = capabilities.min(1);
export const requirements = z.object({
  sandboxes: z.array(Sandbox).min(1).optional(),
  hostTools: z.array(z.string().min(1)).optional(),
  minNodeMajor: z.number().int().min(1).optional(),
  minPythonMinor: z.string().min(1).optional(),
}).strict();
export const compatibility = z.object({
  languages: names.min(1).optional(), languageMatch: z.enum(['any', 'all']).optional(),
  kinds: z.array(z.enum(['greenfield', 'brownfield'])).min(1).max(2).optional(),
  requiredCapabilities: names.optional(), excludedCapabilities: names.optional(),
}).strict();
export const fork = z.object({
  id: EntryId,
  officialDigest: z.string().regex(sha256Pattern),
}).strict();
export function mappedPath(length: number, depth: number) {
  return z.string().min(1).max(length).refine(value => {
    const parts = value.split('.');
    return parts.length <= depth && parts.every(key => /^[a-zA-Z0-9_-]+$/.test(key) &&
      !isPrototypeKey(key));
  });
}

const price = z.number().finite().nonnegative();
export const pricing = z.object({ inputPer1M: price, cachedInputPer1M: price, outputPer1M: price }).strict();
export type Price = z.infer<typeof pricing>;

export const SafeIdSchema = z.string().regex(safeIdPattern);
export const TrackVersionSchema = z.string().regex(trackVersionPattern, 'Use SemVer without build metadata.')
  .refine(unchangedByRedaction, 'Use a version without credentials.');
export const TaskIdSchema = z.string().regex(taskIdPattern);
// Check the generated run ID as well. A bare prefix can become a redacted token once dated.
export const setId = SafeIdSchema.max(128).refine(value =>
  !isPrototypeKey(value) && value.toLowerCase() !== 'custom' && !serviceToken.test(value + '-2026010100000000') && publicIdentifier(value) && unchangedByRedaction(value));
const text = z.string().trim().min(1).max(512);
const draftTasks = z.array(z.object({
  id: TaskIdSchema, title: text, ticket: z.string().max(256 * 1024).refine(v => !!v.trim()),
  tags: capabilities.optional(), expectsOwnerDecision: z.boolean().optional(), epoch: text.optional(), epochId: z.string().trim().min(1).optional(),
}).strict()).min(1);
export const draftSchema = z.object({
  trackId: setId, trackVersion: TrackVersionSchema.optional(),
  title: text, description: z.string().max(4096).optional(), displayName: text.max(256).optional(), subtitle: text.optional(),
  kind: z.enum(['greenfield', 'brownfield']), language: text, languages: languages.optional(),
  capabilities: capabilities.optional(), requirements: requirements.optional(),
  tasks: draftTasks.max(99),
  knowledge: z.string().max(1024 * 1024).optional(), verifyCommands: z.array(z.string().max(512).refine(v => !!v.trim())).min(1).max(64),
  digest: z.string().regex(sha256Pattern).optional(), seedIdentity: z.string().regex(sha256Pattern).optional(),
  fixedTaskIds: z.boolean().optional(),
  referenced: z.boolean().optional(), allowOverwriteReferenced: z.boolean().optional(),
}).strict();
// Existing verification commands are immutable and checked against the imported manifest.
export const updateDraftSchema = draftSchema.extend({ verifyCommands: z.array(z.string()) });
// Imported sets may occupy every two-digit ID, including task-00.
export const fullSetDraftSchema = updateDraftSchema.extend({ tasks: draftTasks.max(100) });
export type SetDraft = z.infer<typeof draftSchema>;
export const setTemplate: SetDraft = {
  trackId: 'new-evaluation', trackVersion: initialTrackVersion, title: 'New evaluation', kind: 'greenfield', language: 'TypeScript',
  verifyCommands: ['node --test'], tasks: [{ id: 'task-01', title: '', ticket: '' }],
};
