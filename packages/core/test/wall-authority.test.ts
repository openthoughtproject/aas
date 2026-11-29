import { describe, expect, it } from 'vitest';
import fc from 'fast-check';
import { AasFailure } from '../src/failure.js';
import type { AgentWritablePath, CanonicalPath } from '../src/wall/paths.js';
import { canonicalPath } from '../src/wall/paths.js';
import type { Host } from '../src/wall/hosts.js';
import { host } from '../src/wall/hosts.js';
import type { Flow } from '../src/wall/flows.js';
import { destinationIntersect, flowsExcess, flowsIntersect, flowsSubset, sourceIntersect, sourceWithin } from '../src/wall/flows.js';
import { MAX_MICRO_UNITS, addMoney, charge, isMoney, money, moneyIntersect, moneyWithin } from '../src/wall/money.js';
import type { Timestamp } from '../src/wall/window.js';
import { isTimestamp, timestamp, windowContains, windowIntersect, windowIsEmpty, windowWithin } from '../src/wall/window.js';
import type { Authority } from '../src/wall/authority.js';
import { NO_AUTHORITY, applyLimits, attenuate, authorityWithin, checkAuthority, combineLimits, excess } from '../src/wall/authority.js';

const p = (s: string) => canonicalPath(s);
const w = (s: string) => canonicalPath(s) as AgentWritablePath;
const tool = { kind: 'tool' as const, name: 'fetch', contentHash: 'aa' };

function code(fn: () => unknown): string {
  try {
    fn();
  } catch (e) {
    return (e as AasFailure).code;
  }
  return 'no failure';
}

describe('flows', () => {
  const toHost: Flow = { from: { paths: [p('/p/out')] }, to: { host: host('api.example.com') } };
  const toWildcard: Flow = { from: { paths: [p('/p')] }, to: { host: host('*.example.com') } };

  it('covers by source containment and destination matching', () => {
    expect(flowsSubset([toHost], [toWildcard])).toBe(true);
    expect(flowsSubset([toWildcard], [toHost])).toBe(false);
    expect(flowsExcess([toWildcard], [toHost])).toEqual([toWildcard]);
  });

  it('intersects pairwise, keeping partial overlaps', () => {
    const a: Flow = { from: { paths: [p('/p')] }, to: { host: host('*.example.com') } };
    const b: Flow = { from: { paths: [p('/p/src'), p('/q')] }, to: { host: host('api.example.com') } };
    expect(flowsIntersect([a], [b])).toEqual([{ from: { paths: ['/p/src'] }, to: { host: 'api.example.com' } }]);
    expect(flowsIntersect([a, a], [b])).toHaveLength(1);
  });

  it('matches non-path sources by equality and refuses mismatched kinds', () => {
    expect(sourceWithin({ credential: 'GH' }, { credential: 'GH' })).toBe(true);
    expect(sourceWithin({ credential: 'GH' }, { credential: 'NPM' })).toBe(false);
    expect(sourceWithin({ toolOutput: tool }, { toolOutput: tool })).toBe(true);
    expect(sourceWithin({ toolOutput: tool }, { toolOutput: { ...tool, contentHash: 'bb' } })).toBe(false);
    expect(sourceWithin({ projectContent: true }, { projectContent: true })).toBe(true);
    expect(sourceWithin({ projectContent: true }, { credential: 'GH' })).toBe(false);
    expect(sourceWithin({ paths: [p('/a')] }, { credential: 'GH' })).toBe(false);
    expect(sourceWithin({ credential: 'GH' }, { paths: [p('/a')] })).toBe(false);
    expect(sourceWithin({ toolOutput: tool }, { projectContent: true })).toBe(false);
    expect(sourceIntersect({ paths: [p('/a')] }, { paths: [p('/b')] })).toBeUndefined();
    expect(sourceIntersect({ credential: 'GH' }, { credential: 'GH' })).toEqual({ credential: 'GH' });
    expect(sourceIntersect({ credential: 'GH' }, { projectContent: true })).toBeUndefined();
  });

  it('intersects destinations by containment and never mixes hosts with paths', () => {
    expect(destinationIntersect({ path: p('/out') }, { path: p('/out/x') })).toEqual({ path: '/out/x' });
    expect(destinationIntersect({ path: p('/out/x') }, { path: p('/out') })).toEqual({ path: '/out/x' });
    expect(destinationIntersect({ path: p('/a') }, { host: host('example.com') })).toBeUndefined();
    expect(destinationIntersect({ host: host('example.com') }, { path: p('/a') })).toBeUndefined();
  });
});

