import { useId, useRef, useState, type KeyboardEvent } from 'react';
import { ChartNoAxesColumn, ChevronDown, Download, FileCode2, FileText, Globe, Image, Layers, RotateCcw, Search, Table2 } from 'lucide-react';
import { CopyAction } from '@/components/AgentCommands';
import { useMetricText } from '@/components/MetricTables';
import { ArmIcon, Choice, ErrorNote, Placeholder } from '@/components/shared';
import { Button } from '@/components/ui/button';
import { Checkbox } from '@/components/ui/checkbox';
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuSeparator, DropdownMenuTrigger } from '@/components/ui/dropdown-menu';
import { Input } from '@/components/ui/input';
import { Popover, PopoverContent, PopoverTrigger } from '@/components/ui/popover';
import { useI18n } from '@/i18n';
import { reportLocale, type Locale } from '../../../src/core/locales';
import { clearReportView, jsonRequest, navigate, request, useAction, useQuery } from '@/lib/client';
import { metricTiers } from '../../../src/grader/metric-model';
import {
  evidenceQuery, isFiltered, queryView, resolveView, viewLabels, viewParams, ViewError,
  type EvidenceMode, type ResolvedView, type ViewCatalog, type ViewSpec,
} from '../../../src/grader/view-model';

type Selection = { spec: ViewSpec; view: ResolvedView; filtered: boolean };
export function readSelection(catalog: ViewCatalog, query: URLSearchParams): Selection | undefined {
  try {
    const spec = queryView(query);
    return { spec, view: resolveView(catalog, spec), filtered: isFiltered(spec) };
  } catch (error) { if (!(error instanceof ViewError)) throw error; }
}

export function InvalidView({ runs = false, onReset }: { runs?: boolean; onReset?: () => void }) {
  const { t } = useI18n();
  return <Placeholder title={t(runs ? 'viewInvalidRuns' : 'viewInvalid')}>
    <Button variant="outline" onClick={() => {
      onReset?.();
      navigate({ ...clearReportView, ...(runs && { runs: null, pick: null, against: null, run: null }) }, true);
    }}>
      <RotateCcw aria-hidden="true" />{t('viewReset')}
    </Button>
  </Placeholder>;
}

