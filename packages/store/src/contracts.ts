import type { DatabaseSync } from 'node:sqlite';
import type { Contract, Json, KeyCustody, SignedContract, Timestamp, VerifyKeys } from '@aas/core';
import { AasFailure, bind, canonicalise, signAward, signedFromJson, signedToJson, strictParse, verifySigned } from '@aas/core';
import { audited } from './tx.js';

/**
 * Signed contracts at rest (catalogue "Contract"; decision log §23). A contract is stored only if its
 * signatures verify, and checked again every time it is loaded, so an edited row is caught before it
 * grants anything.
 */

export function saveContract(db: DatabaseSync, s: SignedContract, sentinelKey: VerifyKeys, at: Timestamp): void {
  if (!verifySigned(s, sentinelKey)) throw new AasFailure('integrity.signature_invalid', 'The contract\'s signatures do not verify.', { contract: s.contract.id });
  const c = s.contract;
  audited(db, at, { event: 'contract.awarded', contract: c.id, kind: c.kind, termsHash: s.termsHash }, () => {
    db.prepare('INSERT INTO contracts (id, kind, parent, supersedes, issued_at, expires_at, terms_hash, body) VALUES (?, ?, ?, ?, ?, ?, ?, ?)')
      .run(c.id, c.kind, c.parent, c.supersedes ?? null, c.issuedAt, c.expiresAt, s.termsHash, canonicalise(signedToJson(s)));
    // Its grant lines, from the signed award only; the database refuses any other.
    for (const g of c.grants ?? []) {
      const kind = (db.prepare('SELECT kind FROM manifest_versions WHERE lineage = ? AND version = ?').get(g.lineage, g.version) as { kind: string } | undefined)?.kind;
      if (kind === undefined) throw new AasFailure('denied.no_contract', 'A grant names a manifest version that is not registered.', { lineage: g.lineage, version: g.version });
      db.prepare("INSERT INTO grant_lines (contract, lineage, version, kind, constraints, content_hash) VALUES (?, ?, ?, ?, '[]', ?)").run(c.id, g.lineage, g.version, kind, g.contentHash);
    }
  });
}

/**
 * Issues a contract: the one way every package awards one (the root grant, installs, leases, groups, sub-groups and
 * tasks; Phase 8 open 10). The award is signed with the Sentinel's contract key, acknowledged and, for a task, bound
 * to its attempt, then stored with its audit entry. Each caller checks the award against its parent first.
 */
export function issueContract(db: DatabaseSync, custody: KeyCustody, contract: Contract, terms: Json, at: Timestamp): SignedContract {
  const signed = bind(signAward(contract, terms, custody), custody);
  saveContract(db, signed, custody.verifyKeys('contract.award'), at);
  return signed;
}

/** Loads a contract and verifies it; refuses a missing, malformed or altered one. */
export function loadContract(db: DatabaseSync, id: string, sentinelKey: VerifyKeys): SignedContract {
  const row = db.prepare('SELECT body, terms_hash FROM contracts WHERE id = ?').get(id) as { body: string; terms_hash: string } | undefined;
  if (row === undefined) throw new AasFailure('denied.no_contract', 'There is no such contract.', { contract: id });
  const s = signedFromJson(strictParse(row.body));
  if (s.contract.id !== id || s.termsHash !== row.terms_hash || !verifySigned(s, sentinelKey)) {
    throw new AasFailure('integrity.signature_invalid', 'A stored contract does not verify: it may have been altered.', { contract: id });
  }
  return s;
}

/** The project's root grant in force: the one no later root grant supersedes (§32). */
export function currentRoot(db: DatabaseSync): string {
  const row = db.prepare("SELECT c.id FROM contracts c WHERE c.kind = 'root' AND NOT EXISTS (SELECT 1 FROM contracts n WHERE n.supersedes = c.id) ORDER BY c.issued_at DESC, c.id DESC LIMIT 1").get() as { id: string } | undefined;
  if (row === undefined) throw new AasFailure('denied.no_contract', 'The project has no root grant.', {});
  return row.id;
}

/** If `id` is a root grant a later one superseded, the root grant at the end of its supersession chain; otherwise undefined. */
export function rootSuccessor(db: DatabaseSync, id: string): string | undefined {
  const row = db.prepare("SELECT kind FROM contracts WHERE id = ?").get(id) as { kind: string } | undefined;
  if (row?.kind !== 'root') return undefined;
  let at = id;
  for (let i = 0; i < 1000; i += 1) {
    const next = db.prepare("SELECT id FROM contracts WHERE supersedes = ? AND kind = 'root'").get(at) as { id: string } | undefined;
    if (next === undefined) return at === id ? undefined : at;
    at = next.id;
  }
  throw new AasFailure('integrity.hash_mismatch', 'The root grant chain is too long.', {});
}