describe('money', () => {
  it('validates currency and bounds', () => {
    expect(isMoney({ microUnits: 0n, currency: 'USD' })).toBe(true);
    expect(code(() => money(-1n, 'USD'))).toBe('usage.invalid_argument');
    expect(code(() => money(MAX_MICRO_UNITS + 1n, 'USD'))).toBe('usage.invalid_argument');
    expect(code(() => money(1n, 'usd'))).toBe('usage.invalid_argument');
  });

  it('adds in one currency, refuses mixing currencies and overflow', () => {
    expect(addMoney(money(1n, 'USD'), money(2n, 'USD'))).toEqual({ microUnits: 3n, currency: 'USD' });
    expect(code(() => addMoney(money(1n, 'USD'), money(2n, 'EUR')))).toBe('denied.currency_mismatch');
    expect(code(() => addMoney(money(MAX_MICRO_UNITS, 'USD'), money(1n, 'USD')))).toBe('denied.budget_exceeded');
  });

  it('rounds charges up, never down', () => {
    expect(charge(3n, 1n, 2n, 'USD')).toEqual({ microUnits: 2n, currency: 'USD' });
    expect(charge(4n, 1n, 2n, 'USD')).toEqual({ microUnits: 2n, currency: 'USD' });
    expect(charge(0n, 5n, 7n, 'USD').microUnits).toBe(0n);
    expect(code(() => charge(1n, 1n, 0n, 'USD'))).toBe('usage.invalid_argument');
    expect(code(() => charge(-1n, 1n, 1n, 'USD'))).toBe('usage.invalid_argument');
    fc.assert(fc.property(fc.bigInt(0n, 10n ** 9n), fc.bigInt(0n, 10n ** 6n), fc.bigInt(1n, 10n ** 6n), (u, n, d) => charge(u, n, d, 'USD').microUnits * d >= u * n));
  });

  it('compares and intersects only within one currency', () => {
    expect(moneyWithin(money(1n, 'USD'), money(2n, 'USD'))).toBe(true);
    expect(moneyWithin(money(1n, 'USD'), money(2n, 'EUR'))).toBe(false);
    expect(moneyIntersect(money(5n, 'USD'), money(2n, 'USD'))).toEqual(money(2n, 'USD'));
    expect(moneyIntersect(money(1n, 'USD'), money(2n, 'USD'))).toEqual(money(1n, 'USD'));
    expect(moneyIntersect(money(5n, 'USD'), money(2n, 'EUR'))).toBeUndefined();
  });
});

