import { describe, expect, it } from 'vitest';
import type { Json } from '../src/json.js';
import { AasFailure } from '../src/failure.js';
import { strictParse } from '../src/canonical/parse.js';
import { MAX_CANONICAL_DEPTH, canonicalise } from '../src/canonical/serialise.js';
import { isDomain, message } from '../src/canonical/domain.js';

/** Exact limits, exact error offsets and every whitespace position the parser accepts. */

function failure(fn: () => unknown): { message: string; details: unknown } {
  try {
    fn();
  } catch (e) {
    return { message: (e as AasFailure).message, details: (e as AasFailure).details };
  }
  return { message: 'no failure', details: undefined };
}

const nestedArrays = (n: number): string => `${'['.repeat(n)}1${']'.repeat(n)}`;
const nestedObjects = (n: number): string => `${'{"a":'.repeat(n)}1${'}'.repeat(n)}`;

describe('strictParse, exact limits', () => {
  const limits = { maxBytes: 16, maxDepth: 3, maxStringLength: 4, maxMembers: 2 };

  it('allows each limit exactly and refuses one past it', () => {
    expect(strictParse(`"${'x'.repeat(14)}"`, { ...limits, maxStringLength: 100 })).toBe('x'.repeat(14));
    expect(failure(() => strictParse(`"${'x'.repeat(15)}"`, { ...limits, maxStringLength: 100 }))).toEqual({ message: 'Invalid JSON: document too large at offset 0.', details: { reason: 'document too large', at: 0 } });
    expect(strictParse(`"${'é'.repeat(7)}"`, { ...limits, maxStringLength: 100 })).toBe('é'.repeat(7));
    expect(failure(() => strictParse(`"${'é'.repeat(8)}"`, { ...limits, maxStringLength: 100 })).message).toContain('document too large');
    expect(strictParse(nestedArrays(3), limits)).toEqual([[[1]]]);
    expect(failure(() => strictParse(nestedArrays(4), limits)).message).toBe('Invalid JSON: nesting too deep at offset 4.');
    expect(strictParse(nestedObjects(2), { ...limits, maxBytes: 100, maxDepth: 2 })).toEqual({ a: { a: 1 } });
    expect(failure(() => strictParse(nestedObjects(3), { ...limits, maxBytes: 100, maxDepth: 2 })).message).toContain('nesting too deep');
    expect(strictParse('"abcd"', limits)).toBe('abcd');
    expect(strictParse('[1,2]', limits)).toEqual([1, 2]);
    expect(strictParse('{"a":1,"b":2}', limits)).toEqual({ a: 1, b: 2 });
  });

  it('accepts space, tab, newline and carriage return wherever JSON allows whitespace', () => {
    expect(strictParse('\r\n\t [ \n1\r ,\t2 ] \r\n')).toEqual([1, 2]);
    expect(strictParse('[ ]')).toEqual([]);
    expect(strictParse('{ }')).toEqual({});
    expect(strictParse('{ "a" : 1 , "b"\n:\n2 }')).toEqual({ a: 1, b: 2 });
  });

  it('reports the offset of the offending character', () => {
    expect(failure(() => strictParse('[1 2]')).details).toEqual({ reason: 'expected , or ]', at: 3 });
    expect(failure(() => strictParse('{"a":1 "b":2}')).details).toEqual({ reason: 'expected , or }', at: 7 });
  });
});

describe('canonicalise, exact limits', () => {
  const deepArray = (n: number): Json => (n === 0 ? 1 : [deepArray(n - 1)]);
  const deepObject = (n: number): Json => (n === 0 ? 1 : { a: deepObject(n - 1) });

  it('allows exactly the maximum depth, in arrays and in objects', () => {
    expect(canonicalise(deepArray(MAX_CANONICAL_DEPTH))).toBe(nestedArrays(MAX_CANONICAL_DEPTH));
    expect(canonicalise(deepObject(MAX_CANONICAL_DEPTH))).toBe(nestedObjects(MAX_CANONICAL_DEPTH));
    expect(failure(() => canonicalise(deepObject(MAX_CANONICAL_DEPTH + 1)))).toEqual({ message: 'Cannot canonicalise: nesting too deep.', details: { reason: 'nesting too deep' } });
  });

  it.each([
    ['a fraction', 1.5, 'only safe integers may be signed'],
    ['negative zero', -0, 'negative zero'],
    ['a lone surrogate', '\ud800', 'lone surrogate in string'],
    ['a lone surrogate in a key', { '\udc00': 1 }, 'lone surrogate in a key'],
    ['a sparse array', new Array<number>(2), 'sparse arrays are not JSON'],
    ['a Date', new Date(0), 'only plain objects are JSON'],
    ['undefined', undefined, 'a undefined is not JSON'],
  ])('names the reason for refusing %s', (_name, value, reason) => {
    expect(failure(() => canonicalise(value as Json))).toEqual({ message: `Cannot canonicalise: ${reason}.`, details: { reason } });
  });
});

describe('domains, edges', () => {
  it('matches record kinds in full, and only after the record/ prefix', () => {
    expect(isDomain('record/abC')).toBe(false);
    expect(isDomain('garbageabc')).toBe(false);
    expect(failure(() => message('nope' as never, {})).details).toEqual({ domain: 'nope' });
  });
});
