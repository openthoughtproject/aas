import { Fragment, useMemo, useState } from 'react';
import { ChevronRight, Search, ShieldCheck } from 'lucide-react';
import { ProjectMark } from '@/components/brand';
import { PageHeader } from '@/components/primitives';
import { toneText } from '@/components/status';
import { Input } from '@/components/ui/input';
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select';
import { Skeleton } from '@/components/ui/skeleton';
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '@/components/ui/table';
import { ToggleGroup, ToggleGroupItem } from '@/components/ui/toggle-group';
import { useConsole } from '@/lib/data';
import { humanize, type Kind } from '@/lib/events';
import { clock, full } from '@/lib/format';
import { cn } from '@/lib/utils';

const KINDS: readonly [Kind | 'all', string][] = [['all', 'All'], ['decision', 'Decisions'], ['work', 'Work'], ['fault', 'Faults'], ['trust', 'Trust'], ['spend', 'Spend'], ['detail', 'Detail']];

/** The audit log in words, newest first, each entry open to its exact JSON. Signed and chained by the Sentinel. */
export function AuditView() {
  const { data, isPending } = useConsole();
  const [kind, setKind] = useState<Kind | 'all'>('all');
  const [project, setProject] = useState('all');
  const [q, setQ] = useState('');
  const [open, setOpen] = useState<ReadonlySet<string>>(new Set());
  const rows = useMemo(() => {
    const words = q.trim().toLowerCase();
    return (data?.projects ?? [])
      .flatMap((p) => p.record.map((e) => ({ p, e, said: humanize(e) })))
      .filter((r) => (kind === 'all' || r.said.kind === kind) && (project === 'all' || r.p.project.name === project) && (words === '' || `${r.said.text} ${r.e.event}`.toLowerCase().includes(words)))
      .sort((a, b) => Date.parse(b.e.at) - Date.parse(a.e.at) || b.e.seq - a.e.seq)
      .slice(0, 400);
  }, [data, kind, project, q]);
  return (
    <div className="mx-auto w-full max-w-[1240px] space-y-6 px-6 py-6">
      <PageHeader
        title="Audit log"
        description="Everything the Sentinel recorded, newest first. Entries are signed and chained; check the whole chain from your terminal with aas audit verify."
        actions={<span className="inline-flex items-center gap-1.5 rounded-md border bg-card px-2.5 py-1 text-xs text-muted-foreground"><ShieldCheck className="size-3.5 text-success-fg" /> Signed and chained</span>}
      />
      <div className="flex flex-wrap items-center gap-2">
        <div className="-mx-1 max-w-full overflow-x-auto px-1">
          <ToggleGroup type="single" value={kind} onValueChange={(v) => { if (v !== '') setKind(v as Kind | 'all'); }} variant="outline" size="sm" className="bg-card">
            {KINDS.map(([k, label]) => <ToggleGroupItem key={k} value={k} className="px-3 text-xs">{label}</ToggleGroupItem>)}
          </ToggleGroup>
        </div>
        <Select value={project} onValueChange={setProject}>
          <SelectTrigger size="sm" className="h-8 w-48 bg-card text-xs" aria-label="Project"><SelectValue /></SelectTrigger>
          <SelectContent>
            <SelectItem value="all">All projects</SelectItem>
            {(data?.projects ?? []).map((p) => <SelectItem key={p.project.id} value={p.project.name}>{p.project.name}</SelectItem>)}
          </SelectContent>
        </Select>
        <div className="relative ml-auto w-full sm:w-64">
          <Search className="pointer-events-none absolute top-1/2 left-2.5 size-3.5 -translate-y-1/2 text-muted-foreground" />
          <Input value={q} onChange={(e) => setQ(e.target.value)} placeholder="Find an entry" className="h-8 bg-card pl-8" aria-label="Find an entry" />
        </div>
      </div>
      {isPending ? <Skeleton className="h-96 rounded-lg" /> : (
        <div className="overflow-hidden rounded-lg border bg-card">
          <Table>
            <TableHeader>
              <TableRow className="hover:bg-transparent">
                <TableHead className="w-8 pl-4" />
                <TableHead className="w-40">Time</TableHead>
                <TableHead>Entry</TableHead>
                <TableHead className="w-44">Project</TableHead>
                <TableHead className="w-20 pr-4 text-right">Seq</TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {rows.length === 0 && <TableRow><TableCell colSpan={5} className="py-10 text-center text-muted-foreground">No entries match.</TableCell></TableRow>}
              {rows.map(({ p, e, said }) => {
                const key = `${p.project.id}/${String(e.seq)}`;
                const isOpen = open.has(key);
                const toggle = (): void => { const n = new Set(open); if (isOpen) n.delete(key); else n.add(key); setOpen(n); };
                return (
                  <Fragment key={key}>
                    <TableRow className="cursor-pointer" onClick={toggle} aria-expanded={isOpen}>
                      <TableCell className="pl-4"><ChevronRight className={cn('size-3.5 text-muted-foreground transition-transform', isOpen && 'rotate-90')} /></TableCell>
                      <TableCell className="tabular font-mono text-xs text-muted-foreground" title={full(e.at)}>{new Date(e.at).toLocaleDateString('en-US', { month: 'short', day: 'numeric' })} {clock(e.at)}</TableCell>
                      <TableCell className="max-w-0">
                        <span className="flex items-center gap-2.5">
                          <said.icon className={cn('size-4 shrink-0', toneText[said.tone])} />
                          <span className="truncate">{said.text}</span>
                        </span>
                      </TableCell>
                      <TableCell><span className="inline-flex items-center gap-1.5 text-muted-foreground"><ProjectMark name={p.project.name} className="size-4 text-[0.5rem]" /><span className="truncate">{p.project.name}</span></span></TableCell>
                      <TableCell className="tabular pr-4 text-right font-mono text-xs text-muted-foreground">{e.seq}</TableCell>
                    </TableRow>
                    {isOpen && (
                      <TableRow className="hover:bg-transparent">
                        <TableCell />
                        <TableCell colSpan={4} className="pt-0 pr-4 pb-3">
                          <div className="space-y-1.5">
                            <p className="font-mono text-xs text-muted-foreground">{e.event}</p>
                            <pre className="overflow-x-auto rounded-md border bg-muted/50 p-3 font-mono text-xs leading-5">{JSON.stringify(e.body, null, 2)}</pre>
                          </div>
                        </TableCell>
                      </TableRow>
                    )}
                  </Fragment>
                );
              })}
            </TableBody>
          </Table>
        </div>
      )}
    </div>
  );
}