describe('windows', () => {
  const t = (s: string) => timestamp(s);
  const nine = t('2026-10-30T09:00:00.000Z');
  const ten = t('2026-10-30T10:00:00.000Z');
  const eleven = t('2026-10-30T11:00:00.000Z');

  it('accepts only canonical timestamps', () => {
    expect(isTimestamp('2026-10-30T09:00:00.000Z')).toBe(true);
    expect(isTimestamp('2026-10-30T09:00:00Z')).toBe(false);
    expect(isTimestamp('2026-02-30T09:00:00.000Z')).toBe(false);
    expect(code(() => timestamp('yesterday'))).toBe('usage.invalid_argument');
  });

  it('includes the start and excludes the end', () => {
    const win = { notBefore: nine, notAfter: ten };
    expect(windowContains(win, nine)).toBe(true);
    expect(windowContains(win, ten)).toBe(false);
    expect(windowContains({}, ten)).toBe(true);
  });

  it('intersects to the latest start and earliest end; empty when they cross', () => {
    expect(windowIntersect({ notBefore: nine, notAfter: eleven }, { notBefore: ten })).toEqual({ notBefore: ten, notAfter: eleven });
    expect(windowIntersect({ notAfter: ten }, { notAfter: eleven })).toEqual({ notAfter: ten });
    expect(windowIntersect({}, {})).toEqual({});
    expect(windowIsEmpty(windowIntersect({ notAfter: nine }, { notBefore: ten }))).toBe(true);
    expect(windowIsEmpty({ notBefore: ten, notAfter: ten })).toBe(true);
  });

  it('treats an empty window as within anything, and checks bounds otherwise', () => {
    expect(windowWithin({ notBefore: ten, notAfter: nine }, { notBefore: eleven })).toBe(true);
    expect(windowWithin({ notBefore: ten, notAfter: eleven }, { notBefore: nine })).toBe(true);
    expect(windowWithin({ notBefore: nine }, { notBefore: ten })).toBe(false);
    expect(windowWithin({}, { notAfter: ten })).toBe(false);
  });

  it('intersection lies within both sides (property)', () => {
    const ts = fc.integer({ min: 0, max: 100 }).map((m) => new Date(Date.UTC(2026, 9, 30, 0, m)).toISOString() as Timestamp);
    const win = fc.record({ notBefore: ts, notAfter: ts }, { requiredKeys: [] });
    fc.assert(fc.property(win, win, (a, b) => windowWithin(windowIntersect(a, b), a) && windowWithin(windowIntersect(a, b), b)));
  });
});

