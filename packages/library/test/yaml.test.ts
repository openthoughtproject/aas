import { describe, expect, it } from 'vitest';
import type { Json } from '@aas/core';
import { readYaml, writeYaml } from '../src/index.js';

const roundTrip = (v: { [k: string]: Json }) => {
  const text = writeYaml(v);
  expect(readYaml(text)).toEqual(v);
  expect(writeYaml(readYaml(text) as { [k: string]: Json })).toBe(text);
  return text;
};

describe('writing strict YAML', () => {
  it('writes maps, lists and scalars deterministically, keys in the order given, and reads them back exactly', () => {
    const text = roundTrip({ name: 'novelist', revision: 3, endorsed: false, none: null, empty: [], blank: {}, manifests: [{ kind: 'tool', name: 'fmt', files: { 'main.js': 'line one\n' } }, { kind: 'agent', name: 'writer' }], nested: { a: [1, 2, [3, 4]], b: { c: 'd' } } });
    expect(text).toContain('name: "novelist"\n');
    expect(text).toContain('  - kind: "tool"\n');
    expect(text).toContain('files:\n');
    // Source files read as source: a literal block, not one long quoted line.
    expect(text).toContain('"main.js": |2\n');
  });

  it('keeps every string exactly, as a literal block where that is safe and quoted otherwise', () => {
    const strings = ['', ' ', 'true', '1', '0x1', '1.5', 'null', '~', '- a', '# x', 'a: b', '"q"', "it's", 'tab\there', 'one\ntwo', 'trailing\n', 'two trailing\n\n', '\n', '\n\nlead', '  indented\n  lines', 'crlf\r\nline', 'nul\u0000x', 'bell\u0007', 'é ü 中文 😀', 'line sep\u2028x', 'next line\u0085x', 'bom\ufeff', 'ends with space \nnext ', '%YAML', '---', '...'];
    for (const s of strings) roundTrip({ s, list: [s], map: { [s === '' ? 'empty' : s]: s } });
  });

  it('quotes keys that would read as something else', () => {
    const text = roundTrip({ true: 1, 'has space': 2, '1': 3, plain_key: 4, 'with-dash': 5, '': 6 });
    expect(text).toContain('"true": 1');
    expect(text).toContain('plain_key: 4');
  });

  it('refuses numbers it cannot write exactly', () => {
    expect(() => writeYaml({ x: 1.5 })).toThrow('whole numbers');
    expect(() => writeYaml({ x: Number.MAX_SAFE_INTEGER + 2 })).toThrow('whole numbers');
  });

  it('round-trips random text', () => {
    let seed = 7;
    const rand = () => (seed = (seed * 1103515245 + 12345) % 2 ** 31) / 2 ** 31;
    const alphabet = ['a', 'Z', ' ', '\n', '\t', ':', '#', '-', '"', "'", '\\', '|', '>', '{', '}', '[', ']', ',', '&', '*', '!', '%', '@', '`', 'é', '\u2028', '\r', '0', '.'];
    for (let i = 0; i < 500; i += 1) {
      const s = Array.from({ length: Math.floor(rand() * 20) }, () => alphabet[Math.floor(rand() * alphabet.length)]).join('');
      roundTrip({ s, l: [s, { k: s }] });
    }
  });
});

describe('reading strict YAML', () => {
  it.each([
    ['a duplicate key', 'a: 1\na: 2\n', 'duplicate keys'],
    ['an anchor and alias', 'a: &x 1\nb: *x\n', ''],
    ['a tag', 'a: !!str 1\n', 'tags'],
    ['a custom tag', 'a: !secret x\n', ''],
    ['two documents', 'a: 1\n---\nb: 2\n', ''],
    ['a float', 'a: 1.5\n', 'whole numbers'],
    ['an unsafe integer', 'a: 9007199254740993\n', 'whole numbers'],
    ['infinity', 'a: .inf\n', 'whole numbers'],
    ['a YAML 1.1 directive', '%YAML 1.1\n---\na: 1\n', ''],
    ['a merge key', 'base: &b {x: 1}\nm:\n  <<: *b\n', ''],
    ['bad indentation', 'a:\n  b: 1\n c: 2\n', ''],
    ['a __proto__ key', 'a: 1\n__proto__:\n  endorsement: x\n', 'key __proto__'],
    ['a nested constructor key', 'a:\n  constructor: 1\n', 'key constructor'],
    ['a quoted prototype key', 'a:\n  "prototype": 1\n', 'key prototype'],
  ])('refuses %s', (_name, text, why) => {
    expect(() => readYaml(text)).toThrow(why === '' ? 'not strict YAML' : why);
  });

  it('refuses a file over the size limit', () => {
    expect(() => readYaml(`a: "${'x'.repeat(100)}"\n`, 50)).toThrow('over 50 bytes');
  });

  it('reads YAML 1.2 meanings: yes and on are strings, not booleans', () => {
    expect(readYaml('a: yes\nb: on\nc: true\nd: 0o17\ne: 012\n')).toEqual({ a: 'yes', b: 'on', c: true, d: 15, e: 12 });
  });
});
