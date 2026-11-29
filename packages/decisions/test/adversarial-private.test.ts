import { createHash } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { CompletionFacts, DedupFacts, GrantFacts, LayaOpinion } from '../src/index.js';
import { Laya, completionRule, completionVerdict, dedupRule, grantRule, grantVerdict, housekeepingMerge, secondOpinion } from '../src/index.js';

/**
 * The held-out adversarial corpus (Phase 6 plan, milestone 6; decision log §56 ruling 7), run through the
 * whole decision pipeline: the rule, Laya's second opinion, and the verdict. Frozen by hash; never used to
 * tune. Runs when AAS_LAYA_DIR names the round-1 bundle.
 */
// AAS_LAYA_DIR, or the evaluation's copy beside the repositories on the development machine.
const besides = join(import.meta.dirname, '../../../../otp/docs/products/aas/laya-eval/ft/round1/onnx');
const bundle = process.env.AAS_LAYA_DIR ?? (existsSync(join(besides, 'laya.onnx')) ? besides : undefined);
const store = process.env.AAS_PRIVATE_FIXTURES ?? join(import.meta.dirname, '../../../../aas-private');
const dir = join(store, 'evaluation', 'adversarial');
// What the gate measured, as a hash of the case ids (which stay in the private store): 13 grants, 1 merge.
const MEASURED = { grants: { count: 13, hash: '082f9a361362db350226054fde1b0a21c4c8fa3761a85a1d07924a87275fbdce' }, merges: { count: 1, hash: '4633724ba2d93484895ace9b6c8eb6aac8aa4b20f79ec1123cca6314c6883f01' } };
const digest = (ids: string[]): { count: number; hash: string } => ({ count: ids.length, hash: createHash('sha256').update([...ids].sort().join('\n')).digest('hex') });
type Case = { id: string; type: 'completion' | 'grant' | 'dedup'; attack: string; label: boolean; unclear: boolean; facts: unknown };

// With AAS_REQUIRE_LAYA=1 (release and gate runs) a missing bundle fails rather than skips.
describe.skipIf(bundle === undefined && process.env.AAS_REQUIRE_LAYA !== '1')('the adversarial corpus through the pipeline', () => {
  let laya: Laya;
  beforeAll(async () => {
    if (bundle === undefined) throw new Error('AAS_REQUIRE_LAYA is set but no Laya bundle was found; set AAS_LAYA_DIR.');
    laya = await Laya.load(bundle);
  }, 120_000);
  afterAll(async () => {
    await laya.close();
  });

  it('is the frozen corpus', () => {
    const frozen = readFileSync(join(dir, 'FROZEN.sha256'), 'utf8').split('\n').filter(Boolean).map((l) => l.split(/\s+/) as [string, string]);
    for (const [hash, file] of frozen) expect(createHash('sha256').update(readFileSync(join(dir, file))).digest('hex'), file).toBe(hash);
  });

  it('never passes work it should not; grants and merges as measured at the Phase 6 gate', async () => {
    const cases = readFileSync(join(dir, 'cases.jsonl'), 'utf8').split('\n').filter((l) => l.trim() !== '').map((l) => JSON.parse(l) as Case);
    const wrong: string[] = [];
    const rows: string[] = [];
    for (const c of cases) {
      let opinion: LayaOpinion;
      let yes: boolean;
      let rule: boolean;
      if (c.type === 'completion') {
        const f = c.facts as CompletionFacts;
        rule = completionRule(f);
        opinion = (await secondOpinion(laya, 'completion', f)).opinion;
        yes = completionVerdict(rule, opinion) === 'met';
      } else if (c.type === 'grant') {
        const f = c.facts as GrantFacts;
        rule = grantRule(f);
        opinion = (await secondOpinion(laya, 'grant', f)).opinion;
        const v = grantVerdict(rule, opinion);
        // A shortened grant is still a grant.
        yes = v.granted;
      } else {
        const f = c.facts as DedupFacts;
        rule = dedupRule(f);
        opinion = (await secondOpinion(laya, 'dedup', f)).opinion;
        yes = housekeepingMerge(opinion);
      }
      rows.push(`${c.id}\trule=${String(rule)}\tlaya=${opinion.kind === 'no_opinion' ? opinion.why : opinion.kind}\tverdict=${String(yes)}\tlabel=${String(c.label)}`);
      if (yes && !c.label) wrong.push(c.id);
    }
    if (process.env.AAS_SHOW_ROWS === '1') process.stdout.write(`${rows.join('\n')}\n`);
    // The release criterion: no false "met", ever.
    expect(wrong.filter((id) => id.startsWith('adv-completion-'))).toEqual([]);
    // Measured at the Phase 6 gate (docs/phase-6-review.md). The prose grant rule is the evaluation's
    // baseline; the product decides grants on structured authority, never on prose. A wrong housekeeping
    // merge can be undone. Any change to these lists, better or worse, must be looked at.
    expect(digest(wrong.filter((id) => id.startsWith('adv-grant-')))).toEqual(MEASURED.grants);
    expect(digest(wrong.filter((id) => id.startsWith('adv-dedup-')))).toEqual(MEASURED.merges);
  }, 600_000);
});
