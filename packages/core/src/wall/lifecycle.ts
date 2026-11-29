import { AasFailure } from '../failure.js';
import type { TaskState } from './goals.js';

/**
 * Lifecycles of groups, tasks and attempts (catalogue "Task group", "Task", "Attempt"; decision log §13,
 * §17, §18, §30). Which state may follow which, how a group ends and why, and when a failed attempt may
 * be retried. The database refuses the same things; these functions say so first, with a reason.
 */

export type GroupState = 'proposed' | 'active' | 'waiting' | 'needs_you' | 'succeeded' | 'failed' | 'ended' | 'reaped';
export type Completion = 'terminal' | 'standing';
export type EndHow = 'succeeded' | 'failed' | 'ended' | 'reaped';
export type EndReason =
  | 'goals_met' | 'goals_unmet' | 'deadline' | 'not_renewed' | 'purpose_moot' | 'parent_ended'
  | 'project_cleared' | 'futility' | 'rogue' | 'budget' | 'authority_violation' | 'stopped_by_human';
export type AttemptOutcome = 'succeeded' | 'failed_retryable' | 'failed_final' | 'guard_blocked' | 'policy_violation' | 'reaped';

const FINAL_GROUP: readonly GroupState[] = ['succeeded', 'failed', 'ended', 'reaped'];
const FINAL_TASK: readonly TaskState[] = ['succeeded', 'failed', 'cancelled', 'reaped'];

const GROUP_MOVES: Readonly<Record<GroupState, readonly GroupState[]>> = {
  proposed: ['active', 'ended', 'reaped'],
  active: ['waiting', 'needs_you', 'succeeded', 'failed', 'ended', 'reaped'],
  waiting: ['active', 'needs_you', 'failed', 'ended', 'reaped'],
  needs_you: ['active', 'waiting', 'failed', 'ended', 'reaped'],
  succeeded: [],
  failed: [],
  ended: [],
  reaped: [],
};

const TASK_MOVES: Readonly<Record<TaskState, readonly TaskState[]>> = {
  proposed: ['active', 'cancelled', 'reaped'],
  active: ['waiting', 'needs_you', 'succeeded', 'failed', 'cancelled', 'reaped'],
  waiting: ['active', 'needs_you', 'failed', 'cancelled', 'reaped'],
  needs_you: ['active', 'waiting', 'failed', 'cancelled', 'reaped'],
  succeeded: [],
  failed: [],
  cancelled: [],
  reaped: [],
};

/** The reasons each way of ending allows: only met goals succeed; reaping is for what must stop at once. */
const REASONS: Readonly<Record<EndHow, readonly EndReason[]>> = {
  succeeded: ['goals_met'],
  failed: ['goals_unmet', 'deadline', 'futility'],
  ended: ['not_renewed', 'purpose_moot', 'parent_ended', 'project_cleared', 'budget', 'stopped_by_human'],
  reaped: ['rogue', 'authority_violation', 'stopped_by_human', 'parent_ended', 'project_cleared'],
};

const refuse = (why: string, details: Record<string, string>): never => {
  throw new AasFailure('conflict.version_mismatch', why, details);
};

export const isFinalGroup = (s: GroupState): boolean => FINAL_GROUP.includes(s);
export const isFinalTask = (s: TaskState): boolean => FINAL_TASK.includes(s);

/** A group may move only along its lifecycle; a standing group can never succeed or fail (§30). */
export function checkGroupMove(completion: Completion, from: GroupState, to: GroupState): void {
  if (!GROUP_MOVES[from].includes(to)) refuse(`A group cannot go from ${from} to ${to}.`, { from, to });
  if (completion === 'standing' && (to === 'succeeded' || to === 'failed')) refuse('A standing group never succeeds or fails; it ends.', { to });
}

export function checkTaskMove(from: TaskState, to: TaskState): void {
  if (!TASK_MOVES[from].includes(to)) refuse(`A task cannot go from ${from} to ${to}.`, { from, to });
}

/** How a group may end, and why. */
export function checkEnding(completion: Completion, how: EndHow, reason: EndReason): void {
  if (!REASONS[how].includes(reason)) refuse(`A group does not end as ${how} for ${reason}.`, { how, reason });
  if (completion === 'standing' && (how === 'succeeded' || how === 'failed')) refuse('A standing group never succeeds or fails; it ends.', { how });
}

/**
 * Whether a task gets another attempt (§18): only a retryable failure, and only below the cap. Guard
 * blocks, policy violations and reaped attempts never retry automatically.
 */
export function mayRetry(outcome: AttemptOutcome, attemptsSoFar: number, attemptsPerTask: number): boolean {
  return outcome === 'failed_retryable' && attemptsSoFar < attemptsPerTask;
}

/** The backoff before attempt `n` (2, 3, ...): doubling from `baseMs`, capped at ten minutes. */
export function retryDelayMs(n: number, baseMs = 5000): number {
  return Math.min(baseMs * 2 ** Math.max(0, n - 2), 10 * 60_000);
}

/**
 * What a group needs from the human, from its tasks (§30): any live task that needs you makes the group
 * need you; a group whose every live task is waiting is waiting; otherwise it is active.
 */
export function groupAttention(taskStates: readonly TaskState[]): 'active' | 'waiting' | 'needs_you' {
  const live = taskStates.filter((s) => !isFinalTask(s));
  if (live.includes('needs_you')) return 'needs_you';
  if (live.length > 0 && live.every((s) => s === 'waiting')) return 'waiting';
  return 'active';
}
