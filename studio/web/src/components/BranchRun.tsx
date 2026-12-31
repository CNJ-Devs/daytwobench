import { MAX_TEXT_INPUT_CHARS } from '../../../src/core/input-limits.js';
import { useState } from 'react';
import { GitBranch, GitCompareArrows } from 'lucide-react';
import { useI18n } from '@/i18n';
import { isTerminalRun } from '../../../src/core/run-progress';
import { href, navigateClick, post, runLink, runRevision, runUrl, showPage, useAction, useQuery, useResource } from '@/lib/client';
import { columnLabels } from '../../../src/grader/metric-model.js';
import type { RunState, RunDetail, ArmRunState } from '@/types';
import { Choice, ErrorNote, Loading } from './shared';
import { Button } from './ui/button';
import { Textarea } from './ui/textarea';
import { Sheet, SheetContent, SheetDescription, SheetHeader, SheetTitle, SheetTrigger } from './ui/sheet';

function nodes(arm: ArmRunState) {
  if (!arm.onboarding.checkpointSha256 || arm.onboarding.status !== 'passed') return [];
  const index = arm.tasks.findIndex(t => t.status !== 'passed' || !t.checkpointSha256);
  return arm.tasks.slice(0, index < 0 ? undefined : index + 1);
}

export function BranchRun({ run }: { run: RunState }) {
  if (!isTerminalRun(run)) return null;
  const targets = Object.values(run.arms).map(arm => [arm.armId, arm.onboarding.checkpointSha256,
    nodes(arm).map(t => [t.taskId, t.status, t.preCommit, t.postCommit, t.checkpointSha256])]);
  return <BranchForm key={JSON.stringify([run.runId, runRevision(run), targets])} run={run} />;
}

function BranchForm({ run }: { run: RunState }) {
  const { t } = useI18n();
  const query = useQuery();
  const [open, setOpen] = useState(false);
  const [armId, setArm] = useState('');
  const [task, setTask] = useState('');
  const [answer, setAnswer] = useState('');
  const { busy, error, reset, run: submitBranch } = useAction();
  const detail = useResource<RunDetail>(open ? runUrl(run.runId) : undefined);
  const arms = Object.values(run.arms);
  const labels = columnLabels(arms);
  const first = arms.find(a => nodes(a).length);
  if (!first) return null;
  const current = arms.find(a => a.armId === armId) ?? first;
  const options = nodes(current);
  const fromTaskId = options.find(x => x.taskId === task)?.taskId;
  const prior = detail.data?.branchTargets.find(e => e.armId === current.armId && e.taskId === fromTaskId);
  const pick = (id: string) => { setTask(id); reset(); setAnswer(''); };
  const submit = () => {
    const expectedParentDigest = detail.data?.parentDigest;
    if (!expectedParentDigest || !prior || !fromTaskId || current.armId !== armId) return;
    return submitBranch(async () => {
      const result = await post<RunState>(runUrl(run.runId) + '/branch-resume', {
        armId: current.armId, fromTaskId, expectedParentDigest, expectedQuestionSha256: prior.questionSha256,
        decisionOverride: answer.trim() || undefined,
      });
      setOpen(false);
      window.dispatchEvent(new Event('daytwobench:refresh'));
      showPage('live', runLink(result.runId));
    });
  };
  return <Sheet open={open} onOpenChange={v => {
    if (busy) return;
    if (v) {
      const selected = arms.find(a => a.armId === query.get('arm') && nodes(a).length);
      const arm = selected ?? first;
      const choices = nodes(arm);
      setArm(arm.armId);
      pick(choices.find(t => t.taskId === query.get('task'))?.taskId ?? choices[0].taskId);
    }
    setOpen(v);
  }}>
    <SheetTrigger asChild><Button size="sm" variant="outline"><GitBranch aria-hidden="true" />{t('branchRun')}</Button></SheetTrigger>
    <SheetContent className="settings-sheet branch-sheet">
      <SheetHeader><SheetTitle>{t('branchRun')}</SheetTitle><SheetDescription>{t('branchHint')}</SheetDescription></SheetHeader>
      <div className="sheet-fields">
        <div className="record-stack"><span>{t('workflow')}</span>
          <Choice label={t('workflow')} disabled={busy} value={current.armId}
            options={arms.map(a => {
              const disabled = !nodes(a).length;
              return { value: a.armId, label: labels.get(a.armId)!, disabled, hint: disabled ? t('branchNeedsCheckpoint') : undefined };
            })}
            onChange={id => { setArm(id); pick(nodes(run.arms[id])[0].taskId); }} /></div>
        <div className="record-stack"><span>{t('branchNode')}</span>
          <Choice label={t('branchNode')} disabled={busy} value={fromTaskId ?? ''}
            options={options.map(x => ({ value: x.taskId, label: x.title, code: x.taskId }))} onChange={pick} /></div>
        {detail.error ? <ErrorNote message={detail.error} retry={detail.refresh} /> : !detail.data ? <Loading /> :
          prior && !prior.ticket && <aside className="branch-prior">
            <strong>{t(prior.unanswered ? 'status.awaiting_human' : 'branchPrior')}</strong><p>{prior.question}</p>
            {prior.answer && <blockquote>{prior.answer}</blockquote>}
          </aside>}
        <label className="record-stack">{t('branchOptional')}
          <Textarea aria-label={t('branchOptional')} value={answer} rows={4} onChange={e => setAnswer(e.target.value)} maxLength={MAX_TEXT_INPUT_CHARS} disabled={busy} />
          <small>{t('branchExplain')}</small></label>
        {error && <ErrorNote message={error} />}
        <div className="record-stack"><small>{t('branchCost')}</small>
          <Button type="button" onClick={() => void submit()} disabled={!detail.data?.parentDigest || !prior || !fromTaskId || busy}>
            <GitBranch aria-hidden="true" />{t('branchStart')}</Button></div>
      </div>
    </SheetContent>
  </Sheet>;
}

export function BranchOrigin({ run, runs }: { run: RunState; runs: RunState[] }) {
  const { t } = useI18n();
  const origin = run.branchedFrom;
  if (!origin) return null;
  const parent = runs.find(r => r.runId === origin.runId);
  return <div className="branch-origin">
    <span><GitBranch aria-hidden="true" />{t('branchOrigin')}</span>
    {parent ? <a href={href({ tab: 'live', ...runLink(parent.runId) })}
      onClick={navigateClick('live', runLink(parent.runId))}>{parent.meta?.name || parent.runId}</a> : <code>{origin.runId}</code>}
    <code>{origin.armId} · {origin.fromTaskId}</code>
    {origin.decisionOverrideApplied && <strong>{t('branchApplied')}</strong>}
    {parent?.hasVerdict && run.hasVerdict && <Button variant="outline" size="sm" asChild>
      <a href={href({ tab: 'evidence', ...runLink(run.runId), against: parent.runId, evidence: 'compareRuns' })}
        onClick={navigateClick('evidence', { ...runLink(run.runId), against: parent.runId, evidence: 'compareRuns' })}>
        <GitCompareArrows aria-hidden="true" />{t('branchPair')}</a></Button>}
  </div>;
}
