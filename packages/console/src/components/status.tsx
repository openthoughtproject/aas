import { CircleCheck, CircleDashed, CircleMinus, CircleX, CirclePause } from 'lucide-react';
import { cn } from '@/lib/utils';
import type { Status, Tone } from '@/lib/status';

/** Text, surface and dot colours for each tone: the only place a state's colour is decided. */
export const toneText: Record<Tone, string> = {
  running: 'text-info-fg',
  attention: 'text-warning-fg',
  success: 'text-success-fg',
  danger: 'text-danger-fg',
  neutral: 'text-muted-foreground',
  idle: 'text-muted-foreground',
};

const toneBadge: Record<Tone, string> = {
  running: 'bg-info/10 text-info-fg ring-info/25',
  attention: 'bg-warning/12 text-warning-fg ring-warning/30',
  success: 'bg-success/10 text-success-fg ring-success/25',
  danger: 'bg-danger/10 text-danger-fg ring-danger/25',
  neutral: 'bg-muted text-muted-foreground ring-border',
  idle: 'bg-transparent text-muted-foreground ring-border',
};

const toneDot: Record<Tone, string> = {
  running: 'bg-info',
  attention: 'bg-warning',
  success: 'bg-success',
  danger: 'bg-danger',
  neutral: 'bg-muted-foreground/60',
  idle: 'bg-muted-foreground/40',
};

export function StatusDot({ tone, className }: { tone: Tone; className?: string }) {
  return (
    <span className={cn('relative inline-flex size-2 shrink-0', className)} aria-hidden>
      {tone === 'running' && <span className="absolute inset-0 animate-ping rounded-full bg-info/50 [animation-duration:2s]" />}
      <span className={cn('relative inline-flex size-2 rounded-full', toneDot[tone])} />
    </span>
  );
}

export function StatusBadge({ status, className }: { status: Status; className?: string }) {
  return (
    <span className={cn('inline-flex h-5 shrink-0 items-center gap-1.5 rounded-full px-2 text-xs font-medium ring-1 ring-inset', toneBadge[status.tone], className)}>
      <StatusDot tone={status.tone} className="size-1.5 [&>span]:size-1.5" />
      {status.label}
    </span>
  );
}

/** A state as a 16 px glyph, for lists and steps; running work spins. */
export function StatusIcon({ status, className }: { status: Status; className?: string }) {
  const c = cn('size-4 shrink-0', toneText[status.tone], className);
  switch (status.tone) {
    case 'running':
      return (
        <span className={cn('relative inline-flex size-4 shrink-0 items-center justify-center', className)} role="img" aria-label={status.label}>
          <span className="absolute inset-[1.5px] rounded-full border-2 border-info/30" />
          <span className="absolute inset-[1.5px] animate-spin rounded-full border-2 border-transparent border-t-info border-r-info [animation-duration:1s]" />
        </span>
      );
    case 'success':
      return <CircleCheck className={c} aria-label={status.label} />;
    case 'danger':
      return <CircleX className={c} aria-label={status.label} />;
    case 'attention':
      return <CirclePause className={c} aria-label={status.label} />;
    case 'neutral':
      return <CircleMinus className={c} aria-label={status.label} />;
    case 'idle':
      return <CircleDashed className={c} aria-label={status.label} />;
  }
}
