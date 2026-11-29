import { describe, expect, it } from 'vitest';
import fc from 'fast-check';
import { AasFailure } from '../src/failure.js';
import { fingerprint } from '../src/canonical/domain.js';
import type { AgentWritablePath } from '../src/wall/paths.js';
import { canonicalPath } from '../src/wall/paths.js';
import { host } from '../src/wall/hosts.js';
import { money } from '../src/wall/money.js';
import { timestamp } from '../src/wall/window.js';
import type { Authority } from '../src/wall/authority.js';
import { NO_AUTHORITY, authorityWithin } from '../src/wall/authority.js';
import type { AwardContext, Contract, StatusChange } from '../src/wall/contracts.js';
import { checkAward, checkSupersession, contractStatus, effectiveAuthority, sameParty } from '../src/wall/contracts.js';
import type { Graph, Revocation } from '../src/wall/revocation.js';
import { authorityHash, blockedForCause, cascade } from '../src/wall/revocation.js';
import type { Guardrail } from '../src/wall/guardrails.js';
import { applyGuardrails, atLeastAsStrict } from '../src/wall/guardrails.js';
import type { Assessment, Evidence, TaskState } from '../src/wall/goals.js';
import { groupSucceeds, isCorroborated, latestAssessments } from '../src/wall/goals.js';

const p = (s: string) => canonicalPath(s);
const w = (s: string) => canonicalPath(s) as AgentWritablePath;
const t = (s: string) => timestamp(`2026-10-30T${s}:00.000Z`);
const root = p('/p');

function code(fn: () => unknown): string {
  try {
    fn();
  } catch (e) {
    return (e as AasFailure).code;
  }
  return 'no failure';
}

const wide: Authority = {
  files: { read: [p('/p')], write: [w('/p/src'), w('/p/docs')] },
  network: { mode: 'allowlist', hosts: [host('*.example.com')] },
  commands: [p('/usr/bin/git')],
  credentials: ['GITHUB_TOKEN'],
  flows: [],
};
const rootContract: Contract = {
  id: 'root', projectId: 'pr', purpose: 'The project', issuedAt: t('09:00'), authority: wide, limits: {},
  kind: 'root', awarder: { human: 'h' }, awardee: { sentinel: true }, parent: null, expiresAt: null, approval: 'ap',
};
const supervision: Contract = {
  id: 'sup', projectId: 'pr', purpose: 'Write the docs', issuedAt: t('09:10'), parent: 'root', expiresAt: t('12:00'),
  authority: { ...NO_AUTHORITY, files: { read: [p('/p')], write: [w('/p/docs')] } }, limits: { budget: money(100n, 'USD') },
  kind: 'supervision', awarder: { sentinel: true }, awardee: { supervisor: 's1' },
};
const task: Contract = {
  id: 'task', projectId: 'pr', purpose: 'Write chapter 1', issuedAt: t('09:20'), parent: 'sup', expiresAt: t('11:00'),
  authority: { ...NO_AUTHORITY, files: { read: [p('/p/docs')], write: [w('/p/docs/ch1')] } }, limits: { budget: money(10n, 'USD') },
  kind: 'task', awarder: { supervisor: 's1' }, awardee: { attempt: 'a1' },
};

const ctx: AwardContext = { projectRoot: root, now: t('09:30'), statusOf: () => 'active', forCause: new Set() };

