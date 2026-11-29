import { randomBytes } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import type { Authority, CanonicalPath, Contract, Grant, KeyCustody, StatusChange, Timestamp } from '@aas/core';
import { AasFailure, checkSupersession, contractStatus, effectiveAuthority, pathsSubset, timestamp } from '@aas/core';
import { addRequest, audited, endGroup, loadContract, moveGroup, rootSuccessor, issueContract } from '@aas/store';

/**
 * Leases of standing groups (decision log §13, §53). A standing group's lease is its supervision contract's
 * expiry; renewing it is a superseding contract, checked again against the root grant as it is now, so
 * renewal never carries old authority forward. A low-risk group renews itself, up to seven times in a row;
 * a high-risk group, or the eighth renewal, waits for the human. A lease that lapses ends the group
 * (`not_renewed`), and an expired lease is never renewed: continuing means a new group.
 */

export const DEFAULT_LEASE_MS = 24 * 60 * 60_000;
export const MAX_AUTO_RENEWALS = 7;

/**
 * High risk if the group's ceiling holds network, credentials, or writes outside the scratch area (founder
 * ruling, decision log §53); low otherwise.
 */
export function riskOf(a: Authority, scratch: readonly CanonicalPath[]): 'low' | 'high' {
  if (a.network.mode !== 'off' || a.credentials.length > 0) return 'high';
  return pathsSubset(a.files.write, scratch) ? 'low' : 'high';
}

export type LeaseOptions = {
  readonly db: DatabaseSync;
  readonly custody: KeyCustody;
  readonly projectRoot: CanonicalPath;
  readonly now: () => Timestamp;
  readonly leaseMs?: number;
  /** Renew this long before the lease runs out (default: a tenth of the lease). */
  readonly renewBeforeMs?: number;
  /** Writes here alone keep a group low-risk. */
  readonly scratch?: readonly CanonicalPath[];
  readonly maxAutoRenewals?: number;
  /** The project's id, on the requests it makes; `project` when there is none. */
  readonly projectId?: string;
};

type Row = { id: string; supervision_contract: string; supervisor: string; lease_expires_at: string; state: string };

export class Leases {
  constructor(private readonly o: LeaseOptions) {}

  private row(group: string): Row {
    const row = this.o.db.prepare("SELECT id, supervision_contract, supervisor, lease_expires_at, state FROM task_groups WHERE id = ? AND completion = 'standing'").get(group) as Row | undefined;
    if (row === undefined) throw new AasFailure('usage.invalid_argument', 'There is no such standing group.', { group });
    return row;
  }

  /** How many renewals in a row, up to now, were automatic. */
  private autoRun(group: string): number {
    const bys = (this.o.db.prepare('SELECT by FROM group_renewals WHERE group_id = ? ORDER BY seq DESC').all(group) as { by: string }[]).map((r) => r.by);
    const human = bys.indexOf('human');
    return human < 0 ? bys.length : human;
  }

  /** Whether the group may renew without the human, and if not, why. */
  autoRenewable(group: string): { ok: true } | { ok: false; why: string } {
    if (this.o.db.prepare('SELECT 1 FROM group_holds WHERE group_id = ?').get(group) !== undefined) return { ok: false, why: 'Laya flagged its grant, so its renewal is yours.' };
    const sup = loadContract(this.o.db, this.row(group).supervision_contract, this.o.custody.verifyKeys('contract.award')).contract;
    if (riskOf(effectiveAuthority(sup), this.o.scratch ?? []) === 'high') return { ok: false, why: 'The group holds network, credentials or writes outside the scratch area.' };
    if (this.autoRun(group) >= (this.o.maxAutoRenewals ?? MAX_AUTO_RENEWALS)) return { ok: false, why: 'The group has renewed itself as many times in a row as it may.' };
    return { ok: true };
  }

