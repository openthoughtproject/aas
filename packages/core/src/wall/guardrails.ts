import type { Authority, Limits } from './authority.js';
import { applyLimits, combineLimits } from './authority.js';
import { pathsSubset } from './paths.js';
import { hostsSubset } from './hosts.js';
import { flowsSubset } from './flows.js';
import { moneyWithin } from './money.js';
import { windowWithin } from './window.js';

/**
 * Guardrails (catalogue "Guardrail"; §25, §26; invariant 11). Guardrails only tighten and are only ever
 * added. An enforced guardrail narrows authority through its limits; an advisory one never changes
 * authority, and says so.
 */

export type Guardrail = { readonly id: string; readonly version: number; readonly protection: 'enforced' | 'advisory'; readonly limits: Limits };

const setSubset = (a: readonly string[], b: readonly string[]) => a.every((x) => b.includes(x));

/**
 * A new version of a guardrail must be at least as strict as the last: every dimension the old version
 * limited stays limited, at most as wide; new dimensions may be added; enforcement may not be dropped.
 */
export function atLeastAsStrict(next: Guardrail, previous: Guardrail): boolean {
  if (next.id !== previous.id || next.version <= previous.version) return false;
  if (previous.protection === 'enforced' && next.protection !== 'enforced') return false;
  const n = next.limits;
  const o = previous.limits;
  const checks: boolean[] = [
    o.files?.read === undefined || (n.files?.read !== undefined && pathsSubset(n.files.read, o.files.read)),
    o.files?.write === undefined || (n.files?.write !== undefined && pathsSubset(n.files.write, o.files.write)),
    o.hosts === undefined || (n.hosts !== undefined && hostsSubset(n.hosts, o.hosts)),
    o.commands === undefined || (n.commands !== undefined && setSubset(n.commands, o.commands)),
    o.credentials === undefined || (n.credentials !== undefined && setSubset(n.credentials, o.credentials)),
    o.flows === undefined || (n.flows !== undefined && flowsSubset(n.flows, o.flows)),
    o.budget === undefined || (n.budget !== undefined && moneyWithin(n.budget, o.budget)),
    o.window === undefined || (n.window !== undefined && windowWithin(n.window, o.window)),
  ];
  return checks.every(Boolean);
}

/**
 * Applies the enforced guardrails attached to a grant: their authority limits narrow the authority, and
 * their budgets and windows combine into the grant's limits. Advisory guardrails are reported, never applied.
 * An enforced budget in another currency, or windows that do not overlap, leave nothing: `'empty'`.
 */
export function applyGuardrails(authority: Authority, attached: readonly Guardrail[]): { authority: Authority; limits: Limits | 'empty'; advisory: string[] } {
  const enforced = attached.filter((g) => g.protection === 'enforced').map((g) => g.limits);
  return {
    authority: applyLimits(authority, enforced),
    limits: combineLimits(enforced),
    advisory: attached.filter((g) => g.protection === 'advisory').map((g) => g.id),
  };
}
