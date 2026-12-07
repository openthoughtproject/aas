import { useEffect, useRef, useState } from 'react';
import { ArrowUp, Bot, Clock, Coins, FolderLock, Globe, Play, TerminalSquare } from 'lucide-react';
import { ProjectMark } from '@/components/brand';
import { Mono } from '@/components/primitives';
import { toast } from '@/components/toaster';
import { Alert, AlertDescription, AlertTitle } from '@/components/ui/alert';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Kbd } from '@/components/ui/kbd';
import { Label } from '@/components/ui/label';
import { Popover, PopoverContent, PopoverTrigger } from '@/components/ui/popover';
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select';
import { Skeleton } from '@/components/ui/skeleton';
import { useStart } from '@/lib/actions';
import { useConsole } from '@/lib/data';
import { href, navigate } from '@/lib/router';
import type { Json, Project } from '@/lib/types';

const hostsOf = (network: Json | undefined): string[] => {
  if (network !== null && typeof network === 'object' && !Array.isArray(network) && Array.isArray((network as Record<string, Json>).hosts)) {
    return ((network as Record<string, Json>).hosts as Json[]).filter((h): h is string => typeof h === 'string');
  }
  return [];
};

function Bounds({ p }: { p: Project }) {
  const g = p.project.grant;
  if (g === null) return <p className="text-xs text-muted-foreground">This project has no permissions yet: your first run asks for them, with your passkey, before anything starts.</p>;
  const hosts = hostsOf(g.network);
  const short = (path: string): string => path.replace(/^\/Users\/[^/]+/, '~');
  return (
    <div className="grid gap-x-6 gap-y-1.5 text-xs text-muted-foreground sm:grid-cols-[auto_1fr]">
      <span className="inline-flex items-center gap-1.5"><FolderLock className="size-3.5" /> Writes only</span>
      <span className="min-w-0 truncate">{g.write.map((w) => <Mono key={w} className="mr-2 text-xs text-foreground/80">{short(w)}</Mono>)}</span>
      <span className="inline-flex items-center gap-1.5"><Globe className="size-3.5" /> Reaches only</span>
      <span>{hosts.length === 0 ? 'No network' : hosts.map((h) => <Mono key={h} className="mr-2 text-xs text-foreground/80">{h}</Mono>)}</span>
    </div>
  );
}

