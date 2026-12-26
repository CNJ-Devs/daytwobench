import { useState } from 'react';
import { Check, CircleMinus, FileDiff, Grid2X2, MessageSquare, Star, X } from 'lucide-react';
import type { ArmVerdict } from '@/types';
import type { TaskRow, TurnEntry } from '../../../src/core/analysis-model';
import { useI18n } from '@/i18n';
import { runUrl, send, useAction, useResource } from '@/lib/client';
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
  const [kind, setKind] = useState('all');
  const data = useResource<{ entries: TurnEntry[] }>(url + '/turns');
  const entries = data.data?.entries.filter(e => kind === 'all' || e.type === kind);
  return <div className="record-stack">
    <Choice value={kind} label={t('turnType')}
      options={eventFilters.map(value => ({ value, label: value === 'all' ? t('all') : t(`turn_${value}`) }))}
      onChange={setKind} />
    {data.loading ? <Loading /> : data.error ? <ErrorNote message={data.error} /> : entries?.length ? <ol className="turn-timeline">
      {entries.map((e, i) => <li key={i} data-failed={e.passed === false}>
        <strong>{t('turnNumber', { n: e.turn })} · {t(`turn_${e.type}`)}</strong><pre>{e.text}</pre></li>)}
    </ol> : <p>{t('noTaskEvidence')}</p>}
  </div>;
}
function CodeDiff({ url }: { url: string }) {
  const { t } = useI18n();
  const { data, error, loading } = useResource<{ preCommit: string | null; postCommit: string | null; diff: string | null }>(url + '/diff');
  if (error) return <ErrorNote message={error} />;
  if (loading) return <Loading />;
  if (!data?.diff) return <p>{t('noTaskEvidence')}</p>;
  return <div className="record-stack"><code>{data.preCommit?.slice(0, 12)} → {data.postCommit?.slice(0, 12)}</code>
    <pre className="analysis-diff" tabIndex={0} role="region" aria-label={t('codeDiff')}>{data.diff.split('\n').map((line, i) =>
      <span key={i} data-change={line[0]}>{line + '\n'}</span>)}</pre></div>;
}

function Detail({ runId, cell, focus, arms, update, open, disabled, savedNote, show }: {
  show: Visible;
  runId: string; cell?: Cell; focus: Focus; arms: ArmVerdict[]; open: (f: Focus) => void;
  update: (patch: Partial<Cell>) => Promise<void>; disabled: boolean; savedNote?: string;
}) {
  const { t } = useI18n();
  const [tab, setTab] = useState<string>(focus.tab ?? 'turns');
  const [draft, setDraft] = useState<string>();
  const note = draft ?? cell?.note ?? '';
  const { taskId, armId } = focus;
  const arm = arms.find(a => a.armId === armId);
  const row = arm && result(arm, taskId);
  const url = runUrl(runId) + '/evidence/' + armId + '/' + taskId;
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
    <ToggleGroup value={tab} type="single" aria-label={t('analysisActions')} onValueChange={v => v && setTab(v)}>
      <ToggleGroupItem value="turns"><MessageSquare />{t('evidenceTurns')}</ToggleGroupItem>
      <ToggleGroupItem value="diff"><FileDiff />{t('codeDiff')}</ToggleGroupItem>
    </ToggleGroup>
    {tab === 'turns' ? <Turns url={url} /> : <CodeDiff url={url} />}
  </div>;
}

export function EvidenceMatrix({ runId, arms, blind, metrics, disabled }: {
  runId: string; arms: ArmVerdict[]; blind: boolean; metrics: string[]; disabled: Set<string>;
}) {
  const { t, num } = useI18n();
  const show = visibleMeasurements(disabled);
  const { causes } = show;
  const choices = filters.filter(k => (!blind || k !== 'matrixStarred') && (show.regressions || k !== 'matrixRegressions'));
  const [selection, setFilter] = useState('all');
  const filter = choices.find(k => k === selection) ?? 'all';
  const signature = (r?: TaskRow) => JSON.stringify([r?.passed, r?.status,
    show.assertions && r?.assertions?.map(a => [a.id, a.passed]),
    show.regressions && r?.observation?.regressions, show.rework && r?.observation?.rework]);
  const [focus, setFocus] = useState<Focus>();
  const [net, setNet] = useState(false);
  const showRate = metrics.includes('firstTryRate');
  const [updated, setUpdated] = useState<Cells>();
  const edit = useAction<{ focus: Focus; note?: string }>();
  const endpoint = runUrl(runId) + '/annotations';
  const annotations = useResource<Cells>(blind ? undefined : endpoint);
  const cells = blind ? {} : updated ?? annotations.data ?? {};
  const ids = [...new Set(arms.flatMap(a => Object.keys(a.delivery.taskResults ?? {})))];
  if (!ids.length) return null;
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
      setUpdated(await send<Cells>(endpoint, 'PUT', { armId, taskId, ...patch }));
      return { focus, note: patch.note };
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
        <ToggleGroup type="single" size="sm" value={filter} aria-label={t('matrixFilter')} onValueChange={v => v && setFilter(v)}>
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
        {showRate && causes && <label className="analysis-control">{t('matrixNet')}<Switch checked={net} onCheckedChange={setNet} aria-label={t('matrixNet')} /></label>}</div>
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
        {edit.error && <ErrorNote message={edit.error} />}
        {focus && <Detail show={show} key={focus.taskId + focus.armId} runId={runId} arms={arms} focus={focus}
          cell={cells[focus.armId + '/' + focus.taskId]} disabled={!annotations.data || edit.busy} update={update}
          savedNote={edit.data?.focus === focus ? edit.data.note : undefined} open={setFocus} />}
      </SheetContent>
    </Sheet>}
  </>;
}
