import { reportTrust } from '../core/provenance-model.js';
import { trackLabel } from '../core/track-identity.js';
import { createHash } from 'node:crypto';
import type { VerdictReport } from '../core/types.js';
import { columnLabels, disabledMeasurements, comparisonGroups, formatMetric, metricNames, metricNumbers } from './metric-model.js';
import { reportCatalog, type ReportLocale } from './report.js';

export type PortableTable = {
  identified?: boolean; independent?: boolean; paired?: boolean; heading: string; columns: string[];
  rows: { metricId?: string; label: string; cells: (string | number)[]; blindCells?: string[] }[];
};
export type PortableData = { title: string; detail: string; trust: string; tables: PortableTable[] };

export function singleData(report: VerdictReport, locale: ReportLocale): PortableData {
  const t = reportCatalog[locale][0];
  const arms = Object.values(report.arms);
  const columns = [...columnLabels(arms).values()];
  const tables: PortableTable[] = [];
  const disabled = disabledMeasurements(report.disabledMetrics);
  const groups = comparisonGroups(report.metricsCatalog.filter(m => !disabled.has(m.id)), arms);
  const name = metricNames(groups.flatMap(g => g.entries), t, 'compact');
  for (const { tier, entries } of groups) {
    tables.push({ heading: t[`tier.${tier}`], columns, rows: entries.map(m => ({
      label: name(m),
      cells: arms.map(a => formatMetric(m, a.metrics?.[m.id], locale, t.PASS, t.FAIL)),
    })) });
  }
  const taskIds = Object.keys(arms[0]?.delivery.taskResults ?? {});
  if (taskIds.length) tables.push({ heading: t.matrixTitle, columns, rows: taskIds.map(id => ({
    label: id, cells: arms.map(a => {
      const row = a.delivery.taskResults[id];
      if (!row) return '—';
      return row.status === 'not_reached' ? t.notReachedLabel : row.passed ? t.PASS : t.FAIL;
    }),
  })) });
  if (arms.some(a => a.evolution)) {
    const value = (n?: number | null) => n == null ? '—' : metricNumbers(locale).decimal(n);
    const percent = (n?: number | null) => n == null ? '—' : metricNumbers(locale).percent(n);
    const rows = [
      { metricId: 'tokenMultiplier', label: t.uncachedFactor, cells: arms.map(a => value(a.evolution?.marginalMaintenanceTax.tokenMultiplier)) },
      { metricId: 'timeMultiplier', label: t.timeFactor, cells: arms.map(a => value(a.evolution?.marginalMaintenanceTax.timeMultiplier)) },
      { metricId: 'blastRadius', label: t.blastRadius, cells: arms.map(a => value(a.evolution?.marginalMaintenanceTax.blastRadius)) },
      { metricId: 'selfReworkChurn', label: t.selfChurn, cells: arms.map(a => percent(a.evolution?.selfReworkChurn.ratio)) },
      { metricId: 'regressionBisectCulprits', label: t.regCauses, cells: arms.map(a => a.evolution?.regressionCausality.map(c => c.taskId + ' → ' + c.culpritTaskId).join(', ') || '—') },
    ].filter(r => !disabled.has(r.metricId));
    if (rows.length) tables.push({ heading: t.analysisTitle, columns, rows });
  }
  const detail = [report.runId, trackLabel(report), report.provenance.track.sha256, report.model, report.profileId,
    report.provenance.releaseId, report.verdictSha256];
  const trust = reportTrust(report);
  return { title: report.trackTitle, detail: detail.filter(Boolean).join(' · '), trust: t[trust], tables };
}

