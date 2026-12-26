import fs from 'node:fs';
import vm from 'node:vm';
import { describe, expect, it, vi } from 'vitest';

const script = fs.readFileSync(new URL('../web/public/appearance.js', import.meta.url), 'utf8');
const key = 'daytwobench-theme';

function boot(dark: boolean, entries: Record<string, string> = {}, blocked = false) {
  const values = new Map(Object.entries(entries));
  const reads: string[] = [];
  const storage = {
    getItem(name: string) {
      reads.push(name);
      if (blocked) throw new Error('Storage denied');
      return values.get(name) ?? null;
    },
    setItem(name: string, value: string) {
      if (blocked) throw new Error('Storage denied');
      values.set(name, value);
    },
  };
  const root = { dataset: {} as Record<string, string>, style: {} as Record<string, string>,
    classList: { toggle: vi.fn() } };
  let mediaChange!: () => void;
  let storageChange!: (event: { key: string | null }) => void;
  const media = { matches: dark, addEventListener(type: string, cb: typeof mediaChange) {
    expect(type).toBe('change');
    mediaChange = cb;
  } };
  const chrome = new Map<string, string>();
  const document = { documentElement: root, querySelector: () => ({
    setAttribute: (name: string, value: string) => chrome.set(name, value),
  }) };
  const window = {
    matchMedia(query: string) { expect(query).toBe('(prefers-color-scheme: dark)'); return media; },
    addEventListener(type: string, cb: typeof storageChange) { expect(type).toBe('storage'); storageChange = cb; },
    dayTwoBenchTheme: undefined as unknown as {
      getSnapshot(): { mode: string; effective: string };
      choose(mode: string): void;
      subscribe(listener: () => void): () => void;
    },
  };
  vm.runInNewContext(script, { window, document, localStorage: storage });
  return { theme: window.dayTwoBenchTheme, root, chrome, values, reads,
    system(next: boolean) { media.matches = next; mediaChange(); },
    storageChange(name: string | null) { storageChange({ key: name }); } };
}

describe('first paint and theme preferences', () => {
  it.each([false, true])('follows the system without saving an implicit choice (dark = %s)', dark => {
    const ui = boot(dark);
    const check = (now: boolean) => {
      const effective = now ? 'dark' : 'light';
      expect(ui.theme.getSnapshot()).toEqual({ mode: 'system', effective });
      expect(ui.root.dataset.theme).toBe('system');
      expect(ui.root.classList.toggle).toHaveBeenLastCalledWith('dark', now);
      expect(ui.root.style.colorScheme).toBe(effective);
      expect(ui.chrome.get('href')).toBe('/daytwobench-mark-' + effective + '.svg');
      expect(ui.chrome.get('content')).toBe(now ? '#101113' : '#fafafa');
    };
    check(dark);
    ui.system(!dark);
    check(!dark);
    expect(ui.values.size).toBe(0);
  });
  it.each(['light', 'dark'])('respects a saved %s override and notifies only on effective changes', mode => {
    const ui = boot(mode !== 'dark', { [key]: mode });
    const notify = vi.fn();
    const stop = ui.theme.subscribe(notify);
    const initial = ui.theme.getSnapshot();
    expect(initial).toEqual({ mode, effective: mode });
    ui.system(true);
    ui.system(false);
    ui.theme.choose('invalid');
    expect(ui.theme.getSnapshot()).toBe(initial);
    expect(notify).not.toHaveBeenCalled();
    ui.theme.choose('system');
    expect(ui.values.get(key)).toBe('system');
    expect(notify).toHaveBeenCalledTimes(1);
    stop();
    ui.system(true);
    expect(ui.theme.getSnapshot()).toEqual({ mode: 'system', effective: 'dark' });
    expect(notify).toHaveBeenCalledTimes(1);
  });
  it('only reads and writes its own preference', () => {
    const ui = boot(false, { unrelated: 'dark' });
    expect(ui.reads).toEqual([key]);
    expect(ui.theme.getSnapshot().mode).toBe('system');
    ui.theme.choose('dark');
    expect(Object.fromEntries(ui.values)).toEqual({ unrelated: 'dark', [key]: 'dark' });
  });
  it('reacts to other tabs, ignores unrelated writes and falls back on invalid or cleared storage', () => {
    const ui = boot(true, { [key]: 'invalid' });
    expect(ui.theme.getSnapshot().mode).toBe('system');
    ui.values.set(key, 'light');
    ui.storageChange('another-key');
    expect(ui.theme.getSnapshot().mode).toBe('system');
    ui.storageChange(key);
    expect(ui.theme.getSnapshot().effective).toBe('light');
    ui.values.clear();
    ui.storageChange(null);
    expect(ui.theme.getSnapshot()).toEqual({ mode: 'system', effective: 'dark' });
  });
  it('keeps working in memory if persistence is blocked', () => {
    const ui = boot(true, {}, true);
    expect(ui.theme.getSnapshot().mode).toBe('system');
    ui.theme.choose('light');
    expect(ui.theme.getSnapshot()).toEqual({ mode: 'light', effective: 'light' });
    expect(ui.values.size).toBe(0);
  });
});
