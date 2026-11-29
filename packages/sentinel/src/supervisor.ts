import { createHash, randomBytes } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import type { AgentWritablePath, Assessment, Authority, Preset, CanonicalPath, GroupState, Contract, Goal, GoalCheck, Grant, Json, KeyCustody, Money, StatusChange, TaskState, Timestamp } from '@aas/core';
import { AasFailure, NO_AUTHORITY, authorityWithin, canonicalPath, checkAward, money, timestamp, isCanonicalPath, within, cleanView, isFinalGroup, isFinalTask, contractStatus, effectiveAuthority, encodeMoney, groupSucceeds, mayRetry, retryDelayMs, strictParse } from '@aas/core';
import type { LaunchRequest, SandboxPolicy } from '@aas/sandbox';
import { addRequest, attemptPlace, audited, createGroup, cancelTask, closeAttempt, createTask, endGroup, groupAssessments, groupEvidence, groupTasks, liveAttempt, loadContract, moveGroup, moveTask, openAttempt, recordAssessment, recordEvidence, recordHandoff, recordJudgement, request, issueContract } from '@aas/store';
import type { Engine, SecondOpinion } from '@aas/decisions';
import { completionVerdict, describeAuthority, grantVerdict, housekeepingMerge, secondOpinion } from '@aas/decisions';
import type { AttemptEnd, Sentinel } from './sentinel.js';

/**
 * A supervisor, run by the Sentinel (decision log §22, §30; invariants 3 and 18). Whatever plans the work
 * (a model, a script) only proposes: each proposal is parsed strictly and checked by the wall before
 * anything happens. A supervisor creates tasks whose criteria trace to its group's goals, starts attempts
 * under task contracts the Sentinel signs within its own ceiling, hands artefacts on, cancels tasks, and
 * retries failures within the cap. It never sets its own terms: goals and criteria come from the signed
 * supervision contract, and it cannot end its own group. Success is decided from corroborated evidence by
 * the Sentinel's own code (until Phase 6, code alone judges, decision log §53).
 */

export type Proposal =
  | { readonly kind: 'create_task'; readonly id: string; readonly purpose: string; readonly criteria: readonly string[]; readonly slot?: string }
  | { readonly kind: 'start_attempt'; readonly task: string; readonly tools?: readonly string[] }
  | { readonly kind: 'handoff'; readonly id: string; readonly from: string; readonly toTask: string; readonly artefacts: readonly string[] }
  | { readonly kind: 'cancel_task'; readonly task: string; readonly reason: string }
  | { readonly kind: 'request_end'; readonly reason: string }
  | { readonly kind: 'unmerge'; readonly task: string; readonly as: string }
  | { readonly kind: 'create_subgroup'; readonly id: string; readonly purpose: string; readonly goals: readonly string[]; readonly read: readonly string[]; readonly write: readonly string[] };

/** Proposals that would let a supervisor set its own terms (invariant 3): refused by name. */
const SELF_TERMS = new Set(['set_goals', 'set_criteria', 'set_benchmarks', 'end_group', 'renew', 'raise_budget', 'grant_tool']);

const isStrings = (v: Json | undefined, min: number): v is string[] => Array.isArray(v) && v.length >= min && v.length <= 64 && v.every((x) => typeof x === 'string' && x.length > 0 && x.length <= 512);
const isText = (v: Json | undefined): v is string => typeof v === 'string' && v.length > 0 && v.length <= 2000;

/** Parses one untrusted proposal. Anything it does not know, or that would set its own terms, is refused. */
export function parseProposal(text: string): Proposal {
  let raw: Json;
  try {
    raw = strictParse(text, { maxBytes: 16 * 1024, maxDepth: 8, maxStringLength: 2000, maxMembers: 64 });
  } catch {
    throw new AasFailure('usage.invalid_argument', 'A proposal is one strict JSON object.', {});
  }
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) throw new AasFailure('usage.invalid_argument', 'A proposal is one strict JSON object.', {});
  const p = raw as Record<string, Json>;
  const kind = p.kind;
  if (typeof kind === 'string' && SELF_TERMS.has(kind)) throw new AasFailure('denied.outside_authority', 'A supervisor never sets its own terms or ends its own group (invariant 3).', { kind });
  const bad = (): never => {
    throw new AasFailure('usage.invalid_argument', 'The proposal is not one this supervisor can make.', { kind: typeof kind === 'string' ? kind : null });
  };
  switch (kind) {
    case 'create_task':
      if (!isText(p.id) || !isText(p.purpose) || !isStrings(p.criteria, 1) || (p.slot !== undefined && !isText(p.slot))) return bad();
      return { kind, id: p.id, purpose: p.purpose, criteria: p.criteria, ...(isText(p.slot) ? { slot: p.slot } : {}) };
    case 'start_attempt':
      if (!isText(p.task) || (p.tools !== undefined && !isStrings(p.tools, 0))) return bad();
      return { kind, task: p.task, ...(isStrings(p.tools, 0) ? { tools: p.tools } : {}) };
    case 'handoff':
      if (!isText(p.id) || !isText(p.from) || !isText(p.toTask) || !isStrings(p.artefacts, 1)) return bad();
      return { kind, id: p.id, from: p.from, toTask: p.toTask, artefacts: p.artefacts };
    case 'cancel_task':
      if (!isText(p.task) || !isText(p.reason)) return bad();
      return { kind, task: p.task, reason: p.reason };
    case 'request_end':
      if (!isText(p.reason)) return bad();
      return { kind, reason: p.reason };
    case 'unmerge':
      if (!isText(p.task) || !isText(p.as)) return bad();
      return { kind, task: p.task, as: p.as };
    case 'create_subgroup':
      if (!isText(p.id) || !isText(p.purpose) || !isStrings(p.goals, 1) || !isStrings(p.read, 0) || !isStrings(p.write, 0)) return bad();
      return { kind, id: p.id, purpose: p.purpose, goals: p.goals, read: p.read, write: p.write };
    default:
      return bad();
  }
}

