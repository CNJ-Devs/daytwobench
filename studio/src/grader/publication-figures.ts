import type { Figure } from './view-model.js';
import { disabledMeasurements } from './metric-model.js';
import { groupBy, mean as average } from '../core/statistics.js';
import type { Aggregate, ResultRow } from '../core/aggregate-model.js';
import type { VerdictReport } from '../core/types.js';
import { en } from './report-en.js';

const titles = { 'horizon-survival': 'horizonSurvival', 'maintenance-tax': 'maintenanceTax', pareto: 'paretoTitle' } as const;
const descriptions = { 'horizon-survival': 'pubSurviveHelp', 'maintenance-tax': 'pubEvolutionHelp', pareto: 'pubParetoHelp' } as const;
const palette = ['#99502b', '#006870', '#555bb2', '#9f3764', '#3c7240', '#7550a6', '#705223', '#3867a0'];
const dark = ['#ff9e78', '#6ad7d5', '#abb5ff', '#ffa1c7', '#9bda9d', '#d7adff', '#f4ca78', '#9ec7ff'];
const escape = (str: string) => str.replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f]/g, '').replaceAll('&', '&amp;')
  .replaceAll('<', '&lt;').replaceAll('>', '&gt;').replaceAll('"', '&quot;').replaceAll("'", '&apos;');
const n = (value: number) => Number(value.toFixed(3));
const compact = (v: number) => v >= 1e6 ? n(v / 1e6) + 'M' : v >= 1000 ? n(v / 1000) + 'k' : String(n(v));
const mean = (values: (number | null | undefined)[]) => {
  const actual = values.filter((x): x is number => x != null && Number.isFinite(x));
  return actual.length ? average(actual) : null;
};

function survival(rows: ResultRow[]) {
  const known = rows.filter(r => r.reached !== undefined);
  if (!known.length) return [];
  const horizon = known.reduce((max, r) => Math.max(max, r.total), 0);
  return Array.from({ length: horizon + 1 }, (_, task) => {
    const eligible = known.filter(r => r.total >= task);
    return { task, rate: eligible.filter(r => r.reached! >= task).length / eligible.length };
  });
}

export function graphSeries(reports: VerdictReport[], board: Aggregate) {
  const index = new Map(reports.map(r => [r.runId, r]));
  const byArm = groupBy(board.rows, row => row.armId);
  return board.standings.map(({ armId, displayName }) => {
    const rows = byArm.get(armId) ?? [];
    const observations = rows.map(r => {
      const report = index.get(r.runId)!, arm = report.arms[armId];
      const commits = report.provenance.taskCommits[armId]?.tasks;
      const disabled = disabledMeasurements(report.disabledMetrics);
      const reached = disabled.has('horizonSurvived') ? undefined : r.reached ?? (commits ? Object.values(commits).filter(t => t.postCommit).length : arm.forge?.mergedPrs);
      return { ...r, disabled, reached: reached == null ? undefined : Math.min(r.total, Math.max(0, reached)), evolution: arm.evolution };
    });
    return { armId, displayName, survival: survival(observations),
      token: mean(observations.map(r => r.disabled.has('tokenMultiplier') ? null : r.evolution?.marginalMaintenanceTax.tokenMultiplier)),
      time: mean(observations.map(r => r.disabled.has('timeMultiplier') ? null : r.evolution?.marginalMaintenanceTax.timeMultiplier)),
      churn: mean(observations.map(r => r.disabled.has('selfReworkChurn') ? null : r.evolution?.selfReworkChurn.ratio)),
      radius: mean(observations.map(r => r.disabled.has('blastRadius') ? null : r.evolution?.marginalMaintenanceTax.blastRadius)),
      points: rows.flatMap(r => r.uncachedTokens === null || r.passed === null ? [] :
        [{ id: r.runId, x: r.uncachedTokens / r.total, y: r.passed / r.total }]) };
  });
}
type Series = ReturnType<typeof graphSeries>;

