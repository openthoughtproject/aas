import { randomBytes } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import type { CanonicalPath, Contract, Goal, KeyCustody, Money, StatusChange, Timestamp } from '@aas/core';
import { AasFailure, checkAward, contractStatus, effectiveAuthority, encodeMoney, money, timestamp } from '@aas/core';
import { audited, createGroup, currentRoot, loadContract, moveGroup, issueContract } from '@aas/store';

/**
 * Groups started from aas.yaml (decision log §73). A group as the human wrote it is put to them first (`aas start`);
 * once they approve it with a passkey, the Sentinel awards its supervision contract from the root grant as it is
 * then (the whole project's ceiling, never more), with the group's goals, budget and time, and keeps the approved
 * plan (its tasks and agent) fixed beside it. Its supervisor then runs exactly that plan.
 */

/** A group as aas.yaml describes it, with the agent that does its work. */
export type GroupSpec = {
  readonly id: string;
  readonly purpose: string;
  readonly completion: 'terminal' | 'standing';
  readonly hours: number;
  readonly budget: string;
  readonly goals: readonly Goal[];
  readonly tasks: readonly { readonly id: string; readonly purpose: string; readonly criteria: readonly string[] }[];
  readonly agent: { readonly name: string; readonly model: string };
  /** Planned from its one goal by the agent itself, which proposes the tasks (decision log §73); `tasks` is empty. */
  readonly planned?: true;
};

/** The plan kept with a group: what its supervisor proposes, and the agent each attempt runs. */
export type GroupPlan = { readonly purpose: string; readonly tasks: GroupSpec['tasks']; readonly agent: GroupSpec['agent']; readonly planned?: true };

/** "5.00 USD" as money: up to six decimal places, since a micro-unit is a millionth (docs/specs/money.md). */
export function parseBudget(text: string): Money {
  const m = /^(0|[1-9][0-9]{0,9})(?:\.([0-9]{1,6}))? ([A-Z]{3})$/.exec(text);
  if (m === null) throw new AasFailure('usage.invalid_argument', 'A budget is an amount and a currency, like "5.00 USD".', { budget: text });
  // The pattern makes the whole part and the currency present, and the fraction at most six digits.
  const [, whole, fraction, currency] = m as unknown as [string, string, string | undefined, string];
  return money(BigInt(whole) * 1_000_000n + BigInt((fraction ?? '').padEnd(6, '0')), currency);
}

export type StartOptions = {
  readonly db: DatabaseSync;
  readonly custody: KeyCustody;
  readonly projectRoot: CanonicalPath;
  readonly now: () => Timestamp;
};

const FINAL = new Set(['succeeded', 'failed', 'ended', 'reaped']);

/** The id the next run of a group gets: its name and how many times it has started, so every run is its own group. */
export function nextRun(db: DatabaseSync, name: string): string {
  const runs = (db.prepare('SELECT id, state FROM task_groups WHERE parent IS NULL').all() as { id: string; state: string }[])
    .filter((r) => r.id.startsWith(`${name}-`) && /^[0-9]+$/.test(r.id.slice(name.length + 1)));
  if (runs.some((r) => !FINAL.has(r.state))) throw new AasFailure('conflict.version_mismatch', `The group ${name} is already running: end it first (aas end).`, { group: name });
  return `${name}-${String(runs.length + 1)}`;
}

/**
 * Awards a started group's supervision contract and creates it, active, with its plan. Returns the new group's id.
 * Refused if the group is already running, or the root grant no longer allows it.
 */
