import { isTerminalRun } from '../../../src/core/run-progress';
import { disabledMeasurements, epochMeasurements } from '../../../src/grader/metric-model';
import { appliedEffort, reportTrust } from '../../../src/core/provenance-model';
import { trackLabel } from '../../../src/core/track-identity';
import { useEffect, useMemo, useState } from 'react';
import { BranchRun, BranchOrigin } from '@/components/BranchRun';
import { HandoffNotice } from '@/components/HandoffNotice';
import { ApprovalHistory } from '@/components/ApprovalHistory';
import { EvidenceMatrix } from '@/components/EvidenceMatrix';
import { matchesRun } from '@/lib/runs';
import { EditRun, RunAnalysis, RunSearch } from '@/components/RunAnalysis';
import { ProofPanel, TrustBadge } from '@/components/ProofPanel';
import { downloadView, InvalidView, readSelection, ViewToolbar } from '@/components/ReportView';
import { showPlot, viewIndex, viewLabels, viewRequest } from '../../../src/grader/view-model';
import { useI18n } from '@/i18n';
import { SelectedMetrics, ReportBody } from '@/components/MetricTables';
import { reportLocale } from '../../../src/core/locales';
import { LanguagePicker } from '@/components/LanguagePicker';
import { Download, FileText, GitPullRequest, ListChecks, ShieldCheck, TrendingUp } from 'lucide-react';
import { CostChart, HorizonChart, ParetoChart } from '@/components/Charts';
import { ArmIcon, Disclosure, ErrorNote, Loading, Placeholder, RunPicker, Status } from '@/components/shared';
import { Button } from '@/components/ui/button';
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '@/components/ui/table';
import { ToggleGroup, ToggleGroupItem } from '@/components/ui/toggle-group';
import { clearEvidence, clearMatrix, href, navigate, runLink, runRevision, runUrl, showPage, useAction, useQuery, useResource } from '@/lib/client';
import type { ArmVerdict, Rate, RunState, VerdictReport } from '@/types';

function score(n: number | null, total: number | null) {
  return n === null || !total ? '—' : `${n} / ${total}`;
}
function rate(value: Rate) { return score(value.passed, value.total); }

export function Evidence({ runs, loading }: { runs: RunState[]; loading: boolean }) {
  const { t } = useI18n();
  const query = useQuery();
  const [search, setSearch] = useState('');
  const [blindReview, setBlindReview] = useState<{ runId: string; order: string[] }>();
  const view = query.get('evidence');
  const multi = view === 'compareRuns' || view === 'boardTitle';
  const target = query.get('run');
  const run = target ? runs.find(r => r.runId === target) : runs.find(r => r.hasVerdict && isTerminalRun(r)) ?? runs[0];
  useEffect(() => {
    if (query.get('tab') === 'evidence' && !multi && !target && run) navigate({ run: run.runId }, true);
  }, [query, multi, target, run]);
  const blindOrder = !multi && blindReview?.runId === run?.runId ? blindReview?.order : undefined;
  const hidden = !!blindOrder;
  const result = useResource<VerdictReport>(!multi && run?.hasVerdict && isTerminalRun(run) ? runUrl(run.runId) + '/verdict' : undefined,
    { revision: run && runRevision(run) });
  const matchedRuns = runs.filter(r => matchesRun(r, search));
  return <div className="page">
    <div className="page-heading">
      <h1>{t('evidence')}</h1>
      <ToggleGroup type="single" size="sm" aria-label={t('analysisMode')} value={multi ? view : 'singleRun'}
        onValueChange={value => {
          if (!value) return;
          setBlindReview(undefined);
          const single = value === 'singleRun';
          navigate({ ...clearEvidence, evidence: single ? null : value, run: single ? run?.runId : null });
        }}>
        {(['singleRun', 'compareRuns', 'boardTitle'] as const).map(v => <ToggleGroupItem key={v} value={v}>{t(v)}</ToggleGroupItem>)}
      </ToggleGroup>
      {!hidden && !multi && run && <div className="actions">
        <RunPicker runs={matchedRuns} run={run} />
      </div>}
    </div>
    {!hidden && !multi && run && <>
      <div className="analysis-bar"><RunSearch value={search} change={setSearch} />
        {search.trim() && <span role="status" className="counter" aria-label={t('runs')}>{matchedRuns.length} / {runs.length}</span>}
        <div className="actions"><BranchRun key={run.runId} run={run} /><EditRun key={run.runId} runId={run.runId} /></div>
      </div>
      <BranchOrigin run={run} runs={runs} />
    </>}
    {multi ? loading ? <Loading /> : <RunAnalysis key={view} runs={runs} compare={view === 'compareRuns'} /> :
      result.error ? <ErrorNote message={result.error} retry={result.refresh} /> :
      loading || result.loading ? <Loading /> : result.data ?
        <Results key={result.data.verdictSha256 ?? result.data.runId} report={result.data} order={blindOrder}
        setOrder={order => {
          setBlindReview(order ? { runId: result.data!.runId, order } : undefined);
        }} /> :
      <Placeholder title={run ? t('noVerdict') : t('noRuns')}
        detail={run ? t('resultsHint') : t('compareHint')}>
        <Button onClick={() => run ? showPage('live', runLink(run.runId)) : showPage('launcher')}>
          {run ? t('viewLive') : t('openLauncher')}
        </Button>
      </Placeholder>}
  </div>;
}

