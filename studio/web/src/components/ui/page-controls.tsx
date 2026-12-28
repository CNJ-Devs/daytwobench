import { useEffect, useId, useRef, useState, type KeyboardEvent } from 'react';
import { ChevronLeft, ChevronRight } from 'lucide-react';
import { Button } from './button';
import { useI18n } from '@/i18n';

// Only the current page is mounted. No swipe listener or horizontal scroller
// intercepts a trackpad gesture, and offscreen controls never enter tab order.
export function usePages<T>(items: T[], size: number, name: string, resetKey = '') {
  const { t, num } = useI18n();
  const id = useId();
  const total = Math.max(1, Math.ceil(items.length / size));
  const [state, setState] = useState({ index: 0, resetKey, backward: false });
  const index = resetKey === state.resetKey ? Math.min(total - 1, state.index) : 0;
  const control = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (state.index !== index || state.resetKey !== resetKey) setState({ index, resetKey, backward: false });
  }, [index, resetKey, state.index, state.resetKey]);
  const go = (next: number) => {
    if (next >= 0 && next < total) setState({ index: next, resetKey, backward: next < index });
  };
  function keys(event: KeyboardEvent<HTMLElement>) {
    if (total < 2 || !event.currentTarget.contains(event.target as Node) || event.altKey || event.metaKey || event.ctrlKey) return;
    const next = event.key === 'ArrowLeft' ? index - 1 : event.key === 'ArrowRight' ? index + 1
      : event.key === 'Home' ? 0 : event.key === 'End' ? total - 1 : null;
    if (next === null || next < 0 || next >= total) return;
    event.preventDefault();
    go(next);
    const el = control.current;
    if (el) (el.querySelector<HTMLButtonElement>('[data-page="' + next + '"]') ?? el.querySelector('button'))?.focus({ preventScroll: true });
  }
  const label = (i: number) => t('pagePosition', { name, page: num(i + 1), total: num(total) });
  const controls = total > 1 && <div ref={control} className="page-controls" role="group" aria-label={name}>
    <Button aria-label={t('previousPage', { name })} size="icon-sm" variant="ghost" aria-disabled={!index}
      onClick={() => go(index - 1)} aria-controls={id}><ChevronLeft aria-hidden="true" /></Button>
    {total <= 6 ? Array.from({ length: total }, (_, i) => <Button key={i} data-page={i} size="icon-sm" variant="ghost"
      aria-current={i === index ? 'page' : undefined} aria-label={label(i)} aria-controls={id}
      onClick={() => go(i)}><i aria-hidden="true" /></Button>) :
      <span aria-hidden="true">{num(index + 1)} / {num(total)}</span>}
    <Button aria-label={t('nextPage', { name })} size="icon-sm" variant="ghost" aria-disabled={index === total - 1}
      onClick={() => go(index + 1)} aria-controls={id}><ChevronRight aria-hidden="true" /></Button>
    <span aria-live="polite" aria-atomic="true" className="sr-only">{label(index)}</span>
  </div>;
  return { controls, go, index, items: items.slice(index * size, (index + 1) * size),
    region: { 'aria-label': name, 'aria-roledescription': total > 1 ? t('carousel') : undefined, onKeyDown: keys },
    slide: { id, 'data-direction': state.backward ? 'previous' : 'next' } };
}
