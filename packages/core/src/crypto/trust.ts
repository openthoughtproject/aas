import type { Json } from '../json.js';
import { AasFailure } from '../failure.js';
import { strictParse } from '../canonical/parse.js';
import type { Timestamp } from '../wall/window.js';
import { isTimestamp } from '../wall/window.js';
import { parseSshPublicKey, verifySshSignature } from './sshsig.js';

/**
 * Trust roots for protected kinds (docs/security/trust-roots.md; decision log §26, §27; invariant 10). The
 * offline root key signs only the release key set; release keys sign release manifests and the protected
 * manifests (Sentinel, project, factory) shipped with a release. The human's own key may sign protected
 * manifests they build. Nothing the Sentinel holds can sign any of these.
 */

/**
 * The release root's public keys, compiled in, for release key sets. Empty: releases are signed with the release
 * passkey and checked by the installer (decision log §72 ruling 1), no key set ships, and an empty list trusts none.
 */
export const RELEASE_ROOT_KEYS: readonly string[] = [];

/**
 * The development root (decision log §53): a software key for development builds and tests. No release key
 * set ever lists it, and a release build does not trust it.
 */
export const DEVELOPMENT_ROOT_KEY = 'ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIL/e5NKUKplASEyhmfPKz5G9QYUGD8w/OgTxDAFsadxb aas development root';

/**
 * Which build this is. Fixed in the source, not read from the environment, so nothing outside the build can
 * make it trust the development root. The release packaging step sets it to 'release' (open item: that
 * step does not exist yet, decision log §54).
 */
export const BUILD: 'release' | 'development' = 'development';

/** The roots a build trusts to sign its release key set: a release build only the release roots. */
export function trustRoots(build: 'release' | 'development'): readonly string[] {
  return build === 'release' ? RELEASE_ROOT_KEYS : [DEVELOPMENT_ROOT_KEY];
}

export const KEYSET_NAMESPACE = 'aas-keyset';
export const MANIFEST_NAMESPACE = 'aas-manifest';

export type KeySet = { readonly sequence: number; readonly issuedAt: Timestamp; readonly expiresAt: Timestamp; readonly releaseKeys: readonly string[] };

const refuse = (why: string): never => {
  throw new AasFailure('integrity.signature_invalid', `The release key set is refused: ${why}.`, {});
};

/**
 * Verifies a key set: signed by one of the root keys, newer than the one already held (no rollback), and in
 * force now. Returns it, or refuses.
 */
export function verifyKeySet(text: string, signature: string, rootKeys: readonly string[], o: { readonly now: Timestamp; readonly heldSequence: number }): KeySet {
  if (!rootKeys.some((k) => verifySshSignature(text, signature, parseSshPublicKey(k), KEYSET_NAMESPACE))) return refuse('no trusted root signed it');
  let raw: Json;
  try {
    raw = strictParse(text, { maxBytes: 64 * 1024, maxDepth: 4, maxStringLength: 4096, maxMembers: 64 });
  } catch {
    return refuse('it is not strict JSON');
  }
  const k = (raw ?? {}) as Record<string, Json>;
  const keys = k.releaseKeys;
  if (typeof k.sequence !== 'number' || !Number.isSafeInteger(k.sequence) || k.sequence < 1 || typeof k.issuedAt !== 'string' || !isTimestamp(k.issuedAt)
    || typeof k.expiresAt !== 'string' || !isTimestamp(k.expiresAt) || !Array.isArray(keys) || keys.length === 0 || !keys.every((x) => typeof x === 'string')) return refuse('it is malformed');
  const set: KeySet = { sequence: k.sequence, issuedAt: k.issuedAt, expiresAt: k.expiresAt, releaseKeys: keys };
  for (const key of set.releaseKeys) parseSshPublicKey(key);
  if (set.sequence <= o.heldSequence) return refuse(`its sequence ${String(set.sequence)} is not newer than ${String(o.heldSequence)}`);
  const now = Date.parse(o.now);
  if (now < Date.parse(set.issuedAt) || now >= Date.parse(set.expiresAt)) return refuse('it is not in force now');
  return set;
}

/** True if one of the key set's release keys signed `text` for protected manifests, while the set is in force. */
export function signedByRelease(text: string, signature: string, set: KeySet, now: Timestamp): boolean {
  if (Date.parse(now) < Date.parse(set.issuedAt) || Date.parse(now) >= Date.parse(set.expiresAt)) return false;
  return set.releaseKeys.some((k) => verifySshSignature(text, signature, parseSshPublicKey(k), MANIFEST_NAMESPACE));
}
