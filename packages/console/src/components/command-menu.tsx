import { House, Inbox, ListChecks, Moon, Plus, ScrollText, Server, Sun, Box } from 'lucide-react';
import { CommandDialog, CommandEmpty, CommandGroup, CommandInput, CommandItem, CommandList, CommandSeparator, CommandShortcut } from '@/components/ui/command';
import { ProjectMark } from '@/components/brand';
import { StatusIcon } from '@/components/status';
import { allDecisions, allRuns, useConsole } from '@/lib/data';
import { navigate } from '@/lib/router';
import { askKind, groupStatus } from '@/lib/status';
import { useTheme } from '@/lib/theme';
import { firstLine } from '@/lib/format';

/** ⌘K: go anywhere, open any run or decision, start work, switch theme. */
export function CommandMenu({ open, onOpenChange }: { open: boolean; onOpenChange: (open: boolean) => void }) {
  const { data } = useConsole();
  const { setTheme } = useTheme();
  const go = (...to: string[]) => () => {
    onOpenChange(false);
    navigate(...to);
  };
  return (
    <CommandDialog open={open} onOpenChange={onOpenChange} title="Search or jump to" description="Find a run, a project or a page">
      <CommandInput placeholder="Search runs, projects, pages…" />
      <CommandList>
        <CommandEmpty>Nothing matches.</CommandEmpty>
        <CommandGroup heading="Actions">
          <CommandItem onSelect={go('new')}><Plus /> New run <CommandShortcut>C</CommandShortcut></CommandItem>
        </CommandGroup>
        <CommandGroup heading="Go to">
          <CommandItem onSelect={go()}><House /> Home <CommandShortcut>G H</CommandShortcut></CommandItem>
          <CommandItem onSelect={go('inbox')}><Inbox /> Inbox <CommandShortcut>G I</CommandShortcut></CommandItem>
          <CommandItem onSelect={go('runs')}><ListChecks /> Runs <CommandShortcut>G R</CommandShortcut></CommandItem>
          <CommandItem onSelect={go('audit')}><ScrollText /> Audit log <CommandShortcut>G A</CommandShortcut></CommandItem>
          <CommandItem onSelect={go('library')}><Box /> Library</CommandItem>
          <CommandItem onSelect={go('machine')}><Server /> Machine and settings <CommandShortcut>G M</CommandShortcut></CommandItem>
        </CommandGroup>
        {allDecisions(data).length > 0 && (
          <CommandGroup heading="Needs your decision">
            {allDecisions(data).map(({ project, request }) => (
              <CommandItem key={request.id} value={`${request.id} ${firstLine(request.view)}`} onSelect={go('inbox', project.project.name, request.id)}>
                <Inbox className="text-warning-fg" />
                <span className="truncate">{firstLine(request.view)}</span>
                <span className="ml-auto shrink-0 text-xs text-muted-foreground">{askKind(request.ask).label}</span>
              </CommandItem>
            ))}
          </CommandGroup>
        )}
        <CommandGroup heading="Runs">
          {allRuns(data).slice(0, 30).map(({ project, group }) => (
            <CommandItem key={`${project.project.id}/${group.id}`} value={`${group.id} ${group.purpose} ${project.project.name}`} onSelect={go('runs', project.project.name, group.id)}>
              <StatusIcon status={groupStatus(group)} />
              <span className="truncate">{group.purpose}</span>
              <span className="ml-auto shrink-0 font-mono text-xs text-muted-foreground">{group.id}</span>
            </CommandItem>
          ))}
        </CommandGroup>
        <CommandGroup heading="Projects">
          {(data?.projects ?? []).map((p) => (
            <CommandItem key={p.project.id} value={`project ${p.project.name}`} onSelect={go('projects', p.project.name)}>
              <ProjectMark name={p.project.name} /> {p.project.name}
            </CommandItem>
          ))}
        </CommandGroup>
        <CommandSeparator />
        <CommandGroup heading="Theme">
          <CommandItem onSelect={() => { setTheme('light'); onOpenChange(false); }}><Sun /> Light</CommandItem>
          <CommandItem onSelect={() => { setTheme('dark'); onOpenChange(false); }}><Moon /> Dark</CommandItem>
        </CommandGroup>
      </CommandList>
    </CommandDialog>
  );
}
