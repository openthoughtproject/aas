/**
 * A reader that closes its end early (`aas ... | head -1`) must not produce a stack trace. EPIPE on
 * stdout ends the process quietly with the exit code already decided; any other stream error is an
 * internal failure (exit 1), reported once on stderr without a stack.
 */

type Stream = { on(event: 'error', listener: (error: NodeJS.ErrnoException) => void): unknown };
export type ProcessLike = {
  stdout: Stream;
  stderr: Stream & { write(chunk: string): unknown };
  exitCode?: number | string | null | undefined;
  exit(code?: number): never;
};

export function guardPipes(proc: ProcessLike): void {
  const onError = (error: NodeJS.ErrnoException): void => {
    if (error.code === 'EPIPE') proc.exit(typeof proc.exitCode === 'number' ? proc.exitCode : 0);
    else {
      try {
        proc.stderr.write('aas: output stream failed (internal.unexpected)\n');
      } finally {
        proc.exit(1);
      }
    }
  };
  proc.stdout.on('error', onError);
  proc.stderr.on('error', () => proc.exit(typeof proc.exitCode === 'number' ? proc.exitCode : 1));
}
