import { randomBytes } from 'node:crypto';
import type { Json } from '../json.js';
import { AasFailure } from '../failure.js';
import { fingerprint } from '../canonical/domain.js';
import type { KeyCustody } from '../crypto/custody.js';
import type { Signature, VerifyKeys } from '../crypto/signatures.js';
import { verify } from '../crypto/signatures.js';
import type { Timestamp } from './window.js';
import { timestamp } from './window.js';

/**
 * Capability tokens (catalogue "Capability token"; decision log §17, §18, §24; invariant 7). A token is a
 * receipt, not a contract: the Sentinel mints it after the wall allows one exact tool call under a task
 * contract, and it is redeemable once, only on that contract's attempt channel, only for that call,
 * before it expires. Single use is enforced by the store; everything else is checked here.
 */

export type CapabilityToken = {
  readonly nonce: string;
  /** The project whose Sentinel issued it: one machine-wide key signs every project's tokens (ASVS V9.2.4). */
  readonly project: string;
  readonly contract: string;
  readonly attempt: string;
  readonly tool: string;
  readonly scopeHash: string;
  readonly issuedAt: Timestamp;
  readonly expiresAt: Timestamp;
  readonly signature: Signature;
};

/** Tokens expire this soon by default (catalogue: Sentinel `tokens.ttl`, §18). */
export const DEFAULT_TTL_MS = 60_000;
/** Clock skew tolerated between nodes when checking expiry (§18). */
export const MAX_SKEW_MS = 2_000;

export function scopeHashOf(scope: Json): string {
  return fingerprint('record/scope', scope);
}

const body = (t: Omit<CapabilityToken, 'signature'>): Json => ({
  nonce: t.nonce, project: t.project, contract: t.contract, attempt: t.attempt, tool: t.tool, scopeHash: t.scopeHash, issuedAt: t.issuedAt, expiresAt: t.expiresAt,
});

export type MintRequest = {
  readonly project: string;
  readonly contract: string;
  readonly attempt: string;
  readonly tool: string;
  readonly scope: Json;
  readonly now: Timestamp;
  readonly ttlMs?: number;
};

export function mintToken(r: MintRequest, custody: KeyCustody, nonce: string = randomBytes(16).toString('hex')): CapabilityToken {
  const ttl = r.ttlMs ?? DEFAULT_TTL_MS;
  if (!Number.isSafeInteger(ttl) || ttl < 1 || ttl > 10 * 60_000) throw new AasFailure('usage.invalid_argument', 'A token lives between 1 ms and 10 minutes.', { ttlMs: ttl });
  const unsigned = {
    nonce, project: r.project, contract: r.contract, attempt: r.attempt, tool: r.tool, scopeHash: scopeHashOf(r.scope), issuedAt: r.now,
    expiresAt: timestamp(new Date(Date.parse(r.now) + ttl).toISOString()),
  };
  return { ...unsigned, signature: custody.sign('token', body(unsigned)) };
}

export type RedeemContext = {
  /** The project whose channel it arrived on: a token is honoured only in the project that issued it. */
  readonly project: string;
  /** The attempt the channel belongs to: a token is honoured only on its own attempt's channel. */
  readonly attempt: string;
  readonly tool: string;
  readonly scope: Json;
  readonly now: Timestamp;
  readonly sentinelKey: VerifyKeys;
};

/** Checks everything but single use, which the store enforces. Throws a `denied.token_*` refusal. */
export function checkToken(t: CapabilityToken, ctx: RedeemContext): void {
  const invalid = (why: string): never => {
    throw new AasFailure('denied.token_invalid', `The token is not valid here: ${why}.`, { nonce: t.nonce });
  };
  if (!verify('token', body(t), t.signature, ctx.sentinelKey)) invalid('its signature does not verify');
  if (t.project !== ctx.project) invalid('it was issued for another project');
  if (t.attempt !== ctx.attempt) invalid('it belongs to another attempt');
  if (t.tool !== ctx.tool) invalid('it is for another tool');
  if (t.scopeHash !== scopeHashOf(ctx.scope)) invalid('it is for a different call');
  const now = Date.parse(ctx.now);
  if (now + MAX_SKEW_MS < Date.parse(t.issuedAt)) invalid('it was issued in the future');
  if (now - MAX_SKEW_MS >= Date.parse(t.expiresAt)) throw new AasFailure('denied.token_expired', 'The token has expired.', { nonce: t.nonce });
}
