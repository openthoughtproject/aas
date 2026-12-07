import { useEffect, useState, type ReactNode } from 'react';
import { ArrowRight, Bot, Check, ChevronRight, CircleAlert, ExternalLink, Fingerprint, Folder, FolderGit2, FolderOpen, Home as HomeIcon, KeyRound, LogOut, RefreshCw } from 'lucide-react';
import { BrandMark } from '@/components/brand';
import { Mono } from '@/components/primitives';
import { toast } from '@/components/toaster';
import { Alert, AlertDescription, AlertTitle } from '@/components/ui/alert';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { Skeleton } from '@/components/ui/skeleton';
import { Switch } from '@/components/ui/switch';
import { useConsole } from '@/lib/data';
import { navigate } from '@/lib/router';
import { useAddProject, useConnect, useDetect, useFolders, useRegisterLink, type FoundAgent } from '@/lib/setup';
import { cn } from '@/lib/utils';

function Step({ n, title, description, done, open, children }: { n: number; title: string; description: string; done: boolean; open: boolean; children: ReactNode }) {
  return (
    <li className={cn('rounded-xl border bg-card transition-shadow', open && 'shadow-sm ring-1 ring-ring/10')}>
      <div className="flex items-start gap-4 p-5">
        <span className={cn('mt-0.5 inline-flex size-7 shrink-0 items-center justify-center rounded-full border text-xs font-semibold', done ? 'border-success/30 bg-success/10 text-success-fg' : open ? 'border-foreground bg-foreground text-background' : 'text-muted-foreground')}>
          {done ? <Check className="size-3.5" /> : n}
        </span>
        <div className="min-w-0 flex-1">
          <h2 className={cn('text-[0.9375rem] font-semibold', !open && !done && 'text-muted-foreground')}>{title}</h2>
          <p className="mt-0.5 text-sm text-pretty text-muted-foreground">{description}</p>
        </div>
        {done && !open && <Badge variant="secondary" className="font-normal text-success-fg">Done</Badge>}
      </div>
      {open && <div className="border-t px-5 py-5 sm:pl-16">{children}</div>}
    </li>
  );
}

function AgentRow({ a, onDone }: { a: FoundAgent; onDone: () => void }) {
  const connect = useConnect();
  const [key, setKey] = useState('');
  const [path, setPath] = useState('');
  const binary = a.found ?? (path.trim() === '' ? null : path.trim());
  if (a.setUp) {
    return (
      <div className="flex items-center gap-3 rounded-lg border bg-background px-4 py-3">
        <Bot className="size-4 text-muted-foreground" />
        <span className="text-sm font-medium">{a.label}</span>
        <Mono className="text-xs text-muted-foreground">{a.model}</Mono>
        <span className="ml-auto inline-flex items-center gap-1.5 text-xs font-medium text-success-fg"><Check className="size-3.5" /> Connected</span>
      </div>
    );
  }
  return (
    <form
      className="space-y-3 rounded-lg border bg-background p-4"
      onSubmit={(e) => {
        e.preventDefault();
        if (binary === null || key.trim() === '') return;
        connect.mutate({ name: a.name, key: key.trim(), model: a.model, binary }, {
          onSuccess: () => { setKey(''); toast(`${a.label} is connected`, { tone: 'success', description: `It uses ${a.model} unless a project says otherwise.` }); onDone(); },
          onError: (err) => toast(`${a.label} is not connected`, { tone: 'error', description: err.message }),
        });
      }}
    >
      <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
        <Bot className="size-4 text-muted-foreground" />
        <span className="text-sm font-medium">{a.label}</span>
        <span className="text-xs text-muted-foreground">by {a.provider}</span>
        {a.found !== null
          ? <span className="ml-auto truncate text-xs text-muted-foreground">Found at <Mono className="text-xs">{a.found.replace(/^\/Users\/[^/]+/, '~')}</Mono></span>
          : <span className="ml-auto text-xs text-warning-fg">Not found on this machine</span>}
      </div>
      {a.found === null && (
        <div className="space-y-1.5">
          <p className="text-xs text-muted-foreground">
            Install it (<a className="underline underline-offset-2 hover:text-foreground" href={a.install} target="_blank" rel="noreferrer">how</a>), then check again; or give the path to its executable.
          </p>
          <Input value={path} onChange={(e) => setPath(e.target.value)} placeholder={`/path/to/${a.name === 'claude-code' ? 'claude' : 'codex'}`} className="h-8 font-mono text-xs" aria-label={`Path to ${a.label}`} spellCheck={false} />
        </div>
      )}
      <div className="flex gap-2">
        <div className="relative flex-1">
          <KeyRound className="pointer-events-none absolute top-1/2 left-2.5 size-3.5 -translate-y-1/2 text-muted-foreground" />
          <Input
            type="password" value={key} onChange={(e) => setKey(e.target.value)} autoComplete="off" spellCheck={false}
            placeholder={`${a.provider} API key (${a.keyHint}…)`} className="h-9 pl-8 font-mono text-sm" aria-label={`${a.provider} API key for ${a.label}`}
          />
        </div>
        <Button type="submit" disabled={binary === null || key.trim() === '' || connect.isPending}>{connect.isPending ? 'Connecting…' : 'Connect'}</Button>
      </div>
    </form>
  );
}

