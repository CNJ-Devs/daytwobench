import { tryLocked } from './ownership-lock.js';
import { probeTimeout } from './process.js';
import { isPrototypeKey, modelIdSyntax, parameterPattern, publicIdentifier } from './patterns.js';
import { apiKeyEnvPattern, cliChoices, matchesParameter, modelEndpoint } from './model-contract.js';
import { defaultHarness, protocols, protocolRoutes } from './harness-contract.js';
import { HarnessId, mappedPath, pricing } from './catalog-schema.js';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { execFileSync } from 'node:child_process';
import { z } from 'zod';
import { credentialIndex, redactSecrets } from './codex-home.js';
import { safeText } from './profiles.js';
import { createDefinition, definitionIds, readLocalJson, recoverPublication, withLocalFile, writeLocalFile } from './safe-files.js';
import { CatalogError, requireValid } from './packs.js';
import { hashBuffer } from './hash.js';
import { installedCli } from './transport.js';
import { ReasoningEffortSchema, type RunState } from './types.js';

const clean = (max: number) => z.string().trim().min(1).max(max)
  .refine(value => safeText(value) && redactSecrets(value) === value);
const modelId = clean(128).refine(id => modelIdSyntax.test(id) && !isPrototypeKey(id) && publicIdentifier(id));
const property = z.string().regex(parameterPattern)
  .refine(name => !/^(?:constructor|prototype|model|messages|input|prompt|reasoning_effort|tools|stream|headers|response_format)$/i.test(name) &&
    publicIdentifier(name) && redactSecrets(name) === name);
const scalar = z.union([z.number().finite(), z.boolean(), clean(256)]);
const field = z.object({
  title: clean(100).optional(), description: clean(500).optional(),
  type: z.enum(['string', 'integer', 'number', 'boolean']), default: scalar,
  enum: z.array(scalar).nonempty().max(64).optional(),
  minimum: z.number().finite().optional(), maximum: z.number().finite().optional(),
}).strict();
const params = z.object({
  type: z.literal('object'), properties: z.record(property, field), additionalProperties: z.literal(false).default(false),
  required: z.array(property).optional(),
}).strict();
const base = z.object({ id: modelId, displayName: clean(100), paramsSchema: params, pricing: pricing.optional() });
const fieldPath = mappedPath(192, 10);
const endpoint = clean(1024).refine(text => {
  const dest = modelEndpoint(text);
  return !!dest && safeText(dest.path);
});
const apiKeyEnv = z.string().regex(apiKeyEnvPattern).optional();
const codex = base.extend({ runner: z.literal('codex-cli') }).strict();
const adapter = base.extend({
  runner: z.literal('http-adapter'), endpoint, apiKeyEnv,
  bridge: z.boolean().default(false),
  preProcess: z.object({
    headers: z.record(z.string().regex(/^(?:Authorization|[Xx]-[A-Za-z0-9-]{1,60}|[Aa]pi-[Kk]ey)$/),
      z.enum(['bearer', 'apiKey'])).default({}),
    body: z.record(fieldPath, fieldPath).default({}),
  }).strict().default({}),
  postProcess: z.object({
    content: fieldPath.default('choices.0.message.content'),
    toolCalls: fieldPath.default('choices.0.message.tool_calls'),
    inputTokens: fieldPath.default('usage.prompt_tokens'), outputTokens: fieldPath.default('usage.completion_tokens'),
    cachedTokens: fieldPath.default('usage.prompt_tokens_details.cached_tokens'),
  }).strict().default({}),
}).strict();
const harnessModel = base.extend({
  runner: z.literal('harness'),
  protocol: z.enum(protocols),
  harnesses: z.array(HarnessId).min(1).max(32).optional(),
  endpoint: endpoint.optional(),
  apiKeyEnv,
}).strict();
export type HarnessModel = z.infer<typeof harnessModel>;
export type HttpModel = z.infer<typeof adapter>;
export type ModelRecord = HarnessModel | HttpModel | z.infer<typeof codex>;
export type ModelParameters = Record<string, z.infer<typeof scalar>>;
export type ListedModel = ModelRecord & { origin: 'custom' | 'cli'; detected: boolean };
function validValue(spec: z.infer<typeof field>, value: unknown) {
  return scalar.safeParse(value).success && matchesParameter(spec, value);
}

