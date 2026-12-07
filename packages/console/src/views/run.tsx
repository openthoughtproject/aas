import { useEffect, useMemo, useState } from 'react';
import { ChevronRight, CircleAlert, Copy, FileDiff, Flag, OctagonX, RotateCcw, Scale, Square, Target, Terminal } from 'lucide-react';
import { ProjectMark } from '@/components/brand';
import { DiffView } from '@/components/diff-view';
import { FileDiffSheet, type OpenFile } from '@/components/file-diff-sheet';
import { Facts, Meter, Mono, When } from '@/components/primitives';
import { RunTimeline } from '@/components/run-timeline';
import { StatusBadge, StatusIcon, toneText } from '@/components/status';
import { Alert, AlertDescription, AlertTitle } from '@/components/ui/alert';
import { AlertDialog, AlertDialogAction, AlertDialogCancel, AlertDialogContent, AlertDialogDescription, AlertDialogFooter, AlertDialogHeader, AlertDialogTitle, AlertDialogTrigger } from '@/components/ui/alert-dialog';
import { Button } from '@/components/ui/button';
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card';
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from '@/components/ui/collapsible';
import { Empty, EmptyDescription, EmptyHeader, EmptyTitle } from '@/components/ui/empty';
import { Skeleton } from '@/components/ui/skeleton';
import { Tabs, TabsContent, TabsList, TabsTrigger } from '@/components/ui/tabs';
import { Tooltip, TooltipContent, TooltipTrigger } from '@/components/ui/tooltip';
import { useNow } from '@/hooks/use-now';
import { useAnswer, useDiff, useStart, useStop } from '@/lib/actions';
import { findRun, useConsole } from '@/lib/data';
import { humanize } from '@/lib/events';
import { attemptName, clock, duration, firstLine, isPlanning, money, plural, taskName, ts } from '@/lib/format';
import { href, navigate } from '@/lib/router';
import { endingText, groupStatus, isLive, outcomeStatus, stateStatus } from '@/lib/status';
import type { Attempt, Change, Group, Project, Task } from '@/lib/types';
import { cn } from '@/lib/utils';

const changeMark: Record<string, [string, string]> = {
  added: ['A', 'text-success-fg'],
  modified: ['M', 'text-info-fg'],
  removed: ['D', 'text-danger-fg'],
};

function FileRow({ c, onOpen }: { c: Change; onOpen: () => void }) {
  if (c.change === 'unexamined') return <li className="px-2 py-1 text-xs text-muted-foreground">{c.count ?? 0} more files were not looked at</li>;
  const [mark, tone] = changeMark[c.change] ?? ['?', 'text-muted-foreground'];
  return (
    <li>
      <button type="button" onClick={onOpen} className="group flex w-full items-center gap-2.5 rounded-md px-2 py-1 text-left hover:bg-accent">
        <span className={cn('w-3 text-center font-mono text-xs font-semibold', tone)} aria-label={c.change}>{mark}</span>
        <Mono className="min-w-0 flex-1 truncate text-xs">{c.path}</Mono>
        <FileDiff className="size-3.5 text-muted-foreground opacity-0 transition-opacity group-hover:opacity-100" />
      </button>
    </li>
  );
}

