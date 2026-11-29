import type { DatabaseSync } from 'node:sqlite';
import type { CapabilityToken, Timestamp } from '@aas/core';
import { AasFailure } from '@aas/core';
import { audited } from './tx.js';

/**
 * Token records (invariant 7). Issuing stores the token; redeeming marks it in one statement that succeeds
 * only if it has never been redeemed, so two concurrent redemptions cannot both win, and the database's
 * own trigger refuses any second change.
 */

export function issueToken(db: DatabaseSync, t: CapabilityToken): void {
  audited(db, t.issuedAt, { event: 'token.issued', nonce: t.nonce, contract: t.contract, attempt: t.attempt, tool: t.tool, scopeHash: t.scopeHash }, () => {
    db.prepare('INSERT INTO tokens (nonce, contract, attempt, tool, scope_hash, issued_at, expires_at) VALUES (?, ?, ?, ?, ?, ?, ?)')
      .run(t.nonce, t.contract, t.attempt, t.tool, t.scopeHash, t.issuedAt, t.expiresAt);
  });
}

/**
 * Marks the token redeemed, once, with its audit entry. The checks run inside the write transaction, which
 * holds the database's write lock, so two redemptions cannot both pass them; the trigger refuses a second
 * change regardless.
 */
export function redeemToken(db: DatabaseSync, nonce: string, at: Timestamp): void {
  audited(db, at, { event: 'token.redeemed', nonce }, () => {
    const row = db.prepare('SELECT redeemed_at FROM tokens WHERE nonce = ?').get(nonce) as { redeemed_at: string | null } | undefined;
    if (row === undefined) throw new AasFailure('denied.token_invalid', 'This token was never issued here.', { nonce });
    if (row.redeemed_at !== null) throw new AasFailure('denied.token_replayed', 'This token has already been used.', { nonce });
    db.prepare('UPDATE tokens SET redeemed_at = ? WHERE nonce = ?').run(at, nonce);
  });
}

/**
 * Deletes tokens that expired more than an hour ago (the database refuses anything younger), with one audit
 * entry. A replayed pruned token is still refused: it has expired, and its nonce is no longer known.
 */
export function pruneTokens(db: DatabaseSync, at: Timestamp): number {
  const cutoff = new Date(Date.parse(at) - 61 * 60_000).toISOString();
  return audited(db, at, { event: 'tokens.pruned', before: cutoff }, () => Number(db.prepare('DELETE FROM tokens WHERE expires_at < ?').run(cutoff).changes));
}