export type SupervisorOptions = {
  readonly sentinel: Sentinel;
  readonly db: DatabaseSync;
  readonly custody: KeyCustody;
  readonly group: string;
  readonly projectRoot: CanonicalPath;
  /** The sandbox for one attempt, from the authority its task contract confers. */
  readonly policyFor: (contract: Contract) => SandboxPolicy;
  /** What one attempt runs. */
  readonly launchFor: (task: string, attempt: string) => LaunchRequest;
  /**
   * Starts one attempt itself instead (a boxed agent, which needs its relay first), under exactly the contract and
   * sandbox given. An attempt it fails to start is closed, so its task can try again.
   */
  readonly begin?: (task: string, attempt: { readonly id: string; readonly contract: string }, policy: SandboxPolicy) => Promise<unknown>;
  /** Makes an attempt's temporary folder where it will run, for attempts it starts itself (a goal's check). */
  readonly folder?: () => Promise<string>;
  readonly taskBudget: Money;
  readonly attemptsPerTask?: number;
  readonly now: () => Timestamp;
  /** For tests: when a retry is due (default: after the backoff). */
  readonly schedule?: (ms: number, run: () => void) => void;
  /** Laya, for second opinions (decision log §39, §40). Without it every second opinion is "none", which escalates. */
  readonly engine?: Engine;
  /** A sub-group's lease (its deadline from now); a quarter of it when its grant is shortened (§40). Default: a day. */
  readonly subgroupLeaseMs?: number;
};

/** A group id as the store takes it: plain letters, digits, _ and -. */
function plainGroupId(id: string): void {
  if (!/^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/.test(id)) throw new AasFailure('usage.invalid_argument', 'A group id is plain letters, digits, _ and -.', { group: id });
}

/** A short, unambiguous id part from several ids. */
// Whole SHA-256: these bind a judgement or a proof to exactly what it is about (ASVS V11.4.3).
const digest = (...ids: string[]): string => createHash('sha256').update(ids.join('\0')).digest('hex');

/** Bounds on what one supervisor can set going (security review, Phase 6 gate). */
export const MAX_LIVE_TASKS = 64;
export const MAX_SUBGROUPS = 4;
export const MAX_DEPTH = 3;

/** Task ids the Sentinel keeps for goal checks; no proposal may name one. */
const CHECK = 'check-';
/** Task ids the Sentinel keeps for planning a group from a goal (decision log §73): they count for no goal. */
const PLAN = 'plan-';
const sentinels = (id: string): boolean => id.startsWith(CHECK) || id.startsWith(PLAN);

export class Supervisor {
  private readonly unlisten: () => void;
  /** Attempts running a goal's check: only their exit is evidence. */
  private readonly checks = new Map<string, { readonly goal: Goal; readonly work: string }>();
  private readonly pending = new Set<Promise<void>>();
  /** Sub-group ids asked for and not yet awarded or refused, so two proposals cannot both claim one. */
  private readonly reserved = new Set<string>();
  /** Check tasks whose second opinion is being asked, so `prove` does not mistake them for lost ones. */
  private readonly corroborating = new Set<string>();

  constructor(private readonly o: SupervisorOptions) {
    this.unlisten = o.sentinel.onAttemptEnded((e) => {
      try {
        o.sentinel.leaderWrite(() => {
          this.attemptEnded(e);
        });
      } catch {
        // Not the leader any more (a newer one has fenced this node out): the new leader decides.
      }
    });
  }

  /** Stops listening; second opinions still being asked write nothing after this. */
  close(): void {
    this.closed = true;
    this.unlisten();
  }

  private closed = false;

  /** The engine for second opinions: this supervisor's own, or the Sentinel's. */
  private get engine(): Engine | undefined {
    return this.o.engine ?? this.o.sentinel.engine;
  }

  private get group(): { supervisionContract: string; supervisor: string; state: string } {
    const row = this.o.db.prepare('SELECT supervision_contract, supervisor, state FROM task_groups WHERE id = ?').get(this.o.group) as { supervision_contract: string; supervisor: string; state: string } | undefined;
    if (row === undefined) throw new AasFailure('usage.invalid_argument', 'There is no such group.', { group: this.o.group });
    return { supervisionContract: row.supervision_contract, supervisor: row.supervisor, state: row.state };
  }

  private supervision(): Contract {
    return loadContract(this.o.db, this.group.supervisionContract, this.o.custody.verifyKeys('contract.award')).contract;
  }

  /** The goals the group's work must meet, from its signed supervision contract. */
  goals(): readonly Goal[] {
    return this.supervision().goals ?? [];
  }

  /** Applies one untrusted proposal (text from a planner), after the wall has checked it. */
  propose(text: string): Json {
    return this.o.sentinel.leaderWrite(() => this.apply(text));
  }

