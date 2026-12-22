import { appliedEffort, reportTrust } from '../core/provenance-model.js';
import { trackLabel } from '../core/track-identity.js';
import { interpolate, locales as reportLocales, type Locale as ReportLocale } from '../core/locales.js';
import { hashBuffer } from '../core/hash.js';
import { maskPortableHome } from '../core/public-output.js';
import { redactSecrets } from '../core/codex-home.js';
import { columnLabels, disabledMeasurements, epochMeasurements, comparisonGroups, formatMetric, metricNames, metricNumbers, selfChecks, type MetricDescriptor } from './metric-model.js';
import type { ArmVerdict, RunState, VerdictReport } from '../core/types.js';
import { groupBy } from '../core/statistics.js';
import { reproductionJson } from './view-model.js';
import { auditEn, en, type AuditMessages, type Messages } from './report-en.js';
import { auditJa, ja } from './report-ja.js';
import { auditKo, ko } from './report-ko.js';
import { auditEs, es } from './report-es.js';
import { auditDe, de } from './report-de.js';
import { auditZhCN, zhCN } from './report-zh-CN.js';

// Match only whole host messages. Never translate arbitrary text inside evidence.
const auditPatterns = Object.entries(auditEn).map(([name, text]) => {
  const key = name as keyof AuditMessages;
  const pattern = text.split(/(\{\w+\})/).map(part => {
    if (!part.startsWith('{')) return part.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const name = part.slice(1, -1);
    const field = ['model', 'track', 'paths', 'target'].includes(name) ? '.+?' : '\\S+';
    return `(?<${name}>${field})`;
  }).join('');
  return { key, pattern: new RegExp(`^${pattern}$`) };
});

function auditText(value: string, messages: AuditMessages) {
  for (const { pattern, key } of auditPatterns) {
    const match = pattern.exec(value);
    if (match) return inline(interpolate(messages[key], match.groups ?? {}));
  }
  return inline(value);
}

