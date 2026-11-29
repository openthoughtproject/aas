import { createHash } from 'node:crypto';
import { AasFailure } from '../failure.js';
import { verifyBytes } from './ed25519.js';

/**
 * SSH signatures (`sshsig`, the format `ssh-keygen -Y sign` makes), over Ed25519 keys and Ed25519 FIDO2
 * keys (docs/security/trust-roots.md). Release key sets and release manifests are signed this way, so
 * anyone can check them with stock `ssh-keygen -Y verify`. This verifies one signature against one public
 * key, for one namespace; nothing else is accepted.
 */

export type SshPublicKey = { readonly type: 'ssh-ed25519' | 'sk-ssh-ed25519@openssh.com'; readonly key: Buffer; readonly application?: string };

class Reader {
  private at = 0;
  constructor(private readonly b: Buffer) {}
  u32(): number {
    if (this.at + 4 > this.b.length) throw new Error('short');
    const v = this.b.readUInt32BE(this.at);
    this.at += 4;
    return v;
  }
  bytes(n: number): Buffer {
    if (n < 0 || this.at + n > this.b.length) throw new Error('short');
    const v = this.b.subarray(this.at, this.at + n);
    this.at += n;
    return v;
  }
  string(): Buffer {
    return this.bytes(this.u32());
  }
  byte(): number {
    return this.bytes(1)[0] ?? 0;
  }
  done(): boolean {
    return this.at === this.b.length;
  }
}

const str = (b: Buffer | string): Buffer => {
  const v = typeof b === 'string' ? Buffer.from(b) : b;
  const len = Buffer.alloc(4);
  len.writeUInt32BE(v.length);
  return Buffer.concat([len, v]);
};

const bad = (why: string): never => {
  throw new AasFailure('integrity.signature_invalid', `The SSH signature is refused: ${why}.`, {});
};

function readPublicKey(blob: Buffer): SshPublicKey {
  const r = new Reader(blob);
  const type = r.string().toString();
  if (type === 'ssh-ed25519') {
    const key = r.string();
    if (key.length !== 32 || !r.done()) return bad('a malformed Ed25519 key');
    return { type, key };
  }
  if (type === 'sk-ssh-ed25519@openssh.com') {
    const key = r.string();
    const application = r.string().toString();
    if (key.length !== 32 || !r.done()) return bad('a malformed FIDO2 key');
    return { type, key, application };
  }
  return bad('a key type other than Ed25519');
}

/** Parses an OpenSSH public key line (`ssh-ed25519 AAAA… comment`). */
export function parseSshPublicKey(line: string): SshPublicKey {
  const [type, b64] = line.trim().split(/\s+/);
  if (type === undefined || b64 === undefined || !/^[A-Za-z0-9+/]+={0,2}$/.test(b64)) return bad('not an OpenSSH public key line');
  const k = readPublicKey(Buffer.from(b64, 'base64'));
  if (k.type !== type) return bad('a key line whose type does not match its key');
  return k;
}

const sameKey = (a: SshPublicKey, b: SshPublicKey): boolean => a.type === b.type && a.key.equals(b.key) && a.application === b.application;

/** True if `armoured` is a valid signature of `message` by `key` in `namespace`; refuses anything malformed. */
export function verifySshSignature(message: Buffer | string, armoured: string, key: SshPublicKey, namespace: string): boolean {
  const body = /-----BEGIN SSH SIGNATURE-----([\s\S]*?)-----END SSH SIGNATURE-----/.exec(armoured)?.[1]?.replace(/\s+/g, '');
  if (body === undefined || !/^[A-Za-z0-9+/]+={0,2}$/.test(body)) return bad('not an armoured SSH signature');
  try {
    const r = new Reader(Buffer.from(body, 'base64'));
    if (r.bytes(6).toString() !== 'SSHSIG' || r.u32() !== 1) return bad('not an SSHSIG version 1 signature');
    const signer = readPublicKey(r.string());
    const ns = r.string().toString();
    const reserved = r.string();
    const hashAlg = r.string().toString();
    const sig = new Reader(r.string());
    if (!r.done()) return bad('trailing data');
    if (ns !== namespace) return bad(`the namespace ${JSON.stringify(ns)}, not ${JSON.stringify(namespace)}`);
    if (hashAlg !== 'sha512' && hashAlg !== 'sha256') return bad('an unsupported hash');
    if (!sameKey(signer, key)) return false;
    const digest = createHash(hashAlg).update(message).digest();
    const signed = Buffer.concat([Buffer.from('SSHSIG'), str(ns), str(reserved), str(hashAlg), str(digest)]);
    const sigType = sig.string().toString();
    const raw = sig.string();
    if (sigType !== key.type || raw.length !== 64) return bad('a signature of another type');
    if (key.type === 'ssh-ed25519') return sig.done() && verifyBytes(signed, raw, key.key);
    // A FIDO2 key signs the application's hash, its flags and counter, and the message's hash; the flags must
    // show the user was present.
    const flags = sig.byte();
    const counter = sig.bytes(4);
    if (!sig.done() || (flags & 0x01) === 0) return false;
    const fido = Buffer.concat([createHash('sha256').update(key.application ?? '').digest(), Buffer.from([flags]), counter, createHash('sha256').update(signed).digest()]);
    return verifyBytes(fido, raw, key.key);
  } catch (e) {
    if (e instanceof AasFailure) throw e;
    return bad('a malformed signature');
  }
}
