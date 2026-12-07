import { Tooltip, TooltipContent, TooltipTrigger } from '@/components/ui/tooltip';
import { useNow } from '@/hooks/use-now';
import { attemptName, duration, span as axis, ts } from '@/lib/format';
import { outcomeStatus } from '@/lib/status';
import type { Group } from '@/lib/types';
import { cn } from '@/lib/utils';

const bar: Record<string, string> = {
  running: 'bg-info',
  attention: 'bg-warning',
  success: 'bg-success',
  danger: 'bg-danger',
  neutral: 'bg-muted-foreground/50',
  idle: 'bg-muted-foreground/30',
};

/** Every attempt of a run as a bar on one clock, from the run's start to its end (or now). */
export function RunTimeline({ group }: { group: Group }) {
  const now = useNow();
  const rows = group.tasks.flatMap((t) => t.attempts.map((a, i) => ({ t, a, last: i === t.attempts.length - 1 && t.state === 'failed' })));
  if (rows.length === 0) return null;
  const start = Math.min(...rows.map((r) => ts(r.a.startedAt)));
  const end = Math.max(group.ended !== null ? ts(group.ended.at) : now, ...rows.map((r) => (r.a.endedAt !== null ? ts(r.a.endedAt) : now)));
  const span = Math.max(1000, end - start);
  const ticks = [0, 0.25, 0.5, 0.75, 1];
  return (
    <div className="space-y-1.5" role="img" aria-label={`Timeline of ${String(rows.length)} attempts over ${duration(span)}`}>
      <div className="relative ml-28 h-4 text-[0.6875rem] text-muted-foreground sm:ml-40">
        {ticks.map((f) => (
          <span key={f} className={cn('tabular absolute whitespace-nowrap', f === 1 ? '-translate-x-full' : f > 0 && '-translate-x-1/2', (f === 0.25 || f === 0.75) && 'hidden sm:inline')} style={{ left: `${String(f * 100)}%` }}>
            {f === 0 ? '0' : `+${axis(span * f)}`}
          </span>
        ))}
      </div>
      {rows.map(({ t, a, last }) => {
        const s = ts(a.startedAt);
        const e = a.endedAt !== null ? ts(a.endedAt) : now;
        const o = outcomeStatus(a.outcome, last);
        return (
          <div key={a.id} className="flex items-center gap-0">
            <span className="w-28 shrink-0 truncate pr-3 text-xs text-muted-foreground sm:w-40">{attemptName(a.id)}</span>
            <div className="relative h-5 flex-1 rounded-sm bg-muted/60">
              {ticks.slice(1, -1).map((f) => <span key={f} className="absolute top-0 bottom-0 w-px bg-border" style={{ left: `${String(f * 100)}%` }} />)}
              <Tooltip>
                <TooltipTrigger asChild>
                  <span
                    className={cn('absolute top-1 bottom-1 min-w-1 rounded-[3px]', bar[o.tone], a.endedAt === null && 'animate-pulse [animation-duration:2s]')}
                    style={{ left: `${String(((s - start) / span) * 100)}%`, width: `${String(Math.max(0.4, ((e - s) / span) * 100))}%` }}
                  />
                </TooltipTrigger>
                <TooltipContent>
                  {attemptName(a.id)} · {o.label} · {duration(e - s)}
                  {t.id.startsWith('plan-') ? ' · planning' : ''}
                </TooltipContent>
              </Tooltip>
            </div>
          </div>
        );
      })}
    </div>
  );
}