function AttemptRow({ project, a, last, onOpen }: { project: Project; a: Attempt; last: boolean; onOpen: (f: OpenFile) => void }) {
  const now = useNow();
  const o = outcomeStatus(a.outcome, last);
  const files = a.changes.filter((c) => c.change !== 'unexamined');
  const [open, setOpen] = useState(a.endedAt === null || files.length > 0);
  return (
    <Collapsible open={open} onOpenChange={setOpen} className="rounded-md border bg-background/60">
      <CollapsibleTrigger className="flex w-full items-center gap-2.5 px-3 py-2 text-left text-xs">
        <ChevronRight className={cn('size-3.5 text-muted-foreground transition-transform', open && 'rotate-90')} />
        <span className="font-medium">Attempt {a.number}</span>
        <span className={cn('font-medium', toneText[o.tone])}>{o.label}</span>
        <span className="ml-auto flex items-center gap-3 text-muted-foreground">
          {files.length > 0 && <span>{plural(files.length, 'file')}</span>}
          <span className="tabular">{money(a.spent)}</span>
          <span className="tabular w-14 text-right">{duration((a.endedAt !== null ? ts(a.endedAt) : now) - ts(a.startedAt))}</span>
        </span>
      </CollapsibleTrigger>
      <CollapsibleContent className="space-y-2 border-t px-3 py-2">
        {a.why !== null && (
          <p className="flex gap-2 text-xs text-danger-fg">
            <OctagonX className="mt-px size-3.5 shrink-0" />
            <span><span className="font-medium">Did not start:</span> {a.why}</span>
          </p>
        )}
        {files.length > 0 ? (
          <ul className="-mx-1">{a.changes.map((c) => <FileRow key={c.path} c={c} onOpen={() => onOpen({ project: project.project.id, attempt: a.id, path: c.path, text: c.text, change: c.change })} />)}</ul>
        ) : a.why === null ? (
          <p className="text-xs text-muted-foreground">{a.endedAt === null ? 'Working… changed files appear here as the attempt ends.' : 'Changed no files.'}</p>
        ) : null}
      </CollapsibleContent>
    </Collapsible>
  );
}

function Step({ project, t, last, onOpen }: { project: Project; t: Task; last: boolean; onOpen: (f: OpenFile) => void }) {
  const now = useNow();
  const status = stateStatus(t.state);
  const first = t.attempts[0];
  const latest = t.attempts.at(-1);
  const took = first !== undefined ? (latest?.endedAt != null ? ts(latest.endedAt) : now) - ts(first.startedAt) : Number.NaN;
  const spent = t.attempts.reduce((s, a) => s + Number(a.spent), 0);
  const only = t.attempts.length === 1 ? t.attempts[0] : undefined;
  return (
    <li className="relative flex gap-4 pb-6 last:pb-0">
      {!last && <span className="absolute top-6 bottom-0 left-[9px] w-px bg-border" aria-hidden />}
      <span className="relative z-10 mt-0.5 flex size-5 shrink-0 items-center justify-center rounded-full bg-card">
        <StatusIcon status={status} className="size-[18px]" />
      </span>
      <div className="min-w-0 flex-1 space-y-2">
        <div className="flex flex-wrap items-center gap-x-2.5 gap-y-1">
          <h3 className="text-sm font-medium">{taskName(t.id)}</h3>
          <span className={cn('text-xs', toneText[status.tone])}>{status.label}</span>
          <span className="ml-auto flex items-center gap-3 text-xs text-muted-foreground">
            {t.attempts.length > 0 && <span className="tabular">{money(spent)}</span>}
            {Number.isFinite(took) && <span className="tabular w-14 text-right">{duration(took)}</span>}
          </span>
        </div>
        <p className="text-sm text-pretty text-muted-foreground">{isPlanning(t.id) ? 'The agent read the project, without changing it, and wrote the plan below.' : t.purpose}</p>
        {only !== undefined ? (
          // One attempt: its files and any reason it did not start, straight under the step.
          <>
            {only.why !== null && (
              <p className="flex gap-2 text-xs text-danger-fg"><OctagonX className="mt-px size-3.5 shrink-0" /><span><span className="font-medium">Did not start:</span> {only.why}</span></p>
            )}
            {only.changes.length > 0 && (
              <ul className="-mx-2">{only.changes.map((c) => <FileRow key={c.path} c={c} onOpen={() => onOpen({ project: project.project.id, attempt: only.id, path: c.path, text: c.text, change: c.change })} />)}</ul>
            )}
          </>
        ) : t.attempts.length > 0 && (
          <div className="space-y-1.5 pt-0.5">
            {t.attempts.map((a, i) => <AttemptRow key={a.id} project={project} a={a} last={i === t.attempts.length - 1 && t.state === 'failed'} onOpen={onOpen} />)}
          </div>
        )}
      </div>
    </li>
  );
}

