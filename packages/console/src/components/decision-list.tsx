import { ChevronRight, Fingerprint, Scale } from 'lucide-react';
import { ProjectMark } from '@/components/brand';
import { When } from '@/components/primitives';
import type { Decision } from '@/lib/data';
import { firstLine } from '@/lib/format';
import { href } from '@/lib/router';
import { askKind, needsPasskey } from '@/lib/status';
import { cn } from '@/lib/utils';

/** Decisions waiting, oldest first: what is asked, of which kind, for which project, since when. */
export function DecisionList({ decisions, active, compact = false, className }: { decisions: readonly Decision[]; active?: string; compact?: boolean; className?: string }) {
  return (
    <ul className={cn('divide-y overflow-hidden rounded-lg border bg-card', className)}>
      {decisions.map(({ project, request }) => {
        const kind = { ...askKind(request.ask), passkey: needsPasskey(request) };
        const Icon = kind.passkey ? Fingerprint : Scale;
        return (
          <li key={request.id}>
            <a
              href={href('inbox', project.project.name, request.id)}
              aria-current={active === request.id ? 'true' : undefined}
              className="group flex items-center gap-3 px-4 py-3 outline-none hover:bg-accent/60 focus-visible:bg-accent aria-[current=true]:bg-accent"
            >
              <span className={cn('inline-flex size-8 shrink-0 items-center justify-center rounded-md border', kind.passkey ? 'bg-warning/10 text-warning-fg border-warning/25' : 'bg-muted text-muted-foreground')}>
                <Icon className="size-4" />
              </span>
              <div className="min-w-0 flex-1">
                <p className="truncate text-sm font-medium">{firstLine(request.view)}</p>
                <div className="mt-0.5 flex min-w-0 items-center gap-1.5 text-xs whitespace-nowrap text-muted-foreground">
                  <span className="shrink-0">{kind.label}</span>
                  <span aria-hidden>·</span>
                  <ProjectMark name={project.project.name} className="size-4 text-[0.5rem]" />
                  <span className="truncate">{project.project.name}</span>
                  <span aria-hidden>·</span>
                  <When at={request.requestedAt} />
                </div>
              </div>
              {!compact && kind.passkey && <span className="hidden shrink-0 text-xs text-muted-foreground sm:inline">Passkey</span>}
              {!compact && <ChevronRight className="size-4 shrink-0 text-muted-foreground/60 transition-transform group-hover:translate-x-0.5" />}
            </a>
          </li>
        );
      })}
    </ul>
  );
}
