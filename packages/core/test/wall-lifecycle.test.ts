import { describe, expect, it } from 'vitest';
import { checkEnding, checkGroupMove, checkTaskMove, groupAttention, isFinalGroup, isFinalTask, mayRetry, retryDelayMs } from '../src/index.js';

describe('group lifecycle', () => {
  it('moves along its lifecycle and never out of a final state', () => {
    expect(() => checkGroupMove('terminal', 'proposed', 'active')).not.toThrow();
    expect(() => checkGroupMove('terminal', 'active', 'needs_you')).not.toThrow();
    expect(() => checkGroupMove('terminal', 'needs_you', 'active')).not.toThrow();
    expect(() => checkGroupMove('terminal', 'active', 'succeeded')).not.toThrow();
    expect(() => checkGroupMove('terminal', 'proposed', 'succeeded')).toThrow('cannot go from proposed to succeeded');
    for (const s of ['succeeded', 'failed', 'ended', 'reaped'] as const) {
      expect(isFinalGroup(s)).toBe(true);
      expect(() => checkGroupMove('terminal', s, 'active')).toThrow('cannot go');
    }
    expect(isFinalGroup('waiting')).toBe(false);
  });

  it('never lets a standing group succeed or fail', () => {
    expect(() => checkGroupMove('standing', 'active', 'succeeded')).toThrow('never succeeds or fails');
    expect(() => checkGroupMove('standing', 'active', 'failed')).toThrow('never succeeds or fails');
    expect(() => checkGroupMove('standing', 'active', 'ended')).not.toThrow();
  });

  it('ends only for a reason that fits how it ends', () => {
    expect(() => checkEnding('terminal', 'succeeded', 'goals_met')).not.toThrow();
    expect(() => checkEnding('terminal', 'succeeded', 'deadline')).toThrow('does not end as succeeded');
    expect(() => checkEnding('terminal', 'failed', 'deadline')).not.toThrow();
    expect(() => checkEnding('standing', 'ended', 'not_renewed')).not.toThrow();
    expect(() => checkEnding('standing', 'reaped', 'rogue')).not.toThrow();
    expect(() => checkEnding('standing', 'failed', 'futility')).toThrow('never succeeds or fails');
    expect(() => checkEnding('terminal', 'ended', 'rogue')).toThrow('does not end as ended');
  });
});

describe('task lifecycle', () => {
  it('moves along its lifecycle; finished tasks never change', () => {
    expect(() => checkTaskMove('proposed', 'active')).not.toThrow();
    expect(() => checkTaskMove('waiting', 'cancelled')).not.toThrow();
    expect(() => checkTaskMove('proposed', 'succeeded')).toThrow('cannot go from proposed to succeeded');
    for (const s of ['succeeded', 'failed', 'cancelled', 'reaped'] as const) {
      expect(isFinalTask(s)).toBe(true);
      expect(() => checkTaskMove(s, 'active')).toThrow('cannot go');
    }
  });
});

describe('retries and attention', () => {
  it('retries only retryable failures, below the cap, with a growing delay', () => {
    expect(mayRetry('failed_retryable', 1, 3)).toBe(true);
    expect(mayRetry('failed_retryable', 3, 3)).toBe(false);
    for (const o of ['guard_blocked', 'policy_violation', 'reaped', 'failed_final', 'succeeded'] as const) expect(mayRetry(o, 1, 3)).toBe(false);
    expect([2, 3, 4].map((n) => retryDelayMs(n))).toEqual([5000, 10000, 20000]);
    expect(retryDelayMs(30)).toBe(600_000);
    expect(retryDelayMs(1, 100)).toBe(100);
  });

  it('needs the human when any live task does, waits when every live task waits', () => {
    expect(groupAttention(['active', 'needs_you'])).toBe('needs_you');
    expect(groupAttention(['waiting', 'waiting', 'succeeded'])).toBe('waiting');
    expect(groupAttention(['waiting', 'active'])).toBe('active');
    expect(groupAttention(['succeeded'])).toBe('active');
    expect(groupAttention([])).toBe('active');
  });
});
