import { Plus, ScrollText } from 'lucide-react';
import { ActivityFeed } from '@/components/activity-feed';
import { DecisionList } from '@/components/decision-list';
import { PageHeader, Section } from '@/components/primitives';
import { RunsTable } from '@/components/runs-table';
import { Button } from '@/components/ui/button';
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card';
import { Skeleton } from '@/components/ui/skeleton';
import { allDecisions, allRuns, useConsole } from '@/lib/data';
import { ago, money, plural } from '@/lib/format';
import { href } from '@/lib/router';
import { isLive } from '@/lib/status';
import type { ConsoleData } from '@/lib/types';
import { cn } from '@/lib/utils';

function Spark({ values, className }: { values: readonly number[]; className?: string }) {
  const max = Math.max(1, ...values);
  return (
    <svg viewBox={`0 0 ${String(values.length * 4)} 24`} preserveAspectRatio="none" className={cn('h-6 w-full', className)} aria-hidden>
      {values.map((v, i) => {
        const h = Math.max(1, (v / max) * 24);
        return <rect key={i} x={i * 4} y={24 - h} width={3} height={h} rx={0.75} className={i === values.length - 1 ? 'fill-foreground/70' : 'fill-foreground/20'} />;
      })}
    </svg>
  );
}

function Stat({ label, value, sub, children }: { label: string; value: string; sub: string; children?: React.ReactNode }) {
  return (
    <div className="flex min-w-0 flex-col gap-1 px-5 py-4">
      <span className="text-xs font-medium text-muted-foreground">{label}</span>
      <div className="flex items-end justify-between gap-3">
        <span className="tabular text-2xl font-semibold tracking-tight">{value}</span>
        {children !== undefined && <div className="w-24 pb-1">{children}</div>}
      </div>
      <span className="truncate text-xs text-muted-foreground">{sub}</span>
    </div>
  );
}

function Stats({ data }: { data: ConsoleData }) {
  const runs = allRuns(data);
  const live = runs.filter((r) => isLive(r.group));
  const decisions = allDecisions(data);
  const finished = runs.filter((r) => r.group.ended !== null).slice(0, 30);
  const won = finished.filter((r) => r.group.ended?.how === 'succeeded').length;
  const spent = data.projects.reduce((t, p) => t + p.day.spent.filter((x) => x.currency === 'USD').reduce((u, x) => u + Number(x.amount), 0), 0);
  const calls = Array.from({ length: 24 }, (_, i) => data.projects.reduce((t, p) => t + (p.day.calls[i] ?? 0), 0));
  const totalCalls = calls.reduce((a, b) => a + b, 0);
  return (
    <Card className="grid grid-cols-2 gap-0 divide-border py-0 lg:grid-cols-4 lg:divide-x [&>*:nth-child(-n+2)]:max-lg:border-b [&>*:nth-child(odd)]:max-lg:border-r">
      <Stat label="Running now" value={String(live.length)} sub={live.length === 0 ? 'Nothing is running' : `${plural(live.filter((r) => r.group.state === 'needs_you').length, 'run')} waiting on you`} />
      <Stat label="Decisions waiting" value={String(decisions.length)} sub={decisions[0] !== undefined ? `Oldest asked ${ago(decisions[0].request.requestedAt)}` : 'Nothing needs you'} />
      <Stat label="Spend, last 24 hours" value={money(spent)} sub={plural(totalCalls, 'model call')}>
        <Spark values={calls} />
      </Stat>
      <Stat label="Success rate" value={finished.length === 0 ? '—' : `${String(Math.round((won / finished.length) * 100))}%`} sub={finished.length === 0 ? 'No finished runs yet' : `${String(won)} of ${plural(finished.length, 'finished run')}`} />
    </Card>
  );
}

export function HomeView() {
  const { data } = useConsole();
  const decisions = allDecisions(data);
  const runs = allRuns(data);
  const shown = [...runs.filter((r) => isLive(r.group)), ...runs.filter((r) => !isLive(r.group))].slice(0, 8);
  return (
    <div className="mx-auto w-full max-w-[1240px] space-y-6 px-6 py-6">
      <PageHeader
        title="Overview"
        description={data === undefined ? 'Connecting to the Sentinel…' : `What the agents on ${data.machine.node} are doing, and what needs you.`}
        actions={
          <>
            <Button variant="outline" size="sm" asChild>
              <a href={href('audit')}><ScrollText /> Audit log</a>
            </Button>
            <Button size="sm" asChild>
              <a href={href('new')}><Plus /> New run</a>
            </Button>
          </>
        }
      />
      {data === undefined ? <Skeleton className="h-[106px] rounded-xl" /> : <Stats data={data} />}
      <div className="grid gap-6 lg:grid-cols-[minmax(0,1fr)_360px]">
        <div className="min-w-0 space-y-6">
          {decisions.length > 0 && (
            <Section title="Needs your decision" action={<a href={href('inbox')} className="text-xs text-muted-foreground hover:text-foreground">Open inbox</a>}>
              <DecisionList decisions={decisions.slice(0, 4)} />
            </Section>
          )}
          <Section title="Runs" action={<a href={href('runs')} className="text-xs text-muted-foreground hover:text-foreground">View all</a>}>
            {data === undefined ? <Skeleton className="h-64 rounded-lg" /> : shown.length > 0 ? <RunsTable runs={shown} /> : (
              <div className="rounded-lg border border-dashed px-6 py-12 text-center">
                <p className="text-sm font-medium">No runs yet</p>
                <p className="mt-1 text-sm text-muted-foreground">Start one: describe a goal and the agent plans and does the work.</p>
                <Button size="sm" className="mt-4" asChild><a href={href('new')}><Plus /> New run</a></Button>
              </div>
            )}
          </Section>
        </div>
        <Card className="h-fit gap-4 py-5">
          <CardHeader className="px-5">
            <CardTitle className="text-sm">Activity</CardTitle>
          </CardHeader>
          <CardContent className="px-5">
            {data === undefined ? <Skeleton className="h-80" /> : <ActivityFeed projects={data.projects} limit={10} />}
          </CardContent>
        </Card>
      </div>
    </div>
  );
}
