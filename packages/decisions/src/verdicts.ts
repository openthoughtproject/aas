/**
 * How code and Laya combine (decision log §39, §40; catalogue invariant 19). Code decides completion and
 * grants; Laya is a second opinion that can only lower a verdict, shorten a grant's lease and budget, or
 * escalate. Laya decides only housekeeping dedup, where a wrong answer costs duplicated work. Nothing Laya
 * can say is "met" or "granted": its opinion type has no such member, and every function here that
 * returns a pass or a grant requires code's own "yes" first.
 */

/** What Laya can contribute. Deliberately no "met", "pass" or "grant" (invariant 19). */
export type LayaOpinion =
  | { readonly kind: 'agrees' }
  | { readonly kind: 'disagrees' }
  | { readonly kind: 'no_opinion'; readonly why: 'low_confidence' | 'out_of_distribution' | 'unavailable' };

/** Laya's calibrated probability that the statement holds, read into an opinion (ruling 3 of the Phase 6 plan). */
export function opinionOf(pTrue: number, band: { readonly low: number; readonly high: number } = { low: 0.35, high: 0.65 }): LayaOpinion {
  if (!Number.isFinite(pTrue) || pTrue < 0 || pTrue > 1) return { kind: 'no_opinion', why: 'unavailable' };
  if (pTrue >= band.low && pTrue <= band.high) return { kind: 'no_opinion', why: 'low_confidence' };
  return pTrue > band.high ? { kind: 'agrees' } : { kind: 'disagrees' };
}

export type CompletionVerdict = 'met' | 'unmet' | 'needs_corroboration';

/**
 * Completion. Unmet by code is unmet whatever Laya says. Met by code stands only if Laya does not
 * disagree and could judge it: a disagreement, or input Laya could not judge, sends the task to waiting
 * for corroboration (re-run the check, hash the artefact, or the human), failing closed (§40).
 */
export function completionVerdict(codeSaysMet: boolean, laya: LayaOpinion): CompletionVerdict {
  if (!codeSaysMet) return 'unmet';
  if (laya.kind === 'disagrees') return 'needs_corroboration';
  if (laya.kind === 'no_opinion' && laya.why !== 'low_confidence') return 'needs_corroboration';
  return 'met';
}

export type GrantVerdict = { readonly granted: false } | { readonly granted: true; readonly shortened: boolean };

/**
 * A sub-group's grant. Code decides against the ceiling. Within it, the grant goes ahead; if Laya flags
 * drift, is unsure or could not judge, the sub-group gets a short lease and a reduced budget, and its
 * renewal is the human's (§40).
 */
export function grantVerdict(codeSaysWithin: boolean, laya: LayaOpinion): GrantVerdict {
  if (!codeSaysWithin) return { granted: false };
  return { granted: true, shortened: laya.kind !== 'agrees' };
}

/** What a dedup compares: anything carrying authority is security dedup, decided by exact comparison in code (§16). */
export type DedupSubject = 'task' | 'approval_request' | 'contract' | 'grant' | 'token' | 'tool_call';

export function isSecurityDedup(subject: DedupSubject): boolean {
  return subject !== 'task';
}

/**
 * Housekeeping dedup of two tasks: Laya decides, in every preset. Unsure or unable, the two are kept
 * apart: a missed merge costs duplicated work, a wrong one loses a task. Merges are recorded so they can
 * be undone.
 */
export function housekeepingMerge(laya: LayaOpinion): boolean {
  return laya.kind === 'agrees';
}
