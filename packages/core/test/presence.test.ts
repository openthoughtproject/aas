import { generateKeyPairSync } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { AasFailure } from '../src/failure.js';
import { decodeCbor } from '../src/presence/cbor.js';
import { cleanTerminal } from '../src/presence/approvals.js';
import type { Expectation, PasskeyCredential } from '../src/presence/webauthn.js';
import { endorsementChallenge, presenceChallenge, registerPasskey, verifyAssertion, verifyEndorsement } from '../src/presence/webauthn.js';
import type { CborIn } from '../../../test/support/authenticator.js';
import { cbor, sha256, softwareAuthenticator } from '../../../test/support/authenticator.js';

const origin = 'http://localhost:47123';
const rpId = 'localhost';
const authenticator = () => softwareAuthenticator(origin, rpId);

function reason(fn: () => unknown): string {
  try {
    fn();
  } catch (e) {
    return (e as AasFailure).message;
  }
  return 'accepted';
}

const expectFor = (challenge: Uint8Array, uv = true): Expectation => ({ origin, rpId, challenge, requireUserVerification: uv });

describe('passkey registration', () => {
  it('registers an ES256 passkey with none attestation', () => {
    const a = authenticator();
    const challenge = Buffer.alloc(32, 1);
    const r = a.create(challenge);
    const cred = registerPasskey(r.attestationObject, r.clientDataJSON, expectFor(challenge));
    expect(cred.id).toBe(a.credentialId.toString('base64url'));
    expect(cred.signCount).toBe(0);
  });

  it('refuses another challenge, origin, attestation format, or no created credential', () => {
    const a = authenticator();
    const challenge = Buffer.alloc(32, 1);
    const r = a.create(challenge);
    expect(reason(() => registerPasskey(r.attestationObject, r.clientDataJSON, expectFor(Buffer.alloc(32, 2))))).toContain('different challenge');
    expect(reason(() => registerPasskey(r.attestationObject, r.clientDataJSON, { ...expectFor(challenge), origin: 'http://localhost:1' }))).toContain('another origin');
    const packed = a.create(challenge, { fmt: 'packed' });
    expect(reason(() => registerPasskey(packed.attestationObject, packed.clientDataJSON, expectFor(challenge)))).toContain('"none" attestation');
    const noCredential = a.create(challenge, { flags: 0x05 });
    expect(reason(() => registerPasskey(noCredential.attestationObject, noCredential.clientDataJSON, expectFor(challenge)))).toContain('no credential was created');
  });
});

