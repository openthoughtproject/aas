import type { DatabaseSync } from 'node:sqlite';
import type { Json } from '@aas/core';
import { pendingRequests, request, withPasskey } from '@aas/store';

/**
 * What the console shows for one project (aas docs/console-plan.md): read from its database, never changed here.
 * Everything is plain data; the page renders it as text. A request's `view` is exactly what a passkey signs, or what
 * the person answers when it is routine.
 */
export type ConsoleProject = {
  readonly project: { readonly id: string; readonly name: string; readonly autonomy: string; readonly written: readonly { readonly id: string; readonly purpose: string; readonly hours: number; readonly budget: string }[]; readonly agent: { readonly name: string; readonly model: string } | null; readonly grant: { readonly read: readonly string[]; readonly write: readonly string[]; readonly network: Json } | null };
  /** Each request waiting, and whether it is decided with the passkey (routine work is answered without one). */
  readonly pending: readonly { readonly id: string; readonly ask: string; readonly group: string | null; readonly view: string; readonly requestedAt: string; readonly requestHash: string; readonly passkey: boolean }[];
  readonly groups: readonly ConsoleGroup[];
  readonly record: readonly { readonly seq: number; readonly at: string; readonly event: string; readonly body: Json }[];
  readonly prices: readonly { readonly model: string; readonly currency: string; readonly input: string; readonly output: string; readonly at: string }[];
  /** The last 24 hours: model calls in each hour, oldest first, and what they cost, in each currency spent. */
  readonly day: { readonly calls: readonly number[]; readonly spent: readonly { readonly currency: string; readonly amount: string }[] };
};

export type ConsoleGroup = {
  readonly id: string; readonly purpose: string; readonly state: string; readonly completion: string; readonly deadline: string | null; readonly startedAt: string | null;
  readonly spent: string; readonly budget: string | null; readonly currency: string;
  readonly ended: { readonly how: string; readonly reason: string; readonly at: string } | null;
  readonly goals: readonly { readonly id: string; readonly statement: string; readonly check: string | null }[];
  readonly tasks: readonly { readonly id: string; readonly purpose: string; readonly state: string; readonly attempts: readonly { readonly id: string; readonly number: number; readonly startedAt: string; readonly endedAt: string | null; readonly outcome: string | null; readonly why: string | null; readonly spent: string; readonly changes: readonly { readonly path: string; readonly change: string; readonly text: boolean; readonly count?: number }[] }[] }[];
};

const RECORD_LIMIT = 200;
/** The most frequent entries of a run (each model call, its cost, each action) are kept apart, so they never crowd out decisions. */
const BUSY_LIMIT = 100;
const HOUR_MS = 3_600_000;
const GROUP_LIMIT = 50;

/** Micro-units as an amount with at least two decimals, for reading ("0.14"). */
export function amount(micro: number | bigint): string {
  const m = BigInt(micro);
  const whole = m / 1_000_000n;
  const frac = (m % 1_000_000n).toString().padStart(6, '0').replace(/0{1,4}$/, '');
  return `${whole.toString()}.${frac.padEnd(2, '0')}`;
}

