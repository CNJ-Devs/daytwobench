import { draftIdPattern, slugPattern } from '../../../src/core/patterns.js';
import { useState, type ReactNode } from 'react';
import { CopyPlus, EyeOff, RotateCcw } from 'lucide-react';
import { useI18n } from '@/i18n';
import { post, RequestFailure, useAction } from '@/lib/client';
import { CopyAction, useStudioPort } from './AgentCommands';
import { Button } from './ui/button';
import { Field, FieldDescription, FieldError, FieldLabel } from './ui/field';
import { Input } from './ui/input';
import { Tabs, TabsList, TabsTrigger, TabsContent } from './ui/tabs';


type Category = 'set' | 'workflow' | 'profile' | 'model';
export const isStaleSet = (error: unknown) => error instanceof RequestFailure && error.code === 'set_changed';
export const isCatalogConflict = (error: unknown) => error instanceof RequestFailure && error.code
  ? error.code === 'importConflict' : error instanceof Error && /already|reserved/.test(error.message);
export type Hidden = Partial<Record<Category, string[]>>;
export const useReason = () => useI18n().reason;

export function CatalogActions({ kind, id, finish, hideOnly }: {
  kind: Category; id: string; finish: (newId?: string) => void; hideOnly?: boolean;
}) {
  const { t } = useI18n();
  const [editing, edit] = useState(false);
  const [newId, setId] = useState(id.slice(0, 59) + '-copy');
  const { busy, error, run } = useAction();
  const valid = (kind === 'workflow' ? slugPattern : draftIdPattern).test(newId);
  const invalidWorkflow = kind === 'workflow' && !valid;
  const change = (clone: boolean) => run(async () => {
    await post('/api/catalog/' + (clone ? 'clone' : 'hide'), { kind, id, newId: clone ? newId : undefined });
    finish(clone ? newId : undefined);
  });
  return <div className="catalog-actions">
    {editing ? <Field>
      <FieldLabel htmlFor="new-copy-id">{t('copyId')}</FieldLabel>
      <Input id="new-copy-id" disabled={busy} value={newId} maxLength={64} autoComplete="off" spellCheck={false}
        aria-invalid={invalidWorkflow} aria-describedby={invalidWorkflow ? 'copy-id-error' : undefined} onChange={e => setId(e.target.value)} />
      {invalidWorkflow && <FieldError id="copy-id-error">{t('workflowIdHint')}</FieldError>}
      <div className="actions">
        <Button size="sm" disabled={busy || !valid}
          onClick={() => void change(true)}>{t('saveCustom')}</Button>
        <Button variant="ghost" size="sm" disabled={busy} onClick={() => edit(false)}>{t('profileEditor.cancel')}</Button>
      </div>
    </Field> : <div className="actions">
      {!hideOnly && <Button variant="outline" size="sm" disabled={busy} onClick={() => edit(true)}>
        <CopyPlus aria-hidden="true" />{t('catalogClone')}</Button>}
      <Button variant="ghost" size="sm" disabled={busy} onClick={() => void change(false)}>
        <EyeOff aria-hidden="true" />{t('hideLocally')}</Button>
    </div>}
    {error && <FieldError role="alert">{t('catalogFailed')}</FieldError>}
  </div>;
}

export function RestoreCatalog({ hidden, refresh }: { hidden?: Hidden; refresh: () => void }) {
  const { t } = useI18n();
  const { busy, error, run } = useAction();
  const count = Object.values(hidden ?? {}).flat().length;
  if (!count) return null;
  return <div className="actions">
    <Button variant="ghost" size="sm" disabled={busy} onClick={() => void run(async () => {
      await post('/api/catalog/restore'); refresh();
    })}><RotateCcw aria-hidden="true" />{t('restoreCatalog', { count })}</Button>
    {error && <FieldError role="alert">{t('catalogFailed')}</FieldError>}
  </div>;
}

const editorTitle = {
  set: 'evaluationSet', workflow: 'addWorkflow', model: 'modelAdd', harness: 'harnessAdd', profile: 'addProfile',
} as const;
export function AuthorModes({ kind, disabled, children, importer, agent, initial = 'import', mode, onMode }: {
  kind: keyof typeof editorTitle; disabled?: boolean; children?: ReactNode; importer: ReactNode; agent?: ReactNode;
  initial?: 'agent' | 'import' | 'write';
  mode?: string; onMode?: (mode: string) => void;
}) {
  const { t } = useI18n();
  const [local, setLocal] = useState<string>(initial);
  const active = mode ?? local;
  const port = useStudioPort();
  const apply = kind === 'model' || kind === 'harness' ? kind + '-register' : kind + '-create';
  const prompt = t('catalogPrompt', { template: kind + '-template', check: kind + '-check', apply, port });
  return <Tabs className="workflow-author" value={active} onValueChange={onMode ?? setLocal}>
    <TabsList aria-label={t(editorTitle[kind])}>
      <TabsTrigger disabled={disabled} value="agent">{t('agentDraft')}</TabsTrigger>
      <TabsTrigger disabled={disabled} value="write">{t('manualDraft')}</TabsTrigger>
      <TabsTrigger disabled={disabled} value="import">{t('packageTab')}</TabsTrigger>
    </TabsList>
    <TabsContent value="agent">{agent ?? <div className="sheet-fields">
      <FieldDescription>{prompt}</FieldDescription>
      <CopyAction primary text={prompt} label={t('copyPrompt')} />
    </div>}</TabsContent>
    {/* The set editor owns the ticket drafts, including unsaved edits and ordering. */}
    <TabsContent value="write" forceMount={kind === 'set' || undefined} hidden={active !== 'write'}>{children}</TabsContent>
    <TabsContent value="import">{importer}</TabsContent>
  </Tabs>;
}
