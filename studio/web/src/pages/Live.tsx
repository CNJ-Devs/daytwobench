import { MAX_TEXT_INPUT_CHARS } from '../../../src/core/input-limits.js';
import { trackLabel } from '../../../src/core/track-identity';
import { defaultHarness } from '../../../src/core/harness-contract';
import { armTokens, tokenLimit } from '../../../src/core/run-cost';
import { Input } from '@/components/ui/input';
import { canPauseArm, canResumeArm, canRetryArm, canRetryRun, requiresFullRetry, isActiveStep, isOracleQuestion, isTerminalRun, pendingQuestions } from '../../../src/core/run-progress.js';
import { useUnsavedChanges } from '@/components/LauncherControls';
import { liveMetrics } from '@/lib/live-metrics';
import { canEvaluate, compromisedArm, lastMerge } from '../../../src/grader/horizon.js';
import { BranchRun, BranchOrigin } from '@/components/BranchRun';
import { ConfirmRunAction, Storage, Notifications } from '@/components/RunOperations';
import { useI18n } from '@/i18n';
import { useEffect, useMemo, useRef, useState } from 'react';
import { LiveComparison } from '@/components/LiveComparison';
import { HandoffNotice } from '@/components/HandoffNotice';
import { ApprovalHistory } from '@/components/ApprovalHistory';
import { Activity, ArrowLeft, Pause, Play, ArrowUpRight, ClipboardCheck, ChevronRight, GitPullRequest, MessageSquareText, Terminal } from 'lucide-react';
import { active, showPage, href, navigate, navigateClick, post, RequestFailure, runLink, runRevision, runUrl, send, useQuery, useResource } from '@/lib/client';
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
import { columnLabels } from '../../../src/grader/metric-model.js';
import type { PendingQuestion, RunDetail, RunState, StudioEvent, VerdictReport } from '@/types';

