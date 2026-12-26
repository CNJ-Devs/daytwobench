import { MAX_TEXT_INPUT_CHARS } from '../../../src/core/input-limits.js';
import { trackLabel } from '../../../src/core/track-identity';
import { defaultHarness } from '../../../src/core/harness-contract';
import { canRetryRun, isActiveStep, isOracleQuestion, pendingQuestions } from '../../../src/core/run-progress.js';
import { armTokens } from '../../../src/core/run-cost.js';
import { canEvaluate } from '../../../src/grader/horizon.js';
import { BranchRun, BranchOrigin } from '@/components/BranchRun';
import { ConfirmRunAction, Storage, Notifications } from '@/components/RunOperations';
import { useI18n } from '@/i18n';
import { useEffect, useMemo, useState } from 'react';
import { ApprovalHistory } from '@/components/ApprovalHistory';
import { Activity, ArrowUpRight, ClipboardCheck, ChevronRight, GitPullRequest, MessageSquareText, Terminal } from 'lucide-react';
import { active, href, navigate, post, runLink, runRevision, runUrl, send, useQuery, useResource } from '@/lib/client';
import { Textarea } from '@/components/ui/textarea';
import { Field, FieldLabel } from '@/components/ui/field';
import { Button } from '@/components/ui/button';
import { Checkbox } from '@/components/ui/checkbox';
import { Badge } from '@/components/ui/badge';
import {
  AlertDialog, AlertDialogAction, AlertDialogCancel, AlertDialogContent, AlertDialogDescription,
  AlertDialogFooter, AlertDialogHeader, AlertDialogTitle, AlertDialogTrigger,
} from '@/components/ui/alert-dialog';
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '@/components/ui/table';
import { ArmIcon, Choice, Disclosure, ErrorNote, Loading, Placeholder, RunPicker, Sha, Status } from '@/components/shared';
import type { PendingQuestion, RunDetail, RunState, StudioEvent } from '@/types';