  /**
   * Renews the lease with a superseding supervision contract, checked against the root grant as it is now.
   * Renewal is the one moment a group's grants may change (§26): `addGrants` adds versions it may use.
   */
  renew(group: string, by: 'auto' | 'human', addGrants: readonly Grant[] = []): string {
    if (by === 'auto' && this.o.db.prepare('SELECT 1 FROM group_holds WHERE group_id = ?').get(group) !== undefined) throw new AasFailure('needs_approval.human_required', 'Laya flagged this group\'s grant, so only you may renew it.', { group });
    const at = this.o.now();
    const row = this.row(group);
    const key = this.o.custody.verifyKeys('contract.award');
    // The database holds groups only under supervision contracts, and renewal keeps the kind.
    const signedPrevious = loadContract(this.o.db, row.supervision_contract, key);
    const previous = signedPrevious.contract;
    if (previous.kind !== 'supervision') throw new AasFailure('integrity.hash_mismatch', 'A group is held under a supervision contract.', { group });
    // A root grant replaced by a library install is renewed under the root grant in force (§32).
    const parentId = rootSuccessor(this.o.db, previous.parent) ?? previous.parent;
    const parent = loadContract(this.o.db, parentId, key).contract;
    const changes = (id: string): StatusChange[] => this.o.db.prepare('SELECT contract, status, at FROM contract_status_changes WHERE contract = ?').all(id) as StatusChange[];
    const statusOf = (id: string) => contractStatus(id === previous.id ? previous : parent, changes(id), at);
    const n = (this.o.db.prepare('SELECT COUNT(*) AS n FROM group_renewals WHERE group_id = ?').get(group) as { n: number }).n + 1;
    const expiresAt = timestamp(new Date(Date.parse(at) + (this.o.leaseMs ?? DEFAULT_LEASE_MS)).toISOString());
    const grants = [...(previous.grants ?? []), ...addGrants.filter((g) => !(previous.grants ?? []).some((p) => p.lineage === g.lineage && p.version === g.version))];
    const next: Contract = { ...previous, id: `${group}-lease-${String(n)}-${randomBytes(3).toString('hex')}`, issuedAt: at, expiresAt, supersedes: previous.id, parent: parentId, ...(grants.length === 0 ? {} : { grants }) };
    checkSupersession(next, previous, parent, { projectRoot: this.o.projectRoot, now: at, statusOf, forCause: new Set(), rootSuccessor: (id) => rootSuccessor(this.o.db, id) });
    audited(this.o.db, at, { event: 'group.renewed', group, contract: next.id, by }, () => {
      issueContract(this.o.db, this.o.custody, next, signedPrevious.terms, at);
      this.o.db.prepare("INSERT INTO contract_status_changes (contract, status, at, cause) VALUES (?, 'superseded', ?, ?)").run(previous.id, at, `renewed by ${next.id}`);
      this.o.db.prepare('UPDATE task_groups SET supervision_contract = ?, lease_expires_at = ? WHERE id = ?').run(next.id, expiresAt, group);
      this.o.db.prepare('INSERT INTO group_renewals (group_id, contract, by, at) VALUES (?, ?, ?, ?)').run(group, next.id, by, at);
    });
    return next.id;
  }

  /**
   * One round over the standing groups: a lapsed lease ends its group; a lease near its end renews itself if
   * it may, or asks the human once (the group then needs you).
   */
  tick(): { ended: string[]; renewed: string[]; asked: string[]; failed: string[] } {
    const now = Date.parse(this.o.now());
    const out = { ended: [] as string[], renewed: [] as string[], asked: [] as string[], failed: [] as string[] };
    const rows = this.o.db.prepare("SELECT id, supervision_contract, supervisor, lease_expires_at, state FROM task_groups WHERE completion = 'standing' AND state NOT IN ('succeeded','failed','ended','reaped') ORDER BY id").all() as Row[];
    const leaseMs = this.o.leaseMs ?? DEFAULT_LEASE_MS;
    for (const g of rows) {
      // One group's trouble (a renewal its parent no longer allows) never holds the others.
      try {
        this.tickOne(g, now, leaseMs, out);
      } catch {
        out.failed.push(g.id);
      }
    }
    return out;
  }

  private tickOne(g: Row, now: number, leaseMs: number, out: { ended: string[]; renewed: string[]; asked: string[] }): void {
    const until = Date.parse(g.lease_expires_at);
    if (now >= until) {
      endGroup(this.o.db, g.id, 'ended', 'not_renewed', this.o.now());
      out.ended.push(g.id);
    } else if (until - now <= (this.o.renewBeforeMs ?? leaseMs / 10)) {
      const may = this.autoRenewable(g.id);
      if (may.ok) {
        this.renew(g.id, 'auto');
        out.renewed.push(g.id);
      } else if (g.state !== 'needs_you') {
        addRequest(this.o.db, {
          id: `renew-${g.id}-${randomBytes(6).toString('hex')}`, projectId: this.o.projectId ?? 'project', subject: { group: g.id, ask: 'renew', lease: g.lease_expires_at },
          view: `The lease of ${g.id} runs out at ${g.lease_expires_at}.\n${may.why}\nRenew it?`, requestedBy: { sentinel: true }, requestedAt: this.o.now(), preset: 'supervised',
        });
        if (g.state !== 'proposed') moveGroup(this.o.db, g.id, 'needs_you', this.o.now());
        out.asked.push(g.id);
      }
    }
  }
}
