import { CopyAction, useStudioPort } from '@/components/AgentCommands';
import { useEffect, useState } from 'react';
import { CircleAlert, CircleCheck, RefreshCw } from 'lucide-react';
import { Help } from '@/components/LauncherControls';
import { Disclosure } from '@/components/shared';
import { Button } from '@/components/ui/button';
import { Field, FieldDescription, FieldError, FieldLabel } from '@/components/ui/field';
import { Input } from '@/components/ui/input';
import { Spinner } from '@/components/ui/spinner';
import { useI18n } from '@/i18n';
import { post, RequestFailure, send, useResource } from '@/lib/client';
import type { AdapterInfo, RuntimeStatus, SandboxMode, ToolBinding } from '@/types';

type Translate = ReturnType<typeof useI18n>['t'];

function explanation(t: Translate, status: RuntimeStatus) {
  const code = status.reasonCode ?? 'integrity';
  const ids = [...(status.missingTools ?? []), ...(status.failedChecks ?? [])].map(item => item.id);
  return [t(`runtime_${code}`), ids.join(', ')].filter(Boolean).join(' ');
}

export function WorkflowStatus({ adapter }: { adapter: AdapterInfo }) {
  const { t } = useI18n();
  const { ready, reasonCode } = adapter.vendor;
  const label = adapter.incompatibility ? 'toolBlocked' : ready ? 'ready'
    : reasonCode === 'unchecked' ? 'status.pending' : reasonCode === 'failed_checks' ? 'status.failed'
    : reasonCode === 'sandbox_unsupported' || reasonCode === 'docker_tools' ? 'toolBlocked' : 'missing';
  return <div className="workflow-status">
    <span className="ready" data-missing={!ready}><i />{t(label)}</span>
    {!ready && <Help name={adapter.displayName} text={adapter.incompatibility || explanation(t, adapter.vendor)} />}
  </div>;
}

