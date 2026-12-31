import { useI18n, I18nProvider } from '@/i18n';
import { useLiveActivity } from '@/components/RunOperations';
import { ThemePicker, useTheme } from '@/components/ThemePicker';
import { LanguagePicker } from '@/components/LanguagePicker';
import { useEffect, useState, type SyntheticEvent } from 'react';
import { ChartNoAxesCombined, GitBranch, Rocket } from 'lucide-react';
import { Tabs, TabsContent, TabsList, TabsTrigger } from '@/components/ui/tabs';
import { Button } from '@/components/ui/button';
import { ErrorNote, Loading, Placeholder } from '@/components/shared';
import { api, navigate, showPage, useQuery, useResource, type Page } from '@/lib/client';
import { Launcher } from '@/pages/Launcher';
import { Live } from '@/pages/Live';
import { Forge } from '@/pages/Forge';
import { Evidence } from '@/pages/Evidence';
import type { CatalogResponses, RunState } from '@/types';

const pages = [
  ['launcher', Rocket, 'navLauncher'],
  ['forge', GitBranch, 'navForge'],
  ['evidence', ChartNoAxesCombined, 'navReports'],
] as const;

// Roving focus can match :focus-visible on a pointer press. Keep the real
// focus and clear the pointer hint as soon as the user switches to keys.
function clearPointerFocus(event: SyntheticEvent<HTMLButtonElement>) {
  delete event.currentTarget.dataset.pointerFocus;
}

export default function App() {
  return <I18nProvider><Workspace /></I18nProvider>;
}

function Workspace() {
  const { t, locale, setLocale } = useI18n();
  const query = useQuery();
  const activity = useLiveActivity();
  const requested = query.get('tab');
  const tab = requested === 'live' ? 'live' : pages.find(([id]) => id === requested)?.[0] ?? 'launcher';
  const navTab = tab === 'live' ? 'launcher' : tab;
  const { mode, effective } = useTheme();
  const adapters = useResource<CatalogResponses['workflow']>('/api/adapters');
  const refreshAdapters = adapters.refresh;
  const pending = adapters.data?.adapters.filter(a => a.vendor.reasonCode === 'unchecked').map(a => a.id).join(',');
  useEffect(() => {
    if (!pending) return;
    const controller = new AbortController();
    void api('/api/workflows', { signal: controller.signal })
      .then(() => { if (!controller.signal.aborted) refreshAdapters(); })
      .catch(() => { /* The affected workflow stays blocked until a successful recheck. */ });
    return () => controller.abort();
  }, [pending, refreshAdapters]);
  const tracks = useResource<CatalogResponses['set']>('/api/tracks');
  const catalog = useResource<{ runs: RunState[] }>('/api/runs', 12000);
  const [newRun, setNewRun] = useState<RunState>();
  useEffect(() => {
    window.addEventListener('daytwobench:refresh', catalog.refresh);
    return () => window.removeEventListener('daytwobench:refresh', catalog.refresh);
  }, [catalog.refresh]);
  const listed = catalog.data?.runs ?? [];
  const runs = newRun && !listed.some(r => r.runId === newRun.runId) ? [newRun, ...listed] : listed;
  const target = query.get('run');
  const run = target ? runs.find(r => r.runId === target) : runs[0];
  useEffect(() => {
    if (!target && run && (tab === 'live' || tab === 'forge')) navigate({ run: run.runId }, true);
  }, [tab, target, run]);
  const missing = !!target && !run && !catalog.loading;
  const error = adapters.error ?? tracks.error ?? catalog.error;
  useEffect(() => { document.title = `${t(tab)} · DayTwoBench Studio`; }, [tab, t]);
  return <Tabs value={navTab} onValueChange={v => showPage(v as Page)} className="app">
    <a href="#main" className="skip" onClick={event => {
      event.preventDefault();
      document.getElementById('main')?.focus();
    }}>{t('skip')}</a>
    <header className="site-header">
      <div className="frame nav-row">
        <a className="brand" href="/" translate="no" title="Evaluating AI Coding Workflows Beyond Day One">
          <img src={'/daytwobench-mark-' + effective + '.svg'} width="32" height="32" alt="" /><span>DayTwoBench <em>Studio</em></span>
        </a>
        <TabsList variant="line" className="nav-tabs" aria-label={t('workspace')}>
          {/* The trigger focuses itself on mousedown. Letting the list handle
              the same press again makes it swallow the next Tab entry. */}
          {pages.map(([id, Icon, label]) => <TabsTrigger key={id} value={id} aria-label={t(label)}
            aria-describedby={id === 'launcher' ? 'run-activity' : undefined}
            onClick={() => { if (tab === 'live' && id === 'launcher') showPage('launcher'); }}
            onMouseDown={event => event.stopPropagation()}
            onPointerDown={event => {
              if (event.button === 0 && !event.ctrlKey) event.currentTarget.dataset.pointerFocus = '';
            }}
            onPointerCancel={clearPointerFocus} onBlur={clearPointerFocus} onKeyDownCapture={clearPointerFocus}>
            <Icon aria-hidden="true" />{t(label)}{id === 'launcher' && activity.badge}
          </TabsTrigger>)}
        </TabsList>
        <span id="run-activity" hidden>{activity.label}</span>
        <div className="header-tools">
          <span className="server-label" data-offline={!!error}><i />{error ? t('disconnected') : t('local')}</span>
          <LanguagePicker compact label={t('interfaceLanguage')} value={locale} onChange={setLocale} />
          <ThemePicker mode={mode} />
        </div>
      </div>
    </header>
    <main id="main" className="frame workspace" tabIndex={-1}>
      {error && <ErrorNote message={error} retry={() => { adapters.refresh(); tracks.refresh(); catalog.refresh(); }} />}
      <TabsContent value="launcher" forceMount hidden={navTab !== 'launcher'}>
        <div hidden={tab !== 'launcher'}>
          {adapters.data && tracks.data ? <Launcher refreshTracks={tracks.refresh} refreshAdapters={adapters.refresh}
            tracks={tracks.data.tracks} adapters={adapters.data.adapters}
            runs={runs} onCreated={run => { setNewRun(run); catalog.refresh(); }} /> : !error && <Loading />}
        </div>
        {tab === 'live' && (missing ? null : run ? <Live key={run.runId} run={run} runs={runs} refresh={catalog.refresh} /> :
          catalog.loading ? <Loading /> : <NoRuns title={t('live')} />)}
      </TabsContent>
      {tab !== 'launcher' && missing && <div className="page">
        <h1>{t(tab)}</h1><Placeholder title={t('error.runMissing')}>
          <Button onClick={() => showPage('launcher', { run: null })}>{t('openLauncher')}</Button>
        </Placeholder>
      </div>}
      <TabsContent value="forge">{missing ? null : run ? <Forge key={run.runId} run={run} runs={runs} /> :
        catalog.loading ? <Loading /> : <NoRuns title={t('forge')} />}</TabsContent>
      <TabsContent value="evidence">{!missing && <Evidence runs={runs} loading={catalog.loading} />}</TabsContent>
    </main>
  </Tabs>;
}

function NoRuns({ title }: { title: string }) {
  const { t } = useI18n();
  return <div className="page"><h1>{title}</h1><Placeholder title={t('noRuns')} detail={t('startToInspect')}>
    <Button onClick={() => showPage('launcher')}>{t('openLauncher')}</Button>
  </Placeholder></div>;
}
