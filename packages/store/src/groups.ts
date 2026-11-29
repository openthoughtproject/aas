import type { DatabaseSync } from 'node:sqlite';
import type { Assessment, AttemptOutcome, Completion, EndHow, EndReason, Evidence, GroupState, Json, TaskState, Timestamp } from '@aas/core';
import { AasFailure, canonicalise, checkEnding, checkGroupMove, checkTaskMove } from '@aas/core';
import { audited } from './tx.js';

/**
 * Group, task, attempt and handoff records (catalogue §5; invariant 8). Every change checks the lifecycle
 * first and is written with its audit entry; the database refuses the same things on its own.
 */

const SAFE_ID = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;
const plainId = (id: string, what: string): void => {
  if (!SAFE_ID.test(id)) throw new AasFailure('usage.invalid_argument', `A ${what} id is plain letters, digits and . _ : -.`, {});
};

export type NewGroup = {
  readonly id: string;
  readonly supervisionContract: string;
  readonly supervisor: string;
  readonly parent?: string;
  readonly template?: { readonly lineage: string; readonly version: number };
  readonly pinned?: readonly { readonly lineage: string; readonly version: number }[];
} & ({ readonly completion: 'terminal'; readonly deadline: Timestamp } | { readonly completion: 'standing'; readonly leaseExpiresAt: Timestamp });

/** A group starts proposed, with its pins; it becomes active when its supervisor starts work. */
export function createGroup(db: DatabaseSync, g: NewGroup, at: Timestamp): void {
  plainId(g.id, 'group');
  audited(db, at, { event: 'group.created', group: g.id, contract: g.supervisionContract, completion: g.completion }, () => {
    db.prepare('INSERT INTO task_groups (id, parent, supervision_contract, supervisor, template_lineage, template_version, completion, deadline, lease_expires_at, state) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)')
      .run(g.id, g.parent ?? null, g.supervisionContract, g.supervisor, g.template?.lineage ?? null, g.template?.version ?? null, g.completion,
        g.completion === 'terminal' ? g.deadline : null, g.completion === 'standing' ? g.leaseExpiresAt : null, 'proposed');
    for (const p of g.pinned ?? []) db.prepare('INSERT INTO group_pins (group_id, lineage, version) VALUES (?, ?, ?)').run(g.id, p.lineage, p.version);
  });
}

function groupRow(db: DatabaseSync, id: string): { completion: Completion; state: GroupState } {
  const row = db.prepare('SELECT completion, state FROM task_groups WHERE id = ?').get(id) as { completion: Completion; state: GroupState } | undefined;
  if (row === undefined) throw new AasFailure('usage.invalid_argument', 'There is no such group.', { group: id });
  return row;
}

/** Moves a group along its lifecycle (not to a final state: that is `endGroup`). */
export function moveGroup(db: DatabaseSync, id: string, to: Exclude<GroupState, EndHow>, at: Timestamp): void {
  const g = groupRow(db, id);
  checkGroupMove(g.completion, g.state, to);
  audited(db, at, { event: 'group.moved', group: id, from: g.state, to }, () => {
    db.prepare('UPDATE task_groups SET state = ? WHERE id = ?').run(to, id);
  });
}

/** Ends a group, recording how and why (§13). */
export function endGroup(db: DatabaseSync, id: string, how: EndHow, reason: EndReason, at: Timestamp): void {
  const g = groupRow(db, id);
  checkGroupMove(g.completion, g.state, how);
  checkEnding(g.completion, how, reason);
  audited(db, at, { event: 'group.ended', group: id, how, reason }, () => {
    db.prepare('INSERT INTO group_endings (group_id, how, reason, at) VALUES (?, ?, ?, ?)').run(id, how, reason, at);
    db.prepare('UPDATE task_groups SET state = ? WHERE id = ?').run(how, id);
  });
}

export type NewTask = { readonly id: string; readonly group: string; readonly purpose: string; readonly criteria: readonly Json[]; readonly createdBy: string; readonly slot?: string };

