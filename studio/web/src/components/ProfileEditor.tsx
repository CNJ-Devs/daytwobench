import {
  capActions, defaultCapAction, efforts, profileLimits, DEFAULT_PROFILE_ID as defaultId,
} from '../../../src/core/profile-contract';
import type { Profile } from '../../../src/core/profiles';
import { draftIdPattern, modelIdPattern } from '../../../src/core/patterns.js';
import { AuthorModes, CatalogActions } from './CatalogActions';
import { useLayoutEffect, useRef, useState } from 'react';
import { Copy, Download, Plus, Settings, Trash2, X } from 'lucide-react';
import { JsonUpload, useModelOptions, useUnsavedChanges } from '@/components/LauncherControls';
import type { ModelInfo } from '@/types';
import { Choice, Disclosure } from '@/components/shared';
import {
  AlertDialog, AlertDialogAction, AlertDialogCancel, AlertDialogContent, AlertDialogDescription,
  AlertDialogFooter, AlertDialogHeader, AlertDialogTitle,
} from '@/components/ui/alert-dialog';
import { Button } from '@/components/ui/button';
import { Field, FieldDescription, FieldError, FieldLabel, FieldLegend, FieldSet } from '@/components/ui/field';
import { Input } from '@/components/ui/input';
import { Sheet, SheetClose, SheetContent, SheetDescription, SheetFooter, SheetHeader, SheetTitle, SheetTrigger } from '@/components/ui/sheet';
import { Spinner } from '@/components/ui/spinner';
import { Textarea } from '@/components/ui/textarea';
import { useI18n } from '@/i18n';
import { RequestFailure, send } from '@/lib/client';

type Agent = Pick<Profile['owner'], 'model' | 'reasoningEffort'>;
type EditorProps = { missing?: boolean; digest?: string; onHidden?: () => void; create?: boolean; registry: ModelInfo[]; profileModels?: ModelInfo[]; profile: Profile; builtIn: boolean; onSaved: (id: string) => void };
type Policy = Profile['loopPolicy'];
type Errors = Partial<Record<string, string>>;
type Confirmation = 'delete' | 'discard';
const limits = [
  ['maxOuterTurns', 'profileEditor.turnHint'],
  ['maxEnvRecoveryNudges', 'profileEditor.recoveryHint'],
  ['idleStallMinutes', 'profileEditor.idleHint'],
  ['taskTimeoutSec', 'timeoutHint'],
] as const;

function validate(profile: Profile, t: ReturnType<typeof useI18n>['t']) {
  const errors: Errors = {};
  if (!draftIdPattern.test(profile.id)) errors.id = t('profileEditor.invalidId');
  for (const [key, value] of [
    ['name', profile.name], ['description', profile.description], ['systemPrompt', profile.router.systemPrompt],
    ['personaPrompt', profile.owner.personaPrompt], ['noSpoilerRule', profile.owner.noSpoilerRule],
  ] as const) {
    const max = profileLimits[key];
    if (!value.trim()) errors[key] = t('profileEditor.required');
    else if (value.length > max) errors[key] = t('profileEditor.tooLong', { max });
  }
  for (const role of ['router', 'owner'] as const) {
    if (!modelIdPattern.test(profile[role].model)) {
      errors[role + 'Model'] = t('profileEditor.invalidModel');
    }
  }
  for (const [key] of limits) {
    const value = profile.loopPolicy[key] ?? 0;
    const recovery = key === 'maxEnvRecoveryNudges';
    if (!Number.isSafeInteger(value) || value < 0 || (recovery && value > profileLimits.maxEnvRecoveryNudges)) {
      errors[key] = t(recovery ? 'profileEditor.recoveryRange' : 'profileEditor.integer');
    }
  }
  return errors;
}