describe('awarding contracts', () => {
  it('accepts a well-formed chain: root -> supervision -> task', () => {
    expect(() => checkAward(rootContract, undefined, ctx)).not.toThrow();
    expect(() => checkAward(supervision, rootContract, ctx)).not.toThrow();
    expect(() => checkAward(task, supervision, ctx)).not.toThrow();
  });

  it('refuses a task that asks for more than its supervision contract holds', () => {
    const greedy: Contract = { ...task, authority: { ...task.authority, files: { read: [p('/p')], write: [w('/p/src')] } } };
    expect(code(() => checkAward(greedy, supervision, ctx))).toBe('denied.outside_authority');
  });

  it('refuses awards by anyone but the parent\'s holder, and self-awards', () => {
    expect(code(() => checkAward({ ...task, awarder: { supervisor: 's2' } }, supervision, ctx))).toBe('denied.outside_authority');
    const self = { ...task, awardee: { supervisor: 's1' } } as unknown as Contract;
    expect(code(() => checkAward(self, supervision, ctx))).toBe('denied.outside_authority');
  });

  it('refuses kinds a parent may not parent, a missing parent, other projects, and bad expiry', () => {
    expect(code(() => checkAward({ ...task, parent: 'root' }, rootContract, ctx))).toBe('denied.outside_authority');
    expect(code(() => checkAward(task, undefined, ctx))).toBe('denied.no_contract');
    expect(code(() => checkAward({ ...task, parent: 'other' }, supervision, ctx))).toBe('denied.no_contract');
    expect(code(() => checkAward({ ...task, projectId: 'other' }, supervision, ctx))).toBe('denied.outside_authority');
    expect(code(() => checkAward({ ...task, expiresAt: t('09:20') }, supervision, ctx))).toBe('denied.outside_authority');
    expect(code(() => checkAward({ ...task, expiresAt: t('13:00') }, supervision, ctx))).toBe('denied.outside_authority');
    expect(code(() => checkAward(rootContract, supervision, ctx))).toBe('denied.outside_authority');
    const factoryAsParent: Contract = { ...supervision, id: 'f', kind: 'factory', awarder: { sentinel: true }, awardee: { factory: true } };
    expect(code(() => checkAward({ ...task, parent: 'f', awarder: { supervisor: 's1' } }, factoryAsParent, ctx))).toBe('denied.outside_authority');
  });

  it('refuses ill-formed authority whatever the parent holds', () => {
    expect(code(() => checkAward({ ...task, authority: { ...task.authority, files: { read: [], write: [w('/p/.aas')] } } }, supervision, ctx))).toBe('denied.outside_authority');
  });

  it('narrows a contract by its own limits', () => {
    const limited: Contract = { ...supervision, limits: { files: { write: [w('/p/docs/ch2')] } } };
    expect(effectiveAuthority(limited).files.write).toEqual(['/p/docs/ch2']);
    expect(code(() => checkAward(task, limited, ctx))).toBe('denied.outside_authority');
  });

  it('attenuates budgets and windows, and requires a budget below the root', () => {
    expect(code(() => checkAward({ ...task, limits: { budget: money(500n, 'USD') } }, supervision, ctx))).toBe('denied.outside_authority');
    expect(code(() => checkAward({ ...task, limits: { budget: money(5n, 'EUR') } }, supervision, ctx))).toBe('denied.outside_authority');
    expect(code(() => checkAward({ ...task, limits: {} }, supervision, ctx))).toBe('denied.outside_authority');
    const windowed: Contract = { ...supervision, limits: { budget: money(100n, 'USD'), window: { notAfter: t('10:00') } } };
    expect(code(() => checkAward(task, windowed, ctx))).toBe('denied.outside_authority');
    expect(() => checkAward({ ...task, limits: { budget: money(10n, 'USD'), window: { notAfter: t('09:59') } } }, windowed, ctx)).not.toThrow();
  });

  it('refuses awards from a parent that is not active, and authority revoked for cause', () => {
    for (const status of ['suspended', 'revoked', 'expired', 'superseded', 'fulfilled'] as const) {
      expect(code(() => checkAward(task, supervision, { ...ctx, statusOf: () => status }))).toBe('denied.revoked');
    }
    expect(code(() => checkAward(task, supervision, { ...ctx, forCause: new Set([authorityHash(task.authority)]) }))).toBe('denied.revoked');
    expect(code(() => checkAward(rootContract, undefined, { ...ctx, forCause: new Set([authorityHash(wide)]) }))).toBe('denied.revoked');
  });

  it('lets a supervisor nest a group within its own, and only that supervisor', () => {
    const nested: Contract = {
      id: 'sup2', projectId: 'pr', purpose: 'One chapter', issuedAt: t('09:15'), parent: 'sup', expiresAt: t('11:30'),
      authority: { ...NO_AUTHORITY, files: { read: [p('/p/docs')], write: [w('/p/docs/ch2')] } }, limits: { budget: money(50n, 'USD') },
      kind: 'supervision', awarder: { supervisor: 's1' }, awardee: { supervisor: 's2' },
    };
    expect(() => checkAward(nested, supervision, ctx)).not.toThrow();
    expect(code(() => checkAward({ ...nested, awarder: { sentinel: true } }, supervision, ctx))).toBe('denied.outside_authority');
  });

  it('compares parties structurally', () => {
    expect(sameParty({ supervisor: 'a' }, { supervisor: 'a' })).toBe(true);
    expect(sameParty({ supervisor: 'a' }, { attempt: 'a' })).toBe(false);
  });
});