describe('presence proofs', () => {
  const requestHash = 'ab'.repeat(32);

  function registered() {
    const a = authenticator();
    const c = Buffer.alloc(32, 9);
    const r = a.create(c);
    return { a, cred: registerPasskey(r.attestationObject, r.clientDataJSON, expectFor(c)) };
  }

  it('accepts a proof for exactly this request and decision, and the counter rises', () => {
    const { a, cred } = registered();
    const challenge = presenceChallenge('req-1', requestHash, 'approve');
    expect(verifyAssertion(cred, a.get(challenge), expectFor(challenge))).toBe(1);
  });

  it('never lets a proof for one request or decision count for another', () => {
    const { a, cred } = registered();
    const approve = presenceChallenge('req-1', requestHash, 'approve');
    const proof = a.get(approve);
    for (const other of [presenceChallenge('req-1', requestHash, 'deny'), presenceChallenge('req-2', requestHash, 'approve'), presenceChallenge('req-1', 'cd'.repeat(32), 'approve')]) {
      expect(reason(() => verifyAssertion(cred, proof, expectFor(other)))).toContain('different challenge');
    }
  });

  it('refuses no presence, no verification when required, another site, a replayed counter, a forged signature, and another passkey', () => {
    const { a, cred } = registered();
    const ch = presenceChallenge('req-1', requestHash, 'approve');
    expect(reason(() => verifyAssertion(cred, a.get(ch, { flags: 0x04 }), expectFor(ch)))).toContain('no user was present');
    expect(reason(() => verifyAssertion(cred, a.get(ch, { flags: 0x01 }), expectFor(ch)))).toContain('not verified');
    expect(verifyAssertion(cred, a.get(ch, { flags: 0x01 }), expectFor(ch, false))).toBeGreaterThan(0);
    expect(reason(() => verifyAssertion(cred, a.get(ch, { origin: 'http://evil.example' }), expectFor(ch)))).toContain('another origin');
    expect(reason(() => verifyAssertion(cred, a.get(ch), { ...expectFor(ch), rpId: 'example.com' }))).toContain('another site');
    const used: PasskeyCredential = { ...cred, signCount: 5 };
    expect(reason(() => verifyAssertion(used, a.get(ch, { count: 5 }), expectFor(ch)))).toContain('counter did not rise');
    const proof = a.get(ch);
    expect(reason(() => verifyAssertion(cred, { ...proof, signature: Buffer.from(proof.signature).fill(1, 10, 12) }, expectFor(ch)))).toContain('signature does not verify');
    expect(reason(() => verifyAssertion(cred, { ...proof, credentialId: 'other' }, expectFor(ch)))).toContain('another passkey');
    expect(reason(() => verifyAssertion(cred, { ...proof, clientDataJSON: Buffer.from('nope') }, expectFor(ch)))).toContain('not JSON');
    expect(reason(() => verifyAssertion(cred, { ...proof, authenticatorData: Buffer.alloc(10) }, expectFor(ch)))).toContain('too short');
  });

  it('accepts a passkey whose counter is always 0 (synced passkeys)', () => {
    const { a, cred } = registered();
    const ch = presenceChallenge('req-1', requestHash, 'approve');
    expect(verifyAssertion(cred, a.get(ch, { count: 0 }), expectFor(ch))).toBe(0);
  });
});

describe('strict CBOR', () => {
  it.each([
    ['trailing bytes', Buffer.from([0x01, 0x02]), 'trailing bytes'],
    ['an indefinite length', Buffer.from([0x5f]), 'indefinite'],
    ['a float', Buffer.from([0xf9, 0, 0]), 'float'],
    ['a duplicate key', Buffer.from([0xa2, 0x01, 0x01, 0x01, 0x02]), 'duplicate'],
    ['a byte-string key', Buffer.from([0xa1, 0x40, 0x01]), 'neither an integer nor text'],
    ['a short string', Buffer.from([0x45, 1, 2]), 'ends early'],
    ['invalid UTF-8', Buffer.from([0x61, 0xff]), ''],
  ])('refuses %s', (_name, bytes, why) => {
    expect(() => decodeCbor(bytes)).toThrow(why);
  });

  it('reads integers, strings, arrays and maps', () => {
    expect(decodeCbor(Buffer.from([0x83, 0x00, 0x20, 0x62, 0x68, 0x69]))).toEqual([0, -1, 'hi']);
    expect(decodeCbor(Buffer.from([0x19, 0x01, 0x00]))).toBe(256);
    expect(decodeCbor(Buffer.from([0x1b, 0, 0, 0, 0, 0, 0, 1, 0]))).toBe(256);
    expect(() => decodeCbor(Buffer.from([0x1b, 0xff, 0, 0, 0, 0, 0, 0, 0]))).toThrow('too large');
  });
});