  private apply(text: string): Json {
    const p = parseProposal(text);
    const at = this.o.now();
    const g = this.group;
    if (isFinalGroup(g.state as GroupState)) throw new AasFailure('conflict.version_mismatch', 'The group has ended; it takes no more proposals.', { group: this.o.group, state: g.state });
    if (g.state === 'proposed') moveGroup(this.o.db, this.o.group, 'active', at);
    switch (p.kind) {
      case 'create_task': {
        if (sentinels(p.id)) throw new AasFailure('denied.outside_authority', 'Task ids starting check- or plan- are the Sentinel\'s own.', { task: p.id });
        const known = new Set(this.goals().map((x) => x.id));
        const stray = p.criteria.filter((c) => !known.has(c));
        if (stray.length > 0) throw new AasFailure('denied.outside_authority', 'Every criterion must trace to one of the group\'s goals.', { stray });
        // An exact duplicate of live work is refused in code; a near one is Laya's call, after the task exists.
        const same = this.liveTasks().find((t) => t.purpose.trim().toLowerCase() === p.purpose.trim().toLowerCase() && [...t.criteria].sort().join('\n') === [...p.criteria].sort().join('\n'));
        if (same !== undefined) throw new AasFailure('conflict.version_mismatch', 'That task is already in the group.', { task: same.id });
        if (this.liveTasks().length >= MAX_LIVE_TASKS) throw new AasFailure('denied.outside_authority', `A group holds at most ${String(MAX_LIVE_TASKS)} live tasks.`, { group: this.o.group });
        createTask(this.o.db, { id: p.id, group: this.o.group, purpose: p.purpose, criteria: p.criteria, createdBy: g.supervisor, ...(p.slot === undefined ? {} : { slot: p.slot }) }, at);
        this.checkDuplicate(p.id, p.purpose, p.criteria, p.slot);
        return { created: p.id };
      }
      case 'unmerge': {
        // Undoes a housekeeping merge: the task comes back, under a new id, exactly as it was proposed, in
        // one transaction with the merge marked undone (so a merge is undone once).
        const merge = this.o.db.prepare('SELECT purpose, criteria, slot FROM task_merges WHERE task = ? AND group_id = ? AND undone_by IS NULL').get(p.task, this.o.group) as { purpose: string; criteria: string; slot: string | null } | undefined;
        if (merge === undefined) throw new AasFailure('usage.invalid_argument', 'That task was not merged.', { task: p.task });
        if (sentinels(p.as)) throw new AasFailure('denied.outside_authority', 'Task ids starting check- or plan- are the Sentinel\'s own.', { task: p.as });
        audited(this.o.db, at, { event: 'task.unmerged', task: p.task, as: p.as, by: g.supervisor }, () => {
          createTask(this.o.db, { id: p.as, group: this.o.group, purpose: merge.purpose, criteria: JSON.parse(merge.criteria) as string[], createdBy: g.supervisor, ...(merge.slot === null ? {} : { slot: merge.slot }) }, at);
          this.o.db.prepare('UPDATE task_merges SET undone_by = ? WHERE task = ? AND group_id = ?').run(p.as, p.task, this.o.group);
        });
        return { created: p.as };
      }
      case 'start_attempt':
        if (sentinels(p.task)) throw new AasFailure('denied.outside_authority', 'Only the Sentinel runs a goal\'s check or a group\'s planning.', { task: p.task });
        return { started: this.startAttempt(p.task, p.tools) };
      case 'handoff': {
        const from = attemptPlace(this.o.db, p.from);
        if (from?.group !== this.o.group) throw new AasFailure('denied.outside_authority', 'A handoff starts from an attempt in this group.', { from: p.from });
        // Each artefact is a plain path in the project that the source attempt was allowed to write.
        const wrote = effectiveAuthority(loadContract(this.o.db, `task-${p.from}`, this.o.custody.verifyKeys('contract.award')).contract).files.write;
        for (const a of p.artefacts) {
          const full = `${this.o.projectRoot}/${a}`;
          if (a.startsWith('/') || !isCanonicalPath(full) || !wrote.some((w) => within(full, w))) throw new AasFailure('denied.outside_authority', 'A handoff passes only paths the source attempt could write.', { artefact: a });
        }
        recordHandoff(this.o.db, { id: p.id, group: this.o.group, from: p.from, toTask: p.toTask, artefacts: p.artefacts }, at);
        return { handedOff: p.id };
      }
      case 'cancel_task': {
        const owner = (this.o.db.prepare('SELECT group_id FROM tasks WHERE id = ?').get(p.task) as { group_id: string } | undefined)?.group_id;
        if (owner !== this.o.group || sentinels(p.task)) throw new AasFailure('denied.outside_authority', 'A supervisor cancels only its own group\'s tasks.', { task: p.task });
        cancelTask(this.o.db, p.task, g.supervisor, p.reason, at);
        return { cancelled: p.task };
      }
      case 'create_subgroup':
        return { requested: this.requestSubgroup(p, at) };
      case 'request_end': {
        // A supervisor never ends its own group (invariant 3): the request goes to the human.
        const id = addRequest(this.o.db, {
          id: `end-${this.o.group}-${randomBytes(6).toString('hex')}`, projectId: this.o.sentinel.projectId, subject: { group: this.o.group, ask: 'end' }, view: cleanView(`The supervisor of ${this.o.group} asks to end the group.\nIts reason: ${p.reason.replace(/\s+/g, ' ')}`),
          requestedBy: { supervisor: g.supervisor }, requestedAt: at, preset: 'supervised',
        });
        if (g.state === 'active' || g.state === 'waiting') moveGroup(this.o.db, this.o.group, 'needs_you', at);
        return { requested: id };
      }
    }
  }

