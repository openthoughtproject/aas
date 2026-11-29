import { AasFailure } from '../failure.js';

/**
 * A strict, minimal CBOR reader (RFC 8949) for WebAuthn attestation objects and COSE keys: unsigned and
 * negative integers, byte and text strings, arrays and maps, all of definite length, nothing else. Limits
 * on depth and size; trailing bytes refused. Map keys are integers or text.
 */

export type Cbor = number | Uint8Array | string | Cbor[] | Map<number | string, Cbor>;

const MAX_DEPTH = 8;
const MAX_ITEMS = 256;

function bad(why: string): never {
  throw new AasFailure('denied.presence_invalid', `Not a valid CBOR structure: ${why}.`, {});
}

export function decodeCbor(bytes: Uint8Array): Cbor {
  let pos = 0;
  const need = (n: number): void => {
    if (pos + n > bytes.length) bad('it ends early');
  };
  const length = (info: number): number => {
    if (info < 24) return info;
    const size = info === 24 ? 1 : info === 25 ? 2 : info === 26 ? 4 : info === 27 ? 8 : bad('indefinite or reserved length');
    need(size);
    let n = 0n;
    for (let i = 0; i < size; i += 1) n = (n << 8n) | BigInt(bytes[pos + i] ?? 0);
    pos += size;
    if (n > BigInt(Number.MAX_SAFE_INTEGER)) bad('a length or integer too large');
    return Number(n);
  };
  const item = (depth: number): Cbor => {
    if (depth > MAX_DEPTH) bad('nested too deeply');
    need(1);
    const head = bytes[pos] ?? 0;
    pos += 1;
    const major = head >> 5;
    const n = length(head & 0x1f);
    switch (major) {
      case 0:
        return n;
      case 1:
        return -1 - n;
      case 2: {
        need(n);
        const out = bytes.slice(pos, pos + n);
        pos += n;
        return out;
      }
      case 3: {
        need(n);
        const text = new TextDecoder('utf-8', { fatal: true }).decode(bytes.subarray(pos, pos + n));
        pos += n;
        return text;
      }
      case 4: {
        if (n > MAX_ITEMS) bad('too many items');
        return Array.from({ length: n }, () => item(depth + 1));
      }
      case 5: {
        if (n > MAX_ITEMS) bad('too many items');
        const map = new Map<number | string, Cbor>();
        for (let i = 0; i < n; i += 1) {
          const key = item(depth + 1);
          if (typeof key !== 'number' && typeof key !== 'string') bad('a map key that is neither an integer nor text');
          if (map.has(key)) bad('a duplicate map key');
          map.set(key, item(depth + 1));
        }
        return map;
      }
      default:
        return bad('a tag, float or simple value');
    }
  };
  const value = item(0);
  if (pos !== bytes.length) bad('trailing bytes');
  return value;
}
