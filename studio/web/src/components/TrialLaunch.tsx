import { maxSuiteAxis, maxSuiteRuns, trialCounts } from '../../../src/core/launch-contract.js';
import { trackLabel } from '../../../src/core/track-identity';
import { useEffect, useState } from 'react';
import { Grid2X2 } from 'lucide-react';
import { useI18n } from '@/i18n';
import { api, post, RequestFailure, runUrl, runLink, showPage, useAction } from '@/lib/client';
import type { RunState } from '@/types';
import { Button } from './ui/button';
import { Checkbox } from './ui/checkbox';
import { Sheet, SheetContent, SheetHeader, SheetTitle, SheetDescription, SheetTrigger } from './ui/sheet';
import { ToggleGroup, ToggleGroupItem } from './ui/toggle-group';
import { ErrorNote, type Option } from './shared';
import { useReason } from './CatalogActions';
import type { submitSuite } from '../../../src/engine/suite';

type Config = { trackId: string; arms: string[]; model: string; profileId: string; concurrency: number; judgeModel?: string; judgeReasoningEffort?: string };
type Matrix = Awaited<ReturnType<typeof submitSuite>>;
export type Dimensions = Matrix['dimensions'];
type Props = { config?: Config; suiteArms: string[]; onCreated: (s: RunState) => void; disabled: boolean;
  sets: Option[]; models: Option[]; profiles: Option[]; followJudge: boolean;
  revisions: (selection: Dimensions) => unknown };

