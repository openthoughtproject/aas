import { createHash, createPublicKey, verify as cryptoVerify } from 'node:crypto';
import { AasFailure } from '../failure.js';
import { message } from '../canonical/domain.js';
import type { Cbor } from './cbor.js';
import { decodeCbor } from './cbor.js';

/**
 * Presence proofs (docs/specs/signatures.md, `approval.presence`; decision log §18). A passkey (Touch ID,
 * a platform authenticator or a FIDO2 key) proves a human was there and agreed to one exact decision: the
 * WebAuthn challenge is the SHA-256 of the `approval/presence` message for `{requestId, requestHash,
 * decision}`, so an assertion for one request or one decision never counts for another. Only ES256 keys,
 * `none` attestation (the page is local; the key is trusted on first registration), and user presence
 * always, user verification when required.
 */

export type PasskeyCredential = {
  /** The credential id, base64url. */
  readonly id: string;
  /** The P-256 public key as SPKI DER, base64url. */
  readonly publicKey: string;
  readonly signCount: number;
};

export type Expectation = {
  /** The local approval page's origin, such as `http://localhost:47123`. */
  readonly origin: string;
  readonly rpId: string;
  readonly challenge: Uint8Array;
  readonly requireUserVerification: boolean;
};

export type Assertion = {
  readonly credentialId: string;
  readonly authenticatorData: Uint8Array;
  readonly clientDataJSON: Uint8Array;
  readonly signature: Uint8Array;
};

const FLAG_UP = 0x01;
const FLAG_UV = 0x04;
const FLAG_AT = 0x40;
const FLAG_ED = 0x80;

function invalid(why: string): never {
  throw new AasFailure('denied.presence_invalid', `The presence proof is not valid: ${why}.`, {});
}

const sha256 = (b: Uint8Array) => createHash('sha256').update(b).digest();
const b64u = (b: Uint8Array) => Buffer.from(b).toString('base64url');

/** The challenge for one decision on one request. */
export function presenceChallenge(requestId: string, requestHash: string, decision: 'approve' | 'deny'): Buffer {
  return sha256(message('approval/presence', { requestId, requestHash, decision }));
}

/**
 * The challenge for one decision on several requests shown together (decision log §84): the SHA-256 of the
 * `approval/presence` message for `{requests, decision}`, the requests sorted by id, each with its hash, so one
 * assertion covers exactly that set and that decision and no other. One request has the challenge it always had.
 */
export function presenceChallengeFor(requests: readonly { readonly requestId: string; readonly requestHash: string }[], decision: 'approve' | 'deny'): Buffer {
  if (requests.length === 0) throw new AasFailure('usage.invalid_argument', 'A decision is on at least one request.', {});
  const [only] = requests;
  if (requests.length === 1 && only !== undefined) return presenceChallenge(only.requestId, only.requestHash, decision);
  const sorted = [...requests].sort((a, b) => (a.requestId < b.requestId ? -1 : a.requestId > b.requestId ? 1 : 0)).map((r) => ({ requestId: r.requestId, requestHash: r.requestHash }));
  if (new Set(sorted.map((r) => r.requestId)).size !== sorted.length) throw new AasFailure('usage.invalid_argument', 'Each request is decided once.', {});
  return sha256(message('approval/presence', { requests: sorted, decision }));
}

function checkClientData(clientDataJSON: Uint8Array, type: string, exp: Expectation): void {
  let data: unknown;
  try {
    data = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(clientDataJSON));
  } catch {
    return invalid('the client data is not JSON');
  }
  const c = data as { type?: unknown; challenge?: unknown; origin?: unknown; crossOrigin?: unknown };
  if (c.type !== type) invalid(`the client data is not a ${type}`);
  if (c.challenge !== b64u(exp.challenge)) invalid('it answers a different challenge');
  if (c.origin !== exp.origin) invalid('it comes from another origin');
  if (c.crossOrigin === true) invalid('it was made in a cross-origin frame');
}

function checkAuthData(auth: Uint8Array, exp: Expectation): { flags: number; signCount: number } {
  if (auth.length < 37) invalid('the authenticator data is too short');
  if (!sha256(Buffer.from(exp.rpId, 'utf8')).equals(Buffer.from(auth.subarray(0, 32)))) invalid('it is for another site');
  const flags = auth[32] ?? 0;
  if ((flags & FLAG_UP) === 0) invalid('no user was present');
  if (exp.requireUserVerification && (flags & FLAG_UV) === 0) invalid('the user was not verified');
  if ((flags & FLAG_ED) !== 0) invalid('extensions are not accepted');
  return { flags, signCount: Buffer.from(auth.subarray(33, 37)).readUInt32BE(0) };
}

function coseToSpki(cose: Cbor): string {
  if (!(cose instanceof Map)) return invalid('the public key is not a COSE key');
  const x = cose.get(-2);
  const y = cose.get(-3);
  if (cose.get(1) !== 2 || cose.get(3) !== -7 || cose.get(-1) !== 1) invalid('only ES256 keys on P-256 are accepted');
  if (!(x instanceof Uint8Array) || !(y instanceof Uint8Array) || x.length !== 32 || y.length !== 32) invalid('the key coordinates are malformed');
  try {
    const key = createPublicKey({ key: { kty: 'EC', crv: 'P-256', x: b64u(x), y: b64u(y) }, format: 'jwk' });
    return b64u(key.export({ type: 'spki', format: 'der' }));
  } catch {
    return invalid('the key is not a point on P-256');
  }
}

