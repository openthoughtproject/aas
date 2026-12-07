import { describe, expect, it } from 'vitest';
import { ago, attemptName, clock, duration, firstLine, full, groupOfId, isCheck, isPlanning, money, pct, plural, span, taskName, ts } from '../src/lib/format.ts';
import { askKind, endingText, groupStatus, isLive, outcomeStatus, stateStatus } from '../src/lib/status.ts';
import { diffLines, hunks, words } from '../src/lib/diff.ts';
import { humanize } from '../src/lib/events.ts';
import type { Group, Json } from '../src/lib/types.ts';

const NOW = Date.parse('2026-12-04T12:00:00.000Z');
const minus = (s: number): string => new Date(NOW - s * 1000).toISOString();

describe('how the console writes numbers, money, times and ids', () => {
  it('writes money with its currency, and small amounts with more digits', () => {
    expect(money('0.14')).toBe('$0.14');
    expect(money(1234.5)).toBe('$1,234.50');
    expect(money('0.0042')).toBe('$0.0042');
    expect(money(null)).toBe('$0.00');
    expect(money('nonsense')).toBe('$0.00');
    expect(money('3', 'EUR')).toBe('3.00 EUR');
  });
  it('writes lengths of time short, and for an axis in whole minutes', () => {
    expect([duration(-1), duration(Number.NaN), duration(45_000), duration(125_000), duration(3 * 3600_000 + 5 * 60_000), duration(50 * 3600_000)]).toEqual(['—', '—', '45s', '2m 05s', '3h 05m', '2d 2h']);
    expect([span(-1), span(30_000), span(25 * 60_000 + 4_000), span(65 * 60_000)]).toEqual(['—', '30s', '25m', '1h 05m']);
  });
  it('writes how long ago, or how long until', () => {
    expect([ago(null), ago('not a time'), ago(minus(10), NOW), ago(minus(240), NOW), ago(minus(3 * 3600), NOW), ago(minus(2 * 86400), NOW)]).toEqual(['—', '—', 'just now', '4m ago', '3h ago', '2d ago']);
    expect(ago(minus(30 * 86400), NOW)).toMatch(/^[A-Z][a-z]{2} \d{1,2}$/);
    expect([ago(minus(-600), NOW), ago(minus(-7200), NOW), ago(minus(-3 * 86400), NOW)]).toEqual(['in 10m', 'in 2h', 'in 3d']);
  });
  it('writes a moment in full and as a clock time, or nothing for no moment', () => {
    expect(full(minus(0))).toContain('2026');
    expect(clock(minus(0))).toMatch(/^\d{2}:\d{2}:\d{2}$/);
    expect([full(null), clock(undefined), Number.isNaN(ts(null))]).toEqual(['', '', true]);
  });
  it('counts, cuts and reads ids', () => {
    expect([pct(1, 4), pct(9, 4), pct(1, 0)]).toEqual([25, 100, 0]);
    expect([plural(1, 'run'), plural(2, 'run'), plural(2, 'entry', 'entries')]).toEqual(['1 run', '2 runs', '2 entries']);
    expect(firstLine('\n\nAsk this?\nDetail')).toBe('Ask this?');
    expect(firstLine('')).toBe('');
    expect([groupOfId('plan-goal-1'), groupOfId('plan-goal-1.again.2'), groupOfId('check-goal-1.g2'), groupOfId('goal-1.tests'), groupOfId('')]).toEqual(['goal-1', 'goal-1', 'goal-1.g2', 'goal-1', '']);
    expect([taskName('plan-goal-1'), taskName('plan-goal-1.again'), taskName('goal-1.tests'), taskName('loose')]).toEqual(['Plan', 'Plan (second try)', 'tests', 'loose']);
    expect([attemptName('goal-1.tests.2'), attemptName('plain')]).toEqual(['tests #2', 'plain']);
    expect([isPlanning('plan-x'), isPlanning('x'), isCheck('check-x'), isCheck('x')]).toEqual([true, false, true, false]);
  });
});

const group = (over: Partial<Group>): Group => ({
  id: 'goal-1', purpose: 'Do it', state: 'active', completion: 'terminal', deadline: null, startedAt: minus(60), spent: '0', budget: '1', currency: 'USD',
  ended: null, goals: [], tasks: [], ...over,
});