describe('malformed registrations and proofs', () => {
  const challenge = Buffer.alloc(32, 3);
  const client = Buffer.from(JSON.stringify({ type: 'webauthn.create', challenge: challenge.toString('base64url'), origin }));
  const rpHash = sha256(Buffer.from(rpId));
  const authWith = (flags: number, rest: Buffer) => Buffer.concat([rpHash, Buffer.from([flags]), Buffer.alloc(4), rest]);
  const attested = (cose: CborIn, idLength = 32) => Buffer.concat([Buffer.alloc(16), Buffer.from([idLength >> 8, idLength & 0xff]), Buffer.alloc(Math.min(idLength, 64), 1), cbor(cose)]);
  const att = (fields: [string, CborIn][]) => cbor(new Map<string, CborIn>(fields));
  const register = (attestation: Buffer, data = client) => reason(() => registerPasskey(attestation, data, expectFor(challenge)));
  const goodCose = (): Map<number | string, CborIn> => {
    const jwk = generateKeyPairSync('ec', { namedCurve: 'P-256' }).publicKey.export({ format: 'jwk' });
    return new Map<number | string, CborIn>([[1, 2], [3, -7], [-1, 1], [-2, Buffer.from(jwk.x ?? '', 'base64url')], [-3, Buffer.from(jwk.y ?? '', 'base64url')]]);
  };

  it.each([
    ['an attestation that is not a map', () => cbor([1]), 'not a map'],
    ['no authenticator data', () => att([['fmt', 'none'], ['attStmt', new Map()]]), 'no authenticator data'],
    ['an attestation statement that is not empty', () => att([['fmt', 'none'], ['attStmt', new Map([['x', 1]])], ['authData', authWith(0x45, attested(goodCose()))]]), '"none" attestation'],
    ['extensions', () => att([['fmt', 'none'], ['attStmt', new Map()], ['authData', authWith(0xc5, attested(goodCose()))]]), 'extensions are not accepted'],
    ['a credential id that is too short', () => att([['fmt', 'none'], ['attStmt', new Map()], ['authData', authWith(0x45, attested(goodCose(), 8))]]), 'credential id is malformed'],
    ['a credential id longer than the data', () => att([['fmt', 'none'], ['attStmt', new Map()], ['authData', authWith(0x45, attested(goodCose(), 500))]]), 'credential id is malformed'],
    ['a key that is not a COSE map', () => att([['fmt', 'none'], ['attStmt', new Map()], ['authData', authWith(0x45, attested([1]))]]), 'not a COSE key'],
    ['an RSA key', () => att([['fmt', 'none'], ['attStmt', new Map()], ['authData', authWith(0x45, attested(new Map<number | string, CborIn>([...goodCose(), [3, -257]])))]]), 'only ES256'],
    ['short coordinates', () => att([['fmt', 'none'], ['attStmt', new Map()], ['authData', authWith(0x45, attested(new Map<number | string, CborIn>([...goodCose(), [-2, Buffer.alloc(31)]])))]]), 'malformed'],
    ['a point off the curve', () => att([['fmt', 'none'], ['attStmt', new Map()], ['authData', authWith(0x45, attested(new Map<number | string, CborIn>([...goodCose(), [-2, Buffer.alloc(32, 1)], [-3, Buffer.alloc(32, 1)]])))]]), 'not a point on P-256'],
  ])('refuses %s', (_name, make, why) => {
    expect(register(make())).toContain(why);
  });

  it('refuses a cross-origin frame and the wrong ceremony', () => {
    const r = authenticator().create(challenge);
    const cross = Buffer.from(JSON.stringify({ type: 'webauthn.create', challenge: challenge.toString('base64url'), origin, crossOrigin: true }));
    expect(register(r.attestationObject, cross)).toContain('cross-origin');
    const get = Buffer.from(JSON.stringify({ type: 'webauthn.get', challenge: challenge.toString('base64url'), origin }));
    expect(register(r.attestationObject, get)).toContain('not a webauthn.create');
  });

  it('refuses a signature that is not even DER', () => {
    const a = authenticator();
    const r = a.create(challenge);
    const cred = registerPasskey(r.attestationObject, r.clientDataJSON, expectFor(challenge));
    const proof = a.get(challenge);
    expect(reason(() => verifyAssertion(cred, { ...proof, signature: Buffer.from([0x30, 0x01]) }, expectFor(challenge)))).toContain('signature does not verify');
  });
});

describe('strict CBOR limits', () => {
  it('reads four-byte lengths and refuses depth and size beyond the limits', () => {
    expect(decodeCbor(Buffer.from([0x1a, 0, 1, 0, 0]))).toBe(65536);
    expect(decodeCbor(Buffer.from([0x18, 200]))).toBe(200);
    expect(() => decodeCbor(Buffer.from([0x81, 0x81, 0x81, 0x81, 0x81, 0x81, 0x81, 0x81, 0x81, 0x00]))).toThrow('nested too deeply');
    expect(() => decodeCbor(Buffer.concat([Buffer.from([0x99, 0x01, 0x01]), Buffer.alloc(257)]))).toThrow('too many items');
    expect(() => decodeCbor(Buffer.concat([Buffer.from([0xb9, 0x01, 0x01]), Buffer.alloc(514)]))).toThrow('too many items');
    expect(() => decodeCbor(Buffer.from([0x1c]))).toThrow('reserved length');
    expect(() => decodeCbor(Buffer.from([0x19, 0x01]))).toThrow('ends early');
  });
});

