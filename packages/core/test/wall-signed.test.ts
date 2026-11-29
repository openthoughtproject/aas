import { describe, expect, it } from 'vitest';
import type { AgentWritablePath } from '../src/wall/paths.js';
import { canonicalPath } from '../src/wall/paths.js';
import { MAX_MICRO_UNITS, money } from '../src/wall/money.js';
import { host } from '../src/wall/hosts.js';
import { timestamp } from '../src/wall/window.js';
import { NO_AUTHORITY } from '../src/wall/authority.js';
import type { Contract } from '../src/wall/contracts.js';
import { generateKeyPair } from '../src/crypto/ed25519.js';
import { seedCustody } from '../src/crypto/custody.js';
import type { SignedContract } from '../src/wall/signed.js';
import { bind, contractJson, decodeMoney, encodeMoney, signAward, termsHashOf, verifySigned } from '../src/wall/signed.js';

const t = (s: string) => timestamp(`2026-11-12T${s}:00.000Z`);
const sentinel = generateKeyPair();
const other = generateKeyPair();
const sentinelCustody = seedCustody(sentinel.privateKey);

const supervision: Contract = {
  id: 'sup', projectId: 'pr', purpose: 'Write the docs', issuedAt: t('09:10'), parent: 'root', expiresAt: t('12:00'),
  authority: { ...NO_AUTHORITY, files: { read: [canonicalPath('/p')], write: [canonicalPath('/p/docs') as AgentWritablePath] } },
  limits: { budget: money(100n, 'USD'), window: { notAfter: t('12:00') } },
  kind: 'supervision', awarder: { sentinel: true }, awardee: { supervisor: 's1' },
};
const task: Contract = {
  id: 'task', projectId: 'pr', purpose: 'Write chapter 1', issuedAt: t('09:20'), parent: 'sup', expiresAt: t('11:00'), supersedes: 'task-0',
  authority: NO_AUTHORITY, limits: { budget: money(10n, 'USD'), files: { write: [canonicalPath('/p/docs/ch1') as AgentWritablePath] } },
  kind: 'task', awarder: { supervisor: 's1' }, awardee: { attempt: 'a1' },
};
/** The value, which the test has just made, so it is present. */
function must<T>(value: T | undefined): T {
  if (value === undefined) throw new Error('missing');
  return value;
}

const terms = { criteria: ['chapter 1 exists', 'tests pass'], budget: encodeMoney(money(10n, 'USD')) };

describe('money as JSON', () => {
  it('round-trips exactly, up to the largest amount', () => {
    for (const m of [money(0n, 'USD'), money(MAX_MICRO_UNITS, 'EUR')]) expect(decodeMoney(encodeMoney(m))).toEqual(m);
  });

  it.each([
    ['a number', { microUnits: 1, currency: 'USD' }],
    ['a leading zero', { microUnits: '01', currency: 'USD' }],
    ['a sign', { microUnits: '-1', currency: 'USD' }],
    ['more than int64', { microUnits: '9223372036854775808', currency: 'USD' }],
    ['an extra key', { microUnits: '1', currency: 'USD', x: 1 }],
    ['a bad currency', { microUnits: '1', currency: 'usd' }],
    ['an array', ['1', 'USD']],
    ['null', null],
  ])('refuses %s', (_name, value) => {
    expect(() => decodeMoney(value)).toThrow();
  });
});

describe('signed contracts', () => {
  it('signs, acknowledges and verifies a supervision contract', () => {
    const signed = bind(signAward(supervision, terms, sentinelCustody), sentinelCustody);
    expect(signed.termsHash).toBe(termsHashOf(terms));
    expect(signed.binding && 'sentinelAck' in signed.binding).toBe(true);
    expect(verifySigned(signed, sentinel.publicKey)).toBe(true);
  });

  it('binds a task contract to its attempt and countersigns it', () => {
    const signed = bind(signAward(task, terms, sentinelCustody), sentinelCustody);
    expect(signed.binding).toEqual({ attempt: 'a1' });
    expect(verifySigned(signed, sentinel.publicKey)).toBe(true);
  });

  it('refuses altered terms, an altered contract, another key, and a missing or wrong binding', () => {
    const sup = bind(signAward(supervision, terms, sentinelCustody), sentinelCustody);
    const tk = bind(signAward(task, terms, sentinelCustody), sentinelCustody);
    expect(verifySigned({ ...sup, terms: { ...terms, criteria: ['nothing'] } }, sentinel.publicKey)).toBe(false);
    expect(verifySigned({ ...sup, termsHash: termsHashOf({}), terms: {} }, sentinel.publicKey)).toBe(false);
    expect(verifySigned({ ...sup, contract: { ...supervision, purpose: 'Something else' } }, sentinel.publicKey)).toBe(false);
    expect(verifySigned({ ...sup, contract: { ...supervision, limits: { budget: money(101n, 'USD') } } }, sentinel.publicKey)).toBe(false);
    expect(verifySigned(sup, other.publicKey)).toBe(false);
    const unbound: SignedContract = { contract: sup.contract, terms: sup.terms, termsHash: sup.termsHash, signature: sup.signature };
    expect(verifySigned(unbound, sentinel.publicKey)).toBe(false);
    expect(verifySigned({ ...sup, binding: { attempt: 'a1' } }, sentinel.publicKey)).toBe(false);
    expect(verifySigned({ ...sup, countersignature: must(tk.countersignature) }, sentinel.publicKey)).toBe(false);
    expect(verifySigned({ ...tk, binding: { attempt: 'a2' } }, sentinel.publicKey)).toBe(false);
    expect(verifySigned({ ...tk, binding: must(sup.binding) }, sentinel.publicKey)).toBe(false);
    const uncountersigned: SignedContract = { contract: tk.contract, terms: tk.terms, termsHash: tk.termsHash, signature: tk.signature, binding: must(tk.binding) };
    expect(verifySigned(uncountersigned, sentinel.publicKey)).toBe(false);
    // A countersignature for one attempt never verifies for another attempt's contract.
    const otherTask = bind(signAward({ ...task, awardee: { attempt: 'a2' } }, terms, sentinelCustody), sentinelCustody);
    expect(verifySigned({ ...otherTask, countersignature: must(tk.countersignature) }, sentinel.publicKey)).toBe(false);
  });

  it('puts every field, and only defined ones, into what the award covers', () => {
    const json = contractJson(task) as Record<string, unknown>;
    expect(json.supersedes).toBe('task-0');
    expect(json.limits).toEqual({ budget: { microUnits: '10', currency: 'USD' }, files: { write: ['/p/docs/ch1'] } });
    expect('supersedes' in (contractJson(supervision) as object)).toBe(false);
    expect((contractJson(supervision) as Record<string, unknown>).limits).toEqual({ budget: { microUnits: '100', currency: 'USD' }, window: { notAfter: t('12:00') } });
    const every: Contract = {
      ...task,
      limits: { files: { read: [canonicalPath('/p')] }, hosts: [host('a.org')], commands: [canonicalPath('/usr/bin/git')], credentials: ['K'], flows: [{ from: { credential: 'K' }, to: { host: host('a.org') } }] },
    };
    expect((contractJson(every) as Record<string, unknown>).limits).toEqual({
      files: { read: ['/p'] }, hosts: ['a.org'], commands: ['/usr/bin/git'], credentials: ['K'], flows: [{ from: { credential: 'K' }, to: { host: 'a.org' } }],
    });
  });
});
