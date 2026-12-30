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
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import {
  ArrowUpRight, ChevronDown, ChevronRight, CircleCheck, History, Info, ListChecks,
  Play, RotateCcw, ScanLine, SlidersHorizontal, Workflow,
} from 'lucide-react';
import { Button } from '@/components/ui/button';
import { ProfileEditor } from '@/components/ProfileEditor';
import { Help, SettingsSheet, useModelOptions } from '@/components/LauncherControls';
import { ModelImport, ModelSettings, sanitizeParameters, useParameterLabel } from '@/components/ModelSettings';
import { PackImport, WorkflowDetails } from '@/components/RegistrySheets';
import { WorkflowStatus } from '@/components/WorkflowTools';
import { RunLimits } from '@/components/RunOperations';
import { TrialLaunch, type Dimensions } from '@/components/TrialLaunch';
import { AgentCommands } from '@/components/AgentCommands';
import { usePages } from '@/components/ui/page-controls';
import { Badge } from '@/components/ui/badge';
import { TaskEditor } from '@/components/TaskEditor';
import { Checkbox } from '@/components/ui/checkbox';
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from '@/components/ui/dialog';
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from '@/components/ui/dropdown-menu';
import { Field, FieldLabel } from '@/components/ui/field';
import { Sheet, SheetContent, SheetDescription, SheetHeader, SheetTitle, SheetTrigger } from '@/components/ui/sheet';
import { Slider } from '@/components/ui/slider';
import { Spinner } from '@/components/ui/spinner';
import { Switch } from '@/components/ui/switch';
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '@/components/ui/table';
import { filterRuns } from '@/lib/runs';
import { ArmIcon, Choice, ErrorNote, Status, useRunFilters } from '@/components/shared';
import { href, navigate, post, RequestFailure, runLink, showPage, useQuery, useResource } from '@/lib/client';
import type { AdapterInfo, CatalogResponses, GateReport, ModelParams, RunState, TrackInfo } from '@/types';

