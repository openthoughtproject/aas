import { describe, expect, it } from 'vitest';
import { FIXED_DOMAINS } from '../src/canonical/domain.js';
import type { Domain } from '../src/canonical/domain.js';
import {
  generateKeyPair, isAcceptablePoint, keyIdOf, publicKeyFromSeed, signBytes, signValue, verifyBytes, verifyValue,
} from '../src/crypto/ed25519.js';
import { ROLES, isEd25519Role, sign, verify } from '../src/crypto/signatures.js';
import { KEY_NAMES, restrictCustody, roleCustody } from '../src/crypto/custody.js';

const hex = (s: string) => Buffer.from(s, 'hex');

// RFC 8032 §7.1, tests 1–3.
const VECTORS = [
  {
    seed: '9d61b19deffd5a60ba844af492ec2cc44449c5697b326919703bac031cae7f60',
    pub: 'd75a980182b10ab7d54bfed3c964073a0ee172f3daa62325af021a68f707511a',
    msg: '',
    sig: 'e5564300c360ac729086e2cc806e828a84877f1eb8e5d974d873e065224901555fb8821590a33bacc61e39701cf9b46bd25bf5f0595bbe24655141438e7a100b',
  },
  {
    seed: '4ccd089b28ff96da9db6c346ec114e0f5b8a319f35aba624da8cf6ed4fb8a6fb',
    pub: '3d4017c3e843895a92b70aa74d1b7ebc9c982ccf2ec4968cc0cd55f12af4660c',
    msg: '72',
    sig: '92a009a9f0d4cab8720e820b5f642540a2b27b5416503f8fb3762223ebdb69da085ac1e43e15996e458f3613d0f11d8c387b2eaeb4302aeeb00d291612bb0c00',
  },
  {
    seed: 'c5aa8df43f9f837bedb7442f31dcb7b166d38535076f094b85ce3a2e0b4458f7',
    pub: 'fc51cd8e6218a1a38da47ed00230f0580816ed13ba3303ac5deb911548908025',
    msg: 'af82',
    sig: '6291d657deec24024827e69c3abe01a30ce548a284743a445e3680d7db5ac3ac18ff9b538d16f290ae67f760984dc6594a7c15e9716ed28dc027beceea1ec40a',
  },
];

describe('Ed25519 (RFC 8032 vectors)', () => {
  it.each(VECTORS)('derives, signs and verifies vector with message "$msg"', ({ seed, pub, msg, sig }) => {
    expect(publicKeyFromSeed(hex(seed)).toString('hex')).toBe(pub);
    expect(signBytes(hex(msg), hex(seed)).toString('hex')).toBe(sig);
    expect(verifyBytes(hex(msg), hex(sig), hex(pub))).toBe(true);
  });

  it('rejects a signature over a different message or from a different key', () => {
    const [a, b] = VECTORS as [(typeof VECTORS)[0], (typeof VECTORS)[0]];
    expect(verifyBytes(hex('00'), hex(a.sig), hex(a.pub))).toBe(false);
    expect(verifyBytes(hex(a.msg), hex(a.sig), hex(b.pub))).toBe(false);
  });

  it('rejects a non-canonical S (S + L), which plain OpenSSL verification would also refuse', () => {
    const v = VECTORS[0] as (typeof VECTORS)[0];
    const sig = hex(v.sig);
    const L = (1n << 252n) + 27742317777372353535851937790883648493n;
    let s = 0n;
    for (let i = 63; i >= 32; i -= 1) s = (s << 8n) | BigInt(sig[i] ?? 0);
    let bumped = s + L;
    const out = Buffer.from(sig);
    for (let i = 32; i < 64; i += 1) {
      out[i] = Number(bumped & 0xffn);
      bumped >>= 8n;
    }
    expect(verifyBytes(hex(v.msg), out, hex(v.pub))).toBe(false);
  });

  it('rejects small-order and non-canonical public keys and R values, and malformed lengths', () => {
    const v = VECTORS[0] as (typeof VECTORS)[0];
    const identity = hex('0100000000000000000000000000000000000000000000000000000000000000');
    const nonCanonical = hex('edffffffffffffffffffffffffffffffffffffffffffffffffffffffffffff7f');
    expect(isAcceptablePoint(identity)).toBe(false);
    expect(isAcceptablePoint(nonCanonical)).toBe(false);
    expect(isAcceptablePoint(hex(v.pub))).toBe(true);
    expect(isAcceptablePoint(hex('00'))).toBe(false);
    expect(verifyBytes(hex(v.msg), hex(v.sig), identity)).toBe(false);
    const smallR = Buffer.concat([identity, hex(v.sig).subarray(32)]);
    expect(verifyBytes(hex(v.msg), smallR, hex(v.pub))).toBe(false);
    expect(verifyBytes(hex(v.msg), hex(v.sig).subarray(0, 63), hex(v.pub))).toBe(false);
  });

  it('returns false for a canonical encoding that is not on the curve', () => {
    // A canonical, non-small-order y whose x does not exist on the curve.
    const offCurve = hex('0200000000000000000000000000000000000000000000000000000000000000');
    const v = VECTORS[0] as (typeof VECTORS)[0];
    expect(verifyBytes(hex(v.msg), hex(v.sig), offCurve)).toBe(false);
  });

  it('refuses a seed of the wrong length', () => {
    expect(() => publicKeyFromSeed(hex('00'))).toThrow(RangeError);
  });

  it('generates fresh key pairs that sign and verify domain messages', () => {
    const { publicKey, privateKey } = generateKeyPair();
    expect(publicKey).toHaveLength(32);
    expect(publicKeyFromSeed(privateKey).equals(publicKey)).toBe(true);
    const sig = signValue('token', { a: 1 }, privateKey);
    expect(verifyValue('token', { a: 1 }, sig, publicKey)).toBe(true);
    expect(verifyValue('token', { a: 2 }, sig, publicKey)).toBe(false);
    expect(verifyValue('token', { a: 1 }, 'not-hex', publicKey)).toBe(false);
    expect(keyIdOf(publicKey)).toMatch(/^[0-9a-f]{64}$/);
  });

  it('never verifies a signature made for one domain in any other domain', () => {
    const { publicKey, privateKey } = generateKeyPair();
    const domains: Domain[] = [...FIXED_DOMAINS, 'record/contract', 'manifest/tool'];
    for (const signed of domains) {
      const sig = signValue(signed, { same: 'value' }, privateKey);
      for (const other of domains) expect(verifyValue(other, { same: 'value' }, sig, publicKey)).toBe(other === signed);
    }
  });
});