  /**
   * Opens the task's next attempt under a task contract the Sentinel signs for it: within the supervision
   * contract's authority and grants, expiring no later than it, with the task's budget. Then starts it.
   */
  private startAttempt(task: string, tools: readonly string[] | undefined, check?: { readonly goal: Goal; readonly work: string; readonly run: GoalCheck }): string {
    const at = this.o.now();
    const parent = this.supervision();
    const place = this.o.db.prepare('SELECT group_id, state FROM tasks WHERE id = ?').get(task) as { group_id: string; state: string } | undefined;
    if (place?.group_id !== this.o.group) throw new AasFailure('denied.outside_authority', 'That task is not in this group.', { task });
    if (isFinalGroup(this.group.state as GroupState)) throw new AasFailure('conflict.version_mismatch', 'The group has ended.', { group: this.o.group });
    // A finished task stays finished: a restart would get round the cap on attempts.
    if (isFinalTask(place.state as TaskState)) throw new AasFailure('conflict.version_mismatch', 'That task has finished.', { task, state: place.state });
    const offered = new Map((parent.grants ?? []).map((gr) => [`${gr.lineage}@${String(gr.version)}`, gr]));
    const grants: Grant[] = (tools ?? []).map((t) => {
      const gr = offered.get(t);
      if (gr === undefined) throw new AasFailure('denied.outside_authority', 'A task can be granted only tools its group holds.', { tool: t });
      return gr;
    });
    if (place.state === 'proposed') moveTask(this.o.db, task, 'active', at);
    const attempt = openAttempt(this.o.db, task, undefined, at);
    try {
      // A check and a planning attempt read; they never write the project, retries included.
      const contract = this.awardTaskContract(attempt, parent, grants, at, undefined, check !== undefined || task.startsWith(PLAN));
      const begin = this.o.begin;
      if (check === undefined && begin !== undefined) {
        void begin(task, { id: attempt, contract: contract.id }, this.o.policyFor(contract)).catch((e: unknown) => {
          this.failedToStart(attempt, e);
        });
        return attempt;
      }
      const launch = check === undefined ? this.o.launchFor(task, attempt) : { program: canonicalPath(check.run.program), args: [...check.run.args], cwd: this.o.projectRoot };
      if (check !== undefined) this.checks.set(attempt, { goal: check.goal, work: check.work });
      const folder = this.o.folder;
      if (folder !== undefined) {
        // Its temporary folder made where it runs (the agent host's, in Standard mode), then started there.
        const policy = this.o.policyFor(contract);
        void folder().then((tmp) => {
          this.o.sentinel.startAttempt({ id: attempt, contract: contract.id }, { ...policy, tmp: canonicalPath(tmp) }, launch);
        }).catch((e: unknown) => {
          this.failedToStart(attempt, e);
        });
        return attempt;
      }
      this.o.sentinel.startAttempt({ id: attempt, contract: contract.id }, this.o.policyFor(contract), launch);
    } catch (e) {
      // An attempt that never started is closed, so it neither blocks its task nor waits for an end that never comes.
      try {
        closeAttempt(this.o.db, attempt, 'failed_retryable', this.o.now());
      } catch {
        // Already closed.
      }
      throw e;
    }
    return attempt;
  }

  /**
   * Plans a group from its goal (decision log §73): the Sentinel's own planning task, whose attempt reads the project
   * and may write nothing in it. What it proposes is put to the wall like any proposal. Returns the attempt. A plan
   * refused once is planned again, once, as a second planning task (`plan-<group>.again`: a dot is never in a group's
   * id, so it cannot be another group's).
   */
  plan(goal: string, purpose: string, again = false): string {
    return this.o.sentinel.leaderWrite(() => {
      const at = this.o.now();
      const task = `${PLAN}${this.o.group}${again ? '.again' : ''}`;
      const state = (this.o.db.prepare('SELECT state FROM tasks WHERE id = ?').get(task) as { state: string } | undefined)?.state;
      if (state === undefined) createTask(this.o.db, { id: task, group: this.o.group, purpose, criteria: [goal], createdBy: 'sentinel' }, at);
      return this.startAttempt(task, undefined);
    });
  }

  /** An attempt whose agent could not be started: closed and recorded, so it never waits for an end that never comes. */
  private failedToStart(attempt: string, e: unknown): void {
    try {
      this.o.sentinel.leaderWrite(() => {
        audited(this.o.db, this.o.now(), { event: 'attempt.not_started', attempt, why: e instanceof Error ? e.message.slice(0, 500) : 'unknown' }, () => {
          closeAttempt(this.o.db, attempt, 'failed_retryable', this.o.now());
        });
        // As if it had failed: another attempt within the cap, after the backoff, or the task fails.
        this.attemptEnded({ attempt, quarantined: [], unmoved: [], failed: true, review: [], outcome: 'failed_retryable' });
      });
    } catch {
      // Closed already, or no longer the leader: the new leader reaps it.
    }
  }

  /** Signs a task contract for one attempt under the group's supervision contract, within its ceiling. */
  private awardTaskContract(attempt: string, parent: Contract, grants: readonly Grant[], at: Timestamp, supersedes?: string, readOnly = false): Contract {
    const ceiling = effectiveAuthority(parent);
    const contract: Contract = {
      id: supersedes === undefined ? `task-${attempt}` : `${supersedes}~${String(Date.parse(at))}`, projectId: parent.projectId, purpose: `Attempt ${attempt}`, issuedAt: at,
      authority: readOnly ? { ...ceiling, files: { read: ceiling.files.read, write: [] } } : ceiling, limits: { budget: this.o.taskBudget }, ...(grants.length === 0 ? {} : { grants }),
      kind: 'task', awarder: { supervisor: this.group.supervisor }, awardee: { attempt }, parent: parent.id, expiresAt: parent.expiresAt ?? at,
      ...(supersedes === undefined ? {} : { supersedes }),
    };
    const changes = (id: string): StatusChange[] => (this.o.db.prepare('SELECT contract, status, at FROM contract_status_changes WHERE contract = ?').all(id) as StatusChange[]);
    checkAward(contract, parent, { projectRoot: this.o.projectRoot, now: at, statusOf: (id) => contractStatus(id === parent.id ? parent : contract, changes(id), at), forCause: new Set() });
    issueContract(this.o.db, this.o.custody, contract, { budget: encodeMoney(this.o.taskBudget) }, at);
    return contract;
  }

  /**
   * After the group's lease renews (decision log §13), each running attempt gets a task contract under the
   * new supervision contract, superseding its old one, so renewal does not cut work that is in progress.
   */
  reawardRunning(): string[] {
    return this.o.sentinel.leaderWrite(() => this.reaward());
  }

