import type { CanonicalPath } from '@aas/core';
import { normalisePaths } from '@aas/core';
import type { SandboxPolicy } from './policy.js';
import { checkPolicy } from './policy.js';

/**
 * The Seatbelt profile for a policy on macOS (decision log §22; ADR 0007). Deny by default; then the
 * system roots read-only, the devices, the private temporary directory, and the contract's grants; then,
 * last so they win, denials for every protected name inside each grant and the temporary directory (so
 * nothing protected can be moved somewhere unprotected and read there), matched case-insensitively and
 * whether or not the entry exists yet. No network, no Mach services (so no pasteboard, Apple Events,
 * `open` or other processes' task ports), signals and process information only within the sandbox.
 */

const quote = (path: string) => `"${path}"`;

export const LAUNCHCTL = '/bin/launchctl';

/** Escapes a path for a POSIX extended regular expression. */
export function regexEscape(path: string): string {
  return path.replace(/[\\^$.|?*+()[\]{}]/g, (c) => `\\${c}`);
}

/** A case-insensitive pattern for a fixed name: `.git` becomes `\.[Gg][Ii][Tt]`. */
export function anyCase(name: string): string {
  return regexEscape(name).replace(/[a-z]/gi, (c) => `[${c.toUpperCase()}${c.toLowerCase()}]`);
}

/** The protected names as patterns for one path segment (decision log §19, §31; `isProtectedSegment`). */
export const PROTECTED_SEGMENTS: readonly string[] = [
  anyCase('.git'),
  anyCase('.aas'),
  anyCase('aas.yaml'),
  `[^/]*${anyCase('.library.yaml')}`,
  `${anyCase('.env')}[^/]*`,
];

/** Every protected entry anywhere below a grant, and everything inside it. */
export function holes(grant: CanonicalPath): string {
  return `^${regexEscape(grant)}/(.*/)?(${PROTECTED_SEGMENTS.join('|')})(/|$)`;
}

export function seatbeltProfile(policy: SandboxPolicy): string {
  checkPolicy(policy);
  const read = normalisePaths(policy.read);
  const write = normalisePaths(policy.write);
  const subpaths = (paths: readonly CanonicalPath[]) => paths.map((p) => `(subpath ${quote(p)})`).join(' ');
  const lines = [
    '(version 1)',
    '(deny default)',
    // Programs run only from the system roots, the grants and the temporary directory.
    `(allow process-exec ${subpaths(normalisePaths([...policy.system, ...read, ...write, policy.tmp]))})`,
    // launchd's bootstrap is outside Seatbelt, so `launchctl` could start, stop or unload the human's
    // existing jobs. Refusing the program closes the easy route (founder ruling, decision log §46).
    `(deny process-exec (literal ${quote(LAUNCHCTL)}))`,
    '(allow process-fork)',
    '(allow signal (target same-sandbox))',
    '(allow process-info* (target same-sandbox))',
    '(allow sysctl-read)',
    '(allow file-read-metadata)',
    // The root directory itself (not what is below it): the dynamic loader reads it before main.
    '(allow file-read* (literal "/"))',
  ];
  if (policy.system.length > 0) lines.push(`(allow file-read* ${subpaths(policy.system)})`);
  if (policy.devices.length > 0) lines.push(`(allow file-read* file-write-data file-ioctl ${policy.devices.map((d) => `(literal ${quote(d)})`).join(' ')})`);
  lines.push(`(allow file-read* file-write* (subpath ${quote(policy.tmp)}))`);
  // The relay's port and no other network (founder ruling 2026-11-13).
  if (policy.relayPort !== undefined) lines.push(`(allow network-outbound (remote ip "localhost:${String(policy.relayPort)}"))`);
  if (read.length > 0) lines.push(`(allow file-read* ${subpaths(read)})`);
  if (write.length > 0) lines.push(`(allow file-read* file-write* ${subpaths(write)})`);
  // The temporary directory too, so a protected entry cannot be moved there and read.
  const granted = normalisePaths([...read, ...write, policy.tmp]);
  lines.push(`(deny file-read* file-write* ${granted.map((g) => `(regex #"${holes(g)}")`).join(' ')})`);
  return `${lines.join('\n')}\n`;
}