const defaults = { ...launchDefaults, isolationMode: launchDefaults.isolationMode as SandboxMode, model: '', judgeModel: '' };
const workflowsPerPage = 5;
const tasksPerPage = 4;
const human = '@human';
const follow = '@main';
const chooseReady = (adapters: AdapterInfo[]) => adapters.filter(a => a.vendor.ready).map(a => a.id);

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
  const workflowPages = usePages(adapters, workflowsPerPage, t('workflows'));
  const trackKey = track && trackLabel(track);
  const taskPages = usePages(track?.tasks ?? [], tasksPerPage, t('taskSequence'), trackKey);
  const [locate, setLocate] = useState('');
  const importedIndex = adapters.findIndex(item => item.id === locate);
  const pageToShow = Math.floor(importedIndex / workflowsPerPage);
  const jump = workflowPages.go;
  useEffect(() => {
    if (locate && pageToShow >= 0) { jump(pageToShow); setLocate(''); }
  }, [jump, locate, pageToShow]);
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
    return { value: item.trackId, label, disabled: !!issues && !item.custom, subtitle: issues || subtitle, code: identity,
      hint: [label, subtitle, identity].filter(Boolean).join(' · ') };
  });
  const selectedSubtitle = setOptions.find(option => option.value === track?.trackId)?.subtitle;
  return <div className="page launcher-page">
    <div className="page-heading">
      <div className="launcher-title"><h1>{t('newBenchmark')}</h1><AgentCommands config={reviewed} />
        <TrialLaunch sets={setOptions} models={mainOptions} profiles={profiles.data?.profiles.map(p => ({ value: p.id, label: apiLabel(p.name) })) ?? []}
          revisions={revisions} suiteArms={suiteArms}
          followJudge={!config.judgeModel} config={launchConfig} disabled={blocked || !!busy || !count} onCreated={onCreated} />
        <RestoreCatalog hidden={hidden.data} refresh={refreshAll} /></div>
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
    <div className="launch-grid">
      <div className="column launch-plan">
        <section className="panel workflow-panel" {...workflowPages.region}>
          <div className="panel-heading">
            <div className="heading-cluster"><Workflow aria-hidden="true" /><h2>{t('workflows')}</h2>
              <span className="counter" aria-live="polite">{count} / {ready.length}</span>
            </div>
            {workflowPages.controls}
            <div className="workflow-actions">
              <Button variant="ghost" size="sm" disabled={!!busy || !ready.length} onClick={() => setArms(count === ready.length ? [] : ready)}>
                {count === ready.length ? t('clearAll') : t('selectAll')}
              </Button>
              <PackImport type="workflows" disabled={!!busy} onSaved={id => { setLocate(id); refreshAdapters(); }} />
            </div>
          </div>
          <div className="workflow-slide" key={workflowPages.index} {...workflowPages.slide}>
          <Table className="arm-table">
            <TableHeader><TableRow>
              <TableHead>{t('workflow')}</TableHead><TableHead className="paradigm">{t('approach')}</TableHead>
              <TableHead className="version">{t('version')}</TableHead><TableHead>{t('status')}</TableHead>
              <TableHead><span className="sr-only">{t('details')}</span></TableHead>
            </TableRow></TableHeader>
            <TableBody>{workflowPages.items.map(a => {
              const selected = arms.includes(a.id);
              const label = labels.get(a.id)!;
              return <TableRow key={a.id} data-unselected={!selected} data-unavailable={!a.vendor.ready}>
                <TableCell>
                  <div className="arm-name">
                    <Checkbox id={`arm-${a.id}`} checked={selected} disabled={!!busy || !a.vendor.ready}
                      onCheckedChange={checked => setArms(previous => checked
                        ? [...new Set([...previous, a.id])] : previous.filter(id => id !== a.id))} />
                    <label htmlFor={`arm-${a.id}`}><ArmIcon id={a.id} color={a.color} />
                      <span translate="no" title={label} data-disambiguated={label !== a.displayName}>{label}</span></label>
                  </div>
                </TableCell>
                <TableCell className="paradigm">{a.id === DEFAULT_ARM_ID ? t('baseline') : apiLabel(a.paradigm)}</TableCell>
                <TableCell className="version"><code>
                  {a.id === DEFAULT_ARM_ID ? t('builtIn') : apiLabel(a.vendor.version.replace('snapshot-', '').slice(0, 10))}</code></TableCell>
                <TableCell><WorkflowStatus adapter={a} /></TableCell>
                <TableCell><Button size="icon-sm" variant="ghost" aria-label={t('inspectArm', { name: label })}
                  onClick={event => inspect({ adapter: a, trigger: event.currentTarget })}>
                  <ChevronRight aria-hidden="true" />
                </Button></TableCell>
              </TableRow>;
            })}</TableBody>
          </Table></div>
          {inspected && <WorkflowDetails key={inspected.adapter.id} sandbox={sandbox}
            adapter={inspectedAdapter ?? inspected.adapter} missing={!inspectedAdapter}
            trigger={inspected.trigger} onClose={() => inspect(current => current === inspected ? undefined : current)} onCatalog={id => {
              if (id) setLocate(id); refreshAll();
            }} onChange={removed => {
              if (removed) setArms(prev => prev.filter(id => id !== inspected.adapter.id));
              refreshAdapters();
            }} />}
        </section>
        <section className="panel task-panel" {...taskPages.region}>
          <div className="panel-heading"><div className="heading-cluster"><ListChecks aria-hidden="true" /><h2>{t('taskSequence')}</h2>
            <span className="counter">{num(track?.tasks.length ?? 0)}</span></div>
            {taskPages.controls}
            <div className="workflow-actions">
              {track && <DialogInfo key={trackKey} track={track} onCatalog={id => { refreshAll(); chooseSet(id ?? ''); }} />}
              <TaskEditor track={track?.custom ? track : undefined} onSaved={(id, original) => {
                refreshTracks();
                if (original !== selectedSet.id || currentSet.current !== selectedSet) return;
                setGate(undefined);
                if (!id) chooseSet(tracks.find(item => item.trackId !== original)?.trackId ?? '');
                else if (id !== original) chooseSet(id);
              }} />
              <PackImport type="tracks" sequence disabled={!!busy} onSaved={id => { refreshTracks(); chooseSet(id); }} />
            </div>
          </div>
          <div key={trackKey + '-' + taskPages.index} {...taskPages.slide} className="task-slide">
            {track ? <ol className="sequence" start={taskPages.items[0]?.order}>
              {taskPages.items.map(task => {
                const epoch = track.epochs?.findIndex(e => e.taskIds.includes(task.id)) ?? -1;
                const title = apiLabel(task.title);
                return <li key={task.id}><code>{String(task.order).padStart(2, '0')}</code><span title={title}>{title}</span>
                  {epoch >= 0 && <Badge variant="secondary" title={track.epochs?.[epoch]?.title}>E{epoch + 1}</Badge>}</li>;
              })}
            </ol> : <p className="empty-set">{t('noTracks')}</p>}
          </div>
        </section>
      </div>
      <section className="panel config">
        <div className="panel-heading">
          <div className="heading-cluster"><SlidersHorizontal aria-hidden="true" /><h2>{t('configuration')}</h2></div>
          <Button variant="ghost" size="icon-sm" title={t('reset')} aria-label={t('reset')} disabled={!!busy} onClick={reset}>
            <RotateCcw aria-hidden="true" />
          </Button>
        </div>
        <div className="launch-settings">
          <section className="runtime-group">
            <div className="field-heading harness-heading">
              <h3>{t('environment')}</h3><Help name={t('environment')} text={t('environmentHelp')} />
              <div className="runtime-actions">
                <HarnessSettings id={harnessId} catalog={harnesses} mode={sandbox} pending={clients.loading} disabled={!!busy}
                  choose={id => { chooseHarness(id); patch({ model: '' }); }}
                  docker={() => patch({ isolationMode: 'docker' })} refresh={() => { clients.refresh(); docker.refresh(); }} />
                <RunLimits values={config} change={patch} config={reviewed} revision={launchConfig && revisions({
                  trackIds: [launchConfig.trackId], modelIds: [launchConfig.model], profileIds: [launchConfig.profileId],
                })} />
              </div>
            </div>
            <div className="runtime-row">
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
                <output className="value-chip" aria-labelledby="parallel-label">{count ? concurrency : 0}</output></div>
                <Slider id="parallel" aria-labelledby="parallel-label" min={1} max={Math.max(2, Math.min(12, count))}
                  value={[concurrency]} step={1} disabled={count < 2 || !!busy} onValueChange={([v]) => patch({ concurrency: v })} />
              </Field>
            </div>
          </section>
          <Field className="set-field">
            <FieldLabel htmlFor="track">{t('evaluationSet')}</FieldLabel>
            <div className="control-strip">
              <Choice id="track" label={t('evaluationSet')} value={track?.trackId ?? ''} disabled={!!busy}
                describedBy={selectedSubtitle ? 'set-subtitle' : undefined} options={setOptions} placeholder={t('noTracks')} onChange={chooseSet} />
              <PackImport type="tracks" disabled={!!busy} onSaved={id => { refreshTracks(); chooseSet(id); }} />
            </div>
            {selectedSubtitle && <span className="item-subtitle" id="set-subtitle" title={selectedSubtitle}>{selectedSubtitle}</span>}
          </Field>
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
                <Help name={t('virtualPo')} text={t('poHelp')} /></div>
              <div className="field-heading auto-rule">
                <label htmlFor="autoApproveEscalations">{t('autoShort')}</label>
                <Help name={t('escalationSwitch')} text={t('escalationHelp')} />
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
          <section className="optional-group">
            <h3>{t('optionalTests')}</h3>
            <div className="test-row">
              <div className="test-choice">
                <div className="field-heading"><FieldLabel htmlFor="reworkEnabled">{t('reworkTest')}</FieldLabel>
                  <Help name={t('reworkTest')} text={t('reworkInfo')} /></div>
                <div className="test-tools">
                  <Switch id="reworkEnabled" checked={config.reworkEnabled} disabled={!!busy} onCheckedChange={reworkEnabled => patch({ reworkEnabled })} />
                  <SettingsSheet small title={t('reworkSettings')} description={t('reworkHint')}>
                    <Field><FieldLabel htmlFor="maxReworkRounds">{t('maxRounds')}</FieldLabel>
                      <Choice id="maxReworkRounds" label={t('maxRounds')} value={String(config.maxReworkRounds)}
                        options={['0', '1', '2'].map(value => ({ value, label: value }))}
                        onChange={value => patch({ maxReworkRounds: Number(value) })} /></Field>
                  </SettingsSheet>
                </div>
              </div>
              <div className="test-choice">
                <div className="field-heading"><FieldLabel htmlFor="handoffQaEnabled">{t('handoffTest')}</FieldLabel>
                  <Help name={t('handoffTest')} text={t('handoffInfo')} /></div>
                <div className="test-tools">
                  <Switch id="handoffQaEnabled" checked={config.handoffQaEnabled} disabled={!!busy}
                    onCheckedChange={handoffQaEnabled => patch({ handoffQaEnabled })} />
                  <SettingsSheet small title={t('handoffSettings')} description={t('judgeHint')}>
                    <Field><FieldLabel htmlFor="judgeModel">{t('judgeModel')}</FieldLabel>
                      <Choice id="judgeModel" label={t('judgeModel')} value={config.judgeModel || follow}
                        options={[{ value: follow, label: t('followMain'), disabled: external }, ...otherOptions]}
                        onChange={value => patch({ judgeModel: value === follow ? '' : value })} /></Field>
                  </SettingsSheet>
                </div>
              </div>
            </div>
          </section>
        </div>
      </section>
    </div>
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