describe('signatures and roles', () => {
  const { publicKey, privateKey } = generateKeyPair();
  const value = { contractId: 'c1', termsHash: 'ab' };

  it('signs with the role\'s domain and verifies only for that role', () => {
    const sig = sign('contract.ack', value, privateKey);
    expect(sig).toMatchObject({ alg: 'ed25519', role: 'contract.ack', keyId: keyIdOf(publicKey) });
    expect(verify('contract.ack', value, sig, publicKey)).toBe(true);
    // Same key, same value, different role: different bytes, and no cross-verification.
    const countersign = sign('contract.countersign', value, privateKey);
    expect(countersign.value).not.toBe(sig.value);
    expect(verify('contract.countersign', value, sig, publicKey)).toBe(false);
    expect(verify('contract.countersign', value, { ...sig, role: 'contract.countersign' }, publicKey)).toBe(false);
  });

  it('refuses a wrong key id, a wrong algorithm, a non-Ed25519 role or a tampered value', () => {
    const sig = sign('token', value, privateKey);
    const other = generateKeyPair();
    expect(verify('token', value, { ...sig, keyId: keyIdOf(other.publicKey) }, publicKey)).toBe(false);
    expect(verify('token', value, sig, other.publicKey)).toBe(false);
    expect(verify('token', value, { ...sig, alg: 'webauthn-es256' }, publicKey)).toBe(false);
    expect(verify('token', value, { ...sig, role: 'release' }, publicKey)).toBe(false);
    expect(verify('token', { ...value, termsHash: 'cd' }, sig, publicKey)).toBe(false);
  });

  it('refuses to make an Ed25519 signature for a role that uses another algorithm, or an unknown role', () => {
    expect(() => sign('keyset' as never, value, privateKey)).toThrow('not signed with Ed25519');
    expect(() => sign('toString' as never, value, privateKey)).toThrow('not signed with Ed25519');
  });

  it('has a closed role table where every Ed25519 role has its own domain', () => {
    const ed = (Object.keys(ROLES) as (keyof typeof ROLES)[]).filter(isEd25519Role);
    expect(ed).toContain('audit.checkpoint');
    expect(isEd25519Role('approval.presence')).toBe(false);
    expect(isEd25519Role('release')).toBe(false);
    const domains = Object.values(ROLES).map((r) => r.domain);
    expect(new Set(domains).size).toBe(domains.length);
  });
});

describe('a keyring', () => {
  it('verifies a signature with the key it names, among the current key and those rotated out, and with no other', () => {
    const oldSeed = generateKeyPair().privateKey;
    const newSeed = generateKeyPair().privateKey;
    const before = sign('audit.checkpoint', { n: 1 }, oldSeed);
    const after = sign('audit.checkpoint', { n: 2 }, newSeed);
    const ring = [publicKeyFromSeed(newSeed), publicKeyFromSeed(oldSeed)];
    expect(verify('audit.checkpoint', { n: 1 }, before, ring)).toBe(true);
    expect(verify('audit.checkpoint', { n: 2 }, after, ring)).toBe(true);
    // A key not on the ring, or a signature over something else, does not verify.
    expect(verify('audit.checkpoint', { n: 1 }, before, [publicKeyFromSeed(newSeed)])).toBe(false);
    expect(verify('audit.checkpoint', { n: 3 }, after, ring)).toBe(false);
    expect(verify('audit.checkpoint', { n: 1 }, before, [])).toBe(false);
    // Role custody carries retired keys after the current one.
    const c = roleCustody(Object.fromEntries(KEY_NAMES.map((k) => [k, newSeed])) as never, { audit: [publicKeyFromSeed(oldSeed)] });
    expect(c.verifyKeys('audit.checkpoint').map((k) => Buffer.from(k).toString('hex'))).toEqual(ring.map((k) => Buffer.from(k).toString('hex')));
    expect(c.verifyKeys('token').length).toBe(1);
    expect(restrictCustody(c, ['ui.listener']).verifyKeys('audit.checkpoint').length).toBe(2);
  });
});