describe('supersession', () => {
  it('re-validates against the parent\'s current authority and keeps the fixed fields', () => {
    const renewed: Contract = { ...task, id: 'task2', supersedes: 'task', issuedAt: t('10:00') };
    expect(() => checkSupersession(renewed, task, supervision, ctx)).not.toThrow();
    const narrowedParent: Contract = { ...supervision, limits: { files: { write: [w('/p/docs/other')] } } };
    expect(code(() => checkSupersession(renewed, task, narrowedParent, ctx))).toBe('denied.outside_authority');
    expect(code(() => checkSupersession({ ...renewed, purpose: 'Something else' }, task, supervision, ctx))).toBe('denied.outside_authority');
    expect(code(() => checkSupersession({ ...renewed, supersedes: 'nope' }, task, supervision, ctx))).toBe('denied.outside_authority');
    expect(code(() => checkSupersession({ ...renewed, awardee: { attempt: 'a2' } }, task, supervision, ctx))).toBe('denied.outside_authority');
    expect(code(() => checkSupersession(renewed, task, supervision, { ...ctx, statusOf: (id) => (id === 'task' ? 'revoked' : 'active') }))).toBe('denied.revoked');
    // A lapsed lease cannot be renewed (decision log §53).
    expect(code(() => checkSupersession(renewed, task, supervision, { ...ctx, statusOf: (id) => (id === 'task' ? 'expired' : 'active') }))).toBe('denied.revoked');
  });
});

describe('contract status', () => {
  const at = (status: StatusChange['status'], when: string): StatusChange => ({ contract: 'task', status, at: t(when) });

  it('is active, expires on the clock, and the root never expires', () => {
    expect(contractStatus(task, [], t('10:00'))).toBe('active');
    expect(contractStatus(task, [], t('11:00'))).toBe('expired');
    expect(contractStatus(rootContract, [], t('23:00'))).toBe('active');
  });

  it('can be suspended and reinstated, but revocation, supersession and fulfilment are final', () => {
    expect(contractStatus(task, [at('suspended', '09:30')], t('10:00'))).toBe('suspended');
    expect(contractStatus(task, [at('suspended', '09:30'), at('reinstated', '09:40')], t('10:00'))).toBe('active');
    expect(contractStatus(task, [at('revoked', '09:30'), at('reinstated', '09:40')], t('10:00'))).toBe('revoked');
    expect(contractStatus(task, [at('superseded', '09:30')], t('12:00'))).toBe('superseded');
    expect(contractStatus(task, [at('fulfilled', '09:30')], t('12:00'))).toBe('fulfilled');
    expect(contractStatus(task, [at('expired', '09:30'), at('reinstated', '09:31')], t('10:00'))).toBe('expired');
    expect(contractStatus(task, [at('suspended', '09:30')], t('11:30'))).toBe('expired');
  });

  it('ignores future changes and other contracts\' changes', () => {
    expect(contractStatus(task, [at('revoked', '10:30')], t('10:00'))).toBe('active');
    expect(contractStatus(task, [{ contract: 'other', status: 'revoked', at: t('09:30') }], t('10:00'))).toBe('active');
  });
});