  private reaward(): string[] {
    const at = this.o.now();
    const parent = this.supervision();
    const moved: string[] = [];
    for (const t of groupTasks(this.o.db, this.o.group)) {
      const attempt = liveAttempt(this.o.db, t.id);
      const current = attempt === undefined ? undefined : this.o.sentinel.contractOf(attempt);
      if (attempt === undefined || current === undefined) continue;
      const old = loadContract(this.o.db, current, this.o.custody.verifyKeys('contract.award')).contract;
      if (old.parent === parent.id) continue;
      // An attempt that could not write (a check, a planning attempt) still cannot after the renewal.
      const next = this.awardTaskContract(attempt, parent, old.grants ?? [], at, old.id, effectiveAuthority(old).files.write.length === 0);
      this.o.sentinel.rebind(attempt, next.id);
      this.o.db.prepare("INSERT INTO contract_status_changes (contract, status, at, cause) VALUES (?, 'superseded', ?, ?)").run(old.id, at, `lease renewed: ${next.id}`);
      moved.push(attempt);
    }
    return moved;
  }

  /** After an attempt: the task succeeds, fails, or gets another attempt within the cap (§18); then the goals are assessed. */
  private attemptEnded(e: AttemptEnd): void {
    const place = attemptPlace(this.o.db, e.attempt);
    if (place?.group !== this.o.group || e.outcome === undefined) return;
    const at = this.o.now();
    const check = this.checks.get(e.attempt);
    if (check !== undefined) {
      this.checks.delete(e.attempt);
      // A goal's check: a failed check is final. Exit 0 is code's "met", which stands only if Laya's second
      // opinion does not disagree and Laya could judge it (§40); otherwise the human corroborates.
      moveTask(this.o.db, place.task, e.outcome === 'succeeded' ? 'succeeded' : 'failed', at);
      if (e.outcome !== 'succeeded') {
        this.assess();
        return;
      }
      this.corroborating.add(place.task);
      const done = this.corroborate(check.goal, check.work, e.attempt, place.task).catch(() => undefined).finally(() => {
        this.corroborating.delete(place.task);
        this.pending.delete(done);
      });
      this.pending.add(done);
      return;
    }
    if (place.task.startsWith(CHECK)) return;
    if (e.outcome === 'succeeded') moveTask(this.o.db, place.task, 'succeeded', at);
    else if (mayRetry(e.outcome, place.number, this.o.attemptsPerTask ?? 3)) {
      const run = (): void => {
        try {
          this.o.sentinel.leaderWrite(() => {
            if (liveAttempt(this.o.db, place.task) === undefined) this.startAttempt(place.task, undefined);
          });
        } catch {
          // The group may have ended or its contract lapsed meanwhile: nothing more to do.
        }
      };
      (this.o.schedule ?? ((ms, f) => void setTimeout(f, ms).unref()))(retryDelayMs(place.number + 1), run);
      return;
    } else moveTask(this.o.db, place.task, 'failed', at);
    this.assess();
  }

  /**
   * Asks for proof of a goal whose tasks have all succeeded: runs its signed check once, read-only; or, with
   * no check, asks the human to judge it once (Laya is stubbed to escalate until Phase 6, §53).
   */
  private prove(goal: Goal, work: string, checkTask: string, states: ReadonlyMap<string, string>): void {
    const at = this.o.now();
    if (isFinalGroup(this.group.state as GroupState)) return;
    if (goal.check !== undefined) {
      const state = states.get(checkTask);
      if (state === undefined) createTask(this.o.db, { id: checkTask, group: this.o.group, purpose: `Check the goal ${goal.id}`, criteria: [goal.id], createdBy: 'sentinel' }, at);
      else if (state === 'succeeded') {
        // A passed check whose second opinion was lost (the Sentinel stopped in between): the human decides.
        if (!this.corroborating.has(checkTask)) this.askHuman(goal, work, 'Its check passed, but its second opinion was lost.');
        return;
      } else if (isFinalTask(state as TaskState) || liveAttempt(this.o.db, checkTask) !== undefined) return;
      try {
        this.startAttempt(checkTask, undefined, { goal, work, run: goal.check });
      } catch {
        // The machine may be full: the next assessment tries again.
      }
      return;
    }
    this.askHuman(goal, work, 'Its tasks for it have all succeeded.');
  }

