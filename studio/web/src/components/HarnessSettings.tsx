import type { SandboxMode } from '../../../src/core/tool-contract';
import { useState } from 'react';
import { ChevronDown, Plus, RefreshCw, SquareTerminal, Trash2 } from 'lucide-react';
import { useI18n } from '@/i18n';
import { post, send, useAction } from '@/lib/client';
import { defaultHarness, harnessTemplate, type HarnessChoice } from '../../../src/core/harness-contract';
import { Choice } from './shared';
import { isCatalogConflict, AuthorModes } from './CatalogActions';
import { JsonSource } from './LauncherControls';
import { Button } from './ui/button';
import { Sheet, SheetContent, SheetHeader, SheetTitle, SheetDescription, SheetTrigger } from './ui/sheet';
import { Field, FieldDescription, FieldError, FieldLabel } from './ui/field';
import { AlertDialog, AlertDialogTrigger, AlertDialogContent, AlertDialogTitle, AlertDialogHeader,
  AlertDialogDescription, AlertDialogCancel, AlertDialogFooter, AlertDialogAction } from './ui/alert-dialog';

const example = JSON.stringify(harnessTemplate, null, 2);
const initial = { add: false, tab: 'agent', text: '', manual: example };
type Props = {
  id: string; catalog: HarnessChoice[]; mode: SandboxMode; pending: boolean; disabled: boolean;
  choose: (id: string) => void; docker: () => void; refresh: () => void;
};

export function HarnessSettings({ id, catalog, mode, pending, disabled, choose, docker, refresh }: Props) {
  const { t } = useI18n();
  const [open, setOpen] = useState(false);
  const [draft, setDraft] = useState(initial);
  const { add, tab, text, manual } = draft;
  const { busy, error, run, reset } = useAction();
  const item = catalog.find(h => h.id === id);
  const display = item?.displayName ?? (id === defaultHarness ? 'Codex CLI' : id);
  const registrationError = isCatalogConflict(error) ? 'importConflict' : 'harnessInvalid';
  function edit(changes: Partial<typeof initial>) {
    setDraft({ ...draft, ...changes });
    reset();
  }
  const json = tab === 'write' ? manual : text;
  const save = () => run(async () => {
    const { harness } = await post<{ harness: { id: string } }>('/api/harnesses', JSON.parse(json));
    refresh();
    choose(harness.id);
    edit(initial);
  });
  const remove = () => run(async () => {
    if (item?.origin !== 'custom') return;
    await send('/api/harnesses/' + encodeURIComponent(item.id), 'DELETE', { expectedDigest: item.digest });
    choose(defaultHarness);
    refresh();
    edit(initial);
  });
  function source(imported: boolean) {
    return <JsonSource id={imported ? 'harness-import' : 'harness-source'} label={t('harnessJson')} rows={13}
      example={example} value={imported ? text : manual} disabled={busy} upload={imported}
      change={value => edit(imported ? { text: value } : { manual: value })}>
      <FieldDescription>{t('harnessJsonHelp')}</FieldDescription>
    </JsonSource>;
  }
  return <Sheet open={open} onOpenChange={next => { if (busy) return; setOpen(next); if (!next) edit(initial); }}>
    <SheetTrigger asChild><Button className="harness-trigger" size="sm" variant="outline"
      aria-label={t('harnessSettings') + ' · ' + display} title={t('harnessSettings')} disabled={disabled}>
      <SquareTerminal aria-hidden="true" /><span translate="no">{display}</span><ChevronDown aria-hidden="true" />
    </Button></SheetTrigger>
    <SheetContent className="settings-sheet harness-sheet">
      <SheetHeader><SheetTitle>{t('agentHarness')}</SheetTitle><SheetDescription>{t('harnessHelp')}</SheetDescription></SheetHeader>
      <div className="sheet-fields">
        <Field>
          <FieldLabel htmlFor="runner-harness">{t('agentHarness')}</FieldLabel>
          <div className="control-strip">
            <Choice id="runner-harness" label={t('agentHarness')} value={id} disabled={busy || pending}
              options={catalog.map(h => ({ value: h.id, label: h.displayName, hint: h.protocol, code: h.id }))}
              onChange={next => { choose(next); edit(initial); }} />
            <Button variant="outline" size="icon" disabled={busy || pending} onClick={refresh}
              aria-label={t('harnessReload')} title={t('harnessReload')}><RefreshCw aria-hidden="true" /></Button>
          </div>
        </Field>
        {item && <>
          <dl className="harness-facts">
            <div><dt>{t('harnessLocal')}</dt><dd>{item.version ?? t(item.detected ? 'harnessDetected' : 'harnessAbsent')}</dd></div>
            <div><dt>{t('harnessImage')}</dt><dd>{item.dockerVersion ?? t(item.dockerReady ? 'harnessReady' : 'harnessUnavailable')}</dd></div>
            <div><dt>{t('harnessProtocol')}</dt><dd>{item.protocol === 'offline' ? t('harnessOffline') : item.protocol}</dd></div>
            <div><dt>SHA-256</dt><dd><code title={item.digest}>{item.digest.slice(0, 16)}</code></dd></div>
          </dl>
          {!item.sandboxes.includes(mode) && <div className="harness-notice" role="status">
            <p>{t('compat_harness_sandbox')}</p>
            <Button size="sm" variant="outline" onClick={docker}>{t('harnessUseDocker')}</Button>
          </div>}
          {mode === 'docker' && !item.dockerReady && <p className="harness-notice" role="status">{t('harnessDockerHint')}</p>}
          {mode === 'seatbelt' && item.sandboxes.includes(mode) && !item.detected &&
            <p className="harness-notice" role="status">{t('compat_harness_unavailable')}</p>}
        </>}
        <div className="actions">
          <Button variant={add ? 'ghost' : 'outline'} size="sm" onClick={() => edit({ ...initial, add: !add })} disabled={busy}
            aria-expanded={add} aria-controls={add ? 'harness-author' : undefined}>
            {!add && <Plus aria-hidden="true" />}{t(add ? 'profileEditor.cancel' : 'harnessAdd')}
          </Button>
          {item?.origin === 'custom' && !add && <AlertDialog key={item.digest}><AlertDialogTrigger asChild>
            <Button variant="ghost" size="sm" disabled={busy}><Trash2 aria-hidden="true" />{t('harnessRemove')}</Button>
          </AlertDialogTrigger><AlertDialogContent>
            <AlertDialogHeader><AlertDialogTitle>{t('harnessRemove')} · {display}</AlertDialogTitle>
              <AlertDialogDescription>{t('harnessKeep')}</AlertDialogDescription></AlertDialogHeader>
            <AlertDialogFooter><AlertDialogCancel>{t('profileEditor.cancel')}</AlertDialogCancel>
              <AlertDialogAction onClick={() => void remove()}>{t('harnessRemove')}</AlertDialogAction></AlertDialogFooter>
          </AlertDialogContent></AlertDialog>}
        </div>
      </div>
      {add && <div id="harness-author">
        <AuthorModes kind="harness" mode={tab} disabled={busy} onMode={tab => edit({ tab })}
          importer={source(true)}>{source(false)}</AuthorModes>
        {tab !== 'agent' && <div className="sheet-fields">
          <Button disabled={busy || !json.trim()} onClick={() => void save()}>{t('harnessRegister')}</Button>
        </div>}
      </div>}
      {error && <FieldError className="sheet-fields" role="alert">{t(add ? registrationError : 'catalogFailed')}</FieldError>}
    </SheetContent>
  </Sheet>;
}
