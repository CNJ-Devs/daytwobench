import { ChartNoAxesColumn } from 'lucide-react';
import { useI18n } from '@/i18n';
import type { liveMetrics } from '@/lib/live-metrics';
import type { RunDetail } from '@/types';
import { ArmIcon, Status } from './shared';

export function LiveComparison({ rows, labels, activity }: {
  rows: ReturnType<typeof liveMetrics>; labels: Map<string, string>; activity?: RunDetail['estimate']['activity'];
}) {
  const { t, num, duration, apiLabel } = useI18n();
  const peak = (metric: 'tokens' | 'elapsed' | 'questions') =>
    rows.length > 1 ? Math.max(...rows.map(row => row[metric] ?? 0)) : 0;
  const tokens = peak('tokens'), elapsed = peak('elapsed'), questions = peak('questions');
  return <section className="live-comparison" aria-labelledby="comparison-title">
    <div className="panel-heading"><div className="heading-cluster">
      <ChartNoAxesColumn aria-hidden="true" /><h2 id="comparison-title">{t(rows.length === 1 ? 'workflow' : 'comparison')}</h2>
    </div>
      {rows.length > 1 && <small>{t('comparisonScale')}</small>}
    </div>
    {!rows.length && <p>{t('noArmData')}</p>}
    {rows.map(row => <article key={row.id} className="arm-metrics">
      <div className="arm-name">
        <ArmIcon id={row.id} /><h3>{labels.get(row.id)}</h3><Status value={row.status} pauseReason={row.pauseReason} />
        {activity?.filter(item => item.armId === row.id).map(item =>
          <code key={item.taskId}>{item.taskId === 'onboarding' ? apiLabel(item.taskId) : item.taskId}</code>)}
      </div>
      <dl>
        <Metric label={t('tasksPassed')} value={row.passed} max={row.total}
          text={num(row.passed) + ' / ' + num(row.total)} />
        <Metric label={t('agentOwnerTokens')} value={row.tokens} max={tokens} text={num(row.tokens)} />
        <Metric label={t('recordedStageTime')} value={row.elapsed} max={elapsed}
          text={row.elapsed ? duration(row.elapsed) : t('seconds', { seconds: num(0) })} />
        <Metric label={t('ownerQuestions')} value={row.questions} max={questions}
          text={row.questions === undefined ? '—' : num(row.questions)} />
      </dl>
    </article>)}
  </section>;
}

function Metric({ label, text, value, max }: { label: string; text: string; value?: number; max: number }) {
  return <div>
    <dt>{label}</dt>
    <dd>{text}
      {max > 0 && value !== undefined && <span className="metric-bar" aria-hidden="true">
        <span style={{ transform: 'scaleX(' + value / max + ')' }} />
      </span>}
    </dd>
  </div>;
}
