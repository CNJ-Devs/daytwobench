import { sameAction, type RunAction } from '../../../src/core/run-progress';
import { useEffect, useRef, useState } from 'react';
import { Bell, BellRing, HardDrive, RotateCw, Square } from 'lucide-react';
import { useI18n } from '@/i18n';
import { post, runLink, showPage, useAction, useResource } from '@/lib/client';
import { SettingsSheet } from './LauncherControls';
import { useReason } from './CatalogActions';
import type { StudioEvent } from '@/types';
import { Popover, PopoverTrigger, PopoverContent } from './ui/popover';
import { Button } from './ui/button';
import { Field, FieldLabel } from './ui/field';
import { Input } from './ui/input';
import { ErrorNote } from './shared';
import { AlertDialog, AlertDialogContent, AlertDialogHeader, AlertDialogTitle, AlertDialogDescription,
  AlertDialogFooter, AlertDialogCancel, AlertDialogAction, AlertDialogTrigger } from './ui/alert-dialog';
import type { preflightRun } from '../../../src/engine/preflight';
import type { pruneRun } from '../../../src/engine/prune';

type Limits = { maxTotalTokens: number; maxConsecutiveFailures: number };
export function RunLimits({ values, change, config, revision }: { revision?: unknown; values: Limits; change: (s: Partial<Limits>) => void; config?: object }) {
  const { t } = useI18n(), reason = useReason();
  type Check = Awaited<ReturnType<typeof preflightRun>>;
  const { data: result, busy: pending, error, run, reset } = useAction<Check>();
  const stamp = JSON.stringify([config, revision]);
  useEffect(reset, [stamp, reset]);
  return <SettingsSheet small title={t('runLimits')} description={t('runLimitsHelp')}>
    {(['maxTotalTokens', 'maxConsecutiveFailures'] as const).map((k, i) => <Field key={k}>
      <FieldLabel htmlFor={k}>{t(i ? 'commandLimit' : 'tokenBudget')}</FieldLabel>
      <Input type="number" id={k} min={0} step={1} disabled={pending} value={values[k]} onChange={e => {
        const n = Number(e.target.value); if (Number.isSafeInteger(n) && n >= 0) change({ [k]: n });
      }} />
    </Field>)}
    <Button variant="outline" disabled={pending || !config} onClick={() => void run(() => post<Check>('/api/preflight', config))}>{t('preflightRun')}</Button>
    {result && <div role="status" className="check-list">
      <strong>{t(result.ready ? 'preflightReady' : 'notCompatible')} · {result.elapsedMs} ms</strong>
      {[...result.findings, ...result.warnings].map((f, i) => <p key={i}>{reason(f)}</p>)}
    </div>}
    {error && <ErrorNote message={error} />}
  </SettingsSheet>;
}

type Activity = { active: number; pending: Array<{ runId: string; armId: string; taskId: string; id: string }> };
export function useLiveActivity() {
  const { t } = useI18n();
  const { data } = useResource<Activity>('/api/activity', 3000);
  const seen = useRef(new Set<string>());
  useEffect(() => {
    if (!data) return;
    const next = new Set(data.pending.map(q => q.id));
    try {
      if (window.Notification && Notification.permission === 'granted' && localStorage.getItem('daytwobench-notifications') === 'on') {
        for (const q of data.pending) if (!seen.current.has(q.id)) {
          const note = new Notification('DayTwoBench Studio', { tag: q.id, body: t('decisionNeeded') + ' · ' + q.armId + ' / ' + q.taskId });
          note.onclick = () => { window.focus(); showPage('live', { ...runLink(q.runId), arm: q.armId, task: q.taskId }); note.close(); };
        }
      }
    } catch { /* Browser permissions or private storage can be unavailable. */ }
    seen.current = next;
  }, [data, t]);
  const label = data?.active ? t('liveBadge', { runs: data.active, count: data.pending.length }) : '';
  return { label, badge: data?.active ? <span className="live-count" title={label} aria-hidden="true" data-count={data.active}>
    {!!data.pending.length && <span data-count={data.pending.length} />}</span> : null };
}

