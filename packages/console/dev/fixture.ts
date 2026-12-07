import type { Attempt, ConsoleData, Group, Project, Task } from '../src/lib/types';

/**
 * Realistic data for `pnpm dev` and the design screenshots: four projects, runs in every state, decisions of each
 * kind. Times are relative to when the server started, so the page always looks live.
 */
const T0 = Date.now();
const at = (minutesAgo: number): string => new Date(T0 - minutesAgo * 60_000).toISOString();

const attempt = (id: string, n: number, start: number, end: number | null, outcome: string | null, spent: string, changes: Attempt['changes'] = [], why: string | null = null): Attempt =>
  ({ id: `${id}.${String(n)}`, number: n, startedAt: at(start), endedAt: end === null ? null : at(end), outcome, why, spent, changes });

const task = (id: string, purpose: string, state: string, attempts: Attempt[]): Task => ({ id, purpose, state, attempts });

const webhooks: Group = {
  id: 'goal-14', purpose: 'Add retries with exponential backoff to the webhook sender, with tests', state: 'active', completion: 'terminal',
  deadline: at(-118), startedAt: at(22), spent: '0.84', budget: '5.00', currency: 'USD', ended: null,
  goals: [{ id: 'g1', statement: 'Webhook delivery retries failed requests with exponential backoff and jitter', check: null }, { id: 'g2', statement: 'pnpm test passes', check: 'pnpm test' }],
  tasks: [
    task('plan-goal-14', 'Plan the work for: Add retries with exponential backoff to the webhook sender, with tests', 'succeeded', [attempt('plan-goal-14', 1, 22, 20.5, 'succeeded', '0.06')]),
    task('goal-14.read-sender', 'Read the webhook sender and its tests; note where failures are handled', 'succeeded', [attempt('goal-14.read-sender', 1, 20.4, 17.9, 'succeeded', '0.11')]),
    task('goal-14.retry-policy', 'Add a retry policy: exponential backoff with full jitter, capped at 5 attempts and 30 s', 'succeeded', [
      attempt('goal-14.retry-policy', 1, 17.8, 13.2, 'succeeded', '0.29', [
        { path: 'src/webhooks/retry.ts', change: 'added', text: true }, { path: 'src/webhooks/sender.ts', change: 'modified', text: true }, { path: 'src/webhooks/index.ts', change: 'modified', text: true },
      ]),
    ]),
    task('goal-14.tests', 'Write tests for the retry policy and the sender, including the cap and jitter bounds', 'active', [
      attempt('goal-14.tests', 1, 13.1, null, null, '0.38', [{ path: 'test/webhooks/retry.test.ts', change: 'added', text: true }]),
    ]),
    task('goal-14.docs', 'Document the retry behaviour in docs/webhooks.md', 'proposed', []),
    task('check-goal-14.g2', 'Check: pnpm test passes', 'proposed', []),
  ],
};

const pg: Group = {
  id: 'goal-13', purpose: 'Upgrade the Postgres driver to v4 and fix what breaks', state: 'needs_you', completion: 'terminal',
  deadline: at(-60), startedAt: at(48), spent: '1.92', budget: '8.00', currency: 'USD', ended: null,
  goals: [{ id: 'g1', statement: 'The service builds and its tests pass on the v4 driver', check: 'pnpm test' }],
  tasks: [
    task('plan-goal-13', 'Plan the work for: Upgrade the Postgres driver to v4 and fix what breaks', 'succeeded', [attempt('plan-goal-13', 1, 48, 46.7, 'succeeded', '0.07')]),
    task('goal-13.upgrade', 'Upgrade pg to v4 in package.json and the lockfile', 'needs_you', [attempt('goal-13.upgrade', 1, 46.6, null, null, '0.41')]),
    task('goal-13.fix-types', 'Fix the type errors the new driver raises', 'proposed', []),
  ],
};

