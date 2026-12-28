import { initialTrackVersion, trackVersionPattern } from '../../../src/core/track-identity';
import { useState } from 'react';
import { ArrowDown, ArrowUp, Pencil, Plus, Trash2 } from 'lucide-react';
import { Button } from './ui/button';
import { Checkbox } from './ui/checkbox';
import { Field, FieldDescription, FieldError, FieldLabel } from './ui/field';
import { Input } from './ui/input';
import { Textarea } from './ui/textarea';
import { Sheet, SheetContent, SheetDescription, SheetFooter, SheetHeader, SheetTitle, SheetTrigger } from './ui/sheet';
import { Choice, Disclosure, ErrorNote } from './shared';
import { isCatalogConflict, isStaleSet } from './CatalogActions';
import { ConfirmChange } from './ProfileEditor';
import { ListField, useUnsavedChanges } from './LauncherControls';
import { RequestFailure, send, useResource } from '@/lib/client';
import { useI18n } from '@/i18n';
import type { TrackInfo } from '@/types';
import type { SetDraft } from '../../../src/core/catalog-schema';

const empty: SetDraft = {
  trackId: '', trackVersion: initialTrackVersion, title: '', language: '', kind: 'greenfield', verifyCommands: ['node --test'],
  tasks: [{ id: 'task-01', title: '', ticket: '' }],
};
type Task = SetDraft['tasks'][number];
export function SetForm({ existing, busy, setBusy, onSaved, onDirty }: {
  existing?: SetDraft; busy: boolean; setBusy: (busy: boolean) => void; onSaved: (id: string) => void;
  onDirty?: (dirty: boolean) => void;
}) {
  const { t } = useI18n();
  const [draft, setDraft] = useState(existing ?? empty);
  const [removing, remove] = useState(false);
  const [referenced, setReferenced] = useState(!!existing?.referenced);
  const [confirmed, confirm] = useState(false);
  const [error, setError] = useState<string>();
  const tasks = draft.tasks;
  const dirty = JSON.stringify(draft) !== JSON.stringify(existing ?? empty);
  const patch = (update: Partial<SetDraft>) => {
    if (busy) return;
    const next = { ...draft, ...update };
    confirm(false);
    setDraft(next);
    onDirty?.(JSON.stringify(next) !== JSON.stringify(existing ?? empty));
    setError(undefined);
  };
  function update(i: number, change: Partial<Task>) {
    patch({ tasks: tasks.map((item, j) => i === j ? { ...item, ...change } : item) });
  }
  function move(i: number, delta: number) {
    const next = [...tasks];
    const [task] = next.splice(i, 1);
    next.splice(i + delta, 0, task);
    patch({ tasks: next });
  }
  const reserved = new Set([...tasks, ...existing?.tasks ?? []].map(task => task.id));
  const nextId = tasks.length < 99 && Array.from({ length: 99 }, (_, i) => 'task-' + String(i + 1).padStart(2, '0')).find(key => !reserved.has(key));
  function append() {
    if (nextId) patch({ tasks: [...tasks, { id: nextId, title: '', ticket: '',
      epoch: tasks.at(-1)?.epoch, epochId: tasks.at(-1)?.epochId }] });
  }
  async function save(deleting = false) {
    if (busy || (referenced && !confirmed)) return;
    setError(undefined);
    setBusy(true);
    try {
      const target = existing ? '/' + encodeURIComponent(existing.trackId) : '';
      const method = deleting ? 'DELETE' : existing ? 'PUT' : 'POST';
      const body = referenced && confirmed ? { ...draft, allowOverwriteReferenced: true } : draft;
      const result = await send<{ track?: TrackInfo }>('/api/tracks' + target, method, deleting
        ? { expectedDigest: draft.digest, expectedSeedIdentity: draft.seedIdentity, ...(referenced && confirmed && { allowDeleteReferenced: true }) } : body);
      onSaved(result.track?.trackId ?? '');
    } catch (e) {
      if (e instanceof RequestFailure && e.code === 'set_referenced') {
        setReferenced(true);
        confirm(false);
        return;
      }
      setError(t(e instanceof RequestFailure && e.status === 413 ? 'fileTooLarge' :
        e instanceof RequestFailure && e.code === 'set_busy' ? 'error.busy' :
        e instanceof RequestFailure && e.code === 'importUnsafe' ? 'importUnsafe' :
        isStaleSet(e) ? 'setChanged' : isCatalogConflict(e) ? 'importConflict' : 'importGate'));
    } finally { setBusy(false); }
  }
  const validVersion = trackVersionPattern.test(draft.trackVersion ?? '');
  const incomplete = !validVersion || !draft.title.trim() || !draft.trackId.trim() || !draft.language.trim() ||
    tasks.some(item => !item.title.trim() || !item.ticket.trim()) || !draft.verifyCommands.length;
  const requirements = draft.requirements ?? {};
  const setRequirement = (value: typeof requirements) => patch({ requirements: { ...requirements, ...value } });
  return <>
    <fieldset className="sheet-fields min-w-0" disabled={busy}>
      <div className="workflow-pair">
        <Field><FieldLabel htmlFor="set-name">{t('setTitle')}</FieldLabel>
          <Input id="set-name" required value={draft.title} onChange={e => patch({ title: e.target.value })} /></Field>
        <Field><FieldLabel htmlFor="set-id">{t('setId')}</FieldLabel>
          <Input id="set-id" required readOnly={!!existing} autoComplete="off" value={draft.trackId}
            onChange={e => patch({ trackId: e.target.value })} /></Field>
      </div>
      <div className="workflow-pair">
        <Field><FieldLabel htmlFor="set-language">{t('language')}</FieldLabel>
          <Input id="set-language" required value={draft.language} onChange={e => patch({ language: e.target.value })} /></Field>
        <Field><FieldLabel htmlFor="set-version">{t('version')}</FieldLabel>
          <Input id="set-version" required autoComplete="off" spellCheck={false} value={draft.trackVersion ?? ''}
            aria-invalid={!validVersion} aria-describedby={validVersion ? undefined : 'set-version-error'}
            onChange={e => patch({ trackVersion: e.target.value })} />
          {!validVersion && <FieldError id="set-version-error">{t('setVersionError')}</FieldError>}
        </Field>
      </div>
      <Disclosure title={t('setMetadata')}>
        <div className="compat-fields">
          {([['displayName', 'setDisplay'], ['subtitle', 'setSubtitle'], ['description', 'profileEditor.description']] as const)
            .map(([key, label]) => <Field key={key}>
              <FieldLabel htmlFor={'set-' + key}>{t(label)}</FieldLabel>
              <Input id={'set-' + key} value={draft[key] ?? ''} onChange={e => patch({ [key]: e.target.value || undefined })} />
            </Field>)}
          {(['languages', 'capabilities'] as const).map(key => <ListField key={key} id={'set-' + key} label={t(key)}
            values={draft[key]} change={values => patch({ [key]: values.length ? values : undefined })} />)}
          <Field><FieldLabel htmlFor="set-modes">{t('sandbox')}</FieldLabel>
            <Choice id="set-modes" label={t('sandbox')} value={requirements.sandboxes?.length === 1 ? requirements.sandboxes[0] : 'any'}
              options={[{ value: 'any', label: t('matchAny') }, { value: 'seatbelt', label: 'Seatbelt' }, { value: 'docker', label: 'Docker' }]}
              onChange={v => setRequirement({ sandboxes: v === 'any' ? undefined : [v === 'docker' ? 'docker' : 'seatbelt'] })} /></Field>
          <ListField id="set-tools" label={t('hostTools')} values={requirements.hostTools}
            change={hostTools => setRequirement({ hostTools })} />
          <div className="workflow-pair">
            <Field><FieldLabel htmlFor="set-node">{t('compat_node_version')}</FieldLabel>
              <Input id="set-node" type="number" min={1} value={requirements.minNodeMajor ?? ''}
                onChange={e => setRequirement({ minNodeMajor: e.target.value ? Number(e.target.value) : undefined })} /></Field>
            <Field><FieldLabel htmlFor="set-python">{t('compat_python_version')}</FieldLabel>
              <Input id="set-python" inputMode="decimal" value={requirements.minPythonMinor ?? ''}
                onChange={e => setRequirement({ minPythonMinor: e.target.value || undefined })} /></Field>
          </div>
        </div>
      </Disclosure>
      <Field><FieldLabel htmlFor="set-knowledge">{t('knowledgeFile')}</FieldLabel>
        <Textarea id="set-knowledge" value={draft.knowledge ?? ''} onChange={e => patch({ knowledge: e.target.value })} /></Field>
      <Field><FieldLabel htmlFor="set-verify">{t('verificationCommands')}</FieldLabel>
        <Textarea id="set-verify" className="json-source" readOnly={!!existing} defaultValue={draft.verifyCommands.join('\n')}
          onChange={e => patch({ verifyCommands: e.target.value.split('\n').map(s => s.trim()).filter(Boolean) })} />
        <FieldDescription>{t('setGateHint')}</FieldDescription></Field>
      {tasks.map((task, i) => <div key={task.id} className="ticket-card">
        <div className="row">
          <code>{task.id}</code>
          <div className="actions">{([-1, 1] as const).map(delta => <Button key={delta} size="icon-sm" variant="ghost"
            aria-label={t(delta < 0 ? 'moveTaskUp' : 'moveTaskDown', { n: i + 1 })}
            disabled={i + delta < 0 || i + delta >= tasks.length} onClick={() => move(i, delta)}>
            {delta === 1 ? <ArrowDown aria-hidden="true" /> : <ArrowUp aria-hidden="true" />}</Button>)}
            <Button variant="ghost" size="icon-sm" aria-label={t('removeTask', { n: i + 1 })} disabled={existing?.fixedTaskIds || tasks.length === 1}
              onClick={() => patch({ tasks: tasks.filter(other => other.id !== task.id) })}><Trash2 aria-hidden="true" /></Button>
          </div>
        </div>
        <Field><FieldLabel htmlFor={'task-title-' + i}>{t('taskLabel', { n: i + 1 })}</FieldLabel>
          <Input id={'task-title-' + i} maxLength={512} required value={task.title} onChange={e => update(i, { title: e.target.value })} /></Field>
        <Field><FieldLabel htmlFor={'ticket-' + i}>{t('ticketText')}</FieldLabel>
          <Textarea id={'ticket-' + i} required value={task.ticket} onChange={e => update(i, { ticket: e.target.value })} /></Field>
        <div className="workflow-pair">
          <Field><FieldLabel htmlFor={'epoch-' + i}>{t('epoch')}</FieldLabel>
            <Input id={'epoch-' + i} value={task.epoch ?? ''} onChange={e => update(i, { epoch: e.target.value || undefined })} /></Field>
          <ListField id={'tags-' + i} label={t('tagList')} values={task.tags} change={tags => update(i, { tags })} />
        </div>
        <div className="actions"><Checkbox id={'decision-' + i} checked={!!task.expectsOwnerDecision}
          onCheckedChange={v => update(i, { expectsOwnerDecision: !!v })} />
          <FieldLabel htmlFor={'decision-' + i}>{t('needsDecision')}</FieldLabel></div>
      </div>)}
      <Button variant="outline" onClick={append} disabled={existing?.fixedTaskIds || !nextId}><Plus aria-hidden="true" />{t('addTask')}</Button>
      {existing?.fixedTaskIds ? <p>{t('fixedTaskIds')}</p> :
        !nextId && tasks.length < 99 && <p role="status">{t('saveBeforeAdding')}</p>}
    </fieldset>
    <SheetFooter>
      {error && <FieldError role="alert">{error}</FieldError>}
      {referenced && <div className="actions">
        <Checkbox id="overwrite-set" checked={confirmed} disabled={busy || (!removing && !dirty)}
          onCheckedChange={v => { confirm(v === true); setError(undefined); }} />
        <FieldLabel htmlFor="overwrite-set">{t(removing ? 'deleteReferencedSet' : 'overwriteSet')}</FieldLabel>
      </div>}
      {removing && <p role="alert">{t('removeSetWarning')}</p>}
      <div className="profile-actions">
        {existing && <Button disabled={busy || (removing && referenced && !confirmed)} variant={removing ? 'destructive' : 'ghost'}
          onClick={() => { if (removing) void save(true); else { confirm(false); remove(true); } }}>
          {t('removeSet')}</Button>}
        {removing ? <Button disabled={busy} variant="outline" onClick={() => { confirm(false); remove(false); }}>{t('profileEditor.cancel')}</Button>
          : <Button disabled={busy || incomplete || !dirty || (referenced && !confirmed)} onClick={() => void save()}>{t('profileEditor.save')}</Button>}
      </div>
    </SheetFooter>
  </>;
}

