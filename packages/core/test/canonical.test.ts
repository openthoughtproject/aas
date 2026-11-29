import { describe, expect, it } from 'vitest';
import fc from 'fast-check';
import type { Json } from '../src/json.js';
import { AasFailure } from '../src/failure.js';
import { LIMITS, strictParse } from '../src/canonical/parse.js';
import { canonicalise } from '../src/canonical/serialise.js';
import { FIXED_DOMAINS, MANIFEST_KINDS, fingerprint, isDomain, message } from '../src/canonical/domain.js';

function refusal(fn: () => unknown): string {
  try {
    fn();
  } catch (e) {
    expect(e).toBeInstanceOf(AasFailure);
    return (e as AasFailure).message;
  }
  throw new Error('expected a refusal');
}

describe('canonicalise (RFC 8785, integers only)', () => {
  it('sorts keys by UTF-16 code units (RFC 8785 §3.2.3 sorting example)', () => {
    const input = { '€': 'Euro Sign', '\r': 'Carriage Return', 'דּ': 'Hebrew Letter Dalet With Dagesh', '1': 'One', '😀': 'Emoji: Grinning Face', '\u0080': 'Control', 'ö': 'Latin Small Letter O With Diaeresis' };
    // Read the order from the text itself: a JS object would move the integer-like key "1" first.
    const text = canonicalise(input);
    const expected = ['\r', '1', '\u0080', '\u00f6', '\u20ac', '\ud83d\ude00', '\ufb33'];
    const order = expected.map((k) => text.indexOf(`${JSON.stringify(k)}:`));
    expect(order.every((at) => at > 0)).toBe(true);
    expect([...order].sort((x, y) => x - y)).toEqual(order);
  });

  it('refuses nesting deeper than the limit', () => {
    let deep: Json = 1;
    for (let i = 0; i < 70; i += 1) deep = [deep];
    expect(refusal(() => canonicalise(deep))).toContain('too deep');
    expect(canonicalise(Object.create(null) as Json)).toBe('{}');
  });

  it('writes the canonical form exactly', () => {
    expect(canonicalise({ b: [1, true, null, 'x'], a: { d: -5, c: '\u000f"\\' } })).toBe('{"a":{"c":"\\u000f\\"\\\\","d":-5},"b":[1,true,null,"x"]}');
    expect(canonicalise([])).toBe('[]');
    expect(canonicalise({})).toBe('{}');
    expect(canonicalise(false)).toBe('false');
  });

  it.each([
    ['a fraction', 1.5],
    ['an unsafe integer', 2 ** 53],
    ['negative zero', -0],
    ['NaN', Number.NaN],
    ['a lone surrogate', '\ud800'],
    ['a lone surrogate in a key', { '\udc00': 1 }],
    ['a Date (which would otherwise look like {})', new Date(0)],
    ['a Map', new Map([['a', 1]])],
    ['a class instance', new (class Thing { a = 1; })()],
    ['a sparse array', new Array<number>(2)],
    ['undefined', undefined],
    ['a function', () => 1],
  ])('refuses %s', (_name, value) => {
    expect(refusal(() => canonicalise(value as Json))).toContain('Cannot canonicalise');
  });

  it('is stable: canonicalising the parsed canonical form gives the same text (property)', () => {
    fc.assert(
      fc.property(fc.jsonValue({ noUnicodeString: false }), (value) => {
        let safe: Json;
        try {
          safe = strictParse(JSON.stringify(value));
        } catch {
          return true; // floats and unsafe numbers are not signable; skip those draws
        }
        const once = canonicalise(safe);
        return canonicalise(strictParse(once)) === once;
      }),
    );
  });

  it('ignores input key order and whitespace (property)', () => {
    fc.assert(
      fc.property(fc.dictionary(fc.string(), fc.integer()), (obj) => {
        const reversed = Object.fromEntries(Object.entries(obj).reverse());
        return canonicalise(obj) === canonicalise(strictParse(JSON.stringify(reversed, null, 2)));
      }),
    );
  });
});