const permittedCliValues = new Map(Object.entries(cliChoices));

// Object refinements also run on invalid strings. Only read an approved, own environment key.
function rawCredential(name?: string) {
  if (name && apiKeyEnvPattern.test(name) && Object.hasOwn(process.env, name)) return process.env[name];
}

export function modelCredential(name?: string, runner: 'http-adapter' | 'harness' = 'http-adapter') {
  const value = rawCredential(name);
  // Metadata checks still need the original bytes even if launch would reject them.
  return runner === 'harness' ? value : value?.trim();
}

export function validModelCredential(name: string | undefined, runner: 'http-adapter' | 'harness') {
  const raw = rawCredential(name);
  if (!raw) return;
  if (runner === 'harness') return /^[\x21-\x7e]+$/.test(raw) ? raw : undefined;
  if (/^[\t\x20-\x7e\x80-\xff]+$/.test(raw)) return raw.trim() || undefined;
}

export function containsCredential(json: string, key: string) {
  if (json.includes(key) || json.includes(JSON.stringify(key).slice(1, -1))) return true;
  if (/[\uD800-\uDFFF]/u.test(key)) return false;
  const encoded = encodeURIComponent(key);
  if (encoded !== key && json.includes('%') && credentialIndex(json, encoded) >= 0) return true;
  const form = new URLSearchParams([['', key]]).toString().slice(1);
  return form !== key && form !== encoded && (json.includes('%') || json.includes('+')) && credentialIndex(json, form) >= 0;
}

export function mappedChoice(path: string) {
  return /^choices\.(\d+)\./.exec(path)?.[1];
}

