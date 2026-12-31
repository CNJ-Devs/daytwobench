import { Fragment, useSyncExternalStore } from 'react';
import { ArrowDown, ArrowUp } from 'lucide-react';
import { comparisonGroups, formatMetric, metricNames, selfChecks, type MetricDescriptor } from '../../../src/grader/metric-model.js';
import { ArmIcon, Disclosure, Markdown } from '@/components/shared';
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '@/components/ui/table';
import { useI18n } from '@/i18n';
import { catalog } from '@/i18n/catalog';
import type { ArmVerdict } from '@/types';
import { displayDelta, displayEntries, summarizeView, summaryDescriptor,
  type ResolvedView, type ViewIndex, type ViewSummary } from '../../../src/grader/view-model';

type Observations = Pick<ArmVerdict, 'armId' | 'displayName' | 'metrics'> & Partial<Pick<ViewSummary, 'deltas' | 'observations'>> & {
  qaUnavailable?: ArmVerdict['handoffQa']['unavailable'];
};
type Comparison = { arms: Observations[]; entries: MetricDescriptor[]; baseline?: string; expanded?: boolean };

export function useMetricText(entries: MetricDescriptor[] = []) {
  const { t, locale } = useI18n();
  const name = metricNames(entries, catalog[locale]);
  const value = (entry: MetricDescriptor, n?: number) => formatMetric(entry, n, locale, t('status.pass'), t('status.fail'));
  return { name, value };
}

const compactQuery = '(max-width: 640px)';
function subscribeWidth(notify: () => void) {
  const media = window.matchMedia(compactQuery);
  media.addEventListener('change', notify);
  return () => media.removeEventListener('change', notify);
}

function MetricName({ entry, label }: { entry: MetricDescriptor; label: string }) {
  const { t } = useI18n();
  const directional = entry.tier !== 'diagnostic' && entry.direction !== 'neutral';
  const Icon = entry.direction === 'higher_better' ? ArrowUp : ArrowDown;
  return <span className="metric-name">{label}
    {directional && <span title={t(`direction.${entry.direction}`)}>
      <Icon aria-hidden="true" /><span className="sr-only">{t(`direction.${entry.direction}`)}</span>
    </span>}
  </span>;
}

function Observation({ arm, entry }: { arm: Observations; entry: MetricDescriptor }) {
  const { t, locale } = useI18n();
  const { value } = useMetricText();
  if (entry.id === 'handoffQaRate' && arm.qaUnavailable) return t(`qa.${arm.qaUnavailable}`);
  const delta = arm.deltas?.[entry.id];
  const change = displayDelta(entry, delta, locale, t('viewPoints'));
  return <>{value(entry, arm.metrics?.[entry.id])}
    {change && <span className="metric-delta" data-change={!delta ? 'equal' :
      (delta > 0) === (entry.direction === 'higher_better') ? 'positive' : 'negative'}
      title={t('viewDelta')}><span className="sr-only">{t('viewDelta')} </span>{change}</span>}
  </>;
}

function ComparisonTable({ entries, arms, baseline, name }: Comparison & { name: (m: MetricDescriptor) => string }) {
  const { t } = useI18n();
  const tier = entries[0].tier;
  const compact = useSyncExternalStore(subscribeWidth, () => window.matchMedia(compactQuery).matches);
  const armName = (arm: Observations) => <span className="metric-arm"><ArmIcon id={arm.armId} />{arm.displayName}
    {arms.length > 1 && arm.armId === baseline && <small className="baseline-label">{t('viewBaseline')}</small>}
  </span>;
  if (compact) return <div className="metric-stack" data-tier={tier}>
    <h3>{t(`tier.${tier}`)}</h3>
    {entries.map(entry => <div key={entry.id} data-metric={entry.id}>
      <MetricName entry={entry} label={name(entry)} />
      <dl>{arms.map(a => <div key={a.armId}>
        <dt>{armName(a)}</dt><dd><Observation arm={a} entry={entry} /></dd>
      </div>)}</dl>
    </div>)}
  </div>;
  return <Table className="metric-table" data-tier={tier} style={{ minWidth: 215 + arms.length * 178 }}>
    <TableHeader><TableRow>
      <TableHead scope="col">{t(`tier.${tier}`)}</TableHead>
      {arms.map(arm => <TableHead scope="col" key={arm.armId}>{armName(arm)}</TableHead>)}
    </TableRow></TableHeader>
    <TableBody>{entries.map(entry => <TableRow key={entry.id} data-metric={entry.id}>
      <TableHead scope="row"><MetricName entry={entry} label={name(entry)} /></TableHead>
      {arms.map(arm => <TableCell key={arm.armId}><Observation arm={arm} entry={entry} /></TableCell>)}
    </TableRow>)}</TableBody>
  </Table>;
}