export function Live({ run, runs, refresh }: { run: RunState; runs: RunState[]; refresh: () => void }) {
  const { t, apiLabel, duration, tokens, num, clock, locale } = useI18n();
  const query = useQuery();
  const task = query.get('task');
  const selectedArm = query.get('arm') ?? '';
  const [events, setEvents] = useState<StudioEvent[]>([]);
  const [actionError, setActionError] = useState<Error>();
  const [busy, setBusy] = useState<'retry' | 'cancel' | 'grade'>();
  const [extra, setExtra] = useState({ runRework: false, runHandoffQa: false });
  const url = runUrl(run.runId);
  const { data, error, refresh: reload } = useResource<RunDetail>(url, {
    revision: runRevision(run), interval: active(run) || busy === 'grade' ? 8000 : 0,
  });
  const state = data?.state ?? run;
  const arms = Object.values(state.arms);
  const armId = Object.hasOwn(state.arms, selectedArm) ? selectedArm : arms[0]?.armId ?? '';
  const activeArm = state.arms[armId];
  const current = activeArm?.tasks.find(item => item.taskId === task);
  const allTasks = arms.flatMap(a => a.tasks);
  const questions = pendingQuestions(state);
  const selectedQuestion = questions.findIndex(q => q.arm.armId === armId && q.taskId === task);
  if (selectedQuestion > 0) questions.unshift(...questions.splice(selectedQuestion, 1));
  const live = active(state);
  useEffect(() => {
    if (live || !data?.canCancel) return;
    // The terminal state can be published just before the worker closes its channel.
    const timer = window.setInterval(reload, 1500);
    return () => window.clearInterval(timer);
  }, [live, data?.canCancel, reload]);
  const complete = arms.length > 0 && arms.every(a => a.status === 'completed');
  const canRetry = !complete && canRetryRun(state);
  const eligible = canEvaluate(state);
  const canGrade = eligible && ['completed', 'failed'].includes(state.status);
  // An interrupted grader must keep its recovery flow even if a previous report exists.
  const interruptedGrade = state.status === 'failed' && complete;
  const regrade = !!state.hasVerdict && eligible && !live && !interruptedGrade;
  const skipped = ([
    ['rework', 'runRework', 'reworkTest'], ['handoffQa', 'runHandoffQa', 'handoffTest'],
  ] as const).filter(([name]) => !state.integrityFailures?.length && state.optionalChecks[name] === 'skipped' &&
    (name !== 'handoffQa' || data?.supportsHandoffQa));
  const [judge, setJudge] = useState('');
  const pinnedJudges = [...new Set([state.profile.owner.model, state.profile.router.model]
    .filter((id): id is string => !!id && id !== state.config.model))];
  const needsJudge = !state.integrityFailures?.length && state.harness !== defaultHarness && data?.supportsHandoffQa && extra.runHandoffQa &&
    (!state.config.judgeModel || state.config.judgeModel === state.config.model);
  const judgeModel = pinnedJudges.includes(judge) ? judge : pinnedJudges[0];
  const selectedTest = skipped.some(([, key]) => extra[key]);
  const gradingOptions = !regrade ? {} : selectedTest ? { ...extra, runHandoffQa: !!data?.supportsHandoffQa && extra.runHandoffQa, ...needsJudge && { judgeModel } } : { preserveHandoffQa: true };
  const latest = useMemo(() => {
    const unique = new Map<number, StudioEvent>();
    for (const event of [...data?.recentEvents ?? [], ...events]) unique.set(event.seq, event);
    return [...unique.values()].filter(e => !task || (e.armId === armId && e.taskId === task))
      .sort((a, b) => b.seq - a.seq).slice(0, 120);
  }, [data, events, armId, task]);
  useEffect(() => {
    if (!live) return;
    const source = new EventSource(url + '/events');
    let timer: number | undefined;
    source.onmessage = ({ data }) => {
      const ev = JSON.parse(data) as StudioEvent;
      setEvents(previous => [...previous.slice(-199), ev]);
      if (ev.type !== 'codex.event') {
        window.clearTimeout(timer);
        timer = window.setTimeout(() => { reload(); refresh(); }, 300);
      }
    };
    return () => { source.close(); window.clearTimeout(timer); };
  }, [url, live, reload, refresh]);

  async function act(action: 'retry' | 'cancel' | 'grade', workflow?: string) {
    setBusy(action); setActionError(undefined);
    try { await post(url + (action === 'cancel' && workflow ? '/arms/' + encodeURIComponent(workflow) : '') + '/' + action,
      action === 'grade' ? gradingOptions : action === 'retry' && workflow ? { armId: workflow } : {}); setEvents([]); refresh(); reload(); }
    catch (e) { setActionError(e as Error); }
    finally { setBusy(undefined); }
  }
  const estimate = data?.estimate;
  const cost = estimate?.totalTokens ?? arms.reduce((sum, arm) => sum + armTokens(arm), 0);
  const openCell = (id: string, key: string) => navigate({ task: key, arm: id }, true);
  const selected = (id: string, key: string) => task === key && armId === id;
  return <div className="page">
    <div className="page-heading">
      <div className="heading-cluster"><h1>{t('overview')}</h1><span aria-live="polite"><Status value={state.status} /></span></div>
      <div className="actions">
        <RunPicker runs={runs} run={run} />
        {(data?.canCancel || canRetry) && <ConfirmRunAction runId={run.runId} action={data?.canCancel ? 'cancel' : 'retry'}
          busy={!!busy && busy !== 'grade'} confirm={act} />}
        {canGrade && <AlertDialog onOpenChange={open => { if (open) { setJudge(''); setExtra({ runRework: false, runHandoffQa: false }); } }}>
          <AlertDialogTrigger asChild><Button variant="outline" disabled={!!busy}>
            <ClipboardCheck aria-hidden="true" />{busy === 'grade' ? t('grading') : t(regrade ? 'regradeRun' : 'gradeRun')}
          </Button></AlertDialogTrigger>
          <AlertDialogContent><AlertDialogHeader>
            <AlertDialogTitle>{t('gradeConfirm')}</AlertDialogTitle>
            <AlertDialogDescription>
              {t(regrade ? skipped.length ? 'snapshotHint' : 'checkSaved' : 'gradeWarning')}
              {state.hasVerdict && ' ' + t('archiveWarning')}
            </AlertDialogDescription>
          </AlertDialogHeader>
          {regrade && skipped.length > 0 && <fieldset className="supplement-options">
            <legend>{t('addSkipped')}</legend>
            {skipped.map(([, key, label]) => <label key={key} htmlFor={key}>
              <Checkbox id={key} checked={extra[key]} onCheckedChange={on => setExtra(prev => ({ ...prev, [key]: !!on }))} />
              {t(label)}
            </label>)}
          </fieldset>}
          {needsJudge && <Field><FieldLabel htmlFor="saved-judge">{t('judgeModel')}</FieldLabel>
            <Choice id="saved-judge" label={t('judgeModel')} value={judgeModel ?? ''}
              options={pinnedJudges.map(id => ({ value: id, label: id }))} onChange={setJudge} />
          </Field>}
          <AlertDialogFooter><AlertDialogCancel>{t('goBack')}</AlertDialogCancel>
            <AlertDialogAction disabled={needsJudge && !judgeModel} onClick={() => void act('grade')}>
              {t(regrade && !selectedTest ? 'offlineGrade' : 'startGrading')}</AlertDialogAction>
          </AlertDialogFooter></AlertDialogContent>
        </AlertDialog>}
        {state.hasVerdict && <Button asChild>
          <a href={href({ tab: 'evidence', ...runLink(run.runId) })}>
            {t('viewResults')}<ArrowUpRight aria-hidden="true" /></a></Button>}
      </div>
    </div>
    {(error || actionError || state.error) && <ErrorNote message={error || actionError || state.error!} retry={error ? reload : undefined} />}
    <div className="run-operations">
      <div><span>{t('evaluationSet')}</span><code>{trackLabel(state)}</code></div>
      <div><span>{t('agentHarness')}</span><code>{[state.harness, state.harnessVersion].filter(Boolean).join(' · ')}</code></div>
      <div>{state.releaseId && <><span>{t('releaseLabel')}</span><code>{state.releaseId}</code></>}<span>{state.isolationMode}</span></div>
      <div>{!live && <><BranchRun key={state.runId} run={state} /><Storage url={url} /></>}<Notifications /></div>
    </div>
    <BranchOrigin run={state} runs={runs} />
    <ApprovalHistory enabled={state.config.autoApproveEscalations} entries={data?.oracleExchanges} />
    {questions.map(({ arm, taskId, pending }) => <ReplyCard key={pending.id}
      url={url + '/arms/' + arm.armId + '/tasks/' + taskId + '/reply'} name={arm.displayName}
      task={taskId} pending={pending} refresh={() => { reload(); refresh(); }} />)}
    <section className="panel matrix">
      <div className="metric-strip live-metrics">
        <div><span>{t('tasksPassed')}</span>
          <strong>{num(allTasks.filter(item => item.status === 'passed').length)} <small>/ {num(allTasks.length)}</small></strong></div>
        <div><span>{t('agentOwnerTokens')}</span><strong title={num(cost)}>{tokens(cost)}</strong></div>
        <div><span>{t('ownerQuestions')}</span><strong>{data ? num(data.oracleExchanges.filter(isOracleQuestion).length) : '—'}</strong></div>
        <div><span>{t('model')}</span><strong className="model-id" translate="no">{state.config.model}</strong></div>
        <div><span>{t('estimatedCost')}</span><strong>{estimate?.estimatedUsd == null ? '—' : new Intl.NumberFormat(locale,
          { style: 'currency', currency: 'USD', maximumFractionDigits: 4 }).format(estimate.estimatedUsd)}</strong>
          {estimate?.partial && estimate.estimatedUsd != null && <span>{t('partialPrice')}</span>}</div>
        <div><span>{t('estimatedTime')}</span><strong>{live && estimate?.etaMs != null ? duration(estimate.etaMs) : '—'}</strong></div>
      </div>
      {estimate?.activity.filter(a => a.warning).map(a => <p key={a.armId} className="silent-warning" role="status">
        {t('silentWarning', { name: a.armId + ' / ' + a.taskId, time: duration(a.silentMs) })}</p>)}
      <div className="panel-heading"><div className="heading-cluster"><Activity aria-hidden="true" /><h2>{t('matrix')}</h2></div>
        <Button asChild variant="outline" size="sm">
          <a href={href({ tab: 'forge', ...runLink(run.runId) })}><GitPullRequest aria-hidden="true" />{t('forge')}</a></Button>
      </div>
      <Table>
        <TableHeader><TableRow><TableHead>{t('workflow')}</TableHead><TableHead>{t('status.onboarding')}</TableHead>
          {arms[0]?.tasks.map(item => <TableHead key={item.taskId} title={item.title}>{item.taskId}</TableHead>)}
        </TableRow></TableHeader>
        <TableBody>{arms.map(a => <TableRow key={a.armId}>
          <TableCell><div className="arm-name"><ArmIcon id={a.armId} /><strong>{a.displayName}</strong>
          {(data?.canCancel && state.status === 'running' && ['running', 'pending', 'onboarding'].includes(a.status) ||
            canRetry && a.status !== 'completed') && <ConfirmRunAction runId={run.runId} armId={a.armId}
            name={a.displayName} action={canRetry ? 'retry' : 'cancel'} busy={!!busy} confirm={act} />}</div></TableCell>
          {[{ ...a.onboarding, taskId: 'onboarding', title: t('status.onboarding') }, ...a.tasks].map(cell =>
            <TableCell key={cell.taskId}><button className="matrix-cell" type="button" title={cell.title}
              aria-pressed={selected(a.armId, cell.taskId)}
              onClick={() => selected(a.armId, cell.taskId) ? navigate({ task: null }, true) : openCell(a.armId, cell.taskId)}>
              <span className="sr-only">{a.displayName} {cell.taskId === 'onboarding' ? apiLabel(cell.taskId) : cell.taskId} </span>
              <Status value={cell.status} />
              <small>{cell.status === 'pending' ? '—' : isActiveStep(cell) && !cell.elapsedMs
                ? t('inProgress') : t('taskCost', { time: duration(cell.elapsedMs), count: tokens(cell.usage.totalTokens) })}</small>
            </button></TableCell>)}
        </TableRow>)}</TableBody>
      </Table>
    </section>
    <div className="split">
      <section className="panel">
        <div className="panel-heading"><div className="heading-cluster"><Terminal aria-hidden="true" /><h2>{t('eventStream')}</h2></div>
          {task && <Button size="sm" variant="ghost" onClick={() => navigate({ task: null }, true)}>{t('showAll')}</Button>}
        </div>
        {task && activeArm && <div className="selection-banner">
          <div className="row"><strong>{activeArm.displayName} / {task === 'onboarding' ? apiLabel(task) : task}</strong>
            {current?.prNumber && <Button size="xs" variant="outline" asChild>
              <a href={href({ tab: 'forge', ...runLink(run.runId), arm: armId, pr: current.prNumber })}>
                {t('prNumber', { number: current.prNumber })}<ChevronRight aria-hidden="true" /></a>
            </Button>}
          </div>
          {current && <><p>{current.title}</p>
            {current.postCommit && <Sha sha={current.postCommit} />}
            {current.lastMessage && <Disclosure title={t('lastMessage')}><pre tabIndex={0} className="output">{current.lastMessage}</pre></Disclosure>}
          </>}
        </div>}
        <div className="event-stream" role="region" tabIndex={0} aria-label={t('recentEvents')}>
          {latest.map(e => <EventRow key={e.seq} event={e} />)}
          {!latest.length && (data ? <Placeholder title={t('noEvents')} detail={t('tryAnotherTask')} /> : <Loading />)}
        </div>
      </section>
      <section className="panel">
        <div className="panel-heading"><div className="heading-cluster"><MessageSquareText aria-hidden="true" />
          <h2>{t('ownerDecisions')}</h2><span className="counter">{num(data?.oracleExchanges.length ?? 0)}</span></div></div>
        <div className="oracle-list" role="region" aria-label={t('ownerDecisions')} tabIndex={0}>
          {data?.oracleExchanges.map(ex => <article key={[ex.timestamp, ex.armId, ex.taskId, ex.channel, ex.turn].join('-')}>
            <div className="row"><strong>{state.arms[ex.armId]?.displayName} · {ex.taskId}</strong><time>{clock(ex.timestamp)}</time></div>
            <p>{ex.question}</p>
            <blockquote>{ex.answer}</blockquote>
            <footer>{ex.citedAdrIds.map(adr => <Badge key={adr} variant="outline">{adr}</Badge>)}
              <code>{ex.channel === 'auto_approve' ? t('autoDecision') :
                ex.decisionClass === 'corrected_decision' ? t('branchOverride') : apiLabel(ex.channel)}</code></footer>
          </article>)}
          {data && !data.oracleExchanges.length && <Placeholder title={t('noQuestions')}
            detail={state.config.oracleEnabled ? t('decisionsHint') : t('oracleDisabled')} />}
        </div>
      </section>
    </div>
  </div>;
}

