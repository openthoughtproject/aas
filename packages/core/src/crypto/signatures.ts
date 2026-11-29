import type { Json } from '../json.js';
import { AasFailure } from '../failure.js';
import type { Domain } from '../canonical/domain.js';
import { keyIdOf, publicKeyFromSeed, signValue, verifyValue } from './ed25519.js';

/**
 * The signature object and the closed role table (docs/specs/signatures.md, ADR 0006). A role fixes the
 * algorithm and the signing domain, so a signature can never be reused for a different purpose, and the
 * verifier names the role it expects: the domain always comes from the caller's code, never the data.
 */

export type Algorithm = 'ed25519' | 'webauthn-es256' | 'sshsig-ed25519-sk';

export const ROLES = {
  'contract.award': { alg: 'ed25519', domain: 'contract/award' },
  'contract.ack': { alg: 'ed25519', domain: 'contract/ack' },
  'contract.countersign': { alg: 'ed25519', domain: 'contract/countersign' },
  revocation: { alg: 'ed25519', domain: 'record/revocation' },
  token: { alg: 'ed25519', domain: 'token' },
  'approval.decision': { alg: 'ed25519', domain: 'approval/decision' },
  'approval.presence': { alg: 'webauthn-es256', domain: 'approval/presence' },
  'audit.checkpoint': { alg: 'ed25519', domain: 'audit/checkpoint' },
  'library.integrity': { alg: 'ed25519', domain: 'library/integrity' },
  'library.endorsement': { alg: 'ed25519', domain: 'library/endorsement' },
  'ui.listener': { alg: 'ed25519', domain: 'ui/listener-challenge' },
  keyset: { alg: 'sshsig-ed25519-sk', domain: 'release/keyset' },
  release: { alg: 'sshsig-ed25519-sk', domain: 'release/manifest' },
} as const satisfies Record<string, { alg: Algorithm; domain: Domain }>;

export type SigningRole = keyof typeof ROLES;
/** Roles this module signs and verifies. Presence proofs (Phase 3) and release signatures (release tooling) live elsewhere. */
export type Ed25519Role = { [R in SigningRole]: (typeof ROLES)[R]['alg'] extends 'ed25519' ? R : never }[SigningRole];

export type Signature = { alg: Algorithm; role: SigningRole; keyId: string; value: string };

export function isEd25519Role(role: SigningRole): role is Ed25519Role {
  return ROLES[role].alg === 'ed25519';
}

export function sign(role: Ed25519Role, value: Json, seed: Uint8Array): Signature {
  // Refused at run time too: untyped callers must not get an Ed25519 signature labelled with another algorithm's role.
  if (!(Object.hasOwn(ROLES, role) && isEd25519Role(role))) throw new AasFailure('usage.invalid_argument', 'This role is not signed with Ed25519.', { role });
  const publicKey = publicKeyFromSeed(seed);
  return { alg: 'ed25519', role, keyId: keyIdOf(publicKey), value: signValue(ROLES[role].domain, value, seed) };
}

/**
 * The keys a verifier trusts for a role: one key, or a keyring (the current key and those it replaced, so records signed
 * before a rotation still verify). A signature names its key by id, and is checked with that key alone.
 */
export type VerifyKeys = Uint8Array | readonly Uint8Array[];

/**
 * True only if the signature is for exactly the role the caller expects, uses that role's algorithm, was
 * made by one of the given keys, and verifies strictly over the role's domain. Anything else is false.
 */
export function verify(expectedRole: Ed25519Role, value: Json, signature: Signature, keys: VerifyKeys): boolean {
  if (signature.role !== expectedRole || signature.alg !== 'ed25519' || !isEd25519Role(signature.role)) return false;
  const publicKey = (keys instanceof Uint8Array ? [keys] : keys).find((k) => keyIdOf(k) === signature.keyId);
  if (publicKey === undefined) return false;
  return verifyValue(ROLES[expectedRole].domain, value, signature.value, publicKey);
}
