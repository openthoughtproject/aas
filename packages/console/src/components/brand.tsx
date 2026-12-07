import { cn } from '@/lib/utils';

/** The AAS mark: a plain monogram on the primary colour. No gradient, no glow. */
export function BrandMark({ className }: { className?: string }) {
  return (
    <svg viewBox="0 0 24 24" className={cn('size-6 shrink-0', className)} aria-hidden>
      <rect width="24" height="24" rx="6" className="fill-primary" />
      <path d="M7.25 16.75 12 6.75l4.75 10M9.1 13.1h5.8" fill="none" strokeWidth="1.9" strokeLinecap="round" strokeLinejoin="round" className="stroke-primary-foreground" />
    </svg>
  );
}

/** A project's monogram: two letters on a neutral tile, the same for the same name everywhere. */
export function ProjectMark({ name, className }: { name: string; className?: string }) {
  const parts = name.split(/[-_\s]+/).filter(Boolean);
  const letters = (parts.length > 1 ? `${parts[0]?.[0] ?? ''}${parts[1]?.[0] ?? ''}` : name.slice(0, 2)).toUpperCase();
  return (
    <span className={cn('inline-flex size-5 shrink-0 items-center justify-center rounded-[5px] bg-muted text-[0.625rem] font-semibold tracking-tight text-muted-foreground ring-1 ring-border ring-inset', className)} aria-hidden>
      {letters}
    </span>
  );
}
