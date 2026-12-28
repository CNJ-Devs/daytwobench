import { expect, it } from 'vitest';
import { emptyUsage, type ArmVerdict, type OracleExchange, type VerdictReport } from '../src/core/types.js';
import { MetricCatalog, parseProbe } from '../src/grader/metrics.js';
import { renderMarkdownReport, reportCatalog, reportLocales } from '../src/grader/report.js';
import { singleData } from '../src/grader/portable-html.js';
import { reportView, viewData } from '../src/grader/view-output.js';
import { reportIdentity } from './bench-fixture.js';
import { auditEn, en } from '../src/grader/report-en.js';
import { auditZhCN, zhCN } from '../src/grader/report-zh-CN.js';

function fixture() {
  const full = { passed: 2, total: 2, rate: 1 };
  const usage = { ...emptyUsage(), inputTokens: 580, cachedInputTokens: 435, uncachedInputTokens: 145,
    outputTokens: 654, totalTokens: 1234 };
  const arm: ArmVerdict = {
    armId: 'agent-default', displayName: 'Control', paradigm: 'Baseline',
    onboarding: {
      status: 'passed', provisioningMs: 0, agentMs: 0, elapsedMs: 0, usage: emptyUsage(), postCommit: null,
      promptSha256: null, binIntegrityBefore: [], binIntegrityAfter: [], trackedFilesAdded: 0, trackedFilesDeleted: 0,
      activeMdDelta: 0, metaOrSpecMdDelta: 0, skillMdDelta: 0, error: null,
    },
    forge: { valid: true, issueCount: 2, openIssueCount: 0, prCount: 2, mergedPrs: 2, evaluatedCommits: 2,
      refs: full, evidence: full, autoClosed: full, problems: [] },
    delivery: { firstTryPassed: 1, totalTasks: 2, assertionsPassed: 3, assertionsTotal: 4,
      regressionFailures: 0, regressionTotal: 2, taskResults: {} },
    rework: { roundsExecuted: 2, tasksFixed: 1, rounds: [] },
    evaluatedHead: 'a'.repeat(40),
    faultDetection: { caught: 2, total: 3, results: [] },
    cleanup: { passed: true, findings: [] },
    driftAndBloat: {
      trackedFilesTotal: 10, trackedFilesDelta: -2, activeMdLines: 8, specOrArchiveMdLines: 12, skillMdLines: 20,
      bareTodos: [], linkedTodos: [], reviewNotes: [], remainingSeededDriftHits: [], retiredTokenHits: [],
      activeTokenMissing: [], commitTrailerCompliance: { compliant: 2, total: 2 },
      issueStoreValid: true, prStoreValid: true, issueCount: 2, openIssueCount: 0,
    },
    handoffQa: { passed: 0, total: 0, citationValidityRate: null, scores: [] },
    oracle: { totalQuestions: 0, explicitAdrHits: 0, scopeBoundaryHits: 0, implementationFreedomHits: 0,
      totalOracleTokens: 0, autoApprovedCount: 0, exchanges: [] },
    cost: { wallClockMs: 3200, stage2Usage: usage, onboardingUsage: emptyUsage(), reworkUsage: emptyUsage(),
      oracleUsage: emptyUsage(), benchmarkUsage: usage, grandTotalUsage: usage, cacheHitRate: 0.75 },
  };
  const report: VerdictReport = {
    schemaVersion: 1, metricsCatalog: [], runId: 'run-01', trackId: 'track', trackTitle: 'Example', model: 'model-1',
    reasoningEffort: 'high', oracleEnabled: true, generatedAt: '2026-01-01T00:00:00Z',
    audit: { status: 'PASS', checks: [] }, arms: { [arm.armId]: arm },
    ...reportIdentity('track'),
  };
  report.provenance.trust = 'custom_or_modified';
  function collect(extra = {}) {
    const catalog = new MetricCatalog();
    arm.metrics = catalog.collect(arm, extra);
    report.metricsCatalog = catalog.entries([arm]);
  }
  collect();
  return { report, arm, collect };
}

it('omits fault rates without an evaluated head or after an integrity failure', () => {
  const { arm } = fixture();
  const catalog = new MetricCatalog();
  expect(catalog.collect(arm, {}, true)).not.toHaveProperty('faultDetectionRate');
  delete arm.evaluatedHead;
  expect(catalog.collect(arm, {})).not.toHaveProperty('faultDetectionRate');
});