function Results({ report, order, setOrder }: { report: VerdictReport; order?: string[]; setOrder: (v?: string[]) => void }) {
  const { t, apiLabel, num, date, locale } = useI18n();
  const blind = !!order;
  const [revealed, setRevealed] = useState<string[]>();
  const query = useQuery();
  const index = useMemo(() => viewIndex([report]), [report]);
  const selection = readSelection(index, query);
  const url = runUrl(report.runId);
  const lang = reportLocale(query.get('lang')) ?? locale;
  const { suffix, post } = viewRequest(selection?.spec ?? {});
  const download = useAction();
  const reportUrl = url + '/report/' + lang + suffix;
  const open = query.get('report') === '1';
  const markdown = useResource<string>(open && !blind && selection ? reportUrl : undefined, { post });
  if (!selection) return <InvalidView />;
  const { view, filtered } = selection;
  const narrowed = view.metrics.length < view.totalMetrics;
  const review = order ?? revealed;
  const ordered = review ? [...review.filter(id => view.arms.includes(id)), ...view.arms.filter(id => !review.includes(id))] : view.arms;
  const toggle = () => {
    if (!blind) {
      const ids = [...view.arms];
      for (let i = ids.length - 1; i > 0; --i) {
        const j = Math.floor(Math.random() * (i + 1));
        [ids[i], ids[j]] = [ids[j], ids[i]];
      }
      navigate(clearMatrix, true);
      setOrder(ids);
    } else {
      setRevealed(ordered);
      setOrder();
    }
  };
  const labels = viewLabels(index, view);
  const aliases = new Map(revealed?.map((id, i) => [id, t('proofAlias', { n: i + 1 })]));
  const name = (id: string) => labels.get(id)! + (aliases.has(id) ? ' (' + aliases.get(id) + ')' : '');
  const displayIndex = !blind && revealed ? { ...index, arms: index.arms.map(a =>
    labels.has(a.id) ? { ...a, displayName: name(a.id) } : a) } : index;
  // The shared comparison computes deltas from the first column. Keep its
  // baseline pinned and carry each alias by arm ID even in that column.
  const comparison = !blind && revealed
    ? { ...view, arms: [view.baseline, ...ordered.filter(id => id !== view.baseline)] } : view;
  const arms = ordered.map((id, i) => {
    const a = report.arms[id];
    return !blind ? { ...a, displayName: name(id) } : { ...a, armId: 'entry-' + i, displayName: t('proofAlias', { n: i + 1 }), paradigm: '' };
  });
  const qaFailures = new Map(Object.values(report.arms).flatMap(({ armId, handoffQa }) =>
    handoffQa.unavailable ? [[armId, handoffQa.unavailable] as const] : []));
  const qaNotes = new Map(Array.from(qaFailures, ([id, reason]) => [id + ': ' + reason, id + ' · ' + t(`qa.${reason}`)]));
  const effort = appliedEffort(report.harness, report.provenance.config, report.provenance.httpBridge);
  const disabled = disabledMeasurements(report.disabledMetrics);
  const merged = !disabled.has('mergedPrs'), refs = !disabled.has('commitTrailerCompliance');
  const evidence = !disabled.has('prEvidence'), closures = !disabled.has('verifiedClosures');
  const horizon = showPlot('horizon-survival', view);
  const pareto = showPlot('pareto', view);
  const file = report.runId + (filtered ? '.view' : '');
  const jsonUrl = url + (filtered ? '/view' + suffix : '/verdict');
  function downloadButton(endpoint: string, filename: string, label: string) {
    const text = <><Download aria-hidden="true" />{label}</>;
    return post ? <Button variant="outline" size="sm" disabled={download.busy}
      onClick={() => void download.run(() => downloadView(endpoint, post, filename))}>{text}</Button> :
      <Button asChild variant="outline" size="sm"><a href={endpoint} download={filename}>{text}</a></Button>;
  }
  return <>
    {blind && <ProofPanel report={report} blind toggle={toggle} />}
    <section className="panel results view-report">
      {!blind && <ViewToolbar catalog={index} selection={selection} runs={[report.runId]} mode="singleRun" />}
      <div className="panel-heading">
        <div className="heading-cluster"><ListChecks aria-hidden="true" /><h2>{t('comparison')}</h2>
          {!blind && <TrustBadge level={reportTrust(report)} />}
        </div>
        {!blind && <Button variant="ghost" size="sm" aria-expanded={open} aria-controls={open ? 'view-markdown' : undefined}
          onClick={() => navigate({ report: open ? null : 1, run: report.runId }, true)}><FileText aria-hidden="true" />{t('report')}</Button>}
      </div>
      {!blind && revealed && <p className="proof-line" role="status">{ordered.filter(id => aliases.has(id)).map(name).join(' · ')}</p>}
      {!blind && open && <div id="view-markdown">
        <div className="report-tools">
          <LanguagePicker label={t('reportLanguage')} value={lang} onChange={value => navigate({ lang: value }, true)} />
          <div className="actions">
            {downloadButton(jsonUrl, file + '.json', t(filtered ? 'viewJson' : 'resultsJson'))}
            {downloadButton(reportUrl, file + '.' + lang + '.md', t('markdown'))}
          </div>
        </div>
        {download.error && <ErrorNote message={download.error} />}
        {markdown.error && <ErrorNote message={markdown.error} retry={markdown.refresh} />}
        {markdown.loading ? <Loading /> : markdown.data && <div className="report" lang={lang}><ReportBody text={markdown.data} /></div>}
      </div>}
      {(blind || !open) && <SelectedMetrics index={displayIndex} view={comparison}
        expanded={narrowed} qaFailures={qaFailures} blindOrder={blind ? ordered : undefined} />}
      {!blind && <div className="table-footer"><code>{[trackLabel(report), report.model, effort && apiLabel(effort), report.profileId,
        t(report.isolationMode), report.agentTransport].filter(Boolean).join(' · ')}</code><time>{date(report.generatedAt)}</time>
        {(narrowed || view.arms.length < view.totalArms) && <small>{t('viewFootnote')}</small>}</div>}
    </section>
    <HandoffNotice arms={arms} unavailable={report.optionalChecks.handoffQaUnavailable && !qaFailures.size} />
    {!blind && <ProofPanel report={report} visible={view.arms} blind={false} toggle={toggle} />}
    {!blind && <ApprovalHistory enabled={report.autoApproveEscalations} entries={arms.flatMap(a => a.oracle.exchanges)} />}
    {!narrowed && <>
      <EvidenceMatrix key={String(blind)} arms={arms} blind={blind} report={report} metrics={view.metrics}
        disabled={disabled} />
      <SliceBreakdown arms={arms} blind={blind} disabled={disabled} />
    </>}
    {(horizon || pareto) && <div className="evidence-grid">{horizon && <HorizonChart arms={arms} />}{pareto && <ParetoChart arms={arms} />}</div>}
    <div className="evidence-grid">
      {!narrowed && <CostChart arms={arms} metrics={view.metrics} />}
      <section className="panel audit">
        <div className="panel-heading">
          <div className="heading-cluster"><ShieldCheck aria-hidden="true" /><h2>{t('fairness')}</h2></div>
          <Status value={report.audit.status} />
        </div>
        {!blind && report.audit.checks.map(c => <Disclosure key={c.id}
          title={<><code>{String(c.id).padStart(2, '0')}</code> {c.id === 8 ? t('proofForensics') : apiLabel(c.name)}</>} extra={<Status value={c.status} />}>
          <div className="audit-details">
            {[...c.issues, ...c.notes].map((msg, i) => <p key={i}>{c.id === 6 ? qaNotes.get(msg) ?? msg : msg}</p>)}
            {!c.issues.length && !c.notes.length && <p>{t('noFindings')}</p>}
          </div>
        </Disclosure>)}
      </section>
    </div>
    {!blind && <>
    {!narrowed && (merged || refs || evidence || closures) && arms.some(a => a.forge) && <section className="panel results">
      <div className="panel-heading"><div className="heading-cluster"><GitPullRequest aria-hidden="true" /><h2>{t('integrity')}</h2></div></div>
      <Table><TableHeader><TableRow>
        <TableHead>{t('workflow')}</TableHead>
        {merged && <TableHead>{t('mergedPRs')}</TableHead>}
        {refs && <TableHead>{t('commitRefs')}</TableHead>}
        {evidence && <TableHead>{t('prEvidence')}</TableHead>}
        {closures && <TableHead>{t('closures')}</TableHead>}
        <TableHead>{t('openIssues')}</TableHead><TableHead>{t('board')}</TableHead>
      </TableRow></TableHeader><TableBody>{arms.map(a => a.forge && <TableRow key={a.armId}>
        <TableCell><ArmName arm={a} /></TableCell>
        {merged && <TableCell>{score(a.forge.mergedPrs, a.forge.prCount)}</TableCell>}
        {refs && <TableCell>{rate(a.forge.refs)}</TableCell>}
        {evidence && <TableCell>{rate(a.forge.evidence)}</TableCell>}
        {closures && <TableCell>{rate(a.forge.autoClosed)}</TableCell>}
        <TableCell>{num(a.forge.openIssueCount)}</TableCell>
        <TableCell><Button asChild variant="link" size="sm"><a aria-label={t('inspectBoard', { name: a.displayName })}
          href={href({ tab: 'forge', ...runLink(report.runId), arm: a.armId })}>{t('inspect')}</a></Button></TableCell>
      </TableRow>)}</TableBody></Table>
    </section>}
    {(!narrowed || view.metrics.includes('handoffQaRate')) && arms.some(a => a.handoffQa.scores.length > 0) && <section className="panel">
      <Disclosure title={t('blindQA')}>
        {arms.filter(a => a.handoffQa.scores.length).map(a => <div key={a.armId} className="qa-group"><ArmName arm={a} />
          {a.handoffQa.scores.map(q => <div className="qa-result" key={q.id}>
            <div className="row"><strong>{q.question}</strong><Status value={q.passed ? 'passed' : 'failed'} /></div>
            <p>{q.answer}</p><p>{q.rationale}</p>
            {!!q.validCitations.length && <code>{t('verified')} · {q.validCitations.join(', ')}</code>}
            {!!q.invalidCitations.length && <code className="invalid">{t('invalid')} · {q.invalidCitations.join(', ')}</code>}
          </div>)}
        </div>)}
      </Disclosure>
    </section>}
    </>}
  </>;
}