export const ModelSchema = z.discriminatedUnion('runner', [codex, adapter, harnessModel]).superRefine((model, ctx) => {
  if (model.runner === 'http-adapter') {
    const content = mappedChoice(model.postProcess.content), calls = mappedChoice(model.postProcess.toolCalls);
    if (content && calls && content !== calls) ctx.addIssue({ code: 'custom', message: 'Use a single response choice.' });
  }
  const { properties, required } = model.paramsSchema;
  const invalid = () => ctx.addIssue({ code: 'custom', message: 'Invalid model parameter schema.' });
  if (Object.keys(properties).length > 24 || required?.some(k => !Object.hasOwn(properties, k))) invalid();
  for (const [key, spec] of Object.entries(properties)) {
    if (!validValue(spec, spec.default) || spec.enum?.some(v => !validValue(spec, v)) ||
        (spec.enum && new Set(spec.enum).size !== spec.enum.length)) invalid();
    if ((spec.minimum !== undefined || spec.maximum !== undefined) && !['integer', 'number'].includes(spec.type)) invalid();
    if (key === 'reasoningEffort' && (!spec.enum || spec.enum.some(v => !ReasoningEffortSchema.safeParse(v).success))) invalid();
    if (model.runner === 'codex-cli' && key !== 'reasoningEffort') {
      const choices = permittedCliValues.get(key);
      if (spec.type !== 'string' || !choices || !spec.enum || spec.enum.some(v => !choices.includes(String(v)))) invalid();
    }
  }
  if (model.runner !== 'codex-cli') {
    const key = modelCredential(model.apiKeyEnv, model.runner);
    // Credentials can be named but never stored in metadata or embedded in a URL.
    if (key && (containsCredential(JSON.stringify(model), key) ||
        (model.endpoint && modelEndpoint(model.endpoint)?.decoded.includes(key)))) invalid();
  }
  if (model.runner === 'harness') {
    const { protocol, endpoint, apiKeyEnv, harnesses } = model;
    if (harnesses && (harnesses.includes(defaultHarness) || new Set(harnesses).size !== harnesses.length)) invalid();
    if (protocol === 'offline') {
      if (endpoint || apiKeyEnv || Object.keys(properties).length) invalid();
    } else {
      if (!endpoint || !endpoint.endsWith(protocolRoutes[protocol]) ||
          !/^https?:\/\/[a-zA-Z0-9.:[\]-]+(?:\/[a-zA-Z0-9._-]+)*$/.test(endpoint) ||
          endpoint.split('/').some(part => part === '..' || part === '.')) invalid();
      for (const [key, spec] of Object.entries(properties)) {
        if (key === 'max_tokens' || key === 'max_output_tokens' || key === 'max_completion_tokens') {
          if ((key === 'max_completion_tokens' && (protocol !== 'openai-chat' || Object.hasOwn(properties, 'max_tokens'))) ||
              (protocol === 'openai-responses') !== (key === 'max_output_tokens') ||
              spec.type !== 'integer' || (spec.minimum ?? 0) < 1 || (spec.maximum ?? Infinity) > 1_000_000) invalid();
        } else if (!['temperature', 'top_p'].includes(key) || !['number', 'integer'].includes(spec.type) ||
          (spec.minimum ?? -1) < 0 || (spec.maximum ?? Infinity) > (key === 'temperature' && protocol !== 'anthropic-messages' ? 2 : 1)) invalid();
      }
    }
  }
  if (model.runner === 'http-adapter') {
    const headerKeys = Object.keys(model.preProcess.headers);
    if (headerKeys.length > 1 || (headerKeys.length && !model.apiKeyEnv)) invalid();
    const allowed = new Set(['model', 'messages', 'prompt', 'tools', 'response_format', 'reasoning_effort', 'stream', ...Object.keys(properties)]);
    const fields = Object.keys(model.preProcess.body);
    // An explicit request map replaces the canonical payload. A tool-using
    // agent must be able to see prior turns and send calls back to Codex.
    if (fields.length && (!fields.includes('messages') && !fields.includes('prompt') ||
        model.bridge && (!fields.includes('messages') || !fields.includes('tools')))) invalid();
    const destinations = Object.values(model.preProcess.body);
    if (fields.some(key => !allowed.has(key)) ||
      destinations.some((d, i) => destinations.some((v, j) => j !== i && (v === d || v.startsWith(d + '.'))))) invalid();
  }
});

export function parameterValues(model: ModelRecord, values: ModelParameters = {}) {
  const properties = model.paramsSchema.properties;
  const key = model.runner !== 'codex-cli' && modelCredential(model.apiKeyEnv, model.runner);
  if (key) requireValid(!containsCredential(JSON.stringify(values), key), 'Do not include credentials in model parameters.');
  requireValid(Object.keys(values).every(k => Object.hasOwn(properties, k)), 'Unknown model parameter.');
  const output: ModelParameters = {};
  for (const [name, spec] of Object.entries(properties)) {
    const value = Object.hasOwn(values, name) ? values[name] : spec.default;
    requireValid(validValue(spec, value), 'Invalid model parameter.');
    output[name] = value;
  }
  return output;
}
const modelByteLimit = 256 * 1024;
export function modelRevision({ origin, detected, ...record }: ModelRecord & Partial<Pick<ListedModel, 'origin' | 'detected'>>) {
  return hashBuffer(serializeModel(record));
}

export function serializeModel(record: ModelRecord) {
  const bytes = JSON.stringify(record, null, 2) + '\n';
  requireValid(Buffer.byteLength(bytes) <= modelByteLimit, 'The model definition exceeds 262144 bytes.');
  return bytes;
}

function readRecord(directory: string, id: string) {
  const file = path.join(directory, id + '.json');
  recoverPublication(file);
  const record = ModelSchema.parse(readLocalJson(file, modelByteLimit));
  requireValid(record.id === id);
  serializeModel(record);
  return record;
}
const bundledEntry = z.object({
  slug: modelId, visibility: z.literal('list'), display_name: clean(100).optional(),
  supported_reasoning_levels: z.array(z.object({ effort: z.string() })).optional(),
  default_reasoning_level: z.string().optional().nullable(),
  support_verbosity: z.boolean().optional(), default_verbosity: z.string().optional().nullable(),
  default_reasoning_summary: z.string().optional().nullable(),
  service_tiers: z.array(z.object({ id: z.string() })).optional(),
  additional_speed_tiers: z.array(z.string()).optional(),
});