/** Registers a passkey from a `navigator.credentials.create` response. */
export function registerPasskey(attestationObject: Uint8Array, clientDataJSON: Uint8Array, exp: Expectation): PasskeyCredential {
  checkClientData(clientDataJSON, 'webauthn.create', exp);
  const att = decodeCbor(attestationObject);
  if (!(att instanceof Map)) return invalid('the attestation is not a map');
  const attStmt = att.get('attStmt');
  if (att.get('fmt') !== 'none' || !(attStmt instanceof Map) || attStmt.size !== 0) invalid('only "none" attestation is accepted');
  const auth = att.get('authData');
  if (!(auth instanceof Uint8Array)) return invalid('the attestation has no authenticator data');
  const { flags, signCount } = checkAuthData(auth, exp);
  if ((flags & FLAG_AT) === 0 || auth.length < 55) invalid('no credential was created');
  const idLength = Buffer.from(auth.subarray(53, 55)).readUInt16BE(0);
  if (idLength < 16 || idLength > 1023 || auth.length < 55 + idLength) invalid('the credential id is malformed');
  const id = auth.subarray(55, 55 + idLength);
  return { id: b64u(id), publicKey: coseToSpki(decodeCbor(auth.subarray(55 + idLength))), signCount };
}

/**
 * Checks a `navigator.credentials.get` response against a registered passkey and returns its new signature
 * counter. The counter must rise when the authenticator keeps one; authenticators that always report 0
 * (synced passkeys) are accepted as such.
 */
export function verifyAssertion(cred: PasskeyCredential, a: Assertion, exp: Expectation): number {
  if (a.credentialId !== cred.id) invalid('it was made with another passkey');
  checkClientData(a.clientDataJSON, 'webauthn.get', exp);
  const { signCount } = checkAuthData(a.authenticatorData, exp);
  if ((signCount !== 0 || cred.signCount !== 0) && signCount <= cred.signCount) invalid('its counter did not rise (a cloned authenticator, or a replay)');
  if (!signatureHolds(cred.publicKey, a)) invalid('its signature does not verify');
  return signCount;
}

/** How a passkey's key is named in a library endorsement: `webauthn-es256 <SPKI DER, base64>`. */
export const PASSKEY_KEY_TYPE = 'webauthn-es256';
/** The origins a passkey endorsement may come from: a local page on this machine, on any port. */
const LOCAL_ORIGIN = /^http:\/\/localhost:[0-9]{1,5}$/;

/**
 * The challenge a passkey answers to endorse a library release (decision log §87, lib1): the SHA-256 of the
 * `library/endorsement` message for the SHA-256 of the exact release text and the public key of the AAS that signs
 * the library file. A passkey on `localhost` answers any local page, so a hostile one could ask it to endorse a text
 * of its choosing; binding the AAS key means such an endorsement holds only on a file that AAS signed (security
 * review of the console), and receivers trust the passkey and that key together.
 */
export function endorsementChallenge(text: string, integrityKey: string): Buffer {
  return sha256(message('library/endorsement', { passkey: true, textSha256: sha256(Buffer.from(text, 'utf8')).toString('hex'), integrityKey }));
}

/**
 * Checks a passkey's endorsement of a release text, as anyone receiving the library can: made on a local page
 * (`http://localhost:<port>`, rpId `localhost`), with the user present and verified, signed by the key named, for
 * this text and this AAS signing key. There is no counter to check here: the receiver has never seen this passkey.
 */
export function verifyEndorsement(publicKey: string, a: Omit<Assertion, 'credentialId'>, text: string, integrityKey: string): void {
  let data: unknown;
  try {
    data = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(a.clientDataJSON));
  } catch {
    return invalid('the client data is not JSON');
  }
  const origin = (data as { origin?: unknown }).origin;
  if (typeof origin !== 'string' || !LOCAL_ORIGIN.test(origin)) invalid('it was not made on a local page');
  const exp: Expectation = { origin, rpId: 'localhost', challenge: endorsementChallenge(text, integrityKey), requireUserVerification: true };
  checkClientData(a.clientDataJSON, 'webauthn.get', exp);
  checkAuthData(a.authenticatorData, exp);
  if (!signatureHolds(publicKey, a)) invalid('its signature does not verify');
}

function signatureHolds(publicKey: string, a: Omit<Assertion, 'credentialId'>): boolean {
  try {
    const key = createPublicKey({ key: Buffer.from(publicKey, 'base64url'), format: 'der', type: 'spki' });
    return cryptoVerify('sha256', Buffer.concat([a.authenticatorData, sha256(a.clientDataJSON)]), { key, dsaEncoding: 'der' }, a.signature);
  } catch {
    return false;
  }
}
