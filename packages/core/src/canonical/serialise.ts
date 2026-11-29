import type { Json } from '../json.js';
import { AasFailure } from '../failure.js';

/**
 * RFC 8785 (JSON Canonicalization Scheme), restricted to what AAS signs: integers in the safe range only,
 * well-formed strings, plain objects and dense arrays, keys sorted by UTF-16 code units, no whitespace
 * (docs/specs/canonical-json.md). Anything outside that is refused, never coerced: a Date, a Map or a class
 * instance would otherwise serialise as `{}` and collide with a real empty object.
 */

export const MAX_CANONICAL_DEPTH = 64;

export function canonicalise(value: Json): string {
  return write(value, 0);
}

function refuse(reason: string): never {
  throw new AasFailure('usage.invalid_argument', `Cannot canonicalise: ${reason}.`, { reason });
}

function write(value: Json, depth: number): string {
  if (depth > MAX_CANONICAL_DEPTH) refuse('nesting too deep');
  if (value === null) return 'null';
  switch (typeof value) {
    case 'boolean':
      return value ? 'true' : 'false';
    case 'number':
      if (!Number.isSafeInteger(value)) refuse('only safe integers may be signed');
      if (Object.is(value, -0)) refuse('negative zero');
      return String(value);
    case 'string':
      if (!value.isWellFormed()) refuse('lone surrogate in string');
      return JSON.stringify(value);
    case 'object':
      if (Array.isArray(value)) return writeArray(value, depth);
      return writeObject(value, depth);
    default:
      return refuse(`a ${typeof value} is not JSON`);
  }
}

function writeArray(value: readonly Json[], depth: number): string {
  const items: string[] = [];
  for (let i = 0; i < value.length; i += 1) {
    if (!Object.hasOwn(value, i)) refuse('sparse arrays are not JSON');
    items.push(write(value[i] as Json, depth + 1));
  }
  return `[${items.join(',')}]`;
}

function writeObject(value: { readonly [key: string]: Json }, depth: number): string {
  const proto: unknown = Object.getPrototypeOf(value);
  if (proto !== Object.prototype && proto !== null) refuse('only plain objects are JSON');
  const keys = Object.keys(value);
  for (const key of keys) if (!key.isWellFormed()) refuse('lone surrogate in a key');
  // Array.prototype.sort without a comparator compares UTF-16 code units, which is what RFC 8785 requires.
  keys.sort();
  return `{${keys.map((key) => `${JSON.stringify(key)}:${write(value[key] as Json, depth + 1)}`).join(',')}}`;
}
