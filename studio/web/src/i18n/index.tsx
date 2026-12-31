import { diagnostics, type ApiFailure, type Diagnostic, type DiagnosticCode } from '../../../src/core/diagnostics.js';
import type { Finding } from '../../../src/core/compatibility.js';
import { invalidTrackVersion, trackLabel } from '../../../src/core/track-identity';
import { createContext, useContext, useEffect, useMemo, useState, type ReactNode } from 'react';
import { interpolate } from '../../../src/core/locales.js';
import { missingWorkflow, readinessMessages, type ReadinessCode } from '../../../src/core/tool-contract.js';
import type { GateReport, RunState } from '@/types';
import { en } from './en';
import { catalog, isLocale, type Locale } from './catalog';

export type { Locale } from './catalog';
type MessageKey = keyof typeof en;
type Fields<S extends string> = S extends `${string}{${infer Name}}${infer Rest}` ? Name | Fields<Rest> : never;
type Values<K extends MessageKey> = Fields<(typeof en)[K]>;
type Args<K extends MessageKey> = [Values<K>] extends [never] ? [] : [Record<Values<K>, string | number>];

const storageKey = 'daytwobench-locale';

function initialLocale(): Locale {
  try { const saved = localStorage.getItem(storageKey); return isLocale(saved) ? saved : 'en'; }
  catch { return 'en'; } // Storage may be disabled by browser privacy settings.
}

