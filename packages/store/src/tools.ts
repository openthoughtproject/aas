import type { DatabaseSync } from 'node:sqlite';
import type { Json, Timestamp, ToolManifest } from '@aas/core';
import { AasFailure, BUILD, MANIFEST_NAMESPACE, canonicalise, checkToolSource, fingerprint, parseSshPublicKey, strictParse, toolHash, trustRoots, verifyKeySet, verifySshSignature } from '@aas/core';
import { audited } from './tx.js';

/** Tool manifest versions and the grant lines that let a task contract call them. */

export function registerTool(db: DatabaseSync, m: ToolManifest, at: Timestamp, origin?: { readonly origin: 'factory'; readonly approvedBy: string } | { readonly origin: 'library'; readonly install: string }): string {
  checkToolSource(m.spec.source);
  const hash = toolHash(m.spec);
  audited(db, at, { event: 'manifest.registered', kind: 'tool', lineage: m.lineage, version: m.version, contentHash: hash, origin: origin?.origin ?? 'local' }, () => {
    db.prepare("INSERT INTO manifest_versions (lineage, version, kind, content_hash, body, registered_at, origin, approved_by, source_library) VALUES (?, ?, 'tool', ?, ?, ?, ?, ?, ?)")
      .run(m.lineage, m.version, hash, canonicalise(m as never), at, origin?.origin ?? 'local', origin?.origin === 'factory' ? origin.approvedBy : null, origin?.origin === 'library' ? origin.install : null);
  });
  return hash;
}

/** The tool version, if this contract grants it; its stored body must still match its recorded hash. */
export function grantedTool(db: DatabaseSync, contract: string, lineage: string, version: number): ToolManifest {
  const row = db.prepare('SELECT m.body, m.content_hash FROM grant_lines g JOIN manifest_versions m ON m.lineage = g.lineage AND m.version = g.version WHERE g.contract = ? AND g.lineage = ? AND g.version = ?')
    .get(contract, lineage, version) as { body: string; content_hash: string } | undefined;
  if (row === undefined) throw new AasFailure('denied.outside_authority', 'This contract does not grant that tool.', { contract, tool: `${lineage}@${String(version)}` });
  const m = strictParse(row.body) as unknown as ToolManifest;
  if (toolHash(m.spec) !== row.content_hash) throw new AasFailure('integrity.hash_mismatch', 'A stored tool manifest does not match its hash.', { lineage, version });
  return m;
}

/** Every tool version this contract grants, each checked against its recorded hash, in name order. */
export function grantedTools(db: DatabaseSync, contract: string): ToolManifest[] {
  const rows = db.prepare("SELECT lineage, version FROM grant_lines WHERE contract = ? AND kind = 'tool' ORDER BY lineage, version").all(contract) as { lineage: string; version: number }[];
  return rows.map((r) => grantedTool(db, contract, r.lineage, r.version));
}

export type ProtectedKind = 'sentinel' | 'project' | 'factory';
export type ProtectedManifest = { readonly lineage: string; readonly version: number; readonly kind: ProtectedKind; readonly body: Json };
/** Who signed a protected manifest. The keys themselves come from the database, never from the caller. */
export type TrustProof = { readonly by: 'release' | 'human'; readonly signature: string };

/** What a trust root signs for a protected manifest: its whole record, canonical. */
export function protectedText(m: ProtectedManifest): string {
  return canonicalise({ lineage: m.lineage, version: m.version, kind: m.kind, body: m.body });
}

/** A public key as the database holds it: its type and key, without the comment. */
const keyOf = (k: string): string => {
  parseSshPublicKey(k);
  return k.trim().split(/\s+/).slice(0, 2).join(' ');
};

/**
 * Accepts a release key set (docs/security/trust-roots.md): signed by a root this build trusts (the release
 * roots compiled in, or in a development build the development root; `roots` is for tests only), newer than the
 * last one held, and in force now. Returns its sequence.
 */
