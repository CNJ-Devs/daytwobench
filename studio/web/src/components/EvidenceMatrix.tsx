import { useState } from 'react';
import { Check, CircleMinus, FileDiff, Grid2X2, MessageSquare, Star, X } from 'lucide-react';
import type { ArmVerdict, VerdictReport } from '@/types';
import type { TaskRow, TurnEntry } from '../../../src/core/analysis-model';
import { useI18n } from '@/i18n';
import { navigate, runUrl, send, useAction, useQuery, useResource } from '@/lib/client';
import type { OperatorNotes } from '../../../src/core/operator-notes';
import { ErrorNote, Loading, Choice } from './shared';
import { Button } from './ui/button';
import { Switch } from './ui/switch';
import { Textarea } from './ui/textarea';
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from './ui/table';
import { Sheet, SheetContent, SheetDescription, SheetHeader, SheetTitle } from './ui/sheet';
import { ToggleGroup, ToggleGroupItem } from './ui/toggle-group';

type Cells = ReturnType<OperatorNotes['cells']>;
type Cell = Cells[string];
type Focus = { taskId: string; armId?: string; tab?: 'turns' | 'diff' };
const filters = ['all', 'matrixDifferences', 'matrixFailures', 'matrixRegressions', 'matrixStarred'] as const;
function visibleMeasurements(disabled: Set<string>) {
  return {
    assertions: !disabled.has('assertionPassRate'),
    regressions: !disabled.has('regressionFailures'),
    rework: !disabled.has('reworkFixes') && !disabled.has('reworkRounds'),
    causes: !disabled.has('regressionBisectCulprits'),
  };
}
type Visible = ReturnType<typeof visibleMeasurements>;
const result = (a: ArmVerdict, id: string) => a.delivery.taskResults?.[id];
function Rating({ row, show }: { row?: TaskRow; show: Visible }) {
  const { t } = useI18n();
  if (!row) return <>—</>;
  const absent = row.status === 'not_reached', o = row.observation;
  const Icon = absent ? CircleMinus : row.passed ? Check : X;
  return <span className="cell-rating" data-state={absent ? 'absent' : row.passed ? 'pass' : 'fail'}>
    <span><Icon aria-hidden="true" />{absent ? t('notReachedLabel') : row.passed ? t('status.passed') : t('status.failed')}</span>
    {show.assertions && !!(row.expectedAssertions || row.assertions?.length) &&
      <code>{row.assertions?.filter(v => v.passed).length ?? 0}/{row.expectedAssertions ?? row.assertions.length}</code>}
    {show.regressions && !!o?.regressions.length && <small>{t('matrixRegressions')} · {o.regressions.length}</small>}
    {show.rework && o && o.rework !== 'none' && <small>{t(o.rework === 'fixed' ? 'reworkFixed' : 'reworkFailed')}</small>}
  </span>;
}

const eventFilters = ['all', 'agent', 'command', 'file', 'route', 'decision', 'failure'] as const;
function Turns({ url }: { url: string }) {
  const { t } = useI18n();
  const requested = useQuery().get('turnType');
  const kind = eventFilters.find(value => value === requested) ?? 'all';
  const data = useResource<{ entries: TurnEntry[] }>(url);
  const entries = data.data?.entries.filter(e => kind === 'all' || e.type === kind);
  return <div className="record-stack">
    <Choice value={kind} label={t('turnType')}
      options={eventFilters.map(value => ({ value, label: value === 'all' ? t('all') : t(`turn_${value}`) }))}
      onChange={v => navigate({ turnType: v === 'all' ? null : v }, true)} />
    {data.loading ? <Loading /> : data.error ? <ErrorNote message={data.error} /> : entries?.length ? <ol className="turn-timeline">
      {entries.map((e, i) => <li key={i} data-failed={e.passed === false}>
        <strong>{t('turnNumber', { n: e.turn })} · {t(`turn_${e.type}`)}</strong><pre>{e.text}</pre></li>)}
    </ol> : <p>{t('noTaskEvidence')}</p>}
  </div>;
}
function CodeDiff({ url }: { url: string }) {
  const { t } = useI18n();
  const { data, error, loading } = useResource<{ preCommit: string | null; postCommit: string | null; diff: string | null }>(url);
  if (error) return <ErrorNote message={error} />;
  if (loading) return <Loading />;
  if (!data?.diff) return <p>{t('noTaskEvidence')}</p>;
  return <div className="record-stack"><code>{data.preCommit?.slice(0, 12)} → {data.postCommit?.slice(0, 12)}</code>
    <pre className="analysis-diff" tabIndex={0} role="region" aria-label={t('codeDiff')}>{data.diff.split('\n').map((line, i) =>
      <span key={i} data-change={line[0]}>{line + '\n'}</span>)}</pre></div>;
}

