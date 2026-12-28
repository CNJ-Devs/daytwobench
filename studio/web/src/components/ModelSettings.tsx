import { isRecord, optionalJson } from '../../../src/core/input.js';
import { apiKeyEnvPattern, matchesParameter, modelEndpoint } from '../../../src/core/model-contract';
import { protocols, protocolRoutes, type HarnessProtocol } from '../../../src/core/harness-contract';
import { isCatalogConflict, AuthorModes, CatalogActions } from './CatalogActions';
import { useState } from 'react';
import { Plus, Settings } from 'lucide-react';
import { Choice } from '@/components/shared';
import { JsonSource } from '@/components/LauncherControls';
import { Button } from '@/components/ui/button';
import { Field, FieldDescription, FieldError, FieldLabel } from '@/components/ui/field';
import { Input } from '@/components/ui/input';
import { Switch } from '@/components/ui/switch';
import { Sheet, SheetContent, SheetDescription, SheetFooter, SheetHeader, SheetTitle, SheetTrigger } from '@/components/ui/sheet';
import { Spinner } from '@/components/ui/spinner';
import { post, useAction } from '@/lib/client';
import { useI18n } from '@/i18n';
import type { ModelInfo, ModelParams, ParamValue } from '@/types';

const cliControls = {
  reasoningEffort: ['effort', 'effortHint'],
  serviceTier: ['modelSpeed', 'speedHint'],
  verbosity: ['modelVerbosity', 'verbosityHint'],
  reasoningSummary: ['modelSummary', 'summaryHint'],
} as const;

export function useParameterLabel() {
  const { t, apiLabel } = useI18n();
  return (model: ModelInfo, key: string, value: ParamValue) => {
    if (model.runner === 'codex-cli') {
      if (key === 'serviceTier') return t(value === 'fast' ? 'fastSpeed' : 'standardSpeed');
      if (key === 'reasoningSummary') return t(value === 'auto' ? 'summaryAuto' : value === 'concise'
        ? 'summaryConcise' : value === 'detailed' ? 'summaryDetailed' : 'summaryNone');
    }
    return apiLabel(String(value));
  };
}

export function modelDefaults(model?: ModelInfo): ModelParams {
  return Object.fromEntries(Object.entries(model?.paramsSchema.properties ?? {}).map(([id, spec]) => [id, spec.default]));
}
export function sanitizeParameters(model: ModelInfo | undefined, saved?: ModelParams): ModelParams {
  const defaults = modelDefaults(model);
  if (!model || !saved) return defaults;
  const properties = model.paramsSchema.properties;
  const next: ModelParams = { ...defaults };
  for (const [key, value] of Object.entries(saved)) {
    if (!Object.hasOwn(properties, key)) continue;
    const spec = properties[key];
    if (matchesParameter(spec, value) && (typeof value !== 'string' || (!!value.trim() && value.length <= 256))) {
      next[key] = value;
    }
  }
  return next;
}
function validParameters(model: ModelInfo, draft: ModelParams) {
  const properties = model.paramsSchema.properties;
  return Object.keys(draft).every(id => Object.hasOwn(properties, id)) &&
    Object.entries(properties).every(([id, spec]) => {
      const value = draft[id];
      return matchesParameter(spec, value) && (typeof value !== 'string' || (!!value.trim() && value.length <= 256));
    });
}