function RecentRuns({ runs }: { runs: RunState[] }) {
  const { t, num } = useI18n();
  const { status, search, controls } = useRunFilters();
  const matches = filterRuns(runs, status, search);
  return <section className="panel recent">
    <div className="panel-heading">
      <div className="heading-cluster"><History aria-hidden="true" /><h2>{t('recentRuns')}</h2>
        <span className="counter" role="status">{num(matches.length)} / {num(runs.length)}</span>
      </div>
      {controls}
    </div>
    {matches.length ? <RunRows key={status + ':' + search} runs={matches} /> :
      <p className="recent-empty">{t('noMatchingRuns')}</p>}
  </section>;
}

const runBatch = 12;
function RunRows({ runs }: { runs: RunState[] }) {
  const { t, date, num } = useI18n();
  const list = useRef<HTMLDivElement>(null);
  const [limit, setLimit] = useState(runBatch);
  useEffect(() => {
    if (limit >= runs.length) return;
    const extend = () => {
      if (list.current && list.current.getBoundingClientRect().bottom - window.innerHeight <= 240) {
        setLimit(limit + runBatch);
      }
    };
    extend();
    window.addEventListener('scroll', extend, { passive: true });
    window.addEventListener('resize', extend);
    return () => {
      window.removeEventListener('scroll', extend);
      window.removeEventListener('resize', extend);
    };
  }, [limit, runs.length]);
  return <div ref={list}>
    {runs.slice(0, limit).map(r => <a className="recent-row" key={r.runId} href={href({ tab: 'live', ...runLink(r.runId) })}>
      <code>{trackLabel(r)}</code><span>{date(r.createdAt)}</span>
      <span>{t(r.config.arms.length === 1 ? 'oneArm' : 'arms', { count: num(r.config.arms.length) })}</span>
      <Status value={r.gateStatus === 'BLOCKED' ? 'blocked' : r.status} pauseReason={r.pauseReason} /><ArrowUpRight aria-hidden="true" />
    </a>)}
  </div>;
}

function DialogInfo({ track, onCatalog }: { track: TrackInfo; onCatalog: (id?: string) => void }) {
  const { t, apiLabel } = useI18n();
  const [open, setOpen] = useState(false);
  return <Sheet open={open} onOpenChange={setOpen}>
    <SheetTrigger asChild>
      <Button variant="ghost" size="sm" aria-label={t('setDetails')} title={t('setDetails')}>
        <Info data-icon="inline-start" aria-hidden="true" /><span>{t('setDetails')}</span>
      </Button>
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
        {track.tasks.map(task => <div key={task.id}><dt><code>{task.id}</code></dt><dd>{apiLabel(task.title)}</dd></div>)}
      </dl>
    </SheetContent>
  </Sheet>;
}
