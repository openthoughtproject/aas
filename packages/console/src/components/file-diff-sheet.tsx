import { useEffect } from 'react';
import { FileDiff } from 'lucide-react';
import { DiffView } from '@/components/diff-view';
import { Mono } from '@/components/primitives';
import { Sheet, SheetContent, SheetDescription, SheetHeader, SheetTitle } from '@/components/ui/sheet';
import { Skeleton } from '@/components/ui/skeleton';
import { Alert, AlertDescription } from '@/components/ui/alert';
import { useDiff } from '@/lib/actions';
import { attemptName } from '@/lib/format';

export type OpenFile = { readonly project: string; readonly attempt: string; readonly path: string; readonly text: boolean; readonly change: string };

/** One changed file, opened beside the run: what it was, what it is now, the difference between them. */
export function FileDiffSheet({ file, onClose }: { file: OpenFile | null; onClose: () => void }) {
  const diff = useDiff();
  const { mutate } = diff;
  useEffect(() => {
    if (file !== null && file.text) mutate({ project: file.project, attempt: file.attempt, path: file.path });
  }, [file, mutate]);
  return (
    <Sheet open={file !== null} onOpenChange={(o) => { if (!o) onClose(); }}>
      <SheetContent side="right" className="w-full gap-0 sm:max-w-3xl">
        <SheetHeader className="border-b">
          <SheetTitle className="flex items-center gap-2 text-sm">
            <FileDiff className="size-4 text-muted-foreground" />
            <Mono className="truncate text-sm">{file?.path}</Mono>
          </SheetTitle>
          <SheetDescription>
            {file !== null && `${file.change === 'added' ? 'Added' : file.change === 'removed' ? 'Removed' : 'Changed'} by attempt ${attemptName(file.attempt)}`}
          </SheetDescription>
        </SheetHeader>
        <div className="min-h-0 flex-1 overflow-y-auto p-4">
          {file !== null && !file.text ? (
            <p className="text-sm text-muted-foreground">This file is not text, so it cannot be shown here. Open it in the project folder.</p>
          ) : diff.isPending ? (
            <Skeleton className="h-64" />
          ) : diff.isError ? (
            <Alert variant="destructive"><AlertDescription>{diff.error.message}</AlertDescription></Alert>
          ) : diff.data !== undefined ? (
            <DiffView before={diff.data.before} after={diff.data.after} />
          ) : null}
        </div>
      </SheetContent>
    </Sheet>
  );
}