describe('strictParse', () => {
  it('parses ordinary documents', () => {
    expect(strictParse(' {"a": [1, -2, true, false, null, "x\\u00e9\\n\\t\\/\\b\\f\\r"], "b": {}} ')).toEqual({ a: [1, -2, true, false, null, 'xé\n\t/\b\f\r'], b: {} });
    expect(strictParse('[]')).toEqual([]);
    expect(strictParse('"\\ud83d\\ude00"')).toBe('😀');
  });

  it.each([
    ['duplicate keys', '{"a":1,"a":2}', 'duplicate key'],
    ['a fraction', '1.0', 'plain integers'],
    ['an exponent', '1e2', 'plain integers'],
    ['a leading zero', '01', 'plain integers'],
    ['a plus sign', '+1', 'plain integers'],
    ['negative zero', '-0', 'negative zero'],
    ['an unsafe integer', '9007199254740993', 'safe range'],
    ['a byte-order mark', '﻿{}', 'byte-order mark'],
    ['trailing content', '{} x', 'trailing content'],
    ['a control character', '"a\u0001b"', 'control character'],
    ['a lone surrogate', '"\\ud800"', 'lone surrogate'],
    ['a bad escape', '"\\x"', 'bad escape'],
    ['a bad unicode escape', '"\\u12g4"', 'bad unicode escape'],
    ['an unterminated string', '"abc', 'unterminated'],
    ['a bare word', 'nul', 'unexpected token'],
    ['an empty document', '', 'unexpected token'],
    ['a missing colon', '{"a" 1}', 'expected :'],
    ['a missing comma in an object', '{"a":1 "b":2}', 'expected , or }'],
    ['a missing comma in an array', '[1 2]', 'expected , or ]'],
    ['a non-string key', '{a:1}', 'member name'],
  ])('refuses %s', (_name, text, reason) => {
    expect(refusal(() => strictParse(text))).toContain(reason);
  });

  it('enforces the size, depth, string and member limits', () => {
    const small = { maxBytes: 64, maxDepth: 3, maxStringLength: 5, maxMembers: 3 };
    expect(refusal(() => strictParse(`"${'x'.repeat(100)}"`, small))).toContain('too large');
    expect(refusal(() => strictParse('[[[[[1]]]]]', small))).toContain('too deep');
    expect(refusal(() => strictParse('"abcdefg"', small))).toContain('too long');
    expect(refusal(() => strictParse('[1,2,3,4]', small))).toContain('too many items');
    expect(refusal(() => strictParse('{"a":1,"b":2,"c":3,"d":4}', small))).toContain('too many members');
    expect(refusal(() => strictParse(`"${'é'.repeat(40)}"`, { ...small, maxStringLength: 100 }))).toContain('too large');
    expect(LIMITS.maxBytes).toBe(1024 * 1024);
  });

  it('returns objects without a prototype, so "__proto__" is just a key', () => {
    const parsed = strictParse('{"__proto__":{"polluted":1}}') as Record<string, unknown>;
    expect(Object.getPrototypeOf(parsed)).toBeNull();
    expect(Object.keys(parsed)).toEqual(['__proto__']);
    expect(({} as Record<string, unknown>).polluted).toBeUndefined();
  });
});

describe('domains and fingerprints', () => {
  it('knows the fixed domains, the manifest kinds and well-formed record kinds', () => {
    for (const d of FIXED_DOMAINS) expect(isDomain(d)).toBe(true);
    for (const k of MANIFEST_KINDS) expect(isDomain(`manifest/${k}`)).toBe(true);
    expect(isDomain('record/contract')).toBe(true);
    expect(isDomain('record/Contract')).toBe(false);
    expect(isDomain('manifest/library')).toBe(false);
    expect(isDomain('contract')).toBe(false);
  });

  it('prefixes the domain and a newline to the canonical bytes', () => {
    expect(message('token', { b: 1, a: 2 }).toString('utf8')).toBe('aas/v1/token\n{"a":2,"b":1}');
    expect(refusal(() => message('nope' as never, {}))).toContain('Unknown signing domain');
  });

  it('gives different fingerprints for the same value in different domains, and for any change', () => {
    const value = { id: 'x', n: 1 };
    expect(fingerprint('record/contract', value)).not.toBe(fingerprint('record/revocation', value));
    expect(fingerprint('record/contract', value)).not.toBe(fingerprint('record/contract', { id: 'x', n: 2 }));
    expect(fingerprint('record/contract', value)).toMatch(/^[0-9a-f]{64}$/);
  });
});
