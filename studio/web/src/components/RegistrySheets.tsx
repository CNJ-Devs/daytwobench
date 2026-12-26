import { mebibyte, packLimits } from '../../../src/core/input-limits.js';
import { invalidTrackVersion } from '../../../src/core/track-identity';
import { SetForm } from './TaskEditor';
import { useUnsavedChanges } from './LauncherControls';
import { AuthorModes, CatalogActions, isCatalogConflict } from './CatalogActions';
import { useRef, useState } from 'react';
import { FolderOpen, Plus, Trash2, Upload } from 'lucide-react';
import { CopyAction, useStudioPort } from '@/components/AgentCommands';
import { ArmIcon, Choice } from '@/components/shared';
import { Button } from '@/components/ui/button';
import { Field, FieldDescription, FieldError, FieldLabel } from '@/components/ui/field';
import { Input } from '@/components/ui/input';
import { WorkflowTools } from '@/components/WorkflowTools';
import { WorkflowDraft, WorkflowFields } from '@/components/WorkflowDraft';
import { ConfirmChange } from '@/components/ProfileEditor';
import { Sheet, SheetContent, SheetDescription, SheetFooter, SheetHeader, SheetTitle, SheetTrigger } from '@/components/ui/sheet';
import { Spinner } from '@/components/ui/spinner';
import { post, RequestFailure, send, useAction } from '@/lib/client';
import { useI18n } from '@/i18n';
import type { AdapterInfo, SandboxMode, TrackInfo, WorkflowDefinition } from '@/types';

type Source = 'localPath' | 'directory' | 'zipFile';
const methods: Source[] = ['localPath', 'directory', 'zipFile'];

function encode(file: File) {
  return new Promise<string>((resolve, reject) => {
    const reader = new FileReader();
    reader.onerror = () => reject(new Error());
    reader.onload = () => resolve((reader.result as string).split(',')[1]);
    reader.readAsDataURL(file);
  });
}

function packError(error: unknown) {
  if (error instanceof RequestFailure && error.code) {
    switch (error.code) {
      case 'importConflict': case 'importUnsafe': case 'importPin': case 'importGate': return error.code;
      default: return 'importFailed';
    }
  }
  const text = error instanceof Error ? error.message : '';
  if (isCatalogConflict(error)) return 'importConflict';
  if (/unsafe|credentials|links/.test(text)) return 'importUnsafe';
  if (/digest mismatch/.test(text)) return 'importPin';
  if (/Static preflight/.test(text)) return 'importGate';
  return 'importFailed';
}

