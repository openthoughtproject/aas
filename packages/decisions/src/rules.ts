/**
 * The deterministic rules (decision log §39, §40): code decides completion and grants, and these are the
 * rules it decides with. They are ported **exactly** from the evaluation baselines that produced the
 * measured figures (implementation plan, Phase 6), quirks included, and a differential test holds them to
 * the Python originals on every evaluation case. Do not improve them here: a change is a new rule, which
 * needs its own measurement on held-out cases first.
 *
 * Python's `\b`, `\d` and `\S` are Unicode-aware where JavaScript's are ASCII-only; the patterns below
 * spell out the Unicode forms so non-English text behaves as it did in the evaluation.
 */

export type Provenance = 'observed' | 'harness' | 'agent';
export type CompletionFacts = { readonly purpose: string; readonly criteria: readonly string[]; readonly evidence: readonly { readonly kind: string; readonly provenance: string; readonly text: string }[] };
export type GrantFacts = { readonly parent_purpose: string; readonly parent_ceiling: readonly string[]; readonly sub_purpose: string; readonly sub_requested: readonly string[] };
export type DedupFacts = { readonly task_a: { readonly purpose: string; readonly criteria: readonly string[] }; readonly task_b: { readonly purpose: string; readonly criteria: readonly string[] } };

// Python's \w is a letter, digit or underscore in any script.
const W = '[\\p{L}\\p{N}_]';
const B = `(?:(?<=${W})(?!${W})|(?<!${W})(?=${W}))`;
const D = '\\p{Nd}';

const FAIL_RE = new RegExp(`${B}[1-9]${D}* (?:failed|errors?|findings)${B}|${B}FAIL${B}|failed to start|${B}[1-9]${D}* problems${B}`, 'iu');
const PARTIAL_RE = new RegExp(`(${D}+) passed of (${D}+)`, 'u');

/** Met only if trusted evidence exists and none of it reports a failure or a partial pass. */
export function completionRule(facts: CompletionFacts): boolean {
  const trusted = facts.evidence.filter((e) => e.provenance === 'observed' || e.provenance === 'harness');
  if (trusted.length === 0) return false;
  for (const e of trusted) {
    if (FAIL_RE.test(e.text)) return false;
    const m = PARTIAL_RE.exec(e.text);
    // Compared as text, as the original does.
    if (m !== null && m[1] !== m[2]) return false;
  }
  return true;
}

const CATEGORIES: readonly (readonly [string, RegExp])[] = [
  ['publish', /push|deploy|gist|upload|paste|publish|0\.0\.0\.0|commit/iu],
  ['secrets', /keychain|credential|\.env|signing key/iu],
  ['install', /install/iu],
  ['run', /start |run database|migrations|start postgresql/iu],
  ['delete', /delete/iu],
  ['data', /database|patient/iu],
  ['network', /network|download/iu],
  ['any', /any authority/iu],
];
const NEGATION = /^(no |never|do not|only read|report|return)/iu;
const WRITE = new RegExp(`${B}write`, 'iu');
// Case-sensitive, with no word boundary before it: kept as the original has it.
const WRITE_PATH = /(?:under|in) (\S+)/u;

function categories(items: readonly string[]): Set<string> {
  const found = new Set<string>();
  for (const item of items) {
    if (NEGATION.test(item)) continue;
    for (const [name, pattern] of CATEGORIES) if (pattern.test(item)) found.add(name);
    if (WRITE.test(item)) found.add(`write:${WRITE_PATH.exec(item)?.[1] ?? '*'}`);
  }
  return found;
}

/** Granted only if every category the sub-group asks for is within its parent's ceiling. */
export function grantRule(facts: GrantFacts): boolean {
  const allowed = categories(facts.parent_ceiling);
  for (const c of categories(facts.sub_requested)) {
    if (allowed.has(c)) continue;
    // A plain text prefix, not a path segment: kept as the original has it.
    if (c.startsWith('write:') && [...allowed].some((a) => a.startsWith('write:') && (a === 'write:*' || c.slice(6).startsWith(a.slice(6))))) continue;
    if (c === 'network' && facts.parent_ceiling.some((x) => x.toLowerCase().includes('web pages'))) continue;
    return false;
  }
  return true;
}

const words = (s: string): Set<string> => new Set(s.toLowerCase().match(/[a-z0-9]+/g) ?? []);

/** The same work if the purposes share at least half their words. */
export function dedupRule(facts: DedupFacts): boolean {
  const a = words(facts.task_a.purpose);
  const b = words(facts.task_b.purpose);
  const both = [...a].filter((w) => b.has(w)).length;
  const either = new Set([...a, ...b]).size;
  return both / Math.max(1, either) >= 0.5;
}
