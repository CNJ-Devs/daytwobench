import { useEffect, useId, useState, type ReactNode } from 'react';

export function avatarInitials(name: string) {
  const words = name.match(/[\p{L}\p{N}]+/gu);
  if (!words) return '?';
  const first = Array.from(words[0]);
  const second = words.length > 1 ? Array.from(words.at(-1)!)[0] : first[1];
  return Array.from((first[0] + (second ?? '')).toUpperCase()).slice(0, 2).join('');
}

export function avatarHue(seed: string) {
  let hash = 0;
  for (const char of seed) hash = (Math.imul(hash, 31) + char.codePointAt(0)!) >>> 0;
  return hash % 360;
}

export function ArmAvatar({ id, name, size = 25, icon }: {
  id: string; name: string; size?: number; icon?: ReactNode;
}) {
  return <span className="avatar brand-mark" role="img" aria-label={name} style={{
    width: size, height: size, fontSize: size * 0.43, backgroundColor: `hsl(${avatarHue(id)} 58% 29%)`,
  }}>{icon ?? avatarInitials(name)}</span>;
}

export function HalfCapsuleReturn({ label, title, icon, onClick }: {
  label: string; title?: string; icon?: ReactNode; onClick: () => void;
}) {
  return <>
    <span className="half-capsule-slot" aria-hidden="true" />
    <button type="button" className="half-capsule-return" aria-label={label} title={title} onClick={onClick}>
      <span className="capsule-icons" aria-hidden="true">
        <svg width="16" height="16" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.6"
          strokeLinecap="round" strokeLinejoin="round"><path d="m10 3-5 5 5 5" /></svg>
        {icon}
      </span>
      <span className="capsule-label-wrap"><span className="capsule-label-clip">
        <span className="capsule-label">{label}</span>
      </span></span>
    </button>
  </>;
}

export function CircularCheck({ checked, size = 18 }: { checked: boolean; size?: number }) {
  return <span className="circle" data-checked={checked} aria-hidden="true" style={{ width: size, height: size }}>
    {checked && <svg viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="2.8"
      strokeLinecap="round" strokeLinejoin="round"><path d="m3 8 3 3 7-7" /></svg>}
  </span>;
}

export function InfoTip({ label, text }: { label: string; text: string }) {
  const id = useId();
  const [open, setOpen] = useState(false);
  useEffect(() => {
    if (!open) return;
    const dismiss = (event: KeyboardEvent) => {
      if (event.key === 'Escape') setOpen(false);
    };
    document.addEventListener('keydown', dismiss);
    return () => document.removeEventListener('keydown', dismiss);
  }, [open]);
  return <span className="info-tip" onMouseEnter={() => setOpen(true)}
    onMouseLeave={event => { if (!event.currentTarget.matches(':focus-within')) setOpen(false); }}>
    <button type="button" className="info" aria-label={label} aria-describedby={id}
      onFocus={() => setOpen(true)} onBlur={() => setOpen(false)} onClick={() => setOpen(true)}>
      <svg width="16" height="16" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.4"
        strokeLinecap="round" aria-hidden="true">
        <circle cx="8" cy="8" r="6.5" /><path d="M8 7.5v4M8 4.5v.2" />
      </svg>
    </button>
    <span id={id} role="tooltip" hidden={!open}>{text}</span>
  </span>;
}
