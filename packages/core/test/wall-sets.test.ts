import { describe, expect, it } from 'vitest';
import fc from 'fast-check';
import type { CanonicalPath } from '../src/wall/paths.js';
import {
  canonicalPath, isAgentWritable, isCanonicalPath, mayWrite, normalisePaths, pathsExcess, pathsIntersect, pathsSubset, within,
} from '../src/wall/paths.js';
import type { Host } from '../src/wall/hosts.js';
import { host, hostWithin, hostsExcess, hostsIntersect, hostsSubset, isHost } from '../src/wall/hosts.js';
import { AasFailure } from '../src/failure.js';

const seg = fc.constantFrom('a', 'b', 'c', 'ab', '.aas', 'x');
const pathArb = fc.array(seg, { minLength: 1, maxLength: 4 }).map((s) => `/${s.join('/')}` as CanonicalPath);
const pathSet = fc.array(pathArb, { maxLength: 5 });
const covered = (p: CanonicalPath, set: readonly CanonicalPath[]) => set.some((q) => within(p, q));

describe('paths', () => {
  it.each(['/', '/a', '/a/b', '/a/.aas'])('accepts %s', (p) => {
    expect(isCanonicalPath(p)).toBe(true);
  });
  it.each(['', 'a/b', '/a/', '/a//b', '/a/./b', '/a/../b', '/a\0b', '/..'])('refuses %j', (p) => {
    expect(isCanonicalPath(p)).toBe(false);
    expect(() => canonicalPath(p)).toThrow(AasFailure);
  });

  it('compares by segment, never by string prefix', () => {
    expect(within(canonicalPath('/a/b/c'), canonicalPath('/a/b'))).toBe(true);
    expect(within(canonicalPath('/a/bc'), canonicalPath('/a/b'))).toBe(false);
    expect(within(canonicalPath('/a'), canonicalPath('/'))).toBe(true);
    expect(within(canonicalPath('/'), canonicalPath('/a'))).toBe(false);
  });

  it('never lets an agent write control files, outside the project, or secrets files', () => {
    const root = canonicalPath('/p');
    const ok = (s: string) => isAgentWritable(canonicalPath(s), root);
    expect(ok('/p/src/a.ts')).toBe(true);
    expect(ok('/p')).toBe(true);
    expect(ok('/p/docs/aas.yaml.md')).toBe(true);
    expect(ok('/q/a')).toBe(false);
    expect(ok('/p/.aas/state.db')).toBe(false);
    expect(ok('/p/.aas')).toBe(false);
    expect(ok('/p/.git/hooks/pre-commit')).toBe(false);
    expect(ok('/p/aas.yaml')).toBe(false);
    expect(ok('/p/sub/novelist.library.yaml')).toBe(false);
    expect(ok('/p/.env')).toBe(false);
    expect(ok('/p/.env.local')).toBe(false);
    expect(ok('/p/.environment')).toBe(false);
    expect(ok('/p/.envrc')).toBe(false);
    expect(ok('/p/.AAS/state.db')).toBe(false);
    expect(ok('/p/sub/.Git/config')).toBe(false);
    expect(ok('/p/AAS.YAML')).toBe(false);
    expect(ok('/p/src/environment.ts')).toBe(true);
  });

  it('never lets a directory grant reach a protected path below it (the use-time check)', () => {
    const root = canonicalPath('/p');
    const grants = [canonicalPath('/p')];
    expect(mayWrite(canonicalPath('/p/src/a.ts'), grants, root)).toBe(true);
    expect(mayWrite(canonicalPath('/p/.aas/state.db'), grants, root)).toBe(false);
    expect(mayWrite(canonicalPath('/p/.git/hooks/pre-commit'), grants, root)).toBe(false);
    expect(mayWrite(canonicalPath('/p/aas.yaml'), grants, root)).toBe(false);
    expect(mayWrite(canonicalPath('/p/.env'), grants, root)).toBe(false);
    expect(mayWrite(canonicalPath('/p/src/a.ts'), [canonicalPath('/p/docs')], root)).toBe(false);
  });

  it('normalises sets by dropping covered paths', () => {
    expect(normalisePaths([canonicalPath('/a/b'), canonicalPath('/a'), canonicalPath('/c'), canonicalPath('/a')])).toEqual(['/a', '/c']);
  });

  it('subset is reflexive and transitive (property)', () => {
    fc.assert(fc.property(pathSet, (a) => pathsSubset(a, a)));
    fc.assert(fc.property(pathSet, pathSet, pathSet, (a, b, c) => !(pathsSubset(a, b) && pathsSubset(b, c)) || pathsSubset(a, c)));
  });

  it('intersection is exactly "covered by both", and commutative, idempotent, within each side (property)', () => {
    fc.assert(
      fc.property(pathSet, pathSet, pathArb, (a, b, probe) => {
        const i = pathsIntersect(a, b);
        return covered(probe, i) === (covered(probe, a) && covered(probe, b));
      }),
    );
    fc.assert(fc.property(pathSet, pathSet, (a, b) => JSON.stringify(pathsIntersect(a, b)) === JSON.stringify(pathsIntersect(b, a))));
    fc.assert(fc.property(pathSet, (a) => JSON.stringify(pathsIntersect(a, a)) === JSON.stringify(normalisePaths(a))));
    fc.assert(fc.property(pathSet, pathSet, (a, b) => pathsSubset(pathsIntersect(a, b), a) && pathsSubset(pathsIntersect(a, b), b)));
  });

  it('excess is exactly what is not covered (property)', () => {
    fc.assert(fc.property(pathSet, pathSet, (a, b) => pathsExcess(a, b).every((p) => !covered(p, b)) && pathsSubset(a.filter((p) => !pathsExcess(a, b).includes(p)), b)));
  });
});

