import { trackLabel } from '../../../src/core/track-identity';
import { defaultHarness, harnessSupportsModel } from '../../../src/core/harness-contract';
import type { ModelBinding } from '../../../src/core/model-contract';
import type { ReasoningEffort } from '../../../src/core/types';
import { sandboxModes, type SandboxMode } from '../../../src/core/tool-contract';
import { DEFAULT_ARM_ID, launchDefaults } from '../../../src/core/launch-contract';
import { columnLabels } from '../../../src/grader/metric-model';
import { HarnessSettings } from '@/components/HarnessSettings';
import { armFindings, modelFindings, poWarnings, setFindings } from '../../../src/core/compatibility';
import { CatalogActions, RestoreCatalog, useReason, type Hidden } from '@/components/CatalogActions';
import { useI18n } from '@/i18n';
import { type KeyboardEvent, type ReactNode, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import {
  ArrowUpRight, ChevronDown, ChevronLeft, ChevronRight, CircleCheck, History, ListChecks, Maximize2,
  Play, RefreshCw, RotateCcw, ScanLine, SlidersHorizontal, Workflow,
} from 'lucide-react';
import { Button } from '@/components/ui/button';
import { ProfileEditor } from '@/components/ProfileEditor';
import { Help, useModelOptions } from '@/components/LauncherControls';
import { ModelImport, ModelSettings, sanitizeParameters, useParameterLabel } from '@/components/ModelSettings';
import { PackImport, WorkflowDetails } from '@/components/RegistrySheets';
import { WorkflowStatus } from '@/components/WorkflowTools';
import { RunLimits } from '@/components/RunOperations';
import { TrialLaunch, type Dimensions } from '@/components/TrialLaunch';
import { AgentCommands } from '@/components/AgentCommands';
import { ArmAvatar, CircularCheck, InfoTip } from '@/components/AnchorPrimitives';
import { Dialog as DialogPrimitive, RadioGroup } from 'radix-ui';
import { Input } from '@/components/ui/input';
import { Badge } from '@/components/ui/badge';
import { TaskEditor } from '@/components/TaskEditor';
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from '@/components/ui/dialog';
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from '@/components/ui/dropdown-menu';
import { Field, FieldLabel } from '@/components/ui/field';
import { Sheet, SheetContent, SheetDescription, SheetHeader, SheetTitle, SheetTrigger } from '@/components/ui/sheet';
import { Slider } from '@/components/ui/slider';
import { Spinner } from '@/components/ui/spinner';
import { Switch } from '@/components/ui/switch';
import { filterRuns } from '@/lib/runs';
import { ArmIcon, Choice, ErrorNote, Status, useRunFilters } from '@/components/shared';
import {
  createDiscoveryLoader, type DiscoveryViewState, href, navigate, post, RequestFailure, runLink,
  showPage, useQuery, useResource,
} from '@/lib/client';
import type { AdapterInfo, CatalogResponses, GateReport, ModelParams, RunState, TrackInfo } from '@/types';

const defaults = { ...launchDefaults, isolationMode: launchDefaults.isolationMode as SandboxMode, model: '', judgeModel: '' };
const human = '@human';
const follow = '@main';
const chooseReady = (adapters: AdapterInfo[]) => adapters.filter(a => a.vendor.ready).map(a => a.id);

function moveRadio(event: KeyboardEvent<HTMLElement>, onChange: (value: string) => void) {
  const delta = event.key === 'ArrowRight' || event.key === 'ArrowDown' ? 1
    : event.key === 'ArrowLeft' || event.key === 'ArrowUp' ? -1 : 0;
  if (!delta || event.metaKey || event.ctrlKey || event.altKey || event.shiftKey) return;
  const target = event.target instanceof HTMLElement ? event.target.closest<HTMLButtonElement>('[role=radio]') : null;
  if (!target || !event.currentTarget.contains(target)) return;
  const radios = [...event.currentTarget.querySelectorAll<HTMLButtonElement>('[role=radio]:not(:disabled)')];
  const index = radios.indexOf(target);
  if (index < 0 || radios.length < 2) return;
  event.preventDefault();
  event.stopPropagation();
  const next = radios[(index + delta + radios.length) % radios.length];
  next.focus();
  onChange(next.value);
}

export function Launcher({ tracks, adapters: catalog, runs, onCreated, refreshAdapters, refreshTracks: refreshCatalog }: {
  tracks: TrackInfo[]; adapters: AdapterInfo[]; runs: RunState[]; onCreated: (run: RunState) => void;
  refreshAdapters: () => void; refreshTracks: () => void;
}) {
  const { t, num, apiLabel, checkName, checkDetail, findingText, dockerNotice, locale } = useI18n();
  const query = useQuery();
  const [implicit, setImplicit] = useState<string>();
  const requested = query.get('track');
  const selectionId = requested || implicit;
  const track = selectionId ? tracks.find(item => item.trackId === selectionId) : tracks[0];
  const selectedId = track?.trackId;
  // Catalog writes can finish after Back, including a round trip to the same set.
  const selectedSet = useMemo(() => ({ id: selectedId }), [selectedId]);
  const currentSet = useRef(selectedSet);
  useLayoutEffect(() => { currentSet.current = selectedSet; }, [selectedSet]);
  useEffect(() => {
    if (!requested && selectedId) setImplicit(selectedId);
  }, [requested, selectedId]);
  const [config, setConfig] = useState(defaults);
  const [harnessId, chooseHarness] = useState<string>(defaultHarness);
  const [discoveryState, setDiscoveryState] = useState<DiscoveryViewState>({
    probing: false,
    failed: false,
  });
  const discoveryLoader = useMemo(() => createDiscoveryLoader(setDiscoveryState), []);
  useEffect(() => {
    void discoveryLoader.load(false);
    return () => discoveryLoader.dispose();
  }, [discoveryLoader]);
  const clients = useResource<CatalogResponses['harness']>('/api/harnesses');
  const harnesses = clients.data?.harnesses ?? [];
  const harness = harnesses.find(item => item.id === harnessId);
  const sandbox = config.isolationMode === 'docker' ? 'docker' : 'seatbelt';
  const reason = useReason();
  const hidden = useResource<Hidden>('/api/catalog/hidden');
  const imageTracks = useResource<CatalogResponses['set']>(sandbox === 'docker' && tracks.some(t => t.requirements)
    ? '/api/tracks?sandbox=docker' : undefined);
  const refreshImage = imageTracks.refresh;
  const refreshTracks = useCallback(() => { refreshCatalog(); refreshImage(); }, [refreshCatalog, refreshImage]);
  const issuesFor = (item: TrackInfo) => setFindings(item, sandbox, sandbox === 'docker'
    ? imageTracks.data?.tracks.find(t => t.trackId === item.trackId)?.hostIssues : item.hostIssues);
  const hostIssues = track ? issuesFor(track) : [];
  const adapters = catalog.map(a => {
    const vendor = a.readinessBySandbox?.[sandbox] ?? a.vendor;
    const incompatibility = track ? [...hostIssues, ...armFindings(track, a.workflow?.compatibility, a.id)].map(reason).join(' · ') : '';
    return { ...a, incompatibility, vendor: incompatibility ? { ...vendor, ready: false } : vendor };
  });
  const [inspected, inspect] = useState<{ adapter: AdapterInfo; trigger: HTMLButtonElement }>();
  const inspectedAdapter = inspected && adapters.find(a => a.id === inspected.adapter.id);
  const ready = chooseReady(adapters);
  const labels = columnLabels(adapters.map(a => ({ armId: a.id, displayName: a.displayName })));
  const [locate, setLocate] = useState('');
  useEffect(() => {
    if (!locate) return;
    const target = document.getElementById('arm-' + locate);
    if (target) {
      target.scrollIntoView({ block: 'nearest', inline: 'nearest' });
      setLocate('');
    }
  }, [locate, catalog]);
  // Installing a package never opts it into a new (potentially paid) run.
  const [selection, setArms] = useState<string[]>([DEFAULT_ARM_ID]);
  const arms = ready.filter(id => selection.includes(id));
  // Only the suite planner knows compatibility across the entire selection.
  const suiteArms = catalog.filter(a => selection.includes(a.id) &&
    (a.readinessBySandbox?.[sandbox] ?? a.vendor).ready).map(a => a.id);
  const [parameters, setParameters] = useState<Map<string, ModelParams>>(new Map());
  const profiles = useResource<CatalogResponses['profile']>('/api/profiles');
  const profile = profiles.data?.profiles.find(item => item.id === config.profileId);
  const refreshAll = () => { hidden.refresh(); refreshAdapters(); refreshTracks(); profiles.refresh(); registry.refresh(); clients.refresh(); };
  const registry = useResource<CatalogResponses['model']>('/api/models');
  // An agent can add packages while the person is in chat. Refresh catalogs
  // on return without resetting the local draft or changing selected arms.
  const refreshHidden = hidden.refresh, refreshProfiles = profiles.refresh, refreshModels = registry.refresh, refreshHarnesses = clients.refresh;
  useEffect(() => {
    const refresh = () => { refreshTracks(); refreshAdapters(); refreshProfiles(); refreshModels(); refreshHarnesses(); refreshHidden(); };
    window.addEventListener('focus', refresh);
    return () => window.removeEventListener('focus', refresh);
  }, [refreshAdapters, refreshTracks, refreshProfiles, refreshModels, refreshHarnesses, refreshHidden]);
  const models = registry.data?.models ?? [];
  const mainOptions = useModelOptions(models, true, harness);
  const modelId = mainOptions.find(o => !o.disabled && (!config.model || o.value === config.model))?.value ?? '';
  useEffect(() => {
    if (!config.model && modelId && harness) setConfig(previous => previous.model ? previous : { ...previous, model: modelId });
  }, [config.model, modelId, harness]);
  const model = models.find(m => m.id === modelId);
  const parameterLabel = useParameterLabel();
  const otherOptions = useModelOptions(models);
  const modelParams = sanitizeParameters(model, parameters.get(modelId));
  useEffect(() => {
    if (!model) return;
    setParameters(prev => {
      const saved = prev.get(model.id);
      if (!saved) return prev;
      const next = sanitizeParameters(model, saved);
      if (Object.keys(saved).length === Object.keys(next).length &&
          Object.entries(saved).every(([k, v]) => Object.hasOwn(next, k) && next[k] === v)) return prev;
      return new Map(prev).set(model.id, next);
    });
  }, [model]);
  const tags = Object.entries(modelParams).filter(([key, value]) =>
    model?.runner !== 'codex-cli' || key === 'reasoningEffort' || (key === 'serviceTier' && value === 'fast')).slice(0, 2);
  const dockerSelected = sandbox === 'docker';
  const external = harnessId !== defaultHarness;
  const dockerPath = '/api/docker/health' + (external ? '?harness=' + encodeURIComponent(harnessId) : '');
  const docker = useResource<ReturnType<typeof import('../../../src/core/docker.js').dockerHealth>>(dockerSelected ? dockerPath : undefined);
  const cliMissing = !external && !dockerSelected && registry.data?.cliAvailable === false;
  const noAgentModel = external && !model && !!harness && !!registry.data;
  const judgeId = config.judgeModel || modelId;
  const judgeRecord = models.find(m => m.id === judgeId);
  const judgeEffortSchema = judgeRecord?.paramsSchema.properties.reasoningEffort;
  const judgeEffortChoices = judgeEffortSchema?.enum;
  const judgeProfileEffort = [profile?.owner, profile?.router].find(role => role?.model === judgeId)?.reasoningEffort;
  const judgeReasoningEffort = judgeEffortChoices && !judgeEffortChoices.includes('medium')
    ? (judgeProfileEffort && judgeEffortChoices.includes(judgeProfileEffort) ? judgeProfileEffort
      : typeof judgeEffortSchema.default === 'string' && judgeEffortChoices.includes(judgeEffortSchema.default)
        ? judgeEffortSchema.default as ReasoningEffort
        : typeof judgeEffortChoices[0] === 'string' ? judgeEffortChoices[0] as ReasoningEffort : undefined)
    : undefined;
  const compatibility = [...hostIssues, ...(registry.data && profiles.data && model
    ? modelFindings(models, { model: modelId, modelParams, harness: harnessId, isolationMode: sandbox,
      handoffQaEnabled: config.handoffQaEnabled, judgeModel: config.judgeModel,
      ...(judgeReasoningEffort && { judgeReasoningEffort }) }, profile, harness, registry.data.profileModels) : [])];
  if (external && clients.data && !harness && !model) compatibility.push({ code: 'harness_missing', detail: harnessId });
  if (external && harness && !harness.sandboxes.includes(sandbox) && !model)
    compatibility.push({ code: 'harness_sandbox', detail: harness.displayName });
  if (external && !dockerSelected && harness?.sandboxes.includes('seatbelt') && !harness.detected)
    compatibility.push({ code: 'harness_unavailable', detail: harness.displayName });
  const warnings = track ? poWarnings(track, config.oracleEnabled, config.autoApproveEscalations) : [];
  const profileDigest = profile && profiles.data?.profileDigests?.[profile.id];
  const blocked = !harness || !profileDigest || imageTracks.loading || !!imageTracks.error || !!compatibility.length || !track || !profile || !model || cliMissing || (dockerSelected && !docker.data?.available);
  const [busy, setBusy] = useState<'gate' | 'full' | 'launch'>();
  const [error, setError] = useState<Error>();
  const reviewModel = profiles.error || profiles.loading ? undefined : profile?.owner.model;
  const reviewPin = [...models, ...registry.data?.profileModels ?? []].find(m => m.id === reviewModel)?.revision;
  const [result, setGate] = useState<{ digest: string; seedIdentity?: string; reviewPin?: string; report: GateReport }>();
  const gate = result && (!result.reviewPin || result.reviewPin === reviewPin) && result.digest === track?.trackDigest && result.seedIdentity === track.seedIdentity && result.report.trackId === track.trackId &&
    (result.report.trackVersion === track.trackVersion || result.report.status === 'BLOCKED' && !result.report.trackVersion) &&
    (result.report.trackDigest === track.trackDigest || result.report.status === 'BLOCKED' && !result.report.trackDigest)
    ? result.report : undefined;
  useEffect(() => { if (result && !gate) setGate(undefined); }, [result, gate]);
  const [reviewRevision, invalidateReview] = useState(0);
  const [review, setReview] = useState(false);
  const launcherActive = (query.get('tab') || 'launcher') === 'launcher';
  const reviewRequest = useRef(0);
  useLayoutEffect(() => {
    // Navigating away retires the automatic prompt, even on a quick return.
    reviewRequest.current++;
    setReview(false);
  }, [launcherActive, selectedId, track?.trackDigest, track?.seedIdentity]);
  const count = arms.length;
  const concurrency = Math.min(config.concurrency, Math.max(count, 1));
  function patch(changes: Partial<typeof config>) {
    if ('model' in changes || 'profileId' in changes) setGate(undefined);
    setConfig(previous => ({ ...previous, ...changes }));
    setError(undefined);
  }
  function chooseSet(id: string) {
    if (currentSet.current !== selectedSet) return;
    setImplicit(undefined);
    setGate(undefined); setError(undefined); navigate({ track: id }, true);
  }
  function reset() {
    setConfig(defaults); chooseHarness(defaultHarness); setParameters(new Map()); setArms([DEFAULT_ARM_ID]); chooseSet('');
  }
  async function check(full: boolean) {
    if (!track || busy || (full && (!reviewModel || !reviewPin))) return;
    const request = ++reviewRequest.current;
    setError(undefined); setBusy(full ? 'full' : 'gate');
    try {
      const data = await post<GateReport>(`/api/tracks/${encodeURIComponent(track.trackId)}/gate`, {
        skipLlmGate: !full, staticOnly: !full, model: reviewModel,
        ...(full && reviewModel && { expectedTrackDigest: track.trackDigest,
          expectedRevisions: { seedIdentity: track.seedIdentity, modelPins: { [reviewModel]: reviewPin } } }),
      });
      if (data.trackDigest && data.trackDigest !== track.trackDigest) {
        setGate(undefined);
        setError(new Error(t('preflightTrackChanged')));
        refreshTracks();
        return;
      }
      setGate({ digest: track.trackDigest, seedIdentity: track.seedIdentity, reviewPin: full ? reviewPin : undefined, report: data });
      if (request === reviewRequest.current) setReview(true);
    } catch (e) { setError(e as Error); }
    finally { setBusy(undefined); }
  }
  const launchConfig = track && model && count ? {
    ...config, ...(external && { harness: harnessId }), profileId: profile?.id ?? config.profileId,
      model: modelId, trackId: track.trackId, arms, concurrency, modelParams,
    judgeModel: config.judgeModel || modelId,
    ...(judgeReasoningEffort && { judgeReasoningEffort }), skipGate: false,
  } : undefined;
  function reviewedConfig() {
    if (!launchConfig || !profile || !harness || !profileDigest || !track) return;
    const ids = new Set([modelId, launchConfig.judgeModel, profile.owner.model, profile.router.model]);
    const expectedRevisions = { profileDigest, seedIdentity: track.seedIdentity, harnessDigest: harness.digest,
      modelPins: Object.fromEntries([...models, ...registry.data?.profileModels ?? []]
        .filter(m => ids.has(m.id)).map(m => [m.id, m.revision])),
      workflowPins: Object.fromEntries(catalog.flatMap(a => arms.includes(a.id) && a.workflow ? [[a.id, a.workflow.pin]] : [])),
    };
    return { ...launchConfig, expectedTrackDigest: track.trackDigest, expectedRevisions };
  }
  const reviewed = reviewedConfig();
  async function run() {
    if (busy || blocked || !reviewed) return;
    setError(undefined); setBusy('launch');
    try {
      const started = await post<RunState>('/api/runs', reviewed);
      onCreated(started);
      showPage('live', runLink(started.runId));
    } catch (e) {
      if (e instanceof RequestFailure && e.status === 409 && e.code === 'preflightTrackChanged') {
        setGate(undefined);
        setReview(false);
        invalidateReview(n => n + 1);
        refreshAll();
      } else refreshAdapters();
      setError(e as Error);
    }
    finally { setBusy(undefined); }
  }
  function revisions({ trackIds, modelIds, profileIds }: Dimensions) {
    const selected = profiles.data?.profiles.filter(p => profileIds.includes(p.id)) ?? [];
    const ids = new Set([...modelIds, config.judgeModel, ...selected.flatMap(p => [p.owner.model, p.router.model])]);
    return {
      reviewRevision,
      tracks: tracks.filter(s => trackIds.includes(s.trackId)).map(s => [s.trackId, s.trackVersion, s.trackDigest, s.seedIdentity]),
      profiles: selected.map(p => profiles.data?.profileDigests?.[p.id] ?? p), harness: external ? harness?.digest : defaultHarness,
      models: [...models, ...registry.data?.profileModels ?? []].filter(m => ids.has(m.id)).map(m => [m.id, m.revision]),
      workflows: catalog.filter(a => (trackIds.some(id => id !== track?.trackId) ? suiteArms : arms).includes(a.id)).map(a => [a.id, a.workflow?.pin, a.vendor.digest]),
    };
  }
  const [lastProfile, rememberProfile] = useState(profile);
  useEffect(() => { if (profile) rememberProfile(profile); }, [profile]);
  const editingProfile = profile ?? (lastProfile?.id === config.profileId ? lastProfile : undefined);
  const profileProps = editingProfile && {
    onHidden: refreshAll,
    profile: editingProfile, missing: !profile, digest: profiles.data?.profileDigests?.[editingProfile.id],
    registry: models, profileModels: registry.data?.profileModels, builtIn: !!profiles.data?.builtInIds.includes(editingProfile.id),
    onSaved: (profileId: string) => { profiles.refresh(); patch({ profileId }); },
  };
  const setOptions = tracks.map(item => {
    const localized = item.i18n?.[locale] ?? item.i18n?.[locale.split('-')[0]];
    const identity = trackLabel(item);
    const label = localized?.displayName || item.displayName || item.title || item.trackId;
    const subtitle = localized?.subtitle || item.subtitle;
    const issues = issuesFor(item).map(reason).join(' · ');
    return { item, issues, value: item.trackId, label, disabled: !!issues && !item.custom, subtitle: issues || subtitle, code: identity,
      hint: [label, subtitle, identity].filter(Boolean).join(' · ') };
  });
  const bulk = <Button variant="ghost" size="sm" disabled={!!busy || !ready.length}
    onClick={() => setArms(count === ready.length ? [] : ready)}>
    {count === ready.length ? t('clearAll') : t('selectAll')}
  </Button>;
  const tip = (name: string, text: string) => <InfoTip label={t('aboutItem', { name })} text={text} />;
  return <div className="page launcher-page">
    <div className="page-heading">
      <div className="launcher-title"><h1>{t('newBenchmark')}</h1><AgentCommands config={reviewed} />
        <TrialLaunch sets={setOptions} models={mainOptions} profiles={profiles.data?.profiles.map(p => ({ value: p.id, label: apiLabel(p.name) })) ?? []}
          revisions={revisions} suiteArms={suiteArms}
          followJudge={!config.judgeModel} config={launchConfig} disabled={blocked || !!busy || !count} onCreated={onCreated} />
        <RestoreCatalog hidden={hidden.data} refresh={refreshAll} /></div>
      <Button variant="ghost" size="icon-sm" title={t('reset')} aria-label={t('reset')} disabled={!!busy} onClick={reset}>
        <RotateCcw aria-hidden="true" />
      </Button>
    </div>
    {!!(compatibility.length + warnings.length) && <div className="docker-notice" role="status">
      {[...compatibility, ...warnings].map((issue, i) => <p key={i}>{reason(issue)}</p>)}
    </div>}
    {noAgentModel && <div className="docker-notice" role="status">{t('harnessModelHint', { protocol: harness.protocol })}</div>}
    {error && !(review && gate) && <ErrorNote message={error} />}
    {imageTracks.error && <ErrorNote message={imageTracks.error} retry={imageTracks.refresh} />}
    {clients.error && <ErrorNote message={clients.error} retry={clients.refresh} />}
    {profiles.error && <ErrorNote message={profiles.error} retry={profiles.refresh} />}
    {registry.error && <ErrorNote message={registry.error} retry={registry.refresh} />}
    {!profiles.loading && !profiles.error && !profile && <ErrorNote message={t('unknownProfile')} />}
    {!count && <ErrorNote message={t('selectReady')} />}
    {cliMissing && <div role="status" className="cli-notice">{t('cliOffline')} <code>npm install -g @openai/codex</code></div>}
    {dockerSelected && !docker.data?.available && <div className="docker-notice" role="status">
      {docker.loading ? t('checkingDocker') : <>
        <p>{dockerNotice(docker.data)}</p>
        {external && <p>{t('harnessDockerHint')}</p>}
        <div className="actions">{(!external || harness?.sandboxes.includes('seatbelt')) &&
          <Button size="sm" variant="outline" onClick={() => patch({ isolationMode: 'seatbelt' })}>{t('useSeatbelt')}</Button>}
          <Button size="sm" variant="ghost" onClick={docker.refresh}>{t('retry')}</Button></div>
      </>}
    </div>}
    <CatalogRail title={t('evaluationSets')} icon={<ListChecks />} searchLabel={t('searchTracks')}
      items={setOptions} itemKey={option => option.value} keywords={option => option.hint}
      selected={track ? 1 : 0} value={selectedId ?? ''} choose={chooseSet}
      actions={<>
        <TaskEditor track={track?.custom ? track : undefined} onSaved={(id, original) => {
          refreshTracks();
          if (original !== selectedSet.id || currentSet.current !== selectedSet) return;
          setGate(undefined);
          if (!id) chooseSet(tracks.find(item => item.trackId !== original)?.trackId ?? '');
          else if (id !== original) chooseSet(id);
        }} />
        <PackImport type="tracks" sequence disabled={!!busy} onSaved={id => { refreshTracks(); chooseSet(id); }} />
        <PackImport type="tracks" disabled={!!busy} onSaved={id => { refreshTracks(); chooseSet(id); }} />
      </>}>
      {({ item, label, code, subtitle, issues, disabled }, expanded) => {
        const checked = item.trackId === selectedId;
        const active = checked && !expanded;
        return <>
          <DialogInfo track={item} active={active} subtitle={subtitle}
            onCatalog={id => { refreshAll(); if (id || checked) chooseSet(id ?? ''); }}>
            <strong>{label}</strong><code>{code}</code>
            <span className="item-subtitle" id={active ? 'set-subtitle' : undefined}>{subtitle || apiLabel(item.description)}</span>
            <span className="card-meta"><Badge variant="secondary">{item.language}</Badge>
              {t('tasks', { count: num(item.tasks.length) })}
              {!!item.epochs?.length && <Badge variant="secondary">E1–E{item.epochs.length}</Badge>}
              <span className="ready" data-missing={!!issues} title={issues}><i />{t(issues ? 'toolBlocked' : 'ready')}</span>
            </span>
          </DialogInfo>
          <RadioGroup.Item className="card-check" value={item.trackId} aria-label={label} disabled={!!busy || disabled}>
            <CircularCheck checked={checked} />
          </RadioGroup.Item>
        </>;
      }}
    </CatalogRail>
    <CatalogRail title={t('workflows')} icon={<Workflow />} searchLabel={t('searchWorkflows')}
      items={adapters} itemKey={a => a.id} keywords={a => [a.id, labels.get(a.id), apiLabel(a.paradigm)].join(' ')}
      selected={count} available={ready.length} bulk={bulk}
      actions={<PackImport type="workflows" disabled={!!busy} onSaved={id => { setLocate(id); refreshAdapters(); }} />}>
      {(a, expanded) => {
        const checked = arms.includes(a.id);
        const label = labels.get(a.id)!;
        const control = a.id === DEFAULT_ARM_ID;
        return <>
          <div className="arm-card-head">
            <ArmAvatar id={a.id} name={label} size={28}
              icon={control || a.color ? <ArmIcon id={a.id} color={a.color} /> : undefined} />
            <button className="card-body" aria-label={t('inspectArm', { name: label })}
              onClick={event => inspect({ adapter: a, trigger: event.currentTarget })}>
              <strong translate="no" title={label}>{label}</strong>
            </button>
          </div>
          <span className="card-meta"><Badge variant="secondary">{control ? t('baseline') : apiLabel(a.paradigm)}</Badge>
            <code>{control ? t('builtIn') : apiLabel(a.vendor.version.replace('snapshot-', '').slice(0, 10))}</code>
          </span>
          <WorkflowStatus adapter={a} />
          <button className="card-check" id={expanded ? undefined : 'arm-' + a.id} role="checkbox" aria-label={label}
            aria-checked={checked} disabled={!!busy || !a.vendor.ready}
            onClick={() => setArms(prev => prev.includes(a.id) ? prev.filter(id => id !== a.id) : [...prev, a.id])}>
            <CircularCheck checked={checked} />
          </button>
        </>;
      }}
    </CatalogRail>
    {inspected && <WorkflowDetails key={inspected.adapter.id} sandbox={sandbox}
      adapter={inspectedAdapter ?? inspected.adapter} missing={!inspectedAdapter}
      trigger={inspected.trigger} onClose={() => inspect(current => current === inspected ? undefined : current)} onCatalog={id => {
        if (id) setLocate(id); refreshAll();
      }} onChange={removed => {
        if (removed) setArms(prev => prev.filter(id => id !== inspected.adapter.id));
        refreshAdapters();
      }} />}
    <section className="panel config">
      <div className="panel-heading">
        <div className="heading-cluster"><SlidersHorizontal aria-hidden="true" /><h2>{t('runConfiguration')}</h2></div>
      </div>
      <div className="launch-settings">
        <div className="config-grid runtime-row">
          <Field>
            <div className="field-heading"><h3>{t('environment')}</h3><Help name={t('environment')} text={t('environmentHelp')} /></div>
            <HarnessSettings id={harnessId} catalog={harnesses} mode={sandbox} pending={clients.loading} disabled={!!busy}
              choose={id => { chooseHarness(id); patch({ model: '' }); }}
              docker={() => patch({ isolationMode: 'docker' })} refresh={() => { clients.refresh(); docker.refresh(); }} />
          </Field>
          <Field><FieldLabel htmlFor="sandbox">{t('sandbox')}</FieldLabel>
            <Choice id="sandbox" label={t('sandbox')} value={config.isolationMode} disabled={!!busy}
              options={sandboxModes.map(value => ({ value, label: t(value) }))}
              onChange={value => {
                const isolationMode = sandboxModes.find(mode => mode === value);
                if (isolationMode === 'docker') docker.refresh();
                if (isolationMode) patch({ isolationMode });
              }} />
          </Field>
          <Field className="parallel-field"><div className="row"><FieldLabel id="parallel-label">{t('maxSessions')}</FieldLabel>
            {tip(t('maxSessions'), t('tipConcurrency'))}
            <output className="value-chip" aria-labelledby="parallel-label">{count ? concurrency : 0}</output></div>
            <Slider id="parallel" aria-labelledby="parallel-label" min={1} max={Math.max(2, Math.min(12, count))}
              value={[concurrency]} step={1} disabled={count < 2 || !!busy} onValueChange={([v]) => patch({ concurrency: v })} />
          </Field>
          <Field className="quota-setting">
            <div className="field-heading"><h3>{t('quotaLimits')}</h3>{tip(t('quotaLimits'), t('runLimitsHelp'))}</div>
            <RunLimits values={config} change={patch} config={reviewed} revision={launchConfig && revisions({
              trackIds: [launchConfig.trackId], modelIds: [launchConfig.model], profileIds: [launchConfig.profileId],
            })} />
          </Field>
        </div>
        <div className="config-grid identity">
          <Field>
            <div className="field-heading"><FieldLabel htmlFor="model">{t('model')}</FieldLabel>
              {model && tags.length > 0 && <span className="parameter-tags">
                {tags.map(([key, value]) => <code className="value-chip" key={key}>{parameterLabel(model, key, value)}</code>)}
              </span>}
            </div>
            <div className="control-strip">
              <Choice id="model" label={t('model')} value={modelId} placeholder={t('modelEmpty')} disabled={!!busy || registry.loading}
                options={mainOptions} onChange={model => patch({ model })} />
              {model && <ModelSettings model={model} key={model.id} values={modelParams} onHidden={refreshAll}
                onApply={values => setParameters(prev => new Map(prev).set(model.id, values))} />}
              <ModelImport suggestedProtocol={external ? harness?.protocol : undefined}
                canSelect={record => (!external || !!harness) && harnessSupportsModel(harness, record as unknown as ModelBinding)}
                onSaved={id => { registry.refresh(); if (id) patch({ model: id }); }} />
            </div>
          </Field>
          <Field>
            <div className="po-heading">
              <div className="field-heading"><FieldLabel htmlFor="profileId">{t('virtualPo')}</FieldLabel>
                {tip(t('virtualPo'), t('poHelp'))}</div>
              <div className="field-heading auto-rule">
                <label htmlFor="autoApproveEscalations">{t('autoShort')}</label>
                {tip(t('escalationSwitch'), t('escalationHelp'))}
                <Switch id="autoApproveEscalations" aria-label={t('escalationSwitch')} checked={config.autoApproveEscalations}
                  disabled={!!busy} onCheckedChange={autoApproveEscalations => patch({ autoApproveEscalations })} />
              </div>
            </div>
            <div className="control-strip">
              <Choice id="profileId" label={t('virtualPo')} value={config.oracleEnabled ? profile?.id ?? '' : human}
                disabled={!!busy || profiles.loading} options={[{ value: human, label: t(config.autoApproveEscalations ? 'poOffAuto' : 'poOff') },
                  ...(profiles.data?.profiles.map(item => ({ value: item.id, label: apiLabel(item.name), hint: apiLabel(item.description) })) ?? [])]}
                onChange={profileId => patch(profileId === human ? { oracleEnabled: false } : { profileId, oracleEnabled: true })} />
              {profileProps && <><ProfileEditor {...profileProps} key={'edit-' + profileProps.profile.id} />
                <ProfileEditor {...profileProps} key={'add-' + profileProps.profile.id} create /></>}
            </div>
          </Field>
        </div>
        <section className="optional-bar" aria-label={t('optionalTests')}>
          <div className="test-choice">
            <div className="field-heading"><h3>{t('reworkRounds')}</h3>{tip(t('reworkRounds'), t('reworkInfo'))}</div>
            <RadioGroup.Root className="rounds" aria-label={t('reworkRounds')} disabled={!!busy}
              value={String(config.reworkEnabled ? config.maxReworkRounds : 0)}
              onValueChange={value => patch({ reworkEnabled: value !== '0', maxReworkRounds: Number(value) })}
              onKeyDownCapture={event => moveRadio(event, value => patch({ reworkEnabled: value !== '0', maxReworkRounds: Number(value) }))}>
              {(['0', '1', '2'] as const).map(value => <RadioGroup.Item key={value} value={value}>{value}</RadioGroup.Item>)}
            </RadioGroup.Root>
          </div>
          <div className="test-choice">
            <div className="field-heading"><FieldLabel htmlFor="judgeModel">{t('handoffQa')}</FieldLabel>
              {tip(t('handoffQa'), t('handoffInfo'))}</div>
            <Choice id="judgeModel" label={t('handoffQa')} disabled={!!busy}
              value={config.handoffQaEnabled ? config.judgeModel || follow : '@off'}
              options={[{ value: '@off', label: t('handoffQaOff') }, { value: follow, label: t('followAgent'), disabled: external }, ...otherOptions]}
              onChange={value => patch(value === '@off' ? { handoffQaEnabled: false }
                : { handoffQaEnabled: true, judgeModel: value === follow ? '' : value })} />
          </div>
        </section>
        <DiscoveryStrip
          discovery={discoveryState.discovery}
          probing={discoveryState.probing}
          failed={discoveryState.failed}
          disabled={!!busy}
          onRefresh={() => void discoveryLoader.load(true)}
        />
      </div>
      <footer className="launch-footer">
        <span aria-live="polite">{t('trackSummary', { count: num(track ? 1 : 0) })} × {t(count === 1 ? 'oneWorkflow' : 'workflowCount', { count: num(count) })}</span>
        <div className="actions launch-actions">
          {gate &&
            <Button variant="ghost" size="sm" onClick={() => setReview(true)}>
            <Status value={gate.status} />{t('gateDetails')}</Button>}
          <div className="preflight-actions">
            <Help name={t('preflight')} text={t('preflightHelp')} />
            <Button variant="outline" disabled={!!busy || !track} onClick={() => void check(false)}>
              {busy === 'gate' || busy === 'full' ? <Spinner aria-label={t('spinner')} /> : <ScanLine aria-hidden="true" />}{t('preflight')}
            </Button>
            <DropdownMenu><DropdownMenuTrigger asChild>
              <Button variant="outline" size="icon" disabled={!!busy || !track} aria-label={t('preflightMenu')}><ChevronDown aria-hidden="true" /></Button>
            </DropdownMenuTrigger><DropdownMenuContent align="end">
              <DropdownMenuItem onSelect={() => void check(false)}><ScanLine aria-hidden="true" />{t('staticPreflight')}</DropdownMenuItem>
              <DropdownMenuItem disabled={!reviewPin} onSelect={() => void check(true)}><CircleCheck aria-hidden="true" />{t('aiPreflight')}</DropdownMenuItem>
            </DropdownMenuContent></DropdownMenu>
          </div>
          <Button disabled={!!busy || !count || blocked} onClick={() => void run()}>
            {busy === 'launch' ? <Spinner aria-label={t('spinner')} /> : <Play data-icon="inline-start" aria-hidden="true" fill="currentColor" />}
            {busy === 'launch' ? t('starting') : t('runBenchmark')}
          </Button>
        </div>
      </footer>
    </section>
    {launcherActive && runs.length > 0 && <RecentRuns runs={runs} />}
    <Dialog open={launcherActive && review && !!gate} onOpenChange={open => {
      if (!open) reviewRequest.current++;
      setReview(open);
    }}>
      <DialogContent><DialogHeader><DialogTitle>{t('preLaunch')}</DialogTitle>
        <DialogDescription>{gate && trackLabel(gate)} · {gate?.llmAuditRan ? t('fullAudit') : gate?.llmAuditAttempted ? t('incompleteAudit') : t('staticPreflight')}</DialogDescription>
      </DialogHeader>
      {error && <ErrorNote message={error} />}
      {gate && <div className="checks-list">
        {gate.checks.map(c => <div key={c.id}>
          <div className="row"><strong>{checkName(c)}</strong><Status value={c.status} /></div>
          <p>{checkDetail(c)}</p></div>)}
        {gate.findings.map((f, i) => <div key={i}><strong>{f.location}</strong><p>{findingText(f)}</p></div>)}
        {!gate.llmAuditRan && <Button variant="outline" disabled={!!busy || !reviewPin} onClick={() => void check(true)}>
          {busy === 'full' && <Spinner aria-label={t('spinner')} />}{t('aiPreflight')}</Button>}
      </div>}
      </DialogContent>
    </Dialog>
  </div>;
}

const DISCOVERY_KINDS = ['antigravity', 'cursor', 'opencode', 'claude', 'codex'] as const;

function DiscoveryStrip({
  discovery,
  probing,
  failed,
  disabled,
  onRefresh,
}: {
  discovery?: CatalogResponses['discovery'];
  probing: boolean;
  failed: boolean;
  disabled: boolean;
  onRefresh: () => void;
}) {
  const { t, num } = useI18n();
  if (discovery?.enabled === false) return null;
  if (!discovery && !failed) return null;
  const quotaSummary = (kind: (typeof DISCOVERY_KINDS)[number]) => {
    const entry = discovery?.quotas?.find(item => item.kind === kind);
    if (!entry) return undefined;
    if (entry.status === 'needs_auth') return t('discoveryNeedsSignIn');
    if (entry.status !== 'ok') return undefined;
    if (entry.quotaKind === 'plan_only') return entry.plan || t('discoveryPlanOnly');
    if (entry.quotaKind === 'usage_stats') {
      const prompts = entry.usageStats?.prompts;
      return typeof prompts === 'number'
        ? t('discoveryUsagePrompts', { count: num(prompts) })
        : t('discoveryUsageOnly');
    }
    if (entry.quotaKind !== 'quota') return undefined;
    if (entry.exhausted) return t('discoveryQuotaExhausted');
    const percents = entry.windows
      .map(w => w.remainingPercent)
      .filter((v): v is number => typeof v === 'number' && Number.isFinite(v));
    if (percents.length > 0) {
      const lowest = Math.round(Math.min(...percents));
      return t('discoveryQuotaLow', { percent: num(lowest) });
    }
    return t('discoveryQuotaReady');
  };
  const detectedCount = discovery
    ? DISCOVERY_KINDS.filter(k => discovery.adapters.some(a => a.kind === k && a.detected)).length
    : 0;
  const noticeText = failed ? t(discovery ? 'discoveryRefreshFailed' : 'discoveryUnavailable') : '';
  const liveText = noticeText
    || (discovery ? `${t('discoveryTitle')}: ${num(detectedCount)} / ${num(DISCOVERY_KINDS.length)}` : '');
  return (
    <div className="discovery-strip" role="group" aria-label={t('discoveryTitle')}>
      <span className="discovery-label">{t('discoveryTitle')}</span>
      <span className="sr-only" role="status" aria-live="polite">{liveText}</span>
      {discovery && (
        <div className="discovery-items">
          {DISCOVERY_KINDS.map(kind => {
            const adapter = discovery.adapters.find(item => item.kind === kind);
            const detected = Boolean(adapter?.detected);
            const modelCount = discovery.models.find(item => item.kind === kind)?.models.length ?? 0;
            const quotaText = detected ? quotaSummary(kind) : undefined;
            return (
              <span key={kind} className="discovery-pill" data-detected={detected}>
                <code translate="no">{kind}</code>
                {detected && modelCount > 0 && (
                  <span>{t('discoveryModels', { count: num(modelCount) })}</span>
                )}
                {detected && quotaText && <span>{quotaText}</span>}
                {detected && modelCount === 0 && !quotaText && (
                  <span>{t('harnessDetected')}</span>
                )}
                {!detected && <span>{t('harnessAbsent')}</span>}
              </span>
            );
          })}
        </div>
      )}
      {noticeText && <span className="discovery-note">{noticeText}</span>}
      <Button
        variant="ghost"
        size="icon-sm"
        disabled={probing || disabled}
        aria-label={t('discoveryRefresh')}
        title={t('discoveryRefresh')}
        onClick={onRefresh}
      >
        <RefreshCw aria-hidden="true" />
      </Button>
    </div>
  );
}

function RecentRuns({ runs }: { runs: RunState[] }) {
  const { t, num } = useI18n();
  const { status, search, statusControl, searchControl } = useRunFilters();
  const matches = filterRuns(runs, status, search);
  return <section className="panel recent">
    <div className="panel-heading history-heading">
      <div className="heading-cluster"><History aria-hidden="true" /><h2>{t('historyTitle')}</h2>
        <span className="counter" role="status">{num(matches.length)} / {num(runs.length)}</span>
      </div>
      {searchControl}
    </div>
    <div className="run-filters history-filters">
      {statusControl}
      {(status !== 'all' || search) && <Button size="sm" variant="ghost" onClick={() => navigate({ runStatus: null, runSearch: null }, true)}>
        <RotateCcw />{t('clearFilters')}</Button>}
    </div>
    {matches.length ? <RunRows key={status + ':' + search} runs={matches} /> :
      <p className="recent-empty">{t('noMatchingRuns')}</p>}
  </section>;
}

const runBatch = 12;
function RunRows({ runs }: { runs: RunState[] }) {
  const { t, date, num } = useI18n();
  const sentinel = useRef<HTMLDivElement>(null);
  const [limit, setLimit] = useState(runBatch);
  useEffect(() => {
    if (!sentinel.current || limit >= runs.length) return;
    const observer = new IntersectionObserver(([entry]) => {
      if (entry.isIntersecting) setLimit(limit + runBatch);
    }, { rootMargin: '0px 0px 240px' });
    observer.observe(sentinel.current);
    return () => observer.disconnect();
  }, [limit, runs.length]);
  return <div>
    {runs.slice(0, limit).map(r => <a className="recent-row" key={r.runId} href={href({ tab: 'live', ...runLink(r.runId) })}>
      <code>{trackLabel(r)}</code><span>{date(r.createdAt)}</span>
      <span>{t(r.config.arms.length === 1 ? 'oneArm' : 'arms', { count: num(r.config.arms.length) })}</span>
      <Status value={r.gateStatus === 'BLOCKED' ? 'blocked' : r.status} pauseReason={r.pauseReason} /><ArrowUpRight aria-hidden="true" />
    </a>)}
    {limit < runs.length && <div ref={sentinel} aria-hidden="true" />}
  </div>;
}

function DialogInfo({ track, onCatalog, active, subtitle, children }: {
  track: TrackInfo; onCatalog: (id?: string) => void; active: boolean; subtitle?: string; children: ReactNode;
}) {
  const { t, apiLabel } = useI18n();
  const [open, setOpen] = useState(false);
  return <Sheet open={open} onOpenChange={setOpen}>
    <SheetTrigger asChild>
      <button className="card-body" id={active ? 'track' : undefined}
        aria-describedby={active && subtitle ? 'set-subtitle' : undefined}>
        {children}
        <span className="sr-only"> · {t('setDetails')}</span>
      </button>
    </SheetTrigger>
    <SheetContent><SheetHeader><SheetTitle>{track.title}</SheetTitle><SheetDescription>{apiLabel(track.description)}</SheetDescription></SheetHeader>
      {!track.custom && <CatalogActions kind="set" id={track.trackId} finish={id => { setOpen(false); onCatalog(id); }} />}
      <dl className="facts">
        {track.verifyOnly && <div><dt>{t('verificationCommands')}</dt><dd>{t('verifyOnly')}</dd></div>}
        {track.forkedFrom && <div><dt>{t('copiedFrom')}</dt><dd><code>{track.forkedFrom.id}</code></dd></div>}
        <div><dt>{t('evaluationSet')}</dt><dd><code>{trackLabel(track)}</code></dd></div>
        <div><dt>{t('language')}</dt><dd>{track.language}</dd></div>
        <div><dt>{t('startingPoint')}</dt><dd>{apiLabel(track.kind)}</dd></div>
        {!!track.epochs?.length && <div><dt>{t('epochCount')}</dt><dd>{track.epochs.length}</dd></div>}
        {!!track.protectedPaths?.length && <div><dt>{t('protectedPaths')}</dt><dd><code>{track.protectedPaths.join(', ')}</code></dd></div>}
      </dl>
      <h3 className="sequence-title">{t('taskSequence')}</h3>
      <ol className="sequence">{track.tasks.map(task => {
        const epoch = track.epochs?.findIndex(e => e.taskIds.includes(task.id)) ?? -1;
        return <li key={task.id}><code>{String(task.order).padStart(2, '0')}</code>
          <span>{apiLabel(task.title)}</span><code>{task.id}</code>
          {epoch >= 0 && <Badge variant="secondary" title={track.epochs?.[epoch]?.title}>E{epoch + 1}</Badge>}</li>;
      })}</ol>
    </SheetContent>
  </Sheet>;
}

function CatalogRail<T>({ title, icon, items, itemKey, keywords, searchLabel, selected, available = items.length,
  value, choose, actions, bulk, children }: {
  title: string; icon: ReactNode; items: T[]; itemKey: (item: T) => string; keywords: (item: T) => string;
  searchLabel: string; selected: number; available?: number; value?: string; choose?: (id: string) => void;
  actions: ReactNode; bulk?: ReactNode; children: (item: T, expanded: boolean) => ReactNode;
}) {
  const { t, num } = useI18n();
  const rail = useRef<HTMLDivElement>(null);
  const [search, setSearch] = useState('');
  const [bounds, setBounds] = useState({ start: true, end: true });
  const measure = useCallback(() => {
    const el = rail.current;
    if (el) setBounds({ start: el.scrollLeft <= 1, end: el.scrollLeft + el.clientWidth >= el.scrollWidth - 1 });
  }, []);
  useLayoutEffect(() => {
    const el = rail.current!;
    const observer = new ResizeObserver(measure);
    observer.observe(el);
    measure();
    return () => observer.disconnect();
  }, [items.length, measure]);
  useLayoutEffect(() => {
    const el = rail.current;
    const active = el?.querySelector<HTMLElement>('[aria-checked=true]');
    if (value && el && active) {
      const card = active.closest('.rail-card')!;
      const offset = card.getBoundingClientRect().left - el.getBoundingClientRect().left;
      if (offset < 0 || offset + card.clientWidth > el.clientWidth) el.scrollLeft += offset - 4;
    }
  }, [value, items.length]);
  function move(direction: number) {
    const el = rail.current!;
    el.scrollBy({ left: direction * (el.clientWidth - 20) });
  }
  function cards(expanded: boolean) {
    const query = expanded ? search.trim().toLocaleLowerCase() : '';
    const visible = query ? items.filter(item => keywords(item).toLocaleLowerCase().includes(query)) : items;
    const content = visible.length ? visible.map(item =>
      <div key={itemKey(item)} className="rail-card">{children(item, expanded)}</div>) :
      <p role="status" className="empty-set">{t(query || !choose ? 'noCatalogMatches' : 'noTracks')}</p>;
    const props = { className: expanded ? 'catalog-grid' : 'rail', ref: expanded ? undefined : rail,
      onScroll: expanded ? undefined : measure, 'aria-label': title };
    return choose && visible.length ? <RadioGroup.Root {...props} value={value} onValueChange={choose}
      onKeyDownCapture={event => moveRadio(event, choose)}>{content}</RadioGroup.Root>
      : <div {...props} role="group">{content}</div>;
  }
  return <section className={choose ? 'panel task-panel' : 'panel workflow-panel'} aria-label={title}>
    <div className="panel-heading">
      <div className="heading-cluster">{icon}<h2>{title}</h2>
        <span className="counter" aria-live="polite">{num(selected)} / {num(available)}</span>
      </div>
      <div className="rail-tools">
        {bulk}
        <div className="rail-arrows" onKeyDown={event => {
          if (event.key !== 'Home' && event.key !== 'End') return;
          event.preventDefault();
          rail.current!.scrollLeft = event.key === 'Home' ? 0 : rail.current!.scrollWidth;
        }}>
          <Button variant="ghost" size="icon-sm" disabled={bounds.start} aria-label={t('previousPage', { name: title })}
            onClick={() => move(-1)}><ChevronLeft /></Button>
          <Button variant="ghost" size="icon-sm" disabled={bounds.end} aria-label={t('nextPage', { name: title })}
            onClick={() => move(1)}><ChevronRight /></Button>
        </div>
        <div className="rail-actions">
          <Dialog onOpenChange={() => setSearch('')}>
            <DialogPrimitive.Trigger asChild>
              <Button className="expand" variant="outline" disabled={!items.length}><Maximize2 />{t('expandAll')}</Button>
            </DialogPrimitive.Trigger>
            <DialogContent className="expand-modal" aria-describedby={undefined}>
              <header><DialogTitle>{title}</DialogTitle>
                <Input type="search" value={search} placeholder={searchLabel} aria-label={searchLabel}
                  onChange={event => setSearch(event.target.value)} />
              </header>
              {cards(true)}
              <footer><span aria-live="polite">{t('catalogSelected', { count: num(selected) })}</span>{bulk}
                <DialogPrimitive.Close asChild><Button>{t('done')}</Button></DialogPrimitive.Close>
              </footer>
            </DialogContent>
          </Dialog>
          {actions}
        </div>
      </div>
    </div>
    {cards(false)}
  </section>;
}
