import { DEFAULT_ARM_ID } from '../../../src/core/launch-contract.js';
import { colorPattern } from '../../../src/core/patterns.js';
import { useI18n } from '@/i18n';
import { lazy, memo, Suspense, useLayoutEffect, useRef, useState, type ReactNode } from 'react';
import {
  AlertCircle, Box, Blocks, Braces, Check, ChevronDown, CircleCheck, CircleDashed, CircleDot,
  CircleX, Copy, GitMerge, Inbox, Layers, ListFilter, PauseCircle, Zap, type LucideIcon,
} from 'lucide-react';
import { cn } from '@/lib/utils';
import { navigate, RequestFailure, runLink, useQuery } from '@/lib/client';
import type { RunState } from '@/types';
import { Alert, AlertDescription } from '@/components/ui/alert';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Empty, EmptyDescription, EmptyHeader, EmptyMedia, EmptyTitle } from '@/components/ui/empty';
import { Select, SelectContent, SelectGroup, SelectItem, SelectLabel, SelectTrigger, SelectValue } from '@/components/ui/select';
import { filterRuns, runStatuses } from '@/lib/runs';
import { Input } from '@/components/ui/input';
import { Popover, PopoverContent, PopoverTrigger } from '@/components/ui/popover';
import { Skeleton } from '@/components/ui/skeleton';
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from '@/components/ui/collapsible';

const symbols = [Layers, Blocks, Zap, Box];
export function ArmIcon({ id, color }: { id: string; color?: string }) {
  const control = id === DEFAULT_ARM_ID;
  const index = [...id].reduce((sum, c) => (sum * 31 + c.charCodeAt(0)) >>> 0, 0);
  const Icon = control ? Braces : symbols[index % symbols.length];
  const tint = color && colorPattern.test(color) && !control ? {
    background: `color-mix(in srgb, ${color} 14%, var(--card))`,
    color: `color-mix(in srgb, ${color} 65%, var(--foreground))`,
  } : undefined;
  return <span className="arm-icon" data-arm={id} style={tint}><Icon aria-hidden="true" /></span>;
}

const states: Record<string, [string, LucideIcon]> = {
  passed: ['success', CircleCheck], completed: ['success', CircleCheck], pass: ['success', CircleCheck],
  merged: ['merged', GitMerge], closed: ['merged', CircleCheck], open: ['success', CircleDot],
  failed: ['danger', CircleX], fail: ['danger', CircleX], blocked: ['danger', CircleX], cancelled: ['muted', PauseCircle],
  paused: ['warning', PauseCircle], awaiting_human: ['warning', PauseCircle], waiting_oracle: ['warning', PauseCircle], warn: ['warning', AlertCircle],
  running: ['working', CircleDot], onboarding: ['working', CircleDot], grading: ['working', CircleDot], gating: ['working', CircleDot],
};
export function Status({ value, pauseReason }: { value: string; pauseReason?: RunState['pauseReason'] }) {
  const { statusLabel } = useI18n();
  if (typeof value !== 'string') return <Badge variant="secondary">—</Badge>;
  const status = value.toLowerCase();
  const [tone, Icon] = states[status] ?? ['muted', CircleDashed];
  return <Badge variant="secondary" data-tone={tone} data-paused={status === 'paused' || undefined}>
    <Icon aria-hidden="true" />{statusLabel(value, pauseReason)}
  </Badge>;
}

