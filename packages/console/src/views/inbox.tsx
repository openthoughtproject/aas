import { useEffect } from 'react';
import { Check, CircleCheckBig, Fingerprint, Scale, X } from 'lucide-react';
import { ProjectMark } from '@/components/brand';
import { DecisionList } from '@/components/decision-list';
import { Mono, When } from '@/components/primitives';
import { toast } from '@/components/toaster';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from '@/components/ui/collapsible';
import { Empty, EmptyDescription, EmptyHeader, EmptyMedia, EmptyTitle } from '@/components/ui/empty';
import { Kbd } from '@/components/ui/kbd';
import { Skeleton } from '@/components/ui/skeleton';
import { allDecisions, findRun, useConsole, type Decision } from '@/lib/data';
import { useDecide } from '@/lib/decide';
import { href, navigate } from '@/lib/router';
import { askKind, needsPasskey } from '@/lib/status';
import { cn } from '@/lib/utils';

/** A request's text: its question, then "Label: value" facts, then any sentences. Shown whole; nothing is cut. */
function parse(view: string): { question: string; facts: [string, string][]; notes: string[] } {
  const [question = '', ...rest] = view.split('\n');
  const facts: [string, string][] = [];
  const notes: string[] = [];
  for (const line of rest) {
    const m = /^([A-Z][\w ’'()-]{1,40}):\s+(.+)$/.exec(line);
    if (m?.[1] !== undefined && m[2] !== undefined) facts.push([m[1], m[2]]);
    else if (line.trim() !== '') notes.push(line.replace(/^- /, '• '));
  }
  return { question, facts, notes };
}

function Detail({ d, next }: { d: Decision; next: Decision | undefined }) {
  const { data } = useConsole();
  const decide = useDecide();
  const { project, request } = d;
  const kind = { ...askKind(request.ask), passkey: needsPasskey(request) };
  const { question, facts, notes } = parse(request.view);
  const run = request.group !== null ? findRun(data, project.project.name, request.group) : undefined;
  const act = (decision: 'approve' | 'deny'): void => {
    decide.mutate({ project: project.project.id, requests: [request], decision }, {
      onSuccess: () => {
        toast(decision === 'approve' ? 'Approved' : 'Denied', { tone: decision === 'approve' ? 'success' : 'info', description: question });
        if (next !== undefined) navigate('inbox', next.project.project.name, next.request.id);
        else navigate('inbox');
      },
      onError: (e) => toast('Not decided', { tone: 'error', description: e instanceof DOMException ? 'The passkey was not used.' : e.message }),
    });
  };
  useEffect(() => {
    const onKey = (e: KeyboardEvent): void => {
      const t = e.target as HTMLElement | null;
      if (e.metaKey || e.ctrlKey || e.altKey || (t !== null && /^(INPUT|TEXTAREA)$/.test(t.tagName)) || document.querySelector('[role="dialog"]') !== null) return;
      if (e.key === 'a') act('approve');
      if (e.key === 'd') act('deny');
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  });
  return (
    <div className="flex h-full min-h-0 flex-col">
      <div className="min-h-0 flex-1 space-y-6 overflow-y-auto p-6">
        <div className="space-y-3">
          <div className="flex flex-wrap items-center gap-2">
            <Badge variant="outline" className="gap-1.5 font-normal">
              {kind.passkey ? <Fingerprint className="size-3 text-warning-fg" /> : <Scale className="size-3" />}
              {kind.label}
            </Badge>
            {kind.passkey ? <span className="text-xs text-muted-foreground">Needs your passkey</span> : <span className="text-xs text-muted-foreground">Your word is enough; no passkey</span>}
          </div>
          <h1 className="text-xl font-semibold tracking-[-0.015em] text-balance">{question}</h1>
          <div className="flex flex-wrap items-center gap-x-2 gap-y-1 text-sm text-muted-foreground">
            <span className="inline-flex items-center gap-1.5"><ProjectMark name={project.project.name} className="size-4 text-[0.5rem]" />{project.project.name}</span>
            {run !== undefined && <><span aria-hidden>·</span><a className="hover:text-foreground hover:underline" href={href('runs', project.project.name, run.group.id)}>{run.group.id}</a></>}
            <span aria-hidden>·</span>
            <When at={request.requestedAt} prefix="Asked " />
          </div>
        </div>

        {facts.length > 0 && (
          <dl className="divide-y overflow-hidden rounded-lg border bg-card">
            {facts.map(([k, v], i) => (
              <div key={i} className="grid grid-cols-[9rem_1fr] gap-4 px-4 py-3 text-sm">
                <dt className="text-muted-foreground">{k}</dt>
                <dd className="min-w-0 space-y-1">
                  {v.split(/,\s+/).map((part, j) => {
                    const added = /\s\(new\)$/.test(part);
                    const text = part.replace(/\s\(new\)$/, '');
                    return (
                      <div key={j} className="flex flex-wrap items-center gap-2">
                        <span className={cn('break-all', /^[/~]|\.[a-z]{2,}$/.test(text) && 'font-mono text-[0.8125rem]')}>{text}</span>
                        {added && <Badge className="h-5 bg-warning/15 px-1.5 text-[0.6875rem] text-warning-fg hover:bg-warning/15">New</Badge>}
                      </div>
                    );
                  })}
                </dd>
              </div>
            ))}
          </dl>
        )}
        {notes.length > 0 && <div className="space-y-2 text-sm text-pretty">{notes.map((n, i) => <p key={i}>{n}</p>)}</div>}

        <div className="rounded-lg border bg-muted/40 p-4 text-sm">
          <p className="font-medium">If you approve</p>
          <p className="mt-1 text-muted-foreground">{kind.consequence}</p>
        </div>

        <Collapsible>
          <CollapsibleTrigger className="text-xs text-muted-foreground underline-offset-4 hover:text-foreground hover:underline">
            {kind.passkey ? 'Exactly what your passkey signs' : 'The request as recorded'}
          </CollapsibleTrigger>
          <CollapsibleContent className="mt-2 space-y-2">
            <pre className="overflow-x-auto rounded-md border bg-card p-3 font-mono text-xs leading-5 whitespace-pre-wrap">{request.view}</pre>
            <p className="text-xs text-muted-foreground">Request <Mono className="text-xs">{request.id}</Mono> · hash <Mono className="text-xs">{request.requestHash.slice(0, 16)}</Mono></p>
          </CollapsibleContent>
        </Collapsible>
      </div>
      <div className="flex items-center justify-between gap-3 border-t bg-background/80 px-6 py-3 backdrop-blur">
        <p className="hidden text-xs text-muted-foreground sm:block">
          <Kbd>A</Kbd> approve · <Kbd>D</Kbd> deny
        </p>
        <div className="ml-auto flex gap-2">
          <Button variant="outline" disabled={decide.isPending} onClick={() => act('deny')}><X /> Deny</Button>
          <Button disabled={decide.isPending} onClick={() => act('approve')}>
            {kind.passkey ? <Fingerprint /> : <Check />}
            {kind.passkey ? 'Approve with passkey' : request.ask === 'judge' ? 'Goal met' : 'Approve'}
          </Button>
        </div>
      </div>
    </div>
  );
}

export function InboxView({ project, request }: { project: string | undefined; request: string | undefined }) {
  const { data, isPending } = useConsole();
  const decisions = allDecisions(data);
  const i = decisions.findIndex((d) => d.project.project.name === project && d.request.id === request);
  const cur = i >= 0 ? decisions[i] : decisions[0];
  const next = i >= 0 ? decisions[i + 1] ?? decisions[i - 1] : decisions[1];
  if (isPending) return <div className="p-6"><Skeleton className="h-96" /></div>;
  if (decisions.length === 0 || cur === undefined) {
    return (
      <div className="flex flex-1 items-center justify-center p-6">
        <Empty>
          <EmptyHeader>
            <EmptyMedia variant="icon"><CircleCheckBig /></EmptyMedia>
            <EmptyTitle>Nothing needs you</EmptyTitle>
            <EmptyDescription>When an agent needs a permission, a price, or your judgement of its work, it waits here.</EmptyDescription>
          </EmptyHeader>
        </Empty>
      </div>
    );
  }
  return (
    <div className="grid min-h-0 flex-1 lg:grid-cols-[400px_minmax(0,1fr)]">
      <aside className="min-h-0 overflow-y-auto border-r p-4 max-lg:hidden">
        <div className="mb-3 flex items-center justify-between px-1">
          <h2 className="text-sm font-semibold">Inbox</h2>
          <span className="tabular text-xs text-muted-foreground">{decisions.length} waiting</span>
        </div>
        <DecisionList decisions={decisions} active={cur.request.id} compact className="rounded-md" />
      </aside>
      <Detail key={`${cur.project.project.id}/${cur.request.id}`} d={cur} next={next} />
    </div>
  );
}