describe('revocation cascade', () => {
  const graph: Graph = {
    parentOf: new Map([['sup', 'root'], ['task', 'sup'], ['task2', 'sup'], ['sub', 'sup'], ['subtask', 'sub']]),
    grants: new Map([['task', ['tool:1']], ['task2', ['skill:1']]]),
    dependsOn: new Map([['skill:1', ['tool:1']], ['agent:1', ['skill:1']]]),
    signedBy: new Map([['sub', 'k2'], ['sup', 'k1'], ['task', 'k1']]),
    approvedBy: new Map([['root', 'ap1']]),
  };

  it('takes every descendant of a revoked contract', () => {
    expect([...cascade(graph, [{ contract: 'sup' }]).contracts].sort()).toEqual(['sub', 'subtask', 'sup', 'task', 'task2']);
  });

  it('takes contracts granting a revoked manifest, and manifests depending on it', () => {
    const r = cascade(graph, [{ manifest: 'tool:1' }]);
    expect([...r.manifests].sort()).toEqual(['agent:1', 'skill:1', 'tool:1']);
    expect([...r.contracts].sort()).toEqual(['task', 'task2']);
  });

  it('takes contracts signed by a revoked key, with their descendants', () => {
    expect([...cascade(graph, [{ key: 'k2' }]).contracts].sort()).toEqual(['sub', 'subtask']);
  });

  it('takes a root grant whose approval is revoked, and everything under it', () => {
    expect(cascade(graph, [{ approval: 'ap1' }]).contracts.size).toBe(6);
  });

  it('is closed under descent, monotone and idempotent (property)', () => {
    const ids = ['root', 'sup', 'task', 'task2', 'sub', 'subtask'];
    const rev = fc.oneof(
      fc.constantFrom(...ids).map((c): Revocation => ({ contract: c })),
      fc.constantFrom('tool:1', 'skill:1', 'agent:1').map((m): Revocation => ({ manifest: m })),
      fc.constantFrom('k1', 'k2').map((k): Revocation => ({ key: k })),
    );
    fc.assert(
      fc.property(fc.array(rev, { maxLength: 4 }), fc.array(rev, { maxLength: 2 }), (a, extra) => {
        const r = cascade(graph, a);
        const closed = [...graph.parentOf].every(([c, parent]) => !r.contracts.has(parent) || r.contracts.has(c));
        const bigger = cascade(graph, [...a, ...extra]);
        const monotone = [...r.contracts].every((c) => bigger.contracts.has(c));
        const again = cascade(graph, [...[...r.contracts].map((c) => ({ contract: c })), ...[...r.manifests].map((m) => ({ manifest: m }))]);
        return closed && monotone && again.contracts.size === r.contracts.size;
      }),
    );
  });

  it('blocks an authority revoked for cause from being granted again, in any order', () => {
    const hash = authorityHash(wide);
    const reordered: Authority = { ...wide, files: { read: [p('/p')], write: [w('/p/docs'), w('/p/src')] } };
    expect(authorityHash(reordered)).toBe(hash);
    const flowsA: Authority = {
      ...wide,
      network: { mode: 'allowlist', hosts: [host('b.org'), host('a.org')] },
      flows: [{ from: { credential: 'X' }, to: { host: host('a.org') } }, { from: { paths: [p('/p/b'), p('/p/a')] }, to: { host: host('b.org') } }],
    };
    const flowsB: Authority = {
      ...wide,
      network: { mode: 'allowlist', hosts: [host('a.org'), host('b.org')] },
      flows: [{ from: { paths: [p('/p/a'), p('/p/b')] }, to: { host: host('b.org') } }, { from: { credential: 'X' }, to: { host: host('a.org') } }],
    };
    expect(authorityHash(flowsA)).toBe(authorityHash(flowsB));
    expect(authorityHash({ ...wide, network: { mode: 'open' } })).not.toBe(hash);
    expect(blockedForCause(reordered, new Set([hash]))).toBe(true);
    expect(blockedForCause(NO_AUTHORITY, new Set([hash]))).toBe(false);
  });
});

