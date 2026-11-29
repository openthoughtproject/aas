import { AasFailure } from '../failure.js';
import { canonicalise } from '../canonical/serialise.js';
import type { CanonicalPath } from './paths.js';
import type { Authority, Limits } from './authority.js';
import { applyLimits, attenuate, checkAuthority, limitsWithin } from './authority.js';
import { blockedForCause } from './revocation.js';
import type { Timestamp } from './window.js';

/**
 * Contracts (catalogue "Contract"; decision log §23, §24, §26, §32). Each kind fixes its parties, parent,
 * expiry and who may award it. Contracts never change: a change is a new contract that supersedes the old
 * one and is checked again against its parent's current authority. Every award is checked against the
 * parent's live status and the project's for-cause revocations (Phase 1 gate review).
 */

export type Party =
  | { readonly human: string }
  | { readonly sentinel: true }
  | { readonly factory: true }
  | { readonly supervisor: string }
  | { readonly attempt: string };

/** A goal a group's work must meet, set in its supervision contract by whoever awards it (invariant 3). */
/**
 * A goal the human sets. Its `check` is a command the Sentinel runs read-only in the project once the goal's
 * tasks have succeeded: exit 0 proves the goal. A goal with no check is judged by the human (decision log §53,
 * until Phase 6's judge): an agent's own exit code never proves a goal.
 */
export type Goal = { readonly id: string; readonly statement: string; readonly check?: GoalCheck };
export type GoalCheck = { readonly program: string; readonly args: readonly string[] };

/** One manifest version a contract grants, fixed by its content hash: part of what the award signs. */
export type Grant = { readonly lineage: string; readonly version: number; readonly contentHash: string };

type Base = {
  readonly id: string;
  readonly projectId: string;
  readonly purpose: string;
  readonly issuedAt: Timestamp;
  readonly supersedes?: string;
  readonly authority: Authority;
  readonly limits: Limits;
  /** Tool, agent, skill and benchmark versions this contract grants; recorded only from the signed award. */
  readonly grants?: readonly Grant[];
  /** A supervision contract's goals: fixed by its awarder, never by the supervisor that holds it. */
  readonly goals?: readonly Goal[];
};

/** How permissive the Sentinel is (§30): set once, in the human's root grant, never by the caller. */
export type Preset = 'observe' | 'supervised' | 'autonomous';

export type Contract = Base &
  (
    | { readonly kind: 'root'; readonly awarder: { readonly human: string }; readonly awardee: { readonly sentinel: true }; readonly parent: null; readonly expiresAt: null; readonly approval: string; readonly preset?: Preset }
    | {
        readonly kind: 'supervision';
        // the Sentinel awards top-level supervision; a supervisor awards a nested group within its own (§12)
        readonly awarder: { readonly sentinel: true } | { readonly supervisor: string };
        readonly awardee: { readonly supervisor: string };
        readonly parent: string;
        readonly expiresAt: Timestamp;
      }
    | { readonly kind: 'task'; readonly awarder: { readonly supervisor: string }; readonly awardee: { readonly attempt: string }; readonly parent: string; readonly expiresAt: Timestamp }
    | { readonly kind: 'factory'; readonly awarder: { readonly sentinel: true }; readonly awardee: { readonly factory: true }; readonly parent: string; readonly expiresAt: Timestamp }
  );

/** Which kinds each kind may parent. Tasks and the factory hold authority but never delegate it. */
const MAY_PARENT: Record<Contract['kind'], readonly Contract['kind'][]> = {
  root: ['supervision', 'factory'],
  supervision: ['supervision', 'task'],
  task: [],
  factory: [],
};

export function sameParty(a: Party, b: Party): boolean {
  return canonicalise(a) === canonicalise(b);
}

/** The authority a contract actually confers: its own authority narrowed by its own limits. */
export function effectiveAuthority(contract: Contract): Authority {
  return applyLimits(contract.authority, [contract.limits]);
}

/** What the caller must tell the wall about the world: the clock, live statuses and for-cause revocations. */
export type AwardContext = {
  readonly projectRoot: CanonicalPath;
  readonly now: Timestamp;
  readonly statusOf: (contractId: string) => ContractStatus;
  readonly forCause: ReadonlySet<string>;
  /** The root grant that superseded this one, if it was a superseded root (a library install, §32). */
  readonly rootSuccessor?: (contractId: string) => string | undefined;
};

function refuse(message: string, details: unknown): never {
  throw new AasFailure('denied.outside_authority', message, details);
}

/**
 * Checks a new contract against its parent before it may be signed (invariants 1, 3, 5). Throws with a
 * reason code; returns nothing when the contract may be awarded.
 */