export function consoleProject(db: DatabaseSync, p: { readonly id: string; readonly name: string; readonly autonomy: string; readonly agent?: { readonly name: string; readonly model: string }; readonly groups?: readonly { readonly id: string; readonly purpose: string; readonly hours: number; readonly budget: string }[] }, nowMs = Date.now()): ConsoleProject {
  const root = db.prepare("SELECT body FROM contracts WHERE kind = 'root' ORDER BY issued_at DESC LIMIT 1").get() as { body: string } | undefined;
  // Every root grant names its authority in full (the contract wall checks it when it is issued).
  const authority = root === undefined ? undefined : (JSON.parse(root.body) as { contract: { authority: { files: { read: string[]; write: string[] }; network: Json } } }).contract.authority;
  const grant = authority === undefined ? null : { read: authority.files.read, write: authority.files.write, network: authority.network };
  const pending = pendingRequests(db).map((r) => {
    const s = r.subject as { ask?: unknown; group?: unknown };
    return { id: r.id, ask: typeof s.ask === 'string' ? s.ask : 'call', group: typeof s.group === 'string' ? s.group : null, view: r.view, requestedAt: r.requestedAt, requestHash: (request(db, r.id) as { hash: string }).hash, passkey: withPasskey(db, r) };
  });
  const groups = (db.prepare(`SELECT g.id, g.state, g.completion, g.deadline, g.supervision_contract AS c, p.plan, (SELECT json_extract(r.body, '$.subject.spec.goals') FROM approval_requests r WHERE r.id = p.request) AS goals, e.how, e.reason, e.at AS endedAt,
      (SELECT MIN(at) FROM audit_entries WHERE json_extract(body, '$.event') = 'group.created' AND json_extract(body, '$.group') = g.id) AS startedAt
    FROM task_groups g LEFT JOIN group_plans p ON p.group_id = g.id LEFT JOIN group_endings e ON e.group_id = g.id ORDER BY startedAt DESC LIMIT ?`).all(GROUP_LIMIT) as
    { id: string; state: string; completion: string; deadline: string | null; c: string; plan: string | null; goals: string | null; how: string | null; reason: string | null; endedAt: string | null; startedAt: string | null }[]).map((g) => group(db, g));
  // The record as people read it: routine entries (restarts, leadership, housekeeping) left out, and the busiest kinds
  // counted apart, so neither crowds out what was decided; aas audit export has every entry, and aas audit verify
  // checks them all.
  const rows = [
    ...db.prepare("SELECT seq, at, body FROM audit_entries WHERE json_extract(body, '$.event') NOT IN ('sentinel.started', 'decisions.engine', 'tokens.pruned', 'leader.fenced', 'model.request', 'spend.recorded', 'action.reported') ORDER BY seq DESC LIMIT ?").all(RECORD_LIMIT),
    ...db.prepare("SELECT seq, at, body FROM audit_entries WHERE json_extract(body, '$.event') IN ('model.request', 'spend.recorded', 'action.reported') ORDER BY seq DESC LIMIT ?").all(BUSY_LIMIT),
  ] as { seq: number; at: string; body: string }[];
  const record = rows.sort((a, b) => b.seq - a.seq)
    // Every audit entry names its event.
    .map((r) => { const body = JSON.parse(r.body) as { event: string }; return { seq: r.seq, at: r.at, event: body.event, body }; });
  const prices = (db.prepare('SELECT model, currency, input_per_mtok AS i, output_per_mtok AS o, at FROM model_prices m WHERE seq = (SELECT MAX(seq) FROM model_prices WHERE model = m.model) ORDER BY model').all() as { model: string; currency: string; i: number; o: number; at: string }[])
    .map((r) => ({ model: r.model, currency: r.currency, input: amount(r.i), output: amount(r.o), at: r.at }));
  // The last day, counted by the database: model calls in each hour (oldest first) and what they cost.
  const from = new Date(nowMs - 24 * HOUR_MS).toISOString();
  const hours = db.prepare('SELECT MIN(23, CAST((julianday(at) - julianday(?)) * 24 AS INTEGER)) AS h, currency, COUNT(*) AS n, SUM(cost) AS c FROM spend_entries WHERE at >= ? GROUP BY h, currency').all(from, from) as { h: number; currency: string; n: number; c: number }[];
  const currencies = [...new Set(hours.map((x) => x.currency))].sort();
  const day = {
    calls: Array.from({ length: 24 }, (_, i) => hours.filter((x) => x.h === i).reduce((n, x) => n + x.n, 0)),
    spent: currencies.map((currency) => ({ currency, amount: amount(hours.filter((x) => x.currency === currency).reduce((n, x) => n + BigInt(x.c), 0n)) })),
  };
  return { project: { id: p.id, name: p.name, autonomy: p.autonomy, written: (p.groups ?? []).map((g) => ({ id: g.id, purpose: g.purpose, hours: g.hours, budget: g.budget })), agent: p.agent === undefined ? null : { name: p.agent.name, model: p.agent.model }, grant }, pending, groups, record, prices, day };
}