describe('guardrails', () => {
  const g1: Guardrail = { id: 'g', version: 1, protection: 'enforced', limits: { hosts: [host('*.example.com')], budget: money(10n, 'USD') } };

  it('accepts only versions at least as strict, with enforcement kept', () => {
    expect(atLeastAsStrict({ ...g1, version: 2, limits: { hosts: [host('api.example.com')], budget: money(5n, 'USD'), commands: [] } }, g1)).toBe(true);
    expect(atLeastAsStrict({ ...g1, version: 2, limits: { budget: money(5n, 'USD') } }, g1)).toBe(false);
    expect(atLeastAsStrict({ ...g1, version: 2, limits: { hosts: [host('a.org')], budget: money(5n, 'USD') } }, g1)).toBe(false);
    expect(atLeastAsStrict({ ...g1, version: 2, limits: { hosts: g1.limits.hosts ?? [], budget: money(50n, 'USD') } }, g1)).toBe(false);
    expect(atLeastAsStrict({ ...g1, version: 2, protection: 'advisory' }, g1)).toBe(false);
    expect(atLeastAsStrict({ ...g1, version: 1 }, g1)).toBe(false);
    expect(atLeastAsStrict({ ...g1, id: 'other', version: 2 }, g1)).toBe(false);
  });

  it('checks every dimension the previous version limited', () => {
    const all: Guardrail = {
      id: 'g', version: 1, protection: 'advisory',
      limits: { files: { read: [p('/p')], write: [w('/p/src')] }, hosts: [host('a.org')], commands: [p('/bin/x')], credentials: ['A'], flows: [], budget: money(1n, 'USD'), window: { notBefore: t('09:00') } },
    };
    expect(atLeastAsStrict({ ...all, version: 2 }, all)).toBe(true);
    for (const drop of ['files', 'hosts', 'commands', 'credentials', 'flows', 'budget', 'window'] as const) {
      const limits = Object.fromEntries(Object.entries(all.limits).filter(([k]) => k !== drop));
      expect(atLeastAsStrict({ ...all, version: 2, limits }, all)).toBe(false);
    }
    expect(atLeastAsStrict({ ...all, version: 2, limits: { ...all.limits, files: { read: [p('/p')] } } }, all)).toBe(false);
  });

  it('applies enforced guardrails and only reports advisory ones', () => {
    const advisory: Guardrail = { id: 'adv', version: 1, protection: 'advisory', limits: { hosts: [] } };
    const r = applyGuardrails(wide, [g1, advisory]);
    expect(r.authority.network).toEqual({ mode: 'allowlist', hosts: ['*.example.com'] });
    expect(r.limits).toEqual({ budget: money(10n, 'USD') });
    expect(r.advisory).toEqual(['adv']);
    expect(applyGuardrails(wide, [g1, { ...g1, id: 'g2', limits: { budget: money(1n, 'EUR') } }]).limits).toBe('empty');
    const untouched = applyGuardrails(wide, [advisory]).authority;
    expect(authorityWithin(untouched, wide) && authorityWithin(wide, untouched)).toBe(true);
  });
});

describe('group success', () => {
  const ev = (id: string, provenance: string, kind = 'test_result', group = 'g', task?: string): [string, Evidence] => [
    id, { id, provenance: provenance as Evidence['provenance'], kind: kind as Evidence['kind'], group, ...(task === undefined ? {} : { task }) },
  ];
  const evidence = new Map<string, Evidence>([
    ev('e-observed', 'observed'),
    ev('e-harness', 'harness', 'test_result', 'g', 't1'),
    ev('e-agent', 'agent', 'summary', 'g', 't1'),
    ev('e-harness-summary', 'harness', 'summary'),
    ev('e-model', 'model'),
    ev('e-cancelled', 'harness', 'test_result', 'g', 't2'),
    ev('e-unknown-task', 'harness', 'test_result', 'g', 't9'),
    ev('e-other-group', 'observed', 'test_result', 'other'),
  ]);
  evidence.set('e-mislabelled', { id: 'something-else', provenance: 'observed', kind: 'test_result', group: 'g' });
  const states = new Map<string, TaskState>([['t1', 'succeeded'], ['t2', 'cancelled']]);
  const a = (goal: string, passed: boolean, ids: string[], at = '10:00') => ({ group: 'g', goal, at: t(at), passed, corroboratedBy: ids });

  it('needs every goal\'s latest assessment passed with corroborating evidence', () => {
    expect(groupSucceeds('g', ['g1', 'g2'], [a('g1', true, ['e-observed']), a('g2', true, ['e-agent', 'e-harness'])], evidence, states)).toBe(true);
  });

  it('accepts only observed or harness records from this group: never the agent, unknown provenance, summaries, or other groups', () => {
    const only = (ids: string[]) => groupSucceeds('g', ['g1'], [a('g1', true, ids)], evidence, states);
    for (const id of ['e-agent', 'e-model', 'e-harness-summary', 'e-cancelled', 'e-unknown-task', 'e-other-group', 'e-mislabelled', 'missing']) {
      expect(only([id])).toBe(false);
    }
    expect(only(['e-observed'])).toBe(true);
  });

  it('uses the latest assessment: a failure after a pass is a failure, and a pass after a failure counts', () => {
    expect(groupSucceeds('g', ['g1'], [a('g1', true, ['e-observed'], '09:00'), a('g1', false, ['e-observed'], '10:00')], evidence, states)).toBe(false);
    expect(groupSucceeds('g', ['g1'], [a('g1', false, ['e-observed'], '09:00'), a('g1', true, ['e-observed'], '10:00')], evidence, states)).toBe(true);
    expect(latestAssessments('g', [a('g1', true, [], '10:00'), { ...a('g1', true, []), group: 'other' }]).size).toBe(1);
  });

  it('fails with no goals, a missing goal, or a failed assessment', () => {
    expect(groupSucceeds('g', [], [], evidence, states)).toBe(false);
    expect(groupSucceeds('g', ['g1', 'g2'], [a('g1', true, ['e-observed'])], evidence, states)).toBe(false);
    expect(isCorroborated(a('g1', true, ['e-harness']), evidence, states)).toBe(true);
  });
});