function ChangesTab({ project, group }: { project: Project; group: Group }) {
  const files = useMemo(() => {
    const by = new Map<string, { c: Change; a: Attempt }>();
    for (const t of group.tasks) for (const a of t.attempts) for (const c of a.changes) if (c.change !== 'unexamined') by.set(c.path, { c, a });
    return [...by.values()].sort((x, y) => x.c.path.localeCompare(y.c.path));
  }, [group]);
  const [pick, setPick] = useState(0);
  const diff = useDiff();
  const { mutate } = diff;
  const cur = files[Math.min(pick, files.length - 1)];
  useEffect(() => {
    if (cur?.c.text === true) mutate({ project: project.project.id, attempt: cur.a.id, path: cur.c.path });
  }, [cur?.a.id, cur?.c.path, cur?.c.text, mutate, project.project.id]);
  if (files.length === 0) {
    return (
      <Empty className="border border-dashed">
        <EmptyHeader>
          <EmptyTitle>No files changed yet</EmptyTitle>
          <EmptyDescription>Each attempt’s changes appear here when it ends.</EmptyDescription>
        </EmptyHeader>
      </Empty>
    );
  }
  return (
    <div className="grid gap-4 lg:grid-cols-[260px_minmax(0,1fr)]">
      <ul className="h-fit space-y-0.5 rounded-lg border bg-card p-1.5">
        {files.map(({ c, a }, i) => {
          const [mark, tone] = changeMark[c.change] ?? ['?', ''];
          return (
            <li key={c.path}>
              <button type="button" onClick={() => setPick(i)} aria-current={i === pick ? 'true' : undefined} className="flex w-full items-center gap-2 rounded-md px-2 py-1.5 text-left hover:bg-accent aria-[current=true]:bg-accent">
                <span className={cn('w-3 text-center font-mono text-xs font-semibold', tone)}>{mark}</span>
                <span className="min-w-0 flex-1">
                  <Mono className="block truncate text-xs">{c.path.split('/').pop()}</Mono>
                  <span className="block truncate text-[0.6875rem] text-muted-foreground">{c.path.split('/').slice(0, -1).join('/') || '.'} · {attemptName(a.id)}</span>
                </span>
              </button>
            </li>
          );
        })}
      </ul>
      <div className="min-w-0 space-y-2">
        <Mono className="block truncate text-sm">{cur?.c.path}</Mono>
        {cur !== undefined && !cur.c.text ? (
          <p className="rounded-md border bg-card p-4 text-sm text-muted-foreground">This file is not text, so it cannot be shown here.</p>
        ) : diff.isPending ? <Skeleton className="h-72" /> : diff.data !== undefined ? <DiffView before={diff.data.before} after={diff.data.after} /> : diff.isError ? <p className="text-sm text-danger-fg">{diff.error.message}</p> : null}
      </div>
    </div>
  );
}

function ActivityTab({ project, group }: { project: Project; group: Group }) {
  const [all, setAll] = useState(false);
  const rows = project.record.map((e) => ({ e, said: humanize(e) })).filter(({ said }) => said.group === group.id && (all || (said.kind !== 'detail' && said.kind !== 'spend')));
  return (
    <div className="space-y-3">
      <div className="flex items-center justify-between">
        <p className="text-xs text-muted-foreground">{plural(rows.length, 'entry', 'entries')} from the audit log</p>
        <Button variant="ghost" size="sm" className="h-7 text-xs" onClick={() => setAll(!all)}>{all ? 'Hide routine entries' : 'Show every entry'}</Button>
      </div>
      <div className="overflow-hidden rounded-lg border bg-card">
        {rows.length === 0 ? <p className="p-6 text-center text-sm text-muted-foreground">Nothing recorded for this run yet.</p> : (
          <ul className="divide-y">
            {rows.map(({ e, said }) => (
              <li key={e.seq} className="flex items-start gap-3 px-4 py-2.5 text-sm">
                <Tooltip>
                  <TooltipTrigger asChild><time className="tabular mt-px w-16 shrink-0 font-mono text-xs text-muted-foreground" dateTime={e.at}>{clock(e.at)}</time></TooltipTrigger>
                  <TooltipContent>{new Date(e.at).toLocaleString()}</TooltipContent>
                </Tooltip>
                <said.icon className={cn('mt-0.5 size-4 shrink-0', toneText[said.tone])} />
                <span className="min-w-0 flex-1 text-pretty">{said.text}</span>
                <span className="tabular shrink-0 font-mono text-[0.6875rem] text-muted-foreground/70">#{e.seq}</span>
              </li>
            ))}
          </ul>
        )}
      </div>
    </div>
  );
}

