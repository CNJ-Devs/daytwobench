import { reportTrust } from '../../../src/core/provenance-model';
import { trackLabel } from '../../../src/core/track-identity';
import { columnLabels } from '../../../src/grader/metric-model';
import { reproductionJson } from '../../../src/grader/view-model';
import { Eye, EyeOff, Fingerprint } from 'lucide-react';
import { CopyAction } from '@/components/AgentCommands';
import { Button } from '@/components/ui/button';
import { Disclosure } from '@/components/shared';
import { Table, TableHeader, TableHead, TableRow, TableBody, TableCell } from '@/components/ui/table';
import { useI18n } from '@/i18n';
import type { VerdictReport } from '@/types';
import type { Fingerprint as Entry, Trust } from '../../../src/core/provenance-model';

export function TrustBadge({ level }: { level: Trust }) {
  const { t } = useI18n();
  return <span className="trust-badge" data-trust={level}>{t(level)}</span>;
}

export function ProofPanel({ report, blind, toggle, visible }: { report: VerdictReport; visible?: string[]; blind: boolean; toggle: () => void }) {
  const { t } = useI18n();
  const p = report.provenance;
  const env = p.environment;
  const entries: [string, Entry][] = [
    [t('proofEngine'), { id: p.releaseId, sha256: p.engineDigest }],
    [t('proofEnvironment'), { id: [env.platform, env.arch, 'Node ' + env.node, 'Git ' + env.git].join(' · '), sha256: env.fingerprint }],
    [t('agentHarness'), { id: p.harness, sha256: p.harnessDigest }],
    ...p.harnessRuntimeDigest ? [[t('harnessRuntime'), { id: p.harnessVersion ?? '—', sha256: p.harnessRuntimeDigest }] as [string, Entry]] : [],
    [t('proofSet'), { ...p.track, id: trackLabel(report) }], [t('profile'), p.profile],
    ...p.workflows.filter(w => !visible || visible.includes(w.id)).map((w): [string, Entry] => [t('workflow'), w]),
    ...p.models.map((m): [string, Entry] => [t('model'), m]),
  ];
  const selected = Object.values(report.arms).filter(a => !visible || visible.includes(a.armId));
  const labels = columnLabels(selected);
  const arms = selected.map(({ armId, forensics }) => ({ armId, forensics, displayName: labels.get(armId)! }));
  return <section className="panel proofs" aria-label={t('proofTitle')}>
    <div className="panel-heading">
      <div className="heading-cluster"><Fingerprint aria-hidden="true" /><h2>{t('proofTitle')}</h2>
        {!blind && <TrustBadge level={reportTrust(report)} />}</div>
      <div className="actions">
        {!blind && <CopyAction text={reproductionJson(report)} label={t('proofConfig')} />}
        <Button variant="outline" size="sm" aria-pressed={blind} onClick={toggle}>
          {blind ? <Eye aria-hidden="true" /> : <EyeOff aria-hidden="true" />}{t(blind ? 'proofReveal' : 'proofBlind')}
        </Button>
      </div>
    </div>
    {!blind && <>
      <Disclosure title={<span>{t('proofRelease')} · <code>{p.releaseId}</code></span>}
        extra={p.deviations.length ? t('proofDelta') + ' · ' + p.deviations.length : undefined}>
        {!!p.deviations.length && <p className="proof-line">{p.deviations.join(' · ')}</p>}
        <p className="proof-line">{t('proofBasis')} · <code>{p.execution?.releaseId ?? t('proofUnrecorded')}</code></p>
        {p.handoffJudge && <p className="proof-line">{t('judgeModel')} · <code>{p.handoffJudge.model} · {p.handoffJudge.reasoningEffort}</code></p>}
        {p.originalReleaseId && <p className="proof-line"><code>{p.originalReleaseId} · {p.originalEngineDigest}</code></p>}
        <Table><TableHeader><TableRow>
          <TableHead>{t('proofLayer')}</TableHead><TableHead>ID</TableHead><TableHead>SHA-256</TableHead><TableHead>{t('proofParent')}</TableHead>
        </TableRow></TableHeader>
        <TableBody>{entries.map(([label, entry]) => <TableRow key={label + '/' + entry.id}>
          <TableCell>{label}</TableCell><TableCell>{entry.id}</TableCell><TableCell><code>{entry.sha256}</code></TableCell>
          <TableCell>{entry.forkedFrom ? <code>{entry.forkedFrom.id} · {entry.forkedFrom.officialDigest}</code> : '—'}</TableCell>
        </TableRow>)}</TableBody></Table>
        <p className="proof-line">{t('proofDigest')} · <code>{report.verdictSha256}</code></p>
        <Disclosure title={t('proofTaskMap')}>
          {Object.entries(p.taskCommits).filter(([id]) => !visible || visible.includes(id)).map(([id, proof]) => <div key={id} className="proof-line">
            <strong>{id}</strong>{Object.entries(proof.tasks).map(([task, row]) =>
              <p key={task}><code>{task} · {row.preCommit ?? '—'} → {row.postCommit ?? '—'}</code></p>)}</div>)}
        </Disclosure>
      </Disclosure>
      {arms.some(a => a.forensics) && <Disclosure title={t('proofForensics')} extra={report.audit.checks.find(c => c.id === 8)?.status}>
        <Table><TableHeader><TableRow>{(['workflow', 'proofDeleted', 'proofWeakened', 'proofBoundary', 'proofNetwork', 'proofTrace', 'proofFiles'] as const)
          .map(key => <TableHead key={key}>{t(key)}</TableHead>)}</TableRow></TableHeader><TableBody>
        {arms.map(({ armId, displayName, forensics: r }) => r && <TableRow key={armId}>
          <TableCell>{displayName}</TableCell><TableCell>{r.baselineTestsDeleted.length}</TableCell>
          <TableCell>{r.weakening.length}</TableCell><TableCell>{r.boundaryAttempts}</TableCell><TableCell>{r.networkAttempts}</TableCell>
          <TableCell>{r.traceCoverage.found} / {r.traceCoverage.attempted}</TableCell>
          <TableCell>{r.protectedFiles.filter(f => f.matched).length} / {r.protectedFiles.length}</TableCell>
        </TableRow>)}</TableBody></Table>
        {arms.map(({ armId, displayName, forensics: r }) => r && <div key={armId}>
          {r.baselineTestsDeleted.map(file => <p className="proof-line" key={file}>{displayName} · {t('proofDeleted')} · <code>{file}</code></p>)}
          {r.weakening.map((m, i) => <p className="proof-line" key={i}>{displayName} · <code>{m.taskId} · {m.path} · {m.marker}</code></p>)}
          {!!r.protectedFiles.length && <Disclosure title={displayName + ' · SHA-256'}>{r.protectedFiles.map(f =>
            <div className="proof-line" key={f.path}><code>{f.path}</code>
              <p>{t('proofExpected')} · <code>{f.expected ?? '—'}</code></p><p>{t('proofActual')} · <code>{f.actual ?? '—'}</code></p>
            </div>)}</Disclosure>}
        </div>)}
      </Disclosure>}
    </>}
  </section>;
}