function ArmName({ arm }: { arm: ArmVerdict }) {
  return <div className="arm-name"><ArmIcon id={arm.armId} /><strong>{arm.displayName}</strong></div>;
}

function EpochTrends({ arms, show }: { arms: ArmVerdict[]; show: ReturnType<typeof epochMeasurements> }) {
  const { t, num, duration } = useI18n();
  const peak = Math.max(1, ...arms.flatMap(arm => arm.epochs?.map(epoch => epoch.means.uncachedTokens ?? 0) ?? []));
  const signed = (n: number) => (n > 0 ? '+' : '') + num(n);
  return <section className="panel results epoch-trends">
    <div className="panel-heading">
      <div className="heading-cluster"><TrendingUp aria-hidden="true" /><h3>{t('epochTrends')}</h3></div>
      <span>{t('meanTotal')}</span>
    </div>
    <Table><TableHeader><TableRow>
      <TableHead>{t('workflow')}</TableHead><TableHead>{t('epoch')}</TableHead>
      {show.firstTry && <TableHead>{t('firstTry')}</TableHead>}
      {show.uncachedTokens && <TableHead>{t('uncached')}</TableHead>}
      {show.totalTokens && <TableHead>{t('totalUsage')}</TableHead>}
      {show.elapsedMs && <TableHead>{t('elapsedTime')}</TableHead>}
      {show.uncachedTokens && <TableHead>{t('marginalCost')}</TableHead>}
    </TableRow></TableHeader>
    <TableBody>{arms.flatMap(arm => arm.epochs?.map(epoch => {
      const { totals, means, changeRate, delta } = epoch;
      return <TableRow key={arm.armId + '/' + epoch.id}>
        <TableCell><ArmName arm={arm} /></TableCell>
        <TableCell><span className="epoch-name" title={epoch.taskIds.join(', ')}>{epoch.title}</span></TableCell>
        {show.firstTry && <TableCell>{num(100 * epoch.firstTryRate)}% <small>{score(epoch.firstTryPassed, epoch.taskIds.length)}</small></TableCell>}
        {show.uncachedTokens && <TableCell>{num(totals.uncachedTokens)} <small>/ {means.uncachedTokens == null ? '—' : num(means.uncachedTokens)}</small></TableCell>}
        {show.totalTokens && <TableCell>{num(totals.totalTokens)} <small>/ {means.totalTokens == null ? '—' : num(means.totalTokens)}</small></TableCell>}
        {show.elapsedMs && <TableCell>{duration(totals.elapsedMs)} <small>/ {means.elapsedMs == null ? '—' : duration(means.elapsedMs)}</small></TableCell>}
        {show.uncachedTokens && <TableCell>
          <div className="epoch-trend">
            <span className="epoch-track" aria-hidden="true"><i style={{ width: 100 * (means.uncachedTokens ?? 0) / peak + '%' }} /></span>
            {delta.uncachedTokens === null ? <span title={t('noPriorEpoch')}>—</span> :
              <span>{signed(delta.uncachedTokens)} {changeRate.uncachedTokens !== null && <small>({signed(100 * changeRate.uncachedTokens)}%)</small>}</span>}
          </div>
        </TableCell>}
      </TableRow>;
    }) ?? [])}</TableBody></Table>
  </section>;
}

