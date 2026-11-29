import type { CanonicalPath } from '@aas/core';
import { AasFailure, isProtectedSegment, normalisePaths } from '@aas/core';
import type { SandboxPolicy } from './policy.js';
import { checkPolicy } from './policy.js';

/**
 * Landlock rules for a policy (ADR 0007). Landlock grants by subtree and cannot carve an exception out
 * of one, so a grant whose subtree holds a protected entry is split: the directory itself may only be
 * listed (or, for a write grant, have new entries created in it, never removed or replaced), and each
 * of its other entries is granted on its own. Symlinks and special files in a granted tree get no rule
 * of their own; a link's target is governed by where it really is.
 */

export type LinuxAccess = 'read' | 'write' | 'list' | 'list-create' | 'device';
export type Rule = readonly [LinuxAccess, CanonicalPath];
export type EntryKind = 'dir' | 'file' | 'symlink' | 'other';

/** The filesystem as the rules need it, without following symlinks. */
export type TreeReader = {
  readonly kind: (path: CanonicalPath) => EntryKind | 'missing';
  readonly list: (dir: CanonicalPath) => readonly { readonly name: string; readonly kind: EntryKind }[];
};

/** What `selfInfo` grants: the program's own /proc entry and three system-wide counters. */
export const SELF_INFO = ['/proc/self', '/proc/cpuinfo', '/proc/meminfo', '/proc/stat'] as const;

/** Granted trees larger than this are refused rather than confined imprecisely. */
export const MAX_ENTRIES = 200_000;

const join = (dir: CanonicalPath, name: string) => (dir === '/' ? `/${name}` : `${dir}/${name}`) as CanonicalPath;

export function linuxRules(policy: SandboxPolicy, tree: TreeReader): Rule[] {
  checkPolicy(policy);
  const rules: Rule[] = [
    ...policy.system.map((p): Rule => ['read', p]),
    ...policy.devices.map((p): Rule => ['device', p]),
    ['write', policy.tmp],
    // Resolved by the helper to the program's own /proc entry, never another process's.
    ...(policy.selfInfo === true ? SELF_INFO.map((p): Rule => ['read', p as CanonicalPath]) : []),
  ];
  let seen = 0;
  const holds = new Map<CanonicalPath, boolean>();
  const holdsProtected = (dir: CanonicalPath): boolean => {
    const known = holds.get(dir);
    if (known !== undefined) return known;
    let found = false;
    for (const e of tree.list(dir)) {
      seen += 1;
      if (seen > MAX_ENTRIES) throw new AasFailure('unavailable.sandbox', 'The granted tree is too large to confine precisely.', { limit: MAX_ENTRIES });
      if (isProtectedSegment(e.name) || (e.kind === 'dir' && holdsProtected(join(dir, e.name)))) {
        found = true;
        break;
      }
    }
    holds.set(dir, found);
    return found;
  };
  const cover = (path: CanonicalPath, access: 'read' | 'write'): void => {
    const kind = tree.kind(path);
    if (kind === 'file') rules.push([access, path]);
    if (kind !== 'dir') return;
    if (!holdsProtected(path)) {
      rules.push([access, path]);
      return;
    }
    rules.push([access === 'write' ? 'list-create' : 'list', path]);
    for (const e of tree.list(path)) if (!isProtectedSegment(e.name)) cover(join(path, e.name), access);
  };
  for (const g of normalisePaths(policy.read)) cover(g, 'read');
  for (const g of normalisePaths(policy.write)) cover(g, 'write');
  return rules;
}