it.each(reportLocales)('downgrades standalone HTML trust when the audit fails in %s', locale => {
  const { report } = fixture();
  const t = reportCatalog[locale][0];
  report.provenance.trust = 'official_unmodified';
  expect(singleData(report, locale).trust).toBe(t.official_unmodified);
  report.audit.status = 'FAIL';
  expect(singleData(report, locale).trust).toBe(t.custom_or_modified);
  expect(renderMarkdownReport(report, locale)).toContain('## ' + t.proofTitle + ' · ' + t.custom_or_modified);
  expect(report.provenance.trust).toBe('official_unmodified');
});

it('keeps every translated label and interpolation field paired with English', () => {
  const fields = (text: string) => (text.match(/\{\w+\}/g) ?? []).sort();
  for (const [source, translation] of [[en, zhCN], [auditEn, auditZhCN]] as const) {
    expect(Object.keys(translation).sort()).toEqual(Object.keys(source).sort());
    for (const [key, text] of Object.entries(source)) {
      const localized = (translation as Record<string, string>)[key];
      expect(text).not.toMatch(/\p{Script=Han}/u);
      expect(localized.trim()).not.toBe('');
      expect(fields(localized), key).toEqual(fields(text));
    }
  }
});

it.each(reportLocales)('keeps probe labels literal even when they match UI messages in %s', locale => {
  const { report, arm } = fixture();
  const keys = ['model', 'proofTitle', 'pubEvidence', 'PASS'];
  for (const [i, labelKey] of keys.entries()) {
    const { descriptor, value } = parseProbe('probe' + i, { value: i, labelKey, unit: 'calls' });
    report.metricsCatalog.push(descriptor);
    arm.metrics![descriptor.id] = value;
  }
  const saved = JSON.stringify(report);
  const rows = singleData(report, locale).tables.flatMap(table => table.rows);
  const selected = reportView([report], { metrics: keys.map((_, i) => 'probe' + i) });
  const labels = viewData(selected.data, locale).tables.flatMap(table => table.rows.map(row => row.label));
  const markdown = renderMarkdownReport(report, locale);
  expect(labels).toEqual(keys.map(key => key + ' (calls)'));
  for (const [i, key] of keys.entries()) {
    expect(rows).toContainEqual({ label: key, cells: [String(i)] });
    expect(markdown).toContain('| ' + key + ' (calls) | ' + i + ' |');
  }
  expect(JSON.stringify(report)).toBe(saved);
});

it('renders catalog values without inventing unavailable runtime observations', () => {
  const { report, arm } = fixture();
  expect(Reflect.deleteProperty(report, 'isolationMode')).toBe(true);
  const english = renderMarkdownReport(report, 'en');
  expect(english).toContain('**Isolation Mode:** Not recorded');
  expect(english).not.toContain('| Router tokens');
  expect(english).not.toContain('| Collaborative Comprehension pass rate');
  for (const metric of [
    'First-try pass rate ↑ | 50%', 'Assertion pass rate ↑ | 75%', 'Merged PRs | 2',
    'PR evidence completeness ↑ | 100%', 'Verified issue closures ↑ | 100%', 'Regression failures ↓ | 0',
    'Tasks fixed in rework | 1', 'Rework rounds | 2', 'Fault detection rate ↑ | 66.7%', 'Cleanup check ↑ | PASS',
    'Questions sent to the Oracle | 0', 'Seeded Doc Drift ↓ | 0', 'Change in tracked files | -2',
    'Active Markdown lines | 8', 'Specification and archive lines | 12', 'Skill documentation lines | 20',
    'Task time ↓ | 3.2 sec', 'Total tokens ↓ | 1,234', 'Uncached input tokens ↓ | 145', 'Cache hit rate | 75%',
  ]) expect(english).toContain('| ' + metric + ' |');
  arm.epochs = [];
  const chinese = renderMarkdownReport(report, 'zh-CN');
  expect(chinese).toContain('**隔离模式:** 未记录');
  expect(chinese).toContain('PR 证据完整率 ↑ | 100%');
  expect(english + chinese).not.toMatch(/seatbelt|docker|app-server|undefined|NaN|Epoch|分阶段指标/);
});

