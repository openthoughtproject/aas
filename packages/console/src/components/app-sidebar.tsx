import { Box, ChevronsUpDown, House, Inbox, ListChecks, Plus, ScrollText, Server, BookOpen, LogOut, Sparkles } from 'lucide-react';
import { BrandMark, ProjectMark } from '@/components/brand';
import { StatusDot } from '@/components/status';
import { Kbd } from '@/components/ui/kbd';
import {
  Sidebar, SidebarContent, SidebarFooter, SidebarGroup, SidebarGroupLabel, SidebarHeader, SidebarMenu, SidebarMenuBadge,
  SidebarMenuButton, SidebarMenuItem, SidebarRail,
} from '@/components/ui/sidebar';
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuLabel, DropdownMenuSeparator, DropdownMenuTrigger } from '@/components/ui/dropdown-menu';
import { allDecisions, useConsole } from '@/lib/data';
import { href, useRoute } from '@/lib/router';
import { isLive } from '@/lib/status';

export function AppSidebar() {
  const { data } = useConsole();
  const route = useRoute();
  const at = route[0] ?? '';
  const decisions = allDecisions(data).length;
  const machine = data?.machine;
  const steps = machine === undefined ? 3 : [machine.agents.length > 0, (data?.projects.length ?? 0) > 0, machine.passkeys > 0].filter(Boolean).length;
  const nav = [
    { key: '', label: 'Home', icon: House, to: href() },
    { key: 'inbox', label: 'Inbox', icon: Inbox, to: href('inbox'), badge: decisions },
    { key: 'runs', label: 'Runs', icon: ListChecks, to: href('runs') },
  ];
  return (
    <Sidebar variant="inset" collapsible="icon">
      <SidebarHeader>
        <SidebarMenu>
          <SidebarMenuItem>
            <DropdownMenu>
              <DropdownMenuTrigger asChild>
                <SidebarMenuButton size="lg" className="data-[state=open]:bg-sidebar-accent">
                  <BrandMark className="size-7" />
                  <div className="grid flex-1 text-left leading-tight">
                    <span className="truncate text-sm font-semibold">AAS</span>
                    <span className="truncate font-mono text-[0.6875rem] text-muted-foreground">{machine?.node ?? 'connecting…'}</span>
                  </div>
                  <ChevronsUpDown className="ml-auto size-4 text-muted-foreground" />
                </SidebarMenuButton>
              </DropdownMenuTrigger>
              <DropdownMenuContent className="w-60" align="start" side="bottom">
                <DropdownMenuLabel className="text-xs font-normal text-muted-foreground">This machine</DropdownMenuLabel>
                <DropdownMenuItem asChild>
                  <a href={href('machine')}>
                    <Server /> Machine and settings
                  </a>
                </DropdownMenuItem>
                <DropdownMenuItem asChild>
                  <a href="https://github.com/openthoughtproject/aas#readme" target="_blank" rel="noreferrer">
                    <BookOpen /> Documentation
                  </a>
                </DropdownMenuItem>
                <DropdownMenuSeparator />
                <DropdownMenuItem disabled>
                  <LogOut /> Sign out with <span className="font-mono text-xs">aas sign-out</span>
                </DropdownMenuItem>
              </DropdownMenuContent>
            </DropdownMenu>
          </SidebarMenuItem>
          <SidebarMenuItem className="mt-1">
            <SidebarMenuButton asChild tooltip="New run" className="bg-primary text-primary-foreground shadow-xs hover:bg-primary/90 hover:text-primary-foreground active:bg-primary/90 active:text-primary-foreground">
              <a href={href('new')}>
                <Plus />
                <span className="flex-1">New run</span>
                <Kbd className="bg-primary-foreground/15 text-primary-foreground group-data-[collapsible=icon]:hidden">C</Kbd>
              </a>
            </SidebarMenuButton>
          </SidebarMenuItem>
        </SidebarMenu>
      </SidebarHeader>
      <SidebarContent>
        {data !== undefined && steps < 3 && (
          <SidebarGroup>
            <SidebarMenu>
              <SidebarMenuItem>
                <SidebarMenuButton asChild isActive={at === 'setup'} tooltip="Finish setup" className="h-auto border border-dashed py-2">
                  <a href={href('setup')}>
                    <Sparkles />
                    <span className="grid flex-1 leading-tight">
                      <span className="text-sm font-medium">Finish setup</span>
                      <span className="text-xs text-muted-foreground">{steps} of 3 done</span>
                    </span>
                  </a>
                </SidebarMenuButton>
              </SidebarMenuItem>
            </SidebarMenu>
          </SidebarGroup>
        )}
        <SidebarGroup>
          <SidebarMenu>
            {nav.map((n) => (
              <SidebarMenuItem key={n.key}>
                <SidebarMenuButton asChild isActive={at === n.key} tooltip={n.label}>
                  <a href={n.to}>
                    <n.icon />
                    <span>{n.label}</span>
                  </a>
                </SidebarMenuButton>
                {n.badge !== undefined && n.badge > 0 && <SidebarMenuBadge className="tabular text-warning-fg">{n.badge}</SidebarMenuBadge>}
              </SidebarMenuItem>
            ))}
          </SidebarMenu>
        </SidebarGroup>
        <SidebarGroup>
          <SidebarGroupLabel>Projects</SidebarGroupLabel>
          <SidebarMenu>
            {(data?.projects ?? []).map((p) => {
              const live = p.groups.filter(isLive).length;
              return (
                <SidebarMenuItem key={p.project.id}>
                  <SidebarMenuButton asChild isActive={at === 'projects' && route[1] === p.project.name} tooltip={p.project.name}>
                    <a href={href('projects', p.project.name)}>
                      <ProjectMark name={p.project.name} />
                      <span className="truncate">{p.project.name}</span>
                    </a>
                  </SidebarMenuButton>
                  {live > 0 && (
                    <SidebarMenuBadge>
                      <StatusDot tone="running" className="size-1.5 [&>span]:size-1.5" />
                    </SidebarMenuBadge>
                  )}
                </SidebarMenuItem>
              );
            })}
          </SidebarMenu>
        </SidebarGroup>
        <SidebarGroup>
          <SidebarGroupLabel>Governance</SidebarGroupLabel>
          <SidebarMenu>
            <SidebarMenuItem>
              <SidebarMenuButton asChild isActive={at === 'audit'} tooltip="Audit log">
                <a href={href('audit')}>
                  <ScrollText />
                  <span>Audit log</span>
                </a>
              </SidebarMenuButton>
            </SidebarMenuItem>
            <SidebarMenuItem>
              <SidebarMenuButton asChild isActive={at === 'library'} tooltip="Library">
                <a href={href('library')}>
                  <Box />
                  <span>Library</span>
                </a>
              </SidebarMenuButton>
            </SidebarMenuItem>
          </SidebarMenu>
        </SidebarGroup>
      </SidebarContent>
      <SidebarFooter>
        <SidebarMenu>
          <SidebarMenuItem>
            <SidebarMenuButton asChild isActive={at === 'machine'} tooltip="Machine" className="h-auto py-2">
              <a href={href('machine')}>
                <Server />
                <div className="grid flex-1 leading-tight">
                  <span className="flex items-center gap-1.5 text-sm">
                    <StatusDot tone={data === undefined ? 'idle' : 'success'} className="size-1.5 [&>span]:size-1.5" /> Sentinel
                  </span>
                  <span className="truncate text-xs text-muted-foreground">
                    {machine === undefined ? 'Connecting…' : `${machine.isolation === 'standard' ? 'Standard' : 'Basic'} isolation · Laya ${machine.engine === null ? 'off' : 'on'}`}
                  </span>
                </div>
              </a>
            </SidebarMenuButton>
          </SidebarMenuItem>
        </SidebarMenu>
      </SidebarFooter>
      <SidebarRail />
    </Sidebar>
  );
}
