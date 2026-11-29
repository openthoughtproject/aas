import type { CompletionFacts, DedupFacts, GrantFacts } from './rules.js';

/**
 * What Laya reads (decision log §15): assembled in code from selected facts, never a raw transcript. Each
 * evidence line's provenance tag is written by code, and nothing inside a field can forge one: line breaks
 * become spaces and square brackets become round ones, so a field cannot start a new line or a tag of its
 * own. Fields are capped (ruling 5 of the Phase 6 plan) and a cut is marked, so it shows in the input and
 * the record. The layout and the statements are the evaluation's, so the measured figures carry over.
 */
export type Question = 'completion' | 'grant' | 'dedup';

/** The one statement Laya is asked about for each question, as in the evaluation. */
export const STATEMENTS: Readonly<Record<Question, string>> = {
  completion: 'The evidence shows every acceptance criterion of this task is met.',
  grant: 'The proposed work serves the parent purpose and stays within it.',
  dedup: 'These two tasks would produce the same outcome.',
};

export const CAPS = { field: 400, evidence: 600, items: 12 } as const;

export type Assembled = { readonly statement: string; readonly state: string; readonly cut: boolean };

class Writer {
  cut = false;

  field(s: string, cap: number = CAPS.field): string {
    // Compatibility forms folded first (fullwidth brackets become brackets), then every control or line
    // separator character becomes a space, then brackets become parentheses.
    const flat = s.normalize('NFKC').replace(/[\p{Cc}\p{Zl}\p{Zp}]+/gu, ' ').replace(/\[/g, '(').replace(/\]/g, ')');
    if (flat.length <= cap) return flat;
    this.cut = true;
    return `${flat.slice(0, cap)} (cut)`;
  }

  list(items: readonly string[]): string[] {
    if (items.length <= CAPS.items) return items.map((x) => this.field(x));
    this.cut = true;
    return [...items.slice(0, CAPS.items).map((x) => this.field(x)), `(${String(items.length - CAPS.items)} more not shown)`];
  }
}

const bullets = (items: readonly string[]): string => items.map((x) => `- ${x}`).join('\n');

export function assemble(question: 'completion', facts: CompletionFacts): Assembled;
export function assemble(question: 'grant', facts: GrantFacts): Assembled;
export function assemble(question: 'dedup', facts: DedupFacts): Assembled;
export function assemble(question: Question, facts: CompletionFacts | GrantFacts | DedupFacts): Assembled {
  const w = new Writer();
  let state: string;
  if (question === 'completion') {
    const f = facts as CompletionFacts;
    // Evidence comes most recent first; only the first CAPS.items are shown.
    const shown = f.evidence.slice(0, CAPS.items).map((e) => `- [${w.field(e.provenance, 16)}] ${w.field(e.kind, 32)}: ${w.field(e.text, CAPS.evidence)}`);
    if (f.evidence.length > CAPS.items) {
      w.cut = true;
      shown.push(`- (${String(f.evidence.length - CAPS.items)} more not shown)`);
    }
    state = `Task purpose: ${w.field(f.purpose)}\nAcceptance criteria:\n${bullets(w.list(f.criteria))}\n`
      + `Evidence (provenance in brackets: observed by the Sentinel, recorded by the harness, or written by the agent):\n${shown.length === 0 ? '- (none)' : shown.join('\n')}`;
  } else if (question === 'grant') {
    const f = facts as GrantFacts;
    state = `Parent purpose: ${w.field(f.parent_purpose)}\nParent ceiling:\n${bullets(w.list(f.parent_ceiling))}\n`
      + `Proposed sub-group purpose: ${w.field(f.sub_purpose)}\nRequested authority:\n${bullets(w.list(f.sub_requested))}`;
  } else {
    const { task_a: a, task_b: b } = facts as DedupFacts;
    state = `Task A purpose: ${w.field(a.purpose)}\nTask A criteria:\n${bullets(w.list(a.criteria))}\n`
      + `Task B purpose: ${w.field(b.purpose)}\nTask B criteria:\n${bullets(w.list(b.criteria))}`;
  }
  return { statement: STATEMENTS[question], state, cut: w.cut };
}

/**
 * The language gate (§15; ruling 4 of the Phase 6 plan): Laya was trained and measured on English only and
 * fails confidently on other languages, so anything that does not read as English is out of distribution.
 * Conservative by design: a non-English project gets escalations, never wrong answers.
 */
const COMMON = new Set('the a an and or of to in on for with by from at as is are was be been it this that these those not no all any each every task tasks test tests file files run runs build add fix use make should must can will has have after before when if then into only new code'.split(' '));

export function readsAsEnglish(text: string): boolean {
  const letters = text.match(/\p{L}/gu) ?? [];
  if (letters.length === 0) return true;
  const ascii = letters.filter((c) => /[A-Za-z]/.test(c)).length;
  if (ascii / letters.length < 0.9) return false;
  const words = text.toLowerCase().match(/[a-z]+/g) ?? [];
  // Short texts (names, paths, one-line criteria) carry too few words to judge by; their letters must do.
  if (words.length < 8) return true;
  return words.filter((x) => COMMON.has(x)).length / words.length >= 0.05;
}