function ProfileText({ field, value, onChange, readOnly, error, rows, hint }: {
  field: 'id' | 'name' | 'description' | 'systemPrompt' | 'personaPrompt' | 'noSpoilerRule';
  value: string; onChange: (value: string) => void; readOnly: boolean; error?: string; rows?: number; hint?: string;
}) {
  const { t } = useI18n();
  const id = 'profile-' + field;
  const label = t(`profileEditor.${field}`);
  if (readOnly && field !== 'description') return <Disclosure title={label}>
    <p className="profile-prompt" lang="en" translate="no">{value}</p>
  </Disclosure>;
  if (readOnly) return <div className="profile-value"><strong>{label}</strong><p lang="en" translate="no">{value}</p></div>;
  const props = {
    id, name: field, value, required: true, autoComplete: 'off', spellCheck: false,
    'aria-invalid': !!error, 'aria-describedby': [hint && id + '-hint', error && id + '-error'].filter(Boolean).join(' ') || undefined,
  };
  return <Field data-invalid={!!error}>
    <FieldLabel htmlFor={id}>{label}</FieldLabel>
    {rows ? <Textarea form="profile-save" {...props} rows={rows} onChange={e => onChange(e.target.value)} />
      : <Input form="profile-save" {...props} autoCapitalize={field === 'id' ? 'none' : undefined} onChange={e => onChange(e.target.value)} />}
    {hint && <FieldDescription id={id + '-hint'}>{hint}</FieldDescription>}
    {error && <FieldError id={id + '-error'}>{error}</FieldError>}
  </Field>;
}

function ProfileChoice<T extends string>({ name, label, value, values, onChange, readOnly, busy, hint }: {
  name: string; label: string; value: T; values: readonly T[]; onChange: (next: T) => void; readOnly: boolean; busy: boolean; hint?: string;
}) {
  const id = 'profile-' + name;
  const { apiLabel } = useI18n();
  if (readOnly) return <div className="profile-value">
    <strong>{label}</strong><code translate="no">{apiLabel(value)}</code>
    {hint && <FieldDescription>{hint}</FieldDescription>}
  </div>;
  return <Field>
    <FieldLabel htmlFor={id}>{label}</FieldLabel>
    <Choice id={id} label={label} value={value} disabled={busy}
      options={values.map(option => ({ value: option, label: apiLabel(option) }))}
      onChange={next => {
        const selected = values.find(option => option === next);
        if (selected && selected !== value) onChange(selected);
      }} />
    {hint && <FieldDescription>{hint}</FieldDescription>}
  </Field>;
}

function supportedEfforts(model?: ModelInfo) {
  const levels = model?.paramsSchema.properties.reasoningEffort?.enum;
  return efforts.filter(value => levels?.includes(value));
}

function AgentFields({ role, agent, models, hidden, onChange, readOnly, busy, error }: {
  role: 'router' | 'owner'; agent: Agent; models: ModelInfo[]; hidden?: ModelInfo; onChange: (patch: Partial<Agent>) => void;
  readOnly: boolean; busy: boolean; error?: string;
}) {
  const { t } = useI18n();
  const options = useModelOptions(models);
  const available = supportedEfforts(hidden ?? models.find(m => m.id === agent.model));
  const id = 'profile-' + role + 'Model';
  const label = t(`profileEditor.${role}Model`);
  return <div className="profile-columns">
    {readOnly ? <div className="profile-value"><strong>{label}</strong><code translate="no">{agent.model}</code></div>
      : <Field data-invalid={!!error}>
        <FieldLabel htmlFor={id}>{label}</FieldLabel>
        <Choice id={id} label={label} value={hidden ? '' : agent.model} placeholder={hidden?.displayName}
          disabled={busy} options={options} invalid={!!error} describedBy={error ? id + '-error' : undefined}
          onChange={model => {
            const record = models.find(m => m.id === model);
            const levels = supportedEfforts(record);
            const next = record?.paramsSchema.properties.reasoningEffort?.default;
            const preferred = levels.find(value => value === next) ?? levels[0];
            onChange({ model, ...(!levels.includes(agent.reasoningEffort) && preferred ? { reasoningEffort: preferred } : {}) });
          }} />
        {error && <FieldError id={id + '-error'}>{error}</FieldError>}
      </Field>}
    {(readOnly || available.length > 0) && <ProfileChoice name={role + 'Effort'} label={t(`profileEditor.${role}Effort`)} value={agent.reasoningEffort}
      values={available} readOnly={readOnly} busy={busy} onChange={reasoningEffort => onChange({ reasoningEffort })} />}
  </div>;
}

