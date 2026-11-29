import { describe, expect, it } from 'vitest';
import type { Json } from '../src/json.js';
import { canonicalise } from '../src/canonical/serialise.js';
import { generateKeyPair } from '../src/crypto/ed25519.js';
import { sign } from '../src/crypto/signatures.js';
import type { AuditCheckpoint, AuditEntry } from '../src/audit/chain.js';
import { GENESIS, checkpointPayload, entryHash, verifyChain } from '../src/audit/chain.js';

/** An exported log, built the way the store builds it, checked with no database at all. */
const key = generateKeyPair();
const at = '2026-11-12T09:00:00.000Z';

function exported(bodies: readonly Json[]): { entries: AuditEntry[]; checkpoints: AuditCheckpoint[] } {
  const entries: AuditEntry[] = [];
  let prev = GENESIS;
  bodies.forEach((body, i) => {
    const hash = entryHash(i + 1, prev, at, body);
    entries.push({ seq: i + 1, prev, hash, at, body: canonicalise(body) });
    prev = hash;
  });
  const head = entries.at(-1);
  const checkpoints: AuditCheckpoint[] = head === undefined ? [] : [{
    sequence: 1, headSeq: head.seq, headHash: head.hash, entryCount: head.seq, issuedAt: at,
    signature: sign('audit.checkpoint', checkpointPayload(1, head.seq, head.hash, at), key.privateKey),
  }];
  return { entries, checkpoints };
}

describe('the audit chain without a database', () => {
  it('verifies an export, with its own checkpoint as an anchor', () => {
    const { entries, checkpoints } = exported([{ e: 'award' }, { e: 'revoke' }]);
    const anchor = { sequence: 1, headSeq: 2, headHash: entries[1]?.hash ?? '' };
    expect(verifyChain(entries, checkpoints, key.publicKey, [anchor])).toEqual({ entries: 2, checkpoints: 1 });
    expect(verifyChain([], [], key.publicKey)).toEqual({ entries: 0, checkpoints: 0 });
  });

  it('catches an edited entry, a cut tail against an anchor, and a checkpoint signed by another key', () => {
    const { entries, checkpoints } = exported([{ e: 'award' }, { e: 'revoke' }]);
    const edited = entries.map((e, i) => (i === 0 ? { ...e, body: canonicalise({ e: 'nothing' }) } : e));
    expect(() => verifyChain(edited, checkpoints, key.publicKey)).toThrow('was altered');
    const anchor = { sequence: 1, headSeq: 2, headHash: entries[1]?.hash ?? '' };
    expect(() => verifyChain(entries.slice(0, 1), [], key.publicKey, [anchor])).toThrow('cut or rewritten');
    expect(() => verifyChain(entries, checkpoints, generateKeyPair().publicKey)).toThrow('signature is invalid');
  });
});
