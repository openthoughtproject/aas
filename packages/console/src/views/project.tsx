import { Bot, FolderLock, FolderOpen, Globe, Plus, Tag } from 'lucide-react';
import { ProjectMark } from '@/components/brand';
import { Mono, PageHeader, When } from '@/components/primitives';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card';
import { Empty, EmptyDescription, EmptyHeader, EmptyTitle } from '@/components/ui/empty';
import { Skeleton } from '@/components/ui/skeleton';
import { Tabs, TabsContent, TabsList, TabsTrigger } from '@/components/ui/tabs';
import { useConsole } from '@/lib/data';
import { money } from '@/lib/format';
import { href } from '@/lib/router';
import type { Json } from '@/lib/types';
import { RunsList } from './runs';

const hosts = (n: Json | undefined): string[] =>
  n !== null && typeof n === 'object' && !Array.isArray(n) && Array.isArray((n as Record<string, Json>).hosts) ? ((n as Record<string, Json>).hosts as Json[]).filter((h): h is string => typeof h === 'string') : [];

const AUTONOMY: Record<string, string> = { observe: 'Observe: you approve each action', supervised: 'Supervised: runs within its permissions', autonomous: 'Autonomous: the Sentinel approves within policy' };

function PathList({ icon: Icon, title, paths, empty }: { icon: typeof FolderOpen; title: string; paths: readonly string[]; empty: string }) {
  return (
    <div className="space-y-2">
      <p className="flex items-center gap-2 text-sm font-medium"><Icon className="size-4 text-muted-foreground" />{title}</p>
      {paths.length === 0 ? <p className="text-sm text-muted-foreground">{empty}</p> : (
        <ul className="space-y-1">{paths.map((p) => <li key={p}><Mono className="text-xs break-all">{p}</Mono></li>)}</ul>
      )}
    </div>
  );
}

export function ProjectView({ name }: { name: string }) {
  const { data, isPending } = useConsole();
  const p = data?.projects.find((x) => x.project.name === name);
  if (isPending) return <div className="mx-auto w-full max-w-[1240px] px-6 py-6"><Skeleton className="h-96" /></div>;
  if (p === undefined) {
    return (
      <div className="px-6 py-16"><Empty><EmptyHeader><EmptyTitle>No project called {name}</EmptyTitle><EmptyDescription>It may have been removed from this Sentinel.</EmptyDescription></EmptyHeader></Empty></div>
    );
  }
  const g = p.project.grant;
  return (
    <div className="mx-auto w-full max-w-[1240px] space-y-6 px-6 py-6">
      <PageHeader
        title={<span className="flex items-center gap-3"><ProjectMark name={p.project.name} className="size-8 rounded-md text-xs" />{p.project.name}</span>}
        description={AUTONOMY[p.project.autonomy] ?? p.project.autonomy}
        actions={<Button size="sm" asChild><a href={href('new', p.project.name)}><Plus /> New run</a></Button>}
      />
      <Tabs defaultValue="runs" className="gap-4">
        <TabsList>
          <TabsTrigger value="runs">Runs</TabsTrigger>
          <TabsTrigger value="access">Permissions</TabsTrigger>
          <TabsTrigger value="models">Agent and models</TabsTrigger>
        </TabsList>
        <TabsContent value="runs"><RunsList only={p.project.name} /></TabsContent>
        <TabsContent value="access">
          <Card className="max-w-3xl">
            <CardHeader>
              <CardTitle className="text-sm">What this project’s agents may do</CardTitle>
              <CardDescription>Granted with your passkey. The sandbox enforces it on every attempt; changing it asks again.</CardDescription>
            </CardHeader>
            <CardContent className="grid gap-6 sm:grid-cols-3">
              {g === null ? <p className="text-sm text-muted-foreground sm:col-span-3">No permissions yet: the first run asks for them.</p> : (
                <>
                  <PathList icon={FolderOpen} title="Read" paths={g.read} empty="Nothing" />
                  <PathList icon={FolderLock} title="Write" paths={g.write} empty="Nothing" />
                  <PathList icon={Globe} title="Network" paths={hosts(g.network)} empty="No network" />
                </>
              )}
            </CardContent>
          </Card>
        </TabsContent>
        <TabsContent value="models" className="grid max-w-3xl gap-4">
          <Card>
            <CardHeader><CardTitle className="flex items-center gap-2 text-sm"><Bot className="size-4 text-muted-foreground" /> Agent</CardTitle></CardHeader>
            <CardContent className="text-sm">{p.project.agent === null ? <span className="text-muted-foreground">None named in aas.yaml.</span> : <span>{p.project.agent.name} <span className="text-muted-foreground">with</span> <Mono>{p.project.agent.model}</Mono></span>}</CardContent>
          </Card>
          <Card>
            <CardHeader>
              <CardTitle className="flex items-center gap-2 text-sm"><Tag className="size-4 text-muted-foreground" /> Approved prices</CardTitle>
              <CardDescription>Spend on a model is counted at the price you approved; a model without one is not used.</CardDescription>
            </CardHeader>
            <CardContent>
              {p.prices.length === 0 ? <p className="text-sm text-muted-foreground">None yet.</p> : (
                <ul className="divide-y rounded-md border">
                  {p.prices.map((x) => (
                    <li key={x.model} className="flex flex-wrap items-center gap-x-4 gap-y-1 px-3 py-2.5 text-sm">
                      <Mono className="flex-1">{x.model}</Mono>
                      <span className="tabular text-muted-foreground">{money(x.input, x.currency)} in · {money(x.output, x.currency)} out <span className="text-xs">per million tokens</span></span>
                      <Badge variant="secondary" className="font-normal"><When at={x.at} prefix="Approved " /></Badge>
                    </li>
                  ))}
                </ul>
              )}
            </CardContent>
          </Card>
        </TabsContent>
      </Tabs>
    </div>
  );
}