function marker(i: number, x: number, y: number, color: string, details: string) {
  const shape = [
    '<circle r="5"/>', '<rect x="-4.5" y="-4.5" width="9" height="9"/>',
    '<path d="M0 -6 L6 5 H-6 Z"/>', '<path d="M0 -6 L6 0 L0 6 L-6 0 Z"/>',
    '<path d="M-6 -5 H6 L0 6 Z"/>',
  ][i % 5];
  const tier = Math.floor(i / 120);
  const hollow = tier === 1 || tier === 3;
  const ring = tier === 2 || tier === 3 ? `<circle r="7.5" fill="none" stroke="${color}" stroke-width="1.1"/>` :
    tier >= 4 ? `<circle r="7.5" fill="none" stroke="${color}" stroke-width="1.1" stroke-dasharray="2.5 1.8"/>` : '';
  const mark = hollow ? color : 'var(--paper,#fff)';
  const accent = ['', `<circle r="1.6" fill="${mark}"/>`, `<path d="M-2 0 H2" stroke="${mark}" stroke-width="2"/>`][i % 3];
  const fill = hollow ? 'var(--paper,#fff)' : color;
  const stroke = hollow ? color : 'var(--paper,#fff)';
  return `<g transform="translate(${n(x)} ${n(y)})" fill="${fill}" stroke="${stroke}" stroke-width="1.1">` +
    `<title>${escape(details)}</title>${ring}${shape}${accent}</g>`;
}