export function WorkflowTools({ adapter, sandbox, refresh }: {
  adapter: AdapterInfo; sandbox: SandboxMode; refresh: () => void;
}) {
  const { t } = useI18n();
  const port = useStudioPort();
  const runtime = adapter.workflow?.runtime;
  const tools = runtime?.tools ?? [];
  const checks = runtime?.readinessChecks ?? [];
  const status = adapter.vendor;
  const bindings = useResource<{ tools: ToolBinding[] }>(tools.length ? '/api/tools' : undefined, {
    revision: JSON.stringify([sandbox, status.ready, status.missingTools]),
  });
  const refreshBindings = bindings.refresh;
  useEffect(() => {
    if (!tools.length) return;
    window.addEventListener('focus', refreshBindings);
    return () => window.removeEventListener('focus', refreshBindings);
  }, [tools.length, refreshBindings]);
  const [fields, setFields] = useState<Record<string, string>>({});
  const [editing, setEditing] = useState<string>();
  const [busy, setBusy] = useState(false);
  const [probesOpen, setProbesOpen] = useState<boolean>();
  const [error, setError] = useState<string>();
  // Missing commands prevent the entire group from running. A process failure
  // means all other runnable checks did finish and may be shown as passed.
  const checked = status.ready || (status.reasonCode === 'failed_checks' &&
    status.failedChecks.every(c => ['timed_out', 'failed', 'offline_unavailable'].includes(c.reason)));
  const unsupported = ['docker_tools', 'sandbox_unsupported'].includes(status.reasonCode ?? '');
  async function check(change?: { id: string; path?: string }) {
    if (busy) return;
    setError(undefined);
    setBusy(true);
    try {
      if (change) {
        const { id, path } = change;
        await send('/api/tools/' + encodeURIComponent(id), path ? 'PUT' : 'DELETE', path ? { path } : {});
        setFields(previous => ({ ...previous, [id]: '' }));
        setEditing(undefined);
      }
      await post('/api/tools/check', { workflowId: adapter.id, sandbox });
    } catch (e) {
      const code = e instanceof RequestFailure ? e.code : undefined;
      const message = !code && e instanceof Error ? e.message : '';
      if (code === 'error.toolInUse' || message.includes('in use by an active run')) setError(t('toolInUse'));
      else if (code === 'tool_unsafe_directory' || message.includes('dedicated tool directory')) setError(t('tool_unsafe_directory'));
      else setError(t('toolUpdateError'));
    } finally {
      bindings.refresh();
      refresh();
      setBusy(false);
    }
  }

  if (!tools.length && status.ready) return null;
  return <section className="sheet-fields workflow-tools" aria-labelledby="tool-heading">
    <div className="tool-heading">
      <h3 id="tool-heading">{t(tools.length ? 'localTools' : 'environment')}</h3>
      {!!tools.length && !unsupported && <Button size="sm" variant="outline" disabled={busy}
        onClick={() => void check()}>{busy ? <Spinner aria-hidden="true" /> : <RefreshCw aria-hidden="true" />}{t('toolCheck')}</Button>}
    </div>
    <div className="tool-result" role="status" data-ready={status.ready}>
      {status.ready ? <CircleCheck aria-hidden="true" /> : <CircleAlert aria-hidden="true" />}
      <span>{busy ? t('toolChecking') : status.ready ? t('ready') : t(`runtime_${status.reasonCode ?? 'integrity'}`)}</span>
    </div>
    {error || bindings.error ? <FieldError role="alert">{error ?? t('toolUpdateError')}</FieldError> : null}
    {!!tools.length && <CopyAction text={t('toolDiagnose', { port, id: adapter.id })} label={t('copyDiagnosis')} />}
    {!!tools.length && <FieldDescription>{t('toolHint')}</FieldDescription>}
    {tools.map(tool => {
      const { id } = tool;
      const binding = bindings.data?.tools.find(b => b.id === id);
      const failure = status.missingTools.find(item => item.id === id);
      const issue = failure?.reason ?? (binding?.bound && !binding.valid ? 'unsafe_directory' : undefined);
      const source = binding?.source === 'binding' ? 'bound' : binding?.source === 'environment' ? 'environment' : 'unbound';
      const requirements = [...new Set([...(tool.requiredFiles ?? []), ...(tool.requiredPaths ?? [])])];
      const value = fields[id] ?? '';
      return <Field key={id} className="tool-entry">
        <div className="tool-heading">
          <code className="tool-id" translate="no">{id}</code>
          {binding && <span className="tool-source" data-bound={binding.bound && binding.valid}>{t(`tool_${source}`)}</span>}
        </div>
        {tool.description && <FieldDescription>{tool.description}</FieldDescription>}
        {!!requirements.length && <div className="tool-requirements">
          {t('toolRequirements')}{requirements.map(file => <code translate="no" key={file}>{file}</code>)}
        </div>}
        {issue && issue !== 'unbound' && <FieldError>{t(`tool_${issue}`)}</FieldError>}
        {binding?.bound && editing !== id ? <div className="tool-form">
          <Button type="button" variant="outline" size="sm" disabled={busy}
            onClick={() => { setEditing(id); setError(undefined); }}>{t('toolReplace')}</Button>
          {binding.source === 'binding' && <Button type="button" variant="ghost" size="sm" disabled={busy}
            onClick={() => void check({ id })}>{t('toolUnbind')}</Button>}
        </div> : <form className="tool-form" onSubmit={event => { event.preventDefault(); if (value.trim()) void check({ id, path: value.trim() }); }}>
          <FieldLabel className="sr-only" htmlFor={'tool-' + id}>{t('toolDir', { id })}</FieldLabel>
          <Input id={'tool-' + id} autoComplete="off" autoCapitalize="none" spellCheck={false}
            autoFocus={editing === id} placeholder={t('pathLabel')} value={value} disabled={busy}
            onChange={event => { setError(undefined); setFields({ ...fields, [id]: event.target.value }); }} />
          <Button type="submit" size="sm" disabled={busy || !value.trim()}>{t('toolBind')}</Button>
          {binding?.bound && <Button type="button" variant="ghost" size="sm" disabled={busy}
            onClick={() => { setFields({ ...fields, [id]: '' }); setEditing(undefined); setError(undefined); }}>{t('profileEditor.cancel')}</Button>}
        </form>}
      </Field>;
    })}
    {!!checks.length && <div className="tool-probes">
      <Disclosure title={t('toolChecks')} open={probesOpen ?? !!status.failedChecks.length} onOpenChange={setProbesOpen}>
        {checks.map(check => {
          const issue = status.failedChecks.find(c => c.id === check.id);
          return <div key={check.id}>
            <code translate="no">{check.id}</code>
            <span>{issue ? t(`tool_${issue.reason}`) : t(checked ? 'ready' : 'tool_not_checked')}</span>
            <code translate="no">{check.tool} / {check.command} {check.args.map(arg => JSON.stringify(arg)).join(' ')}</code>
          </div>;
        })}
      </Disclosure>
    </div>}
  </section>;
}
