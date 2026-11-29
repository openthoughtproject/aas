import type { DatabaseSync } from 'node:sqlite';
import type { Timestamp } from '@aas/core';
import { AasFailure, cascade } from '@aas/core';
import { audited } from './tx.js';

/**
 * Revoking a contract (decision log §23, §26; invariant 6). One revocation record, then a `revoked` status
 * change for the contract, every contract it superseded or that superseded it (a renewed lease is the same
 * authority under a new id, so naming either reaches both), and every descendant of those not already revoked, and
 * the audit entry, all in one transaction. Revocation only ever narrows, so it needs no presence proof.
 */

export type ContractRevocation = {
  readonly id: string;
  readonly contract: string;
  readonly reason: string;
  readonly by: string;
  readonly at: Timestamp;
};

export function revokeContract(db: DatabaseSync, r: ContractRevocation): string[] {
  let affected: string[] = [];
  audited(db, r.at, { event: 'contract.revoked', revocation: r.id, contract: r.contract, reason: r.reason, by: r.by }, () => {
    // Read the tree inside the transaction, so a contract awarded meanwhile cannot slip past the cascade.
    const exists = db.prepare('SELECT 1 FROM contracts WHERE id = ?').get(r.contract) !== undefined;
    if (!exists) throw new AasFailure('denied.no_contract', 'There is no such contract.', { contract: r.contract });
    const parents = db.prepare('SELECT id, parent FROM contracts WHERE parent IS NOT NULL').all() as { id: string; parent: string }[];
    const links = db.prepare('SELECT id, supersedes FROM contracts WHERE supersedes IS NOT NULL').all() as { id: string; supersedes: string }[];
    const before = new Map(links.map((l) => [l.id, l.supersedes]));
    const after = new Map(links.map((l) => [l.supersedes, l.id]));
    const chain = new Set([r.contract]);
    for (let c = before.get(r.contract); c !== undefined && !chain.has(c); c = before.get(c)) chain.add(c);
    for (let c = after.get(r.contract); c !== undefined && !chain.has(c); c = after.get(c)) chain.add(c);
    const empty = new Map<string, never>();
    const { contracts } = cascade({ parentOf: new Map(parents.map((p) => [p.id, p.parent])), grants: empty, dependsOn: empty, signedBy: empty, approvedBy: empty }, [...chain].map((contract) => ({ contract })));
    const already = new Set((db.prepare("SELECT DISTINCT contract FROM contract_status_changes WHERE status = 'revoked'").all() as { contract: string }[]).map((x) => x.contract));
    affected = [...contracts].filter((c) => !already.has(c)).sort();
    db.prepare("INSERT INTO revocations (id, target_kind, target, revoked_at, revoked_by, reason, for_cause, authority_hash) VALUES (?, 'contract', ?, ?, ?, ?, 0, NULL)").run(r.id, r.contract, r.at, r.by, r.reason);
    const change = db.prepare("INSERT INTO contract_status_changes (contract, status, at, cause) VALUES (?, 'revoked', ?, ?)");
    for (const c of affected) change.run(c, r.at, r.id);
  });
  return affected;
}