export function acceptKeySet(db: DatabaseSync, text: string, signature: string, at: Timestamp, roots: readonly string[] = trustRoots(BUILD)): number {
  const held = (db.prepare('SELECT coalesce(MAX(sequence), 0) AS n FROM trust_keysets').get() as { n: number }).n;
  const set = verifyKeySet(text, signature, roots, { now: at, heldSequence: held });
  audited(db, at, { event: 'trust.keyset_accepted', sequence: set.sequence, keys: set.releaseKeys.length }, () => {
    db.prepare('INSERT INTO trust_keysets (sequence, body, signature, issued_at, expires_at, accepted_at) VALUES (?, ?, ?, ?, ?, ?)').run(set.sequence, text, signature, set.issuedAt, set.expiresAt, at);
    for (const k of new Set(set.releaseKeys.map(keyOf))) db.prepare('INSERT INTO trust_release_keys (sequence, key) VALUES (?, ?)').run(set.sequence, k);
  });
  return set.sequence;
}

/** Enrols the human's own signing key, which they approved with a passkey in request `requestId`. */
export function enrolHumanKey(db: DatabaseSync, key: string, requestId: string, at: Timestamp): void {
  const k = keyOf(key);
  audited(db, at, { event: 'trust.human_key_enrolled', key: k, request: requestId }, () => {
    db.prepare('INSERT INTO trust_human_keys (key, request, enrolled_at) VALUES (?, ?, ?)').run(k, requestId, at);
  });
}

/**
 * Registers a protected manifest (invariant 10): only with a signature by a release key in the newest key
 * set the database holds, in force now, or by a signing key the human enrolled. There is no path by which
 * the Sentinel's own keys, or keys a caller supplies, vouch for one.
 */
export function registerProtected(db: DatabaseSync, m: ProtectedManifest, proof: TrustProof, at: Timestamp): string {
  const text = protectedText(m);
  const candidates = proof.by === 'release'
    ? (db.prepare('SELECT r.key FROM trust_release_keys r JOIN trust_keysets k ON k.sequence = r.sequence WHERE k.sequence = (SELECT MAX(sequence) FROM trust_keysets) AND ? < k.expires_at').all(at) as { key: string }[])
    : (db.prepare('SELECT key FROM trust_human_keys').all() as { key: string }[]);
  const by = candidates.map((c) => c.key).find((k) => verifySshSignature(text, proof.signature, parseSshPublicKey(k), MANIFEST_NAMESPACE));
  if (by === undefined) throw new AasFailure('integrity.signature_invalid', 'A protected manifest needs a signature from a release key in force or a signing key you enrolled.', { lineage: m.lineage });
  const hash = fingerprint(`manifest/${m.kind}`, m.body);
  audited(db, at, { event: 'manifest.registered', kind: m.kind, lineage: m.lineage, version: m.version, contentHash: hash, origin: proof.by }, () => {
    db.prepare('INSERT INTO manifest_versions (lineage, version, kind, content_hash, body, registered_at, origin, approved_by) VALUES (?, ?, ?, ?, ?, ?, ?, ?)')
      .run(m.lineage, m.version, m.kind, hash, canonicalise(m.body), at, proof.by, by);
  });
  return hash;
}

/** Takes a manifest version out of use (§31): it stays recorded, and the living library drops it. */
export function retireManifest(db: DatabaseSync, lineage: string, version: number, by: 'human' | 'sentinel', at: Timestamp): void {
  audited(db, at, { event: 'manifest.retired', lineage, version, by }, () => {
    db.prepare('INSERT INTO manifest_retirements (lineage, version, at, by) VALUES (?, ?, ?, ?)').run(lineage, version, at, by);
  });
}

/** The project's own tools in use (not retired, not installed from a library): the latest version of each. */
export function projectTools(db: DatabaseSync): ToolManifest[] {
  const rows = db.prepare(`SELECT m.lineage, m.version, m.body, m.content_hash FROM manifest_versions m
    WHERE m.kind = 'tool' AND m.origin IN ('local','factory','human') AND NOT EXISTS (SELECT 1 FROM manifest_retirements r WHERE r.lineage = m.lineage AND r.version = m.version)
      AND m.version = (SELECT MAX(n.version) FROM manifest_versions n WHERE n.lineage = m.lineage AND NOT EXISTS (SELECT 1 FROM manifest_retirements q WHERE q.lineage = n.lineage AND q.version = n.version))
    ORDER BY m.lineage`).all() as { lineage: string; version: number; body: string; content_hash: string }[];
  return rows.map((r) => {
    const t = strictParse(r.body) as unknown as ToolManifest;
    if (toolHash(t.spec) !== r.content_hash) throw new AasFailure('integrity.hash_mismatch', 'A stored tool manifest does not match its hash.', { lineage: r.lineage, version: r.version });
    return t;
  });
}

