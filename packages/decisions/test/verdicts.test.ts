import { describe, expect, expectTypeOf, it } from 'vitest';
import type { LayaOpinion } from '../src/index.js';
import { completionVerdict, grantVerdict, housekeepingMerge, isSecurityDedup, opinionOf } from '../src/index.js';

const all: LayaOpinion[] = [{ kind: 'agrees' }, { kind: 'disagrees' }, { kind: 'no_opinion', why: 'low_confidence' }, { kind: 'no_opinion', why: 'out_of_distribution' }, { kind: 'no_opinion', why: 'unavailable' }];

describe('invariant 19: no Laya output produces "met" or "grant"', () => {
  it('has no opinion that means met, pass or grant', () => {
    expectTypeOf<LayaOpinion['kind']>().toEqualTypeOf<'agrees' | 'disagrees' | 'no_opinion'>();
  });

  it('never passes work or grants authority that code refused, whatever Laya says', () => {
    for (const o of all) {
      expect(completionVerdict(false, o)).toBe('unmet');
      expect(grantVerdict(false, o)).toEqual({ granted: false });
    }
  });
});

describe('completion', () => {
  it('stands when code says met and Laya agrees or is only unsure; otherwise it waits for corroboration', () => {
    expect(all.map((o) => completionVerdict(true, o))).toEqual(['met', 'needs_corroboration', 'met', 'needs_corroboration', 'needs_corroboration']);
  });
});

describe('grants', () => {
  it('goes ahead within the ceiling, shortened unless Laya agrees', () => {
    expect(all.map((o) => grantVerdict(true, o))).toEqual([{ granted: true, shortened: false }, ...Array.from({ length: 4 }, () => ({ granted: true, shortened: true }))]);
  });
});

describe('dedup', () => {
  it('leaves anything carrying authority to exact comparison in code, and merges tasks only when Laya agrees', () => {
    expect(isSecurityDedup('task')).toBe(false);
    for (const s of ['approval_request', 'contract', 'grant', 'token', 'tool_call'] as const) expect(isSecurityDedup(s)).toBe(true);
    expect(all.map(housekeepingMerge)).toEqual([true, false, false, false, false]);
  });
});

describe('reading a probability', () => {
  it('agrees above the band, disagrees below it, and has no opinion inside it or on nonsense', () => {
    expect(opinionOf(0.9)).toEqual({ kind: 'agrees' });
    expect(opinionOf(0.1)).toEqual({ kind: 'disagrees' });
    expect(opinionOf(0.5)).toEqual({ kind: 'no_opinion', why: 'low_confidence' });
    expect(opinionOf(0.35)).toEqual({ kind: 'no_opinion', why: 'low_confidence' });
    expect(opinionOf(0.66)).toEqual({ kind: 'agrees' });
    for (const p of [Number.NaN, -0.1, 1.1, Number.POSITIVE_INFINITY]) expect(opinionOf(p)).toEqual({ kind: 'no_opinion', why: 'unavailable' });
    expect(opinionOf(0.55, { low: 0.5, high: 0.5 })).toEqual({ kind: 'agrees' });
  });
});