function Goals({ project, group }: { project: Project; group: Group }) {
  const answer = useAnswer();
  const asks = project.pending.filter((r) => r.ask === 'judge' && r.group === group.id);
  return (
    <Card className="gap-3 py-4">
      <CardHeader className="px-4"><CardTitle className="text-sm">Goals</CardTitle></CardHeader>
      <CardContent className="space-y-3 px-4">
        {group.goals.length === 0 && <p className="text-sm text-muted-foreground">No goals were written for this run.</p>}
        {group.goals.map((g) => {
          const ask = asks.find((r) => r.id.includes(`-${g.id}-`));
          return (
            <div key={g.id} className="space-y-2">
              <div className="flex gap-2.5">
                <Target className="mt-0.5 size-4 shrink-0 text-muted-foreground" />
                <div className="min-w-0 space-y-1">
                  <p className="text-sm text-pretty">{g.statement}</p>
                  {g.check !== null ? (
                    <p className="flex items-center gap-1.5 text-xs text-muted-foreground"><Terminal className="size-3" /> Checked by <Mono className="text-xs">{g.check}</Mono></p>
                  ) : (
                    <p className="flex items-center gap-1.5 text-xs text-muted-foreground"><Scale className="size-3" /> You judge it</p>
                  )}
                </div>
              </div>
              {ask !== undefined && (
                <div className="ml-6.5 space-y-2 rounded-md border border-warning/30 bg-warning/8 p-3">
                  <p className="text-xs font-medium text-warning-fg">Was this goal met?</p>
                  <p className="text-xs whitespace-pre-line text-muted-foreground">{ask.view.split('\n').slice(2).join('\n')}</p>
                  <div className="flex gap-2">
                    <Button size="sm" className="h-7" disabled={answer.isPending} onClick={() => answer.mutate({ project: project.project.id, request: ask.id, decision: 'approve' })}>Met</Button>
                    <Button size="sm" variant="outline" className="h-7" disabled={answer.isPending} onClick={() => answer.mutate({ project: project.project.id, request: ask.id, decision: 'deny' })}>Not met</Button>
                  </div>
                  {answer.isError && <p className="text-xs text-danger-fg">{answer.error.message}</p>}
                </div>
              )}
            </div>
          );
        })}
      </CardContent>
    </Card>
  );
}

function Summary({ project, group }: { project: Project; group: Group }) {
  const now = useNow();
  const attempts = group.tasks.flatMap((t) => t.attempts);
  const failed = attempts.filter((a) => a.outcome !== null && a.outcome !== 'succeeded').length;
  const end = group.ended !== null ? ts(group.ended.at) : now;
  return (
    <Card className="gap-3 py-4">
      <CardHeader className="px-4"><CardTitle className="text-sm">Details</CardTitle></CardHeader>
      <CardContent className="space-y-4 px-4">
        <div className="space-y-1.5">
          <div className="flex items-baseline justify-between text-sm">
            <span className="text-muted-foreground">Spend</span>
            <span className="tabular"><span className="font-medium">{money(group.spent, group.currency)}</span>{group.budget !== null && <span className="text-muted-foreground"> of {money(group.budget, group.currency)}</span>}</span>
          </div>
          {group.budget !== null && <Meter value={Number(group.spent)} max={Number(group.budget)} label="Budget spent" />}
        </div>
        <Facts
          items={[
            ['Started', <When key="s" at={group.startedAt} />],
            [group.ended !== null ? 'Ran for' : 'Running for', <span key="d" className="tabular">{Number.isFinite(ts(group.startedAt)) ? duration(end - ts(group.startedAt)) : '—'}</span>],
            ...(group.deadline !== null && group.ended === null ? [['Deadline', <When key="dl" at={group.deadline} />] as const] : []),
            ['Attempts', <span key="a" className="tabular">{attempts.length}{failed > 0 && <span className="text-muted-foreground"> · {failed} failed</span>}</span>],
            ['Agent', <span key="ag">{project.project.agent === null ? 'None named' : <>{project.project.agent.name} <span className="text-muted-foreground">· {project.project.agent.model}</span></>}</span>],
            ['Project', <a key="p" href={href('projects', project.project.name)} className="inline-flex items-center gap-1.5 hover:underline"><ProjectMark name={project.project.name} className="size-4 text-[0.5rem]" />{project.project.name}</a>],
            ['Kind', group.completion === 'standing' ? 'Standing, renewed by lease' : 'Ends when its goals are met'],
          ]}
        />
      </CardContent>
    </Card>
  );
}

