import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '@/components/ui/table';
import { ProjectMark } from '@/components/brand';
import { Mono, When } from '@/components/primitives';
import { StatusIcon } from '@/components/status';
import { TaskBar } from '@/components/task-bar';
import { useNow } from '@/hooks/use-now';
import type { Run } from '@/lib/data';
import { duration, money, ts } from '@/lib/format';
import { href, navigate } from '@/lib/router';
import { groupStatus } from '@/lib/status';
import { cn } from '@/lib/utils';

/** Runs as a table: state, what it is for, its tasks, spend against budget, when it started, how long it took. */
export function RunsTable({ runs, showProject = true, className }: { runs: readonly Run[]; showProject?: boolean; className?: string }) {
  const now = useNow();
  return (
    <div className={cn('overflow-hidden rounded-lg border bg-card', className)}>
      <Table>
        <TableHeader>
          <TableRow className="hover:bg-transparent">
            <TableHead className="w-9 pl-4" aria-label="State" />
            <TableHead>Run</TableHead>
            <TableHead className="hidden w-36 md:table-cell">Tasks</TableHead>
            <TableHead className="hidden w-32 text-right sm:table-cell">Spend</TableHead>
            <TableHead className="w-32 pr-4 text-right">Started</TableHead>
          </TableRow>
        </TableHeader>
        <TableBody>
          {runs.map(({ project, group }) => {
            const status = groupStatus(group);
            const end = group.ended !== null ? ts(group.ended.at) : now;
            const to = href('runs', project.project.name, group.id);
            return (
              <TableRow key={`${project.project.id}/${group.id}`} className="group/row cursor-pointer" onClick={() => navigate('runs', project.project.name, group.id)}>
                <TableCell className="pl-4">
                  <StatusIcon status={status} />
                </TableCell>
                <TableCell className="max-w-0 py-2.5">
                  <a href={to} className="block truncate font-medium outline-none group-hover/row:underline-offset-4 focus-visible:underline" onClick={(e) => e.stopPropagation()}>
                    {group.purpose}
                  </a>
                  <div className="mt-0.5 flex items-center gap-1.5 text-xs text-muted-foreground">
                    <Mono className="text-xs">{group.id}</Mono>
                    {showProject && (
                      <>
                        <span aria-hidden>·</span>
                        <ProjectMark name={project.project.name} className="size-4 text-[0.5rem]" />
                        <span className="truncate">{project.project.name}</span>
                      </>
                    )}
                    {group.completion === 'standing' && (
                      <>
                        <span aria-hidden>·</span>
                        <span>Standing</span>
                      </>
                    )}
                    <span className="sr-only">{status.label}</span>
                  </div>
                  <TaskBar group={group} className="mt-1.5 md:hidden" />
                </TableCell>
                <TableCell className="hidden md:table-cell">
                  <TaskBar group={group} />
                </TableCell>
                <TableCell className="tabular hidden text-right sm:table-cell">
                  <span>{money(group.spent, group.currency)}</span>
                  {group.budget !== null && <span className="text-muted-foreground"> / {money(group.budget, group.currency)}</span>}
                </TableCell>
                <TableCell className="pr-4 text-right">
                  <When at={group.startedAt} className="text-foreground" />
                  <div className="tabular mt-0.5 text-xs text-muted-foreground" title="How long it ran">
                    {Number.isFinite(ts(group.startedAt)) ? duration(end - ts(group.startedAt)) : '—'}
                  </div>
                </TableCell>
              </TableRow>
            );
          })}
        </TableBody>
      </Table>
    </div>
  );
}