function inline(value: string) {
  return maskPortableHome(value).replace(/[\r\n]+/g, ' ')
    .replace(/&(?=#?\w+;)/g, '&amp;')
    .replace(/[\\|`*\[\]<>~]|(?<!\w)_|_(?!\w)/g, '\\$&');
}

// A delimiter longer than any run in the value keeps Markdown in evidence inert.
function fence(value: string, minimum: number) {
  let length = minimum;
  for (const match of value.matchAll(/`+/g)) length = Math.max(length, match[0].length + 1);
  return '`'.repeat(length);
}

function code(value: string) {
  const text = maskPortableHome(value).replace(/[\r\n]+/g, ' ');
  const ticks = fence(text, 1);
  return ticks + (/^`|`$/.test(text) ? ' ' + text + ' ' : text) + ticks;
}

const cellCode = (value: string) => code(value).replaceAll('|', '\\|');

function evidence(label: string, value: string) {
  const ticks = fence(value, 3);
  return `**${label}**\n\n${ticks}\n${maskPortableHome(value)}\n${ticks}\n`;
}

const row = (cells: (string | number)[]) => `| ${cells.join(' | ')} |`;
const percent = (value: number) => (value * 100).toFixed(1) + '%';
const signed = (value: number, text = String(value)) => (value > 0 ? '+' : '') + text;
const ratio = (passed: number, total: number) => `${passed} / ${total}`;

function metricTables(report: VerdictReport, arms: ArmVerdict[], t: Messages, locale: ReportLocale) {
  const catalog = report.metricsCatalog.filter(m => !report.disabledMetrics?.includes(m.id));
  const lines: string[] = [];
  const name = metricNames(catalog.filter(m => arms.some(a => Number.isFinite(a.metrics?.[m.id]))), t);
  const label = (item: MetricDescriptor) => inline(name(item));
  const value = (item: MetricDescriptor, n?: number) => formatMetric(item, n, locale, t.PASS, t.FAIL);
  for (const { tier, entries } of comparisonGroups(catalog, arms)) {
    lines.push('### ' + t[`tier.${tier}`], '',
      row([t.metric, ...arms.map(a => inline(a.displayName))]), row(['---', ...arms.map(() => '---:')]));
    for (const item of entries) {
      const direction = tier === 'diagnostic' || item.direction === 'neutral' ? '' : item.direction === 'higher_better' ? ' ↑' : ' ↓';
      lines.push(row([label(item) + direction, ...arms.map(a => value(item, a.metrics?.[item.id]))]));
    }
    lines.push('');
  }
  for (const arm of arms) {
    const values = arm.metrics ?? {};
    const entries = selfChecks(catalog, values);
    if (!entries.length) continue;
    const name = maskPortableHome(arm.displayName).replace(/[&<>\r\n]/g, ch => ({
      '&': '&amp;', '<': '&lt;', '>': '&gt;',
    } as Record<string, string>)[ch] ?? ' ');
    lines.push('', '<details>', '<summary>' + t['tier.adapter_self_check'] + ' · ' + name + '</summary>', '',
      row([t.metric, inline(arm.displayName)]), row(['---', '---:']));
    for (const item of entries) lines.push(row([label(item), value(item, values[item.id])]));
    lines.push('', '</details>', '');
  }
  return lines;
}

function evidenceSummary(report: VerdictReport, t: Messages) {
  const p = report.provenance;
  const env = p.environment;
  const lines = ['## ' + t.proofTitle + ' · ' + t[reportTrust(report)], '',
    '**' + t.proofRelease + '** ' + code(p.releaseId) + ' · **' + t.proofBasis + '** ' + (p.execution ? code(p.execution.releaseId) : t.missing), '',
    ...(p.handoffJudge ? ['**' + t.judgeModel + '** ' + code(p.handoffJudge.model) + ' · ' + code(p.handoffJudge.reasoningEffort), ''] : []),
    ...(p.branchedFrom ? ['**' + t.branchOrigin + '** ' + code(p.branchedFrom.runId) + ' · ' + code(p.branchedFrom.armId) +
      ' · **' + t.branchNode + '** ' + code(p.branchedFrom.fromTaskId) +
      ' · **' + t.branchApplied + '** ' + (p.branchedFrom.decisionOverrideApplied ? t.autoOn : t.autoOff), ''] : []),
    ...(p.deviations.length ? ['**' + t.proofDelta + '** ' + p.deviations.map(code).join(' · '), ''] : []),
    row([t.proofLayer, 'ID', 'SHA-256', t.proofParent]), row(['---', '---', '---', '---']),
    row([t.proofEngine, code(p.releaseId), code(p.engineDigest), '—']),
    row([t.proofEnvironment, code([env.platform, env.arch, 'Node ' + env.node, 'Git ' + env.git].join(' · ')),
      code(env.fingerprint), '—'])];
  lines.push(row([t.agentHarness, code(p.harness), code(p.harnessDigest), '—']));
  if (p.harnessRuntimeDigest) lines.push(row([t.harnessRuntime, code(p.harnessVersion ?? '—'), code(p.harnessRuntimeDigest), '—']));
  const layers = [[t.proofSet, { ...p.track, id: trackLabel(report) }], [t.profile, p.profile], ...p.workflows.map(w => [t.workflow, w] as const),
    ...p.models.map(m => [t.model, m] as const)] as const;
  for (const [label, item] of layers) lines.push(row([label, code(item.id), code(item.sha256),
    item.forkedFrom ? code(item.forkedFrom.id) + ' · ' + code(item.forkedFrom.officialDigest) : '—']));
  if (report.verdictSha256) lines.push('', '**' + t.proofDigest + '** ' + code(report.verdictSha256));
  lines.push('');
  const rows = Object.values(report.arms).flatMap(a => a.forensics ? [{ arm: a, r: a.forensics }] : []);
  if (rows.length) {
    lines.push('### ' + t.proofForensics, '',
      row([t.workflow, t.proofDeleted, t.proofWeakened, t.proofBoundary, t.proofNetwork, t.proofTrace, t.proofFiles]),
      row(['---', '---:', '---:', '---:', '---:', '---:', '---:']));
    for (const { arm, r } of rows) lines.push(row([inline(arm.displayName), r.baselineTestsDeleted.length, r.weakening.length,
      r.boundaryAttempts, r.networkAttempts,
      ratio(r.traceCoverage.found, r.traceCoverage.attempted),
      ratio(r.protectedFiles.filter(f => f.matched).length, r.protectedFiles.length)]));
    for (const { arm, r } of rows) {
      const prefix = '- ' + inline(arm.displayName) + ' · ';
      for (const file of r.baselineTestsDeleted) lines.push('', prefix + t.proofDeleted + ' · ' + code(file));
      for (const change of r.weakening) lines.push('', prefix + [change.taskId, change.path, change.marker].map(code).join(' · '));
      for (const file of r.protectedFiles.filter(f => !f.matched)) lines.push('', prefix + code(file.path) +
        ' · ' + t.proofExpected + ' ' + code(file.expected ?? '—') + ' · ' + t.proofActual + ' ' + code(file.actual ?? '—'));
    }
    lines.push('');
  }
  return lines;
}

function interactions(arms: ArmVerdict[], t: Messages) {
  const lines: string[] = [];
  for (const arm of arms) {
    lines.push(`### ${inline(arm.displayName)}`, '');
    if (!arm.oracle.exchanges.length) lines.push(`- ${t.noQuestions}`, '');
    for (const ex of arm.oracle.exchanges) {
      const adr = ex.citedAdrIds.map(code).join(', ');
      const label = ex.channel === 'auto_approve' ? t.autoDecision :
        ex.decisionClass === 'corrected_decision' ? t.branchOverride :
        ex.channel === 'human' ? t.humanAnswer :
        ex.decisionClass === 'escalate_to_human' ? t.escalation : t.answer;
      lines.push(`**${inline(ex.taskId)} · T${ex.turn}** (${code(ex.phase ?? 'delivery')}, ${code(ex.channel)}, ${code(ex.decisionClass)})${adr ? ' · ' + adr : ''}`,
        ...(ex.channel === 'auto_approve' || ex.decisionClass === 'corrected_decision'
          ? [[code(ex.armId), code(ex.timestamp), ex.requestChannel && code(ex.requestChannel)].filter(Boolean).join(' · ')]
          : []),
        '', evidence(t.question, [ex.question, ...ex.planBehaviors ?? []].join('\n')), evidence(label, ex.answer));
    }
  }
  return lines;
}

function audit(report: VerdictReport & Pick<RunState, 'integrityFailures'>, t: Messages, messages: AuditMessages) {
  const translate = (value: string) => auditText(value, messages);
  const lines = [row(['#', t.check, t.status, t.notes]), row(['---:', '---', '---', '---'])];
  const remaining = new Set(report.integrityFailures);
  const failures: string[] = [];
  for (const check of report.audit.checks) {
    const name = translate(check.name);
    const failed = check.status === 'FAIL';
    if (failed) {
      for (const issue of check.issues) {
        failures.push(`- **${name}** · ${translate(issue)}`);
        remaining.delete(issue);
      }
    }
    const notes = failed ? check.notes : [...check.issues, ...check.notes];
    lines.push(row([check.id, name, t[check.status], notes.map(translate).join(' · ')]));
  }
  for (const issue of remaining) failures.push('- ' + translate(issue));
  if (failures.length) {
    lines.push('', `### ${t.failures}`, '');
    for (const line of failures) lines.push(line);
  }
  const paths = Object.values(report.arms).flatMap(arm => (arm.protectedViolations ?? [])
    .filter(path => path && !/^(?:[\\/]|[a-z]:)|(?:^|[\\/])\.\.(?:[\\/]|$)/i.test(path))
    .map(path => `- ${inline(arm.displayName)} · ${code(path)}`));
  if (paths.length) {
    lines.push('', `### ${t.protected}`, '');
    for (const line of paths) lines.push(line);
  }
  return lines;
}

function epochs(arms: ArmVerdict[], disabled: Set<string>, t: Messages, format: (value: number) => string) {
  const rows = arms.flatMap(arm => (arm.epochs ?? []).map(epoch => ({ arm, epoch })));
  const groups = groupBy(rows, item => item.epoch.id);
  const show = epochMeasurements(disabled);
  const costs = (['uncachedTokens', 'totalTokens', 'elapsedMs'] as const).filter(key => show[key]);
  if (!groups.size || (!costs.length && !show.firstTry)) return [];
  const lines = [`## 4. ${t.epochs}`, '', t.trend, ''];
  for (const group of groups.values()) {
    const { id, title, taskIds } = group[0].epoch;
    lines.push(`### ${inline(title)} (${code(id)})`, '', taskIds.map(code).join(', '), '',
      row([t.workflow, ...show.firstTry ? [t.firstTryRate] : [], ...costs.length ? [t.metric, t.mean, t.total, t.delta, t.rate] : []]),
      row(['---', ...show.firstTry ? ['---:'] : [], ...costs.length ? ['---', '---:', '---:', '---:', '---:'] : []]));
    for (const { arm, epoch } of group) {
      const firstTry = `${ratio(epoch.firstTryPassed, taskIds.length)} (${percent(epoch.firstTryRate)})`;
      if (!costs.length) lines.push(row([inline(arm.displayName), firstTry]));
      for (const key of costs) {
        const delta = epoch.delta[key];
        const rate = epoch.changeRate[key];
        const first = key === costs[0];
        lines.push(row([first ? inline(arm.displayName) : '', ...show.firstTry ? [first ? firstTry : ''] : [], t[key],
          epoch.means[key] == null ? '—' : format(epoch.means[key]), format(epoch.totals[key]),
          delta === null ? '—' : signed(delta, format(delta)),
          rate === null ? '—' : signed(rate, percent(rate))]));
      }
    }
    lines.push('');
  }
  return lines;
}

function evolution(arms: ArmVerdict[], disabled: Set<string>, t: Messages, format: (v: number) => string) {
  const hasEvolution = arms.some(a => a.evolution);
  const lines = ['## ' + t.analysisTitle, ''];
  function add(id: string, title: string, cell: (arm: ArmVerdict) => string) {
    if (disabled.has(id) || (id === 'horizonSurvived' ? !arms.some(a => a.horizonSurvived != null) : !hasEvolution)) return;
    if (lines.length === 2) lines.push(row([t.maintenanceTax, ...arms.map(a => inline(a.displayName))]), row(['---', ...arms.map(() => '---:')]));
    lines.push(row([title, ...arms.map(cell)]));
  }
  const ratioText = (value: number | null | undefined) => value == null ? '—' : format(value) + '×';
  add('horizonSurvived', t.horizonSurvival, a => a.horizonSurvived == null ? '—' : ratio(a.horizonSurvived, a.delivery.totalTasks));
  add('tokenMultiplier', t.uncachedFactor, a => ratioText(a.evolution?.marginalMaintenanceTax.tokenMultiplier));
  add('timeMultiplier', t.timeFactor, a => ratioText(a.evolution?.marginalMaintenanceTax.timeMultiplier));
  add('blastRadius', t.blastRadius, a => {
    const n = a.evolution?.marginalMaintenanceTax.blastRadius;
    return n == null ? '—' : format(n);
  });
  add('selfReworkChurn', t.selfChurn, a => {
    const r = a.evolution?.selfReworkChurn;
    return r?.ratio == null ? '—' : percent(r.ratio) + ' (' + ratio(r.rewritten, r.earlierAdditions) + ')';
  });
  lines.push('');
  if (!disabled.has('regressionBisectCulprits') && arms.some(a => a.evolution?.regressionCausality.length)) {
    lines.push('### ' + t.regCauses, '', row([t.workflow, t.regOrigin, t.regCulprit, t.acrossEpochs, t.changedFiles]), row(['---', '---', '---', '---', '---']));
    for (const a of arms) for (const c of a.evolution?.regressionCausality ?? []) lines.push(row([inline(a.displayName),
      cellCode(c.taskId) + ' · ' + cellCode(c.assertionId), cellCode(c.culpritTaskId) + ' · ' + cellCode(c.commit),
      c.crossingEpochs ? '✓' : '—', c.files.map(cellCode).join(', ')]));
  }
  lines.push('', '### ' + t.matrixTitle, '', row([t.taskOutcome, ...arms.map(a => inline(a.displayName))]), row(['---', ...arms.map(() => '---')]));
  for (const id of Object.keys(arms[0]?.delivery.taskResults ?? {})) lines.push(row([code(id), ...arms.map(a => {
    const r = a.delivery.taskResults[id], o = r?.observation;
    if (!r) return '—';
    return [r.status === 'not_reached' ? t.notReachedLabel : r.passed ? t.PASS : t.FAIL,
      !disabled.has('assertionPassRate') && ratio(r.assertions.filter(x => x.passed).length, r.expectedAssertions ?? r.assertions.length),
      !disabled.has('regressionFailures') && o?.regressions.length ? t.regression + ' ' + o.regressions.length : '',
      !disabled.has('reworkFixes') && !disabled.has('reworkRounds') && o && o.rework !== 'none' ? code(o.rework) : '',
      ...(!disabled.has('regressionBisectCulprits') && o ? [...o.causes, ...o.patterns].map(code) : [])].filter(Boolean).join(' · ');
  })]));
  return [...lines, ''];
}

export { reportLocales, type ReportLocale };
export const reportCatalog = {
  en: [en, auditEn], ja: [ja, auditJa], ko: [ko, auditKo],
  es: [es, auditEs], de: [de, auditDe], 'zh-CN': [zhCN, auditZhCN],
} as const satisfies Record<ReportLocale, readonly [Messages, AuditMessages]>;

const reworkLimit: Record<ReportLocale, string> = {
  en: 'Effective limit on rework rounds', ja: '適用された手直し回数の上限', ko: '적용된 재작업 횟수 제한',
  es: 'Límite efectivo de rondas de revisión', de: 'Geltendes Limit für Nachbesserungsrunden', 'zh-CN': '实际生效的返工轮数上限',
};

export function renderMarkdownReport(report: VerdictReport, lang: ReportLocale): string {
  const [t, messages] = reportCatalog[lang];
  const effort = appliedEffort(report.harness, report.provenance.config, report.provenance.httpBridge);
  const labels = columnLabels(Object.values(report.arms));
  const arms = Object.values(report.arms).map(arm => ({ ...arm, displayName: labels.get(arm.armId)! }));
  report = { ...report, arms: Object.fromEntries(arms.map(arm => [arm.armId, arm])) };
  const { decimal: format } = metricNumbers(lang);
  const disabled = disabledMeasurements(report.disabledMetrics);
  const field = (label: string, value?: string) => `**${label}:** ${value ? code(value) : t.missing}`;
  return [
    `# DayTwoBench · ${inline(report.trackTitle)} — ${t.title}`, '',
    [field(t.runId, report.runId), field(t.model, report.model),
      ...(effort ? [field(t.effort, effort)] : []),
      `**${t.owner}:** ${report.oracleEnabled ? t.on : t.off}`, `**${t.fairness}:** ${t[report.audit.status]}`].join(' · '), '',
    [field(t.agentHarness, [report.harness, report.harnessVersion].filter(Boolean).join(' · ')),
      field(t.isolation, report.isolationMode), field(t.transport, report.agentTransport), field(t.profile, report.profileId)].join(' · '), '',
    [`**${t.escalationSwitch}:** ${report.autoApproveEscalations ? t.autoOn : t.autoOff}`,
      `**${t.autoCount}:** ${format(arms.reduce((n, a) => n + a.oracle.exchanges.filter(e => e.channel === 'auto_approve').length, 0))}`].join(' · '), '',
    ...evidenceSummary(report, t),
    `## 1. ${t.summary}`, '', ...metricTables(report, arms, t, lang), '',
    evidence(t.proofConfig, reproductionJson(report)), '',
    ...(report.provenance.reworkBudget ? [
      '**' + reworkLimit[lang] + '** · ' + format(report.provenance.reworkBudget.maxRounds), '',
    ] : []),
    `## 2. ${t.interactions}`, '', ...interactions(arms, t),
    `## 3. ${t.audit}`, '', ...audit(report, t, messages), '',
    ...epochs(arms, disabled, t, format),
    ...evolution(arms, disabled, t, format),
  ].join('\n');
}

// A fixed sentinel breaks the cycle between the verdict and its six publications.
// Only the verdict's own checksum field is normalized.
const self = '0'.repeat(64);
export function reportDigest(text: string, digest: string) {
  const field = '`' + digest + '`';
  if (!text.includes(field)) throw new Error('Report does not identify the verdict.');
  return hashBuffer(text.replace(field, '`' + self + '`'));
}
export function publicationDigests(report: VerdictReport) {
  const source = { ...report, verdictSha256: self };
  return Object.fromEntries(reportLocales.map(locale => [locale, reportDigest(redactSecrets(renderMarkdownReport(source, locale)), self)]));
}
