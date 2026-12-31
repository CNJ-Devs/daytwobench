import { useEffect, useRef, useState } from 'react';
import { forgeFromRunHref, openForgeFromRun } from '@/lib/client';
import { ArmAvatar } from './AnchorPrimitives';
import { Button } from './ui/button';
import { Popover, PopoverContent, PopoverTrigger } from './ui/popover';
import { ChevronLeft, ChevronRight, GitBranch, ChartNoAxesColumn } from 'lucide-react';
import { useI18n } from '@/i18n';
import type { liveMetrics } from '@/lib/live-metrics';
import type { RunState, RunDetail } from '@/types';
import { Status } from './shared';

export function LiveComparison({ run, rows, labels, activity }: {
  run: RunState; rows: ReturnType<typeof liveMetrics>; labels: Map<string, string>; activity?: RunDetail['estimate']['activity'];
}) {
  const { t, num, duration, apiLabel, statusLabel } = useI18n();
  const [preview, setPreview] = useState<{ key: string; pinned: boolean }>();
  // Radix restores focus after the exit animation, once preview has been cleared.
  const closingPinnedKey = useRef<string>(undefined);
  const timer = useRef<number>(undefined);
  const cancel = () => window.clearTimeout(timer.current);
  useEffect(() => cancel, []);
  function leave() {
    cancel();
    timer.current = window.setTimeout(() => setPreview(old => old?.pinned ? old : undefined), 220);
  }
  function bridge(trigger: HTMLButtonElement) {
    // Collision handling can move the card away from the center of the tick.
    const card = document.getElementById(trigger.getAttribute('aria-controls') ?? '');
    if (card) {
      const from = trigger.getBoundingClientRect();
      const offset = card.getBoundingClientRect().left;
      card.style.setProperty('--bridge-left', (from.left - offset - 8) + 'px');
      card.style.setProperty('--bridge-right', (from.right - offset + 8) + 'px');
    }
    leave();
  }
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
        <ArmAvatar id={row.id} name={labels.get(row.id)!} /><h3>{labels.get(row.id)}</h3><Status value={row.status} pauseReason={row.pauseReason} />
        {activity?.filter(item => item.armId === row.id).map(item =>
          <code key={item.taskId}>{item.taskId === 'onboarding' ? apiLabel(item.taskId) : item.taskId}</code>)}
        <ForgeLink run={run.runId} arm={row.id} />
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
      {run.arms[row.id].tasks.length > 0 && <TaskStrip>{run.arms[row.id].tasks.map((task, index) => {
        const key = row.id + '/' + task.taskId;
        const open = preview?.key === key;
        const tick = num(index + 1);
        const attempt = Number.isFinite(task.attempt) && task.attempt >= 0 ? task.attempt : 0;
        const attempts = t('taskAttempts') + ' · ' + num(attempt);
        const title = [tick, labels.get(row.id), task.taskId, task.title, statusLabel(task.status), attempts].join(' · ');
        return <Popover key={key} open={open} onOpenChange={show => {
          cancel();
          if (show && closingPinnedKey.current === key) closingPinnedKey.current = undefined;
          if (!show && open && preview.pinned) closingPinnedKey.current = key;
          setPreview(old => show ? { key, pinned: true } : old?.key === key ? undefined : old);
        }}>
          <PopoverTrigger asChild>
            <button type="button" className="task-cell" aria-label={title} data-status={task.status}
              onPointerEnter={event => {
                cancel();
                if (event.pointerType === 'mouse') setPreview(old => {
                  if (old?.pinned) return old;
                  if (closingPinnedKey.current === key) closingPinnedKey.current = undefined;
                  return { key, pinned: false };
                });
              }} onPointerLeave={event => bridge(event.currentTarget)}
              onClick={event => {
                if (open && !preview.pinned) { event.preventDefault(); cancel(); setPreview({ key, pinned: true }); }
              }}>
              <span className="tick">{tick}</span><span className="bar" />
              <span className="attempt" aria-hidden="true">{Array.from({ length: Math.min(attempt, 4) }, (_, i) => <i key={i} />)}</span>
            </button>
          </PopoverTrigger>
          <PopoverContent className="task-preview" side="top" sideOffset={10} collisionPadding={12}
            aria-label={title} onPointerEnter={cancel} onPointerLeave={leave}
            onOpenAutoFocus={event => { if (!preview?.pinned) event.preventDefault(); }}
            onCloseAutoFocus={event => {
              if (closingPinnedKey.current === key) closingPinnedKey.current = undefined;
              else event.preventDefault();
            }}>
            <strong>{task.taskId} · {task.title}</strong>
            <div>{labels.get(row.id)} <Status value={task.status} /></div>
            <span>{attempts}</span>
            <span>{t('taskCost', { time: duration(task.elapsedMs), count: num(task.usage.totalTokens) })}</span>
            <ForgeLink run={run.runId} arm={row.id} />
          </PopoverContent>
        </Popover>;
      })}</TaskStrip>}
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

function ForgeLink({ run, arm }: { run: string; arm: string }) {
  const { t } = useI18n();
  return <Button asChild variant="outline" size="sm">
    <a href={forgeFromRunHref(run, arm)} onClick={event => {
      if (event.button || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
      event.preventDefault();
      openForgeFromRun(run, arm);
    }}><GitBranch aria-hidden="true" />{t('forge')}</a>
  </Button>;
}

function TaskStrip({ children }: { children: React.ReactNode[] }) {
  const { t } = useI18n();
  const ref = useRef<HTMLDivElement>(null);
  const [bounds, setBounds] = useState({ start: true, end: true });
  useEffect(() => {
    const strip = ref.current!;
    const update = () => setBounds({ start: strip.scrollLeft <= 1, end: strip.scrollLeft + strip.clientWidth >= strip.scrollWidth - 1 });
    const observer = new ResizeObserver(update);
    observer.observe(strip);
    strip.addEventListener('scroll', update);
    update();
    return () => { observer.disconnect(); strip.removeEventListener('scroll', update); };
  }, [children.length]);
  const scroll = (direction: number) => ref.current?.scrollBy({ left: direction * ref.current.clientWidth * 0.8 });
  return <div className="task-ruler">
    <Button size="icon-xs" variant="ghost" disabled={bounds.start} onClick={() => scroll(-1)}
      aria-label={t('earlierTasks')} title={t('earlierTasks')}><ChevronLeft /></Button>
    <div ref={ref} className="task-strip">{children}</div>
    <Button size="icon-xs" variant="ghost" disabled={bounds.end} onClick={() => scroll(1)}
      aria-label={t('laterTasks')} title={t('laterTasks')}><ChevronRight /></Button>
  </div>;
}
