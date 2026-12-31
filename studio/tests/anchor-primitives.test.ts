import { createRequire } from 'node:module';
import { expect, test, vi } from 'vitest';
import {
  forgeFromRunHref, hasRunReturnSource, href, openForgeFromRun, returnToRunHref, returnToSourceRun, runLink, showPage,
} from '../web/src/lib/client.js';

// React and the JSX compiler settings belong to the web package.
const webRequire = createRequire(new URL('../web/package.json', import.meta.url));
const { createElement } = webRequire('react');
const { renderToStaticMarkup } = webRequire('react-dom/server');
vi.mock('@/components/ui/popover', () => ({
  Popover: ({ children }: { children: unknown }) => createElement('span', { 'data-slot': 'popover' }, children),
  PopoverTrigger: ({ children }: { children: unknown }) => children,
  PopoverContent: ({ children, className }: { children: unknown; className?: string }) =>
    createElement('span', { 'data-slot': 'popover-content', className }, children),
}));
const componentPath = '../web/src/components/AnchorPrimitives.tsx';
const { avatarHue, avatarInitials, ArmAvatar, CircularCheck, HalfCapsuleReturn, InfoTip } = await import(componentPath);

test('Forge links round-trip the run ID and only offer a return for a valid source', () => {
  const link = forgeFromRunHref('run & 1', 'arm/2');
  expect(link).toBe('?tab=forge&run=run+%26+1&arm=arm%2F2&from=run');
  expect(hasRunReturnSource(new URLSearchParams(link))).toBe(true);
  expect(forgeFromRunHref('a')).toBe('?tab=forge&run=a&from=run');
  expect(returnToRunHref('run & 1')).toBe('?tab=live&run=run+%26+1');
  for (const query of ['tab=forge&run=a', 'tab=forge&from=run', 'tab=live&run=a&from=run']) {
    expect(hasRunReturnSource(new URLSearchParams(query))).toBe(false);
  }
});

test('navigation clears stale sources and preserves the selected arm on return', () => {
  const location = new URL('https://example.test/?tab=live&run=a&arm=old');
  vi.stubGlobal('location', location);
  vi.stubGlobal('window', { scrollTo: vi.fn(), dispatchEvent: vi.fn() });
  vi.stubGlobal('history', { pushState: (_: unknown, _title: string, url: string) => { location.search = url; } });
  try {
    openForgeFromRun('a');
    expect(location.search).toBe(forgeFromRunHref('a'));
    expect(new URLSearchParams(href({ tab: 'evidence' })).has('from')).toBe(false);
    showPage('evidence');
    expect(location.searchParams.has('from')).toBe(false);
    openForgeFromRun('a', 'b');
    location.searchParams.set('pr', '1');
    location.searchParams.set('diff', '1');
    location.searchParams.set('sha', 'oldsha');
    location.searchParams.set('file', 'a.ts');
    location.searchParams.set('line', '12');
    location.searchParams.set('view', 'prs');
    location.searchParams.set('filter', 'open');
    location.searchParams.set('task', 'task-01');
    returnToSourceRun('a');
    expect(location.search).toBe('?tab=live&run=a&arm=b');
    location.searchParams.set('pr', '1');
    location.searchParams.set('issue', '2');
    location.searchParams.set('sha', 'oldsha');
    openForgeFromRun('a', 'b');
    expect(location.searchParams.has('issue')).toBe(false);
    expect(location.searchParams.has('pr')).toBe(false);
    expect(location.searchParams.has('sha')).toBe(false);
    expect(runLink('run-b').from).toBeNull();
  } finally {
    vi.unstubAllGlobals();
  }
});

test('avatars have stable hues, compact initials and optional custom marks', () => {
  expect(avatarHue('alpha')).toBe(38);
  expect(avatarHue('alpha')).not.toBe(avatarHue('beta'));
  expect(avatarInitials('  Alpha beta ')).toBe('AB');
  expect(avatarInitials('alpha')).toBe('AL');
  expect(avatarInitials('  ')).toBe('?');
  const props = { id: 'a', name: 'Alpha Beta' };
  expect(renderToStaticMarkup(createElement(ArmAvatar, props))).toContain('>AB</span>');
  expect(renderToStaticMarkup(createElement(ArmAvatar, { ...props, icon: createElement('svg') }))).toContain('<svg');
});

test('return control, check indicator and tooltip expose their accessible markup', () => {
  const button = renderToStaticMarkup(createElement(HalfCapsuleReturn, { label: 'Return', onClick: vi.fn() }));
  expect(button).toContain('aria-label="Return"');
  expect(button).toContain('capsule-label-clip');
  expect(renderToStaticMarkup(createElement(CircularCheck, { checked: false }))).not.toContain('<svg');
  expect(renderToStaticMarkup(createElement(CircularCheck, { checked: true }))).toContain('<svg');
  const tip = renderToStaticMarkup(createElement(InfoTip, { label: 'Help', text: 'Details' }));
  expect(tip).toContain('aria-label="Help"');
  expect(tip).toContain('info-tip-trigger');
});
