import { workflowLimits as limits } from '../../../src/core/input-limits.js';
import { colorPattern, slugPattern } from '../../../src/core/patterns.js';
import { useEffect, useLayoutEffect, useRef, useState, type ReactNode } from 'react';
import { ArrowRight } from 'lucide-react';
import { workflowExample } from '../../../src/core/workflow-example.js';
import { CopyAction, useStudioPort } from '@/components/AgentCommands';
import { Choice, Disclosure } from '@/components/shared';
import { Button } from '@/components/ui/button';
import { Field, FieldDescription, FieldError, FieldLabel } from '@/components/ui/field';
import { Input } from '@/components/ui/input';
import { Textarea } from '@/components/ui/textarea';
import { SheetFooter } from '@/components/ui/sheet';
import { Spinner } from '@/components/ui/spinner';
import { AuthorModes, isCatalogConflict } from './CatalogActions';
import { ListField } from './LauncherControls';
import { useI18n } from '@/i18n';
import { post, RequestFailure } from '@/lib/client';
import type { WorkflowDefinition } from '@/types';

type Draft = Pick<WorkflowDefinition, 'id' | 'displayName' | 'description' | 'paradigm' | 'color' | 'prompts' | 'compatibility'>;
type DraftKey = Exclude<keyof Draft, 'prompts' | 'compatibility'> | keyof Draft['prompts'];
type Errors = Partial<Record<DraftKey, string>>;
const task = '{{taskId}}';
const keys = ['onboarding', 'task', 'rework'] as const;
const blank: Draft = { id: '', displayName: '', description: '', paradigm: '', color: '#45628A',
  prompts: { onboarding: '', task: '', rework: '' } };
const fieldId = (key: DraftKey) => 'wf-' + key;

function parseDraft(text: string): Draft | undefined {
  // Allow a single Markdown fence, never prose mixed with commands or package metadata.
  if (text.length > 512 * 1024) return;
  const body = text.trim();
  try {
    const draft = JSON.parse(/^```(?:json)?\s*([\s\S]*?)\s*```$/i.exec(body)?.[1] ?? body);
    if (Array.isArray(draft.assets) && !draft.assets.length) delete draft.assets;
    if (Object.keys(draft).some(key => !Object.hasOwn(blank, key) && key !== 'compatibility') ||
        (draft.compatibility !== undefined && (!draft.compatibility || typeof draft.compatibility !== 'object' ||
          ['languages', 'requiredCapabilities', 'excludedCapabilities', 'kinds'].some(k => draft.compatibility[k] !== undefined &&
            (!Array.isArray(draft.compatibility[k]) || draft.compatibility[k].some((s: unknown) => typeof s !== 'string'))))) ||
        !['displayName', 'id', 'description', 'paradigm', 'color'].every(key => typeof draft[key] === 'string') ||
        Object.keys(draft.prompts).length !== 3 || !keys.every(k => typeof draft.prompts[k] === 'string')) return;
    return draft;
  } catch { return; } // Malformed JSON or missing nested fields leave the current draft untouched.
}

function validate(draft: Draft, t: ReturnType<typeof useI18n>['t']) {
  const errors: Errors = {};
  const all = { ...draft, ...draft.prompts };
  for (const key of Object.keys(limits) as DraftKey[]) {
    const value = key === 'id' || key === 'color' ? all[key] : all[key].trim();
    if (!value) errors[key] = t('profileEditor.required');
    else if (value.length > limits[key]) errors[key] = t('profileEditor.tooLong', { max: limits[key] });
  }
  if (draft.id && !slugPattern.test(draft.id)) errors.id = t('workflowIdHint');
  if (draft.color && !colorPattern.test(draft.color)) errors.color = t('workflowColorHint');
  return errors;
}

