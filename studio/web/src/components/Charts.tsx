import { uncachedTokens } from '../../../src/core/run-cost';
import { useI18n } from '@/i18n';
import { useLayoutEffect, useRef, useState } from 'react';
import { ChartNoAxesColumn } from 'lucide-react';
import { ToggleGroup, ToggleGroupItem } from '@/components/ui/toggle-group';
import type { ArmVerdict } from '@/types';

type Metric = 'tokens' | 'time' | 'docs';
const chartMetrics: Metric[] = ['tokens', 'time', 'docs'];
const segments = {
  tokens: [
    ['uncachedInput', ['totalTokens', 'uncachedTokens', 'uncachedInputTokens'], (a: ArmVerdict) => a.cost.benchmarkUsage.uncachedInputTokens],
    ['cachedInput', ['totalTokens', 'cacheHitRate'], (a: ArmVerdict) => a.cost.benchmarkUsage.cachedInputTokens],
    ['output', ['totalTokens', 'uncachedTokens'], (a: ArmVerdict) => a.cost.benchmarkUsage.outputTokens],
  ],
  time: [['wallTime', ['wallClockMs'], (a: ArmVerdict) => a.cost.wallClockMs]],
  docs: [
    ['activeLines', ['activeMdLines'], (a: ArmVerdict) => a.driftAndBloat.activeMdLines],
    ['specsArchive', ['specOrArchiveMdLines'], (a: ArmVerdict) => a.driftAndBloat.specOrArchiveMdLines],
    ['skills', ['skillMdLines'], (a: ArmVerdict) => a.driftAndBloat.skillMdLines],
  ],
} as const;

export function CostChart({ arms, metrics }: { arms: ArmVerdict[]; metrics: string[] }) {
  const { t, duration, num } = useI18n();
  const [selected, setMetric] = useState<Metric>('tokens');
  const available = (m: Metric) => segments[m].filter(([, ids]) => ids.every(id => metrics.includes(id)));
  const tabs = chartMetrics.filter(m => available(m).length);
  const metric = tabs.includes(selected) ? selected : tabs[0];
  if (!metric) return null;
  const visible = available(metric);
  const rows = arms.map(a => {
    const parts = metric === 'docs' && !a.evaluatedHead ? [] : visible.map(([label, , read]) => [label, read(a)] as const);
    return { ...a, parts, total: parts.reduce<number>((sum, [, v]) => sum + v, 0) };
  });
  const max = Math.max(...rows.map(r => r.total), 1);
  const format = metric === 'time' ? duration : num;
  return <section className="panel chart">
    <div className="panel-heading">
      <div className="heading-cluster"><ChartNoAxesColumn aria-hidden="true" /><h2>{t('resourceUse')}</h2></div>
      <ToggleGroup type="single" value={metric} size="sm" aria-label={t('metric')} onValueChange={v => {
        if (v) setMetric(v as Metric);
      }}>{tabs.map(m => <ToggleGroupItem key={m} value={m}>{t(m)}</ToggleGroupItem>)}</ToggleGroup>
    </div>
    <div className="bars">
      {rows.map(row => <div key={row.armId} className="bar-row">
        <span>{row.displayName}</span>
        <div className="bar-track">{row.parts.map(([label, value], i) =>
          <span key={label} data-segment={i} style={{ width: `${value / max * 100}%` }}
            title={t(label) + ' · ' + format(value)}><span className="sr-only">{t(label)} {format(value)}</span></span>)}</div>
        <code>{row.parts.length ? format(row.total) : '—'}</code>
      </div>)}
      <div className="legend">{visible.map(([name], i) =>
        <span key={name}><i data-segment={i} />{t(name)}</span>)}</div>
    </div>
  </section>;
}

const top = 20, left = 48, gap = 26;
function usePlot(labelCount: number) {
  const ref = useRef<SVGSVGElement>(null);
  const [width, setWidth] = useState(460);
  useLayoutEffect(() => {
    const svg = ref.current;
    if (!svg) return;
    const observer = new ResizeObserver(([entry]) => setWidth(entry.contentRect.width));
    observer.observe(svg);
    return () => observer.disconnect();
  }, [labelCount]);
  const bottom = Math.max(218, top + (labelCount - 1) * gap);
  const right = Math.max(left, width - 70);
  return { ref, right, bottom, height: bottom + 32, y: (rate: number) => bottom - (bottom - top) * rate };
}
type Plot = ReturnType<typeof usePlot>;

function PlotAxes({ plot: { bottom, right, y }, maximum }: { plot: Plot; maximum: string }) {
  return <g fontSize="11" fill="var(--secondary)">
    {[0, 25, 50, 75, 100].map(n => <g key={n}>
      <path d={`M${left} ${y(n / 100)} H${right}`} stroke="var(--border)" strokeDasharray={n === 0 ? 'none' : '4 4'} />
      <text x={left - 9} y={y(n / 100) + 4} textAnchor="end">{n}%</text>
    </g>)}
    <text x={left} y={bottom + 21}>0</text><text x={right} y={bottom + 21} textAnchor="end">{maximum}</text>
  </g>;
}