/** The whole refusal, so a wrong message, reason or detail is caught as surely as a wrong verdict. */
function failure(fn: () => unknown): { code: string; message: string; details: unknown } {
  try {
    fn();
  } catch (e) {
    const f = e as AasFailure;
    return { code: f.code, message: f.message, details: f.details };
  }
  return { code: 'no failure', message: '', details: undefined };
}

describe('award refusals, exactly', () => {
  const factory: Contract = {
    id: 'fac', projectId: 'pr', purpose: 'Make agents', issuedAt: t('09:10'), parent: 'root', expiresAt: t('12:00'),
    authority: NO_AUTHORITY, limits: { budget: money(5n, 'USD') }, kind: 'factory', awarder: { sentinel: true }, awardee: { factory: true },
  };

  it('lets the root parent a factory, and open network only on the root', () => {
    expect(() => checkAward(factory, rootContract, ctx)).not.toThrow();
    expect(() => checkAward({ ...rootContract, authority: { ...wide, network: { mode: 'open' } } }, undefined, ctx)).not.toThrow();
    expect(failure(() => checkAward({ ...supervision, authority: { ...supervision.authority, network: { mode: 'open' } } }, rootContract, ctx)))
      .toEqual({ code: 'denied.outside_authority', message: 'Open network exists only on the root grant.', details: {} });
  });

  it('names the parent kind and the child kind when a parent may not parent it', () => {
    const underFactory = { ...supervision, parent: 'fac', awarder: { factory: true } } as unknown as Contract;
    expect(failure(() => checkAward(underFactory, factory, ctx)))
      .toEqual({ code: 'denied.outside_authority', message: 'A factory contract cannot parent a supervision contract.', details: { parent: 'fac' } });
    const taskUnderRoot = { ...task, parent: 'root', awarder: { sentinel: true } } as unknown as Contract;
    expect(failure(() => checkAward(taskUnderRoot, rootContract, ctx)))
      .toEqual({ code: 'denied.outside_authority', message: 'A root contract cannot parent a task contract.', details: { parent: 'root' } });
  });

  it('explains each refusal', () => {
    const self = { ...task, awardee: { supervisor: 's1' } } as unknown as Contract;
    expect(failure(() => checkAward(self, supervision, ctx)))
      .toEqual({ code: 'denied.outside_authority', message: 'No principal awards a contract to itself.', details: { id: 'task' } });
    expect(failure(() => checkAward(task, supervision, { ...ctx, forCause: new Set([authorityHash(task.authority)]) })))
      .toEqual({ code: 'denied.revoked', message: 'This authority was revoked for cause and can never be granted again.', details: { id: 'task' } });
    expect(failure(() => checkAward(rootContract, rootContract, ctx)))
      .toEqual({ code: 'denied.outside_authority', message: 'A root grant has no parent.', details: { id: 'root' } });
    expect(failure(() => checkAward(task, undefined, ctx)))
      .toEqual({ code: 'denied.no_contract', message: 'The parent contract is missing.', details: { parent: 'sup' } });
    expect(failure(() => checkAward(task, supervision, { ...ctx, statusOf: () => 'suspended' })))
      .toEqual({ code: 'denied.revoked', message: 'The parent contract is suspended, so nothing can be awarded from it.', details: { parent: 'sup' } });
    expect(failure(() => checkAward({ ...task, awarder: { supervisor: 's2' } }, supervision, ctx)))
      .toEqual({ code: 'denied.outside_authority', message: 'Only the holder of the parent contract may award from it.', details: { awarder: { supervisor: 's2' } } });
    expect(failure(() => checkAward({ ...task, projectId: 'other' }, supervision, ctx)))
      .toEqual({ code: 'denied.outside_authority', message: 'A contract and its parent belong to one project.', details: {} });
    expect(failure(() => checkAward({ ...task, expiresAt: task.issuedAt }, supervision, ctx)))
      .toEqual({ code: 'denied.outside_authority', message: 'A contract must expire after it is issued.', details: {} });
    expect(failure(() => checkAward({ ...task, expiresAt: t('12:01') }, supervision, ctx)))
      .toEqual({ code: 'denied.outside_authority', message: 'A contract cannot outlive its parent.', details: {} });
    expect(failure(() => checkAward({ ...task, limits: { budget: money(101n, 'USD') } }, supervision, ctx)))
      .toEqual({ code: 'denied.outside_authority', message: 'The budget or time window exceeds the parent contract\'s.', details: { id: 'task' } });
  });

  it('lets a contract end exactly when its parent does', () => {
    expect(() => checkAward({ ...task, expiresAt: supervision.expiresAt }, supervision, ctx)).not.toThrow();
  });

  it('requires a budget below the root even when the parent has none', () => {
    expect(failure(() => checkAward({ ...supervision, limits: {} }, rootContract, ctx)))
      .toEqual({ code: 'denied.outside_authority', message: 'Every contract below the root grant carries a budget.', details: { id: 'sup' } });
  });

  it('explains supersession refusals, and checks every fixed field on its own', () => {
    const next: Contract = { ...task, id: 'task-2', supersedes: 'task' };
    expect(failure(() => checkSupersession({ ...next, supersedes: 'x' }, task, supervision, ctx)))
      .toEqual({ code: 'denied.outside_authority', message: 'A superseding contract must name what it supersedes.', details: {} });
    expect(failure(() => checkSupersession(next, task, supervision, { ...ctx, statusOf: () => 'revoked' })))
      .toEqual({ code: 'denied.revoked', message: 'A revoked contract cannot be superseded.', details: { previous: 'task' } });
    const keeps = 'Supersession keeps the kind, parties, parent and purpose; anything else is a new contract.';
    const changed = [
      { ...next, kind: 'supervision', awardee: { attempt: 'a1' } },
      { ...next, parent: 'other' },
      { ...next, purpose: 'Something else' },
      { ...next, awarder: { supervisor: 's9' } },
      { ...next, awardee: { attempt: 'a9' } },
      { ...next, projectId: 'other' },
    ] as unknown as Contract[];
    for (const c of changed) expect(failure(() => checkSupersession(c, task, supervision, ctx))).toEqual({ code: 'denied.outside_authority', message: keeps, details: {} });
    expect(() => checkSupersession(next, task, supervision, ctx)).not.toThrow();
  });
});