export function WorkflowFields({ draft, onChange, creating, busy, errors = {} }: {
  draft: Draft; onChange?: (next: Draft) => void; creating?: boolean; busy?: boolean; errors?: Errors;
}) {
  const { t, apiLabel } = useI18n();
  const rule = draft.compatibility ?? {};
  const update = (value: typeof rule) => {
    const next = { ...rule, ...value };
    onChange?.({ ...draft, compatibility: Object.values(next).some(Boolean) ? next : undefined });
  };
  const labels = { displayName: t('workflowName'), id: t('workflowId'), paradigm: t('approach'),
    color: t('workflowColor'), description: t('profileEditor.description'), onboarding: t('workflowOnboarding'),
    task: t('workflowTask'), rework: t('workflowRework') };
  const hints = { onboarding: t('onboardingHint'), task: t('taskHint', { task }), rework: t('workflowReworkHint', { task }) };
  const common = (key: DraftKey) => ({
    name: key, id: fieldId(key), form: creating ? 'workflow-save' : undefined, 'aria-invalid': !!errors[key],
    'aria-describedby': errors[key] ? fieldId(key) + '-error' : undefined, autoComplete: 'off',
  });
  const field = (key: DraftKey, input: ReactNode, hint?: string) => <Field key={key} data-invalid={!!errors[key]}>
    <FieldLabel htmlFor={fieldId(key)}>{labels[key]}</FieldLabel>
    {input}
    {errors[key] ? <FieldError id={fieldId(key) + '-error'}>{errors[key]}</FieldError>
      : hint && <FieldDescription id={fieldId(key) + '-hint'}>{hint}</FieldDescription>}
  </Field>;
  const single = (name: 'displayName' | 'id' | 'paradigm' | 'color') =>
    field(name, <Input {...common(name)} value={draft[name]} readOnly={name === 'id' && !creating} spellCheck={name !== 'id' && name !== 'color'}
      onChange={event => onChange?.({ ...draft, [name]: event.target.value })} />);
  return <>
    <div className="workflow-pair">{onChange && single('displayName')}{single('id')}</div>
    {onChange && <>
      <div className="workflow-pair">{single('paradigm')}{single('color')}</div>
      {field('description', <Textarea {...common('description')} rows={2} value={draft.description}
        onChange={event => onChange({ ...draft, description: event.target.value })} />)}
    </>}
    {keys.map(key => field(key, <Textarea {...common(key)} rows={4} value={draft.prompts[key]} readOnly={!onChange}
      aria-describedby={fieldId(key) + (errors[key] ? '-error' : '-hint')}
      onChange={event => onChange?.({ ...draft, prompts: { ...draft.prompts, [key]: event.target.value } })} />, hints[key]))}
    <Disclosure title={t('compatibilityRules')}>
      <div className="compat-fields">
        {(['languages', 'requiredCapabilities', 'excludedCapabilities'] as const).map(key =>
          <ListField key={key} id={'rule-' + key} label={t(key)} values={rule[key]}
            change={onChange && (values => update({ [key]: values.length ? values : undefined }))} />)}
        <Field><FieldLabel htmlFor="language-match">{t('languageMatch')}</FieldLabel>
          <Choice id="language-match" disabled={busy || !onChange} label={t('languageMatch')} value={rule.languageMatch ?? 'any'}
            onChange={next => update({ languageMatch: next === 'all' ? 'all' : 'any' })}
            options={['any', 'all'].map(value => ({ value, label: t(value === 'all' ? 'matchAll' : 'matchAny') }))} />
        </Field>
        <Field><FieldLabel htmlFor="rule-kind">{t('startingPoint')}</FieldLabel>
          <Choice id="rule-kind" disabled={busy || !onChange} label={t('startingPoint')} value={rule.kinds?.length === 1 ? rule.kinds[0] : 'any'}
            onChange={next => update({ kinds: next === 'any' ? undefined : [next === 'greenfield' ? 'greenfield' : 'brownfield'] })}
            options={['any', 'greenfield', 'brownfield'].map(value => ({ value, label: value === 'any' ? t('matchAny') : apiLabel(value) }))} />
        </Field>
      </div>
    </Disclosure>
  </>;
}