export function figure(id: Figure, series: Series, embedded = false) {
  const title = titles[id], description = descriptions[id], tax = id === 'maintenance-tax';
  const color = (i: number) => embedded ? 'var(--line' + i % 8 + ',' + palette[i % 8] + ')' : palette[i % 8];
  const compactPlot = embedded && !tax;
  const w = 920, x0 = compactPlot ? 79 : 70, top = embedded ? 24 : 85, span = compactPlot ? 575 : 584, h = compactPlot ? 276 : 245, base = top + h;
  const height = Math.max(base + 70, top + series.length * 31 + 32);
  const maxTask = series.reduce((max, s) => Math.max(max, s.survival.length - 1), 1);
  const points = series.flatMap(s => s.points);
  const maximum = tax ? series.reduce((max, s) => Math.max(max, s.token ?? 0, s.time ?? 0), 1) : 1;
  const yMax = tax ? Math.ceil(maximum * 4.2) / 4 : 1;
  const xMax = id === 'pareto' ? points.reduce((max, p) => Math.max(max, p.x), 1) * 1.08 : maxTask;
  const x = (v: number) => n(x0 + span * v / xMax), y = (v: number) => n(base - h * v / yMax);
  const line = (x1: number, y1: number, x2: number, y2: number, stroke = 'var(--grid,#d3d9df)', width = 1, props = '') =>
    `<line x1="${x1}" y1="${y1}" x2="${x2}" y2="${y2}" stroke="${stroke}" stroke-width="${width}" ${props}/>`;
  const text = (a: number, b: number, label: string, more = '') => `<text x="${a}" y="${b}" ${more}>${escape(label)}</text>`;
  const key = (a: number, b: number, k: keyof typeof en, more = '') => text(a, b, en[k], more + (embedded ? ' data-label="' + k + '"' : ''));
  const titleText = '<title' + (embedded ? ' data-label="' + title + '"' : '') + '>' + escape(en[title]) + '</title>';
  const meta = '<desc' + (embedded ? ' data-label="' + description + '"' : '') + '>' + escape(en[description]) + '</desc>';
  const parts = [`<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${w} ${height}" role="img" width="${w}" height="${height}">`,
    titleText, meta, '<rect width="100%" height="100%" fill="var(--paper,#fff)"/>',
    `<g font-family="Helvetica,Arial,sans-serif" font-size="${compactPlot ? 20 : 14}" ` +
    'fill="var(--ink,#182125)" style="font-variant-numeric:tabular-nums">'];
  if (!embedded) parts.push(text(25, 32, en[title], 'font-size="22" font-weight="700"'),
    text(25, 55, en[description], 'font-size="13" fill="#475560"'),
    text(893, 32, 'DayTwoBench', 'text-anchor="end" font-weight="700"'));
  const data = tax ? series.some(s => s.token != null || s.time != null) :
    id === 'pareto' ? !!points.length : series.some(s => s.survival.length);
  if (data) {
    for (let tick = 0; tick <= 4; tick++) {
      const value = yMax * tick / 4;
      parts.push(line(x0, y(value), x0 + span, y(value)), text(x0 - 10, y(value) + 5, tax ? n(value) + '×' : n(value * 100) + '%', 'text-anchor="end"'));
    }
    if (!tax) {
      const count = id === 'pareto' ? 4 : Math.min(6, maxTask);
      for (let k = 0; k <= count; k++) {
        const val = id === 'pareto' ? xMax * k / count : Math.round(maxTask * k / count);
        parts.push(text(x(val), base + 23, compact(val), 'text-anchor="middle"'));
      }
      parts.push(key(x0 + span / 2, base + 51, id === 'pareto' ? 'pubTokenPerTask' : 'pubTask', 'text-anchor="middle" font-weight="600"'));
    }
    if (id === 'horizon-survival') series.forEach((s, i) => {
      if (!s.survival.length) return;
      const steps = 'M' + x(0) + ' ' + y(1) + s.survival.slice(1).map(p => ' H' + x(p.task) + ' V' + y(p.rate)).join('');
      const dash = ['none', '8 4', '3 3', '10 3 2 3', '2 3 6 3', '12 4', '5 2 2 2'][i % 7];
      parts.push(`<path d="${steps}" fill="none" stroke="${color(i)}" stroke-width="2.6" ` +
        `stroke-linejoin="round" stroke-dasharray="${dash}"/>`);
      for (const p of s.survival.slice(1)) if (p.task % Math.max(1, Math.floor(maxTask / 12)) === 0 || p === s.survival.at(-1)) {
        parts.push(marker(i, x(p.task), y(p.rate), color(i), s.displayName + ' · ' + p.task + ' · ' + n(p.rate * 100) + '%'));
      }
    });
    if (tax) {
      const step = span / series.length, gap = Math.min(1.5, step * .1);
      for (const [i, s] of series.entries()) {
        const center = n(x0 + (i + .5) * step), bar = Math.min(38, step * .31);
        for (const [j, v] of [s.token, s.time].entries()) {
          if (v == null) continue;
          const left = n(center + (j === 0 ? -bar - gap : gap));
          parts.push(`<rect x="${left}" y="${y(v)}" width="${n(bar)}" height="${n(base - y(v))}" ` +
            `rx="1.5" fill="${color(i)}" fill-opacity="${j ? .55 : 1}"><title>${escape(s.displayName)} · ${n(v)}×</title></rect>`);
          if (step >= 115) parts.push(text(n(left + bar / 2), y(v) - 7, Number(v.toFixed(2)) + '×', 'text-anchor="middle" font-size="13"'));
        }
        if (step >= 20) parts.push(text(center, base + 21, String(i + 1), 'text-anchor="middle"'));
      }
      parts.push(line(x0, y(1), x0 + span, y(1), 'var(--ink,#182125)', 1.35, 'stroke-dasharray="5 5"'),
        '<rect x="113" y="' + (base + 40) + '" width="10" height="10" fill="currentColor"/>',
        key(132, base + 50, 'pubToken', 'font-size="14"'),
        '<rect x="400" y="' + (base + 40) + '" width="10" height="10" fill="currentColor" opacity=".55"/>',
        key(419, base + 50, 'pubDuration', 'font-size="14"'));
    }
    if (id === 'pareto') {
      const ordered = [...points].sort((a, b) => a.x - b.x || b.y - a.y);
      const front: typeof points = [];
      for (const p of ordered) if (!front.length || p.y > front.at(-1)!.y) front.push(p);
      if (front.length > 1) parts.push('<polyline fill="none" stroke="var(--ink,#182125)" stroke-width="1.4" ' +
        `stroke-dasharray="4 4" points="${front.map(p => x(p.x) + ',' + y(p.y)).join(' ')}"/>`);
      for (const [i, s] of series.entries()) for (const p of s.points) {
        parts.push(marker(i, x(p.x), y(p.y), color(i), `${s.displayName} · ${p.id} · ${n(p.x)} · ${n(p.y * 100)}%`));
      }
    }
  } else parts.push(key(x0 + span / 2, top + 126, 'pubDataMissing', 'text-anchor="middle"'));
  const length = compactPlot ? 17 : 22;
  const truncate = (name: string, limit: number) => {
    const label = Array.from(name);
    return label.length > limit ? label.slice(0, limit).join('') + '…' : name;
  };
  const labels = series.map(s => truncate(s.displayName, length));
  const numbered = tax || new Set(labels).size !== labels.length;
  for (const [i, s] of series.entries()) {
    const row = top + 14 + i * 31;
    const short = numbered ? truncate(s.displayName, length - 4) : labels[i];
    parts.push(marker(i, 701, row, color(i), s.armId), text(716, row + 5, (numbered ? (i + 1) + '. ' : '') + short, 'font-size="' + (compactPlot ? 18 : 14) + '"'));
  }
  return parts.join('') + '</g></svg>\n';
}
export const chartColors = palette.map((_, i) => '--line' + i + ':' + dark[i]).join(';');