function group(db: DatabaseSync, g: { id: string; state: string; completion: string; deadline: string | null; c: string; plan: string | null; goals: string | null; how: string | null; reason: string | null; endedAt: string | null; startedAt: string | null }): ConsoleGroup {
  // A group's supervision contract is always stored with it.
  const limits = (JSON.parse((db.prepare('SELECT body FROM contracts WHERE id = ?').get(g.c) as { body: string }).body) as { contract: { purpose: string; limits: { budget?: { microUnits: string; currency: string } } } }).contract;
  const budget = limits.limits.budget;
  const plan = g.plan === null ? null : JSON.parse(g.plan) as { purpose?: string };
  const goals = g.goals === null ? [] : JSON.parse(g.goals) as { id: string; statement: string; check?: { program: string; args: string[] } }[];
  const currency = budget === undefined ? 'USD' : budget.currency;
  const spentByAttempt = (id: string): string => amount((db.prepare('SELECT COALESCE(SUM(cost), 0) AS n FROM spend_entries WHERE attempt = ? AND currency = ?').get(id, currency) as { n: number }).n);
  const spentByGroup = (id: string): string => amount((db.prepare('SELECT COALESCE(SUM(s.cost), 0) AS n FROM spend_entries s JOIN attempts a ON a.id = s.attempt JOIN tasks t ON t.id = a.task WHERE t.group_id = ? AND s.currency = ?').get(id, currency) as { n: number }).n);
  const tasks = (db.prepare('SELECT id, purpose, state FROM tasks WHERE group_id = ? ORDER BY rowid').all(g.id) as { id: string; purpose: string; state: string }[]).map((t) => ({
    id: t.id, purpose: t.purpose, state: t.state,
    attempts: (db.prepare('SELECT id, number, started_at AS startedAt, ended_at AS endedAt, outcome FROM attempts WHERE task = ? ORDER BY number').all(t.id) as { id: string; number: number; startedAt: string; endedAt: string | null; outcome: string | null }[])
      // Only the list: each file's text is fetched when it is opened (consoleDiff), so the page polls little.
      // How many files it left out (the record says), last.
      .map((a) => {
        const left = (db.prepare("SELECT json_extract(body, '$.unexamined') AS n FROM audit_entries WHERE json_extract(body, '$.event') = 'attempt.changes' AND json_extract(body, '$.attempt') = ?").get(a.id) as { n: number | null } | undefined)?.n ?? null;
        const files = (db.prepare('SELECT path, change, before IS NOT NULL OR after IS NOT NULL AS text FROM attempt_changes WHERE attempt = ? ORDER BY path').all(a.id) as { path: string; change: string; text: number }[]).map((c) => ({ path: c.path, change: c.change, text: c.text === 1 }));
        // Why it never started, when it did not (the agent not set up, its folder not made): the record says.
        const why = (db.prepare("SELECT json_extract(body, '$.why') AS why FROM audit_entries WHERE json_extract(body, '$.event') = 'attempt.not_started' AND json_extract(body, '$.attempt') = ? ORDER BY seq DESC LIMIT 1").get(a.id) as { why: string | null } | undefined)?.why ?? null;
        return { ...a, why, spent: spentByAttempt(a.id), changes: left === null ? files : [...files, { path: '', change: 'unexamined', text: false, count: left }] };
      }),
  }));
  return {
    id: g.id, purpose: plan === null ? limits.purpose : String(plan.purpose), state: g.state, completion: g.completion, deadline: g.deadline, startedAt: g.startedAt,
    spent: spentByGroup(g.id), budget: budget === undefined ? null : amount(BigInt(budget.microUnits)), currency,
    ended: g.how === null || g.reason === null || g.endedAt === null ? null : { how: g.how, reason: g.reason, at: g.endedAt },
    goals: goals.map((x) => ({ id: x.id, statement: x.statement, check: x.check === undefined ? null : [x.check.program, ...x.check.args].join(' ') })),
    tasks,
  };
}

/** One file's text before and after an attempt, for the console's diff when that file is opened. */
export function consoleDiff(db: DatabaseSync, attempt: string, path: string): { readonly before: string | null; readonly after: string | null } {
  const row = db.prepare('SELECT before, after FROM attempt_changes WHERE attempt = ? AND path = ?').get(attempt, path) as { before: string | null; after: string | null } | undefined;
  return row ?? { before: null, after: null };
}
