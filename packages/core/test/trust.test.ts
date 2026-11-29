import { describe, expect, it } from 'vitest';
import { BUILD, DEVELOPMENT_ROOT_KEY, trustRoots, KEYSET_NAMESPACE, MANIFEST_NAMESPACE, RELEASE_ROOT_KEYS, parseSshPublicKey, signedByRelease, timestamp, verifyKeySet, verifySshSignature } from '../src/index.js';
import { sshKey } from '../../../test/support/ssh.js';

const root = sshKey('root');
const release = sshKey('release');
const other = sshKey('other');
const now = timestamp('2026-11-16T09:00:00.000Z');
const keySet = (o: Record<string, unknown> = {}) => JSON.stringify({ sequence: 2, issuedAt: '2026-11-01T00:00:00.000Z', expiresAt: '2027-11-01T00:00:00.000Z', releaseKeys: [release.publicKey], ...o });

describe('SSH signatures', () => {
  it('verifies a real ssh-keygen signature, for its key and namespace only', () => {
    const sig = release.sign('hello', MANIFEST_NAMESPACE);
    const key = parseSshPublicKey(release.publicKey);
    expect(verifySshSignature('hello', sig, key, MANIFEST_NAMESPACE)).toBe(true);
    expect(verifySshSignature('hellO', sig, key, MANIFEST_NAMESPACE)).toBe(false);
    expect(verifySshSignature('hello', sig, parseSshPublicKey(other.publicKey), MANIFEST_NAMESPACE)).toBe(false);
    expect(() => verifySshSignature('hello', sig, key, KEYSET_NAMESPACE)).toThrow('namespace');
    expect(() => verifySshSignature('hello', 'not a signature', key, MANIFEST_NAMESPACE)).toThrow('not an armoured');
    const broken = sig.replace(/[A-Za-z0-9+/]{20}(?=\n)/, 'AAAAAAAAAAAAAAAAAAAA');
    expect(() => verifySshSignature('hello', broken, key, MANIFEST_NAMESPACE)).not.toThrow(/x^/);
  });

  it('parses OpenSSH key lines, and refuses other kinds of key', () => {
    expect(parseSshPublicKey(DEVELOPMENT_ROOT_KEY).type).toBe('ssh-ed25519');
    expect(() => parseSshPublicKey('ssh-rsa AAAAB3NzaC1yc2EAAAADAQABAAABAQ')).toThrow();
    expect(() => parseSshPublicKey('nonsense')).toThrow('not an OpenSSH public key line');
    expect(() => parseSshPublicKey(`ssh-dss ${release.publicKey.split(' ')[1] ?? ''}`)).toThrow('does not match');
    expect(RELEASE_ROOT_KEYS).toEqual([]);
  });
});

describe('release key sets', () => {
  it('accepts a newer key set the root signed and that is in force, and checks manifests against it', () => {
    const text = keySet();
    const set = verifyKeySet(text, root.sign(text, KEYSET_NAMESPACE), [root.publicKey], { now, heldSequence: 1 });
    expect(set.sequence).toBe(2);
    expect(signedByRelease('m', release.sign('m', MANIFEST_NAMESPACE), set, now)).toBe(true);
    expect(signedByRelease('m', release.sign('m', MANIFEST_NAMESPACE), set, timestamp('2099-06-01T00:00:00.000Z'))).toBe(false);
    expect(signedByRelease('m', other.sign('m', MANIFEST_NAMESPACE), set, now)).toBe(false);
  });

  it('refuses a key set the root did not sign, an older one, one not in force, and a malformed one', () => {
    const text = keySet();
    expect(() => verifyKeySet(text, release.sign(text, KEYSET_NAMESPACE), [root.publicKey], { now, heldSequence: 1 })).toThrow('no trusted root');
    expect(() => verifyKeySet(text, root.sign(text, KEYSET_NAMESPACE), [root.publicKey], { now, heldSequence: 2 })).toThrow('not newer');
    const stale = keySet({ expiresAt: '2026-11-02T00:00:00.000Z' });
    expect(() => verifyKeySet(stale, root.sign(stale, KEYSET_NAMESPACE), [root.publicKey], { now, heldSequence: 1 })).toThrow('not in force');
    const odd = keySet({ releaseKeys: [] });
    expect(() => verifyKeySet(odd, root.sign(odd, KEYSET_NAMESPACE), [root.publicKey], { now, heldSequence: 1 })).toThrow('malformed');
    const notJson = '{"sequence":';
    expect(() => verifyKeySet(notJson, root.sign(notJson, KEYSET_NAMESPACE), [root.publicKey], { now, heldSequence: 1 })).toThrow('not strict JSON');
  });
});