function PolicyFields({ policy, onChange, errors, readOnly, busy }: {
  policy: Policy; onChange: (patch: Partial<Policy>) => void; errors: Errors; readOnly: boolean; busy: boolean;
}) {
  const { t } = useI18n();
  return <div className="profile-columns profile-policy">
    {limits.map(([key, hint]) => {
      const id = 'profile-' + key;
      const label = t(`profileEditor.${key}`);
      const error = errors[key];
      if (readOnly) return <div key={key} className="profile-value">
        <strong>{label}</strong><code>{policy[key] ?? 0}</code><FieldDescription>{t(hint)}</FieldDescription>
      </div>;
      return <Field key={key} data-invalid={!!error}>
        <FieldLabel htmlFor={id}>{label}</FieldLabel>
        <Input form="profile-save" id={id} name={key} type="number" required inputMode="numeric" min={0} step={1} autoComplete="off"
          max={key === 'maxEnvRecoveryNudges' ? profileLimits.maxEnvRecoveryNudges : undefined}
          value={Number.isNaN(policy[key]) ? '' : (policy[key] ?? 0)}
          aria-invalid={!!error} aria-describedby={id + (error ? '-error' : '-hint')}
          onChange={e => onChange({ [key]: e.target.valueAsNumber })} />
        {error ? <FieldError id={id + '-error'}>{error}</FieldError>
          : <FieldDescription id={id + '-hint'}>{t(hint)}</FieldDescription>}
      </Field>;
    })}
    <ProfileChoice name="onCap" label={t('profileEditor.onCap')} value={policy.onCap} values={capActions}
      hint={t(policy.onCap === 'stop' ? 'profileEditor.stopHint' : 'profileEditor.wrapHint')}
      readOnly={readOnly} busy={busy} onChange={onCap => onChange({ onCap })} />
  </div>;
}

export function ConfirmChange({ action, name, cancel, confirm }: {
  action: Confirmation; name: string; cancel: () => void; confirm: (action: Confirmation) => void;
}) {
  const { t } = useI18n();
  const previousFocus = useRef<HTMLElement | null>(null);
  const deleting = action === 'delete';
  return <AlertDialog open onOpenChange={open => { if (!open) cancel(); }}>
    <AlertDialogContent className="profile-confirm"
      onOpenAutoFocus={() => { previousFocus.current = document.activeElement as HTMLElement; }}
      onCloseAutoFocus={event => {
        event.preventDefault();
        const target = previousFocus.current;
        if (target?.closest('[data-slot=sheet-content][data-state=open]')) target.focus();
      }}>
      <AlertDialogHeader>
        <AlertDialogTitle>{deleting ? t('profileEditor.deleteTitle', { name }) : t('profileEditor.discardTitle')}</AlertDialogTitle>
        <AlertDialogDescription>{deleting ? t('profileEditor.deleteDetail', { id: defaultId }) : t('profileEditor.discardDetail')}</AlertDialogDescription>
      </AlertDialogHeader>
      <AlertDialogFooter>
        <AlertDialogCancel>{t(deleting ? 'profileEditor.cancel' : 'profileEditor.keep')}</AlertDialogCancel>
        <AlertDialogAction variant="destructive" onClick={() => confirm(action)}>
          {t(deleting ? 'profileEditor.delete' : 'profileEditor.discard')}
        </AlertDialogAction>
      </AlertDialogFooter>
    </AlertDialogContent>
  </AlertDialog>;
}