export type Option = { value: string; label: string; group?: string; disabled?: boolean; hint?: string; prefix?: ReactNode; subtitle?: string; code?: string };
export function Choice({ id, label, value, options, onChange, placeholder, icon: Icon, disabled, describedBy, invalid }: {
  id?: string; label: string; value: string; options: Option[]; onChange: (value: string) => void;
  placeholder?: string; icon?: LucideIcon; disabled?: boolean; describedBy?: string; invalid?: boolean;
}) {
  const { t } = useI18n();
  const groups = Array.from(new Set(options.map(o => o.group)));
  return <Select value={value} onValueChange={onChange} disabled={disabled || !options.some(o => !o.disabled)}>
    <SelectTrigger id={id} aria-label={label} aria-invalid={invalid} aria-describedby={describedBy} title={options.find(o => o.value === value)?.hint}>
      {Icon && <Icon aria-hidden="true" />}
      <SelectValue placeholder={placeholder ?? t('choose', { label: label.toLowerCase() })} />
    </SelectTrigger>
    <SelectContent aria-label={label} collisionPadding={12} sideOffset={2}>
      {groups.map(group => <SelectGroup key={group ?? 'options'}>
        {group && <SelectLabel>{group}</SelectLabel>}
        {options.filter(o => o.group === group).map(o =>
          <SelectItem key={o.value} value={o.value} disabled={o.disabled} textValue={o.label} title={o.hint}>
            {o.prefix}{o.code || o.subtitle ? <span className="item-detail-label">
              <span className="item-line"><span className="item-label">{o.label}</span>
                {o.code && <code translate="no">{o.code}</code>}</span>
              {o.subtitle && <span className="item-subtitle">{o.subtitle}</span>}
            </span> : <span className="item-label">{o.label}</span>}
          </SelectItem>)}
      </SelectGroup>)}
    </SelectContent>
  </Select>;
}

export function useRunFilters() {
  const { t, statusLabel } = useI18n();
  const query = useQuery();
  const options = [
    { value: 'all', label: t('allStatuses') }, { value: 'active', label: t('activeRuns') },
    ...runStatuses.map(value => ({ value, label: statusLabel(value) })),
    { value: 'blocked', label: t('blockedRuns') },
  ];
  const status = options.find(option => option.value === query.get('runStatus'))?.value ?? 'all';
  const search = query.get('runSearch') ?? '';
  const statusControl = <Choice label={t('status')} value={status} options={options}
      onChange={value => navigate({ runStatus: value === 'all' ? null : value }, true)} />;
  const searchControl = <Input type="search" aria-label={t('findRun')} placeholder={t('findRun')} value={search}
      onChange={event => navigate({ runSearch: event.target.value }, true)} />;
  const controls = <div className="run-filters">{statusControl}{searchControl}</div>;
  return { status, search, controls, statusControl, searchControl };
}

export const RunPicker = memo(function RunPicker({ runs, run, filterable = false, onChange }: {
  runs: RunState[]; run?: RunState; filterable?: boolean; onChange?: (id: string) => void;
}) {
  const { t, runLabel, statusLabel, num } = useI18n();
  const { status, search, controls } = useRunFilters();
  const visible = filterable ? filterRuns(runs, status, search, run) :
    run && !runs.some(r => r.runId === run.runId) ? [run, ...runs] : runs;
  return <div className="run-picker">
    <Choice label={t('run')} value={run?.runId ?? ''} placeholder={t('noRuns')}
      options={visible.map(r => {
        const option = { label: runLabel(r, !filterable || !!r.config.trial), value: r.runId, hint: r.runId };
        if (!filterable) return option;
        const { trial, trials } = r.config;
        const cue = trial ? t('trialNumber', { number: num(trial) + (trials ? '/' + num(trials) : '') }) : '#' + r.runId.slice(-6);
        const value = r.gateStatus === 'BLOCKED' ? 'blocked' : r.status;
        return { ...option, hint: [statusLabel(value, r.pauseReason), cue, r.runId].join(' · '),
          prefix: <span className="run-prefix"><Status value={value} pauseReason={r.pauseReason} /><code>{cue}</code></span> };
      })}
      onChange={onChange ?? (id => navigate(runLink(id)))} />
    {filterable && <Popover>
      <PopoverTrigger asChild><Button variant={status === 'all' && !search ? 'outline' : 'default'} size="icon"
        aria-label={t('filterRuns')} title={t('filterRuns')}><ListFilter aria-hidden="true" /></Button></PopoverTrigger>
      <PopoverContent align="end" collisionPadding={12} aria-label={t('filterRuns')}>{controls}</PopoverContent>
    </Popover>}
  </div>;
});