export function WorkflowDraft({ children, busy, setBusy, onSaved, onDirty }: {
  children: ReactNode; busy: boolean; setBusy: (busy: boolean) => void; onSaved: (id: string) => void; onDirty: (dirty: boolean) => void;
}) {
  const { t } = useI18n();
  const [tab, setTab] = useState('agent');
  const [idea, setIdea] = useState('');
  const [json, setJson] = useState('');
  const [draft, setDraft] = useState<Draft>(blank);
  const [errors, setErrors] = useState<Errors>({});
  const [problem, setProblem] = useState('');
  const [idEdited, setIdEdited] = useState(false);
  const reviewed = useRef('');
  const focus = useRef(false);
  const dirty = !!(idea || json || draft !== blank);
  useEffect(() => onDirty(dirty), [dirty, onDirty]);
  useLayoutEffect(() => {
    if (tab === 'write' && focus.current) {
      // Radix mounts the selected panel after the tab switch and restores
      // focus when the active panel unmounts. Move focus after both changes.
      const frame = requestAnimationFrame(() => {
        focus.current = false;
        document.getElementById(fieldId('displayName'))?.focus();
      });
      return () => cancelAnimationFrame(frame);
    }
  }, [tab]);
  const port = useStudioPort();
  const example = JSON.stringify(workflowExample, null, 2);
  const prompt = [t('workflowAuthorPrompt', { task, pattern: slugPattern.source, check: './daytwobench workflow-check draft.json',
    create: './daytwobench workflow-create draft.json --port ' + port }),
    t('authorBrief') + '\n' + (idea.trim() || t('workflowIdeaFallback')), t('authorShape') + '\n' + example].join('\n\n');
  const selectTab = (value: string) => { setProblem(''); setTab(value); };
  const review = () => {
    const parsed = parseDraft(json);
    if (!parsed) { setProblem(t('workflowJsonInvalid')); document.getElementById('wf-json')?.focus(); return; }
    if (reviewed.current !== json) {
      reviewed.current = json;
      setDraft(parsed); setIdEdited(true); setErrors(validate(parsed, t));
    }
    focus.current = true;
    selectTab('write');
  };
  const change = (next: Draft) => {
    if (busy) return;
    if (next.id !== draft.id) setIdEdited(true);
    if (!idEdited && next.displayName !== draft.displayName) {
      next.id = next.displayName.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, limits.id);
    }
    setDraft(next); setProblem('');
    if (Object.keys(errors).length) setErrors(validate(next, t));
  };
  const focusTarget = useRef('');
  useLayoutEffect(() => {
    if (busy || !focusTarget.current) return;
    document.querySelector<HTMLElement>(focusTarget.current)?.focus();
    focusTarget.current = '';
  }, [busy, errors]);
  const showErrors = (fields: Errors) => {
    setErrors(fields);
    // Follow the form's reading order even when validation rules list the fields differently.
    const selectors = (Object.keys(fields) as DraftKey[]).map(key => '#' + fieldId(key));
    focusTarget.current = selectors.join(',');
    return selectors.length > 0;
  };
  async function save() {
    if (busy || showErrors(validate(draft, t))) return;
    setProblem(''); setBusy(true);
    try {
      const response = await post<{ workflow: WorkflowDefinition }>('/api/workflows', draft);
      onSaved(response.workflow.id);
    } catch (error) {
      const message = error instanceof Error ? error.message : '';
      const path = error instanceof RequestFailure && error.code
        ? error.params?.field : /^Invalid workflow field (.+)\.$/.exec(message)?.[1];
      const bad = typeof path === 'string' && /^(?:prompts\.)?(\w+)$/.exec(path)?.[1];
      if (isCatalogConflict(error)) showErrors({ id: t('importConflict') });
      else if (bad && (Object.hasOwn(blank, bad) || Object.hasOwn(blank.prompts, bad))) showErrors({ [bad]: t('profileEditor.rejected') });
      else setProblem(t('workflowInvalid'));
    } finally { setBusy(false); }
  }
  return <AuthorModes kind="workflow" disabled={busy} mode={tab} onMode={selectTab} importer={children}
    agent={<>
      <div className="sheet-fields">
        <Field>
          <FieldLabel htmlFor="wf-idea">{t('workflowIdea')}</FieldLabel>
          <Textarea id="wf-idea" name="idea" autoComplete="off" value={idea} rows={3} maxLength={8192}
            placeholder={t('ideaExample')} onChange={e => setIdea(e.target.value)} />
          <FieldDescription>{t('workflowHow')}</FieldDescription>
        </Field>
        <div className="agent-tools">
          <CopyAction primary text={prompt} label={t('copyPrompt')} />
          <Disclosure title={t('promptPreview')}><pre className="output" tabIndex={0}>{prompt}</pre></Disclosure>
        </div>
        <Field>
          <div className="workflow-label"><FieldLabel htmlFor="wf-json">{t('agentJson')}</FieldLabel>
            {!json && <Button size="sm" variant="link" onClick={() => { setJson(example); setProblem(''); }}>{t('useWorkflowExample')}</Button>}
          </div>
          <Textarea id="wf-json" name="workflowJson" rows={9} className="json-source" value={json}
            autoComplete="off" spellCheck={false} aria-invalid={!!problem}
            placeholder={'{\n  "id": "plan-first",\n  "displayName": "Plan first",\n  …\n}'}
            onChange={e => { setJson(e.target.value); setProblem(''); }} />
          {problem && <FieldError role="alert">{problem}</FieldError>}
        </Field>
      </div>
      <SheetFooter><Button disabled={!json.trim()} onClick={review}>{t('reviewDraft')}<ArrowRight aria-hidden="true" /></Button></SheetFooter>
    </>}>
    {/* Associate text inputs explicitly so custom choices do not create hidden native controls. */}
    <form id="workflow-save" hidden onSubmit={e => { e.preventDefault(); void save(); }} />
    <fieldset disabled={busy} className="sheet-fields">
      <FieldDescription>{t('draftIntro')}</FieldDescription>
      <WorkflowFields creating busy={busy} draft={draft} onChange={change} errors={errors} />
    </fieldset>
    <SheetFooter>
      {problem && <FieldError role="alert">{problem}</FieldError>}
      <Button type="submit" form="workflow-save" disabled={busy}>{busy && <Spinner aria-hidden="true" />}{t('createWorkflow')}</Button>
    </SheetFooter>
  </AuthorModes>;
}
