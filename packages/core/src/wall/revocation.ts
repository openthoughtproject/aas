import type { Json } from '../json.js';
import { fingerprint } from '../canonical/domain.js';
import { canonicalise } from '../canonical/serialise.js';
import type { Authority } from './authority.js';
import { normalisePaths } from './paths.js';

/**
 * Revocation cascades (catalogue "Revocation"; §23, §26; invariant 6). A revoked contract takes every
 * descendant with it; a revoked manifest version takes every contract that grants it, and every manifest
 * version that depends on it; a revoked key takes every contract it signed. This is a pure closure over the
 * graph; the service applies the result on every node.
 */

export type Revocation =
  | { readonly contract: string }
  | { readonly manifest: string }
  | { readonly approval: string }
  | { readonly key: string };

export type Graph = {
  /** contract id -> parent contract id (absent for a root grant) */
  readonly parentOf: ReadonlyMap<string, string>;
  /** contract id -> manifest version keys it grants */
  readonly grants: ReadonlyMap<string, readonly string[]>;
  /** manifest version key -> manifest version keys it depends on */
  readonly dependsOn: ReadonlyMap<string, readonly string[]>;
  /** contract id -> key id that signed it */
  readonly signedBy: ReadonlyMap<string, string>;
  /** contract id -> the approval it cites (root grants) */
  readonly approvedBy: ReadonlyMap<string, string>;
};

export function cascade(graph: Graph, revocations: readonly Revocation[]): { contracts: Set<string>; manifests: Set<string> } {
  const manifests = new Set<string>();
  const contracts = new Set<string>();
  const keys = new Set<string>();
  const approvals = new Set<string>();
  for (const r of revocations) {
    if ('contract' in r) contracts.add(r.contract);
    else if ('manifest' in r) manifests.add(r.manifest);
    else if ('approval' in r) approvals.add(r.approval);
    else keys.add(r.key);
  }
  // Manifests: everything that depends, directly or not, on a revoked version.
  let grew = true;
  while (grew) {
    grew = false;
    for (const [m, deps] of graph.dependsOn) {
      if (!manifests.has(m) && deps.some((d) => manifests.has(d))) {
        manifests.add(m);
        grew = true;
      }
    }
  }
  for (const [c, granted] of graph.grants) if (granted.some((m) => manifests.has(m))) contracts.add(c);
  for (const [c, key] of graph.signedBy) if (keys.has(key)) contracts.add(c);
  for (const [c, approval] of graph.approvedBy) if (approvals.has(approval)) contracts.add(c);
  // Contracts: every descendant of a revoked contract.
  grew = true;
  while (grew) {
    grew = false;
    for (const [c, parent] of graph.parentOf) {
      if (!contracts.has(c) && contracts.has(parent)) {
        contracts.add(c);
        grew = true;
      }
    }
  }
  return { contracts, manifests };
}

/**
 * The fingerprint a for-cause revocation records, so the same authority can never be granted again (§23).
 * Every list is put in canonical order first, so reordering anything cannot evade the block.
 */
export function authorityHash(authority: Authority): string {
  const byCanonical = (a: unknown, b: unknown) => canonicalise(a as Json).localeCompare(canonicalise(b as Json));
  const network = authority.network.mode === 'allowlist' ? { mode: 'allowlist', hosts: [...authority.network.hosts].sort() } : authority.network;
  const canonical = {
    read: normalisePaths(authority.files.read),
    write: normalisePaths(authority.files.write),
    network,
    commands: [...authority.commands].sort(),
    credentials: [...authority.credentials].sort(),
    flows: authority.flows
      .map((f) => ('paths' in f.from ? { from: { paths: normalisePaths(f.from.paths) }, to: f.to } : f))
      .sort(byCanonical),
  };
  return fingerprint('record/authority', canonical as unknown as Json);
}

/** For-cause revocations never decay: a contract whose authority matches one is refused project-wide. */
export function blockedForCause(authority: Authority, forCauseHashes: ReadonlySet<string>): boolean {
  return forCauseHashes.has(authorityHash(authority));
}
