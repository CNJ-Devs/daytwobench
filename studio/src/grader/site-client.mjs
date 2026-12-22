// This file runs in an exported, network-free document. All observations are
// inert JSON and all observable text is assigned via textContent.
(() => {
  'use strict';
  const byId = id => document.getElementById(id);
  const data = JSON.parse(byId('observations').textContent);
  const root = document.documentElement;
  const languages = { en: 'English', ja: '日本語', ko: '한국어', es: 'Español', de: 'Deutsch', 'zh-CN': '简体中文' };
  const axes = { trackId: 'pivotTrack', model: 'pivotModel', profile: 'pivotProfile', harness: 'pivotHarness' };
  let locale = 'en', axis = 'trackId', group = 0;
  let dark = matchMedia('(prefers-color-scheme: dark)').matches;
  const tr = key => data.labels[locale][key] ?? '—';
  const fmt = n => n == null ? '—' : n.toLocaleString(locale, { maximumFractionDigits: 2 });
  const pct = n => n == null ? '—' : n.toLocaleString(locale, { style: 'percent', maximumFractionDigits: 1 });
  const ratio = n => n == null ? '—' : fmt(n) + '×';
  function el(tag, cls, text) {
    const node = document.createElement(tag);
    if (cls) node.className = cls;
    if (text != null) node.textContent = text;
    return node;
  }
  function wrap(tag, cls, ...children) {
    const node = el(tag, cls);
    for (const child of children) node.append(child);
    return node;
  }
  function button(label, action, cls = '') {
    const b = el('button', cls, label);
    b.type = 'button';
    b.addEventListener('click', action);
    return b;
  }
  function scroll(child, title) {
    const area = wrap('div', 'scroll', child);
    area.setAttribute('role', 'group');
    area.setAttribute('aria-label', title);
    area.tabIndex = 0;
    return area;
  }
  function table(label, head, rows) {
    function makeRow(items, first) {
      const row = el('tr');
      for (const [i, value] of items.entries()) {
        const cell = el(first || i === 0 ? 'th' : 'td');
        if (first || i === 0) cell.scope = first ? 'col' : 'row';
        cell.append(value ?? '—');
        row.append(cell);
      }
      return row;
    }
    const body = el('tbody');
    for (const row of rows) body.append(makeRow(row, false));
    const grid = wrap('table', '', wrap('thead', '', makeRow(head, true)), body);
    grid.setAttribute('aria-label', label);
    return scroll(grid, label);
  }
  function trust(level) { return el('span', 'badge ' + level, tr(level)); }
  function controls(title, options, current, act, cls) {
    const holder = el('div', cls);
    holder.setAttribute('role', 'group');
    holder.setAttribute('aria-label', title);
    for (const [value, label] of options) {
      const b = button(label, () => {
        if (value === current) return;
        const id = b.id;
        act(value);
        render();
        byId(id)?.focus({ preventScroll: true });
      });
      b.id = 'choose-' + cls + '-' + holder.childElementCount;
      b.setAttribute('aria-pressed', String(value === current));
      holder.append(b);
    }
    return holder;
  }
  function heading(title, detail) {
    const node = wrap('div', '', el('h2', '', title));
    if (detail) node.append(el('p', '', detail));
    return node;
  }
  // Expand the shared columns only for the active set or an opened run.
  function measurementTables(key, pooled) {
    const { columns, groups, checks } = data.catalog;
    const rows = new Map(data.measurements[key].map(row => [row.armId, row]));
    const arms = data.selection.arms.map(id => rows.get(id));
    const name = m => typeof m.label === 'string' ? m.label : m.label[locale];
    const integer = new Intl.NumberFormat(locale, { maximumFractionDigits: 0 }).format;
    const seconds = new Intl.NumberFormat(locale, { style: 'unit', unit: 'second', maximumFractionDigits: 2 }).format;
    function format(kind, n) {
      if (kind === 'boolean') return tr(n ? 'PASS' : 'FAIL');
      if (kind === 'integer') return integer(n);
      if (kind === 'duration') return seconds(n / 1000);
      return kind === 'percent' ? pct(n) : fmt(n);
    }
    function cell(m, arm) {
      const n = arm?.metrics[m.id];
      if (!Number.isFinite(n)) return '—';
      const kind = pooled ? m.pooled : m.format;
      const value = format(kind, n), delta = arm.deltas[m.id];
      if (!delta || !Number.isFinite(delta)) return value;
      const abs = Math.abs(delta);
      const amount = kind === 'percent' ? fmt(100 * abs) + ' ' + tr('viewPoints') : format(kind, abs);
      return value + ' (' + (delta > 0 ? '+' : '−') + amount + ')';
    }
    const tables = [];
    for (const { tier, entries } of groups) {
      if (!entries.some(m => arms.some(a => Number.isFinite(a?.metrics[m.id])))) continue;
      tables.push({ heading: tr('tier.' + tier), columns,
        rows: entries.map(m => ({ label: name(m), cells: arms.map(a => cell(m, a)) })) });
    }
    for (const [i, arm] of arms.entries()) {
      if (!arm) continue;
      const items = checks.filter(m => Number.isFinite(arm.metrics[m.id]));
      if (items.length) tables.push({ independent: true, heading: tr('tier.adapter_self_check') + ' · ' + columns[i],
        columns: [columns[i]], rows: items.map(m => ({ label: name(m), cells: [cell(m, arm)] })) });
    }
    return tables;
  }
  function appendMeasurements(section, tables) {
    if (!tables.length) section.append(el('p', '', tr('viewEmpty')));
    for (const block of tables) {
      const measurements = table(block.heading, [tr('metric'), ...block.columns], block.rows.map(r => [r.label, ...r.cells]));
      measurements.classList.add('measurements');
      measurements.firstElementChild.style.minWidth = (210 + block.columns.length * 164) + 'px';
      section.append(block.independent ? wrap('details', 'box', el('summary', '', block.heading), measurements) :
        wrap('section', 'box', wrap('div', 'section-head', el('h3', '', block.heading)), measurements));
    }
  }
  function metricsView(stats) {
    const scope = data.selection;
    const details = [tr('viewArms') + ' ' + scope.arms.length + '/' + scope.totalArms,
      tr('viewMetrics') + ' ' + scope.metrics.length + '/' + scope.totalMetrics, tr('viewBaseline') + ' · ' + scope.baselineName];
    const intro = wrap('div', 'intro', el('h2', '', tr('viewSummary')), el('p', '', details.join(' · ')));
    if (scope.arms.length < scope.totalArms || scope.metrics.length < scope.totalMetrics) intro.append(el('p', '', tr('viewFootnote')));
    if (stats.runs > 1) intro.append(el('p', '', tr('viewMethod')));
    const section = wrap('section', '', intro);
    appendMeasurements(section, measurementTables(stats.measurements, stats.runs > 1));
    return section;
  }
  function summary(stats) {
    const info = heading(tr('pivotTitle'), tr('pubMethod'));
    const choose = controls(tr('pubLens'), Object.entries(axes).map(([id, key]) => [id, tr(key)]), axis, id => axis = id, 'switcher');
    const view = stats.pivots[axis];
    const rows = view.rows.map(r => [wrap('div', '', r.displayName, trust(r.trust)), ...r.cells.map(cell => {
      if (!cell) return '—';
      const fill = el('i');
      fill.style.width = (cell.rate * 100) + '%';
      return wrap('div', '', wrap('span', 'rate-line', fill), el('strong', 'percent', pct(cell.rate)),
        el('small', '', fmt(cell.passed) + ' / ' + fmt(cell.total)));
    })]);
    return wrap('section', 'box pivot', wrap('div', 'section-head', info, choose),
      table(tr(axes[axis]), [tr('pubWorkflow'), ...view.columns], rows));
  }
  function paired(stats) {
    const rows = stats.pairs.map(({ label, stats: s }) => [label, fmt(s.n), pct(s.delta),
      s.p.toPrecision(3) + (s.significant ? ' *' : ' n.s.'), '[' + s.ci.map(pct).join(', ') + ']']);
    return wrap('section', 'box', wrap('div', 'section-head', heading(tr('pairedTests'), tr('pubTestNote'))),
      table(tr('pairedTests'), [tr('pubWorkflow'), tr('analysisSample'), 'Δ', 'McNemar p', '95% CI'], rows));
  }
  function plots(stats) {
    const charts = el('div', 'plots');
    const keys = [['horizonSurvival', 'pubSurviveHelp'], ['paretoTitle', 'pubParetoHelp'], ['maintenanceTax', 'pubEvolutionHelp']];
    let hasTaxPlot = false;
    [0, 2, 1].forEach((index, i) => {
      const template = byId('plot-' + group + '-' + index);
      if (!template) return;
      if (index === 1) hasTaxPlot = true;
      const [title, help] = keys[i], plot = template.content.firstElementChild.cloneNode(true);
      for (const label of plot.querySelectorAll('[data-label]')) label.textContent = tr(label.dataset.label);
      plot.setAttribute('aria-label', tr(title));
      const note = tr(help) + (index === 1 ? ' ' + tr('pubMedianNote') : '');
      charts.append(wrap('figure', '', el('h3', '', tr(title)), el('figcaption', '', note), scroll(plot, tr(title))));
    });
    if (!charts.childElementCount) return document.createDocumentFragment();
    let max = 0;
    for (const s of stats.series) if (s.survival.length - 1 > max) max = s.survival.length - 1;
    const horizon = Array.from({ length: max }, (_, i) => [fmt(i + 1), ...stats.series.map(s => pct(s.survival[i + 1]?.rate))]);
    const points = stats.series.flatMap(s => s.points.map(p => [s.displayName, el('code', '', p.id), fmt(p.x), pct(p.y)]));
    const details = wrap('details', 'box', el('summary', '', tr('pubTableView')));
    const selectedMetrics = data.selection && new Set(data.selection.metrics);
    const selected = id => !selectedMetrics || selectedMetrics.has(id);
    const fields = [
      ['tokenMultiplier', 'token', tr('pubTokensFactor'), ratio],
      ['timeMultiplier', 'time', tr('pubTimeFactor'), ratio],
      ['blastRadius', 'radius', tr('blastRadius'), fmt],
      ['selfReworkChurn', 'churn', tr('selfChurn'), pct],
    ].filter(([id]) => selected(id));
    if (hasTaxPlot && fields.length && stats.series.some(s => fields.some(([, prop]) => s[prop] != null))) {
      details.append(table(tr('maintenanceTax'),
        [tr('pubWorkflow'), ...fields.map(([, , label]) => label)],
        stats.series.map(s => [s.displayName, ...fields.map(([, prop, , render]) => render(s[prop]))])));
    }
    if (horizon.length) details.append(table(tr('horizonSurvival'), [tr('pubTask'), ...stats.series.map(s => s.displayName)], horizon));
    if (points.length) details.append(table(tr('paretoTitle'), [tr('pubWorkflow'), tr('pubEvidence'), tr('pubTokenPerTask'), tr('pubRate')], points));
    const section = wrap('section', '', wrap('div', 'intro', el('h2', '', tr('analysisTitle'))), charts);
    if (details.childElementCount > 1) section.append(details);
    return section;
  }
  function verification(run) {
    const feedback = el('span', 'message');
    feedback.setAttribute('role', 'status');
    const command = el('code', 'command', run.verify);
    const more = wrap('details', '', el('summary', '', tr('pubCheckTitle')), el('p', '', tr('pubCopyHelp')), command);
    const copy = button(tr('pubVerify'), async () => {
      try {
        await navigator.clipboard.writeText(run.verify);
        feedback.textContent = tr('pubCopied');
      } catch {
        // Select the command for manual copying when clipboard access is denied.
        more.open = true;
        const range = new Range();
        range.selectNodeContents(command);
        window.getSelection()?.removeAllRanges();
        window.getSelection()?.addRange(range);
        feedback.textContent = tr('pubVerifyFallback');
      }
    }, 'copy');
    const box = wrap('div', 'verification', wrap('div', 'actions', copy, feedback), more);
    box.append(el('code', '', tr('proofSet') + ' · SHA-256 · ' + run.trackDigest));
    if (run.sha) box.append(el('code', '', tr('proofDigest') + ' · ' + run.sha));
    return box;
  }
  function runDetails(run, open) {
    const title = wrap('div', 'line', el('strong', '', run.title), el('code', '', run.trackLabel),
      el('code', '', run.model), el('small', '', run.profile ?? '—'),
      el('code', '', [run.harness, run.harnessVersion].filter(Boolean).join(' · ')));
    const matrix = run.arms.some(arm => arm.passed != null);
    const summary = wrap('summary', '', title, trust(run.trust), el('span', 'hint', tr(matrix ? 'pubOpenRun' : 'viewPerRun')));
    const details = wrap('details', 'run-block', summary);
    details.dataset.run = run.id;
    details.open = open;
    const observations = wrap('div', 'verification', el('code', '', run.id + (run.release ? ' · ' + run.release : '')),
      el('span', '', tr('pubAutomated') + ' · ' + tr(run.auto ? 'autoOn' : 'autoOff') + ' (' + fmt(run.approvals) + ')' +
        (run.corrections ? ' · ' + tr('branchApplied') : '')));
    const rows = run.tasks.map((task, i) => [el('code', '', task), ...run.arms.map(arm => {
      const v = arm.tasks[i];
      if (!v) return '—';
      const tag = el('span', 'status ' + (v.state === 'pubPassed' ? 'pass' : v.state === 'pubFailed' ? 'fail' : ''), tr(v.state));
      const cell = wrap('div', '', tag);
      if (v.expected) cell.append(el('small', '', fmt(v.assertions) + ' / ' + fmt(v.expected)));
      if (v.regressions) cell.append(el('small', '', tr('regression') + ' · ' + fmt(v.regressions)));
      return cell;
    })]);
    const headers = [tr('pubTask'), ...run.arms.map(a => wrap('div', '', a.name, el('small', '', ' · ' + fmt(a.passed) + ' / ' + fmt(a.total))))];
    if (run.audit) observations.append(el('span', '', tr('fairness') + ' · ' + tr(run.audit)));
    details.append(observations);
    if (matrix) details.append(wrap('div', 'run-matrix', wrap('div', 'result-info', el('h3', '', tr('matrixTitle'))), rows.length ?
      table(tr('matrixTitle'), headers, rows) : el('p', 'result-info', tr('pubDataMissing'))));
    if (run.measurements !== undefined) {
      const values = wrap('div', 'run-values');
      const update = () => {
        if (!details.open) values.replaceChildren();
        else if (!values.childElementCount) appendMeasurements(values, measurementTables(run.measurements, false));
      };
      details.addEventListener('toggle', update);
      update();
      details.append(values);
    }
    const causes = run.arms.flatMap(a => (a.regressions ?? []).map(pair => [a.name, pair.join(' → ')]));
    if (causes.length) details.append(table(tr('regCauses'), [tr('pubWorkflow'), tr('regCauses')], causes));
    details.append(verification(run));
    return details;
  }
  function theme() {
    root.classList.toggle('dark', dark);
    const b = byId('theme');
    b.setAttribute('aria-pressed', String(dark));
    b.title = tr('pubTheme');
    b.setAttribute('aria-label', tr('pubTheme'));
  }
  function render() {
    const stats = data.groups[group], main = byId('results');
    const expanded = new Set([...document.querySelectorAll('.run-block[open]')].map(d => d.dataset.run));
    root.lang = locale;
    document.title = 'DayTwoBench · ' + tr('pubStudy');
    byId('skip').textContent = tr('pubSkip');
    theme();
    const languagesBox = byId('languages');
    languagesBox.setAttribute('aria-label', tr('pubLanguage'));
    for (const b of languagesBox.children) b.setAttribute('aria-pressed', String(b.lang === locale));
    const match = el('span', 'badge ' + (stats.matched ? '' : 'mixed'), tr(stats.matched ? 'matchedSetup' : 'mixedSetup'));
    const badges = wrap('div', 'badges', match, trust(stats.trust));
    const title = wrap('div', '', el('h1', '', tr('pubStudy')), badges);
    const metrics = el('dl', 'metrics');
    for (const [name, v] of [['pubRuns', stats.runs], ['pubTracks', group ? 1 : data.sets.length], ['pubWorkflows', stats.standings.length]]) {
      metrics.append(wrap('div', '', el('dt', '', tr(name)), el('dd', '', fmt(v))));
    }
    main.replaceChildren(wrap('div', 'title', title, metrics));
    if (data.sets.length > 1) main.append(controls(tr('pubSelection'), data.groups.map((g, i) => [i, g.id ?? tr('pubAll')]), group, v => group = v, 'filters'));
    const scope = data.selection;
    const focused = scope && (scope.metrics.length < scope.totalMetrics || scope.arms.length < scope.totalArms);
    if (focused) main.append(metricsView(stats));
    if (stats.pivots && stats.standings.length) main.append(summary(stats));
    main.append(plots(stats));
    if (stats.pairs.length) main.append(paired(stats));
    if (!focused && scope) main.append(metricsView(stats));
    const evidence = wrap('section', '', wrap('div', 'intro', el('h2', '', tr('pubDetails')), el('p', '', tr('pubCopyHelp'))));
    for (const r of data.runs) if (!group || r.setKey === stats.key) evidence.append(runDetails(r, expanded.has(r.id)));
    main.append(evidence);
  }
  for (const [id, text] of Object.entries(languages)) {
    const b = button(text, () => { locale = id; render(); });
    b.lang = id;
    byId('languages').append(b);
  }
  byId('theme').addEventListener('click', () => { dark = !dark; theme(); });
  render();
})();
