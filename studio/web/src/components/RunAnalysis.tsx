import { matchesRun } from '@/lib/runs';
import { useLayoutEffect, useRef, useState } from 'react';
import { ChevronLeft, ChevronRight, Cpu, Layers, ListChecks, X, FilePenLine, ListFilter, Medal, Scale } from 'lucide-react';
import { useI18n } from '@/i18n';
import { clearReportView, navigate, runUrl, send, useAction, useQuery, useResource } from '@/lib/client';
import type { RunState } from '@/types';
import type { Aggregate, Pairing } from '../../../src/core/aggregate-model';
import { Choice, ErrorNote, Loading, Placeholder } from './shared';
import { formatTags, parseTags } from './LauncherControls';
import { ExperimentPivot } from './ExperimentPivot';
import { TrustBadge } from './ProofPanel';
import { InvalidView, readSelection, ViewToolbar } from './ReportView';
import { SelectedMetrics } from './MetricTables';
import { comparisonBoard, idList, type ViewIndex } from '../../../src/grader/view-model';
import { Button } from './ui/button';
import { Input } from './ui/input';
import { Textarea } from './ui/textarea';
import { ArmAvatar, CircularCheck, InfoTip } from './AnchorPrimitives';
import { trackLabel } from '../../../src/core/track-identity';
import { Sheet, SheetContent, SheetDescription, SheetHeader, SheetTitle, SheetTrigger } from './ui/sheet';
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from './ui/table';

type Meta = NonNullable<RunState['meta']>;
export function EditRun({ runId }: { runId: string }) {
  const { t } = useI18n();
  const [open, setOpen] = useState(false);
  const [invalidTags, setInvalidTags] = useState(false);
  const endpoint = runUrl(runId) + '/meta';
  const submitted = useRef<{ name: string; notes: string; tags: string } | undefined>(undefined);
  const original = useResource<Meta>(open ? endpoint : undefined);
  const { busy, data: saved, error, run, reset } = useAction<boolean>();
  return <Sheet open={open} onOpenChange={v => { if (!busy) { setOpen(v); submitted.current = undefined; setInvalidTags(false); reset(); } }}>
    <SheetTrigger asChild><Button variant="outline" size="sm"><FilePenLine />{t('runDetails')}</Button></SheetTrigger>
    <SheetContent className="settings-sheet"><SheetHeader><SheetTitle>{t('runDetails')}</SheetTitle>
      <SheetDescription>{t('privateNotes')}</SheetDescription></SheetHeader>
      {original.error ? <ErrorNote message={original.error} retry={original.refresh} /> : !original.data ? <Loading /> :
        <form className="sheet-fields" onChange={reset} onSubmit={event => {
          event.preventDefault();
          const form = new FormData(event.currentTarget);
          const input = String(form.get('tags'));
          const tags = parseTags(input, true).map(tag => tag.trim());
          if (tags.includes('')) { setInvalidTags(true); return; }
          const meta = original.data!;
          const before = submitted.current ?? { ...meta, tags: formatTags(meta.tags) };
          const name = String(form.get('name')), notes = String(form.get('notes')).replace(/\r\n?/g, '\n');
          const patch = {
            ...(name !== before.name.replace(/[\r\n]/g, '') && { name }),
            ...(notes !== before.notes.replace(/\r\n?/g, '\n') && { notes }),
            ...(input !== before.tags && { tags }),
          };
          void run(async () => {
            await send(endpoint, 'PUT', patch);
            submitted.current = { name, notes, tags: input };
            window.dispatchEvent(new Event('daytwobench:refresh'));
            return true;
          });
        }}>
          <label className="record-stack">{t('runName')}<Input name="name" maxLength={160} readOnly={busy} defaultValue={original.data.name} /></label>
          <label className="record-stack">{t('taskTags')}
            <Input name="tags" readOnly={busy} defaultValue={formatTags(original.data.tags)}
              aria-invalid={invalidTags} onChange={() => setInvalidTags(false)} />
            {invalidTags && <small role="alert">{t('blankTag')}</small>}
            <small>{t('tagsHint')}</small></label>
          <label className="record-stack">{t('runNotes')}<Textarea name="notes" maxLength={16384} readOnly={busy} defaultValue={original.data.notes} /></label>
          {error && <ErrorNote message={error} />}
          <div className="actions"><Button disabled={busy}>{t('saveNotes')}</Button><span role="status">{saved ? t('recordSaved') : ''}</span></div>
        </form>}
    </SheetContent>
  </Sheet>;
}