// Merge overlapping label groups around their mean, reserving a full slot for each neighbor.
function placeEndpoints(values: number[], bottom: number) {
  const sorted = values.map((y, i) => ({ y, i })).sort((a, b) => a.y - b.y);
  const groups: { mean: number; size: number }[] = [];
  sorted.forEach(({ y }, i) => {
    groups.push({ mean: y - i * gap, size: 1 });
    while (groups.length > 1 && groups.at(-2)!.mean > groups.at(-1)!.mean) {
      const next = groups.pop()!, prev = groups.at(-1)!;
      prev.mean = (prev.mean * prev.size + next.mean * next.size) / (prev.size + next.size);
      prev.size += next.size;
    }
  });
  const positions: number[] = [];
  let slot = 0;
  for (const { mean, size } of groups) {
    const start = Math.max(top, Math.min(mean, bottom - (values.length - 1) * gap));
    for (let j = 0; j < size; j++, slot++) positions[sorted[slot].i] = start + slot * gap;
  }
  return positions;
}

function Endpoint({ x, y, label }: { x: number; y: number; label: string }) {
  return <g className="plot-endpoint" transform={`translate(${x} ${y})`}>
    <rect x="-24" y="-10" width="48" height="20" rx="6" fill="var(--working-bg)" />
    <text y="4" fontSize="11" fontWeight="600" textAnchor="middle" fill="var(--working)">{label}</text>
  </g>;
}
export function HorizonChart({ arms }: { arms: ArmVerdict[] }) {
  const { t } = useI18n();
  const tracked = arms.filter(a => a.horizonSurvived != null);
  const plot = usePlot(tracked.length ? 1 : 0);
  if (!tracked.length) return null;
  const n = Math.max(1, ...tracked.map(a => a.delivery.totalTasks));
  const points = Array.from({ length: n + 1 }, (_, i) => ({ i, remaining: tracked.filter(a => a.horizonSurvived! >= i).length }));
  const curve = points.map(({ i, remaining }) => [left + (plot.right - left) * i / n, plot.y(remaining / tracked.length)]);
  const line = curve.map(([x, y], i) => i ? 'H' + x + ' V' + y : 'M' + x + ' ' + y).join(' ');
  return <section className="panel plot-panel">
    <div className="panel-heading"><h2>{t('horizonSurvival')}</h2><small>{t('chartTaskIndex')}</small></div>
    <svg role="img"
      aria-label={t('horizonSurvival') + ' · ' + points.map(p => p.i + ' → ' + p.remaining + '/' + tracked.length).join(', ')}
      ref={plot.ref} height={plot.height}>
      <PlotAxes plot={plot} maximum={String(n)} /><path d={line + ` V${plot.bottom} H${left} Z`} fill="var(--working)" opacity=".08" />
      <path d={line} fill="none" stroke="var(--working)" strokeWidth="2.5" />
      {curve.map(([x, y], i) => <circle key={i} cx={x} cy={y} r={Math.min(3, (plot.right - left) / (3 * n))} fill="var(--working)">
        <title>{i + ' · ' + points[i].remaining + '/' + tracked.length}</title></circle>)}
      <Endpoint x={plot.right + 34} y={curve[n][1]} label={Math.round(100 * points[n].remaining / tracked.length) + '%'} />
    </svg>
    <div className="plot-key">{tracked.map(a => <span key={a.armId}>{a.displayName} <code>{a.horizonSurvived}/{a.delivery.totalTasks}</code></span>)}</div>
  </section>;
}
export function ParetoChart({ arms }: { arms: ArmVerdict[] }) {
  const { t, tokens, num } = useI18n();
  const data = arms.map(a => ({ name: a.displayName, x: uncachedTokens(a.cost.benchmarkUsage),
    y: a.delivery.firstTryPassed / a.delivery.totalTasks })).filter(d => Number.isFinite(d.x) && Number.isFinite(d.y));
  const plot = usePlot(data.length);
  if (!data.length) return null;
  const max = Math.max(1, ...data.map(d => d.x));
  const frontier = data.filter(d => !data.some(o => o.x <= d.x && o.y >= d.y && (o.x < d.x || o.y > d.y))).sort((a, b) => a.x - b.x);
  const x = (n: number) => left + n / max * (plot.right - left);
  const labels = placeEndpoints(data.map(d => plot.y(d.y)), plot.bottom);
  const text = (d: typeof data[number]) => d.name + ' · ' + num(d.x) + ' · ' + num(d.y * 100) + '%';
  return <section className="panel plot-panel">
    <div className="panel-heading"><h2>{t('paretoTitle')}</h2><small>{t('matrixScore')} / {t('uncached')}</small></div>
    <svg role="img" ref={plot.ref} height={plot.height} aria-label={t('paretoNote') + ' ' + data.map(text).join(', ')}>
      <PlotAxes plot={plot} maximum={tokens(max)} />
      <polyline points={frontier.map(d => x(d.x) + ',' + plot.y(d.y)).join(' ')} fill="none" strokeDasharray="4 4" stroke="var(--success)" />
      {data.map((d, i) => <path key={i} d={`M${x(d.x)} ${plot.y(d.y)} L${plot.right + 10} ${labels[i]}`}
        stroke="var(--secondary)" strokeOpacity=".55" strokeDasharray="2 3" />)}
      {data.map((d, i) => <g key={i}>
        <title>{text(d)}</title>
        <circle cx={x(d.x)} cy={plot.y(d.y)} r="5" stroke="var(--card)" strokeWidth="1.5"
          fill={frontier.includes(d) ? 'var(--success)' : 'var(--working)'} />
        <Endpoint x={plot.right + 34} y={labels[i]} label={String(i + 1)} />
      </g>)}
    </svg>
    <div className="plot-key">{data.map((d, i) => <span key={i}><b>{i + 1}</b> {text(d)}</span>)}</div>
    <p className="proof-line">{t('paretoNote')}</p>
  </section>;
}
