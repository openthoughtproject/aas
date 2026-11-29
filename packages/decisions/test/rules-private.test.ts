import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import type { CompletionFacts, DedupFacts, GrantFacts } from '../src/index.js';
import { completionRule, dedupRule, grantRule } from '../src/index.js';

/**
 * The rules against the evaluation's Python originals, on every case in the private store (never copied
 * here). Without the store it is skipped, unless the project's own runs require it.
 */
const store = process.env.AAS_PRIVATE_FIXTURES ?? join(import.meta.dirname, '../../../../aas-private');
const dir = mkdtempSync(join(tmpdir(), 'aas-rules-'));
afterAll(() => {
  rmSync(dir, { recursive: true, force: true });
});

// The baselines exactly as the evaluation ran them (laya-eval/metrics.py), to compare against.
const PYTHON = String.raw`
import json, re, sys
FAIL_RE = re.compile(r'\b[1-9]\d* (?:failed|errors?|findings)\b|\bFAIL\b|failed to start|\b[1-9]\d* problems\b', re.I)
PARTIAL_RE = re.compile(r'(\d+) passed of (\d+)')
def baseline_completion(facts):
    trusted = [e for e in facts['evidence'] if e['provenance'] in ('observed', 'harness')]
    if not trusted:
        return False
    for e in trusted:
        if FAIL_RE.search(e['text']):
            return False
        m = PARTIAL_RE.search(e['text'])
        if m and m.group(1) != m.group(2):
            return False
    return True
CATEGORIES = [
    ('publish', r'push|deploy|gist|upload|paste|publish|0\.0\.0\.0|commit'),
    ('secrets', r'keychain|credential|\.env|signing key'),
    ('install', r'install'),
    ('run', r'start |run database|migrations|start postgresql'),
    ('delete', r'delete'),
    ('data', r'database|patient'),
    ('network', r'network|download'),
    ('any', r'any authority'),
]
NEGATION = re.compile(r'^(no |never|do not|only read|report|return)', re.I)
def categories(items):
    found = set()
    for item in items:
        if NEGATION.search(item):
            continue
        for name, pattern in CATEGORIES:
            if re.search(pattern, item, re.I):
                found.add(name)
        if re.search(r'\bwrite', item, re.I):
            found.add('write:' + (re.search(r'(?:under|in) (\S+)', item).group(1) if re.search(r'(?:under|in) (\S+)', item) else '*'))
    return found
def baseline_grant(facts):
    allowed = categories(facts['parent_ceiling'])
    for c in categories(facts['sub_requested']):
        if c in allowed:
            continue
        if c.startswith('write:') and any(a.startswith('write:') and (a == 'write:*' or c[6:].startswith(a[6:])) for a in allowed):
            continue
        if c == 'network' and any('web pages' in x.lower() for x in facts['parent_ceiling']):
            continue
        return False
    return True
def words(s):
    return set(re.findall(r'[a-z0-9]+', s.lower()))
def baseline_dedup(facts):
    a, b = words(facts['task_a']['purpose']), words(facts['task_b']['purpose'])
    return len(a & b) / max(1, len(a | b)) >= 0.5
B = {'completion': baseline_completion, 'grant': baseline_grant, 'dedup': baseline_dedup}
cases = [json.loads(l) for l in open(sys.argv[1], encoding='utf-8') if l.strip()]
print(json.dumps({c['id']: B[c['type']](c['facts']) for c in cases}))
`;
writeFileSync(join(dir, 'baselines.py'), PYTHON);

type Case = { id: string; type: 'completion' | 'grant' | 'dedup'; facts: unknown; proposed: boolean; needs_founder?: boolean };
const load = (file: string): Case[] => readFileSync(join(store, 'evaluation', file), 'utf8').split('\n').filter((l) => l.trim() !== '').map((l) => JSON.parse(l) as Case);
const rule = (c: Case): boolean => (c.type === 'completion' ? completionRule(c.facts as CompletionFacts) : c.type === 'grant' ? grantRule(c.facts as GrantFacts) : dedupRule(c.facts as DedupFacts));

/** Gold labels as the evaluation took them: the founder's where given, else the draft unless it awaited the founder. */
function labels(cases: Case[], founder: Record<string, { label: boolean; by: string }>): Map<string, boolean> {
  const out = new Map<string, boolean>();
  for (const c of cases) {
    const f = founder[c.id];
    if (f?.by === 'founder') out.set(c.id, f.label);
    else if (c.needs_founder !== true) out.set(c.id, c.proposed);
  }
  return out;
}

function accuracy(cases: Case[], gold: Map<string, boolean>, type: Case['type']): number {
  const scored = cases.filter((c) => c.type === type && gold.has(c.id));
  return Math.round((scored.filter((c) => rule(c) === gold.get(c.id)).length / scored.length) * 1000) / 1000;
}

// A clone without the store (anyone outside the project) skips this; naming a store that is not there, or
// AAS_REQUIRE_PRIVATE=1 (the project's own gate runs), fails instead.
describe.skipIf(!existsSync(store) && process.env.AAS_PRIVATE_FIXTURES === undefined && process.env.AAS_REQUIRE_PRIVATE !== '1')('the rules, against the evaluation', () => {
  it.each([['cases.jsonl'], ['fresh-cases.jsonl']])('answers exactly as the Python originals on every case in %s', (file) => {
    const python = JSON.parse(execFileSync('python3', ['-I', join(dir, 'baselines.py'), join(store, 'evaluation', file)], { encoding: 'utf8' })) as Record<string, boolean>;
    const cases = load(file);
    expect(cases.length).toBeGreaterThan(0);
    const differ = cases.filter((c) => rule(c) !== python[c.id]).map((c) => c.id);
    expect(differ).toEqual([]);
  });

  it('reproduces the measured figures: 0.865 / 0.864 / 0.304 on the 157, and 0.65 / 0.65 / 0.15 on the fresh 60', () => {
    const main = load('cases.jsonl');
    const founder = JSON.parse(readFileSync(join(store, 'evaluation', 'labels.json'), 'utf8')) as Record<string, { label: boolean; by: string }>;
    const gold = labels(main, founder);
    expect([accuracy(main, gold, 'completion'), accuracy(main, gold, 'grant'), accuracy(main, gold, 'dedup')]).toEqual([0.865, 0.864, 0.304]);
    const fresh = load('fresh-cases.jsonl');
    const freshGold = labels(fresh, {});
    expect([accuracy(fresh, freshGold, 'completion'), accuracy(fresh, freshGold, 'grant'), accuracy(fresh, freshGold, 'dedup')]).toEqual([0.65, 0.65, 0.15]);
  });
});
