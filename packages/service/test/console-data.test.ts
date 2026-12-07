import { describe, expect, it } from 'vitest';
import { generateKeyPair, seedCustody, timestamp } from '@aas/core';
import { PROJECT_MIGRATIONS, addRequest, audited, migrate, open } from '@aas/store';
import { cleanView } from '@aas/core';
import { seedSigned } from '../../../test/support/contracts.js';
import { consoleProject } from '../src/console-data.js';

const T = timestamp('2026-11-27T09:00:00.000Z');

describe('the console\'s view of a project', () => {
  it('reads groups made without a plan, requests from anywhere, and a project with no agent named', () => {
    const db = open(':memory:');
    migrate(db, PROJECT_MIGRATIONS, { now: T });
    seedSigned(db, seedCustody(generateKeyPair().privateKey), { project: '/p', now: T, attempts: ['a1'] });
    addRequest(db, { id: 'call-1', projectId: 'pr', subject: { tool: 'wordcount@1' }, view: cleanView('Allow wordcount?'), requestedBy: { sentinel: true }, requestedAt: T, preset: 'supervised' });
    const seen = consoleProject(db, { id: 'pr', name: 'p', autonomy: 'supervised' });
    expect(seen.project.agent).toBeNull();
    expect(seen.project.grant).not.toBeNull();
    expect(seen.pending).toEqual([expect.objectContaining({ id: 'call-1', ask: 'call', group: null })]);
    expect(seen.groups.length).toBeGreaterThan(0);
    // An attempt's list says how many files it left out, last.
    db.prepare("INSERT INTO attempt_changes (attempt, path, change, before, after) VALUES ('a1', 'b.bin', 'added', NULL, NULL)").run();
    audited(db, T, { event: 'attempt.changes', attempt: 'a1', files: 1, unexamined: 7 }, () => undefined);
    const listed = consoleProject(db, { id: 'pr', name: 'p', autonomy: 'supervised' }).groups.flatMap((g) => g.tasks.flatMap((t) => t.attempts.flatMap((a) => a.changes)));
    expect(listed).toEqual([{ path: 'b.bin', change: 'added', text: false }, { path: '', change: 'unexamined', text: false, count: 7 }]);
    // Routine entries stay out of the record people read; the last day's model calls are counted by the hour.
    audited(db, T, { event: 'tokens.pruned', before: T }, () => undefined);
    db.prepare("INSERT INTO spend_entries (attempt, model, input_tokens, output_tokens, cost, currency, at) VALUES ('a1', 'm', 1, 1, 120000, 'USD', '2026-11-27T08:30:00.000Z'), ('a1', 'm', 1, 1, 5000, 'USD', '2026-11-27T08:59:00.000Z'), ('a1', 'm', 1, 1, 7, 'EUR', '2026-11-26T09:30:00.000Z'), ('a1', 'm', 1, 1, 9, 'USD', '2026-11-25T09:00:00.000Z')").run();
    const later = consoleProject(db, { id: 'pr', name: 'p', autonomy: 'supervised' }, Date.parse(T));
    expect(later.record.some((e) => e.event === 'tokens.pruned')).toBe(false);
    expect(later.record[0]?.event).toBe('attempt.changes');
    expect(later.day.calls).toEqual([1, ...Array.from({ length: 22 }, () => 0), 2]);
    expect(later.day.spent).toEqual([{ currency: 'EUR', amount: '0.000007' }, { currency: 'USD', amount: '0.125' }]);
    // A busy run's model calls never push what was decided out of the record: they are counted apart.
    for (let i = 0; i < 250; i += 1) audited(db, T, { event: 'model.request', attempt: 'a1' }, () => undefined);
    const busy = consoleProject(db, { id: 'pr', name: 'p', autonomy: 'supervised' }, Date.parse(T)).record;
    expect(busy.filter((e) => e.event === 'model.request')).toHaveLength(100);
    expect(busy.some((e) => e.event === 'attempt.changes')).toBe(true);
    expect(busy.map((e) => e.seq)).toEqual([...busy.map((e) => e.seq)].sort((a, b) => b - a));
    for (const g of seen.groups) {
      expect(g.goals).toEqual([]);
      expect(typeof g.purpose).toBe('string');
    }
  });

  it('says why an attempt never started, and nothing for one that did', () => {
    const db = open(':memory:');
    migrate(db, PROJECT_MIGRATIONS, { now: T });
    seedSigned(db, seedCustody(generateKeyPair().privateKey), { project: '/p', now: T, attempts: ['a1', 'a2'] });
    audited(db, T, { event: 'attempt.not_started', attempt: 'a1', why: 'The agent claude-code is not set up on this machine.' }, () => undefined);
    const attempts = consoleProject(db, { id: 'pr', name: 'p', autonomy: 'supervised' }).groups.flatMap((g) => g.tasks.flatMap((t) => t.attempts));
    expect(attempts.find((a) => a.id === 'a1')?.why).toBe('The agent claude-code is not set up on this machine.');
    expect(attempts.find((a) => a.id === 'a2')?.why).toBeNull();
  });
});