function stripFork({ forkedFrom: _, ...rest }: Profile): Profile {
  return rest;
}

export function ProfileEditor({ profile, missing, digest, builtIn, onSaved, registry: models, profileModels, create = false, onHidden }: EditorProps) {
  const { t } = useI18n();
  const [sheet, setSheet] = useState<{ cloning: boolean }>();
  const open = !!sheet, cloning = sheet?.cloning ?? false;
  const [snapshot, setSnapshot] = useState({ profile, digest });
  const [draft, setDraft] = useState(() => create ? stripFork(profile) : profile);
  const [submitted, setSubmitted] = useState(false);
  const [confirmation, setConfirmation] = useState<Confirmation>();
  const [busy, setBusy] = useState<'save' | 'delete'>();
  const [failure, setFailure] = useState<'save' | 'delete' | 'missing'>();
  const [rejected, setRejected] = useState<Errors>({});
  const body = useRef<HTMLDivElement>(null);
  const [mode, setMode] = useState('import');
  const readOnly = builtIn && !cloning;
  const baseProfile = create ? stripFork(snapshot.profile) : snapshot.profile;
  const initial = cloning ? { ...baseProfile, id: '', name: '' } : baseProfile;
  const dirty = open && !readOnly && JSON.stringify(draft) !== JSON.stringify(initial);
  const triggerId = create ? 'add' : 'settings';
  const label = t(create ? 'addProfile' : 'configurePo');
  const errors = { ...validate(draft, t), ...rejected };
  function hiddenBinding(role: 'router' | 'owner') {
    if (!create && !cloning && draft[role].model === snapshot.profile[role].model) {
      return profileModels?.find(model => model.id === draft[role].model);
    }
  }
  for (const role of ['router', 'owner'] as const) {
    const record = hiddenBinding(role) ?? models.find(model => model.id === draft[role].model);
    const available = supportedEfforts(record);
    if (!record) errors[role + 'Model'] = t('unregisteredModel');
    else if (record.runner === 'harness') errors[role + 'Model'] = t('compat_agent_only');
    else if ((available.length || record.runner === 'codex-cli') && !available.includes(draft[role].reasoningEffort)) {
      errors[role + 'Model'] = t('effortUnsupported');
    }
  }
  if (cloning && draft.id.toLowerCase() === profile.id.toLowerCase()) errors.id = t('profileEditor.taken');
  const fieldStatus = { readOnly, busy: !!busy };

  useUnsavedChanges(dirty);
  useLayoutEffect(() => {
    if (!open || missing || (!digest && snapshot.digest) || cloning || dirty || busy || confirmation || (profile === snapshot.profile && digest === snapshot.digest)) return;
    setSnapshot({ profile, digest });
    setDraft(profile);
  }, [open, missing, cloning, dirty, busy, confirmation, profile, digest, snapshot]);

  function patch(changes: Partial<Profile>) {
    setDraft(previous => ({ ...previous, ...changes }));
    setRejected({});
    setFailure(undefined);
  }
  function changeOpen(next: boolean) {
    if (busy) return;
    if (!next && dirty) { setConfirmation('discard'); return; }
    if (next) {
      setSnapshot({ profile, digest });
      setSubmitted(false);
      setDraft(create ? { ...stripFork(profile), id: '', name: '' } : profile);
      setRejected({}); setFailure(undefined);
    }
    setSheet(next ? { cloning: create } : undefined);
  }
  function clone() {
    patch({ id: '', name: '' });
    setSheet({ cloning: true });
  }
  useLayoutEffect(() => {
    if (!open || !cloning || create) return;
    // Set initial focus in the same commit. A deferred callback can redirect the next keystroke.
    body.current?.scrollTo(0, 0);
    body.current?.querySelector<HTMLInputElement>('[name=id]')?.focus();
  }, [open, cloning, create]);
  function readUpload(input: Record<string, unknown>) {
    // Verify the shape before binding controls. Persistence runs the strict server schema.
    const imported = input as unknown as Profile;
    if (imported.loopPolicy?.onCap === undefined) {
      imported.loopPolicy = { ...imported.loopPolicy, onCap: defaultCapAction };
    }
    const strings = [imported.id, imported.name, imported.description, imported.router?.systemPrompt,
      imported.owner?.personaPrompt, imported.owner?.noSpoilerRule, imported.router?.model, imported.owner?.model];
    if (strings.some(value => typeof value !== 'string') || !capActions.includes(imported.loopPolicy?.onCap)
      || !efforts.includes(imported.owner?.reasoningEffort) || !efforts.includes(imported.router?.reasoningEffort)
      || limits.some(([key]) => !(key === 'taskTimeoutSec' && imported.loopPolicy[key] === undefined)
        && typeof imported.loopPolicy[key] !== 'number')) throw new Error();
    setDraft(imported);
    setRejected({}); setFailure(undefined); setSubmitted(true);
  }
  const [focusRequest, requestFocus] = useState(0);
  useLayoutEffect(() => {
    if (!focusRequest) return;
    const invalid = body.current?.querySelector<HTMLElement>('[aria-invalid=true]:not(:disabled):not([aria-disabled=true])');
    (invalid ?? body.current?.querySelector<HTMLElement>('[role=alert][tabindex="-1"]'))?.focus();
  }, [focusRequest]);
  function focusError() { requestFocus(n => n + 1); }
  async function persist(action: 'save' | 'delete') {
    if (busy || readOnly || (builtIn && action === 'delete')) return;
    if (action === 'save') {
      setSubmitted(true);
      if (Object.keys(errors).length) { focusError(); return; }
      if (!dirty) return;
    }
    setBusy(action);
    setFailure(undefined);
    const deleting = action === 'delete';
    let selected: string;
    try {
      const url = cloning ? '/api/profiles' + (!create ? '?forkOf=' + encodeURIComponent(profile.id) : '') : '/api/profiles/' + encodeURIComponent(profile.id);
      if (deleting) {
        await send(url, 'DELETE', { expectedDigest: snapshot.digest });
        selected = defaultId;
      } else {
        const payload = create ? stripFork(draft) : draft;
        const result = await send<{ profile: Profile }>(url, cloning ? 'POST' : 'PUT',
          cloning ? payload : { ...draft, expectedDigest: snapshot.digest });
        selected = result.profile.id;
      }
    } catch (error) {
      const status = error instanceof RequestFailure ? error.status : undefined;
      const message = error instanceof Error ? error.message : '';
      const structured = error instanceof RequestFailure && error.code;
      const path = structured ? error.params?.field : /^Invalid profile field (.+)\.$/.exec(message)?.[1];
      const field = typeof path === 'string' && /^(?:router\.|owner\.)?(id|name|description|systemPrompt|personaPrompt|noSpoilerRule)$/.exec(path)?.[1];
      if (cloning && (status === 409 || status === 403 || (!structured && /already exists|Built-in profiles/.test(message)))) {
        setRejected({ id: t('profileEditor.taken') });
        focusError();
      } else if (field && (field !== 'id' || cloning)) {
        setRejected({ [field]: t('profileEditor.rejected') });
        focusError();
      } else {
        setFailure(status === 404 || (!structured && message === 'Profile not found.') ? 'missing' : action);
      }
      return;
    } finally {
      setBusy(undefined);
    }
    setSheet(undefined);
    onSaved(selected);
  }

  return <Sheet open={open} onOpenChange={changeOpen}>
    <SheetTrigger asChild>
      <Button hidden={missing} type="button" data-profile-trigger={triggerId} size="icon" variant="outline" aria-label={label} title={label}>
        {create ? <Plus aria-hidden="true" /> : <Settings aria-hidden="true" />}
      </Button>
    </SheetTrigger>
    <SheetContent className="profile-sheet" showCloseButton={false} onCloseAutoFocus={event => {
      // The launcher keys the editor by ID, so a successful clone or delete can replace its trigger.
      const trigger = document.querySelector<HTMLButtonElement>(`[data-profile-trigger=${triggerId}]`);
      if (trigger) { event.preventDefault(); trigger.focus(); }
    }}>
      <SheetHeader>
        <SheetTitle>{readOnly ?
          <span translate="no" lang="en">{profile.name}</span> :
          t(create ? 'addProfile' : cloning ? 'saveCustom' : 'profileEditor.edit')}</SheetTitle>
        <SheetDescription>{cloning ? t(create ? 'createFrom' : 'profileEditor.cloneFrom', { name: profile.name }) : <>
          {readOnly ? t('profileEditor.builtIn') : t('profileEditor.id')} <code translate="no">{profile.id}</code>
        </>}</SheetDescription>
      </SheetHeader>
      {/* Keep Radix choices outside a form so it does not mount hidden native controls. */}
      <form hidden id="profile-save" noValidate onSubmit={event => { event.preventDefault(); void persist('save'); }} />
      <div className="profile-form" aria-busy={!!busy}>
        <div ref={body} className="profile-body" tabIndex={readOnly ? 0 : undefined}
          role={readOnly ? 'region' : undefined} aria-label={readOnly ? profile.name : undefined}>
          {submitted && (errors.routerModel || errors.ownerModel) && !models.some(m => m.roles.includes('auxiliary')) &&
            <p role="alert" tabIndex={-1}>{t('profileEditor.registerModel')}</p>}
          {create && <AuthorModes kind="profile" mode={mode} onMode={setMode} disabled={!!busy}
            importer={<div className="profile-upload"><JsonUpload draft={draft} onRead={readUpload} disabled={!!busy} /></div>} />}
          {(!create || mode !== 'agent') && <><FieldSet disabled={!!busy} className="profile-section">
            <FieldLegend>{t('currentProfile')}</FieldLegend>
            {readOnly && <FieldDescription>{t('presetHint')}</FieldDescription>}
            {readOnly && onHidden && <CatalogActions kind="profile" id={profile.id} hideOnly finish={() => {
              setSheet(current => current === sheet ? undefined : current);
              onHidden();
            }} />}
            {!readOnly && <div className={cloning ? 'profile-columns' : undefined}>
              {cloning && <ProfileText field="id" value={draft.id} hint={t('profileEditor.idHint')} readOnly={false}
                error={submitted || draft.id ? errors.id : undefined} onChange={id => patch({ id })} />}
              <ProfileText field="name" value={draft.name} readOnly={false} error={submitted || !cloning || draft.name ? errors.name : undefined}
                onChange={name => patch({ name })} />
            </div>}
            <ProfileText field="description" rows={2} readOnly={readOnly} value={draft.description} error={errors.description}
              onChange={description => patch({ description })} />
          </FieldSet>
          <FieldSet disabled={!!busy} className="profile-section">
            <FieldLegend>{t('profileEditor.router')}</FieldLegend>
            <FieldDescription>{t('profileEditor.routingHint')}</FieldDescription>
            <AgentFields role="router" hidden={hiddenBinding('router')} error={submitted ? errors.routerModel : undefined} agent={draft.router} models={models} {...fieldStatus}
              onChange={changes => patch({ router: { ...draft.router, ...changes } })} />
            <ProfileText field="systemPrompt" rows={6} readOnly={readOnly} value={draft.router.systemPrompt} error={errors.systemPrompt}
              onChange={systemPrompt => patch({ router: { ...draft.router, systemPrompt } })} />
          </FieldSet>
          <FieldSet disabled={!!busy} className="profile-section">
            <FieldLegend>{t('profileEditor.owner')}</FieldLegend>
            <FieldDescription>{t('profileEditor.reviewHint')}</FieldDescription>
            <AgentFields role="owner" hidden={hiddenBinding('owner')} error={submitted ? errors.ownerModel : undefined} agent={draft.owner} models={models} {...fieldStatus}
              onChange={changes => patch({ owner: { ...draft.owner, ...changes } })} />
            <ProfileText field="personaPrompt" rows={4} readOnly={readOnly} value={draft.owner.personaPrompt} error={errors.personaPrompt}
              onChange={personaPrompt => patch({ owner: { ...draft.owner, personaPrompt } })} />
            <ProfileText field="noSpoilerRule" rows={6} readOnly={readOnly} value={draft.owner.noSpoilerRule} error={errors.noSpoilerRule}
              onChange={noSpoilerRule => patch({ owner: { ...draft.owner, noSpoilerRule } })} />
          </FieldSet>
          <FieldSet disabled={!!busy} className="profile-section">
            <FieldLegend>{t('outerPolicy')}</FieldLegend>
            <PolicyFields policy={draft.loopPolicy} errors={errors} {...fieldStatus}
              onChange={changes => patch({ loopPolicy: { ...draft.loopPolicy, ...changes } })} />
          </FieldSet></>}
        </div>
        {(!create || mode !== 'agent') && <SheetFooter>
          {failure && <FieldError>{t(failure === 'missing' ? 'profileEditor.missing'
            : failure === 'delete' ? 'profileEditor.deleteFailed' : 'profileEditor.saveFailed')}</FieldError>}
          <div className="profile-actions">
            {!cloning && <Button size="sm" variant="outline" asChild>
              <a download={profile.id + '.json'} href={'data:application/json;charset=utf-8,' + encodeURIComponent(JSON.stringify(profile, null, 2) + '\n')}>
                <Download aria-hidden="true" />{t('exportJson')}
              </a>
            </Button>}
            {!builtIn && !cloning && <Button type="button" variant="ghost" className="profile-delete"
              disabled={!!busy} onClick={() => setConfirmation('delete')}>
              {busy === 'delete' ? <Spinner aria-hidden="true" /> : <Trash2 aria-hidden="true" />}
              {t(busy === 'delete' ? 'profileEditor.deleting' : failure === 'delete' ? 'profileEditor.retryDelete' : 'profileEditor.delete')}
            </Button>}
            {!readOnly && <Button type="button" variant="outline" disabled={!!busy} onClick={() => changeOpen(false)}>
              {t('profileEditor.cancel')}
            </Button>}
            {readOnly ? <Button key="clone" type="button" onClick={clone}><Copy aria-hidden="true" />{t('saveCustom')}</Button>
              : <Button form="profile-save" type="submit" disabled={!!busy || (!cloning && !dirty)}>
                {busy === 'save' && <Spinner aria-hidden="true" />}
                {busy === 'save' ? t('profileEditor.saving')
                  : t(failure === 'save' ? 'profileEditor.retrySave' : cloning ? 'profileEditor.create' : 'profileEditor.save')}
              </Button>}
          </div>
        </SheetFooter>}
      </div>
      <span className="sr-only" role="status">{busy && t(busy === 'save' ? 'profileEditor.saving' : 'profileEditor.deleting')}</span>
      {confirmation && <ConfirmChange action={confirmation} name={snapshot.profile.name} cancel={() => setConfirmation(undefined)}
        confirm={action => { if (action === 'delete') void persist('delete'); else setSheet(undefined); }} />}
      <SheetClose asChild>
        <Button type="button" variant="ghost" className="profile-close" size="icon-sm" aria-label={t('profileEditor.close')} disabled={!!busy}>
          <X aria-hidden="true" />
        </Button>
      </SheetClose>
    </SheetContent>
  </Sheet>;
}