function Detail({ report, cell, focus, arms, update, open, disabled, savedNote, failedNote, show }: {
  show: Visible;
  report: VerdictReport; cell?: Cell; focus: Focus; arms: ArmVerdict[]; open: (f: Focus) => void;
  update: (patch: Partial<Cell>) => Promise<void>; disabled: boolean; savedNote?: string; failedNote?: string;
}) {
  const { t } = useI18n();
  const tab = focus.tab ?? 'turns';
  const [draft, setDraft] = useState<string>();
  const note = draft ?? failedNote ?? cell?.note ?? '';
  const { taskId, armId } = focus;
  const arm = arms.find(a => a.armId === armId);
  const row = arm && result(arm, taskId);
  if (!arm || !row) return <div className="sheet-fields record-stack">
    {arms.map(a => {
      const r = result(a, taskId);
      return <div key={a.armId} className="cross-result">
        <strong>{a.displayName}</strong><Rating show={show} row={r} />
        {r?.assertions?.map(x => <p key={x.id}><code>{x.id}</code> · {x.passed ? t('status.passed') : t('status.failed')} · {x.message}</p>)}
        {r?.error && <p>{r.error}</p>}
        <Button size="sm" disabled={!r} variant="outline" onClick={() => open({ taskId, armId: a.armId })}>{t('evidenceTurns')}</Button>
        <Button size="sm" disabled={!r} variant="outline" onClick={() => open({ taskId, armId: a.armId, tab: 'diff' })}>{t('codeDiff')}</Button>
      </div>;
    })}
  </div>;
  const revision = new URLSearchParams();
  const commit = report.provenance.taskCommits[arm.armId]?.tasks[taskId]?.postCommit;
  if (commit) revision.set('postCommit', commit);
  // A failed attempt can have no commit, even across multiple retries.
  if (report.verdictSha256) revision.set('verdictSha256', report.verdictSha256);
  const url = runUrl(report.runId) + '/evidence/' + arm.armId + '/' + taskId + '/' + tab + (revision.size ? '?' + revision : '');
  const o = row.observation;
  return <div className="sheet-fields record-stack">
    <div className="rating-detail"><Rating show={show} row={row} /><Button size="sm" variant="outline" aria-pressed={!!cell?.starred}
      disabled={disabled} onClick={() => void update({ starred: !cell?.starred })}>
        <Star fill={cell?.starred ? 'currentColor' : 'none'} />{t('starCell')}</Button></div>
    {show.causes && o && <div className="diagnosis">{[...o.causes, ...o.patterns].map(c => <span className="trust-badge" key={c}>{t(`cause_${c}`)}</span>)}</div>}
    {!!row.assertions?.length && <ul className="cell-assertions">{row.assertions.map(x => <li key={x.id}>
      <strong>{x.passed ? t('status.passed') : t('status.failed')}</strong> · <code>{x.id}</code> · {x.message}</li>)}</ul>}
    {row.error && <p>{row.error}</p>}
    {show.regressions && o?.regressions.map(r => <p key={r.taskId + r.assertionId}>{t('matrixRegressions')} · {r.taskId} · <code>{r.assertionId}</code></p>)}
    <div className="record-stack"><label htmlFor="analysis-note">{t('cellNote')}</label>
      <Textarea id="analysis-note" value={note} maxLength={8192} readOnly={disabled} onChange={e => setDraft(e.target.value)} />
      <div className="actions"><Button size="sm" variant="outline" disabled={disabled} onClick={() => void update({ note })}>{t('saveCell')}</Button>
        <span role="status">{savedNote === note ? t('recordSaved') : ''}</span></div>
    </div>
    <ToggleGroup value={tab} type="single" aria-label={t('analysisActions')} onValueChange={v => v && navigate({ detail: v }, true)}>
      <ToggleGroupItem value="turns"><MessageSquare />{t('evidenceTurns')}</ToggleGroupItem>
      <ToggleGroupItem value="diff"><FileDiff />{t('codeDiff')}</ToggleGroupItem>
    </ToggleGroup>
    {tab === 'turns' ? <Turns url={url} /> : <CodeDiff url={url} />}
  </div>;
}