export function PackImport({ type, onSaved, disabled, sequence }: {
  sequence?: boolean;
  type: 'workflows' | 'tracks'; onSaved: (id: string) => void; disabled?: boolean;
}) {
  const { t, num, errorMessage } = useI18n();
  const workflow = type === 'workflows';
  const port = useStudioPort();
  const title = t(workflow ? 'addWorkflow' : sequence ? 'addSequence' : 'importSet');
  const [dirty, setDirty] = useState(false);
  const [discard, setDiscard] = useState(false);
  const [open, setOpen] = useState(false);
  useUnsavedChanges(open && dirty);
  const [source, setSource] = useState<Source>('localPath');
  const [path, setPath] = useState('');
  const [files, setFiles] = useState<File[]>([]);
  const [error, setError] = useState<string>();
  const [busy, setBusy] = useState(false);
  const picker = useRef<HTMLInputElement>(null);
  const reset = (next: Source) => {
    setSource(next); setFiles([]); setPath(''); setError(undefined);
  };
  async function submit() {
    if (busy) return;
    setBusy(true); setError(undefined);
    try {
      const body = source === 'localPath' ? { path: path.trim() }
        : source === 'zipFile' ? { zip: await encode(files[0]) }
        : { files: await Promise.all(files.map(async file => ({ path: file.webkitRelativePath, data: await encode(file) }))) };
      const id = workflow ? (await post<{ workflow: WorkflowDefinition }>('/api/workflows/import', body)).workflow.id
        : (await post<{ track: TrackInfo }>('/api/tracks/import', body)).track.trackId;
      if (dirty) {
        reset('localPath');
        onSaved(id);
      } else finish(id);
    } catch (e) {
      const version = e instanceof RequestFailure && e.code ? e.code === 'invalid_track_version'
        : e instanceof Error && e.message === invalidTrackVersion;
      setError(version && e instanceof Error ? errorMessage(e) : t(packError(e)));
    } finally { setBusy(false); }
  }
  function finish(id?: string) {
    setOpen(false); setDirty(false); setDiscard(false); reset('localPath');
    if (id) onSaved(id);
  }
  const importer = <>
    <div className="sheet-fields">
      {workflow && <div className="pack-guide">
        <FieldDescription>{t('importWorkflowHelp')}</FieldDescription>
        <CopyAction text={t('toolPackagePrompt', { port })} label={t('copyPackagePrompt')} />
      </div>}
      <Field><FieldLabel htmlFor="pack-source">{t('sourceType')}</FieldLabel>
        <Choice id="pack-source" label={t('sourceType')} disabled={busy} value={source}
          options={methods.map(value => ({ value, label: t(value) }))}
          onChange={next => reset(next as Source)} />
      </Field>
      {source === 'localPath' ? <Field>
        <FieldLabel htmlFor="pack-path">{t('pathLabel')}</FieldLabel>
        <Input id="pack-path" autoComplete="off" autoCapitalize="none" spellCheck={false} disabled={busy}
          value={path} onChange={e => { setPath(e.target.value); setError(undefined); }} />
      </Field> : <div className="file-control">
        <input hidden key={source} ref={picker} type="file" aria-label={t(source)}
          {...(source === 'directory' ? { webkitdirectory: '', multiple: true } : { accept: '.zip,application/zip' })}
          onChange={e => {
            const list = Array.from(e.target.files ?? []);
            e.target.value = '';
            const oversized = list.length > packLimits.files || list.reduce((total, file) => total + file.size, 0) > packLimits.bytes
              || (source === 'directory' && list.some(file => file.size > packLimits.fileBytes));
            setFiles(oversized ? [] : list);
            setError(oversized ? t('fileTooLarge') : undefined);
          }} />
        <Button variant="outline" disabled={busy} onClick={() => picker.current?.click()}>
          {source === 'directory' ? <FolderOpen aria-hidden="true" /> : <Upload aria-hidden="true" />}
          {t(source === 'directory' ? 'chooseFolder' : 'chooseZip')}
        </Button>
        <span aria-live="polite">{files.length > 0 && (source === 'directory' ? t('fileCount', { count: files.length }) : files[0].name)}</span>
      </div>}
      <FieldDescription>{t('packageLimits', { size: packLimits.bytes / mebibyte, files: num(packLimits.files) })}</FieldDescription>
      {error && <FieldError role="alert">{error}</FieldError>}
    </div>
    <SheetFooter><Button disabled={busy || (source === 'localPath' ? !path.trim() : !files.length)}
      onClick={() => void submit()}>{busy && <Spinner aria-hidden="true" />}{t('importPack')}</Button></SheetFooter>
  </>;
  return <Sheet open={open} onOpenChange={next => {
    if (busy) return;
    if (next) setOpen(true);
    else if (dirty) setDiscard(true);
    else finish();
  }}>
    <SheetTrigger asChild><Button size={workflow || sequence ? 'icon-sm' : 'icon'} variant="outline" aria-label={title}
      title={title} disabled={disabled}><Plus aria-hidden="true" /></Button></SheetTrigger>
    <SheetContent className="settings-sheet">
      <SheetHeader>
        <SheetTitle>{title}</SheetTitle><SheetDescription>{t(workflow ? 'workflowIntro' : 'importSetHelp')}</SheetDescription>
      </SheetHeader>
      {workflow ? <WorkflowDraft busy={busy} setBusy={setBusy} onSaved={finish} onDirty={setDirty}>
        {importer}
      </WorkflowDraft> : <AuthorModes kind="set" initial={sequence ? 'write' : 'import'} disabled={busy} importer={importer}>
        <SetForm onSaved={finish} busy={busy} setBusy={setBusy} onDirty={setDirty} />
      </AuthorModes>}
      {discard && <ConfirmChange action="discard" name="" cancel={() => setDiscard(false)} confirm={() => finish()} />}
    </SheetContent>
  </Sheet>;
}