describe('the one model of state', () => {
  it('names each state once, and an unknown one plainly', () => {
    expect(stateStatus('active')).toMatchObject({ label: 'Running', tone: 'running' });
    expect(stateStatus('needs_you')).toMatchObject({ label: 'Needs you', tone: 'attention' });
    expect(stateStatus('odd_state')).toMatchObject({ label: 'odd state', tone: 'neutral' });
  });
  it('says how a group ended, or where it is', () => {
    expect(groupStatus(group({ ended: { how: 'succeeded', reason: 'goals_met', at: minus(1) } })).label).toBe('Succeeded');
    expect(groupStatus(group({ ended: { how: 'failed', reason: 'futility', at: minus(1) } })).tone).toBe('danger');
    expect(groupStatus(group({})).label).toBe('Running');
    expect([isLive(group({})), isLive(group({ state: 'needs_you' })), isLive(group({ state: 'succeeded' })), isLive(group({ ended: { how: 'reaped', reason: 'stopped_by_human', at: minus(1) } }))]).toEqual([true, true, false, false]);
  });
  it('never calls the last failed attempt retried', () => {
    expect(outcomeStatus(null, false).label).toBe('Running');
    expect(outcomeStatus('failed_retryable', false).label).toBe('Failed, retried');
    expect(outcomeStatus('failed_retryable', true).label).toBe('Failed');
    expect(outcomeStatus('mystery_outcome', false).label).toBe('mystery outcome');
  });
  it('words endings, and says which decisions need a passkey', () => {
    expect(endingText('futility')).toBe('Its plan could not be finished');
    expect(endingText('new_reason')).toBe('new reason');
    expect(askKind('grant root').passkey).toBe(true);
    expect(askKind('price').passkey).toBe(true);
    expect(askKind('judge').passkey).toBe(false);
    expect(askKind('run plan').passkey).toBe(false);
    expect(askKind('anything unknown')).toEqual(askKind('call'));
  });
});

describe('the diff of what an attempt changed', () => {
  it('pairs replaced lines so the changed words can be marked', () => {
    const lines = diffLines('a\nb\nc', 'a\nB\nc\nd');
    expect(lines?.map((l) => `${l.kind}:${l.text}`)).toEqual(['same:a', 'del:b', 'add:B', 'same:c', 'add:d']);
    expect(lines?.[1]?.pair).toBe('B');
    expect(lines?.[2]?.pair).toBe('b');
    expect(lines?.map((l) => [l.old, l.new])).toEqual([[1, 1], [2, null], [null, 2], [3, 3], [null, 4]]);
  });
  it('reads a new file and a removed one, and refuses one too large to compare', () => {
    expect(diffLines(null, 'x')?.map((l) => l.kind)).toEqual(['add']);
    expect(diffLines('x', null)?.map((l) => l.kind)).toEqual(['del']);
    expect(diffLines('a\n'.repeat(2100), 'b\n'.repeat(2100))).toBeNull();
  });
  it('folds long unchanged runs, keeping three lines of context', () => {
    const before = Array.from({ length: 20 }, (_, i) => `l${String(i)}`).join('\n');
    const after = before.replace('l10', 'L10');
    const hs = hunks(diffLines(before, after) ?? []);
    expect(hs.map((h) => h.kind)).toEqual(['fold', 'lines', 'fold']);
    expect(hs[0]?.kind === 'fold' && hs[0].count).toBe(7);
    expect(hs[1]?.lines.length).toBe(8);
    expect(hunks(diffLines('a\nb', 'a\nc') ?? []).map((h) => h.kind)).toEqual(['lines']);
    expect(hunks(diffLines('same', 'same') ?? []).map((h) => h.kind)).toEqual(['lines']);
  });
  it('marks the words of a line that differ from its pair', () => {
    expect(words('return a + b;', 'return a - b;').filter(([, c]) => c).map(([t]) => t)).toEqual(['+']);
    expect(words('kept', undefined)).toEqual([['kept', false]]);
    expect(words('a '.repeat(300), 'b '.repeat(300))).toEqual([['a '.repeat(300), false]]);
  });
});

