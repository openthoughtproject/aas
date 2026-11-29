import { describe, expect, it } from 'vitest';
import { AasFailure } from '../src/failure.js';
import type { AgentWritablePath } from '../src/wall/paths.js';
import { canonicalPath, isAgentWritable, isCanonicalPath, mayWrite } from '../src/wall/paths.js';
import { host, hostsIntersect, isHost } from '../src/wall/hosts.js';
import { MAX_MICRO_UNITS, addMoney, charge, money } from '../src/wall/money.js';
import { isTimestamp, timestamp, windowContains, windowIntersect, windowWithin } from '../src/wall/window.js';
import type { Flow } from '../src/wall/flows.js';
import { flowWithin, flowsExcess, flowsIntersect, flowsSubset, sourceIntersect, sourceWithin } from '../src/wall/flows.js';
import type { Authority } from '../src/wall/authority.js';
import { NO_AUTHORITY, applyLimits, attenuate, checkAuthority, combineLimits, excess, limitsWithin } from '../src/wall/authority.js';

/**
 * The edges of the wall's set algebra and its refusals: exact boundaries, exact messages and details, and
 * the cases where one operand of a condition decides the answer on its own.
 */

const p = (s: string) => canonicalPath(s);
const w = (s: string) => canonicalPath(s) as AgentWritablePath;
const t = (s: string) => timestamp(`2026-10-30T${s}:00.000Z`);

function failure(fn: () => unknown): { code: string; message: string; details: unknown } {
  try {
    fn();
  } catch (e) {
    const f = e as AasFailure;
    return { code: f.code, message: f.message, details: f.details };
  }
  return { code: 'no failure', message: '', details: undefined };
}

describe('paths', () => {
  it('needs a leading slash', () => {
    expect(isCanonicalPath('ab')).toBe(false);
    expect(failure(() => canonicalPath('ab'))).toEqual({ code: 'usage.invalid_argument', message: 'Not a canonical absolute path.', details: { path: 'ab' } });
  });

  it('protects control-file names at any depth, folded as the filesystem folds them, and checks only what lies below the root', () => {
    expect(isAgentWritable(p('/p/aas.yaml/notes.md'), p('/p'))).toBe(false);
    expect(isAgentWritable(p('/p/x.library.yaml/a'), p('/p'))).toBe(false);
    expect(isAgentWritable(p('/p/.env.d/sub'), p('/p'))).toBe(false);
    expect(isAgentWritable(p('/p/.aa\u017f/db'), p('/p'))).toBe(false);
    expect(isAgentWritable(p('/p/.GIT/config'), p('/p'))).toBe(false);
    expect(isAgentWritable(p('/p/environment/a'), p('/p'))).toBe(true);
    expect(isAgentWritable(p('/srv/.aas/p/src/a.ts'), p('/srv/.aas/p'))).toBe(true);
    expect(isAgentWritable(p('/srv/.aas/p/.aas/x'), p('/srv/.aas/p'))).toBe(false);
  });

  it('lets any one write grant cover a write', () => {
    expect(mayWrite(p('/p/src/a.ts'), [p('/p/src'), p('/p/docs')], p('/p'))).toBe(true);
  });
});

describe('hosts', () => {
  it.each([
    ['a.com:1', true], ['a.com:65535', true], ['a.com:10', true], ['a.com:0', false], ['a.com:65536', false], ['a.com:080', false],
    ['a:b.com', false], ['a.com:443x', false], ['a.1b', true], ['a.b1', true], ['a.12', false], ['a.b.123', false],
    [`${'a'.repeat(63)}.${'b'.repeat(63)}.${'c'.repeat(63)}.${'d'.repeat(61)}`, true],
    [`${'a'.repeat(63)}.${'b'.repeat(63)}.${'c'.repeat(63)}.${'d'.repeat(62)}`, false],
  ])('%s is a host: %s', (value, ok) => {
    expect(isHost(value)).toBe(ok);
  });

  it('explains a refusal', () => {
    expect(failure(() => host('a'))).toEqual({ code: 'usage.invalid_argument', message: 'Not a canonical host.', details: { host: 'a' } });
  });

  it('intersects to a sorted set with no entry covered by another', () => {
    expect(hostsIntersect([host('b.com'), host('a.com')], [host('a.com'), host('b.com')])).toEqual(['a.com', 'b.com']);
    expect(hostsIntersect([host('*.a.com'), host('x.a.com')], [host('*.a.com')])).toEqual(['*.a.com']);
  });
});

describe('money', () => {
  it('holds exactly int64 and three-letter codes', () => {
    expect(money(MAX_MICRO_UNITS, 'USD').microUnits).toBe(2n ** 63n - 1n);
    expect(failure(() => money(MAX_MICRO_UNITS + 1n, 'USD')))
      .toEqual({ code: 'usage.invalid_argument', message: 'Not a valid amount of money.', details: { microUnits: '9223372036854775808', currency: 'USD' } });
    expect(() => money(1n, 'USDX')).toThrow(AasFailure);
    expect(() => money(1n, 'XUSD')).toThrow(AasFailure);
  });

  it('adds up to exactly the largest amount, never across currencies', () => {
    expect(addMoney(money(MAX_MICRO_UNITS - 1n, 'USD'), money(1n, 'USD')).microUnits).toBe(MAX_MICRO_UNITS);
    expect(failure(() => addMoney(money(MAX_MICRO_UNITS, 'USD'), money(1n, 'USD'))))
      .toEqual({ code: 'denied.budget_exceeded', message: 'The amount exceeds the largest budget AAS can hold.', details: {} });
    expect(failure(() => addMoney(money(1n, 'USD'), money(1n, 'EUR'))))
      .toEqual({ code: 'denied.currency_mismatch', message: 'Amounts in different currencies are never combined.', details: { a: 'USD', b: 'EUR' } });
  });

  it('refuses a negative unit count, a negative price and a zero denominator, each on its own', () => {
    const refusal = { code: 'usage.invalid_argument', message: 'Charges are non-negative with a positive denominator.', details: {} };
    expect(failure(() => charge(-1n, 1n, 1n, 'USD'))).toEqual(refusal);
    expect(failure(() => charge(1n, -1n, 1n, 'USD'))).toEqual(refusal);
    expect(failure(() => charge(1n, 1n, 0n, 'USD'))).toEqual(refusal);
  });
});

