import { useEffect, useState, useSyncExternalStore } from 'react';
import { TerminalSquare } from 'lucide-react';
import { AppHeader, type Crumb } from '@/components/app-header';
import { AppSidebar } from '@/components/app-sidebar';
import { CommandMenu } from '@/components/command-menu';
import { Toaster } from '@/components/toaster';
import { SidebarInset, SidebarProvider } from '@/components/ui/sidebar';
import { onSignedOut, signedOut } from '@/lib/api';
import { allDecisions, findRun, useConsole } from '@/lib/data';
import { href, navigate, useRoute } from '@/lib/router';
import { HomeView } from '@/views/home';
import { InboxView } from '@/views/inbox';
import { RunView } from '@/views/run';
import { RunsView } from '@/views/runs';
import { NewRunView } from '@/views/new-run';
import { AuditView } from '@/views/audit';
import { LibraryView } from '@/views/library';
import { MachineView } from '@/views/machine';
import { ProjectView } from '@/views/project';
import { SetupView } from '@/views/setup';

const useSignedOut = (): boolean => useSyncExternalStore(onSignedOut, () => signedOut);

/** Keys: ⌘K or / to search, C for a new run, then G and a letter to go somewhere. Never while typing. */
function useShortcuts(openSearch: () => void): void {
  useEffect(() => {
    let g = 0;
    const onKey = (e: KeyboardEvent): void => {
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'k') {
        e.preventDefault();
        openSearch();
        return;
      }
      const t = e.target as HTMLElement | null;
      if (e.metaKey || e.ctrlKey || e.altKey || (t !== null && (t.isContentEditable || /^(INPUT|TEXTAREA|SELECT)$/.test(t.tagName)))) return;
      if (document.querySelector('[role="dialog"]') !== null) return;
      const k = e.key.toLowerCase();
      if (Date.now() - g < 1200) {
        g = 0;
        const to: Record<string, string[]> = { h: [], i: ['inbox'], r: ['runs'], a: ['audit'], m: ['machine'], l: ['library'] };
        const dest = to[k];
        if (dest !== undefined) {
          e.preventDefault();
          navigate(...dest);
        }
        return;
      }
      if (k === 'g') g = Date.now();
      else if (k === 'c') {
        e.preventDefault();
        navigate('new');
      } else if (k === '/') {
        e.preventDefault();
        openSearch();
      }
    };
    window.addEventListener('keydown', onKey);
    return () => {
      window.removeEventListener('keydown', onKey);
    };
  }, [openSearch]);
}

function SignedOut() {
  return (
    <div className="flex min-h-svh items-center justify-center bg-background p-6">
      <div className="w-full max-w-sm space-y-4 text-center">
        <span className="mx-auto inline-flex size-10 items-center justify-center rounded-lg border bg-card text-muted-foreground">
          <TerminalSquare className="size-5" />
        </span>
        <div className="space-y-1.5">
          <h1 className="text-lg font-semibold tracking-tight">Open the console from your terminal</h1>
          <p className="text-sm text-pretty text-muted-foreground">This page has no session. Each link opens it once, for this tab only.</p>
        </div>
        <pre className="rounded-md border bg-muted px-3 py-2 text-left font-mono text-sm">aas open</pre>
      </div>
    </div>
  );
}

function crumbsFor(route: string[], title: (p: string, g: string) => string | undefined): Crumb[] {
  const [at, a, b] = route;
  switch (at) {
    case 'inbox':
      return [{ label: 'Inbox', to: href('inbox') }, ...(b !== undefined ? [{ label: a ?? '' }, { label: 'Decision' }] : [])];
    case 'runs':
      return [{ label: 'Runs', to: href('runs') }, ...(a !== undefined && b !== undefined ? [{ label: a, to: href('projects', a) }, { label: title(a, b) ?? b }] : [])];
    case 'projects':
      return [{ label: 'Projects' }, { label: a ?? '' }];
    case 'new':
      return [{ label: 'New run' }];
    case 'audit':
      return [{ label: 'Audit log' }];
    case 'library':
      return [{ label: 'Library' }];
    case 'machine':
      return [{ label: 'Machine and settings' }];
    case 'setup':
      return [{ label: 'Set up AAS' }];
    default:
      return [{ label: 'Overview' }];
  }
}

function View({ route }: { route: string[] }) {
  const [at, a, b] = route;
  switch (at) {
    case 'inbox':
      return <InboxView project={a} request={b} />;
    case 'runs':
      return a !== undefined && b !== undefined ? <RunView project={a} group={b} /> : <RunsView />;
    case 'projects':
      return <ProjectView name={a ?? ''} />;
    case 'new':
      return <NewRunView project={a} />;
    case 'audit':
      return <AuditView />;
    case 'library':
      return <LibraryView />;
    case 'machine':
      return <MachineView />;
    case 'setup':
      return <SetupView />;
    default:
      return <HomeView />;
  }
}

export function App() {
  const out = useSignedOut();
  const route = useRoute();
  const { data } = useConsole();
  const [search, setSearch] = useState(false);
  useShortcuts(() => {
    setSearch(true);
  });
  useEffect(() => {
    window.scrollTo(0, 0);
  }, [route.join('/')]);
  // A machine not yet set up opens on its setup, once per page load; the person may leave it and come back.
  const [sent, setSent] = useState(false);
  useEffect(() => {
    if (sent || data === undefined) return;
    setSent(true);
    const ready = data.machine.agents.length > 0 && data.projects.length > 0 && data.machine.passkeys > 0;
    if (!ready && route.length === 0) navigate('setup');
  }, [data, sent, route.length]);
  const crumbs = crumbsFor(route, (p, g) => findRun(data, p, g)?.group.id);
  // The tab says where the page is and how many decisions wait, so it reads from the tab strip.
  const waiting = allDecisions(data).length;
  const place = crumbs.at(-1)?.label;
  useEffect(() => {
    document.title = `${waiting > 0 ? `(${String(waiting)}) ` : ''}${typeof place === 'string' ? `${place} · ` : ''}AAS`;
  }, [waiting, place]);
  if (out && import.meta.env.PROD) return <SignedOut />;
  return (
    <SidebarProvider>
      <AppSidebar />
      <SidebarInset className="min-w-0">
        <AppHeader crumbs={crumbs} onSearch={() => setSearch(true)} />
        <div className="flex min-h-0 flex-1 flex-col">
          <View route={route} />
        </div>
      </SidebarInset>
      <CommandMenu open={search} onOpenChange={setSearch} />
      <Toaster />
    </SidebarProvider>
  );
}
