import { useSyncExternalStore } from 'react';
import { Monitor, Moon, Sun } from 'lucide-react';
import { useI18n } from '@/i18n';
import { Select, SelectContent, SelectGroup, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select';

const modes = ['system', 'light', 'dark'] as const;
type Theme = typeof modes[number];
const icons = { system: Monitor, light: Sun, dark: Moon };

declare global {
  interface Window {
    dayTwoBenchTheme: {
      getSnapshot(): Readonly<{ mode: Theme; effective: Exclude<Theme, 'system'> }>;
      subscribe(notify: () => void): () => void;
      choose(mode: Theme): void;
    };
  }
}

export function useTheme() {
  const { subscribe, getSnapshot } = window.dayTwoBenchTheme;
  return useSyncExternalStore(subscribe, getSnapshot);
}

export function ThemePicker({ mode }: { mode: Theme }) {
  const { t } = useI18n();
  const Icon = icons[mode];
  const label = t('themeChoice', { mode: t(mode) });
  return <Select value={mode} onValueChange={value => {
    const next = modes.find(option => option === value);
    if (next) window.dayTwoBenchTheme.choose(next);
  }}>
    <SelectTrigger className="theme-switch" size="sm" aria-label={label} title={label}>
      <SelectValue><Icon aria-hidden="true" /></SelectValue>
    </SelectTrigger>
    <SelectContent aria-label={t('themeMenu')} align="end" collisionPadding={12} className="theme-menu">
      <SelectGroup>{modes.map(value => {
        const Symbol = icons[value];
        return <SelectItem key={value} value={value} textValue={t(value)}>
          <Symbol aria-hidden="true" />{t(value)}
        </SelectItem>;
      })}</SelectGroup>
    </SelectContent>
  </Select>;
}