export function detectedModel(raw: unknown): ModelRecord | undefined {
  const result = bundledEntry.safeParse(raw);
  if (!result.success) return;
  const m = result.data;
  const properties: Record<string, unknown> = {};
  const choice = (title: string, values: string[], preferred: string | null | undefined) =>
    ({ type: 'string', title, enum: values, default: preferred && values.includes(preferred) ? preferred : values[0] });
  const levels = ReasoningEffortSchema.options.filter(level => m.supported_reasoning_levels?.some(e => e.effort === level));
  if (levels.length) {
    // Preserve the benchmark's long-turn default only where the CLI explicitly advertises it.
    properties.reasoningEffort = choice('Reasoning effort', levels,
      levels.includes('persistent') ? 'persistent' : m.default_reasoning_level ?? 'medium');
  }
  if (m.service_tiers?.some(t => t.id === 'priority' || t.id === 'fast') || m.additional_speed_tiers?.includes('fast')) {
    properties.serviceTier = choice('Speed', cliChoices.serviceTier, 'default');
  }
  if (m.support_verbosity) {
    properties.verbosity = choice('Response verbosity', cliChoices.verbosity, m.default_verbosity ?? 'medium');
  }
  if (levels.length && m.default_reasoning_summary && cliChoices.reasoningSummary.includes(m.default_reasoning_summary)) {
    properties.reasoningSummary = choice('Reasoning summary', cliChoices.reasoningSummary, m.default_reasoning_summary);
  }
  const displayName = (m.display_name ?? m.slug.slice(0, 100)).replace(/^(GPT-\d+(?:\.\d+)?)-(?=[A-Z])/, '$1 ');
  return ModelSchema.safeParse({ id: m.slug, displayName, runner: 'codex-cli', paramsSchema: { type: 'object', properties } }).data;
}
type Discovery = { available: boolean; records: ModelRecord[] };
let discoveryCache: { fingerprint: string; value: Discovery } | undefined;
export function discoverCliModels(until?: number): Discovery {
  const cli = installedCli();
  if (!cli) return { available: false, records: [] };
  const { file, fingerprint } = cli;
  if (discoveryCache?.fingerprint === fingerprint) return discoveryCache.value;
  const temp = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'd2b-cli-'));
  const records: ModelRecord[] = [];
  try {
    const home = path.join(temp, '.codex-home');
    fs.mkdirSync(home, { mode: 0o700 });
    const result = JSON.parse(execFileSync(file, ['debug', 'models', '--bundled'], {
      cwd: temp, timeout: probeTimeout(2000, until), killSignal: 'SIGKILL',
      maxBuffer: 8 * 1024 * 1024, encoding: 'utf8',
      env: { PATH: process.env.PATH, CODEX_HOME: home, HOME: temp, TMPDIR: temp, NO_COLOR: '1' },
      stdio: ['ignore', 'pipe', 'ignore'],
    }));
    for (const entry of (result.models ?? []).slice(0, 256)) {
      const model = detectedModel(entry);
      if (model) records.push(model);
    }
  } catch { /* Unsupported CLI versions leave the detected catalog empty. */ }
  finally { fs.rmSync(temp, { recursive: true, force: true }); }
  const value = { available: true, records };
  if (records.length) discoveryCache = { fingerprint, value };
  return value;
}

