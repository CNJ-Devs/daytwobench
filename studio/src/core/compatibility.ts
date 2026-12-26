import type { Diagnostic } from './diagnostics.js';
import { defaultHarness, harnessSupportsModel, type HarnessChoice } from './harness-contract.js';
// Shared by the browser and host. All machine-specific observations are inputs.
import type { z } from 'zod';
import type { compatibility, requirements } from './catalog-schema.js';
import type { SandboxMode } from './tool-contract.js';
import type { ModelBinding } from './model-contract.js';
import type { ModelRecord, ModelParameters } from './models.js';
import type { Profile } from './profiles.js';
import type { ExamManifest, RunConfig, RunInput, TaskManifestEntry } from './types.js';
export type Requirements = z.infer<typeof requirements>;
type WorkflowCompatibility = z.infer<typeof compatibility>;
type ReasonCode =
  | 'harness_missing' | 'harness_sandbox' | 'harness_model' | 'harness_unavailable' | 'agent_only'
  | 'language' | 'kind' | 'capability_required' | 'capability_excluded' | 'set_sandbox' | 'set_missing'
  | 'host_tool' | 'node_version' | 'python_version' | 'model_missing' | 'auxiliary_only' | 'effort'
  | 'workflow_unavailable' | 'profile_missing' | 'automatic' | 'po_disabled' | 'knowledge_missing'
  | 'model_parameter' | 'sandbox_unavailable' | 'hidden' | 'credentials_missing' | 'preflight_timeout'
  | 'disk_low' | 'disk_unavailable';
export type Finding = { code: ReasonCode; detail: string; role?: string; armId?: string; diagnostic?: Diagnostic };
type ModelChoice = ModelBinding & Pick<ModelRecord, 'id' | 'paramsSchema'>;
type ModelSelection = Pick<RunConfig, 'model'> & Pick<RunInput,
  'harness' | 'isolationMode' | 'oracleEnabled' | 'handoffQaEnabled' | 'judgeModel' | 'reasoningEffort' | 'judgeReasoningEffort' | 'modelParams'>;
type TrackChoice = Pick<ExamManifest, 'language' | 'kind' | 'languages' | 'capabilities' | 'requirements'> & {
  tasks: Pick<TaskManifestEntry, 'expectsOwnerDecision'>[];
  hasKnowledge?: boolean;
};
export const modelRoles = (model: Pick<ModelChoice, 'runner' | 'bridge'>): ('agent' | 'auxiliary')[] =>
  model.runner === 'harness' ? ['agent'] : model.runner === 'codex-cli' || model.bridge ? ['agent', 'auxiliary'] : ['auxiliary'];

const languageAliases = new Map([['js', 'javascript'], ['node', 'javascript'], ['node.js', 'javascript'], ['nodejs', 'javascript'],
  ['tsx', 'typescript'], ['ts', 'typescript'], ['jsx', 'javascript'], ['py', 'python'], ['py3', 'python'], ['python3', 'python'],
  ['golang', 'go'], ['rs', 'rust'], ['rb', 'ruby'], ['kt', 'kotlin'], ['csharp', 'c#'], ['cpp', 'c++'], ['sh', 'shell'], ['bash', 'shell']]);

function normalizeLanguage(value: string): string {
  const key = value.trim().toLowerCase().replace(/\s+/g, ' ');
  return languageAliases.get(key) ?? key;
}