function ReplyCard({ url, name, task, pending, refresh }: {
  url: string; name: string; task: string; pending: PendingQuestion; refresh: () => void;
}) {
  const { t, apiLabel, date } = useI18n();
  const [answer, setAnswer] = useState('');
  const [status, setStatus] = useState<'ready' | 'busy' | 'sent'>('ready');
  const [failure, setFailure] = useState<Error>();
  const id = 'reply-' + pending.id;
  async function reply() {
    if (!answer.trim() || status !== 'ready') return;
    setStatus('busy');
    setFailure(undefined);
    try {
      await send(url, 'POST', { answer: answer.trim() }, { 'If-Match': `"${pending.id}"` });
      setStatus('sent');
      refresh();
    } catch (error) {
      setFailure(error instanceof Error && error.message ? error : new Error(t('replyFailed')));
      setStatus('ready');
      refresh();
    }
  }
  return <section className="panel reply-card" aria-labelledby={id + '-title'}>
    <div className="panel-heading">
      <div className="heading-cluster"><MessageSquareText aria-hidden="true" />
        <h2 id={id + '-title'}>{t('decisionNeeded')}</h2><strong>{name} · {apiLabel(task)}</strong>
      </div>
      <div className="reply-source"><span>{t(pending.source)}</span><time dateTime={pending.timestamp}>{date(pending.timestamp)}</time></div>
    </div>
    <form onSubmit={event => { event.preventDefault(); void reply(); }}>
      <p id={id + '-question'}>{pending.question}</p>
      <Field>
        <FieldLabel htmlFor={id} className="sr-only">{t('replyTo', { name, task: apiLabel(task) })}</FieldLabel>
        <Textarea id={id} name="answer" autoComplete="off" rows={2} maxLength={MAX_TEXT_INPUT_CHARS} aria-describedby={id + '-question'}
          placeholder={t('reply')} value={answer} onChange={event => setAnswer(event.target.value)} readOnly={status !== 'ready'} />
      </Field>
      <div className="reply-footer">
        <span role="status">{status === 'sent' ? t('replySent') : ''}</span>
        <Button disabled={!answer.trim() || status !== 'ready'} type="submit" size="sm">
          {t(status === 'busy' ? 'sendingReply' : 'sendReply')}<ArrowUpRight aria-hidden="true" />
        </Button>
      </div>
      {failure && <ErrorNote message={failure} />}
    </form>
  </section>;
}

