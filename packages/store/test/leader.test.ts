import { describe, expect, it } from 'vitest';
import { generateKeyPair, mintToken, seedCustody, timestamp } from '@aas/core';
import { MACHINE_MIGRATIONS, PROJECT_MIGRATIONS, asLeader, audited, forgetProcess, heartbeat, issueToken, migrate, open, orphanedProcesses, pruneTokens, raiseFence, recordProcess, together } from '../src/index.js';
import { seedSigned } from '../../../test/support/contracts.js';

const T = timestamp('2026-11-16T09:00:00.000Z');
const custody = seedCustody(generateKeyPair().privateKey);

function database() {
  const db = open(':memory:');
  migrate(db, PROJECT_MIGRATIONS, { now: T });
  seedSigned(db, custody, { project: '/p', now: T, attempts: ['a1'] });
  return db;
}
const bodies = (db: ReturnType<typeof open>) => (db.prepare('SELECT body FROM audit_entries ORDER BY seq').all() as { body: string }[]).map((r) => JSON.parse(r.body) as unknown);

describe('the fencing term', () => {
  it('marks a leader\'s writes with its term and refuses an older leader once a newer one has written', () => {
    const db = database();
    raiseFence(db, 3, T);
    asLeader(db, 3, () => audited(db, T, { event: 'x' }, () => undefined));
    expect(bodies(db).slice(-2)).toEqual([{ event: 'leader.fenced', term: 3 }, { event: 'x', term: 3 }]);
    raiseFence(db, 4, T);
    expect(() => asLeader(db, 3, () => audited(db, T, { event: 'stale' }, () => undefined))).toThrow('fenced');
    // An older leader cannot even raise the fence; writes outside any leader term (an attempt's own records) are not fenced.
    expect(() => raiseFence(db, 2, T)).toThrow('fenced');
    expect(db.prepare('SELECT term FROM leader_fence').get()).toEqual({ term: 4 });
    expect(() => audited(db, T, { event: 'attempt.started' }, () => undefined)).not.toThrow();
    expect(() => db.prepare('UPDATE leader_fence SET term = 1').run()).toThrow('never falls');
    expect(() => db.prepare('DELETE FROM leader_fence').run()).toThrow('never falls');
    // Nested leader calls restore the outer term; a non-object entry is written as it is.
    asLeader(db, 4, () => asLeader(db, 4, () => audited(db, T, ['raw'], () => undefined)));
    expect(bodies(db).at(-1)).toEqual(['raw']);
  });
});

describe('writes together', () => {
  it('commits every write inside, or none of them, and joins a transaction already open', () => {
    const db = database();
    const before = bodies(db).length;
    expect(together(db, () => {
      audited(db, T, { event: 'one' }, () => undefined);
      return together(db, () => audited(db, T, { event: 'two' }, () => 2));
    })).toBe(2);
    expect(bodies(db).slice(before)).toEqual([{ event: 'one' }, { event: 'two' }]);
    expect(() => together(db, () => {
      audited(db, T, { event: 'lost' }, () => undefined);
      throw new Error('the second write failed');
    })).toThrow('the second write failed');
    expect(bodies(db).length).toBe(before + 2);
  });
});

describe('token pruning', () => {
  it('deletes only tokens well past expiry, with an audit entry', () => {
    const db = database();
    const now = timestamp(new Date().toISOString());
    issueToken(db, mintToken({ project: 'project', contract: 'task-a1', attempt: 'a1', tool: 't@1', scope: {}, now: timestamp('2026-01-01T00:00:00.000Z') }, custody, 'old'));
    issueToken(db, mintToken({ project: 'project', contract: 'task-a1', attempt: 'a1', tool: 't@1', scope: {}, now }, custody, 'new'));
    expect(pruneTokens(db, now)).toBe(1);
    expect(db.prepare('SELECT nonce FROM tokens').all()).toEqual([{ nonce: 'new' }]);
    expect(bodies(db).at(-1)).toMatchObject({ event: 'tokens.pruned' });
  });
});

describe('attempt process records', () => {
  it('finds the process groups of nodes not seen lately, and forgets an ended attempt', () => {
    const db = open(':memory:');
    migrate(db, MACHINE_MIGRATIONS, { now: T });
    heartbeat(db, 'n1', 10, 1000);
    heartbeat(db, 'n2', 20, 9000);
    recordProcess(db, 'p', 'a1', 'n1', 111, 'start-1');
    recordProcess(db, 'p', 'a2', 'n2', 222, 'start-2');
    recordProcess(db, 'p', 'a3', 'n1', 333, 'start-3');
    // Another project's attempt with the same id is its own record.
    recordProcess(db, 'q', 'a1', 'n1', 444, 'start-4');
    expect(orphanedProcesses(db, 'n2', 5000)).toEqual([
      { project: 'p', attempt: 'a1', node: 'n1', pgid: 111, started: 'start-1' }, { project: 'p', attempt: 'a3', node: 'n1', pgid: 333, started: 'start-3' },
      { project: 'q', attempt: 'a1', node: 'n1', pgid: 444, started: 'start-4' },
    ]);
    expect(orphanedProcesses(db, 'n1', 5000)).toEqual([]);
    forgetProcess(db, 'p', 'a1');
    expect(orphanedProcesses(db, 'n2', 5000).map((p) => `${p.project}/${p.attempt}`)).toEqual(['p/a3', 'q/a1']);
    expect(() => recordProcess(db, 'p', 'a4', 'n1', 1, 's')).toThrow();
  });
});