export function NewRunView({ project: wanted }: { project: string | undefined }) {
  const { data, isPending } = useConsole();
  const start = useStart();
  const [goal, setGoal] = useState('');
  const [name, setName] = useState<string | undefined>(wanted);
  const [hours, setHours] = useState('2');
  const [budget, setBudget] = useState('5.00');
  const box = useRef<HTMLTextAreaElement>(null);
  const projects = data?.projects ?? [];
  const p = projects.find((x) => x.project.name === name) ?? projects[0];
  useEffect(() => box.current?.focus(), []);
  useEffect(() => {
    const el = box.current;
    if (el === null) return;
    el.style.height = 'auto';
    el.style.height = `${String(Math.min(320, el.scrollHeight))}px`;
  }, [goal]);
  if (isPending) return <div className="mx-auto w-full max-w-3xl px-6 py-16"><Skeleton className="h-48" /></div>;
  if (p === undefined) {
    return (
      <div className="mx-auto w-full max-w-xl px-6 py-24 text-center">
        <h1 className="text-xl font-semibold">No projects yet</h1>
        <p className="mt-2 text-sm text-muted-foreground">Make a folder a project from your terminal, then come back here to start work in it.</p>
        <pre className="mx-auto mt-4 w-fit rounded-md border bg-muted px-3 py-2 font-mono text-sm">aas init</pre>
      </div>
    );
  }
  const agent = p.project.agent;
  const ready = agent !== null && (data?.machine.agents ?? []).some((a) => a.name === agent.name);
  const run = (purpose: string, limits?: { hours: number; budget: string }): void => {
    const text = purpose.trim();
    if (text === '' || !ready || start.isPending) return;
    start.mutate({ project: p.project.id, group: text, ...(limits === undefined ? { hours: Number(hours) || 2, budget: `${budget} USD` } : limits) }, {
      onSuccess: (r) => {
        if (r.requests.length > 1) {
          toast('Waiting for your approval', { description: 'This project’s first run needs its permissions approved with your passkey.' });
          navigate('inbox', p.project.name, r.requests[0] ?? '');
        } else {
          toast('Run started', { tone: 'success', description: text });
          navigate('runs', p.project.name, r.group);
        }
      },
      onError: (e) => toast('Not started', { tone: 'error', description: e.message }),
    });
  };
  const recent = [...new Set(p.groups.map((g) => g.purpose))].slice(0, 3);
  return (
    <div className="mx-auto w-full max-w-3xl px-6 pt-[9vh] pb-16">
      <div className="mb-6 space-y-1.5 text-center">
        <h1 className="text-2xl font-semibold tracking-[-0.02em]">What should the agent do?</h1>
        <p className="text-sm text-muted-foreground">Describe the outcome. The agent plans the work and does it inside the sandbox, within the limits below.</p>
      </div>

      {!ready && (
        <Alert className="mb-4">
          <TerminalSquare />
          <AlertTitle>{agent === null ? 'This project names no agent' : `${agent.name} is not set up on this machine`}</AlertTitle>
          <AlertDescription className="flex flex-wrap items-center justify-between gap-3">
            <span>{agent === null ? <>Name one in the project’s <Mono className="text-xs">aas.yaml</Mono>, or connect one in setup.</> : 'Connect it with its API key, then start the run here.'}</span>
            <Button size="sm" variant="outline" asChild><a href={href('setup')}>Open setup</a></Button>
          </AlertDescription>
        </Alert>
      )}

      <form
        onSubmit={(e) => { e.preventDefault(); run(goal); }}
        className="rounded-xl border bg-card shadow-sm transition-shadow focus-within:border-ring/60 focus-within:ring-[3px] focus-within:ring-ring/15"
      >
        <label htmlFor="goal" className="sr-only">The goal</label>
        <textarea
          id="goal"
          ref={box}
          value={goal}
          onChange={(e) => setGoal(e.target.value)}
          onKeyDown={(e) => { if (e.key === 'Enter' && (e.metaKey || e.ctrlKey)) { e.preventDefault(); run(goal); } }}
          maxLength={500}
          rows={3}
          placeholder="Describe the goal. For example: add retries with exponential backoff to the webhook sender, with tests"
          className="block w-full resize-none bg-transparent px-4 pt-4 pb-2 text-[0.9375rem] leading-6 outline-none placeholder:text-muted-foreground/70"
        />
        <div className="flex flex-wrap items-center gap-2 px-3 pb-3">
          <Select value={p.project.name} onValueChange={setName}>
            <SelectTrigger size="sm" className="h-8 w-auto gap-2 border-dashed shadow-none" aria-label="Project">
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              {projects.map((x) => (
                <SelectItem key={x.project.id} value={x.project.name}>
                  <ProjectMark name={x.project.name} className="size-4 text-[0.5rem]" /> {x.project.name}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
          <span className="inline-flex h-8 items-center gap-1.5 rounded-md border border-dashed px-2.5 text-xs text-muted-foreground">
            <Bot className="size-3.5" /> {agent === null ? 'No agent' : <>{agent.name} <span className="text-muted-foreground/70">· {agent.model}</span></>}
          </span>
          <Popover>
            <PopoverTrigger asChild>
              <Button type="button" variant="outline" size="sm" className="h-8 gap-1.5 border-dashed font-normal text-muted-foreground shadow-none">
                <Clock className="size-3.5" /> {hours} h <span className="text-muted-foreground/50">·</span> <Coins className="size-3.5" /> ${budget}
              </Button>
            </PopoverTrigger>
            <PopoverContent align="start" className="w-64 space-y-3">
              <div className="space-y-1">
                <p className="text-sm font-medium">Limits</p>
                <p className="text-xs text-muted-foreground">The run stops at either. Going past a budget asks for your passkey.</p>
              </div>
              <div className="grid grid-cols-2 gap-3">
                <div className="space-y-1.5">
                  <Label htmlFor="hours" className="text-xs">Hours</Label>
                  <Input id="hours" inputMode="numeric" value={hours} onChange={(e) => setHours(e.target.value.replace(/[^0-9]/g, '').slice(0, 3))} className="h-8" />
                </div>
                <div className="space-y-1.5">
                  <Label htmlFor="budget" className="text-xs">Budget (USD)</Label>
                  <Input id="budget" inputMode="decimal" value={budget} onChange={(e) => setBudget(e.target.value.replace(/[^0-9.]/g, '').slice(0, 8))} className="h-8" />
                </div>
              </div>
            </PopoverContent>
          </Popover>
          <div className="ml-auto flex items-center gap-2">
            <span className="hidden text-xs text-muted-foreground sm:inline"><Kbd>⌘</Kbd> <Kbd>↵</Kbd></span>
            <Button type="submit" size="icon" className="size-8 rounded-lg" disabled={goal.trim() === '' || !ready || start.isPending} aria-label="Start the run">
              <ArrowUp />
            </Button>
          </div>
        </div>
      </form>
      <div className="mt-3 px-1"><Bounds p={p} /></div>

      {p.project.written.length > 0 && (
        <div className="mt-10 space-y-3">
          <h2 className="text-sm font-semibold">Written in aas.yaml</h2>
          <ul className="divide-y overflow-hidden rounded-lg border bg-card">
            {p.project.written.map((w) => (
              <li key={w.id} className="flex items-center gap-4 px-4 py-3">
                <div className="min-w-0 flex-1">
                  <p className="truncate text-sm font-medium">{w.purpose}</p>
                  <p className="mt-0.5 text-xs text-muted-foreground"><Mono className="text-xs">{w.id}</Mono> · up to {w.hours} h and {w.budget}</p>
                </div>
                <Button variant="outline" size="sm" disabled={!ready || start.isPending} onClick={() => start.mutate({ project: p.project.id, group: w.id }, { onSuccess: (r) => navigate('runs', p.project.name, r.group), onError: (e) => toast('Not started', { tone: 'error', description: e.message }) })}>
                  <Play /> Start
                </Button>
              </li>
            ))}
          </ul>
        </div>
      )}
      {recent.length > 0 && (
        <div className="mt-10 space-y-3">
          <h2 className="text-sm font-semibold">Recent goals in {p.project.name}</h2>
          <div className="flex flex-col gap-1.5">
            {recent.map((r) => (
              <button key={r} type="button" onClick={() => { setGoal(r); box.current?.focus(); }} className="truncate rounded-md px-3 py-2 text-left text-sm text-muted-foreground hover:bg-accent hover:text-foreground">
                {r}
              </button>
            ))}
          </div>
        </div>
      )}
    </div>
  );
}