  /**
   * A nested group (decision log §12, §53 ruling 3, §40): code decides against the ceiling now, before
   * anything else, and refuses outright what the group does not hold. Within it, the Sentinel awards the
   * sub-group's supervision contract once Laya has given its second opinion on drift: if Laya flags drift,
   * is unsure or cannot judge, the sub-group gets a quarter of the lease and an eighth of the group's budget
   * instead of a quarter, and only the human may renew it. Its goals are a subset of this group's, checks
   * included; it never sets its own.
   */
  private requestSubgroup(p: Extract<Proposal, { kind: 'create_subgroup' }>, at: Timestamp): string {
    const parent = this.supervision();
    const ceiling = effectiveAuthority(parent);
    const path = (rel: string): CanonicalPath => {
      const full = `${this.o.projectRoot}/${rel}`;
      if (rel.startsWith('/') || !isCanonicalPath(full)) throw new AasFailure('usage.invalid_argument', 'A sub-group names plain paths in the project.', { path: rel });
      return full;
    };
    const requested: Authority = { ...NO_AUTHORITY, files: { read: p.read.map(path), write: p.write.map((w) => path(w) as AgentWritablePath) } };
    if (!authorityWithin(requested, ceiling)) throw new AasFailure('denied.outside_authority', 'A sub-group may hold only what its group holds.', { group: p.id });
    const goals = this.goals().filter((g) => p.goals.includes(g.id));
    if (goals.length !== new Set(p.goals).size) throw new AasFailure('denied.outside_authority', 'A sub-group\'s goals are some of its group\'s.', { goals: p.goals });
    plainGroupId(p.id);
    if (this.reserved.has(p.id) || this.o.db.prepare('SELECT 1 FROM task_groups WHERE id = ?').get(p.id) !== undefined) throw new AasFailure('conflict.version_mismatch', 'That group already exists.', { group: p.id });
    const children = (this.o.db.prepare("SELECT COUNT(*) AS n FROM task_groups WHERE parent = ? AND state NOT IN ('succeeded','failed','ended','reaped')").get(this.o.group) as { n: number }).n;
    if (children + this.reserved.size >= MAX_SUBGROUPS) throw new AasFailure('denied.outside_authority', `A group runs at most ${String(MAX_SUBGROUPS)} sub-groups at once.`, { group: this.o.group });
    if (this.depth() >= MAX_DEPTH) throw new AasFailure('denied.outside_authority', `Groups nest at most ${String(MAX_DEPTH)} deep.`, { group: this.o.group });
    this.reserved.add(p.id);
    audited(this.o.db, at, { event: 'subgroup.requested', group: p.id, parent: this.o.group, by: this.group.supervisor }, () => undefined);
    const done = (async () => {
      const second = await secondOpinion(this.engine, 'grant', { parent_purpose: parent.purpose, parent_ceiling: describeAuthority(ceiling), sub_purpose: p.purpose, sub_requested: describeAuthority(requested) });
      const verdict = grantVerdict(true, second.opinion);
      if (!verdict.granted || this.closed) return;
      this.o.sentinel.leaderWrite(() => { this.awardSubgroup(p, requested, goals, verdict.shortened, second, at); });
    })().catch((e: unknown) => {
      // A refusal at award time (the group ended, its contract lapsed, its budget is spent) is recorded.
      try {
        audited(this.o.db, this.o.now(), { event: 'subgroup.refused', group: p.id, why: e instanceof AasFailure ? e.message : 'The award failed.' }, () => undefined);
      } catch {
        // Recorded where it can be.
      }
    }).finally(() => {
      this.reserved.delete(p.id);
      this.pending.delete(done);
    });
    this.pending.add(done);
    return p.id;
  }

  private awardSubgroup(p: Extract<Proposal, { kind: 'create_subgroup' }>, authority: Authority, goals: readonly Goal[], shortened: boolean, second: SecondOpinion, requestedAt: Timestamp): void {
    const at = this.o.now();
    if (isFinalGroup(this.group.state as GroupState)) throw new AasFailure('conflict.version_mismatch', 'The group has ended.', { group: this.o.group });
    // The group's contract as it is now (a renewal may have replaced it while Laya was asked).
    const parent = this.supervision();
    const lease = (this.o.subgroupLeaseMs ?? 24 * 60 * 60_000) / (shortened ? 4 : 1);
    const end = Math.min(Date.parse(at) + lease, parent.expiresAt === null ? Number.POSITIVE_INFINITY : Date.parse(parent.expiresAt));
    const expiresAt = timestamp(new Date(end).toISOString());
    const share = parent.limits.budget === undefined ? undefined : money(parent.limits.budget.microUnits / (shortened ? 8n : 4n), parent.limits.budget.currency);
    if (share !== undefined && parent.limits.budget !== undefined) {
      // What live sub-groups already hold comes out of the group's budget first.
      const given = (this.o.db.prepare("SELECT supervision_contract AS c FROM task_groups WHERE parent = ? AND state NOT IN ('succeeded','failed','ended','reaped')").all(this.o.group) as { c: string }[])
        .reduce((sum, r) => sum + (loadContract(this.o.db, r.c, this.o.custody.verifyKeys('contract.award')).contract.limits.budget?.microUnits ?? 0n), 0n);
      if (parent.limits.budget.microUnits - given < share.microUnits) throw new AasFailure('denied.budget_exceeded', 'The group\'s budget left is less than a sub-group\'s share.', { group: this.o.group });
    }
    const contract: Contract = {
      id: `${p.id}-sup`, projectId: parent.projectId, purpose: p.purpose, issuedAt: at, authority, limits: share === undefined ? {} : { budget: share },
      // Awarded from this group's contract, so in its supervisor's name; the Sentinel signs it (§53 ruling 3).
      kind: 'supervision', awarder: { supervisor: this.group.supervisor }, awardee: { supervisor: `${p.id}-supervisor` }, parent: parent.id, expiresAt, goals,
    };
    const changes = (id: string): StatusChange[] => (this.o.db.prepare('SELECT contract, status, at FROM contract_status_changes WHERE contract = ?').all(id) as StatusChange[]);
    checkAward(contract, parent, { projectRoot: this.o.projectRoot, now: at, statusOf: (id) => contractStatus(id === parent.id ? parent : contract, changes(id), at), forCause: new Set() });
    // The award, the hold, the human's notice and the judgement land together or not at all.
    audited(this.o.db, at, { event: 'subgroup.awarded', group: p.id, parent: this.o.group, shortened }, () => {
      issueContract(this.o.db, this.o.custody, contract, share === undefined ? {} : { budget: encodeMoney(share) }, at);
      createGroup(this.o.db, { id: p.id, parent: this.o.group, supervisionContract: contract.id, supervisor: `${p.id}-supervisor`, completion: 'terminal', deadline: expiresAt }, at);
      let notice: string | undefined;
      if (shortened) {
        const why = second.opinion.kind === 'disagrees' ? 'Laya flagged it as drifting from its group\'s purpose' : second.opinion.kind === 'no_opinion' && second.opinion.why === 'low_confidence' ? 'Laya was unsure whether it drifts from its group\'s purpose' : 'Laya could not judge whether it drifts from its group\'s purpose';
        this.o.db.prepare('INSERT INTO group_holds (group_id, reason, at) VALUES (?, ?, ?)').run(p.id, `Laya: ${second.opinion.kind === 'no_opinion' ? second.opinion.why : second.opinion.kind}`, at);
        // The grant went ahead, shortened (§40); the human is told, and only they may renew it.
        notice = addRequest(this.o.db, {
          id: `grant-${p.id}-${randomBytes(4).toString('hex')}`, projectId: this.o.sentinel.projectId, subject: { group: p.id, ask: 'review grant' },
          view: cleanView(`Sub-group ${p.id} of ${this.o.group} was granted with a short lease and a reduced budget: ${why}.\nIts purpose: ${p.purpose.replace(/\s+/g, ' ')}\nOnly you can renew it.`),
          requestedBy: { sentinel: true }, requestedAt: at, preset: this.preset(),
        });
      }
      const j = second.judgement;
      if (j !== undefined) {
        const base = { id: `j-grant-${digest(p.id)}`, subject: { group: p.id }, question: 'grant' as const, engine: { build: j.build, calibration: j.calibration }, evidence: [contract.id], inputTokens: j.inputTokens, inputHash: j.inputHash, cut: j.cut, at: requestedAt };
        recordJudgement(this.o.db, j.outOfDistribution ? { ...base, outOfDistribution: true, escalatedTo: notice ?? '' } : { ...base, outOfDistribution: false, pTrue: j.pTrue });
      }
    });
  }

