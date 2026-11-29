import { createPrivateKey, createPublicKey, generateKeyPairSync, sign as nodeSign, verify as nodeVerify } from 'node:crypto';
import type { Json } from '../json.js';
import type { Domain } from '../canonical/domain.js';
import { message, sha256Hex } from '../canonical/domain.js';

/**
 * Ed25519 (RFC 8032, pure) with strict verification (docs/specs/signatures.md, ADR 0005). OpenSSL does the
 * curve arithmetic; this module adds the checks OpenSSL leaves out: canonical encodings, S below the group
 * order, and no small-order public keys or R values. Everything is raw bytes in, lowercase hex out.
 */

/** The group order L = 2^252 + 27742317777372353535851937790883648493. */
const L = (1n << 252n) + 27742317777372353535851937790883648493n;
/** The field prime p = 2^255 - 19. */
const P = (1n << 255n) - 19n;

/** Encodings of the eight small-order points (both sign variants where they differ). */
const SMALL_ORDER = new Set([
  '0100000000000000000000000000000000000000000000000000000000000000',
  'ecffffffffffffffffffffffffffffffffffffffffffffffffffffffffffff7f',
  '0000000000000000000000000000000000000000000000000000000000000000',
  '0000000000000000000000000000000000000000000000000000000000000080',
  'c7176a703d4dd84fba3c0b760d10670f2a2053fa2c39ccc64ec7fd7792ac037a',
  'c7176a703d4dd84fba3c0b760d10670f2a2053fa2c39ccc64ec7fd7792ac03fa',
  '26e8958fc2b227b045c3f489f2ef98f0d5dfac05d3c63339b13802886d53fc05',
  '26e8958fc2b227b045c3f489f2ef98f0d5dfac05d3c63339b13802886d53fc85',
  'ecffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffff',
  '0100000000000000000000000000000000000000000000000000000000000080',
]);

export type KeyPair = { publicKey: Buffer; privateKey: Buffer };

function littleEndian(bytes: Uint8Array): bigint {
  return BigInt(`0x${Buffer.from(bytes).reverse().toString('hex')}`);
}

/** A point encoding is acceptable if its y coordinate is canonical (below p) and it is not of small order. */
export function isAcceptablePoint(encoded: Uint8Array): boolean {
  if (encoded.length !== 32) return false;
  if (SMALL_ORDER.has(Buffer.from(encoded).toString('hex'))) return false;
  const y = littleEndian(encoded) & ((1n << 255n) - 1n);
  return y < P;
}

export function keyIdOf(publicKey: Uint8Array): string {
  return sha256Hex(publicKey);
}

export function generateKeyPair(): KeyPair {
  const { publicKey, privateKey } = generateKeyPairSync('ed25519');
  // The raw key is the last 32 bytes of the SPKI and PKCS#8 encodings (RFC 8410).
  return {
    publicKey: publicKey.export({ type: 'spki', format: 'der' }).subarray(-32),
    privateKey: privateKey.export({ type: 'pkcs8', format: 'der' }).subarray(-32),
  };
}

/** SPKI and PKCS#8 wrappings for raw 32-byte Ed25519 keys (RFC 8410). */
const SPKI_PREFIX = Buffer.from('302a300506032b6570032100', 'hex');
const PKCS8_PREFIX = Buffer.from('302e020100300506032b657004220420', 'hex');

function privateKeyObject(seed: Uint8Array) {
  if (seed.length !== 32) throw new RangeError('An Ed25519 seed is 32 bytes.');
  return createPrivateKey({ key: Buffer.concat([PKCS8_PREFIX, seed]), format: 'der', type: 'pkcs8' });
}

/** The public key for a 32-byte seed. */
export function publicKeyFromSeed(seed: Uint8Array): Buffer {
  return createPublicKey(privateKeyObject(seed)).export({ type: 'spki', format: 'der' }).subarray(-32);
}

/** Signs raw bytes. Used directly only by the test vectors; everything else signs a domain message. */
export function signBytes(bytes: Uint8Array, seed: Uint8Array): Buffer {
  return nodeSign(null, bytes, privateKeyObject(seed));
}

/** Strict verification of raw bytes. Returns false, never throws, for anything malformed. */
export function verifyBytes(bytes: Uint8Array, signature: Uint8Array, publicKey: Uint8Array): boolean {
  if (signature.length !== 64 || !isAcceptablePoint(publicKey)) return false;
  if (!isAcceptablePoint(signature.subarray(0, 32))) return false;
  if (littleEndian(signature.subarray(32)) >= L) return false;
  // OpenSSL accepts any 32-byte Ed25519 public key and simply fails verification for a point not on the
  // curve, so no exception path is needed here.
  const key = createPublicKey({ key: Buffer.concat([SPKI_PREFIX, publicKey]), format: 'der', type: 'spki' });
  return nodeVerify(null, bytes, key, signature);
}

export function signValue(domain: Domain, value: Json, seed: Uint8Array): string {
  return signBytes(message(domain, value), seed).toString('hex');
}

export function verifyValue(domain: Domain, value: Json, signatureHex: string, publicKey: Uint8Array): boolean {
  if (!/^[0-9a-f]{128}$/.test(signatureHex)) return false;
  return verifyBytes(message(domain, value), Buffer.from(signatureHex, 'hex'), publicKey);
}