const hostArb = fc
  .tuple(fc.boolean(), fc.constantFrom('example.com', 'a.example.com', 'b.a.example.com', 'other.org'), fc.constantFrom('', ':8443'))
  .map(([w, n, p]) => `${w ? '*.' : ''}${n}${p}` as Host);
const concreteHost = fc.tuple(fc.constantFrom('example.com', 'a.example.com', 'b.a.example.com', 'z.b.a.example.com', 'other.org', 'x.other.org'), fc.constantFrom('', ':8443')).map(([n, p]) => `${n}${p}` as Host);
const hostSet = fc.array(hostArb, { maxLength: 4 });
const matched = (h: Host, set: readonly Host[]) => set.some((g) => hostWithin(h, g));

describe('hosts', () => {
  it.each(['example.com', 'a.b.example.com', 'xn--bcher-kva.example', '*.example.com', 'example.com:8443', 'a-b.example.com'])('accepts %s', (h) => {
    expect(isHost(h)).toBe(true);
  });
  it.each(['Example.com', 'example.com.', 'localhost', '127.0.0.1', '[::1]', 'example.com:0', 'example.com:65536', 'example.com:080', '-a.example.com', 'a-.example.com', 'a..b.com', '*.*.example.com', 'ex ample.com', `${'a'.repeat(64)}.com`, `${'a.'.repeat(130)}com`])('refuses %s', (h) => {
    expect(isHost(h)).toBe(false);
    expect(() => host(h)).toThrow(AasFailure);
  });

  it('matches wildcards at any depth but never the apex, and ports exactly', () => {
    const w = host('*.example.com');
    expect(hostWithin(host('a.example.com'), w)).toBe(true);
    expect(hostWithin(host('b.a.example.com'), w)).toBe(true);
    expect(hostWithin(host('example.com'), w)).toBe(false);
    expect(hostWithin(host('a.example.com:8443'), w)).toBe(false);
    expect(hostWithin(host('*.a.example.com'), w)).toBe(true);
    expect(hostWithin(w, host('*.a.example.com'))).toBe(false);
    expect(hostWithin(w, host('a.example.com'))).toBe(false);
    expect(hostWithin(host('example.com'), host('example.com:443'))).toBe(true);
  });

  it('intersection is exactly "matched by both" for every concrete host (property)', () => {
    fc.assert(
      fc.property(hostSet, hostSet, concreteHost, (a, b, probe) => matched(probe, hostsIntersect(a, b)) === (matched(probe, a) && matched(probe, b))),
    );
    fc.assert(fc.property(hostSet, hostSet, (a, b) => hostsSubset(hostsIntersect(a, b), a) && hostsSubset(hostsIntersect(a, b), b)));
    fc.assert(fc.property(hostSet, (a) => hostsSubset(a, a)));
    fc.assert(fc.property(hostSet, hostSet, (a, b) => hostsExcess(a, b).every((h) => !matched(h, b))));
  });

  it('two unrelated wildcards have nothing in common', () => {
    expect(hostsIntersect([host('*.example.com')], [host('*.other.org')])).toEqual([]);
    expect(hostsIntersect([host('*.example.com')], [host('*.a.example.com')])).toEqual(['*.a.example.com']);
  });
});