function EventRow({ event: ev }: { event: StudioEvent }) {
  const { apiLabel, clock, statusLabel, locale } = useI18n();
  const field = (value: unknown, key: string): unknown =>
    value && typeof value === 'object' && Object.hasOwn(value, key) ? Reflect.get(value, key) : undefined;
  const text = (key: string, source = ev.payload) => {
    const value = field(source, key);
    return typeof value === 'string' ? value : '';
  };
  const item = field(ev.payload, 'item') ?? null;
  const label = ev.type === 'codex.event' ? text('type', item) || text('type') : ev.type;
  const state = text('status') || text('state');
  const detail = text('text', item) || text('command', item) || text('question') ||
    (state && locale !== 'en' ? statusLabel(state) : state) || apiLabel(text('intent')) || apiLabel(text('phase'));
  return <details className="event-row"><summary>
    <time>{clock(ev.ts)}</time><span>{ev.armId ?? apiLabel('studio')}</span><span>{ev.taskId === 'onboarding' ? apiLabel(ev.taskId) : ev.taskId ?? '—'}</span>
    <span>{apiLabel(label)} {detail && ' · '}{detail}</span></summary>
    <pre tabIndex={0} className="output">{JSON.stringify(ev.payload, null, 2)}</pre>
  </details>;
}