export function createTask(db: DatabaseSync, t: NewTask, at: Timestamp): void {
  plainId(t.id, 'task');
  if (t.criteria.length === 0) throw new AasFailure('usage.invalid_argument', 'A task has at least one criterion.', { task: t.id });
  audited(db, at, { event: 'task.created', task: t.id, group: t.group, createdBy: t.createdBy }, () => {
    db.prepare("INSERT INTO tasks (id, group_id, slot, purpose, criteria, created_by, state) VALUES (?, ?, ?, ?, ?, ?, 'proposed')")
      .run(t.id, t.group, t.slot ?? null, t.purpose, canonicalise([...t.criteria]), t.createdBy);
  });
}

function taskState(db: DatabaseSync, id: string): TaskState {
  const row = db.prepare('SELECT state FROM tasks WHERE id = ?').get(id) as { state: TaskState } | undefined;
  if (row === undefined) throw new AasFailure('usage.invalid_argument', 'There is no such task.', { task: id });
  return row.state;
}

/** Moves a task along its lifecycle (cancelling is `cancelTask`). */
export function moveTask(db: DatabaseSync, id: string, to: Exclude<TaskState, 'cancelled'>, at: Timestamp): void {
  const from = taskState(db, id);
  checkTaskMove(from, to);
  audited(db, at, { event: 'task.moved', task: id, from, to }, () => {
    db.prepare('UPDATE tasks SET state = ? WHERE id = ?').run(to, id);
  });
}

/** Cancels a task, with who and why (§30); a cancelled task never counts towards a goal. */
export function cancelTask(db: DatabaseSync, id: string, by: string, reason: string, at: Timestamp): void {
  checkTaskMove(taskState(db, id), 'cancelled');
  audited(db, at, { event: 'task.cancelled', task: id, by, reason }, () => {
    db.prepare('INSERT INTO task_cancellations (task, by, reason, at) VALUES (?, ?, ?, ?)').run(id, by, reason, at);
    db.prepare("UPDATE tasks SET state = 'cancelled' WHERE id = ?").run(id);
  });
}

/** Opens the next attempt at a task (`<task>.<n>`); the database allows one live attempt per task. */
export function openAttempt(db: DatabaseSync, task: string, agent: string | undefined, at: Timestamp): string {
  return audited(db, at, { event: 'attempt.opened', task }, () => {
    const n = (db.prepare('SELECT COALESCE(MAX(number), 0) + 1 AS n FROM attempts WHERE task = ?').get(task) as { n: number }).n;
    const id = `${task}.${String(n)}`;
    db.prepare("INSERT INTO attempts (id, task, number, agent, state, started_at) VALUES (?, ?, ?, ?, 'live', ?)").run(id, task, n, agent ?? null, at);
    return id;
  });
}

/** Records how an attempt ended; once only. */
export function closeAttempt(db: DatabaseSync, id: string, outcome: AttemptOutcome, at: Timestamp): void {
  audited(db, at, { event: 'attempt.closed', attempt: id, outcome }, () => {
    const changed = db.prepare("UPDATE attempts SET state = 'ended', ended_at = ?, outcome = ? WHERE id = ? AND state = 'live'").run(at, outcome, id).changes;
    if (Number(changed) !== 1) throw new AasFailure('conflict.version_mismatch', 'That attempt is not live.', { attempt: id });
  });
}

export function liveAttempt(db: DatabaseSync, task: string): string | undefined {
  return (db.prepare("SELECT id FROM attempts WHERE task = ? AND state = 'live'").get(task) as { id: string } | undefined)?.id;
}