export function languagesOf(set: Pick<TrackChoice, 'language' | 'languages'>) {
  let value = set.language;
  while (/\([^()]*\)/.test(value)) value = value.replace(/\([^()]*\)/g, '');
  const values = set.languages ?? value.replace(/c\+\+/ig, 'cpp').split(/[+,/]/);
  return [...new Set(values.map(normalizeLanguage).filter(Boolean))];
}
export function armFindings(track: TrackChoice, rule: WorkflowCompatibility | undefined, armId: string): Finding[] {
  if (!rule) return [];
  const issues: Finding[] = [];
  const add = (code: ReasonCode, detail: string) => issues.push({ code, detail, armId });
  const supported = rule.languages?.map(normalizeLanguage);
  if (supported?.length) {
    const actual = languagesOf(track);
    const matched = actual.filter(language => supported.includes(language));
    if (!matched.length || (rule.languageMatch === 'all' && matched.length !== actual.length)) {
      add('language', actual.filter(language => !matched.includes(language)).join(', ') || track.language);
    }
  }
  if (rule.kinds && !rule.kinds.some(kind => kind === track.kind)) add('kind', track.kind);
  const capabilities = new Set(track.capabilities);
  for (const cap of rule.requiredCapabilities ?? []) if (!capabilities.has(cap)) add('capability_required', cap);
  for (const cap of rule.excludedCapabilities ?? []) if (capabilities.has(cap)) add('capability_excluded', cap);
  return issues;
}
export function setFindings(track: TrackChoice, mode: SandboxMode, hostIssues: Finding[] = []) {
  const findings = [...hostIssues];
  if (track.requirements?.sandboxes && !track.requirements.sandboxes.includes(mode)) findings.push({ code: 'set_sandbox', detail: mode });
  return findings;
}
export function poWarnings(track: TrackChoice, enabled: boolean, automatic = false): Finding[] {
  const issues: Finding[] = [];
  if (automatic) issues.push({ code: 'automatic', detail: '' });
  if (!automatic && !enabled && track.tasks.some(t => t.expectsOwnerDecision)) issues.push({ code: 'po_disabled', detail: '' });
  if (enabled && track.hasKnowledge === false) issues.push({ code: 'knowledge_missing', detail: '' });
  return issues;
}
export function modelFindings(models: ModelChoice[], config: ModelSelection, profile: Pick<Profile, 'router' | 'owner'> | undefined,
  harness?: Pick<HarnessChoice, 'protocol' | 'id' | 'sandboxes'>, profileModels: ModelChoice[] = [], replay = false): Finding[] {
  const issues: Finding[] = [];
  const selected = config.harness ?? defaultHarness;
  if (selected !== defaultHarness && harness?.id !== selected)
    issues.push({ code: 'harness_missing', detail: selected });
  else if (harness && config.isolationMode && !harness.sandboxes.includes(config.isolationMode))
    issues.push({ code: 'harness_sandbox', detail: selected });
  function check(role: 'agent' | 'judge' | 'router' | 'owner', id: string, effort?: ModelParameters[string]) {
    const model = models.find(m => m.id === id) ??
      (role === 'router' || role === 'owner' ? profileModels.find(m => m.id === id) : undefined);
    if (!model) { issues.push({ code: 'model_missing', detail: id, role }); return; }
    if (role === 'agent' && !modelRoles(model).includes('agent')) issues.push({ code: 'auxiliary_only', detail: id, role });
    else if (role === 'agent' && (harness || selected === defaultHarness) &&
      !harnessSupportsModel(harness, model))
      issues.push({ code: 'harness_model', detail: selected + ' · ' + id, role });
    if (role !== 'agent' && !modelRoles(model).includes('auxiliary'))
      issues.push({ code: 'agent_only', detail: id, role });
    const choices = model.paramsSchema.properties.reasoningEffort?.enum;
    // The pinned Docker bridge always emits an effort argument for native CLI agents.
    if (role === 'agent' && config.isolationMode === 'docker' && model.runner === 'codex-cli' && !choices) {
      issues.push({ code: 'harness_model', detail: selected + ' · ' + id, role });
    } else if (effort !== undefined && ((choices && !choices.includes(effort)) || (!choices && model.runner === 'codex-cli'))) {
      issues.push({ code: 'effort', detail: id + ' · ' + String(effort), role });
    }
  }
  check('agent', config.model, config.modelParams?.reasoningEffort ?? config.reasoningEffort);
  if (!replay && (config.handoffQaEnabled !== false || (config.judgeModel && config.judgeModel !== config.model))) {
    const judge = config.judgeModel || config.model;
    const nativeDefault = models.some(m => m.id === judge && m.runner === 'codex-cli' && !m.paramsSchema.properties.reasoningEffort);
    check('judge', judge, config.judgeReasoningEffort ?? (nativeDefault ? undefined : 'medium'));
  }
  if (!profile) issues.push({ code: 'profile_missing', detail: '' });
  else {
    check('router', profile.router.model, profile.router.reasoningEffort);
    if (!replay || config.oracleEnabled) check('owner', profile.owner.model, profile.owner.reasoningEffort);
  }
  return issues;
}

const remedies: Partial<Record<ReasonCode, string>> = {
  effort: 'Invalid model parameter',
  model_parameter: 'Invalid model parameter',
  harness_missing: 'Register the selected harness',
  harness_sandbox: 'This harness requires Docker. Seatbelt cannot provide a network-isolated API bridge',
  harness_model: 'Choose a model with the matching harness protocol',
  harness_unavailable: 'Harness not installed in the selected environment',
  agent_only: 'Choose a separate auxiliary model for this role',
  model_missing: 'Register the model before starting a run',
  auxiliary_only: 'Enable the Codex bridge to use this model as an agent',
};
export class CompatibilityError extends Error {
  constructor(readonly findings: Finding[]) {
    super(findings.map(f => [f.armId, f.role, remedies[f.code] ?? f.code, f.detail].filter(Boolean).join(' · ')).join('. '));
  }
}