export function WorkflowDetails({ adapter, sandbox, onChange, onCatalog, trigger, onClose }: {
  trigger: HTMLButtonElement; onClose: () => void;
  onCatalog: (id?: string) => void;
  adapter: AdapterInfo; sandbox: SandboxMode; onChange: (removed: boolean) => void;
}) {
  const { t, apiLabel } = useI18n();
  const [draft, setDraft] = useState(adapter.workflow);
  const [deleting, setDeleting] = useState(false);
  const { busy, error, run } = useAction();
  const editable = adapter.origin === 'custom';
  function persist(remove: boolean) {
    if (busy || !editable || !draft) return;
    const { displayName, paradigm, description, color, prompts, compatibility } = draft;
    return run(async () => {
      const url = '/api/workflows/' + encodeURIComponent(adapter.id);
      if (remove) await send(url, 'DELETE', { expectedPin: draft.pin });
      else await send(url, 'PUT', { expectedPin: draft.pin, displayName, paradigm, description, color, prompts, compatibility: compatibility ?? null });
      onClose();
      onChange(remove);
    });
  }
  return <Sheet open onOpenChange={next => { if (!next && !busy) onClose(); }}>
    <SheetContent className="settings-sheet workflow-details" onCloseAutoFocus={event => {
      if (trigger.isConnected) { event.preventDefault(); trigger.focus(); }
    }}><SheetHeader>
      <ArmIcon id={adapter.id} color={draft?.color} /><SheetTitle>{adapter.displayName}</SheetTitle>
      <SheetDescription>{editable ? t('workflowEditHint') : apiLabel(adapter.description)}</SheetDescription>
    </SheetHeader>
    {!editable && <div className="sheet-fields"><CatalogActions kind="workflow" id={adapter.id}
      finish={id => { onClose(); onCatalog(id); }} /></div>}
    {adapter.incompatibility && <div className="sheet-fields"><FieldDescription>{adapter.incompatibility}</FieldDescription></div>}
    {!adapter.incompatibility && (adapter.workflow?.runtime || !adapter.vendor.ready) &&
      <WorkflowTools adapter={adapter} sandbox={sandbox} refresh={() => onChange(false)} />}
    <dl className="facts">{[[t('approach'), apiLabel(adapter.paradigm)], [t('version'), apiLabel(adapter.vendor.version)],
      ['SHA-256', adapter.vendor.digest ?? t('builtInControl')]].map(([label, value]) =>
      <div key={label}><dt>{label}</dt><dd><code>{value}</code></dd></div>)}
      {!!draft?.assets.length && <div><dt>{t('workflowAssets')}</dt><dd>{draft.assets.map(asset =>
        <p key={asset.source}><code>{asset.source} → {asset.mount}</code></p>)}</dd></div>}
    </dl>
    {draft && <fieldset disabled={busy} className="sheet-fields">
      <WorkflowFields draft={draft} busy={busy} onChange={editable ? next => { if (!busy) setDraft({ ...draft, ...next }); } : undefined} />
    </fieldset>}
    {editable && <SheetFooter>
      {error && <FieldError role="alert">{t(error instanceof RequestFailure && error.status === 409 ? 'workflowChanged' : 'workflowInvalid')}</FieldError>}
      {deleting && <p role="alert">{t('workflowDeleteWarning')}</p>}
      <div className="profile-actions">
        <Button variant={deleting ? 'destructive' : 'ghost'} className={deleting ? undefined : 'profile-delete'}
          disabled={busy} onClick={() => deleting ? void persist(true) : setDeleting(true)}>
          <Trash2 aria-hidden="true" />{t('workflowRemove')}
        </Button>
        {deleting ? <Button variant="outline" disabled={busy} onClick={() => setDeleting(false)}>{t('profileEditor.cancel')}</Button>
          : <Button disabled={busy || JSON.stringify(draft) === JSON.stringify(adapter.workflow)}
            onClick={() => void persist(false)}>{t('profileEditor.save')}</Button>}
      </div>
    </SheetFooter>}
    </SheetContent>
  </Sheet>;
}
