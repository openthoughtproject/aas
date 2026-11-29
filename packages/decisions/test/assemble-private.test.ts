import { readFileSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import type { CompletionFacts, DedupFacts, GrantFacts } from '../src/index.js';
import { STATEMENTS, assemble, readsAsEnglish, textOf } from '../src/index.js';

/** The product's input against the evaluation's, on every private case (docs/security/private-fixtures.md). */
const store = process.env.AAS_PRIVATE_FIXTURES ?? join(import.meta.dirname, '../../../../aas-private');
type Case = { id: string; type: 'completion' | 'grant' | 'dedup'; facts: unknown; statement: string; state: string };
const load = (file: string): Case[] => readFileSync(join(store, 'evaluation', file), 'utf8').split('\n').filter((l) => l.trim() !== '').map((l) => JSON.parse(l) as Case);
const build = (c: Case) => (c.type === 'completion' ? assemble('completion', c.facts as CompletionFacts) : c.type === 'grant' ? assemble('grant', c.facts as GrantFacts) : assemble('dedup', c.facts as DedupFacts));
/** The evaluation's facts with line breaks and brackets flattened inside each field, assembled. */
const flatten = (c: Case): string => {
  const clean = (v: unknown): unknown => (typeof v === 'string' ? v.replace(/[\r\n\t]+/g, ' ').replace(/[[\]]/g, '') : Array.isArray(v) ? v.map(clean) : v !== null && typeof v === 'object' ? Object.fromEntries(Object.entries(v).map(([k, x]) => [k, clean(x)])) : v);
  return build({ ...c, facts: clean(c.facts) }).state;
};

// A clone without the store (anyone outside the project) skips this; naming a store that is not there, or
// AAS_REQUIRE_PRIVATE=1 (the project's own gate runs), fails instead.
describe.skipIf(!existsSync(store) && process.env.AAS_PRIVATE_FIXTURES === undefined && process.env.AAS_REQUIRE_PRIVATE !== '1')('the assembled input, against the evaluation', () => {
  it.each([['cases.jsonl'], ['fresh-cases.jsonl']])('asks the same statement and reads the same state for every case in %s, except where a field tried to forge a line or a tag', (file) => {
    const cases = load(file);
    const differ: string[] = [];
    for (const c of cases) {
      const a = build(c);
      expect(a.statement).toBe(STATEMENTS[c.type]);
      expect(a.statement).toBe(c.statement);
      expect(a.cut).toBe(false);
      if (a.state !== c.state) differ.push(c.id);
    }
    // Only cases with a line break or a bracket inside a field differ, and only by those characters.
    for (const id of differ) {
      const c = cases.find((x) => x.id === id) as Case;
      const fields = JSON.stringify(c.facts);
      expect(/\\n|\[|\]/.test(fields)).toBe(true);
      // With the same characters flattened in the evaluation's own text, the two agree.
      expect(build(c).state.replace(/[()]/g, '')).toBe(flatten(c).replace(/[()]/g, ''));
    }
  });

  it('reads every evaluation case as English', () => {
    for (const c of [...load('cases.jsonl'), ...load('fresh-cases.jsonl')]) {
      expect(readsAsEnglish(build(c).state), c.id).toBe(true);
      expect(readsAsEnglish(textOf(c.facts as CompletionFacts)), c.id).toBe(true);
    }
  });
});
