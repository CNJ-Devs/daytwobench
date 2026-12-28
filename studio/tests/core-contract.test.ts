import { hostFindings } from '../src/core/host-requirements.js';
import { recordReplay, terminalRegressions, type Trace } from '../src/grader/evolution.js';
import { trackVersionPattern } from '../src/core/track-identity.js';
import fs from 'node:fs';
import { expect, it } from 'vitest';
import {
  AssertionResultsSchema, CleanupResultSchema, ExamManifestSchema, FaultResultsSchema,
  HandoffQaItemSchema, TaskManifestEntrySchema,
} from '../src/core/types.js';
import { coreMetricIds, standardMetrics, supplementalMetrics } from '../src/grader/metric-model.js';
import { parseProbe, ProbeList } from '../src/grader/metrics.js';

it('reserves derived metrics and uses the primary survival count in views', () => {
  const metrics = [...standardMetrics, ...supplementalMetrics];
  expect(new Set(metrics.map(m => m.id)).size).toBe(metrics.length);
  expect(metrics.find(m => m.id === 'horizonSurvived')).toMatchObject({
    tier: 'primary', direction: 'higher_better', unit: 'count', format: 'integer',
  });
  for (const { id } of supplementalMetrics) expect(() => parseProbe(id, 1)).toThrow(/Invalid metric/);
});

it('checks nonempty, distinct assertions and unambiguous fault and cleanup results', () => {
  const row = { id: 'a', taskId: 'task-01', passed: true, message: '' };
  expect(AssertionResultsSchema.parse([row])).toEqual([row]);
  for (const rows of [[], [row, row], [{ ...row, taskId: 'task-1' }], [{ ...row, id: ' ' }],
    [{ ...row, taskId: undefined }], [{ ...row, message: null }], [{ ...row, extra: true }]]) {
    expect(AssertionResultsSchema.safeParse(rows).success).toBe(false);
  }
  const fault = { id: 'f', caught: false };
  expect(FaultResultsSchema.parse([])).toEqual([]);
  for (const result of [fault, { ...fault, status: 'error', message: 'Unavailable' },
    { ...fault, caught: true, status: 'caught', description: 'Case', details: 'Detected' }]) {
    expect(FaultResultsSchema.parse([result])).toEqual([result]);
  }
  for (const rows of [[fault, fault], [{ ...fault, id: '' }], [{ ...fault, status: 'caught' }],
    [{ ...fault, status: 'other' }], [{ ...fault, details: 1 }], [{ ...fault, extra: true }]]) {
    expect(FaultResultsSchema.safeParse(rows).success).toBe(false);
  }
  for (const result of [{ passed: true, findings: ['drift'] }, { passed: false, findings: [] },
    { passed: false, findings: [false] }, { passed: true, findings: [], extra: true }]) {
    expect(CleanupResultSchema.safeParse(result).success).toBe(false);
  }
});

