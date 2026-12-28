import { formatMetric, metricNames, type MetricDescriptor } from './metric-model.js';
import { showPlot, summaryDescriptor, type ResolvedView } from './view-model.js';
import type { ViewOutput } from './view-output.js';
import type { graphSeries } from './publication-figures.js';
import { en } from './report-en.js';

export function selectedSeries(series: ReturnType<typeof graphSeries>, view?: ResolvedView) {
  if (!view) return series;
  const metrics = new Set(view.metrics);
  const survival = showPlot('horizon-survival', view);
  const token = metrics.has('tokenMultiplier');
  const time = metrics.has('timeMultiplier');
  const radius = metrics.has('blastRadius');
  const churn = metrics.has('selfReworkChurn');
  const pareto = showPlot('pareto', view);
  return series.map(s => ({
    armId: s.armId, displayName: s.displayName,
    survival: survival ? s.survival : [],
    token: token ? s.token : null,
    time: time ? s.time : null,
    radius: radius ? s.radius : null,
    churn: churn ? s.churn : null,
    points: pareto ? s.points : [],
  }));
}

const escape = (s: string) => s.replace(/[\x00-\x1f]/g, ' ').replaceAll('&', '&amp;')
  .replaceAll('<', '&lt;').replaceAll('>', '&gt;').replaceAll('"', '&quot;');

// A selection can contain a single, track-defined metric. Give every comparable
// measurement an independent figure, including those with a negative domain.
export function metricFigure(data: ViewOutput, metric: MetricDescriptor, titleFor = metricNames(data.metricsCatalog, en)) {
  const title = titleFor(metric);
  const rows = data.arms.map(a => ({ name: a.displayName, value: a.metrics[metric.id], base: a.armId === data.view.baseline }));
  let scale = 0, minRaw = 0, maxRaw = 0, maxName = 0;
  for (const r of rows) {
    if (r.name.length > maxName) maxName = r.name.length;
    if (Number.isFinite(r.value)) {
      const abs = Math.abs(r.value);
      if (abs > scale) scale = abs;
      if (r.value < minRaw) minRaw = r.value;
      if (r.value > maxRaw) maxRaw = r.value;
    }
  }
  scale ||= 1;
  const min = minRaw / scale, max = maxRaw / scale;
  const domain = max - min || 1;
  const width = Math.max(900, maxName * 10 + 715, title.length * 12 + 60);
  const left = width - 600, bar = 430, zero = left - min / domain * bar, height = rows.length * 42 + 107;
  const render = (x: number, y: number, text: string, props = '') =>
    '<text x="' + x + '" y="' + y + '" ' + props + '>' + escape(text) + '</text>';
  const fmt = summaryDescriptor(metric, data.sources.length > 1);
  const compact = new Intl.NumberFormat('en', { notation: 'scientific', maximumSignificantDigits: 5,
    ...(fmt.format === 'percent' ? { style: 'percent' } : fmt.format === 'duration' ? { style: 'unit', unit: 'second' } : {}) });
  return ['<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ' + width + ' ' + height + '" width="' + width + '" height="' + height + '" role="img">',
    '<title>' + escape(title) + '</title><desc>' + escape(en.viewBaseline + ' · ' + rows[0].name) + '</desc>',
    '<rect width="100%" height="100%" fill="#fff"/><g font-family="Helvetica, Arial, sans-serif" font-size="15" fill="#18191e">',
    render(24, 30, title, 'font-size="21" font-weight="bold"'),
    render(24, 54, en.viewBaseline + ' · ' + rows[0].name + ' · ' + en.viewArms + ' ' + rows.length + '/' + data.view.totalArms, 'fill="#49515f"'),
    '<path d="M' + zero + ' 70 V' + (height - 22) + '" stroke="#99a3b0"/>',
    ...rows.flatMap((r, i) => {
      const y = i * 42 + 94;
      const label = formatMetric(fmt, r.value, 'en', en.PASS, en.FAIL);
      const n = (r.value / scale - min) / domain * bar + left;
      return [render(24, y, r.name, r.base ? 'font-weight="bold"' : ''),
        Number.isFinite(r.value) ? `<rect x="${Math.min(n, zero)}" y="${y - 16}" width="${Math.abs(n - zero)}" ` +
          `height="19" rx="2" fill="${r.base ? '#6a737e' : '#136965'}"/>` : '',
        render(width - 24, y, label.length <= 15 ? label : compact.format(fmt.format === 'duration' ? r.value / 1000 : r.value),
          'text-anchor="end"')];
    }), '</g></svg>', ''].join('\n');
}
