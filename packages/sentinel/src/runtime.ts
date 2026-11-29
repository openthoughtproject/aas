import type { DatabaseSync } from 'node:sqlite';
import type { CanonicalPath, KeyCustody, Timestamp } from '@aas/core';
import { approvedToAct, audited, closeAttempt, endGroup, groupTasks, liveAttempt, moveGroup, moveTask, recordEvidence, groupDecisions } from '@aas/store';
import type { Leases } from './leases.js';
import type { Sentinel } from './sentinel.js';
import type { Supervisor } from './supervisor.js';
import type { GroupSpec } from './groups.js';
import { startGroup } from './groups.js';

/**
 * Runs groups for the Sentinel (decision log §13, §30, §53), on the leader only, each round: leases renew
 * or lapse; a renewal moves running work to the new lease; the human's decisions on renewing or ending a
 * group, or on whether it met a goal, take effect; and an ended group's work winds down (`windDownMs`) while a reaped group's stops at
 * once.
 */
export type RuntimeOptions = {
  readonly sentinel: Sentinel;
  readonly db: DatabaseSync;
  readonly leases: Leases;
  readonly supervisorOf: (group: string) => Supervisor | undefined;
  readonly now: () => Timestamp;
  readonly windDownMs?: number;
  /** The project's folder: a group started from aas.yaml is awarded within it. */
  readonly projectRoot?: CanonicalPath;
  readonly custody?: KeyCustody;
  /** Told of each group started, once its contract is awarded. */
  readonly started?: (group: string) => void;
};

export class GroupRuntime {
  private readonly unlisten: () => void;

  constructor(private readonly o: RuntimeOptions) {
    this.unlisten = o.sentinel.onLeaderTick(() => {
      this.tick();
    });
  }

  close(): void {
    this.unlisten();
  }

  /** One round. Each step is separate, so one group's trouble does not hold the others. */
  tick(): void {
    const { renewed } = this.o.leases.tick();
    for (const g of renewed) this.o.supervisorOf(g)?.reawardRunning();
    this.deadlines();
    this.decide();
    this.windDown();
  }

  /** The human's decisions on requests to renew or end a group, or to judge a goal, each acted on once. */
  private decide(): void {
    for (const r of groupDecisions(this.o.db)) {
      const at = this.o.now();
      // A start approved together with the project's grant or a model's price (decision log §84) waits until those are
      // in force: they are acted on in the same round of the leader, and the start is taken up on the next.
      if (r.ask === 'start' && r.decided === 'approve' && (approvedToAct(this.o.db, 'grant root').length > 0 || approvedToAct(this.o.db, 'price').length > 0)) continue;
      audited(this.o.db, at, { event: 'request.handled', request: r.id, decision: r.decided }, () => {
        this.o.db.prepare('INSERT INTO handled_requests (request, at) VALUES (?, ?)').run(r.id, at);
      });
      if (r.ask === 'start') {
        // Only a start the human asked for (aas start) is acted on, never one anything else put in the feed.
        if (r.decided === 'approve') this.start(r.id, r.spec, r.byHuman);
        continue;
      }
      if (this.final(r.group)) continue;
      if (r.decided === 'approve') {
        if (r.ask === 'renew') {
          // Tools you approved for the group, each pinned by its content hash when you were asked. A renewal the root
          // grant no longer allows is recorded, and the group stays as it was.
          try {
            this.o.leases.renew(r.group, 'human', r.grants);
            this.o.supervisorOf(r.group)?.reawardRunning();
          } catch (e) {
            audited(this.o.db, at, { event: 'group.renewal_refused', group: r.group, request: r.id, why: (e as Error).message }, () => undefined);
          }
        } else if (r.ask === 'end') {
          endGroup(this.o.db, r.group, 'ended', 'stopped_by_human', at);
        } else {
          recordEvidence(this.o.db, { id: `judged:${r.goal}:${r.work}`, group: r.group, provenance: 'observed', kind: 'human_judgement', ref: r.id }, at);
          this.o.supervisorOf(r.group)?.assess();
        }
      }
      if (!this.final(r.group) && this.state(r.group) === 'needs_you') moveGroup(this.o.db, r.group, 'active', this.o.now());
    }
  }

  /**
   * A group from aas.yaml you approved starting (decision log §73): its contract is awarded as the root grant allows
   * now. One the root grant no longer allows, or one already running, is recorded and not started.
   */
  private start(request: string, spec: Record<string, unknown> | null, byHuman: boolean): void {
    const at = this.o.now();
    try {
      if (!byHuman || spec === null) throw new Error('Only a start you asked for, with aas start, is acted on.');
      if (this.o.projectRoot === undefined || this.o.custody === undefined) throw new Error('This Sentinel cannot start groups.');
      const group = startGroup({ db: this.o.db, custody: this.o.custody, projectRoot: this.o.projectRoot, now: this.o.now }, spec as unknown as GroupSpec, request);
      this.o.started?.(group);
    } catch (e) {
      audited(this.o.db, at, { event: 'group.start_refused', request, why: (e as Error).message }, () => undefined);
    }
  }

  /** A terminal group still going at its deadline has failed (§30); its work then winds down. */
  private deadlines(): void {
    const at = this.o.now();
    const due = this.o.db.prepare("SELECT id FROM task_groups WHERE completion = 'terminal' AND state NOT IN ('succeeded','failed','ended','reaped') AND deadline <= ? ORDER BY id").all(at) as { id: string }[];
    for (const g of due) endGroup(this.o.db, g.id, 'failed', 'deadline', at);
  }

  private state(group: string): string | undefined {
    return (this.o.db.prepare('SELECT state FROM task_groups WHERE id = ?').get(group) as { state: string } | undefined)?.state;
  }

  private final(group: string): boolean {
    const s = this.state(group);
    return s === undefined || ['succeeded', 'failed', 'ended', 'reaped'].includes(s);
  }

  /**
   * Stops an ended group's remaining work once its wind-down is over (at once for a reaped group). Read from
   * the database each round, so a new leader finishes what a former one started.
   */
  private windDown(): void {
    const now = Date.parse(this.o.now());
    const ended = this.o.db.prepare(`SELECT e.group_id AS grp, e.how, e.at FROM group_endings e
      WHERE EXISTS (SELECT 1 FROM tasks t WHERE t.group_id = e.group_id AND t.state NOT IN ('succeeded','failed','cancelled','reaped'))`).all() as { grp: string; how: string; at: string }[];
    for (const e of ended) {
      if (e.how !== 'reaped' && now - Date.parse(e.at) < (this.o.windDownMs ?? 5 * 60_000)) continue;
      for (const t of groupTasks(this.o.db, e.grp)) {
        if (['succeeded', 'failed', 'cancelled', 'reaped'].includes(t.state)) continue;
        const attempt = liveAttempt(this.o.db, t.id);
        // An attempt not running here (its node died) is closed as reaped; one running here closes when it exits.
        if (attempt !== undefined && !this.o.sentinel.stopAttempt(attempt)) closeAttempt(this.o.db, attempt, 'reaped', this.o.now());
        moveTask(this.o.db, t.id, 'reaped', this.o.now());
      }
    }
  }
}
