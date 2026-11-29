import { AasFailure } from '../failure.js';
import type { AgentWritablePath, CanonicalPath } from './paths.js';
import { isAgentWritable, normalisePaths, pathsExcess, pathsIntersect, pathsSubset, within } from './paths.js';
import type { Host } from './hosts.js';
import { hostsExcess, hostsIntersect, hostsSubset } from './hosts.js';
import type { Flow } from './flows.js';
import { flowsExcess, flowsIntersect, flowsSubset } from './flows.js';
import type { Money } from './money.js';
import { moneyIntersect, moneyWithin } from './money.js';
import type { Window } from './window.js';
import { windowIntersect, windowIsEmpty, windowWithin } from './window.js';

/**
 * Authority and limits (docs/specs/constraints.md). Authority is what a grant reaches, and absent means
 * nothing. Limits narrow authority from outside, and absent means no additional limit. Attenuation never
 * trims silently: a request is within its grantor's effective authority, or it is refused with the excess.
 */

export type Network =
  | { readonly mode: 'off' }
  | { readonly mode: 'allowlist'; readonly hosts: readonly Host[] }
  | { readonly mode: 'open' };

export type Authority = {
  readonly files: { readonly read: readonly CanonicalPath[]; readonly write: readonly AgentWritablePath[] };
  readonly network: Network;
  readonly commands: readonly CanonicalPath[];
  readonly credentials: readonly string[];
  readonly flows: readonly Flow[];
};

export type Limits = {
  readonly files?: { readonly read?: readonly CanonicalPath[]; readonly write?: readonly AgentWritablePath[] };
  readonly hosts?: readonly Host[];
  readonly commands?: readonly CanonicalPath[];
  readonly credentials?: readonly string[];
  readonly flows?: readonly Flow[];
  readonly budget?: Money;
  readonly window?: Window;
};

export const NO_AUTHORITY: Authority = {
  files: { read: [], write: [] },
  network: { mode: 'off' },
  commands: [],
  credentials: [],
  flows: [],
};

/** Shape rules a well-formed authority obeys whatever its holder (catalogue `AgentWritablePath`, §43). */
export function checkAuthority(a: Authority, projectRoot: CanonicalPath, options: { isRoot: boolean }): void {
  const bad = a.files.write.filter((p) => !isAgentWritable(p, projectRoot));
  if (bad.length > 0) throw new AasFailure('denied.outside_authority', 'These paths can never be granted for writing.', { paths: bad });
  const swappable = a.commands.filter((c) => a.files.write.some((w) => within(c, w)));
  if (swappable.length > 0) throw new AasFailure('denied.outside_authority', 'A command may not lie inside a path the same grant can write.', { commands: swappable });
  if (a.network.mode === 'open' && !options.isRoot) throw new AasFailure('denied.outside_authority', 'Open network exists only on the root grant.', {});
  if (a.network.mode === 'allowlist' && a.network.hosts.length === 0) throw new AasFailure('usage.invalid_argument', 'An allowlist needs at least one host; use mode "off" for none.', {});
}

function networkWithin(a: Network, b: Network): boolean {
  if (a.mode === 'off' || b.mode === 'open') return true;
  if (a.mode === 'open') return false;
  return b.mode === 'allowlist' && hostsSubset(a.hosts, b.hosts);
}

function networkExcess(a: Network, b: Network): Host[] | 'open' {
  if (a.mode === 'off' || networkWithin(a, b)) return [];
  if (a.mode === 'open') return 'open';
  return b.mode === 'allowlist' ? hostsExcess(a.hosts, b.hosts) : [...a.hosts];
}

const setSubset = (a: readonly string[], b: readonly string[]) => a.every((x) => b.includes(x));
const setExcess = (a: readonly string[], b: readonly string[]) => a.filter((x) => !b.includes(x));
const setIntersect = <T extends string>(a: readonly T[], b: readonly T[]) => [...new Set(a.filter((x) => b.includes(x)))].sort();

