import { createHash, createPublicKey, verify as nodeVerify } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { AasFailure } from '../src/failure.js';
import { isAcceptablePoint, keyIdOf, publicKeyFromSeed, signBytes, signValue, verifyBytes, verifyValue } from '../src/crypto/ed25519.js';
import { ROLES, sign, verify } from '../src/crypto/signatures.js';

/**
 * Strict verification against signatures that plain OpenSSL accepts. Each forgery below is built from known
 * scalars and shown to be refused by the wall's verifier. OpenSSL 3.5.7 (Node 22) accepts both; OpenSSL 3.5.8
 * (Node 24) refuses them too, so on Node 22 the wall's own checks are the only defence.
 */
const OPENSSL_ACCEPTS_FORGERIES = process.versions.node.startsWith('22.');

const hex = (s: string) => Buffer.from(s, 'hex');
const L = (1n << 252n) + 27742317777372353535851937790883648493n;
const littleEndian = (b: Uint8Array) => BigInt(`0x${Buffer.from(b).reverse().toString('hex')}`);
function toLittleEndian(n: bigint): Buffer {
  const out = Buffer.alloc(32);
  for (let i = 0; i < 32; i += 1) {
    out[i] = Number(n & 0xffn);
    n >>= 8n;
  }
  return out;
}
/** The secret scalar RFC 8032 derives from a seed (clamped first half of SHA-512). */
function scalarOf(seed: Buffer): bigint {
  const h = createHash('sha512').update(seed).digest().subarray(0, 32);
  h[0] = (h[0] ?? 0) & 248;
  h[31] = ((h[31] ?? 0) & 127) | 64;
  return littleEndian(h);
}
const challenge = (r: Buffer, a: Buffer, m: Buffer) => littleEndian(createHash('sha512').update(Buffer.concat([r, a, m])).digest()) % L;
const opensslAccepts = (m: Buffer, sig: Buffer, pub: Buffer) =>
  nodeVerify(null, m, createPublicKey({ key: Buffer.concat([hex('302a300506032b6570032100'), pub]), format: 'der', type: 'spki' }), sig);

const SMALL_ORDER = [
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
];

describe('strict Ed25519 verification', () => {
  it.each(SMALL_ORDER)('refuses the small-order encoding %s', (encoding) => {
    expect(isAcceptablePoint(hex(encoding))).toBe(false);
  });

  it('refuses a signature under a small-order public key, which older OpenSSL accepts', () => {
    // With A of order 8 and k = H(R || A || M) divisible by 8, [k]A is the identity, so S = r satisfies [S]B = R + [k]A.
    const smallKey = hex(SMALL_ORDER[4] ?? '');
    const seed = Buffer.alloc(32, 7);
    const r = publicKeyFromSeed(seed);
    let m = Buffer.from('m0');
    for (let i = 1; challenge(r, smallKey, m) % 8n !== 0n; i += 1) m = Buffer.from(`m${String(i)}`);
    const forged = Buffer.concat([r, toLittleEndian(scalarOf(seed) % L)]);
    if (OPENSSL_ACCEPTS_FORGERIES) expect(opensslAccepts(m, forged, smallKey)).toBe(true);
    expect(verifyBytes(m, forged, smallKey)).toBe(false);
  });

  it('refuses a signature whose R is the identity, which older OpenSSL accepts', () => {
    // With R the identity, S = k·a satisfies [S]B = R + [k]A for A = [a]B.
    const seed = Buffer.alloc(32, 9);
    const a = publicKeyFromSeed(seed);
    const identity = hex(SMALL_ORDER[0] ?? '');
    const m = Buffer.from('hello');
    const forged = Buffer.concat([identity, toLittleEndian((challenge(identity, a, m) * scalarOf(seed)) % L)]);
    if (OPENSSL_ACCEPTS_FORGERIES) expect(opensslAccepts(m, forged, a)).toBe(true);
    expect(verifyBytes(m, forged, a)).toBe(false);
  });

  it('reads a signature only as exactly 128 lowercase hex characters', () => {
    const seed = Buffer.alloc(32, 1);
    const pub = publicKeyFromSeed(seed);
    const sig = signValue('token', { a: 1 }, seed);
    expect(verifyValue('token', { a: 1 }, sig, pub)).toBe(true);
    // Buffer.from(hex) stops at the first non-hex character, so trailing junk would otherwise be ignored.
    expect(verifyValue('token', { a: 1 }, `${sig}zz`, pub)).toBe(false);
    expect(verifyValue('token', { a: 1 }, sig.toUpperCase(), pub)).toBe(false);
  });

  it('explains a seed of the wrong length', () => {
    expect(() => signBytes(hex('00'), hex('00'))).toThrow('An Ed25519 seed is 32 bytes.');
  });
});