// The source archive has no parent repository. Compare with Core only in a checkout.
if (fs.existsSync(new URL('../../scripts/verify-tracks.mjs', import.meta.url))) {
  const schema = (name: string) => JSON.parse(fs.readFileSync(new URL('../../schemas/' + name + '.json', import.meta.url), 'utf8'));
  it('matches the shared manifest, rubric and grader result fields in Core', () => {
    const { properties: exam, required } = schema('exam.schema');
    const rubric = schema('handoff-qa.schema').items.properties;
    const results = schema('grader-results.schema').$defs;
    const keys = (obj: object) => Object.keys(obj).sort();
    const { forkedFrom, ...manifest } = ExamManifestSchema.innerType().shape;
    expect(forkedFrom.isOptional()).toBe(true);
    expect(keys(manifest)).toEqual(keys(exam));
    expect(required).toContain('trackVersion');
    expect(manifest.trackVersion.isOptional()).toBe(false);
    expect(exam.trackVersion).toMatchObject({ type: 'string', pattern: trackVersionPattern.source });
    expect(keys(manifest.graders.removeDefault().shape)).toEqual(keys(exam.graders.properties));
    expect(keys(TaskManifestEntrySchema.shape)).toEqual(keys(exam.tasks.items.properties));
    expect(TaskManifestEntrySchema.shape.verificationMode.unwrap().options).toEqual(exam.tasks.items.properties.verificationMode.enum);
    expect(keys(HandoffQaItemSchema.shape)).toEqual(keys(rubric));
    expect(keys(AssertionResultsSchema.innerType().element.shape)).toEqual(keys(results.taskAssertionResult.properties));
    const fault = FaultResultsSchema.innerType().element.innerType().shape;
    expect(keys(fault)).toEqual(keys(results.faultInjectionResult.properties));
    expect(fault.status.unwrap().options).toEqual(results.faultStatus.enum);
    expect(keys(CleanupResultSchema.innerType().shape)).toEqual(keys(results.cleanupCheckResult.properties));
  });
  it('matches Core descriptors for verdict metrics and shared view metrics', () => {
    const catalog = new Map(schema('metrics.catalog').metrics.map((m: { id: string }) => [m.id, m]));
    expect([...coreMetricIds].sort()).toEqual([...catalog.keys()].sort());
    const denominators = {
      regressionFailures: 'none', assertionPassRate: 'full_track_assertions', verifiedClosures: 'expected_issue_closures',
      commitTrailerCompliance: 'evaluated_commits', meanFilesPerTask: 'attempted_tasks', cacheHitRate: 'total_input_tokens',
      marginalFilesInflation: 'epoch_1_baseline', necessaryClarificationRate: 'tasks_expecting_owner_decision',
    };
    for (const [id, denominator] of Object.entries(denominators)) expect(catalog.get(id), id).toMatchObject({ denominator });
    expect(catalog.has('blastRadius')).toBe(false);
    const shared = supplementalMetrics.filter(m => catalog.has(m.id));
    expect(shared.map(m => m.id)).toEqual(expect.arrayContaining(['horizonSurvived', 'selfReworkChurn']));
    for (const { id, tier, direction, format, unit } of [...standardMetrics, ...shared]) {
      expect(catalog.get(id), id).toMatchObject({ tier, direction, format, unit });
    }
  });
}

it('protects every portable Core name even outside a repository checkout', () => {
  expect(coreMetricIds.size).toBe(53);
  for (const id of coreMetricIds) {
    expect(ProbeList.safeParse([{ id, script: 'probe.mjs' }]).success, id).toBe(false);
    expect(() => parseProbe(id, 1)).toThrow(/Invalid metric/);
    expect(() => parseProbe('local', { value: 1, labelKey: id })).toThrow(/Invalid metric/);
  }
  expect(parseProbe('local', 0).value).toBe(0);
});

it('counts only first-pass assertions still broken at the final merge and preserves intermediate history', () => {
  const trace: Trace = new Map();
  const names = ['broken', 'repaired', 'never', 'failsAgain', 'new'];
  const record = (source: string, at: string, states: boolean[]) =>
    recordReplay(trace, source, at, states.map((passed, i) => ({ id: names[i], passed })));
  record('a', 'a', [true, true, false, true]);
  record('a', 'b', [false, false, false, false]);
  record('a', 'c', [false, true, true, true]);
  record('a', 'd', [false, true, false, false, false]);
  record('b', 'b', [true]);
  record('b', 'd', [false]);
  record('d', 'd', [false, true]);
  expect(terminalRegressions(trace)).toEqual({ regressionTotal: 0, regressionFailures: 0 });
  expect(terminalRegressions(trace, 'a')).toEqual({ regressionTotal: 0, regressionFailures: 0 });
  expect(terminalRegressions(trace, 'd')).toEqual({ regressionTotal: 4, regressionFailures: 3 });
  expect(terminalRegressions(trace, 'c')).toEqual({ regressionTotal: 3, regressionFailures: 1 });
  expect(trace.get(JSON.stringify(['a', 'repaired']))?.get('b')).toBe(false);
});

it('accepts descriptive Core tags without treating them as executable tool names', () => {
  const raw = JSON.parse(fs.readFileSync('tracks/mini-oracle-ts/exam.json', 'utf8'));
  const labels = ['日本語 / C++', 'phase: 1 & 2', 'x'.repeat(140)];
  Object.assign(raw, { languages: labels, capabilities: labels,
    requirements: { hostTools: ['../../example'], minPythonMinor: '0.x' } });
  raw.tasks[0].tags = labels;
  const result = ExamManifestSchema.parse(raw);
  expect(result.tasks[0].tags).toEqual(labels);
  expect(hostFindings(result.requirements).map(f => f.code)).toEqual(['host_tool', 'python_version']);
  raw.tasks[0].tags = [''];
  expect(ExamManifestSchema.safeParse(raw).success).toBe(false);
});