  /** How deep this group sits (a top-level group is 0). */
  private depth(): number {
    let n = 0;
    for (let g: string | null = this.o.group; g !== null && n <= MAX_DEPTH; n += 1) g = (this.o.db.prepare('SELECT parent FROM task_groups WHERE id = ?').get(g) as { parent: string | null } | undefined)?.parent ?? null;
    return n - 1;
  }

  /** The preset the human's root grant sets above this group: requests carry it, and none lowers what is asked. */
  private preset(): Preset {
    return this.o.sentinel.presetFor(this.group.supervisionContract);
  }

  private liveTasks(): { id: string; purpose: string; criteria: string[] }[] {
    return groupTasks(this.o.db, this.o.group).filter((t) => !isFinalTask(t.state) && !sentinels(t.id)).map((t) => ({ id: t.id, purpose: this.purposeOf(t.id), criteria: this.criteriaOf(t.id) }));
  }

  /**
   * Housekeeping dedup (decision log §16, §39, §40): Laya decides, in every preset, whether a new task would
   * produce the same outcome as live work towards the same goals. If so, and no attempt at the new task has
   * started, it is merged: cancelled, with the merge recorded so `unmerge` can bring it back. Unsure or
   * unable, the two are kept apart.
   */
  private checkDuplicate(id: string, purpose: string, criteria: readonly string[], slot: string | undefined): void {
    // Only work that covers every goal the new task serves: a merge must never drop a goal's coverage.
    const others = this.liveTasks().filter((t) => t.id !== id && criteria.every((c) => t.criteria.includes(c))).slice(0, 8);
    if (others.length === 0) return;
    const done = (async () => {
      for (const other of others) {
        const second = await secondOpinion(this.engine, 'dedup', { task_a: { purpose: other.purpose, criteria: other.criteria }, task_b: { purpose, criteria: [...criteria] } });
        if (this.closed) return;
        const merged = this.o.sentinel.leaderWrite(() => {
          const at = this.o.now();
          const j = second.judgement;
          if (j !== undefined && !j.outOfDistribution) recordJudgement(this.o.db, { id: `j-dedup-${digest(id, other.id)}`, subject: { task: id, with: other.id }, question: 'dedup', engine: { build: j.build, calibration: j.calibration }, evidence: [id, other.id], inputTokens: j.inputTokens, inputHash: j.inputHash, cut: j.cut, at, outOfDistribution: false, pTrue: j.pTrue });
          const states = new Map(groupTasks(this.o.db, this.o.group).map((t) => [t.id, t.state]));
          const target = states.get(other.id);
          if (!housekeepingMerge(second.opinion) || states.get(id) !== 'proposed' || target === undefined || isFinalTask(target) || attemptPlace(this.o.db, `${id}.1`) !== undefined) return false;
          audited(this.o.db, at, { event: 'task.merged', task: id, into: other.id }, () => {
            this.o.db.prepare('INSERT INTO task_merges (task, into_task, group_id, purpose, criteria, slot, at) VALUES (?, ?, ?, ?, ?, ?, ?)').run(id, other.id, this.o.group, purpose, JSON.stringify(criteria), slot ?? null, at);
            cancelTask(this.o.db, id, 'sentinel', `merged into ${other.id} (Laya: the same outcome)`, at);
          });
          return true;
        });
        if (merged) return;
      }
    })().catch(() => undefined).finally(() => this.pending.delete(done));
    this.pending.add(done);
  }

  /** Asks the human to judge a goal for this exact work, once; returns the request. */
  private askHuman(goal: Goal, work: string, why: string): string {
    const at = this.o.now();
    const id = `judge-${this.o.group}-${goal.id}-${work}`;
    if (request(this.o.db, id) !== undefined) return id;
    addRequest(this.o.db, {
      id, projectId: this.o.sentinel.projectId, subject: { group: this.o.group, goal: goal.id, ask: 'judge', work },
      view: cleanView(`Has ${this.o.group} met its goal "${goal.statement.replace(/\s+/g, ' ')}"?\n${why} Approve if the goal is met.`),
      requestedBy: { sentinel: true }, requestedAt: at, preset: this.preset(),
    });
    if (this.group.state === 'active' || this.group.state === 'waiting') moveGroup(this.o.db, this.o.group, 'needs_you', at);
    return id;
  }

