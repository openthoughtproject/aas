import { useSyncExternalStore } from 'react';
import { Toast as T } from 'radix-ui';
import { CircleCheck, CircleX, Info, X } from 'lucide-react';
import { cn } from '@/lib/utils';

/**
 * Short notices after an action ("Run started", "Not decided"), announced to screen readers. Built on Radix Toast
 * rather than a library that injects its own styles, which the console's content-security policy would refuse.
 */
type Tone = 'success' | 'error' | 'info';
type Item = { readonly id: number; readonly title: string; readonly description?: string; readonly tone: Tone };

let items: readonly Item[] = [];
let next = 1;
const subs = new Set<() => void>();
const emit = (): void => {
  for (const f of subs) f();
};

export function toast(title: string, o: { description?: string; tone?: Tone } = {}): void {
  items = [...items, { id: next++, title, tone: o.tone ?? 'info', ...(o.description === undefined ? {} : { description: o.description }) }].slice(-4);
  emit();
}

const dismiss = (id: number): void => {
  items = items.filter((i) => i.id !== id);
  emit();
};

const icon = { success: CircleCheck, error: CircleX, info: Info };
const tone = { success: 'text-success-fg', error: 'text-danger-fg', info: 'text-muted-foreground' };

export function Toaster() {
  const list = useSyncExternalStore((f) => { subs.add(f); return () => subs.delete(f); }, () => items);
  return (
    <T.Provider swipeDirection="right" duration={5000}>
      {list.map((i) => {
        const Icon = icon[i.tone];
        return (
          <T.Root key={i.id} onOpenChange={(o) => { if (!o) dismiss(i.id); }} className="group pointer-events-auto relative flex w-full items-start gap-3 rounded-lg border bg-popover p-3.5 pr-9 text-popover-foreground shadow-lg data-[state=closed]:animate-out data-[state=closed]:fade-out-0 data-[state=open]:animate-in data-[state=open]:slide-in-from-bottom-2" type={i.tone === 'error' ? 'foreground' : 'background'}>
            <Icon className={cn('mt-0.5 size-4 shrink-0', tone[i.tone])} />
            <div className="min-w-0 space-y-0.5">
              <T.Title className="text-sm font-medium">{i.title}</T.Title>
              {i.description !== undefined && <T.Description className="text-sm text-muted-foreground">{i.description}</T.Description>}
            </div>
            <T.Close className="absolute top-3 right-3 rounded-sm text-muted-foreground opacity-70 hover:opacity-100" aria-label="Dismiss"><X className="size-4" /></T.Close>
          </T.Root>
        );
      })}
      <T.Viewport className="fixed right-4 bottom-4 z-[100] flex w-[380px] max-w-[calc(100vw-2rem)] flex-col gap-2 outline-none" />
    </T.Provider>
  );
}
