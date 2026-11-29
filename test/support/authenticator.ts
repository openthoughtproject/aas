import { createHash, generateKeyPairSync, sign as cryptoSign } from 'node:crypto';

/**
 * A software passkey for tests: it produces exactly what a browser hands back (CBOR attestation objects,
 * COSE keys, authenticator data and DER signatures), so the verifier and the approval page are tested
 * against real structures without a browser.
 */

export type CborIn = number | Uint8Array | string | CborIn[] | Map<number | string, CborIn>;

function head(major: number, n: number): Buffer {
  if (n < 24) return Buffer.from([(major << 5) | n]);
  if (n < 256) return Buffer.from([(major << 5) | 24, n]);
  const b = Buffer.alloc(3);
  b[0] = (major << 5) | 25;
  b.writeUInt16BE(n, 1);
  return b;
}

export function cbor(v: CborIn): Buffer {
  if (typeof v === 'number') return v >= 0 ? head(0, v) : head(1, -1 - v);
  if (typeof v === 'string') return Buffer.concat([head(3, Buffer.byteLength(v)), Buffer.from(v)]);
  if (v instanceof Uint8Array) return Buffer.concat([head(2, v.length), v]);
  if (Array.isArray(v)) return Buffer.concat([head(4, v.length), ...v.map(cbor)]);
  return Buffer.concat([head(5, v.size), ...[...v].flatMap(([k, x]) => [cbor(k), cbor(x)])]);
}

export const sha256 = (b: Uint8Array) => createHash('sha256').update(b).digest();

export function softwareAuthenticator(origin: string, rpId: string, id = 7) {
  const { privateKey, publicKey } = generateKeyPairSync('ec', { namedCurve: 'P-256' });
  const jwk = publicKey.export({ format: 'jwk' });
  // Each authenticator its own credential id when a test holds several.
  const credentialId = Buffer.alloc(32, id);
  let counter = 0;
  const authData = (flags: number, extra: Buffer = Buffer.alloc(0), count = counter) => {
    const c = Buffer.alloc(4);
    c.writeUInt32BE(count);
    return Buffer.concat([sha256(Buffer.from(rpId)), Buffer.from([flags]), c, extra]);
  };
  const cose = new Map<number | string, CborIn>([[1, 2], [3, -7], [-1, 1], [-2, Buffer.from(jwk.x ?? '', 'base64url')], [-3, Buffer.from(jwk.y ?? '', 'base64url')]]);
  const attested = Buffer.concat([Buffer.alloc(16), Buffer.from([0, credentialId.length]), credentialId, cbor(cose)]);
  const client = (type: string, challenge: Uint8Array, o = origin) => Buffer.from(JSON.stringify({ type, challenge: Buffer.from(challenge).toString('base64url'), origin: o }));
  return {
    credentialId,
    create: (challenge: Uint8Array, opts: { fmt?: string; flags?: number } = {}) => ({
      attestationObject: cbor(new Map<string, CborIn>([['fmt', opts.fmt ?? 'none'], ['attStmt', new Map()], ['authData', authData(opts.flags ?? 0x45, attested)]])),
      clientDataJSON: client('webauthn.create', challenge),
    }),
    get: (challenge: Uint8Array, opts: { flags?: number; origin?: string; count?: number } = {}) => {
      counter = opts.count ?? counter + 1;
      const authenticatorData = authData(opts.flags ?? 0x05, Buffer.alloc(0), counter);
      const clientDataJSON = client('webauthn.get', challenge, opts.origin);
      const signature = cryptoSign('sha256', Buffer.concat([authenticatorData, sha256(clientDataJSON)]), { key: privateKey, dsaEncoding: 'der' });
      return { credentialId: credentialId.toString('base64url'), authenticatorData, clientDataJSON, signature };
    },
  };
}