export class ModelStore {
  private dir: string;
  constructor(root: string) { this.dir = path.resolve(root, 'models/custom'); }
  private checkParameterPaths(record: ModelRecord) {
    const prefix = path.dirname(path.dirname(this.dir)) + path.sep;
    for (const field of Object.values(record.paramsSchema.properties)) {
      requireValid(![field.default, ...field.enum ?? []].some(v => typeof v === 'string' && v.includes(prefix)),
        'Do not include local Studio paths in model parameter defaults or choices.');
    }
  }
  list(until?: number) {
    const { available, records } = discoverCliModels(until);
    const catalog = new Map<string, ListedModel>();
    const add = (record: ModelRecord, origin: ListedModel['origin']) => {
      const key = record.id.toLowerCase();
      const prior = catalog.get(key);
      if (!prior || prior.origin === 'cli' && origin === 'custom') {
        catalog.set(key, { ...record, origin, detected: origin === 'cli' || !!prior });
      }
    };
    for (const record of records) add(record, 'cli');
    for (const id of definitionIds(this.dir)) {
      if (!modelId.safeParse(id).success) continue;
      try { add(readRecord(this.dir, id), 'custom'); } catch { /* Never advertise invalid definitions. */ }
    }
    return { cliAvailable: available, models: [...catalog.values()] };
  }
  create(input: unknown) {
    const parsed = ModelSchema.safeParse(input);
    requireValid(parsed.success, 'Invalid model. Check the ID, parameter schema and endpoint.');
    const record = parsed.data;
    this.checkParameterPaths(record);
    if (this.list().models.some(m => m.id.toLowerCase() === record.id.toLowerCase())) throw new CatalogError('Model ID already exists.', 409, 'importConflict');
    return createDefinition(this.dir, record, () => new CatalogError('Cannot save this model.', 409), serializeModel);
  }
  private change(id: string, expectedDigest: string | undefined, action: () => void) {
    const conflict = (): never => { throw new CatalogError('The model changed. Review its current definition.', 409, 'importConflict'); };
    tryLocked(path.join(this.dir, '.models.lock'), () => {
      const current = readRecord(this.dir, id);
      if (expectedDigest !== undefined && expectedDigest !== modelRevision(current)) conflict();
      action();
    }, conflict);
  }
  update(id: string, input: unknown, expectedDigest?: string) {
    const record = ModelSchema.parse(input);
    this.checkParameterPaths(record);
    requireValid(record.id === id && definitionIds(this.dir).includes(id),
      'Only a registered custom model can be updated.');
    this.change(id, expectedDigest, () => writeLocalFile(path.join(this.dir, id + '.json'), serializeModel(record), false));
    return record;
  }
  delete(id: string, expectedDigest?: string) {
    requireValid(modelId.safeParse(id).success && definitionIds(this.dir).includes(id),
      'Only registered custom models can be removed.');
    this.change(id, expectedDigest, () => fs.unlinkSync(path.join(this.dir, id + '.json')));
  }
  resolve(id: string, catalog?: readonly ListedModel[]) {
    requireValid(modelId.safeParse(id).success, 'Invalid model ID.');
    const entry = (catalog ?? this.list().models).find(item => item.id === id);
    requireValid(entry, 'Register the model before starting a run.');
    const { origin: _, detected: __, ...record } = entry;
    return record;
  }
}

export function saveModels(runDir: string, records: ModelRecord[]) {
  const pins: Record<string, string> = {};
  for (const record of records) {
    const bytes = serializeModel(record);
    writeLocalFile(path.join(runDir, 'models', record.id + '.json'), bytes);
    pins[record.id] = hashBuffer(bytes);
  }
  return pins;
}
export function runModel(dir: string, state: RunState, id: string): ModelRecord {
  requireValid(modelId.safeParse(id).success, 'Invalid model ID.');
  requireValid(state.modelPins, 'Missing model snapshot.');
  const data = withLocalFile(path.join(dir, 'models', id + '.json'), fd => fs.readFileSync(fd), modelByteLimit);
  requireValid(data && Object.hasOwn(state.modelPins, id) && hashBuffer(data) === state.modelPins[id], 'Model snapshot changed.');
  const text = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(data);
  const record = ModelSchema.parse(JSON.parse(text));
  requireValid(record.id === id);
  return record;
}