describe('contract status, edges', () => {
  const at = (status: StatusChange['status'], when: string): StatusChange => ({ contract: 'task', status, at: t(when) });

  it('applies changes in time order whatever order they are stored in', () => {
    expect(contractStatus(task, [at('reinstated', '09:50'), at('suspended', '09:40'), at('suspended', '09:30')], t('10:00'))).toBe('active');
    expect(contractStatus(task, [at('suspended', '09:50'), at('reinstated', '09:40'), at('suspended', '09:30')], t('10:00'))).toBe('suspended');
  });

  it('counts a change made at exactly now', () => {
    expect(contractStatus(task, [at('revoked', '10:00')], t('10:00'))).toBe('revoked');
  });

  it('never revives a superseded or fulfilled contract, and a final status outlives the expiry', () => {
    expect(contractStatus(task, [at('superseded', '09:30'), at('reinstated', '09:40')], t('10:00'))).toBe('superseded');
    expect(contractStatus(task, [at('fulfilled', '09:30'), at('reinstated', '09:40')], t('10:00'))).toBe('fulfilled');
    expect(contractStatus(task, [at('revoked', '09:30')], t('11:30'))).toBe('revoked');
  });
});

describe('revocation cascade, edges', () => {
  const empty = { parentOf: new Map<string, string>(), grants: new Map<string, string[]>(), dependsOn: new Map<string, string[]>(), signedBy: new Map<string, string>(), approvedBy: new Map<string, string>() };

  it('takes a manifest when any one of its dependencies is revoked, through any number of steps in any order', () => {
    const graph: Graph = { ...empty, dependsOn: new Map([['m3', ['m2']], ['m2', ['x', 'm1']]]), grants: new Map([['c', ['y', 'm3']]]) };
    const r = cascade(graph, [{ manifest: 'm1' }]);
    expect([...r.manifests].sort()).toEqual(['m1', 'm2', 'm3']);
    expect([...r.contracts]).toEqual(['c']);
  });

  it('takes descendants through any number of steps in any order', () => {
    const graph: Graph = { ...empty, parentOf: new Map([['c3', 'c2'], ['c2', 'c1']]) };
    expect([...cascade(graph, [{ contract: 'c1' }]).contracts].sort()).toEqual(['c1', 'c2', 'c3']);
  });

  it('fingerprints exactly the canonical form of the authority', () => {
    const a: Authority = {
      files: { read: [p('/p/b'), p('/p/a'), p('/p/a/x')], write: [w('/p/src')] },
      network: { mode: 'allowlist', hosts: [host('b.org'), host('a.org')] },
      commands: [p('/usr/bin/z'), p('/usr/bin/a')],
      credentials: ['Z', 'A'],
      flows: [{ from: { paths: [p('/p/b'), p('/p/a')] }, to: { host: host('a.org') } }],
    };
    expect(authorityHash(a)).toBe(fingerprint('record/authority', {
      read: ['/p/a', '/p/b'], write: ['/p/src'], network: { mode: 'allowlist', hosts: ['a.org', 'b.org'] },
      commands: ['/usr/bin/a', '/usr/bin/z'], credentials: ['A', 'Z'], flows: [{ from: { paths: ['/p/a', '/p/b'] }, to: { host: 'a.org' } }],
    }));
  });
});