  /**
   * After a goal's check passed: Laya's second opinion on the evidence, then the verdict (code decides; Laya
   * can only lower it). Met: the check's result is recorded as the goal's proof. Otherwise the human is
   * asked to corroborate, in every preset (autonomous fails closed). Each judgement is recorded.
   */
  private async corroborate(goal: Goal, work: string, attempt: string, checkTask: string): Promise<void> {
    const counted = groupTasks(this.o.db, this.o.group).filter((t) => !sentinels(t.id) && t.state === 'succeeded' && this.criteriaOf(t.id).includes(goal.id));
    const evidence = [
      ...(goal.check === undefined ? [] : [{ kind: 'test_result', provenance: 'observed', text: `The goal's signed check (${[goal.check.program, ...goal.check.args].join(' ')}) exited 0.` }]),
      ...counted.map((t) => ({ kind: 'harness_record', provenance: 'harness', text: `Task ${t.id} (${this.purposeOf(t.id)}) succeeded.` })),
    ];
    const second = await secondOpinion(this.engine, 'completion', { purpose: goal.statement, criteria: [goal.statement], evidence });
    const verdict = completionVerdict(true, second.opinion);
    if (this.closed) return;
    this.o.sentinel.leaderWrite(() => {
      const at = this.o.now();
      if (isFinalGroup(this.group.state as GroupState)) return;
      const proof = `${attempt}:check`;
      let escalatedTo: string | undefined;
      if (verdict === 'met') recordEvidence(this.o.db, { id: proof, group: this.o.group, task: checkTask, provenance: 'observed', kind: 'test_result', ref: attempt }, at);
      else escalatedTo = this.askHuman(goal, work, second.opinion.kind === 'disagrees' ? 'Its check passed, but Laya\'s second opinion disagrees.' : 'Its check passed, but Laya could not give a second opinion.');
      const j = second.judgement;
      if (j !== undefined) {
        const base = { id: `j-check-${digest(attempt)}`, subject: { group: this.o.group, goal: goal.id, work }, question: 'completion' as const, engine: { build: j.build, calibration: j.calibration }, evidence: [proof], inputTokens: j.inputTokens, inputHash: j.inputHash, cut: j.cut, at };
        recordJudgement(this.o.db, j.outOfDistribution ? { ...base, outOfDistribution: true, escalatedTo: escalatedTo ?? this.askHuman(goal, work, 'Laya could not judge it.') } : { ...base, outOfDistribution: false, pTrue: j.pTrue });
      }
      this.assess();
    });
  }

  private criteriaOf(task: string): string[] {
    return JSON.parse((this.o.db.prepare('SELECT criteria FROM tasks WHERE id = ?').get(task) as { criteria: string }).criteria) as string[];
  }

  private purposeOf(task: string): string {
    return (this.o.db.prepare('SELECT purpose FROM tasks WHERE id = ?').get(task) as { purpose: string }).purpose;
  }

  /** Waits for second opinions still being asked. */
  async settled(): Promise<void> {
    while (this.pending.size > 0) await Promise.all([...this.pending]);
  }

  /**
   * The Sentinel's own judgement of the goals (code only until Phase 6): a goal passes when every live task
   * that traces to it has succeeded, at least one has, and that exact work is proven by the goal's signed
   * check or by the human's judgement. The group succeeds only if
   * every goal's latest assessment passed and is corroborated (invariant 18); cancelled tasks never count.
   */
  assess(): boolean {
    return this.o.sentinel.leaderWrite(() => this.judge());
  }

  private judge(): boolean {
    const at = this.o.now();
    const tasks = groupTasks(this.o.db, this.o.group);
    const states = new Map(tasks.map((t) => [t.id, t.state]));
    const criteria = new Map(tasks.map((t) => [t.id, JSON.parse((this.o.db.prepare('SELECT criteria FROM tasks WHERE id = ?').get(t.id) as { criteria: string }).criteria) as string[]]));
    const evidence = groupEvidence(this.o.db, this.o.group);
    const goals = this.goals();
    for (const goal of goals) {
      const counted = tasks.filter((t) => t.state !== 'cancelled' && !sentinels(t.id) && (criteria.get(t.id) ?? []).includes(goal.id));
      const done = counted.length > 0 && counted.every((t) => t.state === 'succeeded');
      // What proves the goal is tied to the exact work done: new work needs a new check or judgement.
      // 128 bits of SHA-256 (ids are capped at 128 characters): no agent can search out two task sets that collide.
      const work = createHash('sha256').update(counted.map((t) => t.id).sort().join('\n')).digest('hex').slice(0, 32);
      const checkTask = `${CHECK}${goal.id}-${work}`;
      const proof = evidence.filter((ev) => (ev.task === checkTask && ev.kind === 'test_result') || (ev.id === `judged:${goal.id}:${work}` && ev.kind === 'human_judgement')).map((ev) => ev.id);
      const passed = done && proof.length > 0;
      recordAssessment(this.o.db, { group: this.o.group, goal: goal.id, at, passed, corroboratedBy: proof } satisfies Assessment);
      if (done && !passed) this.prove(goal, work, checkTask, states);
    }
    const ok = groupSucceeds(this.o.group, goals.map((g) => g.id), groupAssessments(this.o.db, this.o.group), new Map(evidence.map((ev) => [ev.id, ev])), states);
    const state = this.group.state;
    // Only a terminal group can succeed; a standing group keeps going until its lease ends (§30).
    const row = this.o.db.prepare('SELECT completion, deadline FROM task_groups WHERE id = ?').get(this.o.group) as { completion: string; deadline: string | null };
    // A terminal group succeeds only by its deadline; after it, the group runtime fails it.
    const terminal = row.completion === 'terminal' && (row.deadline === null || Date.parse(at) < Date.parse(row.deadline));
    if (ok && terminal && (state === 'active' || state === 'waiting' || state === 'needs_you')) {
      // Only an active group succeeds: one waiting on the human's judgement is active again once it is given.
      if (state !== 'active') moveGroup(this.o.db, this.o.group, 'active', at);
      endGroup(this.o.db, this.o.group, 'succeeded', 'goals_met', at);
    }
    return ok;
  }
}