export function ErrorNote({ message, retry }: { message: string | Error; retry?: () => void }) {
  const { t, errorMessage } = useI18n();
  const text = message instanceof RequestFailure && !message.message && !message.code
    ? t('requestFailed', { status: message.status }) : errorMessage(message);
  return <Alert variant="destructive"><AlertCircle aria-hidden="true" /><AlertDescription>
    {text}{retry && <Button variant="link" size="sm" onClick={retry}>{t('retry')}</Button>}
  </AlertDescription></Alert>;
}

export function Placeholder({ title, detail, icon: Icon = Inbox, children }: {
  title: string; detail?: string; icon?: LucideIcon; children?: ReactNode;
}) {
  return <Empty><EmptyHeader><EmptyMedia variant="icon"><Icon aria-hidden="true" /></EmptyMedia>
    <EmptyTitle>{title}</EmptyTitle>{detail && <EmptyDescription>{detail}</EmptyDescription>}
  </EmptyHeader>{children}</Empty>;
}

export function Loading() {
  const { t } = useI18n();
  return <div role="status" className="loading"><span className="sr-only">{t('loading')}</span>
    <Skeleton className="h-6 w-40" /><Skeleton className="h-20 w-full" /><Skeleton className="h-20 w-full" />
  </div>;
}

export function Disclosure({ title, children, open, onOpenChange, extra }: {
  title: ReactNode; children: ReactNode; open?: boolean; onOpenChange?: (value: boolean) => void; extra?: ReactNode;
}) {
  return <Collapsible open={open} onOpenChange={onOpenChange} className="disclosure">
    <CollapsibleTrigger className="disclosure-title">
      <ChevronDown aria-hidden="true" /><span>{title}</span>{extra && <span className="push">{extra}</span>}
    </CollapsibleTrigger>
    <CollapsibleContent>{children}</CollapsibleContent>
  </Collapsible>;
}

export function useCopyFeedback(text: string, manualFallback = false) {
  const [status, setStatus] = useState<'copied' | 'copyFailed'>();
  const request = useRef(0);
  const timer = useRef<number>(undefined);
  useLayoutEffect(() => {
    const retire = () => {
      request.current++;
      window.clearTimeout(timer.current);
    };
    const clear = () => { retire(); setStatus(undefined); };
    setStatus(undefined);
    window.addEventListener('daytwobench:copy-start', clear);
    return () => {
      retire();
      window.removeEventListener('daytwobench:copy-start', clear);
    };
  }, [text]);
  async function copy() {
    // A later click owns feedback even while its clipboard write is pending.
    window.dispatchEvent(new Event('daytwobench:copy-start'));
    const submitted = request.current;
    try {
      await navigator.clipboard.writeText(text);
      if (submitted !== request.current) return;
      setStatus('copied');
    } catch {
      if (submitted !== request.current) return;
      setStatus('copyFailed');
      if (manualFallback) return;
    }
    timer.current = window.setTimeout(() => setStatus(undefined), manualFallback ? 2400 : 2200);
  }
  return { status, copy };
}

export function Sha({ sha }: { sha: string }) {
  const { t } = useI18n();
  const { status, copy } = useCopyFeedback(sha);
  return <Button variant="ghost" size="xs" className="sha" title={sha} onClick={copy}>
    <span className="sr-only">{t('copySha')} </span><code>{sha.slice(0, 8)}</code>
  {status === 'copied' ? <Check aria-hidden="true" /> : <Copy aria-hidden="true" />}
    <span aria-live="polite" className={cn(!status && 'sr-only')}>{status && t(status)}</span>
  </Button>;
}

const RenderMarkdown = lazy(() => import('./Markdown'));
export function Markdown({ text }: { text: string }) {
  return <Suspense fallback={<Loading />}><RenderMarkdown text={text} /></Suspense>;
}