const story: Group = {
  id: 'goal-2', purpose: 'Write a love story in about 1,000 words; deliver it as a PDF', state: 'succeeded', completion: 'terminal',
  deadline: null, startedAt: at(190), spent: '0.37', budget: '5.00', currency: 'USD', ended: { how: 'succeeded', reason: 'goals_met', at: at(161) },
  goals: [{ id: 'g1', statement: 'A love story of about 1,000 words, as a PDF', check: null }],
  tasks: [
    task('plan-goal-2', 'Plan the work for: Write a love story in about 1,000 words; deliver it as a PDF', 'succeeded', [attempt('plan-goal-2', 1, 190, 189, 'succeeded', '0.03')]),
    task('goal-2.draft', 'Draft the story in Markdown, about 1,000 words', 'succeeded', [attempt('goal-2.draft', 1, 188.9, 176, 'succeeded', '0.22', [{ path: 'src/story.md', change: 'added', text: true }])]),
    task('goal-2.pdf', 'Render the story to PDF with pandoc', 'succeeded', [
      attempt('goal-2.pdf', 1, 175.9, 171, 'failed_retryable', '0.05', [], null),
      attempt('goal-2.pdf', 2, 170.5, 163, 'succeeded', '0.07', [{ path: 'src/story.pdf', change: 'added', text: false }]),
    ]),
  ],
};

const failed: Group = {
  id: 'goal-1', purpose: 'Write a love story in about 1,000 words; the deliverable is a PDF', state: 'failed', completion: 'terminal',
  deadline: null, startedAt: at(1460), spent: '0.00', budget: '5.00', currency: 'USD', ended: { how: 'failed', reason: 'futility', at: at(1459.7) },
  goals: [{ id: 'g1', statement: 'A love story of about 1,000 words, as a PDF', check: null }],
  tasks: [task('plan-goal-1', 'Plan the work for: Write a love story in about 1,000 words; the deliverable is a PDF', 'failed', [1, 2, 3].map((n) =>
    attempt('plan-goal-1', n, 1460 - n * 0.1, 1460 - n * 0.1, 'failed_retryable', '0.00', [], 'The agent claude-code is not set up on this machine: connect it in the console’s setup (aas open), then start the work again.')))],
};

const ci: Group = {
  id: 'nightly-audit', purpose: 'Every night: check dependencies for advisories and open a report', state: 'active', completion: 'standing',
  deadline: at(-420), startedAt: at(610), spent: '0.52', budget: '2.00', currency: 'USD', ended: null,
  goals: [{ id: 'g1', statement: 'A report of new advisories is written to reports/', check: null }],
  tasks: [task('nightly-audit.scan', 'Scan the lockfile against the advisory database', 'succeeded', [attempt('nightly-audit.scan', 1, 610, 602, 'succeeded', '0.52', [{ path: 'reports/2026-12-04.md', change: 'added', text: true }])])],
};

const docs: Group = {
  id: 'goal-6', purpose: 'Rewrite the getting-started guide for the new CLI', state: 'reaped', completion: 'terminal',
  deadline: null, startedAt: at(2900), spent: '1.10', budget: '3.00', currency: 'USD', ended: { how: 'reaped', reason: 'stopped_by_human', at: at(2860) },
  goals: [{ id: 'g1', statement: 'docs/getting-started.md covers install, setup and a first run', check: null }],
  tasks: [task('goal-6.rewrite', 'Rewrite docs/getting-started.md', 'reaped', [attempt('goal-6.rewrite', 1, 2895, 2860, 'reaped', '1.10', [{ path: 'docs/getting-started.md', change: 'modified', text: true }])])],
};