function sliceRows(arm: ArmVerdict, tags?: string[]) {
  const totals = new Map<string, { passed: number; total: number; tokens: number; elapsed: number }>();
  for (const { observation, passed } of Object.values(arm.delivery.taskResults ?? {})) {
    if (!observation || (!tags && typeof observation.expectsOwnerDecision !== 'boolean')) continue;
    // One task can belong to several tags, but only once to each.
    const keys = tags ? new Set(observation.tags) : [observation.expectsOwnerDecision ? 'required' : 'optional'];
    for (const key of keys) {
      const row = totals.get(key) ?? { passed: 0, total: 0, tokens: 0, elapsed: 0 };
      if (passed) row.passed++;
      row.total++;
      row.tokens += observation.uncachedTokens;
      row.elapsed += observation.elapsedMs;
      totals.set(key, row);
    }
  }
  return (tags ?? ['required', 'optional']).flatMap(key => {
    const row = totals.get(key);
    return row ? [{ key, arm, ...row }] : [];
  });
}

function SliceBreakdown({ arms, blind, disabled }: { arms: ArmVerdict[]; blind: boolean; disabled: Set<string> }) {
  const show = epochMeasurements(disabled);
  const first = !disabled.has('firstTryRate'), tokens = !disabled.has('uncachedTokens'), time = !disabled.has('wallClockMs');
  const hasSliceMetric = first || tokens || time;
  const { t, num, duration } = useI18n();
  const all = arms.flatMap(arm => Object.values(arm.delivery.taskResults ?? {}));
  const tags = blind ? [] : [...new Set(all.flatMap(row => row.observation?.tags ?? []))];
  const groups: ('sliceEpoch' | 'sliceOwner' | 'sliceTag')[] = [];
  if (Object.values(show).some(Boolean) && arms.some(arm => arm.epochs?.length)) groups.push('sliceEpoch');
  if (hasSliceMetric && all.some(row => typeof row.observation?.expectsOwnerDecision === 'boolean')) groups.push('sliceOwner');
  if (hasSliceMetric && tags.length) groups.push('sliceTag');
  const [group, setGroup] = useState<string>(groups[0]);
  if (!groups.length) return null;
  const active = groups.find(key => key === group) ?? (groups.includes('sliceOwner') ? 'sliceOwner' : groups[0]);
  const byTag = active === 'sliceTag';
  return <section className="panel slice-summary">
    <div className="panel-heading">
      <div className="heading-cluster"><TrendingUp aria-hidden="true" /><h2>{t('sliceTitle')}</h2></div>
      <ToggleGroup type="single" size="sm" aria-label={t('sliceTitle')} value={active} onValueChange={v => v && setGroup(v)}>
        {groups.map(key => <ToggleGroupItem key={key} value={key}>{t(key)}</ToggleGroupItem>)}
      </ToggleGroup>
    </div>
    {active === 'sliceEpoch' ? <EpochTrends arms={arms} show={show} /> : <Table>
      <TableHeader><TableRow>
        <TableHead>{t('workflow')}</TableHead><TableHead>{t(active)}</TableHead>
        {first && <TableHead>{t('firstTry')}</TableHead>}{tokens && <TableHead>{t('uncached')}</TableHead>}
        {time && <TableHead>{t('elapsedTime')}</TableHead>}
      </TableRow></TableHeader>
      <TableBody>{arms.flatMap(arm => sliceRows(arm, byTag ? tags : undefined)).map(row =>
        <TableRow key={row.arm.armId + '/' + row.key}>
          <TableCell><ArmName arm={row.arm} /></TableCell>
          <TableHead scope="row" className={byTag ? 'whitespace-pre-wrap' : undefined}>{byTag ? row.key : t(row.key === 'required' ? 'sliceExpected' : 'sliceOptional')}</TableHead>
          {first && <TableCell>{row.passed} / {row.total}</TableCell>}
          {tokens && <TableCell>{num(row.tokens)}</TableCell>}{time && <TableCell>{duration(row.elapsed)}</TableCell>}
        </TableRow>)}</TableBody>
    </Table>}
  </section>;
}
