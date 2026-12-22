import { useI18n } from '@/i18n';
import type { OracleExchange } from '@/types';
import { Disclosure } from './shared';

export function ApprovalHistory({ enabled, entries }: { enabled: boolean; entries?: OracleExchange[] }) {
  const { t, num, date, apiLabel } = useI18n();
  const metadata = (ex: OracleExchange) => <footer><code>{ex.channel} · {ex.decisionClass}</code>
    {ex.requestChannel && <span>{apiLabel(ex.requestChannel)}</span>}</footer>;
  const approvals = entries?.filter(e => e.channel === 'auto_approve') ?? [];
  const corrections = entries?.filter(e => e.channel === 'decision_override' || e.channel === 'branch_reply') ?? [];
  return <div className="approval-history" data-enabled={enabled}>
    <div className="approval-state">
      <span>{t('escalationSwitch')} <strong>{t(enabled ? 'autoOn' : 'autoOff')}</strong></span>
      <span>{t('autoCount')} <strong>{entries ? num(approvals.length) : '—'}</strong></span>
    </div>
    {!!corrections.length && <Disclosure title={t('branchOverride')}>
      {corrections.map((e, i) => <article key={i}>
        <strong>{e.armId} · {e.taskId}</strong>
        <time dateTime={e.timestamp}>{date(e.timestamp)}</time>
        <p>{e.question}</p><blockquote>{e.answer}</blockquote>
        {metadata(e)}
      </article>)}
    </Disclosure>}
    {approvals.length > 0 && <Disclosure title={t('autoDetails')}>
      {approvals.map((ex, i) => <article key={i}>
        <strong>{ex.armId} · {ex.taskId} · T{ex.turn}</strong>
        <time dateTime={ex.timestamp} title={ex.timestamp}>{date(ex.timestamp)}</time>
        <p>{[ex.question, ...ex.planBehaviors ?? []].join('\n')}</p>
        <blockquote>{ex.answer}</blockquote>
        {metadata(ex)}
      </article>)}
    </Disclosure>}
  </div>;
}