function MetricTables({ entries, arms, baseline, expanded }: Comparison) {
  const { name } = useMetricText(entries);
  const { t } = useI18n();
  return <div className="metric-groups">
    {comparisonGroups(entries, expanded ? undefined : arms).map(({ tier, entries: items }) => {
      const table = <ComparisonTable name={name} arms={arms} entries={items} baseline={baseline} />;
      return expanded || tier === 'primary' ? <Fragment key={tier}>{table}</Fragment> :
        <Disclosure key={tier} title={t(`tier.${tier}`)} extra={items.length}>{table}</Disclosure>;
    })}
  </div>;
}

function WorkflowChecks({ arms, entries }: Comparison) {
  const { t } = useI18n();
  const { name, value } = useMetricText(entries);
  const groups = arms.flatMap(arm => {
    const values = arm.metrics ?? {};
    const items = selfChecks(entries, values);
    if (!items.length) return [];
    return [<Disclosure key={arm.armId} title={<span className="metric-arm">
      <ArmIcon id={arm.armId} />{arm.displayName}
    </span>}>
      <dl className="self-metrics">{items.map(entry => <div key={entry.id} data-metric={entry.id}>
        <dt>{name(entry)}</dt><dd>{value(entry, values[entry.id])}</dd>
      </div>)}</dl>
    </Disclosure>];
  });
  return groups.length ? <section className="panel workflow-checks">
    <div className="panel-heading"><h2>{t('tier.adapter_self_check')}</h2></div>{groups}
  </section> : null;
}

export function SelectedMetrics({ index, view, pooled = false, blindOrder, expanded = true, qaFailures }: {
  qaFailures?: Map<string, ArmVerdict['handoffQa']['unavailable']>;
  index: ViewIndex; view: ResolvedView; pooled?: boolean; blindOrder?: string[]; expanded?: boolean;
}) {
  const { t } = useI18n();
  const entries = displayEntries(index, view).map(d => summaryDescriptor(d, pooled));
  const summaries = summarizeView(index, view);
  const arms = blindOrder ? blindOrder.map((id, i) => ({ armId: 'entry-' + i, displayName: t('proofAlias', { n: i + 1 }),
    metrics: summaries.find(a => a.armId === id)!.metrics, qaUnavailable: qaFailures?.get(id) })) :
    qaFailures ? summaries.map(a => ({ ...a, qaUnavailable: qaFailures.get(a.armId) })) : summaries;
  const any = entries.some(m => (!blindOrder || m.tier !== 'adapter_self_check') && arms.some(a => Number.isFinite(a.metrics[m.id])));
  return <>
    <MetricTables entries={entries} arms={arms} baseline={blindOrder ? undefined : view.baseline} expanded={expanded} />
    {!blindOrder && <WorkflowChecks entries={entries} arms={arms} />}
    {!any && <p className="proof-line">{t('viewEmpty')}</p>}
  </>;
}

const summaryEntities: Record<string, string> = { '&amp;': '&', '&lt;': '<', '&gt;': '>', '&quot;': '"', '&#39;': "'" };
const decodeSummary = (text: string) => text.replace(/&(?:amp|lt|gt|quot|#39);/g, entity => summaryEntities[entity]);

// Translate only the exact report disclosure syntax into owned controls.
// Keep arbitrary HTML disabled, even when a local answer contains markup.
export function ReportBody({ text }: { text: string }) {
  // The report emits all score disclosures before the first fenced log.
  // Never reinterpret Markdown embedded in the original conversation.
  const firstFence = text.search(/^`{3,}/m);
  const top = firstFence === -1 ? text : text.slice(0, firstFence);
  const parts = top.split(/^<details>\n<summary>([^<>\r\n]+)<\/summary>\n\n(\|[^\n]+\|\n(?:\|[^\n]+\|\n)+)\n<\/details>$/gm);
  if (firstFence !== -1) parts[parts.length - 1] += text.slice(firstFence);
  return parts.map((part, i) => i % 3 === 0 ? <Markdown key={i} text={part} /> : i % 3 === 1 ?
    <Disclosure key={i} title={decodeSummary(part)}><Markdown text={parts[i + 1]} /></Disclosure> : null);
}