describe('group success, edges', () => {
  const pass = (at: string): Assessment => ({ group: 'grp', goal: 'g', at: t(at), passed: true, corroboratedBy: [] });

  it('ignores other groups, and on a tie the later record wins', () => {
    expect(latestAssessments('grp', [{ ...pass('09:00'), group: 'other' }]).size).toBe(0);
    const first = pass('09:00');
    const second = { ...pass('09:00'), passed: false };
    expect(latestAssessments('grp', [first, second]).get('g')).toBe(second);
    const later = pass('10:00');
    expect(latestAssessments('grp', [later, pass('09:00')]).get('g')).toBe(later);
  });
});

describe('guardrails, edges', () => {
  const g = (version: number, limits: Guardrail['limits']): Guardrail => ({ id: 'g', version, protection: 'enforced', limits });

  it('accepts a newer version when neither limits anything, and refuses widening any one limit', () => {
    expect(atLeastAsStrict(g(2, {}), g(1, {}))).toBe(true);
    expect(atLeastAsStrict(g(2, { files: { read: [p('/p')] } }), g(1, { files: { read: [p('/p/a')] } }))).toBe(false);
    expect(atLeastAsStrict(g(2, { credentials: ['A', 'B'] }), g(1, { credentials: ['A'] }))).toBe(false);
  });
});
