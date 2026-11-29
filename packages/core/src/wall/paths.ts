import { AasFailure } from '../failure.js';

/**
 * Canonical paths and path sets (docs/specs/constraints.md). The service resolves symlinks and case on
 * the real filesystem before a path reaches the wall; here a canonical path is checked for shape only and
 * compared by segment, never by string prefix.
 */

export type CanonicalPath = string & { readonly __brand: 'path' };
export type AgentWritablePath = CanonicalPath & { readonly __agentWritable: true };

const BAD_SEGMENT = new Set(['', '.', '..']);

export function isCanonicalPath(value: string): value is CanonicalPath {
  if (value === '/') return true;
  if (!value.startsWith('/') || value.endsWith('/') || value.includes('\0')) return false;
  return value.slice(1).split('/').every((segment) => !BAD_SEGMENT.has(segment));
}

export function canonicalPath(value: string): CanonicalPath {
  if (!isCanonicalPath(value)) throw new AasFailure('usage.invalid_argument', 'Not a canonical absolute path.', { path: value });
  return value;
}

function segments(path: CanonicalPath): string[] {
  return path === '/' ? [] : path.slice(1).split('/');
}

/** True if `child` is `parent` or lies below it, segment by segment. */
export function within(child: CanonicalPath, parent: CanonicalPath): boolean {
  const c = segments(child);
  const p = segments(parent);
  return p.length <= c.length && p.every((segment, i) => segment === c[i]);
}

/**
 * Never readable or writable by an agent, at any depth, as a file or a directory (catalogue
 * `AgentWritablePath`; decision log §19, §31). Compared after compatibility normalisation and lower-casing,
 * because the development and many user volumes (APFS) are case-insensitive and fold characters such as
 * `ſ` to `s`. The sandbox uses this one rule to cut these names out of what an agent can reach.
 */
export function isProtectedSegment(segment: string): boolean {
  const s = segment.normalize('NFKC').toLowerCase();
  return s === '.aas' || s === '.git' || s === 'aas.yaml' || s.endsWith('.library.yaml') || s.startsWith('.env');
}

/**
 * A path an agent may be granted to write: inside the project and never itself an AAS control file. A grant
 * on a directory is a grant on everything below it *except* protected locations, which no grant ever
 * reaches: every individual write is checked again with `mayWrite`.
 */
export function isAgentWritable(path: CanonicalPath, projectRoot: CanonicalPath): path is AgentWritablePath {
  if (!within(path, projectRoot)) return false;
  const rest = segments(path).slice(segments(projectRoot).length);
  return rest.every((segment) => !isProtectedSegment(segment));
}

/** The use-time check for one write: the exact target must be agent-writable and covered by a write grant. */
export function mayWrite(target: CanonicalPath, grants: readonly CanonicalPath[], projectRoot: CanonicalPath): boolean {
  return isAgentWritable(target, projectRoot) && grants.some((g) => within(target, g));
}

/** Drops paths already covered by another path in the set, and duplicates; result is sorted. */
export function normalisePaths<T extends CanonicalPath>(paths: readonly T[]): T[] {
  const unique = [...new Set(paths)].sort();
  return unique.filter((p) => !unique.some((q) => q !== p && within(p, q)));
}

export function pathsSubset(a: readonly CanonicalPath[], b: readonly CanonicalPath[]): boolean {
  return a.every((p) => b.some((q) => within(p, q)));
}

/** For each pair, the deeper path if one contains the other; then normalised. */
export function pathsIntersect<T extends CanonicalPath>(a: readonly T[], b: readonly T[]): T[] {
  const out: T[] = [];
  for (const p of a) {
    for (const q of b) {
      if (within(p, q)) out.push(p);
      else if (within(q, p)) out.push(q);
    }
  }
  return normalisePaths(out);
}

/** The paths in `a` not covered by `b`: what a request asks for beyond what it may have. */
export function pathsExcess(a: readonly CanonicalPath[], b: readonly CanonicalPath[]): CanonicalPath[] {
  return a.filter((p) => !b.some((q) => within(p, q)));
}