describe('cleaning what the human is shown', () => {
  it('removes escape sequences, controls, bidirectional overrides and zero-width characters, keeping lines and tabs', async () => {
    const { cleanView, MAX_VIEW } = await import('../src/presence/approvals.js');
    expect(cleanView('a\u001b[31mred\u001b[0m b')).toBe('ared b');
    expect(cleanView('t\u001b]0;title\u0007x')).toBe('tx');
    expect(cleanView('line1\nline2\tx\u0000\u0007\u009b')).toBe('line1\nline2\tx');
    expect(cleanView('pay‮exe.txt​﻿')).toBe('payexe.txt');
    expect(cleanView('é')).toBe('é');
    expect(cleanView('x'.repeat(MAX_VIEW + 10))).toHaveLength(MAX_VIEW);
  });
});

describe('text printed to a terminal', () => {
  it('loses escape sequences, control and invisible characters, but no length, lines or tabs', () => {
    const long = `${'x'.repeat(10_000)}\n\tend`;
    expect(cleanTerminal(`\u001b[31mred\u001b[0m \u001b]0;title\u0007ok\u202e\u200b\r${long}`)).toBe(`red ok${long}`);
  });
});

describe('endorsing a library release with a passkey', () => {
  const text = '{"body":{"name":"tools"},"releaseVersion":"1.0.0"}';
  const aas = Buffer.alloc(32, 5).toString('base64');
  function keyed() {
    const a = authenticator();
    const c = Buffer.alloc(32, 3);
    const r = a.create(c);
    return { a, key: registerPasskey(r.attestationObject, r.clientDataJSON, expectFor(c)).publicKey };
  }

  it('holds for exactly this text, made on a local page on any port, by the key named', () => {
    const { a, key } = keyed();
    const proof = a.get(endorsementChallenge(text, aas));
    expect(reason(() => { verifyEndorsement(key, proof, text, aas); })).toBe('accepted');
    expect(reason(() => { verifyEndorsement(key, a.get(endorsementChallenge(text, aas), { origin: 'http://localhost:9' }), text, aas); })).toBe('accepted');
    expect(endorsementChallenge(text, aas).equals(presenceChallenge('x', 'ab'.repeat(32), 'approve'))).toBe(false);
  });

  it('refuses another text, a page elsewhere, no presence or verification, another key, and malformed client data', () => {
    const { a, key } = keyed();
    const ch = endorsementChallenge(text, aas);
    expect(reason(() => { verifyEndorsement(key, a.get(ch), `${text} `, aas); })).toContain('different challenge');
    // Bound to the AAS key that signs the file: under another, it does not hold.
    expect(reason(() => { verifyEndorsement(key, a.get(ch), text, Buffer.alloc(32, 6).toString('base64')); })).toContain('different challenge');
    expect(reason(() => { verifyEndorsement(key, a.get(ch, { origin: 'https://evil.example' }), text, aas); })).toContain('not made on a local page');
    expect(reason(() => { verifyEndorsement(key, a.get(ch, { flags: 0x04 }), text, aas); })).toContain('no user was present');
    expect(reason(() => { verifyEndorsement(key, a.get(ch, { flags: 0x01 }), text, aas); })).toContain('not verified');
    expect(reason(() => { verifyEndorsement(keyed().key, a.get(ch), text, aas); })).toContain('does not verify');
    expect(reason(() => { verifyEndorsement('not-a-key', a.get(ch), text, aas); })).toContain('does not verify');
    expect(reason(() => { verifyEndorsement(key, { ...a.get(ch), clientDataJSON: Buffer.from([0xff]) }, text, aas); })).toContain('not JSON');
  });
});