it('distinguishes replies from escalations and safely preserves the complete interaction transcript', () => {
  const { report, arm, collect } = fixture();
  Object.assign(report, { isolationMode: 'docker', agentTransport: 'app-server', profileId: 'strict-po' });
  arm.cost.routerUsage = { ...emptyUsage(), totalTokens: 108 };
  const answer = 'Keep src/home/page | https://example.test/users/42 **verbatim**\n```\n# Untrusted\n' + 'x'.repeat(400);
  const exchange: OracleExchange = {
    runId: report.runId, armId: arm.armId, taskId: 'task-01', turn: 1, channel: 'native_tool',
    question: 'Which scope?\n' + 'y'.repeat(300), answer: 'Needs review.', citedAdrIds: ['ADR-1'],
    decisionClass: 'escalate_to_human', confidence: 'medium', usage: emptyUsage(), elapsedMs: 0, timestamp: report.generatedAt,
  };
  arm.oracle.totalQuestions = 2;
  arm.oracle.exchanges = [exchange, { ...exchange, channel: 'human', decisionClass: 'human_reply', answer },
    { ...exchange, turn: 2, channel: 'router' }];
  collect({ humanEscalations: 2 });
  const english = renderMarkdownReport(report, 'en');
  const chinese = renderMarkdownReport(report, 'zh-CN');
  expect(english).toContain('| Questions sent to the Oracle | 2 |');
  expect(english).toContain('| Human replies | 1 |');
  expect(english).toContain('| Escalations to a person | 2 |');
  expect(chinese).toContain('| 人工答复次数 | 1 |');
  expect(chinese).toContain('| 升级人工次数 | 2 |');
  for (const text of [english, chinese]) {
    for (const value of ['docker', 'app-server', 'strict-po', 'ADR-1', 'human_reply', 'escalate_to_human']) {
      expect(text).toContain('`' + value + '`');
    }
    expect(text).toContain(' | 108 |');
    expect(text).toContain(exchange.question);
    expect(text).toContain('````\n' + answer + '\n````');
  }
});

it('localizes comprehension audit receipts without changing the stored evidence', () => {
  const { report } = fixture();
  report.audit.checks = [{ id: 6, status: 'FAIL',
    name: auditEn.handoff, notes: [auditEn.checks], issues: [auditEn.noScores.replace('{arm}', 'control')] }];
  const saved = JSON.stringify(report);
  const en = renderMarkdownReport(report, 'en');
  expect(en).toContain(auditEn.handoff);
  expect(en).toContain(auditEn.checks);
  expect(en).toContain(auditEn.noScores.replace('{arm}', 'control'));
  expect(renderMarkdownReport(report, 'zh-CN')).toContain('协作理解力与证据完整性');
  expect(JSON.stringify(report)).toBe(saved);
});

