import { uncachedTokens } from '../../../src/core/run-cost';
import { useI18n } from '@/i18n';
import { useState } from 'react';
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

function PlotAxes({ maximum }: { maximum: string }) {
  return <g fontSize="11" fill="var(--secondary)">
    {[0, 50, 100].map(n => <g key={n}>
      <path d={'M44 ' + (145 - n * 1.24) + ' H438'} stroke="var(--border)" strokeDasharray={n === 0 ? 'none' : '4 4'} />
      <text x="37" y={149 - n * 1.24} textAnchor="end">{n}%</text>
    </g>)}
    <text x="44" y="164">0</text><text x="438" y="164" textAnchor="end">{maximum}</text>
  </g>;
}
export function HorizonChart({ arms }: { arms: ArmVerdict[] }) {
  const { t } = useI18n();
  const tracked = arms.filter(a => a.horizonSurvived != null);
  if (!tracked.length) return null;
  const n = Math.max(1, ...tracked.map(a => a.delivery.totalTasks));
  const points = Array.from({ length: n + 1 }, (_, i) => ({ i, remaining: tracked.filter(a => a.horizonSurvived! >= i).length }));
  const curve = points.map(({ i, remaining }) => [44 + 394 * i / n, 145 - 124 * remaining / tracked.length]);
  const line = curve.map(([x, y], i) => i ? 'H' + x + ' V' + y : 'M' + x + ' ' + y).join(' ');
  return <section className="panel plot-panel">
    <div className="panel-heading"><h2>{t('horizonSurvival')}</h2><small>{t('chartTaskIndex')}</small></div>
    <svg role="img"
      aria-label={t('horizonSurvival') + ' · ' + points.map(p => p.i + ' → ' + p.remaining + '/' + tracked.length).join(', ')}
      viewBox="0 0 460 177">
      <PlotAxes maximum={String(n)} /><path d={line + ' V145 H44 Z'} fill="var(--working)" opacity=".08" />
      <path d={line} fill="none" stroke="var(--working)" strokeWidth="2.5" />
      {curve.map(([x, y], i) => <circle key={i} cx={x} cy={y} r="3" fill="var(--working)">
        <title>{i + ' · ' + points[i].remaining + '/' + tracked.length}</title></circle>)}
    </svg>
    <div className="plot-key">{tracked.map(a => <span key={a.armId}>{a.displayName} <code>{a.horizonSurvived}/{a.delivery.totalTasks}</code></span>)}</div>
  </section>;
}
export function ParetoChart({ arms }: { arms: ArmVerdict[] }) {
  const { t, tokens, num } = useI18n();
  const data = arms.map(a => ({ name: a.displayName, x: uncachedTokens(a.cost.benchmarkUsage),
    y: a.delivery.firstTryPassed / a.delivery.totalTasks })).filter(d => Number.isFinite(d.x) && Number.isFinite(d.y));
  if (!data.length) return null;
  const max = Math.max(1, ...data.map(d => d.x));
  const frontier = data.filter(d => !data.some(o => o.x <= d.x && o.y >= d.y && (o.x < d.x || o.y > d.y))).sort((a, b) => a.x - b.x);
  const x = (n: number) => 44 + n / max * 394, y = (n: number) => 145 - n * 124;
  const text = (d: typeof data[number]) => d.name + ' · ' + num(d.x) + ' · ' + num(d.y * 100) + '%';
  return <section className="panel plot-panel">
    <div className="panel-heading"><h2>{t('paretoTitle')}</h2><small>{t('matrixScore')} / {t('uncached')}</small></div>
    <svg role="img" viewBox="0 0 460 177" aria-label={t('paretoNote') + ' ' + data.map(text).join(', ')}>
      <PlotAxes maximum={tokens(max)} />
      <polyline points={frontier.map(d => x(d.x) + ',' + y(d.y)).join(' ')} fill="none" strokeDasharray="4 4" stroke="var(--success)" />
      {data.map((d, i) => <g key={i} transform={'translate(' + x(d.x) + ' ' + y(d.y) + ')'}>
        <title>{text(d)}</title><circle r="9" fill="var(--card)" stroke={frontier.includes(d) ? 'var(--success)' : 'var(--border)'} strokeWidth="2" />
        <text y="3.8" fontSize="10" textAnchor="middle" fill="var(--foreground)">{i + 1}</text>
      </g>)}
    </svg>
    <div className="plot-key">{data.map((d, i) => <span key={i}><b>{i + 1}</b> {text(d)}</span>)}</div>
    <p className="proof-line">{t('paretoNote')}</p>
  </section>;
}
