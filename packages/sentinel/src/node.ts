import type { DatabaseSync } from 'node:sqlite';
import { performance } from 'node:perf_hooks';
import { acquireLease, forgetProcess, heartbeat, orphanedProcesses, pruneNodes, releaseLease } from '@aas/store';
import { processStart } from './hands.js';

/** What a node tells each project it serves after every round. `leaseUntil` is on `performance.now()`'s clock. */
export type LeaseState = { readonly leader: boolean; readonly term: number; readonly leaseUntil: number };

export type ClusterNodeOptions = {
  readonly machine: DatabaseSync;
  readonly node: string;
  /** Stops a process group a dead node left behind; false if it could not be stopped now. */
  readonly stop: (pgid: number, started: string) => boolean;
  readonly tickMs?: number;
  readonly leaseTtlMs?: number;
  readonly now?: () => number;
  /** How long a round waits for the projects to follow it; half a lease period by default. */
  readonly memberWaitMs?: number;
  /** Told of each attempt a dead node left that is now stopped, so its project can close its record. */
  readonly reaped?: (project: string, attempt: string) => void;
};

/** Rounds between prunings of long-dead nodes, and how many lease periods unseen makes one long dead. */
const PRUNE_EVERY = 600;
const PRUNE_AFTER_TTLS = 100;

/**
 * Stops the process groups a dead node left behind and forgets them. A reused process id is never hit: the group's
 * start time must match what was recorded, or its first process be gone while others of the group remain. Nodes unseen for three lease periods count as dead. A group that could
 * not be stopped yet (Standard mode, before the agent host has connected) is kept, and tried again next round.
 */
export function reapOrphans(machine: DatabaseSync, node: string, nowMs: number, ttl: number, stop: (pgid: number, started: string) => boolean, reaped: (project: string, attempt: string) => void = () => undefined): void {
  for (const p of orphanedProcesses(machine, node, nowMs - 3 * ttl)) {
    const now = processStart(p.pgid);
    // The group's first process gone (a keeper killed with its node) does not mean the group is: what is left of it
    // is stopped too. Its id cannot have been reused while any of its processes remain. A live process with another
    // start time has reused the id, and is never touched.
    const leaderGone = now === '';
    if (leaderGone) stop(p.pgid, p.started);
    if (leaderGone || now !== p.started || stop(p.pgid, p.started)) {
      forgetProcess(machine, p.project, p.attempt);
      try {
        reaped(p.project, p.attempt);
      } catch {
        // The project closes the record when it can; the process is stopped either way.
      }
    }
  }
}

/**
 * One cluster node: the process's single say in the machine's leadership (Phase 9). Each round it says it is
 * alive, takes or renews the machine's one lease, stops what dead nodes left behind when it leads, and tells
 * every project it serves whether it leads. A project joining or leaving never touches the lease, and a project
 * that hangs never holds up the round (the lease would lapse for every project): the round waits for the projects
 * only so long. A round that cannot reach the machine database keeps the role until the lease it holds runs out,
 * so one busy moment does not cost the leader its sockets.
 */
export class ClusterNode {
  private readonly members = new Set<(s: LeaseState) => Promise<void>>();
  private timer: NodeJS.Timeout | undefined;
  private ticking: Promise<void> = Promise.resolve();
  private last: LeaseState | undefined;
  private rounds = 0;

  constructor(private readonly o: ClusterNodeOptions) {}

  get node(): string {
    return this.o.node;
  }

  get machine(): DatabaseSync {
    return this.o.machine;
  }

  /** The newest round's result, or none before the first. */
  get state(): LeaseState | undefined {
    return this.last;
  }

  /**
   * Adds a project. It hears the current state at once, if there is one, and every round after; it is
   * removed by calling what this returns. A member that throws is the member's problem, never the round's.
   */
  async join(member: (s: LeaseState) => Promise<void>): Promise<() => void> {
    this.members.add(member);
    if (this.last !== undefined) await member(this.last).catch(() => undefined);
    return () => {
      this.members.delete(member);
    };
  }

  async start(): Promise<void> {
    await this.round();
    this.timer = setInterval(() => {
      void this.round();
    }, this.o.tickMs ?? 1000);
    this.timer.unref();
  }

  /** One round, after any still running. Never throws. */
  round(): Promise<void> {
    this.ticking = this.ticking.then(() => this.once());
    return this.ticking;
  }

  private async once(): Promise<void> {
    const ttl = this.o.leaseTtlMs ?? 5000;
    let state: LeaseState;
    try {
      const nowMs = (this.o.now ?? Date.now)();
      const started = performance.now();
      heartbeat(this.o.machine, this.o.node, process.pid, nowMs);
      const lease = acquireLease(this.o.machine, this.o.node, nowMs, ttl);
      state = { leader: lease.leader, term: lease.term, leaseUntil: lease.leader ? started + ttl : 0 };
      if (lease.leader) {
        reapOrphans(this.o.machine, this.o.node, nowMs, ttl, this.o.stop, this.o.reaped);
        if (this.rounds % PRUNE_EVERY === 0) pruneNodes(this.o.machine, nowMs - PRUNE_AFTER_TTLS * ttl);
        this.rounds += 1;
      }
    } catch {
      const last = this.last;
      state = last?.leader === true && performance.now() < last.leaseUntil ? last : { leader: false, term: last?.term ?? 0, leaseUntil: 0 };
    }
    this.last = state;
    let timer: NodeJS.Timeout | undefined;
    const enough = new Promise<void>((resolve) => {
      timer = setTimeout(resolve, this.o.memberWaitMs ?? ttl / 2);
    });
    await Promise.race([Promise.all([...this.members].map((m) => m(state).catch(() => undefined))), enough]);
    clearTimeout(timer);
  }

  /** Stops the rounds and gives up the lease, so another node takes over at once rather than after it expires. */
  async close(): Promise<void> {
    if (this.timer !== undefined) clearInterval(this.timer);
    this.timer = undefined;
    await this.ticking;
    try {
      releaseLease(this.o.machine, this.o.node);
    } catch {
      // The lease simply expires instead.
    }
  }
}