type Item = { id: string; label: string };
type Group = { name?: string; items: Item[] };
type Dimension = 'arms' | 'metrics';
function FilterPicker({ dimension, groups, selected, onChange }: {
  dimension: Dimension; groups: Group[]; selected: string[]; onChange: (items: string[]) => void;
}) {
  const { t } = useI18n();
  const [search, find] = useState('');
  const input = useRef<HTMLInputElement>(null);
  const list = useRef<HTMLDivElement>(null);
  const countId = useId(), noticeId = useId();
  const isArms = dimension === 'arms';
  const label = t(isArms ? 'viewArms' : 'viewMetrics'), hint = t(isArms ? 'viewFindArm' : 'viewFindMetric');
  const Icon = isArms ? Layers : ChartNoAxesColumn;
  const all = groups.flatMap(group => group.items.map(item => item.id));
  const chosen = new Set(selected);
  const full = selected.length === all.length;
  const q = search.trim().toLocaleLowerCase();
  const visible = groups.map(group => ({ ...group, items: group.items.filter(item =>
    !q || [item.label, item.id, group.name].some(s => s?.toLocaleLowerCase().includes(q))) })).filter(group => group.items.length);
  const count = t('viewCount', { shown: selected.length, total: all.length });
  function switchItems(ids: string[]) {
    const set = new Set(selected);
    if (ids.every(id => set.has(id))) ids.forEach(id => set.delete(id));
    else ids.forEach(id => set.add(id));
    if (set.size) onChange(all.filter(id => set.has(id)));
  }
  function move(e: KeyboardEvent) {
    if (e.key !== 'ArrowUp' && e.key !== 'ArrowDown') return;
    const nodes = Array.from(list.current?.querySelectorAll<HTMLElement>('[data-option] [role=checkbox]') ?? []);
    const index = nodes.indexOf(document.activeElement as HTMLElement);
    const next = e.key === 'ArrowDown' ? Math.min(index + 1, nodes.length - 1) : index - 1;
    e.preventDefault();
    (nodes[next] ?? input.current)?.focus();
  }
  return <Popover onOpenChange={open => { if (!open) find(''); }}>
    <PopoverTrigger asChild>
      <Button variant="outline" size="sm" className="view-filter" data-filter={dimension} data-active={!full}
        disabled={!all.length} aria-describedby={countId}>
        <Icon aria-hidden="true" />{label}{' '}<span className="view-count">{selected.length}/{all.length}</span>
        <ChevronDown aria-hidden="true" />
      </Button>
    </PopoverTrigger>
    <span id={countId} className="sr-only">{count}</span>
    <PopoverContent className="view-picker" data-dimension={dimension} aria-label={label} align="start"
      collisionPadding={10} sideOffset={6} onKeyDown={move}
      onOpenAutoFocus={event => {
        event.preventDefault();
        input.current?.focus({ preventScroll: true });
      }}>
      <div className="view-search"><Search aria-hidden="true" /><Input ref={input} type="search" aria-label={hint}
        placeholder={hint} autoComplete="off" value={search} onChange={e => find(e.target.value)} /></div>
      <div className="view-options" ref={list}>
        {!visible.length && <p className="view-none" role="status">{t('viewNoMatches')}</p>}
        {visible.map(group => {
          const ids = group.items.map(item => item.id);
          const checked = ids.filter(id => chosen.has(id)).length;
          const locked = checked === selected.length && checked === ids.length;
          return <div key={group.name ?? dimension} className="view-group" role="group" aria-label={group.name ?? label}>
            {group.name && <div className="view-category">
              <label><Checkbox aria-label={group.name} checked={checked === ids.length ? true : checked ? 'indeterminate' : false}
                aria-disabled={locked} onCheckedChange={() => switchItems(ids)} />{group.name}</label>
              <Button variant="ghost" size="xs" aria-label={t('viewOnly') + ' · ' + group.name}
                title={t('viewOnlyName', { name: group.name })}
                onClick={() => onChange(ids)}>{t('viewOnly')}</Button>
            </div>}
            {group.items.map(item => {
              const active = chosen.has(item.id);
              const retained = active && selected.length === 1;
              return <div key={item.id} data-option={item.id} className="view-item">
                <label title={item.id}>
                  <Checkbox checked={active} aria-label={item.label} aria-disabled={retained}
                    aria-describedby={retained ? noticeId : undefined} onCheckedChange={() => switchItems([item.id])} />
                  {isArms && <ArmIcon id={item.id} />}<span>{item.label}</span>
                </label>
                <Button variant="ghost" size="xs" aria-label={t('viewOnly') + ' · ' + item.label} title={t('viewOnlyName', { name: item.label })}
                  onClick={() => onChange([item.id])}>{t('viewOnly')}</Button>
              </div>;
            })}
          </div>;
        })}
      </div>
      <div className="view-option-footer"><span role="status">{count}</span>
        <Button variant="ghost" size="sm" aria-disabled={full} onClick={() => { if (!full) onChange(all); }}>{t('viewAll')}</Button>
      </div>
      <span id={noticeId} className="sr-only">{t('viewRetain')}</span>
    </PopoverContent>
  </Popover>;
}

export async function downloadView(url: string, body: unknown, filename: string) {
  const response = await request(url, jsonRequest('POST', JSON.stringify(body)));
  const anchor = document.createElement('a');
  anchor.href = URL.createObjectURL(await response.blob());
  anchor.download = filename;
  anchor.click();
  window.setTimeout(() => URL.revokeObjectURL(anchor.href), 30000);
}

