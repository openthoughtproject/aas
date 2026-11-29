import type { DatabaseSync } from 'node:sqlite';
import type { Anchor, AuditCheckpoint, Json, KeyCustody, Signature, Timestamp, VerifyKeys } from '@aas/core';
import { AasFailure, GENESIS, canonicalise, checkpointPayload, entryHash, strictParse, verifyChain } from '@aas/core';

/**
 * The audit log in SQLite (docs/specs/audit-log.md; invariant 15). The chain itself, its hashes and its
 * verification live in `@aas/core`, so an export can be checked without a database; this module stores
 * entries and signed checkpoints, and hands the rows to `verifyChain`.
 */

export { GENESIS };
export type { Anchor };

type EntryRow = { seq: number; prev_hash: string; entry_hash: string; at: string; body: string };
type CheckpointRow = { sequence: number; head_seq: number; head_hash: string; entry_count: number; issued_at: string; signature: string };

export function appendEntry(db: DatabaseSync, body: Json, at: Timestamp): { seq: number; hash: string } {
  const last = db.prepare('SELECT seq, entry_hash FROM audit_entries ORDER BY seq DESC LIMIT 1').get() as { seq: number; entry_hash: string } | undefined;
  const seq = (last?.seq ?? 0) + 1;
  const prev = last?.entry_hash ?? GENESIS;
  const hash = entryHash(seq, prev, at, body);
  db.prepare('INSERT INTO audit_entries (seq, prev_hash, entry_hash, at, body) VALUES (?, ?, ?, ?, ?)').run(seq, prev, hash, at, canonicalise(body));
  return { seq, hash };
}

export function checkpoint(db: DatabaseSync, custody: KeyCustody, issuedAt: Timestamp): Anchor & { signature: Signature } {
  const head = db.prepare('SELECT seq, entry_hash FROM audit_entries ORDER BY seq DESC LIMIT 1').get() as { seq: number; entry_hash: string } | undefined;
  if (head === undefined) throw new AasFailure('conflict.version_mismatch', 'There is nothing to checkpoint yet.', {});
  const last = db.prepare('SELECT MAX(sequence) AS n FROM audit_checkpoints').get() as { n: number | null };
  const sequence = (last.n ?? 0) + 1;
  const signature = custody.sign('audit.checkpoint', checkpointPayload(sequence, head.seq, head.entry_hash, issuedAt));
  db.prepare('INSERT INTO audit_checkpoints (sequence, head_seq, head_hash, entry_count, issued_at, signature) VALUES (?, ?, ?, ?, ?, ?)')
    .run(sequence, head.seq, head.entry_hash, head.seq, issuedAt, canonicalise(signature));
  return { sequence, headSeq: head.seq, headHash: head.entry_hash, signature };
}

/** Reads every entry and checkpoint and verifies them, with any exported anchors (`verifyChain`). */
export function verifyAudit(db: DatabaseSync, auditPublicKey: VerifyKeys, anchors: readonly Anchor[] = []): { entries: number; checkpoints: number } {
  const rows = db.prepare('SELECT seq, prev_hash, entry_hash, at, body FROM audit_entries ORDER BY seq').all() as EntryRow[];
  const checkpoints = db.prepare('SELECT sequence, head_seq, head_hash, entry_count, issued_at, signature FROM audit_checkpoints ORDER BY sequence').all() as CheckpointRow[];
  return verifyChain(
    rows.map((r) => ({ seq: r.seq, prev: r.prev_hash, hash: r.entry_hash, at: r.at, body: r.body })),
    checkpoints.map((c): AuditCheckpoint => ({ sequence: c.sequence, headSeq: c.head_seq, headHash: c.head_hash, entryCount: c.entry_count, issuedAt: c.issued_at, signature: strictParse(c.signature) as unknown as Signature })),
    auditPublicKey,
    anchors,
  );
}