export function TaskEditor({ track, onSaved }: { track?: TrackInfo; onSaved: (id: string, original: string) => void }) {
  const { t } = useI18n();
  // History can change the launcher selection underneath an open sheet.
  const [editing, setEditing] = useState<TrackInfo>();
  const [busy, setBusy] = useState(false);
  const [dirty, setDirty] = useState(false);
  const [discard, setDiscard] = useState(false);
  useUnsavedChanges(!!editing && dirty);
  const close = () => { setEditing(undefined); setDirty(false); setDiscard(false); };
  const draft = useResource<SetDraft>(editing ? '/api/tracks/' + encodeURIComponent(editing.trackId) + '/draft' : undefined);
  if (!track && !editing) return null;
  return <Sheet open={!!editing} onOpenChange={value => {
    if (busy) return;
    if (!value && dirty) setDiscard(true);
    else setEditing(value ? track : undefined);
  }}>
    <SheetTrigger asChild>
      <Button hidden={!track} size="icon-sm" variant="ghost" aria-label={t('editSequence')} title={t('editSequence')}>
      <Pencil aria-hidden="true" /></Button></SheetTrigger>
    <SheetContent className="settings-sheet">
      <SheetHeader><SheetTitle>{t('editSequence')}</SheetTitle><SheetDescription>{editing?.title}</SheetDescription></SheetHeader>
      {draft.error && <ErrorNote message={draft.error} retry={draft.refresh} />}
      {editing && draft.data && <SetForm key={draft.data.digest + ':' + draft.data.seedIdentity} existing={draft.data} busy={busy} setBusy={setBusy} onDirty={setDirty}
        onSaved={id => { close(); onSaved(id, editing.trackId); }} />}
      {discard && <ConfirmChange action="discard" name="" cancel={() => setDiscard(false)} confirm={close} />}
    </SheetContent>
  </Sheet>;
}