function Actions({ project, group }: { project: Project; group: Group }) {
  const stop = useStop();
  const start = useStart();
  const [copied, setCopied] = useState(false);
  return (
    <div className="flex items-center gap-2">
      <Tooltip>
        <TooltipTrigger asChild>
          <Button variant="ghost" size="icon" className="size-8" aria-label="Copy link to this run" onClick={() => { void navigator.clipboard.writeText(location.href).then(() => { setCopied(true); setTimeout(() => setCopied(false), 1500); }); }}>
            <Copy />
          </Button>
        </TooltipTrigger>
        <TooltipContent>{copied ? 'Copied' : 'Copy link'}</TooltipContent>
      </Tooltip>
      {!isLive(group) && (
        <Button variant="outline" size="sm" disabled={start.isPending} onClick={() => start.mutate({ project: project.project.id, group: group.purpose }, { onSuccess: (r) => navigate('runs', project.project.name, r.group) })}>
          <RotateCcw /> Run again
        </Button>
      )}
      {isLive(group) && (
        <AlertDialog>
          <AlertDialogTrigger asChild>
            <Button variant="outline" size="sm" className="text-danger-fg hover:text-danger-fg"><Square className="fill-current" /> Stop run</Button>
          </AlertDialogTrigger>
          <AlertDialogContent>
            <AlertDialogHeader>
              <AlertDialogTitle>Stop {group.id}?</AlertDialogTitle>
              <AlertDialogDescription>Its attempts stop at once and the run ends. What it already changed stays as it is.</AlertDialogDescription>
            </AlertDialogHeader>
            <AlertDialogFooter>
              <AlertDialogCancel>Keep running</AlertDialogCancel>
              <AlertDialogAction className="bg-destructive text-white hover:bg-destructive/90" onClick={() => stop.mutate({ project: project.project.id, group: group.id })}>Stop run</AlertDialogAction>
            </AlertDialogFooter>
          </AlertDialogContent>
        </AlertDialog>
      )}
    </div>
  );
}

