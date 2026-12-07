import type { ReactNode } from 'react';
import { Tooltip, TooltipContent, TooltipTrigger } from '@/components/ui/tooltip';
import { ago, full, pct } from '@/lib/format';
import { cn } from '@/lib/utils';
import { useNow } from '@/hooks/use-now';

/** A moment as "4m ago", its full date and time on hover; kept current by the shared clock. */
export function When({ at, className, prefix }: { at: string | null; className?: string; prefix?: string }) {
  const now = useNow();
  if (at === null) return <span className={cn('text-muted-foreground', className)}>—</span>;
  return (
    <Tooltip>
      <TooltipTrigger asChild>
        <time dateTime={at} className={cn('tabular whitespace-nowrap', className)}>
          {prefix}
          {ago(at, now)}
        </time>
      </TooltipTrigger>
      <TooltipContent>{full(at)}</TooltipContent>
    </Tooltip>
  );
}

/** An id, a path or a hash: monospaced, never wrapped mid-token unless it must. */
export function Mono({ children, className, title }: { children: ReactNode; className?: string; title?: string }) {
  return (
    <span className={cn('font-mono text-[0.8125rem] tracking-tight', className)} title={title}>
      {children}
    </span>
  );
}

/** How much of a budget is spent: blue, then amber past 80 %, red at the limit. */
export function Meter({ value, max, className, label }: { value: number; max: number; className?: string; label?: string }) {
  const p = pct(value, max);
  const tone = p >= 100 ? 'bg-danger' : p >= 80 ? 'bg-warning' : 'bg-foreground/70';
  return (
    <div className={cn('h-1.5 w-full overflow-hidden rounded-full bg-muted', className)} role="meter" aria-valuemin={0} aria-valuemax={max} aria-valuenow={value} aria-label={label}>
      <div className={cn('h-full rounded-full transition-[width] duration-500', tone)} style={{ width: `${String(p)}%` }} />
    </div>
  );
}

export function PageHeader({ title, description, actions, eyebrow }: { title: ReactNode; description?: ReactNode; actions?: ReactNode; eyebrow?: ReactNode }) {
  return (
    <div className="flex flex-wrap items-end justify-between gap-x-6 gap-y-3">
      <div className="min-w-0 space-y-1">
        {eyebrow !== undefined && <div className="text-xs font-medium text-muted-foreground">{eyebrow}</div>}
        <h1 className="text-xl font-semibold tracking-[-0.015em] text-balance">{title}</h1>
        {description !== undefined && <p className="max-w-[72ch] text-sm text-pretty text-muted-foreground">{description}</p>}
      </div>
      {actions !== undefined && <div className="flex shrink-0 items-center gap-2">{actions}</div>}
    </div>
  );
}

/** A labelled block of a page: a small sentence-case heading, an optional action, then its content. */
export function Section({ title, action, children, className }: { title: ReactNode; action?: ReactNode; children: ReactNode; className?: string }) {
  return (
    <section className={cn('space-y-3', className)}>
      <div className="flex min-h-7 items-center justify-between gap-4">
        <h2 className="text-sm font-semibold">{title}</h2>
        {action}
      </div>
      {children}
    </section>
  );
}

/** Label and value pairs, for the facts of a run or a request. */
export function Facts({ items, className }: { items: readonly (readonly [ReactNode, ReactNode])[]; className?: string }) {
  return (
    <dl className={cn('grid grid-cols-[6.5rem_1fr] gap-x-3 gap-y-2.5 text-sm', className)}>
      {items.map(([k, v], i) => (
        <div key={i} className="contents">
          <dt className="text-muted-foreground">{k}</dt>
          <dd className="min-w-0 break-words">{v}</dd>
        </div>
      ))}
    </dl>
  );
}