export function TrialLaunch({ config, suiteArms, onCreated, disabled, sets, models, profiles, followJudge, revisions }: Props) {
  const { t } = useI18n(), reason = useReason();
  const [trials, setTrials] = useState(3);
  const [open, setOpen] = useState(false);
  const { busy, error, run, reset } = useAction();
  const [chosen, choose] = useState<Dimensions>({ trackIds: [], modelIds: [], profileIds: [] });
  const [skip, setSkip] = useState(false);
  const [receipt, setPreview] = useState<{ key: string; result: Matrix }>();
  const { trackId, judgeModel, judgeReasoningEffort, ...shared } = config ?? {};
  void judgeReasoningEffort;
  const planAcrossSets = chosen.trackIds.some(id => id !== trackId);
  const request = config && { ...shared, ...chosen,
    ...(planAcrossSets && { arms: suiteArms }),
    judgeModel: followJudge ? undefined : judgeModel,
    trials, skipIncompatibleArms: skip };
  const key = JSON.stringify([request, revisions(chosen)]);
  // A late preview belongs only to the request it was made for. Never lose
  // an accepted launch while retrying the subsequent detail read.
  const preview = receipt?.result.started || receipt?.key === key ? receipt?.result : undefined;
  const [changed, setChanged] = useState(false);
  const stale = changed || (!!receipt && !preview);
  const groups = [
    ['trackIds', sets, t('suiteSets')], ['modelIds', models, t('matrixModels')], ['profileIds', profiles, t('matrixProfiles')]
  ] as const;
  const counts = groups.map(([k]) => chosen[k].length);
  const count = counts.reduce((a, n) => a * n, trials);
  const oversized = counts.some(n => n > maxSuiteAxis);
  const invalid = oversized || count < 1 || count > maxSuiteRuns;
  const accepted = preview?.started ? preview.runIds[0] : undefined;
  const locked = busy || !!accepted;
  useEffect(() => {
    if (!open || locked) return;
    choose(current => {
      const next = { ...current };
      let changed = false;
      for (const [axis, options] of [['trackIds', sets], ['modelIds', models], ['profileIds', profiles]] as const) {
        const available = new Set(options.filter(o => !o.disabled).map(o => o.value));
        next[axis] = current[axis].filter(id => available.has(id));
        if (next[axis].length !== current[axis].length) changed = true;
      }
      return changed ? next : current;
    });
  }, [open, locked, sets, models, profiles]);
  const clearPreview = () => { setPreview(undefined); setChanged(false); reset(); };
  const submit = (dryRun = false) => run(async () => {
    // After acceptance, only retry the read. Reposting the suite could start paid runs twice.
    let id = accepted;
    if (!id) {
      if (!request || disabled || invalid || (!dryRun && (stale || preview?.ready === false))) return;
      const expectedPlanDigest = dryRun ? undefined : preview?.planDigest;
      const result = await post<Matrix>('/api/suites', { ...request, dryRun, expectedPlanDigest }).catch(error => {
        if (error instanceof RequestFailure && error.status === 409 && error.code === 'preflightTrackChanged') {
          setPreview(undefined);
          setChanged(true);
        }
        throw error;
      });
      if (dryRun) setChanged(false);
      setPreview({ key, result });
      if (dryRun) return;
      if (!result.started || !result.runIds.length) throw new Error(t('notCompatible'));
      id = result.runIds[0];
    }
    const { state } = await api<{ state: RunState }>(runUrl(id));
    setPreview(undefined); onCreated(state); setOpen(false); showPage('live', runLink(state.runId));
  });
  return <Sheet open={open} onOpenChange={v => {
    if (busy) return;
    setOpen(v);
    if (accepted) { reset(); return; }
    clearPreview();
    if (v && config && trackId) {
      choose({ trackIds: [trackId], modelIds: [config.model], profileIds: [config.profileId] });
      setSkip(false);
    }
  }}><SheetTrigger asChild>
    <Button className="agent-trigger" variant="ghost" size="sm" disabled={!accepted && (disabled || !config)}><Grid2X2 />{t('repeatTrials')}</Button>
  </SheetTrigger><SheetContent className="settings-sheet experiment-sheet">
    <SheetHeader><SheetTitle>{t('matrixSwitch')}</SheetTitle><SheetDescription>{t('matrixHint')}</SheetDescription></SheetHeader>
    <div className="sheet-fields">
      <div className="experiment-count"><strong>{t('suiteRuns', { n: count })}</strong>
        <code>{counts.join(' × ')} × {trials}</code>
      </div>
      {groups.map(([k, options, label]) => <fieldset key={k} data-axis={k} className="suite-options">
        <legend>{label} <small>· {chosen[k].length}</small></legend>
        <div className="experiment-members">
          {options.map(s => <label key={s.value} data-disabled={!!s.disabled} title={s.disabled ? s.group || s.subtitle : s.hint}>
            <Checkbox checked={chosen[k].includes(s.value)} disabled={locked || s.disabled} onCheckedChange={v => {
              choose(prev => ({ ...prev, [k]: v ? [...prev[k], s.value] : prev[k].filter(id => id !== s.value) })); clearPreview();
            }} /><span>{s.label}{(k === 'trackIds' || s.label !== s.value) &&
              <code>{k === 'trackIds' ? s.code ?? s.value : s.value}</code>}</span>
          </label>)}
        </div>
      </fieldset>)}
      {planAcrossSets && <div className="record-stack"><strong>{t('workflows')}</strong>
        <code>{suiteArms.join(' · ')}</code></div>}
      <div className="experiment-trials"><strong>{t('trialsLabel')}</strong>
        <ToggleGroup type="single" value={String(trials)} disabled={locked} aria-label={t('trialsLabel')}
          onValueChange={v => { if (v) { setTrials(Number(v)); clearPreview(); } }}>
          {trialCounts.map(n => <ToggleGroupItem key={n} value={String(n)}>{n}</ToggleGroupItem>)}
        </ToggleGroup>
      </div>
      <label className="skip-incompatible">
        <Checkbox disabled={locked} checked={skip} onCheckedChange={v => { setSkip(!!v); clearPreview(); }} />
        {t('suiteSkip')}</label>
      {oversized && <p className="check-list" role="alert">{t('matrixAxisLimit', { limit: maxSuiteAxis })}</p>}
      {count > maxSuiteRuns && <p className="check-list" role="alert">{t('matrixLimit', { limit: maxSuiteRuns })}</p>}
      <Button variant="outline" disabled={locked || invalid || disabled || !request} onClick={() => void submit(true)}>{t('suitePreview')}</Button>
      {preview && <div className="suite-preview" role="status">
        <strong>{t('matrixReady', { eligible: preview.eligibleRuns, requested: preview.requestedRuns })}</strong>
        {preview.matrix.map((row, i) => <div key={i} data-ready={row.ready} className="check-list">
          <strong>{trackLabel(row)} · {row.excluded ? t('matrixExcluded') : row.ready ? t('preflightReady') : t('notCompatible')}</strong>
          <code>{row.model} · {row.profileId}</code>
          <p>{row.arms.join(' · ')}</p>
          {row.gate && row.gate !== 'PASS' && <p>{t('matrixGate')}</p>}
          {[...row.findings, ...row.warnings].map((f, j) => <p key={j}>{[f.armId, reason(f)].filter(Boolean).join(' · ')}</p>)}
        </div>)}
      </div>}
      {error && <ErrorNote message={error} />}
      <Button disabled={busy || (!accepted && (disabled || invalid || stale || preview?.ready === false))} onClick={() => void submit()}>
        {accepted ? t('viewLive') : t('startTrials', { n: preview?.eligibleRuns ?? count })}
      </Button>
    </div>
  </SheetContent></Sheet>;
}