export function startGroup(o: StartOptions, spec: GroupSpec, request: string): string {
  checkSpec(spec);
  const at = o.now();
  const id = nextRun(o.db, spec.id);
  const root = loadContract(o.db, currentRoot(o.db), o.custody.verifyKeys('contract.award')).contract;
  const budget = parseBudget(spec.budget);
  // A root grant never expires (it is replaced or revoked), so the group's own time is its whole time.
  const expiresAt = timestamp(new Date(Date.parse(at) + spec.hours * 60 * 60_000).toISOString());
  const supervisor = `${id}-supervisor`;
  const contract: Contract = {
    id: `${id}-sup-${randomBytes(4).toString('hex')}`, projectId: root.projectId, purpose: spec.purpose, issuedAt: at, authority: effectiveAuthority(root), limits: { budget },
    kind: 'supervision', awarder: { sentinel: true }, awardee: { supervisor }, parent: root.id, expiresAt, goals: spec.goals,
  };
  const changes = (c: string): StatusChange[] => (o.db.prepare('SELECT contract, status, at FROM contract_status_changes WHERE contract = ?').all(c) as StatusChange[]);
  const known = new Map<string, Contract>([[root.id, root], [contract.id, contract]]);
  checkAward(contract, root, { projectRoot: o.projectRoot, now: at, statusOf: (c) => contractStatus(known.get(c) as Contract, changes(c), at), forCause: new Set() });
  const plan: GroupPlan = { purpose: spec.purpose, tasks: spec.tasks, agent: spec.agent, ...(spec.planned === true ? { planned: true as const } : {}) };
  audited(o.db, at, { event: 'group.started', group: id, request }, () => {
    issueContract(o.db, o.custody, contract, { budget: encodeMoney(budget) }, at);
    createGroup(o.db, spec.completion === 'terminal'
      ? { id, supervisionContract: contract.id, supervisor, completion: 'terminal', deadline: expiresAt }
      : { id, supervisionContract: contract.id, supervisor, completion: 'standing', leaseExpiresAt: expiresAt }, at);
    o.db.prepare('INSERT INTO group_plans (group_id, request, plan, at) VALUES (?, ?, ?, ?)').run(id, request, JSON.stringify(plan), at);
    moveGroup(o.db, id, 'active', at);
  });
  return id;
}

const PLAIN = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/;

/** A spec is checked again where it is acted on, whatever made it: the request carries it as data. */
export function checkSpec(spec: GroupSpec): void {
  const bad = (why: string): never => {
    throw new AasFailure('usage.invalid_argument', `The group to start is refused: ${why}.`, {});
  };
  if (!PLAIN.test(spec.id) || spec.id.startsWith('plan-') || spec.id.startsWith('check-')) bad('its id is not a plain name');
  if (!(['terminal', 'standing'] as string[]).includes(spec.completion)) bad('it is neither terminal nor standing');
  if (!Number.isInteger(spec.hours) || spec.hours < 1 || spec.hours > 720) bad('its hours are not 1 to 720');
  if (!/^[a-z][a-z-]{0,31}$/.test(spec.agent.name) || !/^[A-Za-z0-9][A-Za-z0-9._:/-]{0,127}$/.test(spec.agent.model)) bad('its agent is not named plainly');
  const goals = new Set(spec.goals.map((g) => g.id));
  if (goals.size === 0 || goals.size !== spec.goals.length || ![...goals].every((g) => PLAIN.test(g))) bad('its goals are not one or more plain, distinct ids');
  if (spec.planned === true ? spec.tasks.length !== 0 : spec.tasks.length === 0) bad('its tasks do not match how it is planned');
  const tasks = new Set(spec.tasks.map((t) => t.id));
  if (tasks.size !== spec.tasks.length || !spec.tasks.every((t) => PLAIN.test(t.id) && t.criteria.length > 0 && t.criteria.every((c) => goals.has(c)))) bad('its tasks are not plain, distinct, and traced to its goals');
}

/** The plan a group started from aas.yaml runs, if it was. */
export function groupPlan(db: DatabaseSync, group: string): GroupPlan | undefined {
  const row = db.prepare('SELECT plan FROM group_plans WHERE group_id = ?').get(group) as { plan: string } | undefined;
  return row === undefined ? undefined : (JSON.parse(row.plan) as GroupPlan);
}
