import { Globe2 } from 'lucide-react';
import { abbreviations, isLocale, languageNames, locales, type Locale } from '@/i18n/catalog';
import { Select, SelectContent, SelectGroup, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select';

export function LanguagePicker({ value, label, onChange, compact = false }: {
  value: Locale; label: string; onChange: (locale: Locale) => void; compact?: boolean;
}) {
  return <Select value={value} onValueChange={code => { if (isLocale(code)) onChange(code); }}>
    <SelectTrigger aria-label={label} title={languageNames[value]} size="sm"
      className={compact ? 'language-switch' : 'report-language'} translate="no">
      {compact && <Globe2 aria-hidden="true" />}
      <SelectValue><span lang={value}>{compact ? abbreviations[value] : languageNames[value]}</span></SelectValue>
    </SelectTrigger>
    <SelectContent aria-label={label} align={compact ? 'end' : 'start'} collisionPadding={12} className="locale-menu" translate="no">
      <SelectGroup>{locales.map(code =>
        <SelectItem key={code} value={code} textValue={languageNames[code]}>
          <span lang={code}>{languageNames[code]}</span>
        </SelectItem>)}</SelectGroup>
    </SelectContent>
  </Select>;
}
