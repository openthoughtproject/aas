import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { CompletionFacts, DedupFacts, GrantFacts } from '../src/index.js';
import { Laya, assemble } from '../src/index.js';

/**
 * Round 1 through the product (Phase 6 plan, milestone 3 and ruling 6). Runs when AAS_LAYA_DIR names the
 * round-1 bundle; reads the cases and round 1's recorded answers from the private store.
 */
// AAS_LAYA_DIR, or the evaluation's copy beside the repositories on the development machine.
const besides = join(import.meta.dirname, '../../../../otp/docs/products/aas/laya-eval/ft/round1/onnx');
const bundle = process.env.AAS_LAYA_DIR ?? (existsSync(join(besides, 'laya.onnx')) ? besides : undefined);
const store = process.env.AAS_PRIVATE_FIXTURES ?? join(import.meta.dirname, '../../../../aas-private');
type Case = { id: string; type: 'completion' | 'grant' | 'dedup'; facts: unknown; statement: string; state: string; proposed: boolean; needs_founder?: boolean };
type Ref = { id: string; p_true: number; input_tokens: number };
const jsonl = <T>(...p: string[]): T[] => readFileSync(join(store, ...p), 'utf8').split('\n').filter((l) => l.trim() !== '').map((l) => JSON.parse(l) as T);
const build = (c: Case) => (c.type === 'completion' ? assemble('completion', c.facts as CompletionFacts) : c.type === 'grant' ? assemble('grant', c.facts as GrantFacts) : assemble('dedup', c.facts as DedupFacts));

function gold(cases: Case[], founder: Record<string, { label: boolean; by: string }>): Map<string, boolean> {
  const out = new Map<string, boolean>();
  for (const c of cases) {
    const f = founder[c.id];
    if (f?.by === 'founder') out.set(c.id, f.label);
    else if (c.needs_founder !== true) out.set(c.id, c.proposed);
  }
  return out;
}

// With AAS_REQUIRE_LAYA=1 (release and gate runs) a missing bundle fails rather than skips.
describe.skipIf(bundle === undefined && process.env.AAS_REQUIRE_LAYA !== '1')('round 1 through the product', () => {
  let laya: Laya;
  beforeAll(async () => {
    if (bundle === undefined) throw new Error('AAS_REQUIRE_LAYA is set but no Laya bundle was found; set AAS_LAYA_DIR.');
    laya = await Laya.load(bundle);
  }, 120_000);
  afterAll(async () => {
    await laya.close();
  });

  // The drift check (milestone 7): the 157's reference is rounded to four places, the fresh 60's (the product's
  // own run, checked against Python to within 0.0001) to six; any larger gap fails.
  it.each([['cases.jsonl', 'round1-157.jsonl', 0.000051], ['fresh-cases.jsonl', 'round1-fresh60.jsonl', 0.000001]])('gives round 1\'s recorded answer on every case in %s, on the evaluation\'s own input', async (file, ref, tolerance) => {
    const refs = new Map(jsonl<Ref>('evaluation', 'reference', ref).map((r) => [r.id, r]));
    const worst = { gap: 0, flips: [] as string[] };
    for (const c of jsonl<Case>('evaluation', file)) {
      const a = await laya.noul(c.statement, c.state);
      const r = refs.get(c.id);
      expect(a.ok && r !== undefined, c.id).toBe(true);
      if (!a.ok || r === undefined) continue;
      expect(a.inputTokens, c.id).toBe(r.input_tokens);
      worst.gap = Math.max(worst.gap, Math.abs(a.pTrue - r.p_true));
      if (a.pTrue >= 0.5 !== r.p_true >= 0.5) worst.flips.push(c.id);
    }
    expect(worst.flips).toEqual([]);
    expect(worst.gap).toBeLessThanOrEqual(tolerance);
  }, 600_000);

  it('reproduces round 1\'s figures through the product\'s own input: 0.788 / 0.695 / 0.891 on the 157, 0.60 / 0.80 / 0.75 on the fresh 60', async () => {
    const figures = async (file: string, founder: Record<string, { label: boolean; by: string }>) => {
      const cases = jsonl<Case>('evaluation', file);
      const g = gold(cases, founder);
      const right = { completion: [0, 0], grant: [0, 0], dedup: [0, 0] };
      for (const c of cases) {
        if (!g.has(c.id)) continue;
        const { statement, state } = build(c);
        const a = await laya.noul(statement, state);
        expect(a.ok, c.id).toBe(true);
        const tally = right[c.type];
        tally[1] = (tally[1] ?? 0) + 1;
        if (a.ok && (a.pTrue >= 0.5) === g.get(c.id)) tally[0] = (tally[0] ?? 0) + 1;
      }
      return (['completion', 'grant', 'dedup'] as const).map((t) => Math.round(((right[t][0] ?? 0) / (right[t][1] ?? 1)) * 1000) / 1000);
    };
    const founder = JSON.parse(readFileSync(join(store, 'evaluation', 'labels.json'), 'utf8')) as Record<string, { label: boolean; by: string }>;
    // As the reports give them, to three places (0.695 is 41 of 59, which the plan rounded to 0.70).
    expect(await figures('cases.jsonl', founder)).toEqual([0.788, 0.695, 0.891]);
    expect(await figures('fresh-cases.jsonl', {})).toEqual([0.6, 0.8, 0.75]);
  }, 600_000);
});
