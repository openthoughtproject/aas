import { Fragment, type ReactNode } from 'react';
import { Monitor, Moon, Search, Sun } from 'lucide-react';
import { Breadcrumb, BreadcrumbItem, BreadcrumbLink, BreadcrumbList, BreadcrumbPage, BreadcrumbSeparator } from '@/components/ui/breadcrumb';
import { Button } from '@/components/ui/button';
import { DropdownMenu, DropdownMenuContent, DropdownMenuRadioGroup, DropdownMenuRadioItem, DropdownMenuTrigger } from '@/components/ui/dropdown-menu';
import { Kbd } from '@/components/ui/kbd';
import { Separator } from '@/components/ui/separator';
import { SidebarTrigger } from '@/components/ui/sidebar';
import { StatusDot } from '@/components/status';
import { useConsole } from '@/lib/data';
import { type Theme, useTheme } from '@/lib/theme';

export type Crumb = { readonly label: ReactNode; readonly to?: string };

function LiveIndicator() {
  const { isError, isSuccess, dataUpdatedAt } = useConsole();
  const label = isError ? 'Reconnecting' : isSuccess ? 'Live' : 'Connecting';
  return (
    <span className="hidden items-center gap-1.5 rounded-md px-2 text-xs text-muted-foreground sm:inline-flex" title={dataUpdatedAt > 0 ? `Updated ${new Date(dataUpdatedAt).toLocaleTimeString()}` : undefined} aria-live="polite">
      <StatusDot tone={isError ? 'attention' : isSuccess ? 'success' : 'idle'} className="size-1.5 [&>span]:size-1.5" />
      {label}
    </span>
  );
}

function ThemeMenu() {
  const { theme, setTheme } = useTheme();
  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <Button variant="ghost" size="icon" className="size-8 text-muted-foreground" aria-label="Theme">
          <Sun className="dark:hidden" />
          <Moon className="hidden dark:block" />
        </Button>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="end" className="w-36">
        <DropdownMenuRadioGroup value={theme} onValueChange={(v) => setTheme(v as Theme)}>
          <DropdownMenuRadioItem value="light"><Sun /> Light</DropdownMenuRadioItem>
          <DropdownMenuRadioItem value="dark"><Moon /> Dark</DropdownMenuRadioItem>
          <DropdownMenuRadioItem value="system"><Monitor /> System</DropdownMenuRadioItem>
        </DropdownMenuRadioGroup>
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

export function AppHeader({ crumbs, onSearch }: { crumbs: readonly Crumb[]; onSearch: () => void }) {
  return (
    <header className="flex h-12 shrink-0 items-center gap-2 border-b px-3">
      <SidebarTrigger className="-ml-0.5 text-muted-foreground" />
      <Separator orientation="vertical" className="mr-1 data-[orientation=vertical]:h-4" />
      <Breadcrumb className="min-w-0">
        <BreadcrumbList className="flex-nowrap">
          {crumbs.map((c, i) => (
            <Fragment key={i}>
              {i > 0 && <BreadcrumbSeparator />}
              <BreadcrumbItem className="min-w-0">
                {i === crumbs.length - 1 || c.to === undefined ? (
                  <BreadcrumbPage className="truncate">{c.label}</BreadcrumbPage>
                ) : (
                  <BreadcrumbLink href={c.to} className="truncate">{c.label}</BreadcrumbLink>
                )}
              </BreadcrumbItem>
            </Fragment>
          ))}
        </BreadcrumbList>
      </Breadcrumb>
      <div className="ml-auto flex items-center gap-1">
        <Button variant="outline" size="sm" onClick={onSearch} className="h-8 w-56 justify-start gap-2 bg-background px-2.5 font-normal text-muted-foreground shadow-none max-md:w-8 max-md:px-0 max-md:justify-center">
          <Search className="size-4" />
          <span className="max-md:hidden">Search or jump to…</span>
          <Kbd className="ml-auto max-md:hidden">⌘K</Kbd>
        </Button>
        <LiveIndicator />
        <ThemeMenu />
      </div>
    </header>
  );
}