describe('time windows', () => {
  it('accepts only the canonical form, even for a date JavaScript can write', () => {
    expect(isTimestamp('+010000-01-01T00:00:00.000Z')).toBe(false);
    expect(failure(() => timestamp('x'))).toEqual({ code: 'usage.invalid_argument', message: 'Not a canonical timestamp.', details: { timestamp: 'x' } });
  });

  it('excludes moments before the start', () => {
    expect(windowContains({ notBefore: t('10:00'), notAfter: t('11:00') }, t('09:00'))).toBe(false);
  });

  it('treats a missing start as unbounded', () => {
    expect(windowWithin({ notAfter: t('10:30') }, { notBefore: t('10:00'), notAfter: t('11:00') })).toBe(false);
  });

  it('leaves out bounds neither window has', () => {
    expect(windowIntersect({}, {})).toStrictEqual({});
  });
});

describe('flows', () => {
  const tool = { kind: 'tool', name: 'fetch', contentHash: 'ab' } as const;
  const toA: Flow = { from: { credential: 'X' }, to: { host: host('a.org') } };
  const toB: Flow = { from: { credential: 'X' }, to: { host: host('b.org') } };
  const fromY: Flow = { from: { credential: 'Y' }, to: { host: host('a.org') } };

  it('matches tools by name as well as content', () => {
    expect(sourceWithin({ toolOutput: tool }, { toolOutput: { ...tool, name: 'other' } })).toBe(false);
  });

  it('intersects path sources only with path sources', () => {
    expect(sourceIntersect({ paths: [p('/p')] }, { credential: 'X' })).toBeUndefined();
  });

  it('needs both the source and the destination to match', () => {
    expect(flowWithin(toA, toB)).toBe(false);
    expect(flowsSubset([toA], [toA, fromY])).toBe(true);
    expect(flowsExcess([toA, toB], [toA])).toEqual([toB]);
    expect(flowsIntersect([toA], [toB])).toEqual([]);
  });
});

describe('authority refusals and limits', () => {
  const root = p('/p');
  const base: Authority = { ...NO_AUTHORITY, files: { read: [], write: [w('/p/src'), w('/p/docs')] } };

  it('explains each shape refusal', () => {
    expect(failure(() => checkAuthority({ ...base, files: { read: [], write: [w('/p/.git')] } }, root, { isRoot: true })))
      .toEqual({ code: 'denied.outside_authority', message: 'These paths can never be granted for writing.', details: { paths: ['/p/.git'] } });
    expect(failure(() => checkAuthority({ ...base, commands: [p('/p/src/tool')] }, root, { isRoot: true })))
      .toEqual({ code: 'denied.outside_authority', message: 'A command may not lie inside a path the same grant can write.', details: { commands: ['/p/src/tool'] } });
    expect(failure(() => checkAuthority({ ...base, network: { mode: 'open' } }, root, { isRoot: false })))
      .toEqual({ code: 'denied.outside_authority', message: 'Open network exists only on the root grant.', details: {} });
    expect(failure(() => checkAuthority({ ...base, network: { mode: 'allowlist', hosts: [] } }, root, { isRoot: true })))
      .toEqual({ code: 'usage.invalid_argument', message: 'An allowlist needs at least one host; use mode "off" for none.', details: {} });
  });

  it('reports exactly the excess', () => {
    const holder: Authority = { ...NO_AUTHORITY, network: { mode: 'open' }, commands: [p('/usr/bin/git')] };
    const request: Authority = { ...NO_AUTHORITY, network: { mode: 'open' }, commands: [p('/usr/bin/git'), p('/usr/bin/curl')] };
    expect(excess(request, holder)).toEqual({ read: [], write: [], network: [], commands: ['/usr/bin/curl'], credentialNames: [], flows: [] });
    expect(excess(NO_AUTHORITY, NO_AUTHORITY).network).toEqual([]);
    const listed: Authority = { ...NO_AUTHORITY, network: { mode: 'allowlist', hosts: [host('a.org')] } };
    expect(excess(listed, listed).network).toEqual([]);
    expect(failure(() => attenuate(holder, { ...request, credentials: ['K'] })).message).toBe('The request asks for more than its grantor holds.');
  });

  it('narrows credentials to a sorted intersection', () => {
    const a: Authority = { ...NO_AUTHORITY, credentials: ['B', 'A', 'C'] };
    expect(applyLimits(a, [{ credentials: ['C', 'A'] }]).credentials).toEqual(['A', 'C']);
    expect(applyLimits(a, [{ credentials: ['B'] }]).credentials).toEqual(['B']);
  });

  it('combines a window with limits that have none, and leaves out what no limit names', () => {
    const window = { notBefore: t('09:00'), notAfter: t('10:00') };
    expect(combineLimits([{ window }, { budget: money(1n, 'USD') }])).toStrictEqual({ budget: money(1n, 'USD'), window });
    expect(combineLimits([])).toStrictEqual({});
  });

  it('refuses a child without a budget under a parent with one', () => {
    expect(limitsWithin({}, { budget: money(1n, 'USD') })).toBe(false);
  });
});
