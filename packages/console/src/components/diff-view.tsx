import { useState } from 'react';
import { ChevronsUpDown } from 'lucide-react';
import { diffLines, hunks, words, type Line } from '@/lib/diff';
import { cn } from '@/lib/utils';

function Row({ l }: { l: Line }) {
  const sign = l.kind === 'add' ? '+' : l.kind === 'del' ? '−' : ' ';
  return (
    <tr className={cn(l.kind === 'add' && 'bg-success/[0.08]', l.kind === 'del' && 'bg-danger/[0.08]')}>
      <td className="w-12 select-none border-r px-2 text-right text-muted-foreground/60 tabular">{l.old ?? ''}</td>
      <td className="w-12 select-none border-r px-2 text-right text-muted-foreground/60 tabular">{l.new ?? ''}</td>
      <td className={cn('w-5 select-none pl-2', l.kind === 'add' ? 'text-success-fg' : l.kind === 'del' ? 'text-danger-fg' : 'text-muted-foreground/40')}>{sign}</td>
      <td className="whitespace-pre-wrap break-all pr-4">
        {l.kind === 'same'
          ? l.text || ' '
          : words(l.text, l.pair).map(([t, changed], i) => (
              <span key={i} className={cn(changed && (l.kind === 'add' ? 'rounded-[2px] bg-success/25' : 'rounded-[2px] bg-danger/25'))}>{t}</span>
            ))}
      </td>
    </tr>
  );
}

/** A file's change as a unified diff: line numbers either side, changed words marked, unchanged runs folded. */
export function DiffView({ before, after, className }: { before: string | null; after: string | null; className?: string }) {
  const [open, setOpen] = useState<ReadonlySet<number>>(new Set());
  const lines = diffLines(before, after);
  if (lines === null) return <p className="p-4 text-sm text-muted-foreground">This file is too large to compare here.</p>;
  if (lines.length === 0 || (before === after)) return <p className="p-4 text-sm text-muted-foreground">No change to the text.</p>;
  const added = lines.filter((l) => l.kind === 'add').length;
  const removed = lines.filter((l) => l.kind === 'del').length;
  return (
    <div className={cn('overflow-hidden rounded-md border bg-card', className)}>
      <div className="flex items-center gap-3 border-b bg-muted/40 px-3 py-1.5 text-xs">
        <span className="tabular text-success-fg">+{added}</span>
        <span className="tabular text-danger-fg">−{removed}</span>
      </div>
      <div className="overflow-x-auto">
        <table className="w-full border-collapse font-mono text-xs leading-5">
          <tbody>
            {hunks(lines).map((h, i) =>
              h.kind === 'lines' || open.has(i) ? (
                h.lines.map((l, k) => <Row key={`${String(i)}-${String(k)}`} l={l} />)
              ) : (
                <tr key={i} className="bg-muted/50">
                  <td colSpan={4} className="p-0">
                    <button type="button" onClick={() => setOpen(new Set([...open, i]))} className="flex w-full items-center gap-2 px-3 py-1 text-left text-muted-foreground hover:bg-accent hover:text-foreground">
                      <ChevronsUpDown className="size-3.5" /> {h.count} unchanged lines
                    </button>
                  </td>
                </tr>
              ),
            )}
          </tbody>
        </table>
      </div>
    </div>
  );
}
