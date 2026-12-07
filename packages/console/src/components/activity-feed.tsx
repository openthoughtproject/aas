import { ProjectMark } from '@/components/brand';
import { When } from '@/components/primitives';
import { toneText } from '@/components/status';
import { humanize, type Kind } from '@/lib/events';
import type { Project } from '@/lib/types';
import { cn } from '@/lib/utils';

/** What happened, newest first, across the projects given: decisions, work and faults; routine detail left out. */
export function ActivityFeed({ projects, limit = 12, kinds = ['decision', 'work', 'fault', 'trust'], className }: { projects: readonly Project[]; limit?: number; kinds?: readonly Kind[]; className?: string }) {
  const items = projects
    .flatMap((p) => p.record.map((e) => ({ p, e, said: humanize(e) })))
    .filter((x) => kinds.includes(x.said.kind))
    .sort((a, b) => Date.parse(b.e.at) - Date.parse(a.e.at))
    .slice(0, limit);
  if (items.length === 0) return <p className="py-6 text-center text-sm text-muted-foreground">Nothing has happened yet.</p>;
  return (
    <ol className={cn('relative space-y-0', className)}>
      {items.map(({ p, e, said }, i) => (
        <li key={`${p.project.id}/${String(e.seq)}`} className="relative flex gap-3 pb-4 last:pb-0">
          {i < items.length - 1 && <span className="absolute top-6 bottom-0 left-[11px] w-px bg-border" aria-hidden />}
          <span className={cn('relative z-10 mt-0.5 inline-flex size-[22px] shrink-0 items-center justify-center rounded-full border bg-card', toneText[said.tone])}>
            <said.icon className="size-3" />
          </span>
          <div className="min-w-0 flex-1">
            <p className="text-sm leading-snug text-pretty">{said.text}</p>
            <div className="mt-1 flex items-center gap-1.5 text-xs text-muted-foreground">
              <ProjectMark name={p.project.name} className="size-4 text-[0.5rem]" />
              <span className="truncate">{p.project.name}</span>
              <span aria-hidden>·</span>
              <When at={e.at} />
            </div>
          </div>
        </li>
      ))}
    </ol>
  );
}