export function RunSearch({ value, change, placeholder }: { placeholder?: string; value: string; change: (v: string) => void }) {
  const { t } = useI18n();
  return <label className="run-search"><ListFilter aria-hidden="true" /><Input type="search" value={value}
    onChange={e => change(e.target.value)} aria-label={t('searchRuns')} placeholder={placeholder ?? t('searchRuns')} /></label>;
}
function PairTable({ pairs }: { pairs: Pairing[] }) {
  const { t, num } = useI18n();
  const pct = (n: number) => num(100 * n) + '%';
  return <section className="panel comparisons">
    <div className="panel-heading"><div className="heading-cluster"><Scale aria-hidden="true" /><h2>{t('pairedTests')}</h2></div></div>
    {!pairs.length ? <p className="proof-line">{t('noSharedTasks')}</p> : <>
      <Table><TableHeader><TableRow><TableHead>{t('comparison')}</TableHead><TableHead>{t('analysisSample')}</TableHead>
        <TableHead>{t('compImproved')}</TableHead><TableHead>{t('compRegressed')}</TableHead>
        <TableHead>Δ</TableHead><TableHead>McNemar p</TableHead><TableHead>{t('confidenceLabel')}</TableHead>
      </TableRow></TableHeader><TableBody>{pairs.map(({ left, right, stats: s }, i) => <TableRow key={i}>
        <TableHead scope="row">{left} → {right}</TableHead><TableCell>{s.n}</TableCell><TableCell>{s.improved}</TableCell>
        <TableCell>{s.regressed}</TableCell><TableCell>{pct(s.delta)}</TableCell>
        <TableCell>{s.p.toPrecision(3)}{!s.significant && <small> n.s.</small>}</TableCell>
        <TableCell>[{s.ci.map(pct).join(', ')}]</TableCell>
      </TableRow>)}</TableBody></Table>
      <div className="table-footer">{t('pairedNote')}</div></>}
  </section>;
}
type Analysis = Aggregate & { viewIndex: ViewIndex };
function Ranking({ board: original, compare }: { board: Analysis; compare: boolean }) {
  const query = useQuery();
  const index = original.viewIndex;
  const selection = readSelection(index, query);
  const { t, num } = useI18n();
  const pct = (n: number | null) => n === null ? '—' : num(100 * n) + '%';
  if (!selection) return <InvalidView />;
  const { view } = selection;
  const board = comparisonBoard(original, view, index);
  const first = view.metrics.includes('firstTryRate');
  const narrowed = view.metrics.length < view.totalMetrics;
  const repeatability = board.rows.some(r => r.passPowerK && r.passed !== null);
  const uncached = view.metrics.includes('uncachedTokens') && board.rows.some(r => r.uncachedTokens !== null);
  return <>
    <section className="panel board-summary results">
      <ViewToolbar catalog={index} selection={selection} mode={compare ? 'compareRuns' : 'boardTitle'} runs={board.runIds} />
      <div className="panel-heading"><div className="heading-cluster"><Medal aria-hidden="true" /><h2>{t(compare ? 'compareRuns' : 'boardTitle')}</h2></div>
      </div>
      <div className="setup-banner" data-matched={board.matched}><strong>{t(board.matched ? 'matchedSetup' : 'mixedSetup')}</strong>
        <TrustBadge level={board.trust} /><span>{t('runs')} · {board.runIds.length}</span></div>
      {first && !narrowed && <Table><TableHeader><TableRow><TableHead>{t('workflow')}</TableHead><TableHead>{t('matrixScore')}</TableHead>
        <TableHead>{t('meanSd')}</TableHead>{repeatability && <TableHead>pass^k</TableHead>}
        {uncached && <TableHead>{t('uncached')}</TableHead>}<TableHead>{t('proofTrust')}</TableHead>
      </TableRow></TableHeader><TableBody>{board.standings.map(r => <TableRow key={r.armId}>
        <TableHead scope="row">{r.displayName}</TableHead><TableCell>{pct(r.rate)} {r.total > 0 && <small>{r.passed}/{r.total}</small>}</TableCell>
        <TableCell>{r.mean === null ? '—' : pct(r.mean) + (r.sd === null ? '' : ' ± ' + pct(r.sd))}</TableCell>
        {repeatability && <TableCell>{r.repeatability.map(v => 'k=' + v.k + ' · ' + pct(v.rate)).join(' / ') || '—'}</TableCell>}
        {uncached && <TableCell>{r.uncachedTokens === null ? '—' : num(r.uncachedTokens)}</TableCell>}
        <TableCell><TrustBadge level={r.trust} /></TableCell>
      </TableRow>)}</TableBody></Table>}
      <SelectedMetrics index={index} view={view} pooled={board.runIds.length > 1} expanded={narrowed} />
      {board.runIds.length > 1 && <p className="proof-line view-note">{t('viewMethod')}</p>}
      {(narrowed || view.arms.length < view.totalArms) && <p className="proof-line view-note">{t('viewFootnote')}</p>}
    </section>
    {first && !compare && <ExperimentPivot board={board} />}
    {first && compare && board.runIds.length === 2 && <section className="panel run-delta">
      <div className="panel-heading"><h2>{t('fromRun')} → {t('toRun')}</h2><code>{board.runIds.map(s => s.slice(-6)).join(' → ')}</code></div>
      {!board.differences.length ? <p className="proof-line">{t('noSharedTasks')}</p> : <Table><TableHeader><TableRow>
        <TableHead>{t('workflow')}</TableHead><TableHead>{t('compImproved')}</TableHead><TableHead>{t('compRegressed')}</TableHead>
      </TableRow></TableHeader><TableBody>{board.differences.map(d => <TableRow key={d.armId}><TableHead scope="row">{d.armId}</TableHead>
        <TableCell className="positive">{d.improvements.map(x => '+ ' + x).join(', ') || '—'}</TableCell>
        <TableCell className="negative">{d.regressions.map(x => '− ' + x).join(', ') || '—'}</TableCell>
      </TableRow>)}</TableBody></Table>}
    </section>}
    {compare && !!board.differences.length &&
      <PairTable pairs={board.differences.map(d => ({
        ...d, left: d.armId + ' · ' + d.left.slice(-6), right: d.right.slice(-6) }))} />}
    {first && board.standings.length > 1 && (!compare || !!board.pairs.length) && <PairTable pairs={board.pairs} />}
  </>;
}

