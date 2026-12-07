import { useMemo, useState } from 'react';
import { Plus, Search } from 'lucide-react';
import { PageHeader } from '@/components/primitives';
import { RunsTable } from '@/components/runs-table';
import { ProjectMark } from '@/components/brand';
import { Button } from '@/components/ui/button';
import { Empty, EmptyDescription, EmptyHeader, EmptyTitle } from '@/components/ui/empty';
import { Input } from '@/components/ui/input';
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select';
import { Skeleton } from '@/components/ui/skeleton';
import { ToggleGroup, ToggleGroupItem } from '@/components/ui/toggle-group';
import { allRuns, useConsole, type Run } from '@/lib/data';
import { href } from '@/lib/router';
import { groupStatus } from '@/lib/status';

type Filter = 'all' | 'live' | 'attention' | 'success' | 'danger';
const FILTERS: readonly [Filter, string, (r: Run) => boolean][] = [
  ['all', 'All', () => true],
  ['live', 'Running', (r) => groupStatus(r.group).tone === 'running' || groupStatus(r.group).tone === 'idle'],
  ['attention', 'Needs you', (r) => groupStatus(r.group).tone === 'attention'],
  ['success', 'Succeeded', (r) => groupStatus(r.group).tone === 'success'],
  ['danger', 'Failed', (r) => groupStatus(r.group).tone === 'danger'],
];

/** Every run on the machine, newest first, narrowed by state, project and words. */
export function RunsList({ only }: { only?: string }) {
  const { data, isPending } = useConsole();
  const [filter, setFilter] = useState<Filter>('all');
  const [project, setProject] = useState(only ?? 'all');
  const [q, setQ] = useState('');
  const runs = allRuns(data);
  const shown = useMemo(() => {
    const test = FILTERS.find((f) => f[0] === filter)?.[2] ?? (() => true);
    const words = q.trim().toLowerCase();
    return runs.filter((r) => test(r) && (project === 'all' || r.project.project.name === project) && (words === '' || `${r.group.id} ${r.group.purpose}`.toLowerCase().includes(words)));
  }, [runs, filter, project, q]);
  const scoped = runs.filter((r) => project === 'all' || r.project.project.name === project);
  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-center gap-2">
        <div className="-mx-1 max-w-full overflow-x-auto px-1">
          <ToggleGroup type="single" value={filter} onValueChange={(v) => { if (v !== '') setFilter(v as Filter); }} variant="outline" size="sm" className="bg-card">
            {FILTERS.map(([k, label, test]) => (
              <ToggleGroupItem key={k} value={k} className="gap-1.5 px-3 text-xs">
                {label}
                <span className="tabular text-muted-foreground">{scoped.filter(test).length}</span>
              </ToggleGroupItem>
            ))}
          </ToggleGroup>
        </div>
        {only === undefined && (
          <Select value={project} onValueChange={setProject}>
            <SelectTrigger size="sm" className="h-8 w-48 bg-card text-xs" aria-label="Project"><SelectValue /></SelectTrigger>
            <SelectContent>
              <SelectItem value="all">All projects</SelectItem>
              {(data?.projects ?? []).map((p) => <SelectItem key={p.project.id} value={p.project.name}><ProjectMark name={p.project.name} className="size-4 text-[0.5rem]" /> {p.project.name}</SelectItem>)}
            </SelectContent>
          </Select>
        )}
        <div className="relative ml-auto w-full sm:w-64">
          <Search className="pointer-events-none absolute top-1/2 left-2.5 size-3.5 -translate-y-1/2 text-muted-foreground" />
          <Input value={q} onChange={(e) => setQ(e.target.value)} placeholder="Find a run" className="h-8 bg-card pl-8 text-sm" aria-label="Find a run" />
        </div>
      </div>
      {isPending ? <Skeleton className="h-80 rounded-lg" /> : shown.length > 0 ? <RunsTable runs={shown} showProject={only === undefined} /> : (
        <Empty className="border border-dashed">
          <EmptyHeader>
            <EmptyTitle>{runs.length === 0 ? 'No runs yet' : 'No runs match'}</EmptyTitle>
            <EmptyDescription>{runs.length === 0 ? 'Describe a goal and the agent plans and does the work.' : 'Try another state, project or word.'}</EmptyDescription>
          </EmptyHeader>
          {runs.length === 0 && <Button size="sm" asChild><a href={href('new')}><Plus /> New run</a></Button>}
        </Empty>
      )}
    </div>
  );
}

export function RunsView() {
  return (
    <div className="mx-auto w-full max-w-[1240px] space-y-6 px-6 py-6">
      <PageHeader title="Runs" description="Every run on this machine, newest first." actions={<Button size="sm" asChild><a href={href('new')}><Plus /> New run</a></Button>} />
      <RunsList />
    </div>
  );
}