export const inertJson = (value: unknown) => JSON.stringify(value).replace(/</g, '\\u003c').replace(/>/g, '\\u003e').replace(/&/g, '\\u0026');
export function offlinePolicy(script: string, marks = false) {
  const digest = createHash('sha256').update(script).digest('base64');
  return "default-src 'none'; " + (marks ? 'img-src data:; ' : '') +
    `style-src 'unsafe-inline'; script-src 'sha256-${digest}'; connect-src 'none'; base-uri 'none'; form-action 'none'`;
}
const offlineStyle = `
* { box-sizing: border-box; }
html { color-scheme: light; --bg: #f6f7f9; --card: #fff; --fg: #191d25; --muted: #505866; --line: #d6dae1;
  --accent: #126657; }
html.dark { color-scheme: dark; --bg: #13151a; --card: #1d2026; --fg: #f5f6f7; --muted: #c0c7d3; --line: #424852;
  --accent: #86dbcc; }
body { margin: 0; background: var(--bg); color: var(--fg); font: 15px/1.55 system-ui, sans-serif;
  font-variant-numeric: tabular-nums; }
main, header { max-width: 1152px; margin: auto; padding: 20px clamp(14px, 3vw, 36px); }
header, nav { display: flex; align-items: center; gap: 10px; flex-wrap: wrap; }
header { justify-content: space-between; border-bottom: 1px solid var(--line); }
header strong { font-size: 19px; letter-spacing: -.04em; }
button { font: inherit; font-size: 14px; cursor: pointer; border: 1px solid var(--line); border-radius: 7px;
  padding: 7px 12px; background: var(--card); color: var(--fg); }
button:hover, button[aria-pressed=true] { color: var(--accent); border-color: currentColor; }
:focus-visible { outline: 3px solid var(--accent); outline-offset: 2px; }
h1, h2 { letter-spacing: -.035em; line-height: 1.3; overflow-wrap: anywhere; }
h1 { font-size: clamp(23px, 4vw, 32px); margin: .5em 0; }
h2 { font-size: 18px; margin: 0; padding: 16px 18px; }
p { color: var(--muted); overflow-wrap: anywhere; }
section { margin: 18px 0; background: var(--card); border: 1px solid var(--line); border-radius: 11px; min-width: 0; }
.scroll { overflow: auto; max-width: 100%; border-radius: 0 0 10px 10px; }
table { border-collapse: collapse; width: 100%; table-layout: fixed; }
th, td { border-top: 1px solid var(--line); padding: 11px 18px; text-align: right; }
th:first-child { text-align: left; min-width: 150px; }
th { font-size: 14px; font-weight: 570; }
thead { color: var(--muted); }
.trust { color: var(--accent); font-weight: 600; }
thead th:first-child { width: clamp(198px, 34%, 340px); }
th, td, summary { white-space: normal; overflow-wrap: anywhere; }
summary { padding: 16px 18px; cursor: pointer; }
@media print {
  table { min-width: 0 !important; }
  nav { display: none; }
  section { break-inside: avoid; }
  .scroll { overflow: visible; }
  th, td { padding: 4px; }
}
`;
export function portableHtml(data: PortableData, locale: ReportLocale = 'en') {
  const t = reportCatalog[locale][0];
  const ui = { blind: t.proofBlind, reveal: t.proofReveal, entry: t.proofAlias, metric: t.metric,
    theme: t.pubTheme, empty: t.viewEmpty };
  const client = `
'use strict';
const report = ${inertJson(data)}, ui = ${inertJson(ui)};
const button = document.querySelector('#blind'), main = document.querySelector('main');
let blind = false, reviewed = false;
const order = (report.tables.find(t => !t.independent && !t.paired)?.columns || []).map((_, i) => i);
function add(parent, tag, text, cls) {
  const node = document.createElement(tag);
  if (cls) node.className = cls;
  if (text != null) node.textContent = text;
  parent.append(node);
  return node;
}
function render() {
  main.replaceChildren();
  add(main, 'h1', report.title);
  if (!blind) {
    add(main, 'p', report.trust, 'trust');
    add(main, 'p', report.detail);
  }
  const visible = report.tables.filter(table => !(blind && table.identified));
  if (!visible.length) add(main, 'p', ui.empty);
  for (const table of visible) {
    const section = add(main, 'section');
    const target = table.independent ? add(section, 'details') : section;
    add(target, table.independent ? 'summary' : 'h2', table.heading);
    const indices = table.independent || table.paired ? table.columns.map((_, i) => i) : order;
    const scroll = add(target, 'div', null, 'scroll');
    scroll.tabIndex = 0;
    scroll.setAttribute('role', 'region');
    scroll.setAttribute('aria-label', table.heading);
    const el = add(scroll, 'table'), head = add(add(el, 'thead'), 'tr'), body = add(el, 'tbody');
    el.style.minWidth = (198 + indices.length * 158) + 'px';
    add(head, 'th', ui.metric).scope = 'col';
    indices.forEach((id, i) => {
      const alias = ui.entry.replace('{n}', i + 1);
      const label = blind ? alias : table.columns[id] + (reviewed && !table.independent && !table.paired ? ' (' + alias + ')' : '');
      add(head, 'th', label).scope = 'col';
    });
    for (const row of table.rows) {
      const tr = add(body, 'tr');
      add(tr, 'th', row.label).scope = 'row';
      const cells = blind && row.blindCells ? row.blindCells : row.cells;
      indices.forEach(id => add(tr, 'td', cells[id] ?? '—'));
    }
  }
}
button.onclick = () => {
  blind = !blind;
  if (blind) {
    for (let i = order.length - 1; i > 0; i--) {
      const j = Math.floor(Math.random() * (i + 1));
      [order[i], order[j]] = [order[j], order[i]];
    }
  } else reviewed = true;
  button.textContent = blind ? ui.reveal : ui.blind;
  button.setAttribute('aria-pressed', String(blind));
  render();
};
document.querySelector('#theme').onclick = () => document.documentElement.classList.toggle('dark');
render();`;
  return `<!doctype html><html lang="${locale}"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<meta http-equiv="Content-Security-Policy" content="${offlinePolicy(client)}">
<title>DayTwoBench · ${t.title}</title><style>${offlineStyle}</style></head>
<body><header><strong>DayTwoBench</strong><nav>
<button id="theme">${ui.theme}</button><button id="blind" aria-pressed="false">${ui.blind}</button>
</nav></header><main></main>
<script>${client}</script></body></html>\n`;
}
