import type { Json } from './json.js';
import { redact } from './redact.js';

/**
 * The diagnostic log (docs/specs/logging.md; ASVS V16.2): one JSON object per line, with when, how serious, what
 * happened and a reason code where one applies, redacted before it is written. A message can never forge a line,
 * since its newlines are escaped by JSON, and an error is written by name and message only, never its stack.
 */
export type Level = 'info' | 'warn' | 'error';

export function diagnosticLine(level: Level, event: string, fields: Record<string, unknown> = {}, now: () => Date = () => new Date()): string {
  const body = redact(fields) as Record<string, Json>;
  // Which process wrote it, so lines from several nodes can be told apart (ASVS V16.2.1).
  // The line's own fields come last, so no caller's field can stand in for them.
  return `${JSON.stringify({ ...body, at: now().toISOString(), level, event, pid: process.pid })}\n`;
}

/** What may be said about an error thrown where none was expected: its kind and message, redacted; no stack. */
export function describeError(e: unknown): Record<string, string> {
  return e instanceof Error ? { error: e.name, message: e.message } : { error: typeof e };
}