describe('authority', () => {
  const root = p('/p');
  const holder: Authority = {
    files: { read: [p('/p')], write: [w('/p/src')] },
    network: { mode: 'allowlist', hosts: [host('*.example.com')] },
    commands: [p('/usr/bin/git')],
    credentials: ['GITHUB_TOKEN'],
    flows: [{ from: { paths: [p('/p')] }, to: { host: host('*.example.com') } }],
  };

  it('passes a request within the holder unchanged', () => {
    const request: Authority = { ...holder, files: { read: [p('/p/docs')], write: [w('/p/src/a')] }, network: { mode: 'allowlist', hosts: [host('api.example.com')] } };
    expect(attenuate(holder, request)).toBe(request);
    expect(attenuate(holder, NO_AUTHORITY)).toBe(NO_AUTHORITY);
  });

  it('refuses a request beyond the holder and lists exactly the excess', () => {
    const request: Authority = {
      files: { read: [p('/etc')], write: [w('/p/docs')] },
      network: { mode: 'allowlist', hosts: [host('evil.org'), host('api.example.com')] },
      commands: [p('/usr/bin/curl')],
      credentials: ['AWS_SECRET'],
      flows: [{ from: { credential: 'GITHUB_TOKEN' }, to: { host: host('evil.org') } }],
    };
    try {
      attenuate(holder, request);
      throw new Error('expected a refusal');
    } catch (e) {
      const failure = e as AasFailure;
      expect(failure.code).toBe('denied.outside_authority');
      expect(failure.details).toMatchObject({ excess: { read: ['/etc'], write: ['/p/docs'], network: ['evil.org'], commands: ['/usr/bin/curl'], credentialNames: ['AWS_SECRET'] } });
    }
  });

  it('treats network modes in order: off within everything, open within only open', () => {
    const off = { ...NO_AUTHORITY };
    const open: Authority = { ...NO_AUTHORITY, network: { mode: 'open' } };
    expect(authorityWithin(off, holder)).toBe(true);
    expect(authorityWithin(open, holder)).toBe(false);
    expect(authorityWithin(holder, open)).toBe(false);
    expect(authorityWithin({ ...NO_AUTHORITY, network: holder.network }, open)).toBe(true);
    expect(excess(open, holder).network).toBe('open');
    expect(excess({ ...NO_AUTHORITY, network: { mode: 'allowlist', hosts: [host('a.org')] } }, NO_AUTHORITY).network).toEqual(['a.org']);
  });

  it('checks shape: writable paths, commands outside writable paths, open network only at the root', () => {
    expect(() => { checkAuthority(holder, root, { isRoot: false }); }).not.toThrow();
    expect(code(() => { checkAuthority({ ...holder, files: { read: [], write: [w('/p/.aas/state.db')] } }, root, { isRoot: false }); })).toBe('denied.outside_authority');
    expect(code(() => { checkAuthority({ ...holder, commands: [p('/p/src/tool')] }, root, { isRoot: false }); })).toBe('denied.outside_authority');
    expect(code(() => { checkAuthority({ ...holder, network: { mode: 'open' } }, root, { isRoot: false }); })).toBe('denied.outside_authority');
    expect(() => { checkAuthority({ ...holder, network: { mode: 'open' } }, root, { isRoot: true }); }).not.toThrow();
    expect(code(() => { checkAuthority({ ...holder, network: { mode: 'allowlist', hosts: [] } }, root, { isRoot: true }); })).toBe('usage.invalid_argument');
  });

  it('applies only the limits that name a dimension; an absent limit changes nothing', () => {
    expect(applyLimits(holder, [{}])).toEqual(holder);
    expect(applyLimits(holder, [])).toEqual(holder);
    const limited = applyLimits(holder, [{ hosts: [host('api.example.com')], files: { read: [p('/p/docs')] } }, { commands: [], credentials: ['GITHUB_TOKEN'] }]);
    expect(limited.network).toEqual({ mode: 'allowlist', hosts: ['api.example.com'] });
    expect(limited.files).toEqual({ read: ['/p/docs'], write: ['/p/src'] });
    expect(limited.commands).toEqual([]);
    expect(limited.credentials).toEqual(['GITHUB_TOKEN']);
    expect(applyLimits(holder, [{ hosts: [host('other.org')] }]).network).toEqual({ mode: 'off' });
    expect(applyLimits({ ...holder, network: { mode: 'open' } }, [{ hosts: [host('a.org')] }]).network).toEqual({ mode: 'allowlist', hosts: ['a.org'] });
    expect(applyLimits({ ...holder, network: { mode: 'off' } }, [{ hosts: [host('a.org')] }]).network).toEqual({ mode: 'off' });
    expect(applyLimits(holder, [{ flows: [] }]).flows).toEqual([]);
    expect(applyLimits(holder, [{ files: { write: [w('/p/src/x')] } }]).files.write).toEqual(['/p/src/x']);
  });

  it('never widens: limited authority is always within the original (property)', () => {
    const hostSet = fc.array(fc.constantFrom(...(['a.org', '*.example.com', 'api.example.com', 'b.org'] as Host[])), { maxLength: 3 });
    const paths = fc.array(fc.constantFrom(...(['/p', '/p/src', '/p/docs', '/q'] as CanonicalPath[])), { maxLength: 3 });
    const limit = fc.record({ hosts: hostSet, files: fc.record({ read: paths }, { requiredKeys: [] }) }, { requiredKeys: [] });
    fc.assert(fc.property(fc.array(limit, { maxLength: 3 }), (limits) => authorityWithin(applyLimits(holder, limits), holder)));
  });

  it('combines budgets and windows, empty when currencies differ or windows cross', () => {
    const nine = timestamp('2026-10-30T09:00:00.000Z');
    const ten = timestamp('2026-10-30T10:00:00.000Z');
    expect(combineLimits([{ budget: money(5n, 'USD') }, { budget: money(3n, 'USD') }, {}])).toEqual({ budget: money(3n, 'USD') });
    expect(combineLimits([{ budget: money(5n, 'USD') }, { budget: money(3n, 'EUR') }])).toBe('empty');
    expect(combineLimits([{ window: { notBefore: ten } }, { window: { notAfter: nine } }])).toBe('empty');
    expect(combineLimits([{ window: { notBefore: nine } }, { window: { notAfter: ten } }])).toEqual({ window: { notBefore: nine, notAfter: ten } });
    expect(combineLimits([])).toEqual({});
  });
});