export function Notifications({ onBlocked, events }: { events: StudioEvent[]; onBlocked: (denied: boolean) => void }) {
  const { t, apiLabel, clock, num } = useI18n();
  const [enabled, setEnabled] = useState(() => {
    try { return !!window.Notification && Notification.permission === 'granted' && localStorage.getItem('daytwobench-notifications') === 'on'; }
    catch { return false; } // Without a saved opt-in, notifications stay off.
  });
  const [open, setOpen] = useState(false);
  const [seen, setSeen] = useState(-1);
  const newest = events[0]?.seq;
  useEffect(() => { if (open && newest !== undefined) setSeen(newest); }, [open, newest]);
  const unread = events.filter(event => event.seq > seen).length;
  async function toggle() {
    try {
      if (!enabled && await Notification.requestPermission() !== 'granted') { onBlocked(true); return; }
      localStorage.setItem('daytwobench-notifications', enabled ? 'off' : 'on');
      setEnabled(!enabled); onBlocked(false);
    } catch { onBlocked(true); }
  }
  return <Popover open={open} onOpenChange={setOpen}>
    <span className="bell-wrap"><PopoverTrigger asChild><Button variant="outline" size="icon-sm"
      title={t('runNotifications')} aria-label={t('runNotifications')} aria-description={t('recentEvents') + ' · ' + num(unread)}>
      {enabled ? <BellRing /> : <Bell />}
    </Button></PopoverTrigger>
      {!!unread && <span className="unread" aria-hidden="true"><span>{num(unread)}</span></span>}
    </span>
    <PopoverContent align="end" collisionPadding={12} className="run-notices" aria-label={t('runNotifications')}>
      <strong>{t('recentEvents')} · {num(events.length)}</strong>
      {window.Notification && <Button variant="outline" aria-pressed={enabled} onClick={() => void toggle()}>
        {enabled ? <BellRing /> : <Bell />}{t('liveNotify')}</Button>}
      {!events.length && <p>{t('noEvents')}</p>}
      {events.map(event => {
        const task = event.taskId === 'onboarding' ? apiLabel(event.taskId) : event.taskId;
        const context = [event.armId, task].filter(Boolean).join(' · ');
        return <p key={event.seq}><time>{clock(event.ts)}</time> {apiLabel(event.type)}
          {context && <><br />{context}</>}</p>;
      })}
    </PopoverContent>
  </Popover>;
}

export function ConfirmRunAction({ name, busy, confirm, ...current }: RunAction & {
  name?: string; busy: boolean; confirm: (action: RunAction['action'], armId?: string) => void;
}) {
  const { t } = useI18n();
  const [opened, setOpened] = useState<RunAction>();
  const open = !!opened && !busy && sameAction(opened, current);
  useEffect(() => { if (!open) setOpened(undefined); }, [open]);
  const retry = current.action === 'retry';
  const arm = current.armId !== undefined;
  const label = arm ? t(retry ? 'resumeWorkflow' : 'stopWorkflow', { name: name ?? '' }) : t(retry ? 'retryFailed' : 'cancelRun');
  return <AlertDialog open={open} onOpenChange={show => setOpened(show && !busy ? current : undefined)}>
    <AlertDialogTrigger asChild>
      {arm ? <Button size="icon-xs" variant="ghost" disabled={busy} title={label} aria-label={label}>
        {retry ? <RotateCw /> : <Square />}
      </Button> : <Button variant="outline" disabled={busy} title={label} aria-label={label}>
        {retry ? <RotateCw aria-hidden="true" /> : <Square aria-hidden="true" />}
      </Button>}
    </AlertDialogTrigger>
    <AlertDialogContent><AlertDialogHeader>
      <AlertDialogTitle>{arm ? label : t(retry ? 'retryConfirm' : 'cancelConfirm')}</AlertDialogTitle>
      <AlertDialogDescription>
        {current.full && <strong>{t('fullRetryRequired')} </strong>}
        {arm ? t(retry ? 'resumeOnly' : 'stopOnly') : t(retry ? 'retryWarning' : 'cancelWarning')}
      </AlertDialogDescription>
    </AlertDialogHeader><AlertDialogFooter><AlertDialogCancel>{t('goBack')}</AlertDialogCancel>
      <AlertDialogAction variant={arm && retry ? 'default' : 'destructive'} disabled={!open}
        onClick={() => { if (open) confirm(opened.action, opened.armId); }}>
        {arm || !retry ? label : t('retryArms')}
      </AlertDialogAction>
    </AlertDialogFooter></AlertDialogContent>
  </AlertDialog>;
}

type Space = Awaited<ReturnType<typeof pruneRun>>;
export function Storage({ url }: { url: string }) {
  const { t, locale } = useI18n();
  const { data: info, busy, error, run } = useAction<Space>();
  const size = (n: number) => {
    const unit = n >= 1e6 ? 'megabyte' : 'kilobyte';
    return new Intl.NumberFormat(locale, { style: 'unit', unit, maximumFractionDigits: 1 }).format(n / (n >= 1e6 ? 1e6 : 1000));
  };
  const request = (dryRun: boolean) => run(() => post<Space>(url + '/prune', { dryRun }));
  return <><AlertDialog onOpenChange={open => { if (open) void request(true); }}>
    <AlertDialogTrigger asChild><Button disabled={busy} variant="ghost" size="sm"><HardDrive />{t('reviewStorage')}</Button></AlertDialogTrigger>
    <AlertDialogContent><AlertDialogHeader><AlertDialogTitle>{t('pruneTitle')}</AlertDialogTitle>
      <AlertDialogDescription>{t('pruneHelp')}</AlertDialogDescription></AlertDialogHeader>
      <div role="status">{info?.dryRun
        ? t('cacheSize', { total: size(info.beforeBytes), size: size(info.removableBytes) })
        : error ? <ErrorNote message={error} /> : t('spinner')}</div>
      <AlertDialogFooter><AlertDialogCancel>{t('goBack')}</AlertDialogCancel>
        <AlertDialogAction disabled={busy || !info?.dryRun} onClick={() => void request(false)}>{t('pruneTitle')}</AlertDialogAction>
      </AlertDialogFooter></AlertDialogContent>
  </AlertDialog>
  {info && !info.dryRun && <small role="status">{t('cacheCleaned', { size: size(info.afterBytes) })}</small>}
  {error && <ErrorNote message={error} />}</>;
}
