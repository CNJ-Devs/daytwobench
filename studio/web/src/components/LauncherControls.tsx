import { useEffect, useLayoutEffect, useRef, useState, type ReactNode } from 'react';
import { harnessSupportsModel, type HarnessChoice } from '../../../src/core/harness-contract';
import { Info, Settings, Upload } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { Field, FieldError, FieldLabel } from '@/components/ui/field';
import { Input } from '@/components/ui/input';
import { Textarea } from '@/components/ui/textarea';
import { Popover, PopoverContent, PopoverTrigger } from '@/components/ui/popover';
import { Sheet, SheetContent, SheetDescription, SheetHeader, SheetTitle, SheetTrigger } from '@/components/ui/sheet';
import { useI18n } from '@/i18n';
import type { ModelInfo } from '@/types';
import type { Option } from './shared';

export function useUnsavedChanges(dirty: boolean) {
  useEffect(() => {
    if (!dirty) return;
    const warn = (event: BeforeUnloadEvent) => event.preventDefault();
    window.addEventListener('beforeunload', warn);
    return () => window.removeEventListener('beforeunload', warn);
  }, [dirty]);
}

export function Help({ name, text }: { name: string; text: string }) {
  const { t } = useI18n();
  const [state, setState] = useState<'hover' | 'pinned'>();
  const timer = useRef<number>(undefined);
  const cancel = () => window.clearTimeout(timer.current);
  useEffect(() => cancel, []);
  const leave = () => {
    cancel();
    timer.current = window.setTimeout(() => setState(prev => prev === 'hover' ? undefined : prev), 180);
  };
  return <Popover open={!!state} onOpenChange={open => {
    cancel();
    setState(open ? 'pinned' : undefined);
  }}>
    <PopoverTrigger asChild>
      <Button className="info-trigger" size="icon-xs" variant="ghost" aria-label={t('aboutItem', { name })}
        onClick={event => { if (state === 'hover') { event.preventDefault(); setState('pinned'); } }}
        onPointerEnter={event => {
          cancel();
          if (event.pointerType === 'mouse') timer.current = window.setTimeout(() => setState(prev => prev ?? 'hover'), 230);
        }} onPointerLeave={leave}><Info aria-hidden="true" /></Button>
    </PopoverTrigger>
    <PopoverContent aria-label={name} collisionPadding={12} className="help-content"
      onEscapeKeyDown={() => setState(undefined)} onInteractOutside={() => setState(undefined)}
      onPointerEnter={cancel} onPointerLeave={leave} onOpenAutoFocus={e => e.preventDefault()}
      onCloseAutoFocus={e => e.preventDefault()}>{text}</PopoverContent>
  </Popover>;
}

export function SettingsSheet({ title, description, children, small }: {
  title: string; description: string; children: ReactNode; small?: boolean;
}) {
  return <Sheet>
    <SheetTrigger asChild><Button variant={small ? 'ghost' : 'outline'} size={small ? 'icon-sm' : 'icon'}
      aria-label={title} title={title}><Settings aria-hidden="true" /></Button></SheetTrigger>
    <SheetContent className="settings-sheet"><SheetHeader>
      <SheetTitle>{title}</SheetTitle><SheetDescription>{description}</SheetDescription>
    </SheetHeader><div className="sheet-fields">{children}</div></SheetContent>
  </Sheet>;
}