/** Passes artefacts from one attempt to another task in its group (§17); never the task or its token. */
export function recordHandoff(db: DatabaseSync, h: { id: string; group: string; from: string; toTask: string; artefacts: readonly string[] }, at: Timestamp): void {
  plainId(h.id, 'handoff');
  if (h.artefacts.length === 0) throw new AasFailure('usage.invalid_argument', 'A handoff carries at least one artefact.', {});
  audited(db, at, { event: 'handoff.recorded', handoff: h.id, from: h.from, toTask: h.toTask }, () => {
    db.prepare('INSERT INTO handoffs (id, group_id, from_attempt, to_task, artefacts, at) VALUES (?, ?, ?, ?, ?, ?)').run(h.id, h.group, h.from, h.toTask, canonicalise([...h.artefacts]), at);
  });
}

/** A group's tasks and their states, for its supervisor and for "waiting" and "needs you". */
export function groupTasks(db: DatabaseSync, group: string): { id: string; state: TaskState }[] {
  return db.prepare('SELECT id, state FROM tasks WHERE group_id = ? ORDER BY id').all(group) as { id: string; state: TaskState }[];
}

/** Records one piece of evidence about a group's work. */
export function recordEvidence(db: DatabaseSync, e: Evidence & { readonly ref: string }, at: Timestamp): void {
  audited(db, at, { event: 'evidence.recorded', evidence: e.id, group: e.group, provenance: e.provenance, kind: e.kind }, () => {
    db.prepare('INSERT INTO evidence (id, group_id, task, provenance, kind, ref, at) VALUES (?, ?, ?, ?, ?, ?, ?)').run(e.id, e.group, e.task ?? null, e.provenance, e.kind, e.ref, at);
  });
}

export function groupEvidence(db: DatabaseSync, group: string): Evidence[] {
  const rows = db.prepare('SELECT id, group_id, task, provenance, kind FROM evidence WHERE group_id = ? ORDER BY id').all(group) as { id: string; group_id: string; task: string | null; provenance: Evidence['provenance']; kind: Evidence['kind'] }[];
  return rows.map((r) => ({ id: r.id, group: r.group_id, provenance: r.provenance, kind: r.kind, ...(r.task === null ? {} : { task: r.task }) }));
}

/**
 * Records a goal's assessment; the latest per goal is the one that counts. One that says exactly what the latest
 * already says is not recorded again, so a goal assessed on every round while it waits leaves one entry, not one a
 * second.
 */
export function recordAssessment(db: DatabaseSync, a: Assessment): void {
  const corroboratedBy = canonicalise([...a.corroboratedBy]);
  const last = db.prepare('SELECT passed, corroborated_by FROM goal_assessments WHERE group_id = ? AND goal = ? ORDER BY seq DESC LIMIT 1').get(a.group, a.goal) as { passed: number; corroborated_by: string } | undefined;
  if (last !== undefined && last.passed === (a.passed ? 1 : 0) && last.corroborated_by === corroboratedBy) return;
  audited(db, a.at, { event: 'goal.assessed', group: a.group, goal: a.goal, passed: a.passed }, () => {
    db.prepare('INSERT INTO goal_assessments (group_id, goal, at, passed, corroborated_by) VALUES (?, ?, ?, ?, ?)').run(a.group, a.goal, a.at, a.passed ? 1 : 0, corroboratedBy);
  });
}

export function groupAssessments(db: DatabaseSync, group: string): Assessment[] {
  const rows = db.prepare('SELECT goal, at, passed, corroborated_by FROM goal_assessments WHERE group_id = ? ORDER BY seq').all(group) as { goal: string; at: Timestamp; passed: number; corroborated_by: string }[];
  return rows.map((r) => ({ group, goal: r.goal, at: r.at, passed: r.passed === 1, corroboratedBy: JSON.parse(r.corroborated_by) as string[] }));
}

/** The task whose live or latest attempt this is, and that task's group. */
export function attemptPlace(db: DatabaseSync, attempt: string): { task: string; group: string; number: number } | undefined {
  return db.prepare('SELECT a.task, t.group_id AS "group", a.number FROM attempts a JOIN tasks t ON t.id = a.task WHERE a.id = ?').get(attempt) as { task: string; group: string; number: number } | undefined;
}
