import { useEffect, useState } from 'react';
import { BadgeCheck, Fingerprint, Package, ShieldAlert, ShieldCheck, Wrench } from 'lucide-react';
import { useMutation } from '@tanstack/react-query';
import { ProjectMark } from '@/components/brand';
import { Mono, PageHeader } from '@/components/primitives';
import { toast } from '@/components/toaster';
import { Alert, AlertDescription, AlertTitle } from '@/components/ui/alert';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select';
import { Skeleton } from '@/components/ui/skeleton';
import { passkey, post, type Challenge } from '@/lib/api';
import { useConsole } from '@/lib/data';

type Prep = {
  readonly name: string; readonly revision: number; readonly next: string;
  readonly releases: readonly { readonly version: string; readonly revision: number; readonly by: string; readonly path: string }[];
  readonly manifests: readonly { readonly kind: string; readonly name: string; readonly version: number }[];
  readonly personal: readonly { readonly kind: string; readonly where: string; readonly sample: string }[];
};

/** Sharing a project's library: what it holds, any personal details in it, then the exact release text, endorsed with a passkey. */
export function LibraryView() {
  const { data, isPending } = useConsole();
  const [name, setName] = useState<string | undefined>(undefined);
  const p = data?.projects.find((x) => x.project.name === name) ?? data?.projects[0];
  const prep = useMutation({ mutationFn: (project: string) => post<Prep>('/library', { project, op: 'prep' }) });
  const review = useMutation({ mutationFn: (a: { project: string; version: string }) => post<Challenge & { text: string }>('/library', { project: a.project, op: 'challenge', version: a.version }) });
  const publish = useMutation({
    mutationFn: async (a: { project: string; version: string; c: Challenge }) => post<{ path: string }>('/library', { project: a.project, op: 'publish', version: a.version, ...(await passkey(a.c)) }),
  });
  const [version, setVersion] = useState('');
  const id = p?.project.id;
  const { mutate: load } = prep;
  useEffect(() => {
    if (id !== undefined) load(id, { onSuccess: (r) => setVersion(r.next) });
  }, [id, load]);
  if (isPending) return <div className="mx-auto w-full max-w-4xl px-6 py-6"><Skeleton className="h-96" /></div>;
  const lib = prep.data;
  return (
    <div className="mx-auto w-full max-w-4xl space-y-6 px-6 py-6">
      <PageHeader
        title="Library"
        description="A project’s tools and guardrails as one signed file others install with aas install. Read what it holds, then endorse a release with your passkey."
        actions={p !== undefined && (
          <Select value={p.project.name} onValueChange={(v) => { setName(v); review.reset(); publish.reset(); }}>
            <SelectTrigger size="sm" className="h-8 w-52 bg-card" aria-label="Project"><SelectValue /></SelectTrigger>
            <SelectContent>{(data?.projects ?? []).map((x) => <SelectItem key={x.project.id} value={x.project.name}><ProjectMark name={x.project.name} className="size-4 text-[0.5rem]" /> {x.project.name}</SelectItem>)}</SelectContent>
          </Select>
        )}
      />
      {p === undefined ? <p className="text-sm text-muted-foreground">No projects yet.</p> : prep.isPending || lib === undefined ? (
        prep.isError ? <Alert variant="destructive"><AlertTitle>This library cannot be shared yet</AlertTitle><AlertDescription>{prep.error.message}</AlertDescription></Alert> : <Skeleton className="h-64" />
      ) : (
        <>
          <Card>
            <CardHeader>
              <CardTitle className="flex items-center gap-2 text-sm"><Package className="size-4 text-muted-foreground" /> {lib.name} <span className="font-normal text-muted-foreground">· revision {lib.revision}</span></CardTitle>
              <CardDescription>What it holds</CardDescription>
            </CardHeader>
            <CardContent className="space-y-4">
              {lib.manifests.length === 0 ? <p className="text-sm text-muted-foreground">Nothing in it yet. The tools and guardrails the project uses appear here.</p> : (
                <ul className="divide-y rounded-md border">
                  {lib.manifests.map((m) => (
                    <li key={`${m.kind}/${m.name}`} className="flex items-center gap-3 px-3 py-2.5 text-sm">
                      {m.kind === 'guardrail' ? <ShieldCheck className="size-4 text-muted-foreground" /> : <Wrench className="size-4 text-muted-foreground" />}
                      <Mono className="flex-1">{m.name}</Mono>
                      <Badge variant="secondary" className="font-normal capitalize">{m.kind}</Badge>
                      <span className="tabular text-xs text-muted-foreground">v{m.version}</span>
                    </li>
                  ))}
                </ul>
              )}
              {lib.personal.length === 0 ? (
                <p className="flex items-center gap-2 text-sm text-success-fg"><ShieldCheck className="size-4" /> No personal details found in it.</p>
              ) : (
                <Alert className="border-warning/35 bg-warning/8 [&>svg]:text-warning-fg">
                  <ShieldAlert />
                  <AlertTitle>{lib.personal.length} personal {lib.personal.length === 1 ? 'detail' : 'details'} found. Everyone you share it with will see them.</AlertTitle>
                  <AlertDescription>
                    <ul className="mt-2 space-y-1">{lib.personal.map((f, i) => <li key={i}><span className="font-medium">{f.kind}</span> in {f.where}: <Mono className="text-xs">{f.sample}</Mono></li>)}</ul>
                  </AlertDescription>
                </Alert>
              )}
            </CardContent>
          </Card>
          <Card>
            <CardHeader>
              <CardTitle className="text-sm">Release</CardTitle>
              <CardDescription>Review the exact text your passkey signs, then endorse it.</CardDescription>
            </CardHeader>
            <CardContent className="space-y-4">
              <div className="flex items-end gap-3">
                <div className="space-y-1.5">
                  <Label htmlFor="version" className="text-xs">Version</Label>
                  <Input id="version" value={version} onChange={(e) => { setVersion(e.target.value); review.reset(); }} className="h-9 w-40 font-mono" spellCheck={false} />
                </div>
                {review.data === undefined && <Button variant="outline" disabled={review.isPending || version.trim() === ''} onClick={() => review.mutate({ project: p.project.id, version: version.trim() })}>Review the release</Button>}
              </div>
              {review.isError && <p className="text-sm text-danger-fg">{review.error.message}</p>}
              {review.data !== undefined && (
                <div className="space-y-3">
                  <div className="overflow-hidden rounded-md border">
                    <div className="flex items-center gap-2 border-b bg-muted/50 px-3 py-2 text-xs text-muted-foreground"><Fingerprint className="size-3.5" /> What your passkey signs for {lib.name} {version}</div>
                    <pre className="max-h-96 overflow-auto bg-card p-3 font-mono text-xs leading-5">{JSON.stringify(JSON.parse(review.data.text), null, 2)}</pre>
                  </div>
                  <Button disabled={publish.isPending} onClick={() => publish.mutate({ project: p.project.id, version: version.trim(), c: review.data }, {
                    onSuccess: () => { toast(`Released ${version}`, { tone: 'success', description: 'Endorsed with your passkey.' }); review.reset(); load(p.project.id); },
                    onError: (e) => toast('Not endorsed', { tone: 'error', description: e instanceof DOMException ? 'The passkey was not used.' : e.message }),
                  })}>
                    <Fingerprint /> {publish.isPending ? 'Waiting for your passkey…' : 'Endorse with your passkey'}
                  </Button>
                </div>
              )}
            </CardContent>
          </Card>
          {lib.releases.length > 0 && (
            <Card>
              <CardHeader><CardTitle className="text-sm">Releases</CardTitle></CardHeader>
              <CardContent>
                <ul className="divide-y rounded-md border">
                  {lib.releases.map((r) => (
                    <li key={r.version} className="flex items-center gap-3 px-3 py-2.5 text-sm">
                      <BadgeCheck className="size-4 text-success-fg" />
                      <Mono className="w-28">{r.version}</Mono>
                      <span className="text-muted-foreground">revision {r.revision}</span>
                      <Mono className="ml-auto truncate text-xs text-muted-foreground">{r.path}</Mono>
                    </li>
                  ))}
                </ul>
              </CardContent>
            </Card>
          )}
        </>
      )}
    </div>
  );
}
