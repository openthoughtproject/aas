import { Bot, Brain, Cpu, KeyRound, Shield, TerminalSquare } from 'lucide-react';
import { Mono, PageHeader } from '@/components/primitives';
import { StatusBadge } from '@/components/status';
import { Badge } from '@/components/ui/badge';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card';
import { Skeleton } from '@/components/ui/skeleton';
import { useConsole } from '@/lib/data';
import type { ReactNode } from 'react';

function Row({ icon: Icon, title, detail, children }: { icon: typeof Cpu; title: string; detail: ReactNode; children?: ReactNode }) {
  return (
    <div className="flex items-start gap-4 px-5 py-4">
      <span className="mt-0.5 inline-flex size-8 shrink-0 items-center justify-center rounded-md border bg-muted/40 text-muted-foreground"><Icon className="size-4" /></span>
      <div className="min-w-0 flex-1 space-y-0.5">
        <p className="text-sm font-medium">{title}</p>
        <div className="text-sm text-pretty text-muted-foreground">{detail}</div>
      </div>
      {children !== undefined && <div className="shrink-0">{children}</div>}
    </div>
  );
}

/** This machine: the Sentinel, how work is isolated, Laya, the agents set up, and the passkeys that may decide. */
export function MachineView() {
  const { data, isPending } = useConsole();
  if (isPending || data === undefined) return <div className="mx-auto w-full max-w-4xl px-6 py-6"><Skeleton className="h-96" /></div>;
  const m = data.machine;
  const standard = m.isolation === 'standard';
  return (
    <div className="mx-auto w-full max-w-4xl space-y-6 px-6 py-6">
      <PageHeader title="Machine and settings" description={<>The Sentinel on <Mono>{m.node}</Mono> and what it serves.</>} />
      <Card className="gap-0 divide-y py-0">
        <Row icon={Cpu} title="Sentinel" detail={<>Serving {data.projects.length} {data.projects.length === 1 ? 'project' : 'projects'} as node <Mono className="text-xs">{m.node}</Mono>.</>}>
          <StatusBadge status={{ key: 'up', label: 'Running', tone: 'success' }} />
        </Row>
        <Row icon={Shield} title={standard ? 'Standard isolation' : 'Basic isolation'} detail={standard ? 'The Sentinel runs in its own account, so agents and your account cannot change its records or keys.' : 'The Sentinel runs in your account. Install in Standard mode for a separate account and autonomous work.'}>
          <Badge variant={standard ? 'secondary' : 'outline'} className="font-normal">{standard ? 'Standard' : 'Basic'}</Badge>
        </Row>
        <Row icon={Brain} title="Laya" detail={m.engine === null ? 'Off: every second opinion on goals goes to you.' : <>Gives a second opinion when you judge a goal. Model <Mono className="text-xs">{m.engine}</Mono>, offline on this machine.</>}>
          <StatusBadge status={m.engine === null ? { key: 'off', label: 'Off', tone: 'neutral' } : { key: 'on', label: 'On', tone: 'success' }} />
        </Row>
      </Card>
      <Card>
        <CardHeader>
          <CardTitle className="flex items-center gap-2 text-sm"><Bot className="size-4 text-muted-foreground" /> Agents</CardTitle>
          <CardDescription>Connected in setup. Their keys are kept by the Sentinel and never shown again.</CardDescription>
        </CardHeader>
        <CardContent className="space-y-3">
          {m.agents.length === 0 ? (
            <div className="flex items-center gap-3 rounded-md border border-dashed p-4 text-sm">
              <TerminalSquare className="size-4 text-muted-foreground" />
              <span className="text-muted-foreground">No agent is connected yet. <a className="text-foreground underline underline-offset-2" href="#/setup">Connect one in setup</a>.</span>
            </div>
          ) : (
            <ul className="divide-y rounded-md border">
              {m.agents.map((a) => (
                <li key={a.name} className="flex items-center gap-3 px-3 py-2.5 text-sm">
                  <span className="font-medium">{a.name}</span>
                  {a.model !== null && <Mono className="text-xs text-muted-foreground">{a.model}</Mono>}
                  <StatusBadge className="ml-auto" status={{ key: 'ready', label: 'Ready', tone: 'success' }} />
                </li>
              ))}
            </ul>
          )}
        </CardContent>
      </Card>
      <Card>
        <CardHeader>
          <CardTitle className="flex items-center gap-2 text-sm"><KeyRound className="size-4 text-muted-foreground" /> Passkeys</CardTitle>
          <CardDescription>Passkeys decide authority: permissions, prices, libraries, going over a budget. Starting and judging work needs only you, here.</CardDescription>
        </CardHeader>
        <CardContent className="text-sm">
          {m.passkeys} {m.passkeys === 1 ? 'passkey' : 'passkeys'} may decide for this machine. Add or remove one with <Mono className="text-xs">aas register</Mono> and <Mono className="text-xs">aas revoke-passkey</Mono>.
        </CardContent>
      </Card>
    </div>
  );
}
