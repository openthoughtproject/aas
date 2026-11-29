import { describe, expect, it } from 'vitest';
import { generateKeyPair, seedCustody, timestamp } from '@aas/core';
import { PROJECT_MIGRATIONS, cancelTask, closeAttempt, createGroup, createTask, endGroup, groupAssessments, groupTasks, liveAttempt, migrate, moveGroup, moveTask, open, openAttempt, recordAssessment, recordHandoff } from '../src/index.js';
import { seedSigned } from '../../../test/support/contracts.js';

const T = timestamp('2026-11-16T09:00:00.000Z');
const LATER = timestamp('2026-11-30T09:00:00.000Z');

function database() {
  const db = open(':memory:');
  migrate(db, PROJECT_MIGRATIONS, { now: T });
  seedSigned(db, seedCustody(generateKeyPair().privateKey), { project: '/p', now: T, attempts: [] });
  return db;
}
const events = (db: ReturnType<typeof open>) => (db.prepare('SELECT body FROM audit_entries ORDER BY seq').all() as { body: string }[]).map((r) => (JSON.parse(r.body) as { event: string }).event);

describe('groups and tasks', () => {
  it('records a goal\'s assessment once for each change, not again while it says the same', () => {
    const db = database();
    createGroup(db, { id: 'ga', supervisionContract: 'sup', supervisor: 's1', completion: 'terminal', deadline: LATER }, T);
    const assess = (passed: boolean, corroboratedBy: string[] = []) => recordAssessment(db, { group: 'ga', goal: 'g', at: T, passed, corroboratedBy });
    for (let i = 0; i < 5; i += 1) assess(false);
    assess(true, ['proof']);
    assess(true, ['proof']);
    assess(true, ['proof', 'judge']);
    assess(false);
    expect(groupAssessments(db, 'ga').map((a) => [a.passed, a.corroboratedBy.length])).toEqual([[false, 0], [true, 1], [true, 2], [false, 0]]);
    expect(events(db).filter((e) => e === 'goal.assessed')).toHaveLength(4);
  });

  it('runs a terminal group from proposed to succeeded, with each change audited', () => {
    const db = database();
    createGroup(db, { id: 'g1', supervisionContract: 'sup', supervisor: 's1', completion: 'terminal', deadline: LATER }, T);
    createTask(db, { id: 't1', group: 'g1', purpose: 'write it', criteria: ['tests pass'], createdBy: 's1' }, T);
    moveGroup(db, 'g1', 'active', T);
    moveTask(db, 't1', 'active', T);
    moveTask(db, 't1', 'succeeded', T);
    endGroup(db, 'g1', 'succeeded', 'goals_met', T);
    expect(groupTasks(db, 'g1')).toEqual([{ id: 't1', state: 'succeeded' }]);
    expect(events(db).slice(-6)).toEqual(['group.created', 'task.created', 'group.moved', 'task.moved', 'task.moved', 'group.ended']);
    expect(() => moveGroup(db, 'g1', 'active', T)).toThrow('cannot go');
    expect(() => db.prepare("UPDATE task_groups SET state = 'active' WHERE id = 'g1'").run()).toThrow('never changes');
  });

  it('keeps standing groups from succeeding, and refuses a final state without its ending', () => {
    const db = database();
    createGroup(db, { id: 'g2', supervisionContract: 'sup', supervisor: 's1', completion: 'standing', leaseExpiresAt: LATER }, T);
    moveGroup(db, 'g2', 'active', T);
    expect(() => endGroup(db, 'g2', 'succeeded', 'goals_met', T)).toThrow('never succeeds or fails');
    expect(() => db.prepare("UPDATE task_groups SET state = 'ended' WHERE id = 'g2'").run()).toThrow('ending recorded');
    endGroup(db, 'g2', 'ended', 'not_renewed', T);
    expect(db.prepare('SELECT how, reason FROM group_endings').get()).toEqual({ how: 'ended', reason: 'not_renewed' });
    expect(() => db.prepare("UPDATE group_endings SET reason = 'budget'").run()).toThrow('final');
    expect(() => moveGroup(db, 'nope', 'active', T)).toThrow('no such group');
  });

  it('cancels a task only with a recorded reason, and refuses tasks with no criteria or odd ids', () => {
    const db = database();
    createGroup(db, { id: 'g3', supervisionContract: 'sup', supervisor: 's1', completion: 'terminal', deadline: LATER }, T);
    createTask(db, { id: 't3', group: 'g3', purpose: 'p', criteria: ['c'], createdBy: 's1', slot: 'writer' }, T);
    expect(() => db.prepare("UPDATE tasks SET state = 'cancelled' WHERE id = 't3'").run()).toThrow('cancellation recorded');
    cancelTask(db, 't3', 's1', 'no longer needed', T);
    expect(() => moveTask(db, 't3', 'active', T)).toThrow('cannot go');
    expect(() => db.prepare("UPDATE tasks SET state = 'active' WHERE id = 't3'").run()).toThrow('never changes');
    expect(() => createTask(db, { id: 't4', group: 'g3', purpose: 'p', criteria: [], createdBy: 's1' }, T)).toThrow('at least one criterion');
    expect(() => createTask(db, { id: '../t', group: 'g3', purpose: 'p', criteria: ['c'], createdBy: 's1' }, T)).toThrow('plain');
    expect(() => moveTask(db, 'nope', 'active', T)).toThrow('no such task');
  });
});

describe('attempts and handoffs', () => {
  it('opens numbered attempts one at a time, closes each once, and passes artefacts only within the group', () => {
    const db = database();
    createGroup(db, { id: 'g4', supervisionContract: 'sup', supervisor: 's1', completion: 'terminal', deadline: LATER, pinned: [] }, T);
    createTask(db, { id: 'w', group: 'g4', purpose: 'write', criteria: ['c'], createdBy: 's1' }, T);
    createTask(db, { id: 'r', group: 'g4', purpose: 'review', criteria: ['c'], createdBy: 's1' }, T);
    const first = openAttempt(db, 'w', 'agent@1', T);
    expect(first).toBe('w.1');
    expect(liveAttempt(db, 'w')).toBe('w.1');
    expect(() => openAttempt(db, 'w', 'agent@1', T)).toThrow('UNIQUE');
    closeAttempt(db, first, 'failed_retryable', T);
    expect(() => closeAttempt(db, first, 'succeeded', T)).toThrow('not live');
    expect(openAttempt(db, 'w', undefined, T)).toBe('w.2');
    recordHandoff(db, { id: 'h1', group: 'g4', from: 'w.2', toTask: 'r', artefacts: ['src/x.ts'] }, T);
    expect(() => recordHandoff(db, { id: 'h2', group: 'g4', from: 'w.2', toTask: 'w', artefacts: ['a'] }, T)).toThrow('another task in the same group');
    expect(() => recordHandoff(db, { id: 'h3', group: 'g4', from: 'w.2', toTask: 'r', artefacts: [] }, T)).toThrow('at least one artefact');
    expect(() => db.prepare("DELETE FROM handoffs").run()).toThrow('never changes');
  });
});
