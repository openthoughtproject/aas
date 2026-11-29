import { existsSync, mkdirSync, renameSync } from 'node:fs';
import { dirname, isAbsolute, relative, resolve } from 'node:path';
import type { CanonicalPath } from '@aas/core';
import { AasFailure, isProtectedSegment, normalisePaths } from '@aas/core';
import type { TreeReader } from './linux.js';
import { MAX_ENTRIES } from './linux.js';

/**
 * The post-attempt scan (founder ruling, decision log §45). On Linux, Landlock cannot forbid a name, so an
 * agent can create a protected entry (`.git`, `.env*`, `aas.yaml`, ...) inside a write grant. The Sentinel
 * records the protected entries present at launch; after the attempt, any new one is moved into the
 * project's quarantine and the attempt fails. Symlinks are entries like any other and are never followed.
 */

/** Every protected entry beneath the grants: the entry itself, never what is inside it. */
export function protectedEntries(grants: readonly CanonicalPath[], tree: TreeReader): CanonicalPath[] {
  const found: CanonicalPath[] = [];
  let seen = 0;
  const walk = (dir: CanonicalPath): void => {
    for (const e of tree.list(dir)) {
      seen += 1;
      if (seen > MAX_ENTRIES) throw new AasFailure('unavailable.sandbox', 'The granted tree is too large to scan.', { limit: MAX_ENTRIES });
      const path = `${dir}/${e.name}` as CanonicalPath;
      if (isProtectedSegment(e.name)) found.push(path);
      else if (e.kind === 'dir') walk(path);
    }
  };
  for (const g of normalisePaths(grants)) if (tree.kind(g) === 'dir') walk(g);
  return found.sort();
}

/** The protected entries the attempt created: present now, absent at launch. */
export function createdDuring(before: readonly CanonicalPath[], after: readonly CanonicalPath[]): CanonicalPath[] {
  const known = new Set(before);
  return after.filter((p) => !known.has(p));
}

/**
 * Moves each created entry into `<quarantine>/<path relative to the project>`, keeping the tree's shape
 * so a human can inspect it. An entry outside the project, a destination that would leave the quarantine,
 * or a move that fails is reported, never fatal: the rest are still moved. Call it only once every process
 * of the attempt is gone, so nothing can swap a directory for a symlink underneath it.
 */
export function quarantine(entries: readonly CanonicalPath[], projectRoot: CanonicalPath, into: string): { moved: { from: CanonicalPath; to: string }[]; failed: CanonicalPath[] } {
  const moved: { from: CanonicalPath; to: string }[] = [];
  const failed: CanonicalPath[] = [];
  for (const from of entries) {
    const rel = relative(projectRoot, from);
    const to = resolve(into, rel);
    const inside = (base: string, p: string) => {
      const r = relative(base, p);
      return r !== '' && !r.startsWith('..') && !isAbsolute(r);
    };
    if (!inside(projectRoot, from) || !inside(resolve(into), to) || existsSync(to)) {
      failed.push(from);
      continue;
    }
    try {
      mkdirSync(dirname(to), { recursive: true, mode: 0o700 });
      renameSync(from, to);
      moved.push({ from, to });
    } catch {
      failed.push(from);
    }
  }
  return { moved, failed };
}
