import { useI18n } from '@/i18n';
import type { OracleExchange } from '@/types';
import { Disclosure } from './shared';

export function ApprovalHistory({ enabled, entries }: { enabled: boolean; entries?: OracleExchange[] }) {
  const { t, num, date, apiLabel } = useI18n();
  const approvals = entries?.filter(e => e.channel === 'auto_approve') ?? [];
  const groups = [
    { title: t('metric.humanReplies'), items: entries?.filter(e => e.channel === 'human') },
    { title: t('branchOverride'), items: entries?.filter(e => e.channel === 'decision_override' || e.channel === 'branch_reply') },
    { title: t('autoDetails'), items: approvals },
  ];
  return <div className="approval-history" data-enabled={enabled}>
    <div className="approval-state">
      <span>{t('escalationSwitch')} <strong>{t(enabled ? 'autoOn' : 'autoOff')}</strong></span>
      <span>{t('autoCount')} <strong>{entries ? num(approvals.length) : '—'}</strong></span>
    </div>
    {groups.map(({ title, items }) => !!items?.length && <Disclosure key={title} title={title}>
      {items.map((ex, i) => <article key={i}>
        <strong>{ex.armId} · {ex.taskId}{ex.channel === 'auto_approve' && ' · T' + ex.turn}</strong>
        <time dateTime={ex.timestamp} title={ex.timestamp}>{date(ex.timestamp)}</time>
        <p>{[ex.question, ...ex.planBehaviors ?? []].join('\n')}</p>
        <blockquote>{ex.answer}</blockquote>
        <footer>{ex.channel === 'human' ? apiLabel(ex.requestChannel ?? ex.channel) : <>
          <code>{ex.channel} · {ex.decisionClass}</code>
          {ex.requestChannel && <span>{apiLabel(ex.requestChannel)}</span>}
        </>}</footer>
      </article>)}
    </Disclosure>)}
  </div>;
}
