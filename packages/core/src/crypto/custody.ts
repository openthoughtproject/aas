import type { Json } from '../json.js';
import { publicKeyFromSeed } from './ed25519.js';
import type { Ed25519Role, Signature } from './signatures.js';
import { sign } from './signatures.js';
import { AasFailure } from '../failure.js';

/**
 * Key custody (Phase 3; decision log §22). Callers ask custody to sign; they never hold a seed. Files are
 * the first back-end (`@aas/store`); the macOS keychain, bound to the Sentinel's code signature, replaces
 * them without any caller changing.
 */
export type KeyCustody = {
  /** The public key that makes `role`'s signatures now. */
  readonly publicKey: (role: Ed25519Role) => Uint8Array;
  /** Every key that may have made a `role` signature: the current one first, then those rotated out (newest first). */
  readonly verifyKeys: (role: Ed25519Role) => readonly Uint8Array[];
  readonly sign: (role: Ed25519Role, value: Json) => Signature;
};

/**
 * The Sentinel's keys, one for each purpose (docs/specs/signatures.md): compromise or misuse of one role's key cannot
 * produce another role's signature (ASVS V11.1.1, V13.3.2).
 */
export const KEY_OF = {
  'contract.award': 'contract', 'contract.ack': 'contract', 'contract.countersign': 'contract', revocation: 'contract',
  token: 'token',
  'audit.checkpoint': 'audit',
  'approval.decision': 'decision',
  'ui.listener': 'interface',
  'library.integrity': 'library', 'library.endorsement': 'library',
} as const satisfies Record<Ed25519Role, string>;
export type KeyName = (typeof KEY_OF)[Ed25519Role];
export const KEY_NAMES: readonly KeyName[] = ['contract', 'token', 'audit', 'decision', 'interface', 'library'];

/** Custody over one seed already loaded by a back-end, for every role (tests, and a state made before Phase 10). */
export function seedCustody(seed: Uint8Array): KeyCustody {
  const kept = Uint8Array.from(seed);
  const publicKey = publicKeyFromSeed(kept);
  return { publicKey: () => Uint8Array.from(publicKey), verifyKeys: () => [Uint8Array.from(publicKey)], sign: (role, value) => sign(role, value, kept) };
}

/**
 * Custody over a seed for each key: each role is signed, and verified, with its own key. Seeds stay in the closure.
 * `retired` holds each key's public keys from before it was rotated, newest first, which still verify old records.
 */
export function roleCustody(seeds: Readonly<Record<KeyName, Uint8Array>>, retired: Partial<Readonly<Record<KeyName, readonly Uint8Array[]>>> = {}): KeyCustody {
  const one = Object.fromEntries(KEY_NAMES.map((k) => [k, seedCustody(seeds[k])])) as Record<KeyName, KeyCustody>;
  return {
    publicKey: (role) => one[KEY_OF[role]].publicKey(role),
    verifyKeys: (role) => [one[KEY_OF[role]].publicKey(role), ...(retired[KEY_OF[role]] ?? []).map((k) => Uint8Array.from(k))],
    sign: (role, value) => one[KEY_OF[role]].sign(role, value),
  };
}

/** Custody that signs only `roles`: what a component is given when it needs no more (the web interface). */
export function restrictCustody(c: KeyCustody, roles: readonly Ed25519Role[]): KeyCustody {
  return {
    publicKey: c.publicKey,
    verifyKeys: c.verifyKeys,
    sign: (role, value) => {
      if (!roles.includes(role)) throw new AasFailure('denied.outside_authority', `This component may not sign ${role}.`, { role });
      return c.sign(role, value);
    },
  };
}
