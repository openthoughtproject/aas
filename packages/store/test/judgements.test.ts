import { describe, expect, it } from 'vitest';
import { timestamp } from '@aas/core';
import { PROJECT_MIGRATIONS, addRequest, judgementsOf, migrate, open, recordJudgement } from '../src/index.js';

const T = timestamp('2026-11-16T09:00:00.000Z');
const base = { subject: { task: 'w' }, question: 'completion' as const, engine: { build: 'round1-fp32', calibration: 'noul-T5' }, evidence: ['w.1:check'], inputTokens: 300, at: T };

describe('judgements', () => {
  it('records an answer in parts per million, or an escalation for input out of distribution, and never changes one', () => {
    const db = open(':memory:');
    migrate(db, PROJECT_MIGRATIONS, { now: T });
    recordJudgement(db, { ...base, id: 'j1', inputHash: 'a'.repeat(64), cut: true, outOfDistribution: false, pTrue: 0.123_456_7 });
    addRequest(db, { id: 'esc', projectId: 'project', subject: { task: 'w', ask: 'judge' }, view: 'Judge?', requestedBy: { sentinel: true }, requestedAt: T, preset: 'supervised' });
    recordJudgement(db, { ...base, id: 'j2', outOfDistribution: true, escalatedTo: 'esc' });
    expect(db.prepare("SELECT p_true_ppm FROM judgements WHERE id = 'j1'").get()).toEqual({ p_true_ppm: 123_457 });
    expect(judgementsOf(db, { task: 'w' })).toEqual([{ ...base, id: 'j1', inputHash: 'a'.repeat(64), cut: true, outOfDistribution: false, pTrue: 0.123_457 }, { ...base, id: 'j2', outOfDistribution: true, escalatedTo: 'esc' }]);
    expect(judgementsOf(db, { task: 'other' })).toEqual([]);
    expect(() => recordJudgement(db, { ...base, id: 'j3', outOfDistribution: false, pTrue: 1.5 })).toThrow('between 0 and 1');
    expect(() => recordJudgement(db, { ...base, id: 'j4', evidence: [], outOfDistribution: false, pTrue: 0.5 })).toThrow();
    expect(() => recordJudgement(db, { ...base, id: 'j5', inputTokens: 513, outOfDistribution: false, pTrue: 0.5 })).toThrow();
    expect(() => db.prepare("INSERT INTO judgements (id, subject, question, engine_build, calibration, evidence, input_tokens, out_of_distribution, at) VALUES ('j6', '{}', 'grant', 'b', 'c', '[\"e\"]', 1, 1, ?)").run(T)).toThrow();
    expect(() => db.prepare("UPDATE judgements SET p_true_ppm = 999999").run()).toThrow('never changes');
  });
});