export function EvidenceMatrix({ report, arms, blind, metrics, disabled }: {
  report: VerdictReport; arms: ArmVerdict[]; blind: boolean; metrics: string[]; disabled: Set<string>;
}) {
  const { t, num } = useI18n();
  const show = visibleMeasurements(disabled);
  const { causes } = show;
  const choices = filters.filter(k => (!blind || k !== 'matrixStarred') && (show.regressions || k !== 'matrixRegressions'));
  const query = useQuery();
  const selection = query.get('matrix');
  const filter = choices.find(k => k === selection) ?? 'all';
  const signature = (r?: TaskRow) => JSON.stringify([r?.passed, r?.status,
    show.assertions && r?.assertions?.map(a => [a.id, a.passed]),
    show.regressions && r?.observation?.regressions, show.rework && r?.observation?.rework]);
  const net = query.get('net') === '1';
  const setFocus = (next?: Focus) => navigate({
    cellTask: next?.taskId, cellArm: next?.armId, detail: next?.armId ? next.tab ?? 'turns' : null, turnType: null,
  }, true);
  const showRate = metrics.includes('firstTryRate');
  const [updated, setUpdated] = useState<Cells>();
  const edit = useAction<{ key: string; note?: string } | undefined>();
  // A PUT may finish after the detail sheet has closed or moved to another cell.
  const [failures, setFailures] = useState<Record<string, { error: Error; note?: string }>>({});
  const endpoint = runUrl(report.runId) + '/annotations';
  const annotations = useResource<Cells>(blind ? undefined : endpoint);
  const cells = blind ? {} : updated ?? annotations.data ?? {};
  const ids = [...new Set(arms.flatMap(a => Object.keys(a.delivery.taskResults ?? {})))];
  if (!ids.length) return null;
  const task = query.get('cellTask'), arm = query.get('cellArm');
  const focus: Focus | undefined = !blind && task && ids.includes(task) &&
    (arm === null || arms.some(a => a.armId === arm && result(a, task)))
    ? { taskId: task, armId: arm ?? undefined, tab: query.get('detail') === 'diff' ? 'diff' : 'turns' } : undefined;
  const key = focus?.armId ? focus.armId + '/' + focus.taskId : '';
  const visible = ids.filter(id => {
    const rows = arms.map(a => result(a, id));
    if (filter === 'matrixDifferences') return new Set(rows.map(signature)).size > 1;
    if (filter === 'matrixFailures') return rows.some(r => r && !r.passed);
    if (filter === 'matrixRegressions') return rows.some(r => r?.observation?.regressions.length);
    if (filter === 'matrixStarred') return arms.some(a => cells[a.armId + '/' + id]?.starred);
    return true;
  });
  const update = async (patch: Partial<Cell>) => {
    if (!focus?.armId || !annotations.data) return;
    const { armId, taskId } = focus;
    await edit.run(async () => {
      try {
        setUpdated(await send<Cells>(endpoint, 'PUT', { armId, taskId, ...patch }));
      } catch (error) {
        setFailures(previous => ({ ...previous, [key]: { error: error as Error, note: patch.note ?? previous[key]?.note } }));
        return;
      }
      // Successfully toggling a star does not save a previously rejected note.
      if (failures[key] && (patch.note !== undefined || failures[key].note === undefined)) {
        setFailures(({ [key]: _, ...others }) => others);
      }
      return { key, note: patch.note };
    });
  };
  const title = (id: string) => arms.map(a => result(a, id)?.observation?.title).find(Boolean);
  const selected = arms.find(a => a.armId === focus?.armId);
  const factor = (x?: number | null) => x == null ? '—' : num(x) + '×';
  const columns = ([
    ['horizonSurvived', 'horizonSurvival', (a: ArmVerdict) => (a.horizonSurvived ?? '—') + ' / ' + a.delivery.totalTasks],
    ['tokenMultiplier', 'uncachedFactor', (a: ArmVerdict) => factor(a.evolution?.marginalMaintenanceTax.tokenMultiplier)],
    ['timeMultiplier', 'timeFactor', (a: ArmVerdict) => factor(a.evolution?.marginalMaintenanceTax.timeMultiplier)],
    ['blastRadius', 'blastRadius', (a: ArmVerdict) => {
      const radius = a.evolution?.marginalMaintenanceTax.blastRadius;
      return radius == null ? '—' : num(radius);
    }],
    ['selfReworkChurn', 'selfChurn', (a: ArmVerdict) => {
      const c = a.evolution?.selfReworkChurn;
      return c?.ratio == null ? '—' : num(100 * c.ratio) + '% (' + c.rewritten + '/' + c.earlierAdditions + ')';
    }],
  ] as const).filter(([id]) => metrics.includes(id));
  const analysis = arms.some(a => a.evolution && (columns.length || (!blind && causes && a.evolution.regressionCausality.length)));
  return <>
    <section className="panel task-verdict">
      <div className="panel-heading">
        <div className="heading-cluster"><Grid2X2 aria-hidden="true" /><h2>{t('matrixTitle')}</h2></div>
        <ToggleGroup type="single" size="sm" value={filter} aria-label={t('matrixFilter')} onValueChange={v => v && navigate({ matrix: v === 'all' ? null : v }, true)}>
          {choices.map(k => <ToggleGroupItem value={k} key={k}>{t(k)}</ToggleGroupItem>)}
        </ToggleGroup>
      </div>
      <Table><TableHeader><TableRow><TableHead>{t('taskOutcome')}</TableHead>
        {arms.map(arm => {
          if (!showRate) return <TableHead key={arm.armId}>{arm.displayName}</TableHead>;
          const rows = Object.values(arm.delivery.taskResults ?? {}).filter(r => !causes || !net || !r.observation?.causes.includes('env_or_infra'));
          const n = rows.filter(r => r.passed).length;
          const rate = rows.length ? num(100 * n / rows.length) + '%' : '—';
          return <TableHead key={arm.armId}>{arm.displayName}
            <small>{t(causes && net ? 'netStatus' : 'matrixScore')} · {rate} ({n}/{rows.length})</small></TableHead>;
        })}</TableRow></TableHeader>
        <TableBody>{visible.map(id => <TableRow key={id}>
          <TableHead scope="row"><button type="button" className="matrix-task" disabled={blind} onClick={() => setFocus({ taskId: id })}>
            <code>{id}</code>{!blind && title(id) && <span>{title(id)}</span>}</button></TableHead>
          {arms.map(a => {
            const r = result(a, id), mark = cells[a.armId + '/' + id];
            return <TableCell key={a.armId}><button type="button" className="matrix-cell" disabled={blind || !r}
              onClick={() => setFocus({ taskId: id, armId: a.armId })}>
              <span className="sr-only">{a.displayName} · {id} · </span><Rating show={show} row={r} />
              {mark?.starred && <Star aria-hidden="true" fill="currentColor" />}
              {mark?.note && <MessageSquare aria-hidden="true" />}
            </button></TableCell>;
          })}
        </TableRow>)}</TableBody>
      </Table>
      {!focus && annotations.error && <ErrorNote message={annotations.error} retry={annotations.refresh} />}
      {!visible.length && <p className="proof-line">{t('matrixEmpty')}</p>}
      <div className="table-footer"><span>{!blind && t('matrixLegend')}</span>
        {showRate && causes && <label className="analysis-control">{t('matrixNet')}<Switch checked={net} onCheckedChange={v => navigate({ net: v ? 1 : null }, true)} aria-label={t('matrixNet')} /></label>}</div>
    </section>
    {analysis && <section className="panel evolution">
      <div className="panel-heading"><div className="heading-cluster"><FileDiff aria-hidden="true" /><h2>{t('analysisTitle')}</h2></div>
        <small>{t('maintenanceTax')}</small></div>
      {!!columns.length && <Table><TableHeader><TableRow>
        <TableHead>{t('workflow')}</TableHead>
        {columns.map(([id, label]) => <TableHead key={id}>{t(label)}</TableHead>)}
      </TableRow></TableHeader>
        <TableBody>{arms.map(a => <TableRow key={a.armId}><TableHead scope="row">{a.displayName}</TableHead>
          {columns.map(([id, , cell]) => <TableCell key={id}>{cell(a)}</TableCell>)}
        </TableRow>)}</TableBody></Table>}
      {!blind && causes && arms.flatMap(a => a.evolution?.regressionCausality.map(c => <div className="causal-row" key={a.armId + c.taskId + c.assertionId}>
        <strong>{a.displayName}</strong><code>{c.taskId} · {c.assertionId} → {c.culpritTaskId} · {c.commit.slice(0, 10)}</code>
        {c.crossingEpochs && <span className="trust-badge">{t('acrossEpochs')}</span>}
        <span>{c.files.join(', ')}</span>
        <Button size="sm" variant="outline" onClick={() => setFocus({ taskId: c.culpritTaskId, armId: a.armId, tab: 'diff' })}>{t('viewDiff')}</Button>
        <Button size="sm" variant="outline" onClick={() => setFocus({ taskId: c.culpritTaskId, armId: a.armId })}>{t('evidenceTurns')}</Button>
      </div>) ?? [])}
    </section>}
    {!blind && <Sheet open={!!focus} onOpenChange={open => {
      if (open) return;
      setFocus(undefined);
      if (!edit.busy) edit.reset();
    }}>
      <SheetContent className="settings-sheet evidence-sheet">
        <SheetHeader><SheetTitle>{selected?.displayName ?? t('crossTask')} · {focus?.taskId}</SheetTitle>
          <SheetDescription>{focus && title(focus.taskId) || t('privateNotes')}</SheetDescription>
        </SheetHeader>
        {annotations.error && <ErrorNote message={annotations.error} retry={annotations.refresh} />}
        {failures[key] && <ErrorNote message={failures[key].error} />}
        {focus && <Detail show={show} key={key} report={report} arms={arms} focus={focus}
          cell={cells[key]} disabled={!annotations.data || edit.busy} update={update} failedNote={failures[key]?.note}
          savedNote={edit.data?.key === key ? edit.data.note : undefined} open={setFocus} />}
      </SheetContent>
    </Sheet>}
  </>;
}