export function Live({ run, runs, refresh }: { run: RunState; runs: RunState[]; refresh: () => void }) {
  const { t, apiLabel, duration, tokens, num, clock, locale } = useI18n();
  const query = useQuery();
  const task = query.get('task');
  const selectedArm = query.get('arm') ?? '';
  const [events, setEvents] = useState<StudioEvent[]>([]);
  const [actionError, setActionError] = useState<Error>();
  const [busy, setBusy] = useState<'retry' | 'cancel' | 'pause' | 'resume'>();
  const [notificationsBlocked, setNotificationsBlocked] = useState(false);
  const [grading, setGrading] = useState(false);
  const gradePending = useRef(false);
  useUnsavedChanges(grading);
  const [extra, setExtra] = useState({ runRework: false, runHandoffQa: false });
  const url = runUrl(run.runId);
  const { data, error, refresh: reload } = useResource<RunDetail>(url, {
    revision: runRevision(run), interval: !isTerminalRun(run) || grading ? 8000 : 0,
  });
  const state = data?.state ?? run;
  const currentRun = useMemo(() => ({ ...state, meta: run.meta }), [state, run.meta]);
  const arms = Object.values(state.arms);
  const labels = columnLabels(arms);
  const armId = Object.hasOwn(state.arms, selectedArm) ? selectedArm : arms[0]?.armId ?? '';
  const activeArm = state.arms[armId];
  const current = activeArm?.tasks.find(item => item.taskId === task);
  const metrics = useMemo(() => liveMetrics(state, data?.oracleExchanges), [state, data?.oracleExchanges]);
  const passedTasks = metrics.reduce((sum, row) => sum + row.passed, 0);
  const totalTasks = metrics.reduce((sum, row) => sum + row.total, 0);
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
  const fullRetry = canRetry && requiresFullRetry(state);
  const eligible = canEvaluate(state);
  const canGrade = eligible && ['completed', 'failed'].includes(state.status);
  // An interrupted grader must keep its recovery flow even if a previous report exists.
  const interruptedGrade = state.status === 'failed' && complete;
  const regrade = !!state.hasVerdict && eligible && !live && !interruptedGrade;
  const unavailable = state.optionalChecks.handoffQaUnavailable;
  // The detail endpoint carries the retry flag. Only the verdict records each failure.
  const verdict = useResource<VerdictReport>(unavailable && state.hasVerdict && isTerminalRun(state)
    ? url + '/verdict' : undefined, { revision: state.verdictSha256 });
  const qaNotice = unavailable && <HandoffNotice unavailable arms={Object.values(verdict.data?.arms ?? {}).map(arm =>
    ({ ...arm, displayName: labels.get(arm.armId) ?? arm.displayName }))} />;
  const qaTargets = unavailable ? arms.filter(arm => !compromisedArm(state, arm) && lastMerge(arm))
    .map(arm => labels.get(arm.armId)!) : [];
  const skipped = ([
    ['rework', 'runRework', 'reworkTest'], ['handoffQa', 'runHandoffQa', 'handoffTest'],
  ] as const).filter(([name]) => !state.integrityFailures?.length && state.optionalChecks[name] === 'skipped' &&
    (name !== 'handoffQa' || (data?.supportsHandoffQa && (!unavailable || qaTargets.length > 0))));
  const [judge, setJudge] = useState('');
  const native = state.harness === defaultHarness;
  const pinnedJudges = [...new Set([state.config.judgeModel, state.profile.owner.model, state.profile.router.model]
    .filter((id): id is string => !!id && (native || id !== state.config.model) && Object.hasOwn(state.modelPins ?? {}, id)))];
  // Another supplement can finish while this dialog is open.
  const runRework = extra.runRework && skipped.some(([, key]) => key === 'runRework');
  const runHandoffQa = extra.runHandoffQa && skipped.some(([, key]) => key === 'runHandoffQa');
  const needsJudge = regrade && runHandoffQa &&
    (pinnedJudges.length !== 1 || !pinnedJudges.includes(state.config.judgeModel));
  // A frozen router is an available override, never an implicit judge.
  const defaultJudge = [state.config.judgeModel, state.profile.owner.model].find(id => pinnedJudges.includes(id));
  const judgeModel = pinnedJudges.includes(judge) ? judge : defaultJudge;
  const gradeBusy = !!busy || grading || !!data?.canCancel;
  const selectedTest = runRework || runHandoffQa;
  const staleSelection = (extra.runHandoffQa || extra.runRework) && !selectedTest;
  const gradeDisabled = gradeBusy || staleSelection || (needsJudge && !judgeModel) || (runHandoffQa && verdict.loading);
  const gradingOptions = !regrade ? {} : selectedTest ? {
    runRework, runHandoffQa, ...needsJudge && judgeModel !== state.config.judgeModel && { judgeModel },
  } : { preserveHandoffQa: true };
  const recent = useMemo(() => {
    const unique = new Map<number, StudioEvent>();
    for (const event of [...data?.recentEvents ?? [], ...events]) unique.set(event.seq, event);
    return [...unique.values()]
      .sort((a, b) => b.seq - a.seq);
  }, [data, events]);
  const latest = recent.filter(e => !task || (e.armId === armId && e.taskId === task)).slice(0, 120);
  const notices = recent.filter(e => e.type !== 'codex.event').slice(0, 120);
  useEffect(() => {
    if (!live) return;
    const source = new EventSource(url + '/events');
    let timer: number | undefined;
    source.onmessage = ({ data }) => {
      const ev = JSON.parse(data) as StudioEvent;
      setEvents(previous => [...previous.slice(-199), ev]);
      if (ev.type !== 'codex.event' && timer === undefined) {
        timer = window.setTimeout(() => { timer = undefined; reload(); refresh(); }, 300);
      }
    };
    return () => { source.close(); window.clearTimeout(timer); };
  }, [url, live, reload, refresh]);

  async function act(action: 'retry' | 'cancel' | 'grade' | 'pause' | 'resume', workflow?: string, maxTotalTokens?: number) {
    if (action === 'grade') {
      if (gradePending.current || gradeDisabled || !canGrade) return;
      gradePending.current = true;
      setGrading(true);
    } else setBusy(action);
    setActionError(undefined);
    try {
      await post(url + (action === 'cancel' && workflow ? '/arms/' + encodeURIComponent(workflow) : '') + '/' + action,
        action === 'resume' ? { maxTotalTokens } : action === 'grade' ? gradingOptions : action === 'retry' && workflow ? { armId: workflow } :
          action === 'retry' && fullRetry ? { full: true } : {});
      setEvents([]);
    } catch (e) {
      const refreshGrade = action === 'grade' && e instanceof RequestFailure && e.status === 409 &&
        (e.code === 'cancelled' || e.code === 'error.alreadyActive' || e.code === 'grade_changed');
      if (!refreshGrade) { setActionError(e as Error); return; }
    } finally {
      if (action === 'grade') {
        gradePending.current = false;
        setGrading(false);
      } else setBusy(current => current === action ? undefined : current);
    }
    refresh();
    reload();
    window.dispatchEvent(new Event('daytwobench:refresh'));
  }
  const gradeLabel = grading ? t('grading') : t(regrade ? 'regradeRun' : 'gradeRun');
  const estimate = data?.estimate;
  const cost = estimate?.totalTokens ?? metrics.reduce((sum, row) => sum + row.tokens, 0);
  const openCell = (id: string, key: string) => navigate({ task: key, arm: id }, true);
  const selected = (id: string, key: string) => task === key && armId === id;
  const pausable = arms.filter(a => canPauseArm(state, a));
  const pendingPause = pausable.every(a => a.pauseRequested);
  const pauseLabel = t(pendingPause ? 'pausePending' : 'pauseRun');
  const paused = arms.filter(a => a.status === 'paused');
  const canResume = paused.length > 0 && paused.every(a => canResumeArm(state, a.armId));
  const limits = paused.map(a => ({ limit: tokenLimit(state, a) ?? 0, used: armTokens(a), reason: a.pauseReason }));
  const exhausted = limits.some(a => a.reason === 'budget_exceeded' || (a.limit && a.used >= a.limit));
  const minimum = Math.max(0, ...limits.map(a => Math.max(a.limit, a.used))) + 1;
  const [budget, setBudget] = useState('');
  const title = currentRun.meta?.name || run.runId;
  return <div className="page">
    <header className="run-header">
      <div className="detail-top">
        <div className="heading-cluster">
          <Button variant="ghost" size="icon-sm" title={t('backToLauncher')} aria-label={t('backToLauncher')}
            onClick={() => showPage('launcher', { run: null })}><ArrowLeft /></Button>
          <h1 title={title}>{title}</h1>
          <span aria-live="polite"><Status value={state.status} pauseReason={state.pauseReason} /></span>
        </div>
        <div className="live-actions runtools">
          <Notifications onBlocked={setNotificationsBlocked} events={notices} />
          {data?.canCancel && pausable.length > 0 && <Button variant="outline" size="icon-sm"
            disabled={!!busy || pendingPause} aria-label={pauseLabel} title={pauseLabel} onClick={() => void act('pause')}><Pause /></Button>}
          {canResume && (exhausted ? <AlertDialog onOpenChange={() => setBudget('')}>
            <AlertDialogTrigger asChild><Button variant="outline" size="icon-sm" disabled={!!busy}
              aria-label={t('resumeRun')} title={t('resumeRun')}><Play /></Button></AlertDialogTrigger>
            <AlertDialogContent><AlertDialogHeader><AlertDialogTitle>{t('resumeRun')}</AlertDialogTitle>
              <AlertDialogDescription>{t('pause.budget_exceeded')}</AlertDialogDescription></AlertDialogHeader>
              <Field><FieldLabel htmlFor="resume-budget">{t('tokenBudget')} ≥ {num(minimum)}</FieldLabel>
                <Input id="resume-budget" type="number" min={minimum} step={1} value={budget} onChange={e => setBudget(e.target.value)} /></Field>
              <AlertDialogFooter><AlertDialogCancel>{t('goBack')}</AlertDialogCancel>
                <AlertDialogAction disabled={!!busy || !Number.isSafeInteger(Number(budget)) || Number(budget) < minimum}
                  onClick={() => void act('resume', undefined, Number(budget))}>{t('resumeRun')}</AlertDialogAction>
              </AlertDialogFooter>
            </AlertDialogContent>
          </AlertDialog> : <Button variant="outline" size="icon-sm" disabled={!!busy} title={t('resumeRun')}
            aria-label={t('resumeRun')} onClick={() => void act('resume')}><Play /></Button>)}
          {(data?.canCancel || canRetry) && <ConfirmRunAction runId={run.runId} action={data?.canCancel ? 'cancel' : 'retry'}
            full={fullRetry && !data?.canCancel} busy={!!busy || (grading && !data?.canCancel)} confirm={act} />}
          {canGrade && <AlertDialog onOpenChange={open => { if (open) { setJudge(''); setExtra({ runRework: false, runHandoffQa: false }); } }}>
            <AlertDialogTrigger asChild><Button variant="outline" disabled={gradeBusy} title={gradeLabel} aria-label={gradeLabel}>
              <ClipboardCheck aria-hidden="true" />
            </Button></AlertDialogTrigger>
            <AlertDialogContent><AlertDialogHeader>
              <AlertDialogTitle>{t('gradeConfirm')}</AlertDialogTitle>
              <AlertDialogDescription>
                {t(regrade ? skipped.length ? 'snapshotHint' : 'checkSaved' : 'gradeWarning')}
                {state.hasVerdict && ' ' + t('archiveWarning')}
              </AlertDialogDescription>
            </AlertDialogHeader>
            {qaNotice}
            {regrade && skipped.length > 0 && <fieldset className="supplement-options">
              <legend>{t(unavailable ? 'optionalTests' : 'addSkipped')}</legend>
              {skipped.map(([, key, label]) => <label key={key} htmlFor={key}>
                <Checkbox id={key} aria-describedby={key === 'runHandoffQa' && unavailable ? 'qa-scope' : undefined}
                  checked={extra[key]} onCheckedChange={on => setExtra(prev => ({ ...prev, [key]: !!on }))} />
                {t(label)}
              </label>)}
              {unavailable && skipped.some(([, key]) => key === 'runHandoffQa') &&
                <p id="qa-scope">{t('qaRetryScope', { arms: new Intl.ListFormat(locale).format(qaTargets) })}</p>}
            </fieldset>}
            {needsJudge && <Field><FieldLabel htmlFor="saved-judge">{t('judgeModel')}</FieldLabel>
              <Choice id="saved-judge" label={t('judgeModel')} value={judgeModel ?? ''}
                options={pinnedJudges.map(id => ({ value: id, label: id }))} onChange={setJudge} />
            </Field>}
            <AlertDialogFooter><AlertDialogCancel>{t('goBack')}</AlertDialogCancel>
              <AlertDialogAction disabled={gradeDisabled} onClick={() => void act('grade')}>
                {t(regrade && !selectedTest ? 'offlineGrade' : 'startGrading')}</AlertDialogAction>
            </AlertDialogFooter></AlertDialogContent>
          </AlertDialog>}
          {state.hasVerdict && <Button asChild>
            <a title={t('viewResults')} aria-label={t('viewResults')} href={href({ tab: 'evidence', ...runLink(run.runId) })}
              onClick={navigateClick('evidence', runLink(run.runId))}>
              <ArrowUpRight aria-hidden="true" /></a></Button>}
        </div>
      </div>
      <div className="run-operations">
        <RunPicker runs={runs} run={currentRun} filterable />
        <div><span>{t('evaluationSet')}</span><code>{trackLabel(state)}</code></div>
        <div><span>{t('agentHarness')}</span><code>{[state.harness, state.harnessVersion].filter(Boolean).join(' · ')}</code></div>
        <div>{state.releaseId && <><span>{t('releaseLabel')}</span><code>{state.releaseId}</code></>}<span>{state.isolationMode}</span></div>
        {isTerminalRun(state) && <div><BranchRun key={state.runId} run={state} /><Storage url={url} /></div>}
      </div>
    </header>
    {(error || actionError || state.error) && <ErrorNote message={error || actionError || state.error!} retry={error ? reload : undefined} />}
    {notificationsBlocked && <small role="status">{t('notificationsBlocked')}</small>}
    {qaNotice}
    {verdict.error && <ErrorNote message={verdict.error} retry={verdict.refresh} />}
    <BranchOrigin run={state} runs={runs} />
    <ApprovalHistory enabled={state.config.autoApproveEscalations} entries={data?.oracleExchanges} />
    {questions.map(({ arm, taskId, pending }) => <ReplyCard key={pending.id}
      url={url + '/arms/' + arm.armId + '/tasks/' + taskId + '/reply'} name={labels.get(arm.armId)!}
      task={taskId} pending={pending} refresh={() => { reload(); refresh(); }} />)}
    <section className="panel matrix">
      <div className="metric-strip live-metrics">
        <div><span>{t('tasksPassed')}</span>
          <strong>{num(passedTasks)} <small>/ {num(totalTasks)}</small></strong></div>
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
      <LiveComparison run={state} rows={metrics} labels={labels} activity={live ? estimate?.activity : undefined} />
      <div className="panel-heading"><div className="heading-cluster"><Activity aria-hidden="true" /><h2>{t('matrix')}</h2></div>
        <Button asChild variant="outline" size="sm">
          <a href={href({ tab: 'forge', ...runLink(run.runId) })}
            onClick={navigateClick('forge', runLink(run.runId))}><GitPullRequest aria-hidden="true" />{t('forge')}</a></Button>
      </div>
      <Table>
        <TableHeader><TableRow><TableHead>{t('workflow')}</TableHead><TableHead>{t('status.onboarding')}</TableHead>
          {arms[0]?.tasks.map(item => <TableHead key={item.taskId} title={item.title}>{item.taskId}</TableHead>)}
        </TableRow></TableHeader>
        <TableBody>{arms.map(a => <TableRow key={a.armId}>
          <TableCell><div className="arm-name"><ArmIcon id={a.armId} /><strong>{labels.get(a.armId)!}</strong>
          {(data?.canCancel && state.status === 'running' && ['running', 'pending', 'onboarding'].includes(a.status) ||
            canRetry && canRetryArm(state, a.armId)) && <ConfirmRunAction runId={run.runId} armId={a.armId}
            name={labels.get(a.armId)!} action={canRetry ? 'retry' : 'cancel'} busy={!!busy || grading} confirm={act} />}</div></TableCell>
          {[{ ...a.onboarding, taskId: 'onboarding', title: t('status.onboarding') }, ...a.tasks].map(cell =>
            <TableCell key={cell.taskId}><button className="matrix-cell" type="button" title={cell.title}
              aria-pressed={selected(a.armId, cell.taskId)}
              onClick={() => selected(a.armId, cell.taskId) ? navigate({ task: null }, true) : openCell(a.armId, cell.taskId)}>
              <span className="sr-only">{labels.get(a.armId)!} {cell.taskId === 'onboarding' ? apiLabel(cell.taskId) : cell.taskId} </span>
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
          <div className="row"><strong>{labels.get(activeArm.armId)} / {task === 'onboarding' ? apiLabel(task) : task}</strong>
            {current?.prNumber && <Button size="xs" variant="outline" asChild>
              <a href={href({ tab: 'forge', ...runLink(run.runId), arm: armId, pr: current.prNumber, from: 'run' })}
                onClick={navigateClick('forge', { ...runLink(run.runId), arm: armId, pr: current.prNumber, from: 'run' })}>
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
            <div className="row"><strong>{labels.get(ex.armId)} · {ex.taskId}</strong><time>{clock(ex.timestamp)}</time></div>
            <p>{ex.question}</p>
            <blockquote>{ex.answer}</blockquote>
            <footer>{ex.citedAdrIds.map(adr => <Badge key={adr} variant="outline">{adr}</Badge>)}
              <code>{ex.channel === 'auto_approve' ? t('autoDecision') :
                ex.decisionClass === 'corrected_decision' ? t('branchOverride') :
                  apiLabel(ex.requestChannel ?? ex.channel)}</code></footer>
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
      <div className="reply-source">{pending.phase === 'rework' && <Badge>{t('reworkTest')}</Badge>}<span>{t(pending.source)}</span><time dateTime={pending.timestamp}>{date(pending.timestamp)}</time></div>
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
  const { apiLabel, clock, statusLabel, t } = useI18n();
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
    (state && statusLabel(state, text('pauseReason'))) || apiLabel(text('intent')) || apiLabel(text('phase'));
  return <details className="event-row"><summary>
    <time>{clock(ev.ts)}</time><span>{ev.armId ?? apiLabel('studio')}</span><span>{ev.taskId === 'onboarding' ? apiLabel(ev.taskId) : ev.taskId ?? '—'}</span>
    <span>{text('phase') === 'rework' && <Badge>{t('reworkTest')}</Badge>} {apiLabel(label)} {detail && ' · '}{detail}</span></summary>
    <pre tabIndex={0} className="output">{JSON.stringify(ev.payload, null, 2)}</pre>
  </details>;
}