function Agents({ onDone }: { onDone: () => void }) {
  const detect = useDetect();
  if (detect.isPending) return <Skeleton className="h-36" />;
  if (detect.isError) return <Alert variant="destructive"><AlertDescription>{detect.error.message}</AlertDescription></Alert>;
  const d = detect.data;
  return (
    <div className="space-y-3">
      {d.isolation === 'standard' && !d.agentHost && (
        <Alert className="border-warning/35 bg-warning/8 [&>svg]:text-warning-fg">
          <LogOut />
          <AlertTitle>Sign out of your Mac and back in, once</AlertTitle>
          <AlertDescription>AAS runs agents as you, through a part that starts when you sign in. Until then it cannot look for agents or run them. Your keys can still be connected now.</AlertDescription>
        </Alert>
      )}
      {d.agents.map((a) => <AgentRow key={a.name} a={a} onDone={onDone} />)}
      <p className="text-xs text-pretty text-muted-foreground">A key goes to the Sentinel on this machine and is kept readable only by it. Agents never see it: their model calls go through the Sentinel, which adds the key.</p>
      <Button variant="ghost" size="sm" className="text-muted-foreground" onClick={() => { void detect.refetch(); }} disabled={detect.isFetching}>
        <RefreshCw className={cn(detect.isFetching && 'animate-spin')} /> Check again
      </Button>
    </div>
  );
}

