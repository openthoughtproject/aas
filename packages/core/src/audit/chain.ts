import type { Json } from '../json.js';
import { AasFailure } from '../failure.js';
import { canonicalise } from '../canonical/serialise.js';
import { strictParse } from '../canonical/parse.js';
import { fingerprint } from '../canonical/domain.js';
import type { Signature, VerifyKeys } from '../crypto/signatures.js';
import { verify } from '../crypto/signatures.js';

/**
 * The audit chain, pure (docs/specs/audit-log.md; invariant 15). The store keeps it in SQLite; anything
 * holding an export (a follower node, `aas audit verify` on a copy, the human's own records) checks it
 * here without a database. Each entry's hash covers the previous one; signed checkpoints over the head
 * hash and count make that cryptographic; anchors exported outside the store catch a cut tail.
 */

export const GENESIS = '0'.repeat(64);

/** One entry as stored: `body` is the canonical JSON text. */
export type AuditEntry = { readonly seq: number; readonly prev: string; readonly hash: string; readonly at: string; readonly body: string };
export type AuditCheckpoint = {
  readonly sequence: number;
  readonly headSeq: number;
  readonly headHash: string;
  readonly entryCount: number;
  readonly issuedAt: string;
  readonly signature: Signature;
};
/** A checkpoint copied out of the store. */
export type Anchor = { readonly sequence: number; readonly headSeq: number; readonly headHash: string };

export function entryHash(seq: number, prev: string, at: string, body: Json): string {
  return fingerprint('audit/entry', { seq, prev, at, body });
}

export function checkpointPayload(sequence: number, headSeq: number, headHash: string, issuedAt: string): Json {
  return { sequence, headSeq, headHash, entryCount: headSeq, issuedAt };
}

function broken(message: string, details: unknown): never {
  throw new AasFailure('integrity.audit_chain_broken', message, details);
}

/**
 * Recomputes the whole chain and every checkpoint, and checks each anchor against them. Throws
 * `integrity.audit_chain_broken` on any break.
 */
export function verifyChain(entries: readonly AuditEntry[], checkpoints: readonly AuditCheckpoint[], auditPublicKey: VerifyKeys, anchors: readonly Anchor[] = []): { entries: number; checkpoints: number } {
  let prev = GENESIS;
  const hashes = new Map<number, string>();
  entries.forEach((e, i) => {
    if (e.seq !== i + 1) broken('An audit entry is missing.', { expected: i + 1, found: e.seq });
    if (e.prev !== prev) broken('An audit entry does not follow the one before it.', { seq: e.seq });
    const body = strictParse(e.body);
    if (canonicalise(body) !== e.body) broken('An audit entry is not stored in canonical form.', { seq: e.seq });
    if (entryHash(e.seq, prev, e.at, body) !== e.hash) broken('An audit entry was altered.', { seq: e.seq });
    prev = e.hash;
    hashes.set(e.seq, e.hash);
  });
  let lastHead = 0;
  checkpoints.forEach((c, i) => {
    if (c.sequence !== i + 1) broken('A checkpoint is missing.', { expected: i + 1, found: c.sequence });
    if (c.headSeq < lastHead || c.entryCount !== c.headSeq) broken('A checkpoint moves backwards or miscounts.', { sequence: c.sequence });
    lastHead = c.headSeq;
    if (hashes.get(c.headSeq) !== c.headHash) broken('A checkpoint does not match the chain.', { sequence: c.sequence });
    if (!verify('audit.checkpoint', checkpointPayload(c.sequence, c.headSeq, c.headHash, c.issuedAt), c.signature, auditPublicKey)) {
      broken('A checkpoint signature is invalid.', { sequence: c.sequence });
    }
  });
  for (const anchor of anchors) {
    const c = checkpoints[anchor.sequence - 1];
    if (c?.headSeq !== anchor.headSeq || c.headHash !== anchor.headHash || hashes.get(anchor.headSeq) !== anchor.headHash) {
      broken('An exported checkpoint is missing from, or differs from, the store: the log was cut or rewritten.', { sequence: anchor.sequence });
    }
  }
  return { entries: entries.length, checkpoints: checkpoints.length };
}