function ExportActions({ runs, single, selection, lang }: { runs: string[]; single: boolean; selection: Selection; lang: Locale }) {
  const { t } = useI18n();
  const { busy, error, run } = useAction();
  const download = (format: string) => run(async () => {
    // The toolbar always exports the visible metric catalog, even after Select all.
    // A missing view is reserved for callers of the original export API.
    const body = { format, locale: lang, single, runs, view: selection.spec };
    const filename = format === 'site' ? 'index.html' : format === 'assets' ? 'daytwobench-assets.tar.gz' :
      (single ? runs[0] : 'daytwobench') + (selection.filtered ? '.view' : '') + '.' + format;
    await downloadView('/api/export', body, filename);
  });
  const options = [
    ['html', 'HTML', FileCode2], ['md', t('markdown'), FileText], ['json', t('viewJson'), FileCode2],
    ['csv', 'CSV', Table2], ['jsonl', 'JSONL', FileCode2], ['site', t('siteExport'), Globe], ['assets', t('assetsExport'), Image],
  ] as const;
  return <>
    <DropdownMenu modal={false}>
      <DropdownMenuTrigger asChild><Button size="sm" disabled={busy} title={t('viewMenu')}>
        <Download aria-hidden="true" />{t('viewExport')}<ChevronDown aria-hidden="true" />
      </Button></DropdownMenuTrigger>
      <DropdownMenuContent portalContainer={document.getElementById('main')} align="end"
        className="view-download" collisionPadding={10} aria-label={t('viewMenu')}>
        {options.map(([id, label, Icon]) => <div key={id} role="none">
          {id === 'site' && <DropdownMenuSeparator />}
          <DropdownMenuItem onSelect={() => void download(id)}><Icon aria-hidden="true" />{label}</DropdownMenuItem>
        </div>)}
      </DropdownMenuContent>
    </DropdownMenu>
    {error && <ErrorNote message={error} />}
  </>;
}

export function ViewToolbar({ catalog, selection, runs, mode }: {
  catalog: ViewCatalog; selection: Selection; runs: string[]; mode: EvidenceMode;
}) {
  const { t, locale } = useI18n();
  const { name } = useMetricText(catalog.metrics);
  const query = useQuery();
  const { spec, view, filtered } = selection;
  const single = mode === 'singleRun';
  const lang = reportLocale(query.get('lang'));
  const open = query.get('report') === '1';
  const link = location.origin + '/' + evidenceQuery(runs, spec, mode, lang ?? (open ? locale : undefined), open, query);
  const labels = viewLabels(catalog);
  const options = catalog.arms.map(a => ({ id: a.id, label: labels.get(a.id)! }));
  const groups = metricTiers.map(tier => ({ name: t(`tier.${tier}`),
    items: catalog.metrics.filter(m => m.tier === tier).map(m => ({ id: m.id, label: name(m) })) }));
  function update(next: ViewSpec) {
    const ids = next.arms ?? options.map(a => a.id);
    // A removed baseline cannot survive as a hidden comparator.
    if (next.baseline && !ids.includes(next.baseline)) delete next.baseline;
    const normal = resolveView(catalog, next);
    const minimal: ViewSpec = {};
    if (normal.arms.length !== catalog.arms.length) {
      const selected = new Set(normal.arms);
      minimal.arms = catalog.arms.map(a => a.id).filter(id => selected.has(id));
    }
    if (normal.metrics.length !== catalog.metrics.length) minimal.metrics = normal.metrics;
    if (normal.baseline !== resolveView(catalog, minimal).baseline) minimal.baseline = normal.baseline;
    const target = single ? { run: runs[0] } : { runs: runs.join(','), pick: null, against: null, run: null };
    navigate({ ...clearReportView, ...target, ...Object.fromEntries(viewParams(minimal)) }, true);
  }
  return <div className="view-toolbar" role="group" aria-label={t('viewTitle')}>
    <div className="view-controls">
      <FilterPicker dimension="arms" groups={[{ items: options }]} selected={view.arms} onChange={arms => update({ ...spec, arms })} />
      <FilterPicker dimension="metrics" groups={groups} selected={view.metrics} onChange={metrics => update({ ...spec, metrics })} />
      <div className="view-baseline">
        <span>{t('viewBaseline')}</span>
        <Choice label={t('viewBaseline')} value={view.baseline} disabled={view.arms.length < 2}
          options={options.filter(item => view.arms.includes(item.id)).map(a => ({ label: a.label, value: a.id, hint: a.id }))}
          onChange={baseline => update({ ...spec, baseline })} />
      </div>
      {filtered && <Button variant="ghost" size="icon-sm" aria-label={t('viewReset')} title={t('viewReset')}
        onClick={() => update({})}><RotateCcw aria-hidden="true" /></Button>}
    </div>
    <div className="view-actions">
      <CopyAction text={link} label={t('viewCopy')} />
      <ExportActions runs={runs} single={single} selection={selection} lang={lang ?? locale} />
    </div>
  </div>;
}
