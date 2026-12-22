import { DEFAULT_STUDIO_PORT, parsePort } from '../../../src/core/port.js';
import { useEffect, useRef, useState } from 'react';
import { Check, Copy, SquareTerminal } from 'lucide-react';
import { Disclosure } from '@/components/shared';
import { Button } from '@/components/ui/button';
import { FieldDescription } from '@/components/ui/field';
import { Sheet, SheetContent, SheetDescription, SheetHeader, SheetTitle, SheetTrigger } from '@/components/ui/sheet';
import { Textarea } from '@/components/ui/textarea';
import { useResource } from '@/lib/client';
import { useI18n } from '@/i18n';

export function CopyAction({ text, label, primary }: { text: string; label: string; primary?: boolean }) {
  const { t } = useI18n();
  const [status, setStatus] = useState<'copied' | 'manual'>();
  const manual = useRef<HTMLTextAreaElement>(null);
  useEffect(() => {
    const clear = () => setStatus(undefined);
    window.addEventListener('daytwobench:copied', clear);
    return () => window.removeEventListener('daytwobench:copied', clear);
  }, []);
  useEffect(() => {
    if (status === 'manual') { manual.current?.focus(); manual.current?.select(); }
    if (status !== 'copied') return;
    const timer = window.setTimeout(() => setStatus(undefined), 2400);
    return () => window.clearTimeout(timer);
  }, [status]);
  useEffect(() => setStatus(undefined), [text]);
  return <div className="copy-action">
    <Button size="sm" type="button" variant={primary ? 'default' : 'outline'} onClick={async () => {
      try { await navigator.clipboard.writeText(text); window.dispatchEvent(new Event('daytwobench:copied')); setStatus('copied'); }
      catch { setStatus('manual'); manual.current?.select(); }
    }}>
      {status === 'copied' ? <Check aria-hidden="true" /> : <Copy aria-hidden="true" />}
      <span aria-live="polite">{status === 'copied' ? t('copied') : label}</span>
    </Button>
    {status === 'manual' && <>
      <p role="status">{t('copyManual')}</p>
      <Textarea className="json-source" aria-label={label} ref={manual} value={text} readOnly rows={5} />
    </>}
  </div>;
}

function CommandBlock({ title, help, text, prompt = false }: { title: string; help: string; text: string; prompt?: boolean }) {
  const { t } = useI18n();
  return <section className="agent-section">
    <h3>{title}</h3>
    <FieldDescription>{help}</FieldDescription>
    <div className="agent-tools">
      <CopyAction text={text} primary={prompt} label={t(prompt ? 'copyPrompt' : 'copyCommand')} />
      <Disclosure title={t(prompt ? 'promptPreview' : 'showCommand')}>
        <pre className="output" tabIndex={0}>{text}</pre>
      </Disclosure>
    </div>
  </section>;
}

// A quoted here-document preserves quotes, dollar signs and backticks in custom values.
// JSON string escaping keeps user input from introducing another delimiter line.
function launchCommand(command: 'plan' | 'start', config: object, port: string) {
  return './daytwobench ' + command + ' - --port ' + port + " <<'STUDIO_JSON'\n" +
    JSON.stringify(config, null, 2) + '\nSTUDIO_JSON';
}

// Development can use a Vite proxy on a different port from the CLI.
export function useStudioPort() {
  const health = useResource<{ port?: number }>(import.meta.env.DEV ? '/api/health' : undefined);
  const port = parsePort(health.data?.port) ?? (!import.meta.env.DEV ? parsePort(window.location.port) : undefined);
  return String(port ?? DEFAULT_STUDIO_PORT);
}

export function AgentCommands({ config }: { config?: object }) {
  const { t } = useI18n();
  const port = useStudioPort();
  const command = (action: string) => './daytwobench ' + action + ' --port ' + port;
  const catalog = command('catalog');
  const plan = config ? launchCommand('plan', config, port) : '';
  const instructions = [t('cliPrompt'), catalog, plan].join('\n\n');
  return <Sheet>
    <SheetTrigger asChild>
      <Button variant="ghost" className="agent-trigger" aria-label={t('cliTitle')} title={t('cliTitle')}>
        <SquareTerminal aria-hidden="true" /><span>{t('cliTitle')}</span>
      </Button>
    </SheetTrigger>
    <SheetContent className="settings-sheet agent-sheet">
      <SheetHeader><SheetTitle>{t('cliTitle')}</SheetTitle><SheetDescription>{t('cliHelp')}</SheetDescription></SheetHeader>
      <div className="sheet-fields">
        {config ? <>
          <CommandBlock title={t('cliAgent')} help={t('cliAgentHint')} text={instructions} prompt />
          <CommandBlock title={t('cliPlan')} help={t('cliPlanHint')} text={plan} />
          <CommandBlock title={t('cliStart')} help={t('cliStartHint')} text={launchCommand('start', config, port)} />
        </> : <p role="status">{t('cliMissing')}</p>}
        <section className="agent-section">
          <h3>{t('cliGuide')}</h3>
          <FieldDescription>{t('cliGuideHint')}</FieldDescription>
          <pre className="output" translate="no">
            {['./daytwobench doctor', './daytwobench help', catalog,
              command('status "$RUN_ID"'), command('watch "$RUN_ID"')].join('\n')}
          </pre>
        </section>
      </div>
    </SheetContent>
  </Sheet>;
}