describe('signature roles, edges', () => {
  const seed = Buffer.alloc(32, 3);
  const pub = publicKeyFromSeed(seed);

  it('names the refused role', () => {
    try {
      sign('keyset' as never, {}, seed);
      expect.unreachable();
    } catch (e) {
      expect((e as AasFailure).details).toEqual({ role: 'keyset' });
    }
  });

  it('never verifies an Ed25519 signature for a role that uses another algorithm, even when the caller asks for it', () => {
    const forged = { alg: 'ed25519', role: 'keyset', keyId: keyIdOf(pub), value: signValue(ROLES.keyset.domain, { v: 1 }, seed) } as const;
    expect(verify('keyset' as never, { v: 1 }, forged, pub)).toBe(false);
  });
});

describe('key custody', () => {
  it('signs for callers that never see the seed, and keeps its own copy', async () => {
    const { seedCustody } = await import('../src/crypto/custody.js');
    const seed = Buffer.alloc(32, 5);
    const custody = seedCustody(seed);
    seed.fill(0);
    const sig = custody.sign('token', { a: 1 });
    expect(verify('token', { a: 1 }, sig, custody.publicKey('token'))).toBe(true);
    custody.publicKey('token').fill(0);
    expect(verify('token', { a: 1 }, sig, custody.publicKey('token'))).toBe(true);
    expect(Object.keys(custody).sort()).toEqual(['publicKey', 'sign', 'verifyKeys']);
  });

  it('signs each purpose with its own key, so one role\'s key cannot make another role\'s signature', async () => {
    const { KEY_NAMES, KEY_OF, restrictCustody, roleCustody } = await import('../src/crypto/custody.js');
    const seeds = Object.fromEntries(KEY_NAMES.map((k, i) => [k, Buffer.alloc(32, i + 1)])) as Record<(typeof KEY_NAMES)[number], Buffer>;
    const c = roleCustody(seeds);
    // Every Ed25519 role has a key, and the six keys differ.
    expect(Object.keys(KEY_OF).sort()).toEqual(Object.keys(ROLES).filter((r) => ROLES[r as keyof typeof ROLES].alg === 'ed25519').sort());
    expect(new Set(KEY_NAMES.map((k) => Buffer.from(c.publicKey(Object.entries(KEY_OF).find(([, v]) => v === k)?.[0] as 'token')).toString('hex'))).size).toBe(6);
    const sig = c.sign('token', { a: 1 });
    expect(verify('token', { a: 1 }, sig, c.publicKey('token'))).toBe(true);
    expect(verify('token', { a: 1 }, sig, c.publicKey('contract.award'))).toBe(false);
    expect(verify('contract.award', { a: 1 }, c.sign('contract.award', { a: 1 }), c.publicKey('contract.ack'))).toBe(true);
    // A component given only some roles can sign nothing else.
    const page = restrictCustody(c, ['ui.listener', 'approval.decision']);
    expect(verify('ui.listener', { a: 1 }, page.sign('ui.listener', { a: 1 }), page.publicKey('ui.listener'))).toBe(true);
    expect(() => page.sign('contract.award', { a: 1 })).toThrow('may not sign contract.award');
  });
});