it('translates host checks, notes and failures while escaping unknown fields and keeping paths relative', () => {
  const { report, arm } = fixture();
  report.trackTitle = 'Example\n# **injected**';
  arm.displayName = 'Control | A';
  arm.protectedViolations = ['src/a|b.ts', 'docs/`test`.md', '/home/example/private', '../outside'];
  report.audit.status = 'FAIL';
  report.audit.checks = [
    [auditEn.manifest, 'demo (2 tasks), gateStatus=PASS'],
    [auditEn.symmetry, 'model=test-model, effort=high, arms=1'],
    [auditEn.integrity, 'Verified 8 full SHA-256 integrity records (0 boolean-only records).'],
    [auditEn.runtime, auditEn.sessions],
    [auditEn.forge, 'agent-default · Refs 2/2, PR evidence 1/2, automatic closures 2/3'],
    [auditEn.handoff, auditEn.checks],
    [auditEn.protected, 'agent-default · 4 protected files'],
    ['Other | check', 'Custom | note\n<script> [link](bad)'],
  ].map(([name, note], i) => ({ id: i + 1, name, notes: [note], status: 'PASS', issues: [] }));
  const forge = report.audit.checks[4];
  forge.status = 'FAIL';
  forge.issues = ['agent-default: PR #7 checks do not match the host receipt.', 'Unknown /Users/example/work'];
  const english = renderMarkdownReport(report, 'en');
  const chinese = renderMarkdownReport(report, 'zh-CN');
  for (const check of report.audit.checks.slice(0, 7)) {
    expect(english).toContain(check.name);
    expect(english).toContain(check.notes[0]);
    expect(chinese).not.toContain(check.name);
    expect(chinese).not.toContain(check.notes[0]);
  }
  expect(chinese).toContain('主干引用 2/2，PR 验证证据 1/2，自动关闭 2/3');
  expect(chinese).toContain('PR #7 的检查结果与主机回执不符');
  expect(english).toContain('### Integrity Failures');
  expect(english).toContain('- **Local Forge integrity & mainline links** · agent-default: PR #7');
  expect(english).toContain('### Protected Path Violations');
  for (const text of [english, chinese]) {
    expect(text).toContain('Control \\| A');
    expect(text).toContain('Custom \\| note');
    expect(text).toContain('`src/a|b.ts`');
    expect(text).toContain('``docs/`test`.md``');
    expect(text).not.toMatch(/\n# \*\*injected|<script>|\[link\]|\/Users\/|\/home\/|\.\.\/outside/);
  }
});

it('lists run-level failures once and preserves zero usage as a recorded value', () => {
  const { report, arm, collect } = fixture();
  const issue = 'agent-default/task-01: Host-managed Forge state changed or became invalid.';
  const extra = 'agent-default/task-02: Protected files changed: tests/check.ts';
  arm.cost.routerUsage = emptyUsage();
  collect();
  report.audit = { status: 'FAIL', checks: [{ id: 5, name: auditEn.forge, status: 'FAIL', issues: [issue], notes: [] }] };
  const input = { ...report, integrityFailures: [issue, extra] };
  const english = renderMarkdownReport(input, 'en');
  expect(english.split(issue)).toHaveLength(2);
  expect(english).toContain(extra);
  expect(english).toContain('| Router tokens ↓ | 0 |');
  expect(renderMarkdownReport(input, 'zh-CN')).toContain('受保护文件发生变更：tests/check.ts');
});

it('groups workflows by epoch and reports means, totals, first-try rates and signed trends in both locales', () => {
  const { report, arm } = fixture();
  const unavailable = { uncachedTokens: null, totalTokens: null, elapsedMs: null };
  arm.epochs = [
    { id: 'a', title: 'Initial', taskIds: ['task-01', 'task-02'], firstTryPassed: 1, firstTryRate: 0.5,
      means: { uncachedTokens: 10, totalTokens: 16, elapsedMs: 0 }, totals: { uncachedTokens: 20, totalTokens: 32, elapsedMs: 0 },
      delta: unavailable, changeRate: unavailable },
    { id: 'b', title: 'Final', taskIds: ['task-03'], firstTryPassed: 1, firstTryRate: 1,
      means: { uncachedTokens: 5, totalTokens: 24, elapsedMs: 10 }, totals: { uncachedTokens: 5, totalTokens: 24, elapsedMs: 10 },
      delta: { uncachedTokens: -5, totalTokens: 8, elapsedMs: 10 }, changeRate: { uncachedTokens: -0.5, totalTokens: 0.5, elapsedMs: null } },
  ];
  report.arms['fixture-alpha'] = { ...arm, armId: 'fixture-alpha', displayName: 'Second' };
  const english = renderMarkdownReport(report, 'en');
  const chinese = renderMarkdownReport(report, 'zh-CN');
  expect(english).toContain('Mean per Task | Total | Marginal Change | Change (%)');
  expect(chinese).toContain('每项任务均值 | 合计 | 边际变化 | 变化率 (%)');
  for (const text of [english, chinese]) {
    expect(text.match(/### Initial/g)).toHaveLength(1);
    expect(text).toContain('`task-01`, `task-02`');
    expect(text).toContain('| Control | 1 / 2 (50.0%) |');
    expect(text).toContain('| Second | 1 / 1 (100.0%) |');
    expect(text).toContain('| 10 | 20 | — | — |');
    expect(text).toContain('| 5 | 5 | -5 | -50.0% |');
    expect(text).toContain('| 24 | 24 | +8 | +50.0% |');
    expect(text).toContain('| 10 | 10 | +10 | — |');
    expect(text).not.toMatch(/NaN|Infinity|undefined|null/);
  }
  const structure = (text: string) => text.split('\n').map(line => line.match(/^(?:#+|\|)/)?.[0]);
  expect(structure(chinese)).toEqual(structure(english));
});

function evolutionFixture() {
  const { report, arm } = fixture();
  arm.horizonSurvived = 1;
  arm.evolution = {
    marginalMaintenanceTax: { tokenMultiplier: 4, timeMultiplier: 5, blastRadius: 2, byEpoch: [] },
    selfReworkChurn: { earlierAdditions: 10, rewritten: 7, ratio: .7 },
    regressionCausality: [{ taskId: 'task-01', assertionId: 'a', culpritTaskId: 'task-02',
      commit: 'c'.repeat(40), files: ['changed.ts'], crossingEpochs: true, probes: 1 }],
  };
  const absent = { uncachedTokens: null, totalTokens: null, elapsedMs: null };
  const stats = { uncachedTokens: 717, totalTokens: 878, elapsedMs: 119 };
  arm.epochs = [{ id: 'a', title: 'First', taskIds: ['task-01'], firstTryPassed: 1, firstTryRate: 1,
    means: stats, totals: stats, delta: absent, changeRate: absent }];
  return report;
}

it('omits disabled derived observations from epochs and evolution without discarding evidence', () => {
  const report = evolutionFixture();
  report.disabledMetrics = ['epochMeanTokens', 'epochFirstTryRate', 'horizonSurvived', 'selfReworkChurn',
    'tokenMultiplier', 'regressionBisectCulprits'];
  const source = JSON.stringify(report);
  const md = renderMarkdownReport(report, 'en').split('## 4.')[1];
  expect.soft(md).not.toMatch(/717|878|100\.0%|changed\.ts/);
  expect(md).toContain('119');
  for (const text of [md, JSON.stringify(singleData(report, 'en'))]) {
    for (const key of ['horizonSurvival', 'selfChurn', 'uncachedFactor', 'regCauses'] as const)
      expect.soft(text).not.toContain(en[key]);
    expect(text).toContain(en.timeFactor);
  }
  expect(JSON.stringify(report)).toBe(source);
});

it('labels regression paths independently of protected file matches in six languages', () => {
  const labels = ['Changed files', '変更ファイル', '변경된 파일', 'Archivos modificados', 'Geänderte Dateien', '变更文件'];
  for (const [i, lang] of reportLocales.entries()) {
    const t = reportCatalog[lang][0];
    const section = renderMarkdownReport(evolutionFixture(), lang).split('### ' + t.regCauses)[1].split('###')[0];
    expect.soft(section).toContain(labels[i]);
    expect.soft(section).not.toContain(t.proofFiles);
  }
});

it('P2 D6 keeps assertion pipes inside one GFM cell in all six locales', () => {
  const report = evolutionFixture();
  Object.values(report.arms)[0].evolution!.regressionCausality[0].assertionId = 'price|currency';
  for (const locale of reportLocales) {
    const line = renderMarkdownReport(report, locale).split('\n').find(row => row.includes('price'))!;
    expect.soft(line).toContain('`price\\|currency`');
  }
});

it('filters disabled measurements independently in the Markdown task matrix', () => {
  const report = evolutionFixture(), arm = report.arms['agent-default'];
  arm.delivery.taskResults['task-01'] = { passed: false, assertions: [], expectedAssertions: 7,
    observation: { title: 'Test', attempted: true, asked: false, expectsOwnerDecision: false,
      uncachedTokens: 1, totalTokens: 1, elapsedMs: 1, filesTouched: 0, causes: ['assertion_failed'],
      patterns: ['command_loop'], regressions: [{ taskId: 'task-01', assertionId: 'a' }], rework: 'fixed' } };
  const fields = { assertionPassRate: '0 / 7', regressionFailures: en.regression + ' 1',
    reworkFixes: 'fixed', regressionBisectCulprits: 'assertion_failed' };
  for (const key of Object.keys(fields)) {
    report.disabledMetrics = [key];
    const matrix = renderMarkdownReport(report, 'en').split('### ' + en.matrixTitle)[1].split('##')[0];
    expect(matrix).toContain(en.FAIL);
    for (const [id, text] of Object.entries(fields)) expect.soft(matrix.includes(text), id).toBe(id !== key);
    expect.soft(matrix.includes('command_loop')).toBe(key !== 'regressionBisectCulprits');
  }
});

it('labels the standalone task outcomes as an assertion matrix', () => {
  const { report, arm } = fixture();
  arm.delivery.taskResults['task-01'] = { status: 'failed', passed: false, assertions: [] };
  for (const locale of reportLocales) {
    const table = singleData(report, locale).tables.find(t => t.rows.some(row => row.label === 'task-01'));
    expect.soft(table?.heading).toBe(reportCatalog[locale][0].matrixTitle);
  }
});

it.each(reportLocales)('shows the effective repair budget alongside the original settings in %s', locale => {
  const { report } = fixture();
  report.provenance.config.maxReworkRounds = 1;
  report.provenance.reworkBudget = { maxRounds: 2 };
  const text = renderMarkdownReport(report, locale);
  expect(text).toMatch(/```\s+\*\*[^*\n]+\*\* · 2\s+## 2\./);
  expect(text).toContain('"maxReworkRounds": 1');
});

it('uses unambiguous arm names throughout the full Markdown report', () => {
  const { report, arm } = fixture();
  report.arms = Object.fromEntries(['a', 'b', 'c'].map(armId => [armId,
    { ...arm, armId, displayName: armId === 'c' ? 'Alpha (a)' : 'Alpha' }]));
  for (const locale of reportLocales) {
    const headings = singleData(report, locale).tables[0].columns;
    const markdown = renderMarkdownReport(report, locale);
    expect(new Set(headings).size).toBe(3);
    for (const name of headings) expect(markdown).toContain(name);
  }
});

it('resolves localized probe collisions in both complete outputs', () => {
  const { report, arm } = fixture();
  const clock = report.metricsCatalog.find(m => m.id === 'wallClockMs')!;
  report.metricsCatalog.push({ ...clock, id: 'timer', labelKey: 'Aufgabendauer' });
  arm.metrics!.timer = 777;
  const html = singleData(report, 'de').tables.flatMap(t => t.rows.map(row => row.label));
  const markdown = renderMarkdownReport(report, 'de');
  for (const name of ['Aufgabendauer (timer)', 'Aufgabendauer (wallClockMs)']) {
    expect.soft(html).toContain(name);
    expect.soft(markdown).toContain(name);
  }
});

it.each(reportLocales)('keeps the first delivery matrix without evolution in %s', locale => {
  const { report, arm } = fixture();
  delete arm.evolution;
  arm.delivery.taskResults['task-01'] = { passed: true, status: 'passed', assertions: [] };
  const t = reportCatalog[locale][0];
  const section = renderMarkdownReport(report, locale).split('### ' + t.matrixTitle)[1];
  expect(section).toContain('task-01');
  expect(section).toContain(t.PASS);
});

it('renders the independent horizon without an evolution block', () => {
  const { report, arm } = fixture();
  arm.horizonSurvived = 1;
  delete arm.evolution;
  for (const locale of reportLocales) {
    const t = reportCatalog[locale][0];
    expect(renderMarkdownReport(report, locale)).toContain('| ' + t.horizonSurvival + ' |');
    expect(renderMarkdownReport(report, locale)).not.toContain('| ' + t.uncachedFactor + ' |');
  }
});

it('renders a 131072-arm Markdown report without variadic row() call-stack overflow', () => {
  const { report, arm } = fixture();
  const n = 256 * 512;
  const slim = {
    ...arm,
    metrics: { firstTryRate: 1 },
    evolution: undefined,
    epochs: undefined,
    forensics: undefined,
    delivery: { ...arm.delivery, taskResults: {} },
    oracle: { ...arm.oracle, exchanges: [] },
  };
  const arms: VerdictReport['arms'] = {};
  for (let i = 0; i < n; i++) {
    const armId = 'a' + i;
    arms[armId] = { ...slim, armId, displayName: 'Arm ' + i };
  }
  const large: VerdictReport = {
    ...report,
    arms,
    metricsCatalog: report.metricsCatalog.filter(m => m.id === 'firstTryRate'),
  };
  const markdown = renderMarkdownReport(large, 'en');
  expect(markdown).toContain('Arm 0');
  expect(markdown).toContain('Arm ' + (n - 1));
});