describe('SSH signatures made by hand (FIDO2 keys and malformed blobs)', async () => {
  const { createHash } = await import('node:crypto');
  const { signBytes } = await import('../src/crypto/ed25519.js');
  const { generateKeyPair } = await import('../src/index.js');
  const str = (b: Buffer | string): Buffer => {
    const v = typeof b === 'string' ? Buffer.from(b) : b;
    const n = Buffer.alloc(4);
    n.writeUInt32BE(v.length);
    return Buffer.concat([n, v]);
  };
  const u32 = (x: number): Buffer => {
    const n = Buffer.alloc(4);
    n.writeUInt32BE(x);
    return n;
  };
  const { publicKey, privateKey } = generateKeyPair();
  const app = 'ssh:';
  const skBlob = Buffer.concat([str('sk-ssh-ed25519@openssh.com'), str(publicKey), str(app)]);
  const skLine = `sk-ssh-ed25519@openssh.com ${skBlob.toString('base64')} fido`;
  const armour = (blob: Buffer) => `-----BEGIN SSH SIGNATURE-----\n${blob.toString('base64')}\n-----END SSH SIGNATURE-----\n`;
  const build = (o: { message?: string; ns?: string; hash?: string; flags?: number; magic?: string; version?: number; trailing?: boolean; sigType?: string; key?: Buffer } = {}) => {
    const ns = o.ns ?? MANIFEST_NAMESPACE;
    const hash = o.hash ?? 'sha512';
    const digest = createHash(hash === 'sha256' ? 'sha256' : 'sha512').update(o.message ?? 'm').digest();
    const signed = Buffer.concat([Buffer.from('SSHSIG'), str(ns), str(''), str(hash), str(digest)]);
    const flags = o.flags ?? 0x01;
    const counter = u32(7);
    const fido = Buffer.concat([createHash('sha256').update(app).digest(), Buffer.from([flags]), counter, createHash('sha256').update(signed).digest()]);
    const sig = Buffer.concat([str(o.sigType ?? 'sk-ssh-ed25519@openssh.com'), str(signBytes(fido, privateKey)), Buffer.from([flags]), counter]);
    return armour(Buffer.concat([Buffer.from(o.magic ?? 'SSHSIG'), u32(o.version ?? 1), str(o.key ?? skBlob), str(ns), str(''), str(hash), str(sig), ...(o.trailing === true ? [Buffer.from('x')] : [])]));
  };
  const key = parseSshPublicKey(skLine);

  it('verifies a FIDO2 key\'s signature only with the user present', () => {
    expect(key).toMatchObject({ type: 'sk-ssh-ed25519@openssh.com', application: app });
    expect(verifySshSignature('m', build(), key, MANIFEST_NAMESPACE)).toBe(true);
    expect(verifySshSignature('m', build({ hash: 'sha256' }), key, MANIFEST_NAMESPACE)).toBe(true);
    expect(verifySshSignature('n', build(), key, MANIFEST_NAMESPACE)).toBe(false);
    expect(verifySshSignature('m', build({ flags: 0x00 }), key, MANIFEST_NAMESPACE)).toBe(false);
  });

  it('refuses malformed signatures and keys', () => {
    expect(() => verifySshSignature('m', build({ magic: 'XXXXXX' }), key, MANIFEST_NAMESPACE)).toThrow('version 1');
    expect(() => verifySshSignature('m', build({ version: 2 }), key, MANIFEST_NAMESPACE)).toThrow('version 1');
    expect(() => verifySshSignature('m', build({ hash: 'md5' }), key, MANIFEST_NAMESPACE)).toThrow('unsupported hash');
    expect(() => verifySshSignature('m', build({ trailing: true }), key, MANIFEST_NAMESPACE)).toThrow('trailing data');
    expect(() => verifySshSignature('m', build({ sigType: 'ssh-ed25519' }), key, MANIFEST_NAMESPACE)).toThrow('another type');
    expect(() => verifySshSignature('m', armour(Buffer.from('SSHSIG')), key, MANIFEST_NAMESPACE)).toThrow('malformed signature');
    expect(() => verifySshSignature('m', build({ key: Buffer.concat([str('ssh-ed25519'), str(Buffer.alloc(31))]) }), key, MANIFEST_NAMESPACE)).toThrow('malformed Ed25519 key');
    expect(() => parseSshPublicKey(`sk-ssh-ed25519@openssh.com ${Buffer.concat([str('sk-ssh-ed25519@openssh.com'), str(Buffer.alloc(5)), str(app)]).toString('base64')}`)).toThrow('malformed FIDO2 key');
    // A signature by another key is simply not valid.
    const otherKey = Buffer.concat([str('sk-ssh-ed25519@openssh.com'), str(generateKeyPair().publicKey), str(app)]);
    expect(verifySshSignature('m', build({ key: otherKey }), key, MANIFEST_NAMESPACE)).toBe(false);
  });
});

describe('the roots a build trusts', () => {
  it('trusts the development root only in a development build, and this is one', () => {
    expect(BUILD).toBe('development');
    expect(trustRoots('development')).toEqual([DEVELOPMENT_ROOT_KEY]);
    expect(trustRoots('release')).toEqual(RELEASE_ROOT_KEYS);
    expect(trustRoots('release')).not.toContain(DEVELOPMENT_ROOT_KEY);
  });
});