export function createMessages(locale: Locale) {
  const messages = catalog[locale];
  function t<K extends MessageKey>(key: K, ...args: Args<K>): string;
  function t(key: MessageKey, params?: Record<string, string | number>) {
    return params ? interpolate(messages[key], params) : messages[key];
  }

  // Only known metadata fields use this allowlist. Never pass evidence bodies through it.
  const labels = new Map<string, string>();
  const errors = new Map<string, string>();
  const gateMessages = new Map<string, string>();
  const statuses = new Map<string, string>();
  const pauses = new Map<string, string>();
  for (const key of Object.keys(en) as MessageKey[]) {
    if (key.startsWith('api.')) labels.set(en[key], messages[key]);
    if (key.startsWith('error.')) errors.set(en[key], messages[key]);
    if (key.startsWith('gate.')) gateMessages.set(en[key], messages[key]);
    if (key.startsWith('pause.')) pauses.set(key.slice(6), messages[key]);
    if (key.startsWith('status.')) statuses.set(key.slice(7), messages[key]);
  }
  labels.set('Blind-exam leakage scan', t('api.leak'));
  gateMessages.set('The seed, tickets, product knowledge and graders are present.', t('gate.allFiles'));
  gateMessages.set(invalidTrackVersion, 'exam.json · trackVersion · ' + t('setVersionError'));
  errors.set(diagnostics.preflightTrackChanged, t('preflightTrackChanged'));
  labels.set('human', t('humanReply'));
  labels.set('native_tool', t('native_tool'));
  labels.set('router', t('router'));
  labels.set('forge_issue', t('forge_issue'));
  labels.set('forge_pr', t('forge_pr'));
  labels.set('handoff-qa', messages['api.handoffPhase']);
  const apiLabel = (value: string) => labels.get(value) ?? value;
  const gateMessage = (value: string) => {
    const duplicate = /^Duplicate task ID: ([\w-]+)$/.exec(value);
    return duplicate ? t('duplicateTask', { id: duplicate[1] }) : gateMessages.get(value) ?? value;
  };
  function reason(issue: Finding) {
    const label = issue.role === 'judge' ? t('judgeModel') : issue.role === 'agent' ? t('model') :
      issue.role === 'owner' || issue.role === 'router' ? t('virtualPo') : '';
    if (issue.code === 'sandbox_unavailable' && issue.diagnostic) return dockerNotice(issue.diagnostic);
    if (issue.code === 'workflow_unavailable') {
      const key = 'runtime_' + issue.detail;
      if (Object.hasOwn(messages, key)) return [issue.armId, messages[key as MessageKey]].filter(Boolean).join(' · ');
      if (issue.armId && issue.detail === 'not_registered') return t('workflowUnavailable', { id: issue.armId });
    }
    return [label, t(`compat_${issue.code}`), issue.detail].filter(Boolean).join(' · ');
  }

  function localized({ code, params }: Diagnostic, text: string) {
    if (code === 'invalid_track_version') return 'exam.json · trackVersion · ' + t('setVersionError');
    if (!code || !Object.hasOwn(diagnostics, code)) return text;
    const template = messages[code as DiagnosticCode];
    return params ? interpolate(template, params) : template;
  }

  function dockerNotice(health?: Diagnostic & { image?: string; reason?: string | null }) {
    if (health?.code === 'error.invalidImage') return t(health.code);
    if (health?.code === 'docker_image') {
      const image = health.params?.image ?? health.image;
      if (image) return t('dockerMissing', { image });
    }
    if (!health?.code && health?.reason) {
      const image = /^Build the compatible local (\S+) image with \S+ before starting a Docker turn\.$/.exec(health.reason);
      if (image) return t('dockerMissing', { image: image[1] });
    }
    return t('dockerOffline');
  }

  function checkName(check: GateReport['checks'][number]) {
    return check.nameCode ? localized({ code: check.nameCode }, check.name) : apiLabel(check.name);
  }

  // Saved reports without codes use fixed English summaries. Grader and model output stays verbatim.
  function checkDetail(check: GateReport['checks'][number]) {
    if (check.code) return localized(check, check.details);
    const { id, details } = check;
    if (id === 'schema') {
      const tasks = /^([^\s()]+) \((\d+) tasks\)$/.exec(details);
      if (tasks) return t('gateTasks', { trackLabel: tasks[1], count: tasks[2] });
    }
    if (id === 'files') {
      const missing = /^Missing: (.+)$/s.exec(details);
      if (missing) return t('missingFiles', { files: missing[1] });
    }
    if (id === 'blind-leak') {
      const clean = /^0 hits \((\d+) tokens checked\)$/.exec(details);
      if (clean) return t('noLeaks', { count: clean[1] });
      const leaks = /^(\d+) leak hits$/.exec(details);
      if (leaks) return t('leakHits', { count: leaks[1] });
    }
    if (id === 'handoff-qa-rubric') {
      const verified = /^(\d+) semantic, citation-enforced questions verified\.$/.exec(details);
      if (verified) return t('questionsChecked', { count: verified[1] });
    }
    if (id === 'semantic-ambiguity') {
      const blocked = /^(\d+) blocking finding\(s\)$/.exec(details);
      if (blocked) return t('blocking', { count: blocked[1] });
      const warnings = /^0 blocking findings \((\d+) warning\(s\)\)$/.exec(details);
      if (warnings) return t('warnings', { count: warnings[1] });
      const unavailable = /^LLM audit unavailable: (.*)$/s.exec(details);
      if (unavailable) return t('auditUnavailable', { reason: unavailable[1] });
    }
    return gateMessage(details);
  }

  function findingText(finding: GateReport['findings'][number]) {
    if (finding.code) return localized(finding, finding.message) + ' ' +
      localized({ code: finding.fixCode, params: finding.params }, finding.suggestedFix);
    const { category, location, message, suggestedFix } = finding;
    let description = gateMessage(message);
    let fix = gateMessage(suggestedFix);
    if (category === 'task-order') {
      const order = /^Task order mismatch: expected (\d+), got (\d+)$/.exec(message);
      if (order) description = t('taskOrder', { expected: order[1], actual: order[2] });
    } else if (category === 'missing-file') {
      if (message === `Required file/dir missing: ${location}`) description = t('requiredFile', { file: location });
      if (suggestedFix === `Create ${location} before launching the track.`) fix = t('createFile', { file: location });
    } else if (category === 'blind-leak') {
      description = t('leakDetail', { file: location });
    } else if (category === 'handoff-qa') {
      const rubric = /^Invalid Collaborative Comprehension rubric: (.*)$/s.exec(message);
      if (rubric) description = t('invalidRubric', { reason: rubric[1] });
    }
    return description + ' ' + fix;
  }

  function errorMessage(input: string | (Error & ApiFailure)) {
    const value = typeof input === 'string' ? input : input.message;
    if (typeof input !== 'string' && input.code) {
      const details = input.findings?.filter(issue => issue && Object.hasOwn(messages, 'compat_' + issue.code));
      if (details?.length) return details.map(reason).join(' · ');
      return localized(input, value);
    }
    const workflow = /^Workflow "([\w-]+)" is unavailable\. (.+)$/.exec(value);
    if (workflow) {
      if (workflow[2] === missingWorkflow) return t('workflowUnavailable', { id: workflow[1] });
      const code = (Object.keys(readinessMessages) as ReadinessCode[]).find(k => readinessMessages[k] === workflow[2]);
      if (code) return workflow[1] + ' · ' + t(`runtime_${code}`);
    }
    const blocked = /^Pre-Launch Gate BLOCKED: (.*)$/s.exec(value);
    if (blocked) return t('gateBlocked', { reason: blocked[1] });
    const missing = /^Missing required track files: (.+)$/s.exec(value);
    if (missing) return t('requiredFiles', { files: missing[1] });
    return errors.get(value) ?? gateMessage(value);
  };
  const statusLabel = (value: string, pauseReason?: string) => {
    const status = value.toLowerCase();
    const label = statuses.get(status) ?? value;
    const reason = status === 'paused' && pauseReason && pauses.get(pauseReason);
    return reason ? label + ' · ' + reason : label;
  };

  const decimal = new Intl.NumberFormat(locale, { maximumFractionDigits: 1 });
  const compact = new Intl.NumberFormat(locale, { notation: 'compact', maximumFractionDigits: 1 });
  const datetime = new Intl.DateTimeFormat(locale, {
    month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit', hourCycle: 'h23',
  });
  const time = new Intl.DateTimeFormat(locale, {
    hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23',
  });
  const num = decimal.format;
  const tokens = compact.format;
  const formatDate = (formatter: Intl.DateTimeFormat, s: string) => {
    const value = new Date(s);
    return Number.isFinite(value.getTime()) ? formatter.format(value) : '—';
  };
  const date = (s: string) => formatDate(datetime, s);
  const clock = (s: string) => formatDate(time, s);
  const duration = (ms: number) => ms > 60000
    ? t('minutes', { minutes: Math.floor(ms / 60000), seconds: Math.floor(ms / 1000) % 60 })
    : ms >= 1000 ? t('seconds', { seconds: num(ms / 1000) }) : ms > 0 ? t('milliseconds', { ms: num(ms) }) : '—';
  const runLabel = (run: RunState, includeId = true) =>
    [run.meta?.name || trackLabel(run), date(run.createdAt), ...(includeId ? [run.runId.slice(-6)] : [])].join(' · ');
  return { locale, t, apiLabel, checkName, checkDetail, findingText, errorMessage, dockerNotice, reason,
    statusLabel, num, tokens, date, clock, duration, runLabel };
}

type I18n = ReturnType<typeof createMessages> & { setLocale: (locale: Locale) => void };
const I18nContext = createContext<I18n | null>(null);

export function I18nProvider({ children }: { children: ReactNode }) {
  const [locale, setLocale] = useState(initialLocale);
  const value = useMemo(() => ({ ...createMessages(locale), setLocale }), [locale]);
  useEffect(() => {
    document.documentElement.lang = locale;
    try { localStorage.setItem(storageKey, locale); } catch { /* Storage is optional. */ }
  }, [locale]);
  return <I18nContext.Provider value={value}>{children}</I18nContext.Provider>;
}

export function useI18n() {
  const value = useContext(I18nContext);
  if (!value) throw new Error('useI18n requires I18nProvider.');
  return value;
}