export function checkAward(contract: Contract, parent: Contract | undefined, ctx: AwardContext): void {
  checkAuthority(contract.authority, ctx.projectRoot, { isRoot: contract.kind === 'root' });
  if (sameParty(contract.awarder, contract.awardee)) refuse('No principal awards a contract to itself.', { id: contract.id });
  if (blockedForCause(contract.authority, ctx.forCause)) throw new AasFailure('denied.revoked', 'This authority was revoked for cause and can never be granted again.', { id: contract.id });
  if (contract.kind === 'root') {
    if (parent !== undefined) refuse('A root grant has no parent.', { id: contract.id });
    return;
  }
  if (parent?.id !== contract.parent) throw new AasFailure('denied.no_contract', 'The parent contract is missing.', { parent: contract.parent });
  const parentStatus = ctx.statusOf(parent.id);
  if (parentStatus !== 'active') throw new AasFailure('denied.revoked', `The parent contract is ${parentStatus}, so nothing can be awarded from it.`, { parent: parent.id });
  if (!MAY_PARENT[parent.kind].includes(contract.kind)) refuse(`A ${parent.kind} contract cannot parent a ${contract.kind} contract.`, { parent: parent.id });
  if (!sameParty(contract.awarder, parent.awardee)) refuse('Only the holder of the parent contract may award from it.', { awarder: contract.awarder });
  if (parent.projectId !== contract.projectId) refuse('A contract and its parent belong to one project.', {});
  if (Date.parse(contract.expiresAt) <= Date.parse(contract.issuedAt)) refuse('A contract must expire after it is issued.', {});
  if (parent.expiresAt !== null && Date.parse(contract.expiresAt) > Date.parse(parent.expiresAt)) refuse('A contract cannot outlive its parent.', {});
  if (contract.limits.budget === undefined) refuse('Every contract below the root grant carries a budget.', { id: contract.id });
  if (!limitsWithin(contract.limits, parent.limits)) refuse('The budget or time window exceeds the parent contract\'s.', { id: contract.id });
  attenuate(effectiveAuthority(parent), contract.authority);
}

/**
 * A superseding contract keeps the kind, parties, parent and purpose of the one it replaces, replaces only a
 * live contract, and is checked again against the parent's current authority (§23, §24): renewal never
 * carries old authority forward. An expired contract cannot be renewed: a lapsed lease ends its group, and
 * continuing means a new one (founder ruling, decision log §53).
 */
export function checkSupersession(next: Contract, previous: Contract, parent: Contract | undefined, ctx: AwardContext): void {
  if (next.supersedes !== previous.id) refuse('A superseding contract must name what it supersedes.', {});
  const previousStatus = ctx.statusOf(previous.id);
  if (previousStatus !== 'active') throw new AasFailure('denied.revoked', `A ${previousStatus} contract cannot be superseded.`, { previous: previous.id });
  // A renewal may move to the root grant that replaced its old one (a library install, §32), and to no other.
  const parentOk = next.parent === previous.parent || (previous.parent !== null && next.parent !== null && ctx.rootSuccessor?.(previous.parent) === next.parent);
  const fixed = next.kind === previous.kind && parentOk && next.purpose === previous.purpose
    && sameParty(next.awarder, previous.awarder) && sameParty(next.awardee, previous.awardee) && next.projectId === previous.projectId;
  if (!fixed) refuse('Supersession keeps the kind, parties, parent and purpose; anything else is a new contract.', {});
  checkAward(next, parent, ctx);
}

export type StatusChange = {
  readonly contract: string;
  readonly status: 'suspended' | 'superseded' | 'expired' | 'revoked' | 'fulfilled' | 'reinstated';
  readonly at: Timestamp;
};

export type ContractStatus = 'active' | 'suspended' | 'superseded' | 'expired' | 'revoked' | 'fulfilled';

/**
 * The status of a contract at a moment, from its append-only status changes. Revoked, superseded and
 * fulfilled are final; a suspension can be reinstated; expiry is computed from the clock as well.
 */
export function contractStatus(contract: Contract, changes: readonly StatusChange[], now: Timestamp): ContractStatus {
  let status: ContractStatus = 'active';
  const ordered = changes.filter((c) => c.contract === contract.id && Date.parse(c.at) <= Date.parse(now)).sort((a, b) => Date.parse(a.at) - Date.parse(b.at));
  for (const change of ordered) {
    if (status === 'revoked' || status === 'superseded' || status === 'fulfilled' || status === 'expired') break;
    status = change.status === 'reinstated' ? 'active' : change.status;
  }
  if (status === 'active' || status === 'suspended') {
    if (contract.expiresAt !== null && Date.parse(now) >= Date.parse(contract.expiresAt)) return 'expired';
  }
  return status;
}