// Keep comma entry for simple lists. Quote individual values containing a
// separator or a quote so editing a neighboring tag cannot split them.
export const formatTags = (tags: string[]) => tags.map(tag =>
  !tag || /[,，"\r\n]|^\s|\s$/.test(tag) ? JSON.stringify(tag) : tag).join(', ');
export function parseTags(text: string, keepBlanks = false) {
  const tags: string[] = [];
  if (!text) return tags;
  // Consume the separator with its field, including empty leading and trailing fields.
  for (const match of (',' + text).matchAll(/[,，](\s*"(?:[^"\\]|\\.)*"\s*(?=[,，]|$)|[^,，]*)/g)) {
    const field = match[1].trim();
    if (!field && !keepBlanks) continue;
    if (field.startsWith('"') && field.endsWith('"')) {
      try { tags.push(JSON.parse(field)); continue; }
      catch { /* Keep literal quotes in plain text. */ }
    }
    tags.push(field);
  }
  return tags;
}

export function ListField({ id, label, values, change }: {
  id: string; label: string; values?: string[]; change?: (values: string[]) => void;
}) {
  return <Field><FieldLabel htmlFor={id}>{label}</FieldLabel>
    <Input id={id} readOnly={!change} defaultValue={values && formatTags(values)}
      onChange={e => change?.(parseTags(e.target.value))} />
  </Field>;
}

export function JsonUpload({ draft, onRead, disabled }: {
  draft: string | object; onRead: (input: Record<string, unknown>) => void; disabled?: boolean;
}) {
  const { t } = useI18n();
  const input = useRef<HTMLInputElement>(null);
  const [error, setError] = useState(false);
  const latest = useRef(0);
  // A file and its errors belong to the draft that was open when the read began.
  useLayoutEffect(() => {
    latest.current++;
    setError(false);
  }, [draft, disabled]);
  return <div className="file-control">
    <input hidden ref={input} disabled={disabled} type="file" accept=".json,application/json" aria-label={t('uploadJson')}
      onChange={async event => {
        const file = event.target.files?.[0];
        event.target.value = '';
        if (!file) return;
        // A late file read must not replace a newer selection or a reopened editor.
        const read = ++latest.current;
        const current = () => input.current && !input.current.disabled && latest.current === read;
        try {
          if (file.size > 256 * 1024) throw new Error();
          const text = new TextDecoder('utf-8', { fatal: true }).decode(await file.arrayBuffer());
          if (!current()) return;
          const value = JSON.parse(text);
          if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error();
          onRead(value);
          setError(false);
        } catch { if (current()) setError(true); }
      }} />
    <Button size="sm" variant="outline" disabled={disabled} onClick={() => input.current?.click()}><Upload aria-hidden="true" />{t('uploadJson')}</Button>
    {error && <FieldError>{t('invalidJson')}</FieldError>}
  </div>;
}

export function JsonSource({ id, label, example, value, change, disabled, upload, rows, children }: {
  id: string; label: string; example: string; value: string; change: (value: string) => void;
  disabled: boolean; upload?: boolean; rows: number; children?: ReactNode;
}) {
  return <div className="sheet-fields">
    {upload && <JsonUpload draft={value} disabled={disabled} onRead={record => change(JSON.stringify(record, null, 2))} />}
    <Field><FieldLabel htmlFor={id}>{label}</FieldLabel>
      <Textarea id={id} className="json-source" rows={rows} autoComplete="off" autoCapitalize="none"
        placeholder={example} spellCheck={false} value={value} disabled={disabled} onChange={e => change(e.target.value)} />
      {children}
    </Field>
  </div>;
}

export function useModelOptions(models: ModelInfo[], primary = false, harness?: Pick<HarnessChoice, 'id' | 'protocol'>): Option[] {
  const { t } = useI18n();
  return models.map(model => {
    const auxiliary = primary && !model.roles.includes('agent');
    const agentOnly = !primary && !model.roles.includes('auxiliary');
    const incompatible = primary && !harnessSupportsModel(harness, model);
    const disabled = auxiliary || incompatible || agentOnly;
    const group = auxiliary ? 'modelAux' : agentOnly ? 'harnessAgentOnly' :
      incompatible ? 'harnessOther' : model.origin === 'custom' ? 'modelCustom' : 'modelDetected';
    return {
      value: model.id, label: model.displayName, hint: model.id, disabled,
      group: t(group),
    };
  });
}