describe('the audit log in words', () => {
  const said = (event: string, body: Record<string, Json> = {}) => humanize({ seq: 1, at: minus(1), event, body: { event, ...body } });
  it('says each kind of entry, its tone, and its group', () => {
    expect(said('group.started', { group: 'goal-1' })).toMatchObject({ text: 'Started goal-1', tone: 'running', kind: 'work', group: 'goal-1' });
    expect(said('attempt.started', { attempt: 'goal-1.tests.1' })).toMatchObject({ text: 'Attempt tests #1 started', group: 'goal-1' });
    expect(said('attempt.ended', { attempt: 'goal-1.tests.1', failed: true }).kind).toBe('fault');
    expect(said('attempt.ended', { attempt: 'goal-1.tests.1', failed: true, scanFailed: true }).text).toContain('could not be checked');
    expect(said('attempt.ended', { attempt: 'goal-1.tests.1', failed: false }).text).toContain('finished');
    expect(said('attempt.not_started', { attempt: 'plan-goal-1.1', why: 'not set up' }).text).toContain('did not start: not set up');
    expect(said('attempt.closed', { attempt: 'goal-1.t.1', outcome: 'succeeded' }).kind).toBe('work');
    expect(said('attempt.closed', { attempt: 'goal-1.t.1', outcome: 'policy_violation' }).kind).toBe('fault');
    expect(said('attempt.changes', { attempt: 'goal-1.t.1', files: 1 }).text).toContain('changed 1 file');
    expect(said('attempt.changes', { attempt: 'goal-1.t.1', files: 3 }).text).toContain('changed 3 files');
    expect(said('model.request', { attempt: 'goal-1.t.1', status: 200 }).tone).toBe('neutral');
    expect(said('model.request', { attempt: 'goal-1.t.1', status: 429 }).text).toContain('answered 429');
    expect(said('group.ended', { group: 'goal-1', how: 'succeeded', reason: 'goals_met' }).tone).toBe('success');
    expect(said('group.ended', { group: 'goal-1', how: 'failed', reason: 'futility' }).text).toBe('goal-1 failed: its plan could not be finished');
    expect(said('group.ended', { group: 'goal-1', how: 'reaped', reason: 'stopped_by_human' }).tone).toBe('neutral');
    expect(said('group.moved', { group: 'goal-1', to: 'active' }).kind).toBe('detail');
    expect(said('group.moved', { group: 'goal-1', to: 'needs_you' }).kind).toBe('work');
    expect(said('task.moved', { task: 'goal-1.t', to: 'active' }).text).toBe('Task t began');
    expect(said('task.moved', { task: 'goal-1.t', to: 'failed' }).kind).toBe('work');
    expect(said('goal.assessed', { group: 'goal-1', passed: true }).kind).toBe('work');
    expect(said('goal.assessed', { group: 'goal-1', passed: false }).kind).toBe('detail');
  });
  it('says decisions, with or without a passkey, about each kind of request', () => {
    expect(said('approval.decided', { request: 'grant-x', decision: 'approve' }).text).toBe('You approved the project’s permissions with your passkey');
    expect(said('approval.decided', { request: 'judge-goal-2-g1-0f3c9a7e1b2d4c5f6a7b8c9d0e1f2a3b', decision: 'approve', passkey: false }).text).toBe('You approved whether goal-2 met its goal');
    expect(said('approval.decided', { request: 'run-plan-goal-3', decision: 'deny', passkey: false }).tone).toBe('danger');
    expect(said('approval.decided', { request: 'start-x', decision: 'deny' }).text).toContain('denied starting work');
    expect(said('approval.requested', { request: 'price-x' }).text).toBe('Asked you about a model price');
    expect(said('approval.requested', { request: 'something-else' }).text).toContain('request something-else');
  });
  it('says every other entry it knows, and anything else plainly, faults as faults', () => {
    for (const e of ['request.handled', 'group.created', 'task.created', 'spend.recorded', 'action.reported', 'plan.accepted', 'plan.refused', 'grant.issued', 'price.approved', 'price.recorded', 'passkey.used', 'passkey.registered', 'library.written', 'library.published', 'judgement.recorded', 'session.opened', 'contract.awarded', 'evidence.recorded']) {
      expect(said(e, { group: 'g', task: 'g.t', attempt: 'g.t.1', kind: 'k', model: 'm', revision: 2, library: 'lib', releaseVersion: '1.0.0', tool: 'Bash', why: 'w' }).text).not.toBe('');
    }
    expect(said('something.new')).toMatchObject({ text: 'something new', kind: 'detail', tone: 'neutral' });
    expect(said('budget.refused')).toMatchObject({ kind: 'fault', tone: 'danger' });
    expect(humanize({ seq: 2, at: minus(1), event: 'group.started', body: null }).group).toBeNull();
    expect(said('contract.awarded').text).toBe('Awarded a work contract');
    expect(said('group.created', { group: 7 }).text).toBe('Created 7');
  });
});

describe('class names', () => {
  it('joins them, the later Tailwind utility winning', async () => {
    const { cn } = await import('../src/lib/utils.ts');
    expect(cn('px-2 text-sm', false, 'px-4')).toBe('text-sm px-4');
  });
});

describe('whether a request needs a passkey', () => {
  it('takes the Sentinel’s word, and judges an older request by its kind', async () => {
    const { needsPasskey } = await import('../src/lib/status.ts');
    expect(needsPasskey({ ask: 'renew', passkey: false })).toBe(false);
    expect(needsPasskey({ ask: 'judge', passkey: true })).toBe(true);
    expect(needsPasskey({ ask: 'grant root' })).toBe(true);
    expect(needsPasskey({ ask: 'judge' })).toBe(false);
  });
});