export function ModelSettings({ model, values, onApply, onHidden }: {
  onHidden?: () => void;
  model: ModelInfo; values: ModelParams; onApply: (values: ModelParams) => void;
}) {
  const { t } = useI18n();
  const parameterLabel = useParameterLabel();
  const [open, setOpen] = useState(false);
  const [draft, setDraft] = useState(values);
  const fields = Object.entries(model.paramsSchema.properties);
  const valid = validParameters(model, draft);
  return <Sheet open={open} onOpenChange={next => { if (next) setDraft(sanitizeParameters(model, values)); setOpen(next); }}>
    <SheetTrigger asChild><Button variant="outline" size="icon" aria-label={t('modelSettings')} title={t('modelSettings')}>
      <Settings aria-hidden="true" />
    </Button></SheetTrigger>
    <SheetContent className="settings-sheet"><SheetHeader>
      <SheetTitle>{t('modelSettings')}</SheetTitle><SheetDescription>{model.displayName} · <code>{model.id}</code></SheetDescription>
    </SheetHeader>
    <div className="sheet-fields">
      {model.origin === 'cli' && onHidden && <CatalogActions kind="model" id={model.id} hideOnly finish={() => { setOpen(false); onHidden(); }} />}
      {model.pricing && <FieldDescription>
        {t('modelPrices')} · {model.pricing.inputPer1M} / {model.pricing.cachedInputPer1M} / {model.pricing.outputPer1M}
      </FieldDescription>}
      {!fields.length && <p>{t('modelNoParams')}</p>}
      {fields.map(([key, spec]) => {
        const id = 'model-' + key;
        const meta = model.runner === 'codex-cli' && Object.hasOwn(cliControls, key)
          ? cliControls[key as keyof typeof cliControls] : undefined;
        const label = meta ? t(meta[0]) : key === 'reasoningEffort' ? t('effort') : spec.title || key;
        const description = spec.description ?? (meta ? t(meta[1]) : undefined);
        const value = draft[key];
        const update = (next: ParamValue) => setDraft(prev => ({ ...prev, [key]: next }));
        return <Field key={key}>
          <FieldLabel htmlFor={id}>{label}</FieldLabel>
          {spec.enum ? <Choice id={id} label={label} value={String(value)}
            describedBy={description ? id + '-hint' : undefined}
            options={spec.enum.map(v => ({ value: String(v), label: parameterLabel(model, key, v) }))}
            onChange={next => update(spec.enum!.find(v => String(v) === next)!)} />
            : spec.type === 'boolean' ? <Switch id={id} checked={!!value} onCheckedChange={update} />
            : spec.type === 'string' ? <Input id={id} value={String(value)} maxLength={256} autoComplete="off"
              onChange={e => update(e.target.value)} />
            : <Input id={id} type="number" min={spec.minimum} max={spec.maximum} step={spec.type === 'integer' ? 1 : 'any'}
              value={Number.isNaN(value) ? '' : String(value)} onChange={e => update(e.target.valueAsNumber)} />}
          {description && <FieldDescription id={id + '-hint'}>{description}</FieldDescription>}
        </Field>;
      })}
      {!valid && <FieldError>{t('modelParamInvalid')}</FieldError>}
    </div>
    <SheetFooter><div className="profile-actions">
      <Button variant="outline" onClick={() => setDraft(modelDefaults(model))}>{t('reset')}</Button>
      <Button disabled={!valid} onClick={() => { onApply(sanitizeParameters(model, draft)); setOpen(false); }}>{t('apply')}</Button>
    </div></SheetFooter>
    </SheetContent>
  </Sheet>;
}

const example = {
  id: 'my-model', displayName: 'My model', runner: 'codex-cli',
  paramsSchema: { type: 'object', properties: {
    reasoningEffort: { type: 'string', enum: ['low', 'medium', 'high'], default: 'medium' },
  }, additionalProperties: false },
};
const exampleText = JSON.stringify(example, null, 2);
const priceFields = [
  ['inputPer1M', 'priceInput'], ['cachedInputPer1M', 'priceCached'], ['outputPer1M', 'priceOutput'],
] as const;

function readModel(value: string | Record<string, unknown>) {
  const record = typeof value === 'string' ? optionalJson(value) : value;
  if (!isRecord(record) || typeof record.id !== 'string' || typeof record.displayName !== 'string') return;
  const remote = record.runner === 'http-adapter' || (record.runner === 'harness' && record.protocol !== 'offline');
  const destination = remote ? modelEndpoint(record.endpoint) : undefined;
  if (remote && !destination) return;
  const env = record.apiKeyEnv;
  if (env !== undefined && (typeof env !== 'string' || !apiKeyEnvPattern.test(env))) return;
  return { record, host: destination?.origin, env };
}