function filterOptions(all: string, values: string[]) {
  return [{ value: '*', label: all }, ...Array.from(new Set(values), label => ({ label, value: '=' + label }))];
}

function useCardScroll(track: string, model: string, query: string, count: number) {
  const rail = useRef<HTMLDivElement>(null);
  const [bounds, setBounds] = useState({ start: true, end: true });
  useLayoutEffect(() => { rail.current!.scrollLeft = 0; }, [track, model, query]);
  useLayoutEffect(() => {
    const el = rail.current!;
    const measure = () => setBounds({ start: el.scrollLeft <= 1, end: el.scrollLeft + el.clientWidth >= el.scrollWidth - 1 });
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(el);
    el.addEventListener('scroll', measure);
    return () => { observer.disconnect(); el.removeEventListener('scroll', measure); };
  }, [count, track, model, query]);
  const step = (direction: number) => {
    const el = rail.current!;
    const [first, second] = el.children;
    if (second) el.scrollBy({ left: direction * (second.getBoundingClientRect().left - first.getBoundingClientRect().left) });
  };
  return { rail, bounds, step };
}

export function RunAnalysis({ runs, compare }: { runs: RunState[]; compare: boolean }) {
  const { t, date, runLabel } = useI18n();
  const choices = runs.filter(r => r.hasVerdict && ['failed', 'completed'].includes(r.status));
  const [query, setQuery] = useState('');
  const params = useQuery();
  const defaults = () => choices.slice(0, compare ? 2 : 1).map(r => r.runId).reverse();
  const [initial, resetSelection] = useState(defaults);
  const byId = (id: string) => choices.find(c => c.runId === id);
  let chosen: string[] = initial;
  let invalid = false;
  try {
    if (params.has('runs')) chosen = idList('runs', params.getAll('runs').join(','));
    else if (params.get('pick') === 'none') chosen = [];
    else if (compare && params.has('against')) chosen = idList('runs', [params.get('against'), params.get('run')]);
    invalid = chosen.some(id => !byId(id));
  } catch { invalid = true; chosen = []; }
  const selection = chosen.filter(id => !!byId(id));
  const setChosen = (list: string[]) => navigate({ ...clearReportView, runs: list.length ? list.join(',') : null,
    run: null, against: null, pick: list.length ? null : 'none' }, true);
  const [track, setTrack] = useState('*');
  const [model, setModel] = useState('*');
  const needle = query.trim().toLocaleLowerCase();
  const matching = choices.filter(r => (track === '*' || track === '=' + trackLabel(r)) &&
    (model === '*' || model === '=' + r.config.model) && (!needle || matchesRun(r, query) ||
      [r.config.model, r.profile?.name, ...r.config.arms, ...Object.values(r.arms).map(a => a.displayName)]
        .some(value => value?.toLocaleLowerCase().includes(needle))));
  const { rail, bounds, step } = useCardScroll(track, model, query, matching.length);
  const ready = !invalid && selection.length >= (compare ? 2 : 1);
  const response = useResource<Analysis>(ready ? '/api/aggregate' : undefined, {
    post: { runs: selection, includeView: true },
    revision: selection.map(id => byId(id)?.verdictSha256).join(','),
  });
  const pair = !invalid && compare && selection.length === 2;
  return <>
    <section className="run-selection" aria-label={t('runSelection')}>
      <div className="report-filter">
        <Choice label={t('track')} icon={Layers} value={track} onChange={setTrack}
          options={filterOptions(t('reportTracks'), choices.map(trackLabel))} />
        <Choice label={t('model')} icon={Cpu} value={model} onChange={setModel}
          options={filterOptions(t('reportModels'), choices.map(r => r.config.model))} />
        <div className="candidate-tools">
          <RunSearch value={query} change={setQuery} placeholder={t('reportSearch')} />
          <Button size="icon" variant="outline" disabled={!matching.length} aria-label={t('boardSelectAll')} title={t('boardSelectAll')}
            onClick={() => setChosen(matching.slice(0, 256).map(r => r.runId).reverse())}><ListChecks /></Button>
          <Button size="icon" variant="outline" onClick={() => setChosen([])} disabled={!selection.length}
            aria-label={t('boardClear')} title={t('boardClear')}><X /></Button>
        </div>
      </div>
      <div className="cards scroller" ref={rail} role="group" aria-label={t('runSelection')}>
        {!matching.length && <small>{t('noMatchingRuns')}</small>}
        {matching.map(r => {
          const checked = selection.includes(r.runId);
          const name = r.meta?.name || trackLabel(r);
          const summary = [r.meta?.name && trackLabel(r), r.config.model, r.profile?.name].filter(Boolean).join(' · ');
          const details = [r.config.cohortId, ...(r.meta?.tags ?? [])].filter(Boolean).join(' · ');
          return <button type="button" key={r.runId} className="select-run" role="checkbox" aria-checked={checked}
            title={[runLabel(r), summary, details].filter(Boolean).join(' · ')} disabled={selection.length >= 256 && !checked}
            onClick={() => setChosen(checked ? selection.filter(id => id !== r.runId) : [...selection, r.runId])}>
            <span className="card-marks" aria-hidden="true"><ArmAvatar id={r.runId} name={name} /><CircularCheck checked={checked} /></span>
            <strong>{name}</strong>
            <small>{summary}</small>
            {details && <small>{details}</small>}
            <small>{date(r.createdAt)} · {r.runId.slice(-6)}</small>
          </button>;
        })}
      </div>
      <div className="selection-meta">
        <div className="selection-count">{t('reportSelected')}<span className="count" aria-live="polite">{selection.length}</span>
          <Button size="icon-sm" variant="outline" aria-label={t('reportPrevious')} disabled={bounds.start} onClick={() => step(-1)}><ChevronLeft /></Button>
          <Button size="icon-sm" variant="outline" aria-label={t('reportNext')} disabled={bounds.end} onClick={() => step(1)}><ChevronRight /></Button>
        </div>
        <div className="aggregation">{t('reportAggregation')}
          <InfoTip label={t('reportAggregation')} text={t('viewMethod')} />
          <span>{t('reportMethod')}</span>
        </div>
      </div>
      {pair && <div className="pair-choice">{selection.map((id, i) => <label key={i} className="record-stack">{t(i ? 'toRun' : 'fromRun')}
        <Choice label={t(i ? 'toRun' : 'fromRun')} value={id}
          options={choices.map(r => ({ label: runLabel(r), value: r.runId }))}
          onChange={next => setChosen(next === selection[1 - i] ? [...selection].reverse() : selection.map((v, k) => i === k ? next : v))} /></label>)}</div>}
    </section>
    {invalid ? <InvalidView runs onReset={() => resetSelection(defaults())} /> : !ready ? <Placeholder title={t(compare ? 'compSelect' : 'boardNoRuns')} /> : response.loading ? <Loading /> :
      response.error ? <ErrorNote message={response.error} retry={response.refresh} /> : response.data && <Ranking board={response.data} compare={compare} />}
  </>;
}
