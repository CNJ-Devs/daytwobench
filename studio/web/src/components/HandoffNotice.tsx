import { useI18n } from '@/i18n';
import type { ArmVerdict } from '@/types';

export function HandoffNotice({ arms, unavailable }: {
  arms: Pick<ArmVerdict, 'armId' | 'displayName' | 'handoffQa'>[];
  unavailable?: boolean;
}) {
  const { t } = useI18n();
  const reasons = arms.flatMap(({ armId, displayName, handoffQa }) => handoffQa.unavailable
    ? [<p key={armId}>{displayName} · {t(`qa.${handoffQa.unavailable}`)}</p>] : []);
  if (!unavailable && !reasons.length) return null;
  return <div className="handoff-notice">
    <strong>{t('qaUnavailable')}</strong>
    {reasons}
  </div>;
}