function FolderPicker({ onAdded }: { onAdded: (project: string) => void }) {
  const [path, setPath] = useState<string | null>(null);
  const folders = useFolders(path);
  const add = useAddProject();
  const [name, setName] = useState('');
  const [commit, setCommit] = useState(false);
  const here = folders.data;
  useEffect(() => {
    if (here !== undefined) setName(here.path.split('/').filter(Boolean).pop()?.toLowerCase().replace(/[^a-z0-9-]+/g, '-').replace(/^-+|-+$/g, '') ?? '');
  }, [here]);
  // The path below the home folder, which the home button stands for; a path outside it is shown whole.
  const inHome = here !== undefined && (here.path === here.home || here.path.startsWith(`${here.home}/`));
  const crumbs = here === undefined ? [] : (inHome ? here.path.slice(here.home.length) : here.path).split('/').filter(Boolean);
  const atHome = here !== undefined && here.path === here.home;
  return (
    <div className="space-y-4">
      <div className="overflow-hidden rounded-lg border bg-background">
        <div className="flex items-center gap-1 border-b bg-muted/40 px-3 py-2 text-xs">
          <Button variant="ghost" size="icon" className="size-6" onClick={() => setPath(here?.home ?? null)} aria-label="Home folder"><HomeIcon className="size-3.5" /></Button>
          {crumbs.map((c, i) => (
            <span key={i} className="flex min-w-0 items-center gap-1">
              <ChevronRight className="size-3 shrink-0 text-muted-foreground/60" />
              <button
                type="button" className="max-w-40 truncate rounded px-1 py-0.5 font-mono hover:bg-accent"
                onClick={() => here !== undefined && setPath(`${inHome ? here.home : ''}/${crumbs.slice(0, i + 1).join('/')}`)}
              >{c}</button>
            </span>
          ))}
        </div>
        <div className="max-h-72 min-h-40 overflow-y-auto p-1.5">
          {folders.isPending ? <Skeleton className="m-1.5 h-32" /> : folders.isError ? <p className="p-3 text-sm text-danger-fg">{folders.error.message}</p> : here?.folders.length === 0 ? (
            <p className="p-6 text-center text-sm text-muted-foreground">No folders in here.</p>
          ) : here?.folders.map((f) => (
            <button key={f.path} type="button" onClick={() => setPath(f.path)} className="group flex w-full items-center gap-2.5 rounded-md px-2.5 py-1.5 text-left text-sm hover:bg-accent">
              {f.git ? <FolderGit2 className="size-4 text-muted-foreground" /> : <Folder className="size-4 text-muted-foreground" />}
              <span className="min-w-0 flex-1 truncate">{f.name}</span>
              {f.project && <Badge variant="secondary" className="h-5 font-normal">AAS project</Badge>}
              {f.git && !f.project && <span className="text-xs text-muted-foreground">Git</span>}
              <ChevronRight className="size-3.5 text-muted-foreground/0 group-hover:text-muted-foreground" />
            </button>
          ))}
        </div>
      </div>
      {here !== undefined && (
        <div className="space-y-4">
          <div className="flex items-center gap-2 text-sm">
            <FolderOpen className="size-4 text-muted-foreground" />
            <span className="text-muted-foreground">Chosen:</span>
            <Mono className="truncate">{here.path.replace(here.home, '~')}</Mono>
          </div>
          {atHome ? <p className="text-xs text-muted-foreground">Choose a project’s own folder, not your whole home folder.</p> : (
            <>
              <div className="space-y-1.5">
                <Label htmlFor="pname" className="text-xs">Project name</Label>
                <Input id="pname" value={name} onChange={(e) => setName(e.target.value.toLowerCase().replace(/[^a-z0-9-]/g, '').slice(0, 40))} className="h-9 max-w-sm font-mono" />
              </div>
              <div className="flex items-start gap-3">
                <Switch id="commit" checked={commit} onCheckedChange={setCommit} className="mt-0.5" />
                <Label htmlFor="commit" className="block text-sm leading-snug font-normal">
                  Keep its library file in git
                  <span className="mt-0.5 block text-xs text-muted-foreground">Whoever clones the project gets the tools and guardrails its agents use.</span>
                </Label>
              </div>
              <Button disabled={name === '' || add.isPending} onClick={() => add.mutate({ path: here.path, name, commitLibrary: commit }, {
                onSuccess: (r) => { toast(`${r.project} is a project`, { tone: 'success' }); onAdded(r.project); },
                onError: (e) => toast('Not added', { tone: 'error', description: e.message }),
              })}>
                {add.isPending ? 'Adding…' : <>Use this folder <ArrowRight /></>}
              </Button>
              <p className="text-xs text-pretty text-muted-foreground">AAS writes <Mono className="text-xs">aas.yaml</Mono> here, which says what agents may do: to begin, read the project and write in <Mono className="text-xs">src</Mono>, with no network. In a git repository it also adds one line to <Mono className="text-xs">.gitignore</Mono>. You approve these permissions with your passkey before the first run.</p>
            </>
          )}
        </div>
      )}
    </div>
  );
}

