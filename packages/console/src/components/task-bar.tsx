import { Tooltip, TooltipContent, TooltipTrigger } from '@/components/ui/tooltip';
import { stateStatus } from '@/lib/status';
import { taskName } from '@/lib/format';
import type { Group } from '@/lib/types';
import { workTasks } from '@/lib/data';
import { cn } from '@/lib/utils';

const segment: Record<string, string> = {
  running: 'bg-info',
  attention: 'bg-warning',
  success: 'bg-success',
  danger: 'bg-danger',
  neutral: 'bg-muted-foreground/35',
  idle: 'bg-muted-foreground/15',
};

/** A run's tasks as a row of segments, one per task in order, each the colour of its state. */
export function TaskBar({ group, className }: { group: Group; className?: string }) {
  const tasks = workTasks(group);
  const done = tasks.filter((t) => t.state === 'succeeded').length;
  return (
    <div className={cn('flex items-center gap-2.5', className)}>
      <div className="flex h-1.5 w-24 gap-0.5" aria-hidden>
        {tasks.map((t) => (
          <Tooltip key={t.id}>
            <TooltipTrigger asChild>
              <span className={cn('h-full min-w-1 flex-1 rounded-[2px]', segment[stateStatus(t.state).tone], t.state === 'active' && 'animate-pulse [animation-duration:2s]')} />
            </TooltipTrigger>
            <TooltipContent>
              {taskName(t.id)}: {stateStatus(t.state).label}
            </TooltipContent>
          </Tooltip>
        ))}
      </div>
      <span className="tabular text-xs text-muted-foreground" aria-label={`${String(done)} of ${String(tasks.length)} tasks done`}>
        {done}/{tasks.length}
      </span>
    </div>
  );
}