export function authorityWithin(a: Authority, b: Authority): boolean {
  return (
    pathsSubset(a.files.read, b.files.read) &&
    pathsSubset(a.files.write, b.files.write) &&
    networkWithin(a.network, b.network) &&
    setSubset(a.commands, b.commands) &&
    setSubset(a.credentials, b.credentials) &&
    flowsSubset(a.flows, b.flows)
  );
}

export type Excess = {
  read: CanonicalPath[];
  write: CanonicalPath[];
  network: Host[] | 'open';
  commands: string[];
  credentialNames: string[];
  flows: Flow[];
};

export function excess(request: Authority, holder: Authority): Excess {
  return {
    read: pathsExcess(request.files.read, holder.files.read),
    write: pathsExcess(request.files.write, holder.files.write),
    network: networkExcess(request.network, holder.network),
    commands: setExcess(request.commands, holder.commands),
    credentialNames: setExcess(request.credentials, holder.credentials),
    flows: flowsExcess(request.flows, holder.flows),
  };
}

/** Returns the request unchanged if it lies within the holder's effective authority; otherwise refuses with the excess. */
export function attenuate(holder: Authority, request: Authority): Authority {
  if (authorityWithin(request, holder)) return request;
  throw new AasFailure('denied.outside_authority', 'The request asks for more than its grantor holds.', { excess: excess(request, holder) });
}

function limitNetwork(n: Network, hosts: readonly Host[] | undefined): Network {
  if (hosts === undefined || n.mode === 'off') return n;
  const allowed = n.mode === 'open' ? hostsIntersect(hosts, hosts) : hostsIntersect(n.hosts, hosts);
  return allowed.length > 0 ? { mode: 'allowlist', hosts: allowed } : { mode: 'off' };
}

/** The authority left after every limit that names a dimension narrows it. A limit never widens anything. */
export function applyLimits(a: Authority, limits: readonly Limits[]): Authority {
  return limits.reduce<Authority>(
    (acc, l) => ({
      files: {
        read: l.files?.read === undefined ? acc.files.read : pathsIntersect(acc.files.read, l.files.read),
        write: l.files?.write === undefined ? acc.files.write : pathsIntersect(acc.files.write, l.files.write),
      },
      network: limitNetwork(acc.network, l.hosts),
      commands: l.commands === undefined ? acc.commands : setIntersect(acc.commands, l.commands),
      credentials: l.credentials === undefined ? acc.credentials : setIntersect(acc.credentials, l.credentials),
      flows: l.flows === undefined ? acc.flows : flowsIntersect(acc.flows, l.flows),
    }),
    { ...a, files: { read: normalisePaths(a.files.read), write: normalisePaths(a.files.write) } },
  );
}

/** Combines several limits into one: each dimension is the intersection of the limits that name it. */
export function combineLimits(limits: readonly Limits[]): Limits | 'empty' {
  let budget: Money | undefined;
  let window: Window | undefined;
  for (const l of limits) {
    if (l.budget !== undefined) {
      const next = budget === undefined ? l.budget : moneyIntersect(budget, l.budget);
      if (next === undefined) return 'empty';
      budget = next;
    }
    if (l.window !== undefined) window = window === undefined ? l.window : windowIntersect(window, l.window);
  }
  if (window !== undefined && windowIsEmpty(window)) return 'empty';
  return { ...(budget === undefined ? {} : { budget }), ...(window === undefined ? {} : { window }) };
}


/**
 * Budgets and windows narrow on the way down too (docs/specs/constraints.md): where the parent has one, the
 * child must have one within it. A parent without one places no extra limit.
 */
export function limitsWithin(child: Limits, parent: Limits): boolean {
  if (parent.budget !== undefined && (child.budget === undefined || !moneyWithin(child.budget, parent.budget))) return false;
  if (parent.window !== undefined && (child.window === undefined || !windowWithin(child.window, parent.window))) return false;
  return true;
}