function Passkey({ project }: { project: string | undefined }) {
  const link = useRegisterLink();
  const [opened, setOpened] = useState(false);
  return (
    <div className="space-y-4">
      <div className="grid gap-3 text-sm sm:grid-cols-2">
        <div className="rounded-lg border bg-background p-3.5">
          <p className="font-medium">Needs your passkey</p>
          <p className="mt-1 text-muted-foreground">Giving a project folders or network access, approving a model’s price, installing a library, going over a budget.</p>
        </div>
        <div className="rounded-lg border bg-background p-3.5">
          <p className="font-medium">Needs only a click</p>
          <p className="mt-1 text-muted-foreground">Starting a run, letting its plan go ahead, judging whether a goal was met, stopping a run.</p>
        </div>
      </div>
      <div className="flex flex-wrap items-center gap-3">
        <Button disabled={project === undefined || link.isPending} onClick={() => project !== undefined && link.mutate(project, {
          onSuccess: (r) => { window.open(r.url, '_blank', 'noopener'); setOpened(true); },
          onError: (e) => toast('No link', { tone: 'error', description: e.message }),
        })}>
          <Fingerprint /> Register your passkey <ExternalLink className="opacity-60" />
        </Button>
        {opened && <span className="text-sm text-muted-foreground">Finish in the page that opened; this updates by itself.</span>}
      </div>
      <p className="text-xs text-muted-foreground">Uses Touch ID or your device’s own passkey, kept in your Passwords. It works for every project on this machine.</p>
    </div>
  );
}

/** First run: connect an agent, add a project, register the passkey. Each step says when it is done. */
export function SetupView() {
  const { data } = useConsole();
  const agents = (data?.machine.agents.length ?? 0) > 0;
  const projects = (data?.projects.length ?? 0) > 0;
  const passkey = (data?.machine.passkeys ?? 0) > 0;
  const [added, setAdded] = useState<string | undefined>(undefined);
  const first = added ?? data?.projects[0]?.project.id;
  const open = !agents ? 1 : !projects ? 2 : !passkey ? 3 : 0;
  const project = data?.projects.find((p) => p.project.id === first || p.project.name === first)?.project;
  return (
    <div className="mx-auto w-full max-w-2xl px-6 pt-10 pb-20">
      <div className="mb-8 flex items-center gap-4">
        <BrandMark className="size-10" />
        <div>
          <h1 className="text-2xl font-semibold tracking-[-0.02em]">Set up AAS</h1>
          <p className="text-sm text-muted-foreground">Three steps, then you can give an agent its first goal.</p>
        </div>
      </div>
      {data === undefined ? <Skeleton className="h-96 rounded-xl" /> : (
        <ol className="space-y-3">
          <Step n={1} title="Connect an agent" description="Claude Code, Codex, or both, each with its provider’s API key." done={agents} open={open === 1}>
            <Agents onDone={() => undefined} />
          </Step>
          <Step n={2} title="Add a project" description="Choose the folder an agent should work in. It may write only where you allow." done={projects} open={open === 2}>
            <FolderPicker onAdded={setAdded} />
          </Step>
          <Step n={3} title="Register your passkey" description="Once for this machine. It guards authority, never the everyday work." done={passkey} open={open === 3}>
            <Passkey project={project?.id} />
          </Step>
        </ol>
      )}
      {open === 0 && data !== undefined && (
        <div className="mt-6 flex items-center justify-between gap-4 rounded-xl border border-success/30 bg-success/8 p-5">
          <div>
            <p className="font-medium">You’re set up</p>
            <p className="text-sm text-muted-foreground">Describe a goal, and the agent plans and does the work.</p>
          </div>
          <Button onClick={() => navigate('new', project?.name ?? '')}>Start your first run <ArrowRight /></Button>
        </div>
      )}
      {open !== 0 && data !== undefined && (
        <p className="mt-6 flex items-center gap-2 text-xs text-muted-foreground"><CircleAlert className="size-3.5" /> You can leave and come back: each step is kept as you finish it.</p>
      )}
    </div>
  );
}
