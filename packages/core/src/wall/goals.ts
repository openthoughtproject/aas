import type { Timestamp } from './window.js';

/**
 * Group success (catalogue "Task group", "Goal assessment", "Evidence and judgement"; §17, §30;
 * invariant 18). A terminal group succeeds only when every goal's **latest** assessment passed and is
 * corroborated by evidence from this group that the Sentinel observed or the harness recorded, and that is
 * of a kind that speaks to the goal (a test result, an artefact hash, the human's judgement). The agent's own account never corroborates; cancelled tasks never count.
 * Corroborating provenance is an allowlist: anything unknown is refused.
 */

export type Provenance = 'observed' | 'harness' | 'agent';
export type EvidenceKind = 'test_result' | 'artefact_hash' | 'gateway_log' | 'token_use' | 'harness_record' | 'human_judgement' | 'summary';
export type Evidence = { readonly id: string; readonly provenance: Provenance; readonly kind: EvidenceKind; readonly group: string; readonly task?: string };
export type Assessment = { readonly group: string; readonly goal: string; readonly at: Timestamp; readonly passed: boolean; readonly corroboratedBy: readonly string[] };
export type TaskState = 'proposed' | 'active' | 'waiting' | 'needs_you' | 'succeeded' | 'failed' | 'cancelled' | 'reaped';

const CORROBORATING: ReadonlySet<string> = new Set<Provenance>(['observed', 'harness']);
/** Only these kinds can prove a goal: a record of the attempt (its exit, its traffic) says nothing of the goal itself. */
const PROVING: ReadonlySet<string> = new Set<EvidenceKind>(['test_result', 'artefact_hash', 'human_judgement']);

export function isCorroborated(assessment: Assessment, evidence: ReadonlyMap<string, Evidence>, taskStates: ReadonlyMap<string, TaskState>): boolean {
  return assessment.corroboratedBy.some((id) => {
    const e = evidence.get(id);
    if (e?.id !== id || e.group !== assessment.group) return false;
    if (!CORROBORATING.has(e.provenance) || !PROVING.has(e.kind)) return false;
    if (e.task === undefined) return true;
    const state = taskStates.get(e.task);
    return state !== undefined && state !== 'cancelled';
  });
}

/** The most recent assessment of each goal of this group; later assessments replace earlier ones. */
export function latestAssessments(group: string, assessments: readonly Assessment[]): Map<string, Assessment> {
  const latest = new Map<string, Assessment>();
  for (const a of assessments) {
    if (a.group !== group) continue;
    const seen = latest.get(a.goal);
    if (seen === undefined || Date.parse(a.at) >= Date.parse(seen.at)) latest.set(a.goal, a);
  }
  return latest;
}

export function groupSucceeds(
  group: string,
  goals: readonly string[],
  assessments: readonly Assessment[],
  evidence: ReadonlyMap<string, Evidence>,
  taskStates: ReadonlyMap<string, TaskState>,
): boolean {
  if (goals.length === 0) return false;
  const latest = latestAssessments(group, assessments);
  return goals.every((goal) => {
    const a = latest.get(goal);
    return a !== undefined && a.passed && isCorroborated(a, evidence, taskStates);
  });
}