export function RunView({ project: name, group: id }: { project: string; group: string }) {
  const { data, isPending } = useConsole();
  const [file, setFile] = useState<OpenFile | null>(null);
  const run = findRun(data, name, id);
  if (isPending) return <div className="mx-auto w-full max-w-[1240px] space-y-4 px-6 py-6"><Skeleton className="h-16" /><Skeleton className="h-96" /></div>;
  if (run === undefined) {
    return (
      <div className="mx-auto w-full max-w-[1240px] px-6 py-16">
        <Empty>
          <EmptyHeader>
            <EmptyTitle>This run is not here</EmptyTitle>
            <EmptyDescription>It may belong to a project this Sentinel no longer serves.</EmptyDescription>
          </EmptyHeader>
          <Button variant="outline" size="sm" asChild><a href={href('runs')}>All runs</a></Button>
        </Empty>
      </div>
    );
  }
  const { project, group } = run;
  const status = groupStatus(group);
  const asks = project.pending.filter((r) => r.group === group.id && r.ask !== 'judge');
  const why = group.tasks.flatMap((t) => t.attempts).filter((a) => a.why !== null).at(-1)?.why ?? null;
  const files = new Set(group.tasks.flatMap((t) => t.attempts.flatMap((a) => a.changes.filter((c) => c.change !== 'unexamined').map((c) => c.path)))).size;
  const entries = project.record.filter((e) => humanize(e).group === group.id).length;
  return (
    <div className="mx-auto w-full max-w-[1240px] space-y-6 px-6 py-6">
      <div className="flex flex-wrap items-start justify-between gap-4">
        <div className="min-w-0 space-y-2">
          <div className="flex items-center gap-2.5">
            <StatusBadge status={status} />
            <Mono className="text-xs text-muted-foreground">{group.id}</Mono>
          </div>
          <h1 className="max-w-[60ch] text-xl font-semibold tracking-[-0.015em] text-balance">{group.purpose}</h1>
          <div className="flex flex-wrap items-center gap-x-2 gap-y-1 text-sm text-muted-foreground">
            <span className="inline-flex items-center gap-1.5"><ProjectMark name={project.project.name} className="size-4 text-[0.5rem]" />{project.project.name}</span>
            {project.project.agent !== null && <><span aria-hidden>·</span><span>{project.project.agent.name}</span></>}
            <span aria-hidden>·</span>
            <When at={group.startedAt} prefix="Started " />
          </div>
        </div>
        <Actions project={project} group={group} />
      </div>

      {asks.length > 0 && (
        <Alert className="border-warning/35 bg-warning/8 [&>svg]:text-warning-fg">
          <CircleAlert />
          <AlertTitle>This run is waiting for your decision</AlertTitle>
          <AlertDescription className="flex flex-wrap items-center justify-between gap-3">
            <span>{firstLine(asks[0]?.view ?? '')}</span>
            <Button size="sm" asChild><a href={href('inbox', project.project.name, asks[0]?.id ?? '')}>Review</a></Button>
          </AlertDescription>
        </Alert>
      )}
      {group.ended !== null && group.ended.how !== 'succeeded' && (
        <Alert variant={group.ended.how === 'failed' ? 'destructive' : 'default'}>
          <OctagonX />
          <AlertTitle>{endingText(group.ended.reason)}.</AlertTitle>
          <AlertDescription>
            {why !== null ? <span><span className="font-medium">Its agent never started:</span> {why}</span> : <span>Ended <When at={group.ended.at} />.</span>}
          </AlertDescription>
        </Alert>
      )}
      {group.ended?.how === 'succeeded' && (
        <Alert className="border-success/30 bg-success/8 [&>svg]:text-success-fg">
          <Flag />
          <AlertTitle>{endingText(group.ended.reason)}.</AlertTitle>
          <AlertDescription>Finished <When at={group.ended.at} />.</AlertDescription>
        </Alert>
      )}

      <div className="grid gap-6 lg:grid-cols-[minmax(0,1fr)_320px]">
        <Tabs defaultValue="plan" className="min-w-0 gap-4">
          <TabsList>
            <TabsTrigger value="plan">Plan</TabsTrigger>
            <TabsTrigger value="changes">Changes{files > 0 && <span className="tabular ml-1 text-muted-foreground">{files}</span>}</TabsTrigger>
            <TabsTrigger value="activity">Activity{entries > 0 && <span className="tabular ml-1 text-muted-foreground">{entries}</span>}</TabsTrigger>
          </TabsList>
          <TabsContent value="plan" className="space-y-4">
            <Card className="gap-3 py-4">
              <CardHeader className="px-5"><CardTitle className="text-sm">Timeline</CardTitle></CardHeader>
              <CardContent className="px-5">{group.tasks.some((t) => t.attempts.length > 0) ? <RunTimeline group={group} /> : <p className="text-sm text-muted-foreground">Nothing has run yet.</p>}</CardContent>
            </Card>
            <Card className="py-5">
              <CardContent className="px-5">
                <ol>
                  {group.tasks.filter((t) => !t.id.startsWith('check-')).map((t, i, all) => <Step key={t.id} project={project} t={t} last={i === all.length - 1} onOpen={setFile} />)}
                </ol>
              </CardContent>
            </Card>
          </TabsContent>
          <TabsContent value="changes"><ChangesTab project={project} group={group} /></TabsContent>
          <TabsContent value="activity"><ActivityTab project={project} group={group} /></TabsContent>
        </Tabs>
        <div className="space-y-4">
          <Summary project={project} group={group} />
          <Goals project={project} group={group} />
        </div>
      </div>
      <FileDiffSheet file={file} onClose={() => setFile(null)} />
    </div>
  );
}
