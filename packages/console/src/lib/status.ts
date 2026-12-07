import type { Group } from './types';

/**
 * One model of state for the whole console: what each state is called, how it looks, and how urgent it is. A state
 * never has two names or two colours.
 */
export type Tone = 'running' | 'attention' | 'success' | 'danger' | 'neutral' | 'idle';

export type Status = { readonly key: string; readonly label: string; readonly tone: Tone };

const STATES: Record<string, Status> = {
  proposed: { key: 'proposed', label: 'Queued', tone: 'idle' },
  active: { key: 'active', label: 'Running', tone: 'running' },
  waiting: { key: 'waiting', label: 'Waiting', tone: 'attention' },
  needs_you: { key: 'needs_you', label: 'Needs you', tone: 'attention' },
  succeeded: { key: 'succeeded', label: 'Succeeded', tone: 'success' },
  failed: { key: 'failed', label: 'Failed', tone: 'danger' },
  ended: { key: 'ended', label: 'Ended', tone: 'neutral' },
  reaped: { key: 'reaped', label: 'Stopped', tone: 'neutral' },
  cancelled: { key: 'cancelled', label: 'Cancelled', tone: 'neutral' },
};

export const stateStatus = (state: string): Status => STATES[state] ?? { key: state, label: state.replace(/_/g, ' '), tone: 'neutral' };

/** A group's status: how it ended, if it did, otherwise where it is. */
export function groupStatus(g: Group): Status {
  if (g.ended !== null) return stateStatus(g.ended.how === 'succeeded' ? 'succeeded' : g.ended.how);
  return stateStatus(g.state);
}

export const isLive = (g: Group): boolean => g.ended === null && (g.state === 'active' || g.state === 'proposed' || g.state === 'waiting' || g.state === 'needs_you');

const OUTCOMES: Record<string, Status> = {
  succeeded: { key: 'succeeded', label: 'Succeeded', tone: 'success' },
  failed_retryable: { key: 'failed_retryable', label: 'Failed, retried', tone: 'danger' },
  failed_final: { key: 'failed_final', label: 'Failed', tone: 'danger' },
  guard_blocked: { key: 'guard_blocked', label: 'Blocked by a guard', tone: 'attention' },
  policy_violation: { key: 'policy_violation', label: 'Broke a policy', tone: 'danger' },
  reaped: { key: 'reaped', label: 'Stopped', tone: 'neutral' },
};

/** An attempt's outcome; the last attempt of a task that failed was not retried, whatever its own outcome allowed. */
export function outcomeStatus(outcome: string | null, last: boolean): Status {
  if (outcome === null) return { key: 'running', label: 'Running', tone: 'running' };
  if (outcome === 'failed_retryable' && last) return OUTCOMES.failed_final as Status;
  return OUTCOMES[outcome] ?? { key: outcome, label: outcome.replace(/_/g, ' '), tone: 'neutral' };
}

export const ENDINGS: Record<string, string> = {
  goals_met: 'Its goals were met',
  goals_unmet: 'Its goals were not met',
  deadline: 'Its deadline passed',
  futility: 'Its plan could not be finished',
  not_renewed: 'Its lease was not renewed',
  purpose_moot: 'Its purpose no longer applies',
  parent_ended: 'The group above it ended',
  project_cleared: 'The project was cleared',
  budget: 'Its budget was spent',
  stopped_by_human: 'You stopped it',
  rogue: 'It acted outside its contract',
  authority_violation: 'It broke its authority',
};

export const endingText = (reason: string): string => ENDINGS[reason] ?? reason.replace(/_/g, ' ');

/** What each kind of decision is, and whether it needs a passkey (authority) or only your word (the work itself). */
export type AskKind = { readonly label: string; readonly passkey: boolean; readonly consequence: string };

const ASKS: Record<string, AskKind> = {
  'grant root': { label: 'Project permissions', passkey: true, consequence: 'Gives the project the folders and network access shown, until you change them.' },
  price: { label: 'Model price', passkey: true, consequence: 'Spend on this model is counted at this price.' },
  'install library': { label: 'Install library', passkey: true, consequence: 'Installs the library and trusts its maker as shown.' },
  'exceed a budget': { label: 'Exceed budget', passkey: true, consequence: 'Lets the work spend past its budget.' },
  'passkey add': { label: 'Add passkey', passkey: true, consequence: 'Lets one more passkey decide for this machine.' },
  'passkey revoke': { label: 'Remove passkey', passkey: true, consequence: 'Stops a passkey from deciding for this machine.' },
  call: { label: 'Agent action', passkey: true, consequence: 'Lets this one action go ahead.' },
  action: { label: 'Agent action', passkey: true, consequence: 'Lets this one action go ahead.' },
  judge: { label: 'Judge a goal', passkey: false, consequence: 'Say whether the goal was met. The run finishes on your answer.' },
  renew: { label: 'Renew', passkey: true, consequence: 'Keeps the standing group running for another term.' },
  end: { label: 'End run', passkey: false, consequence: 'Ends the run.' },
  start: { label: 'Start run', passkey: false, consequence: 'Starts the run.' },
  'run plan': { label: 'Run plan', passkey: false, consequence: 'Lets the agent work through these tasks.' },
};

export const askKind = (ask: string): AskKind => ASKS[ask] ?? (ASKS.call as AskKind);

/** Whether a waiting request needs a passkey: the Sentinel says so with each one; an older one is judged by its kind. */
export const needsPasskey = (r: { readonly ask: string; readonly passkey?: boolean }): boolean => r.passkey ?? askKind(r.ask).passkey;