export function ModelImport({ onSaved, suggestedProtocol, canSelect }: {
  onSaved: (id?: string) => void; suggestedProtocol?: HarnessProtocol;
  canSelect?: (record: Record<string, unknown>) => boolean;
}) {
  const { t } = useI18n();
  const [open, setOpen] = useState(false);
  const [text, setText] = useState('');
  const { busy, error, run, reset } = useAction();
  const [mode, setMode] = useState('import');
  const [protocol, setProtocol] = useState<HarnessProtocol>(suggestedProtocol ?? 'openai-chat');
  const empty = { id: '', displayName: '', runner: suggestedProtocol ? 'harness' : 'codex-cli', endpoint: '', apiKeyEnv: '',
    bridge: false, inputPer1M: '', cachedInputPer1M: '', outputPer1M: '' };
  const [manual, setManual] = useState(empty);
  const { id, displayName, runner, endpoint, apiKeyEnv, bridge } = manual;
  const prices = priceFields.map(([key]) => manual[key]);
  const priced = prices.some(Boolean);
  const complete = id.trim() && displayName.trim() &&
    (!priced || prices.every(v => !!v && Number.isFinite(Number(v)) && Number(v) >= 0));
  const manualValue = complete ? {
    id, displayName, runner, paramsSchema: runner === 'codex-cli' ? example.paramsSchema : { type: 'object', properties: {} },
    ...(runner === 'http-adapter' ? { endpoint, bridge, ...(apiKeyEnv && { apiKeyEnv, preProcess: { headers: { Authorization: 'bearer' } } }) } : {}),
    ...(runner === 'harness' && { protocol, ...(protocol !== 'offline' && { endpoint, ...(apiKeyEnv && { apiKeyEnv }) }) }),
    ...(priced && { pricing: Object.fromEntries(priceFields.map(([key]) => [key, Number(manual[key])])) }),
  } : '';
  const parsed = readModel(mode === 'write' ? manualValue : text);
  const failure = error && t(isCatalogConflict(error) ? 'importConflict' : 'modelInvalid');
  function edit(value: string) { setText(value); reset(); }
  function patch(fields: Partial<typeof manual>) {
    setManual({ ...manual, ...fields });
    reset();
  }
  const save = () => run(async () => {
    if (!parsed) return;
    const { model } = await post<{ model: { id: string } }>('/api/models', parsed.record);
    const selectable = parsed.record.runner !== 'http-adapter' || !!parsed.record.bridge;
    onSaved(selectable && (!canSelect || canSelect(parsed.record)) ? model.id : undefined);
    setOpen(false); edit(''); setMode('import');
    setManual(empty);
  });
  return <Sheet open={open} onOpenChange={next => { if (!busy) { if (!next) edit(''); setOpen(next); } }}>
    <SheetTrigger asChild><Button variant="outline" size="icon" onClick={() => {
      if (suggestedProtocol) setProtocol(suggestedProtocol);
      setManual(prev => prev.id ? prev : { ...prev, runner: suggestedProtocol ? 'harness' : 'codex-cli' });
    }} aria-label={t('modelAdd')} title={t('modelAdd')}>
      <Plus aria-hidden="true" />
    </Button></SheetTrigger>
    <SheetContent className="settings-sheet"><SheetHeader>
      <SheetTitle>{t('modelAdd')}</SheetTitle><SheetDescription>{t('modelHelp')}</SheetDescription>
    </SheetHeader>
    <AuthorModes kind="model" mode={mode} onMode={v => { setMode(v); reset(); }} disabled={busy}
      importer={<JsonSource id="model-json" label={t('modelJson')} rows={16} upload disabled={busy}
        example={exampleText} value={text} change={edit} />}>
      <fieldset className="sheet-fields" disabled={busy}>
        <Field><FieldLabel htmlFor="new-model-id">ID</FieldLabel>
          <Input id="new-model-id" autoComplete="off" value={id} onChange={e => patch({ id: e.target.value })} /></Field>
        <Field><FieldLabel htmlFor="new-model-name">{t('setDisplay')}</FieldLabel>
          <Input id="new-model-name" value={displayName} onChange={e => patch({ displayName: e.target.value })} /></Field>
        <Field><FieldLabel htmlFor="new-model-runner">{t('modelRunner')}</FieldLabel>
          <Choice id="new-model-runner" value={runner} label={t('modelRunner')}
            onChange={runner => patch({ runner })}
            options={['codex-cli', 'http-adapter', 'harness'].map(value => ({ value, label: value }))} /></Field>
        {runner === 'harness' && <Field><FieldLabel htmlFor="model-wire">{t('harnessProtocol')}</FieldLabel>
          <Choice id="model-wire" label={t('harnessProtocol')} value={protocol}
            options={protocols.map(value => ({ value, label: value === 'offline' ? t('harnessOffline') : value }))}
            onChange={v => { setProtocol(v as HarnessProtocol); reset(); }} />
          {protocol !== 'offline' && <FieldDescription>{t('harnessAddModel')} <code>{protocolRoutes[protocol]}</code></FieldDescription>}
        </Field>}
        {(runner === 'http-adapter' || runner === 'harness' && protocol !== 'offline') && <>
          <Field><FieldLabel htmlFor="new-model-url">API URL</FieldLabel>
            <Input id="new-model-url" type="url" autoComplete="off" value={endpoint} onChange={e => patch({ endpoint: e.target.value })} /></Field>
          <Field><FieldLabel htmlFor="new-model-key">{t('modelKeyName')}</FieldLabel>
            <Input id="new-model-key" autoComplete="off" placeholder="MODEL_API_KEY" value={apiKeyEnv}
              onChange={e => { if (/^[A-Z0-9_]*$/.test(e.target.value)) patch({ apiKeyEnv: e.target.value }); }} /></Field>
          {runner === 'http-adapter' && <div className="row"><FieldLabel htmlFor="new-bridge">{t('modelBridge')}</FieldLabel>
            <Switch id="new-bridge" checked={bridge} onCheckedChange={bridge => patch({ bridge })} /></div>}
        </>}
        <FieldDescription>{t('modelPrices')}</FieldDescription>
        <div className="workflow-pair">
          {priceFields.map(([key, label]) => <Field key={key}>
            <FieldLabel htmlFor={key}>{t(label)}</FieldLabel>
            <Input id={key} type="number" step="any" min={0} value={manual[key]} onChange={e => patch({ [key]: e.target.value })} />
          </Field>)}
        </div>
      </fieldset>
    </AuthorModes>
    {mode !== 'agent' && <>
    <div className="sheet-fields model-summary">
      {parsed?.host && <div className="endpoint-notice">
        <p>{t('modelDestination', { host: parsed.host })}</p>
        {parsed.env && <p>{t('modelCredential', { name: parsed.env })}</p>}
      </div>}
      {(failure || (mode === 'import' && !!text && !parsed)) && <FieldError>{failure ?? t('modelInvalid')}</FieldError>}
    </div>
    <SheetFooter><Button disabled={!parsed || busy} onClick={() => void save()}>
      {busy && <Spinner aria-hidden="true" />}{t('modelAdd')}
    </Button></SheetFooter></>}
    </SheetContent>
  </Sheet>;
}