/** A project's record, from its own runs: when each started, each attempt began and ended, and the latest actions. */
function recordFor(groups: Group[]): Project['record'] {
  const out: { seq: number; at: string; event: string; body: Record<string, string | number | boolean> }[] = [];
  let seq = 1;
  const push = (t: string, event: string, body: Record<string, string | number | boolean>): void => {
    out.push({ seq: seq++, at: t, event, body: { event, ...body } });
  };
  for (const g of groups) {
    if (g.startedAt !== null) push(g.startedAt, 'group.started', { group: g.id });
    for (const t of g.tasks) for (const a of t.attempts) {
      push(a.startedAt, 'attempt.started', { attempt: a.id });
      if (a.endedAt !== null) push(a.endedAt, 'attempt.ended', { attempt: a.id, failed: a.outcome !== 'succeeded' });
      else {
        push(new Date(T0 - 40_000).toISOString(), 'action.reported', { attempt: a.id, tool: 'Bash', kind: 'any' });
        push(new Date(T0 - 15_000).toISOString(), 'action.reported', { attempt: a.id, tool: 'Edit', kind: 'any' });
      }
      if (a.changes.length > 0 && a.endedAt !== null) push(a.endedAt, 'attempt.changes', { attempt: a.id, files: a.changes.length });
    }
    if (g.ended !== null) push(g.ended.at, 'group.ended', { group: g.id, how: g.ended.how, reason: g.ended.reason });
  }
  return out.sort((a, b) => Date.parse(b.at) - Date.parse(a.at));
}

const calls = (peak: number): number[] => Array.from({ length: 24 }, (_, i) => Math.max(0, Math.round(peak * Math.sin((i / 23) * Math.PI) * (0.6 + ((i * 7) % 5) / 10))));

const project = (name: string, id: string, groups: Group[], pending: Project['pending'], extra: Partial<Project['project']> = {}): Project => ({
  project: {
    id, name, autonomy: 'supervised', written: [], agent: { name: 'claude-code', model: 'claude-sonnet-5-5' },
    grant: { read: [`/Users/ashraf/code/${name}`], write: [`/Users/ashraf/code/${name}/src`, `/Users/ashraf/code/${name}/test`], network: { hosts: ['registry.npmjs.org'] } },
    ...extra,
  },
  pending, groups,
  record: recordFor(groups),
  prices: [{ model: 'claude-sonnet-5-5', currency: 'USD', input: '3.00', output: '15.00', at: at(9000) }],
  day: { calls: calls(name === 'billing-service' ? 38 : 9), spent: [{ currency: 'USD', amount: name === 'billing-service' ? '2.76' : '0.37' }] },
});

export const fixture: ConsoleData = {
  machine: { node: 'host-c5e2b54a', isolation: 'standard', engine: 'laya-round1-fp32', agents: [{ name: 'claude-code', model: 'claude-sonnet-5-5' }, { name: 'codex', model: 'gpt-5.6-sol' }], passkeys: 2 },
  projects: [
    project('billing-service', '6a1f', [webhooks, pg, ci], [
      { id: 'grant-6a1f-2', ask: 'grant root', group: 'goal-13', requestedAt: at(3.4), requestHash: 'h1',
        view: 'Change the permissions of billing-service?\nRead: /Users/ashraf/code/billing-service\nWrite: /Users/ashraf/code/billing-service/src, /Users/ashraf/code/billing-service/test\nNetwork: registry.npmjs.org, api.github.com (new)\nThe agent asks for api.github.com to read the pg v4 release notes.' },
    ], { written: [{ id: 'nightly-audit', purpose: 'Every night: check dependencies for advisories and open a report', hours: 1, budget: '2.00 USD' }, { id: 'release-notes', purpose: 'Draft release notes from the merged pull requests since the last tag', hours: 1, budget: '1.00 USD' }] }),
    project('love-story', '5195', [story, failed], [
      { id: 'judge-goal-2-g1-0f3c9a7e1b2d4c5f6a7b8c9d0e1f2a3b', ask: 'judge', group: 'goal-2', requestedAt: at(160), requestHash: 'h2',
        view: 'Was this goal met?\nGoal: A love story of about 1,000 words, as a PDF\nEvidence: src/story.md (1,042 words), src/story.pdf (2 pages)\nLaya’s second opinion: met (91%)' },
    ]),
    project('docs-site', '77c0', [docs], []),
    project('infra', '0b9e', [], [
      { id: 'price-0b9e-1', ask: 'price', group: null, requestedAt: at(31), requestHash: 'h3', view: 'Approve the price of gpt-5.6-sol?\nInput: $1.25 per million tokens\nOutput: $10.00 per million tokens\nFrom this release’s price list (Nov 2026).' },
    ], { agent: { name: 'codex', model: 'gpt-5.6-sol' } }),
  ],
};
