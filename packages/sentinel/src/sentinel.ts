import { randomBytes } from 'node:crypto';
import { chmodSync, chownSync, existsSync, lstatSync, readFileSync, realpathSync, rmSync, unlinkSync, writeFileSync } from 'node:fs';
import { rm } from 'node:fs/promises';
import { createServer } from 'node:net';
import type { Server, Socket } from 'node:net';
import { availableParallelism, freemem } from 'node:os';
import { dirname, join } from 'node:path';
import { performance } from 'node:perf_hooks';
import type { ChildProcess } from 'node:child_process';
import type { Duplex } from 'node:stream';
import type { DatabaseSync } from 'node:sqlite';
import type { Engine } from '@aas/decisions';
import { Laya } from '@aas/decisions';
import type { AttemptOutcome, Authority, CanonicalPath, Money, CapabilityToken, Contract, Json, KeyCustody, Preset, StatusChange, Timestamp, ToolManifest } from '@aas/core';
import { AasFailure, describeError, diagnosticLine, restrictCustody, MAX_VIEW, authorityWithin, checkPreset, classifyCommand, moneyWithin, needsHuman, callScope, canonicalPath, canonicalise, checkToken, cleanView, contractStatus, effectiveAuthority, fingerprint, mintToken, parseToolRef, pathsSubset, timestamp, toolHash, verifyDecision } from '@aas/core';
import type { Flagged, LaunchRequest, Platform, SandboxPolicy } from '@aas/sandbox';
import { helperArguments, homeFolders } from '@aas/sandbox';
import { addRequest, asLeader, attemptPlace, audited, closeAttempt, groupSpend, liveAttempt, priceOf, recordEvidence, recordSpend, spendSince, taskSpend, forgetProcess, pruneTokens, raiseFence, recordProcess, withdrawRequests, decision, grantedTool, grantedTools, isRevoked, issueToken, loadContract, pendingRequests, redeemToken, request, revokeContract, rootSuccessor, approvedToAct, markHandled, passkeys, passkey, revokePasskey, projectAnchor, together, verifyAudit, withPasskey } from '@aas/store';
import type { ConsoleView } from './page.js';
import type { FileChange } from './changes.js';
import { ADD_PASSKEY_MS, ApprovalPage, MAX_TOGETHER } from './page.js';
import type { Refusal, Request } from './lines.js';
import { serveLines } from './lines.js';
import type { Hands } from './hands.js';
import type { LeaseState } from './node.js';
import { ClusterNode } from './node.js';
import { identity, publishSocket, socketAnswers } from './socket.js';
import { LocalHands, groupDirectory, killGroup, ownerOnlyDirectory, processStart } from './hands.js';

export { killGroup };

/**
 * The Sentinel service (plan Phase 3; decision log §17, §18, §22). Two ways in, never the same one:
 * - the **control socket**, owner-only in an owner-only directory, for the CLI and approvals; no sandbox
 *   is granted its path, and sandboxed processes cannot `connect` at all;
 * - one **gateway** per attempt: a connected pipe handed to the attempt as its `GATEWAY` channel, so there
 *   is nothing to connect to and nothing another attempt can reach.
 * Stopping everything uses only what is in memory, so it works with the database locked, full or corrupt,
 * and it latches: nothing new starts until `resume`.
 */

export const GATEWAY = 'GATEWAY';

/** Reads of the revocation state that may fail in a row before a node stops its attempts (fail closed). */
export const MAX_UNREADABLE_SWEEPS = 3;
/** Refusals recorded at once on one channel, and how many a second after that. */
export const REFUSAL_BURST = 20;
export const REFUSALS_PER_SECOND = 5;


export type SentinelOptions = {
  readonly stateDir: string;
  readonly db: DatabaseSync;
  readonly custody: KeyCustody;
  readonly helper: string;
  readonly platform: Platform;
  readonly now?: () => Timestamp;
  /** Whether a passkey proof must include user verification (Touch ID, a PIN); on by default. */
  readonly requireUserVerification?: boolean;
  /**
   * The machine database, for running as one of several nodes: the node that holds the leader lease
   * serves `control.sock` and the approval page; every node serves `nodes/<node>.sock` for status and
   * stop. Without it the Sentinel is a single node and always the leader. With `shared`, the process's one
   * cluster node holds the lease and tells this project when it leads; the project never touches the lease.
   */
  readonly cluster?: { readonly machine: DatabaseSync; readonly node: string; readonly tickMs?: number; readonly leaseTtlMs?: number; readonly shared?: ClusterNode };
  /** Told when an attempt has ended and been scanned. */
  readonly onAttemptEnd?: (result: AttemptEnd) => void;
  /** How long one tool call may run before it is killed; a minute by default. */
  readonly toolTimeoutMs?: number;
  /** The isolation this machine gives (decision log §42); `basic` by default, which refuses autonomous work. */
  readonly isolation?: 'standard' | 'basic' | 'propose_only';
  /** How many agents may run at once on this machine; `auto` by default. */
  readonly maxAgents?: number | 'auto';
  /** The most the project may spend in a day, if any. */
  readonly dailyBudget?: Money;
  /**
   * Where the Laya bundle is (decision log §56 ruling 2), or AAS_LAYA_DIR. Opened when the Sentinel starts,
   * checked against its pinned hashes; without it, or if it fails to open, every second opinion is "none".
   */
  readonly layaDir?: string;
  /**
   * A Laya engine opened once for the whole machine and shared by every project's Sentinel (§62 ruling 7), or null
   * when the machine has none. Used instead of `layaDir` and AAS_LAYA_DIR; whoever opened it closes it, never the
   * Sentinel.
   */
  readonly engine?: Engine | null;
  /**
   * Folders no attempt may reach, whatever its contract: the machine Sentinel's state, keys and Laya bundle. A
   * project that holds them (a project made in the home folder, say) still cannot hand them to an agent.
   */
  readonly protectedRoots?: readonly string[];
  /**
   * AAS's hands in the human's account: what starts and stops sandboxed processes, scans what an attempt wrote and
   * stages tools (hands.ts). In the Sentinel's own process by default (Basic mode); the agent host in Standard mode.
   */
  readonly hands?: Hands;
  /**
   * Where the control socket goes and which group may reach it (Standard mode: a run folder the human's `aas` group
   * can enter, 0750, the socket 0660). Without it the socket is in the state folder, owner-only.
   */
  readonly controlSocket?: { readonly dir: string; readonly group: number };
  /** The project's id (its aas.yaml's), on every request and machine record; `project` when there is none. */
  readonly projectId?: string;
  /** The project's name, shown on the console. */
  readonly projectName?: string;
  /**
   * Further control operations served on the control socket, by name (the service adds install and
   * library ones). They run like the built-in ones: on the leader, under its fencing term.
   */
  readonly ops?: Readonly<Record<string, (r: Request) => Json>>;
  /** The share of a budget, in percent, at which a warning is recorded; 80 by default. */
  readonly warnAtPercent?: number;
  /** How long an attempt whose contract lapsed may wind down before it is stopped; five minutes by default. */
  readonly windDownMs?: number;
  /** How long a call at `observe` waits for the human; ten minutes by default. */
  readonly approvalTimeoutMs?: number;
  /** How often a waiting call looks for the human's decision. */
  readonly approvalPollMs?: number;
};

export type Attempt = { readonly id: string; readonly contract: string };
export type AttemptEnd = {
  readonly attempt: string;
  readonly quarantined: readonly string[];
  readonly unmoved: readonly string[];
  readonly failed: boolean;
  /** Set when the Sentinel stopped the attempt itself, and why. */
  readonly stoppedFor?: 'disk';
  /** Files the human might later run that the attempt created or changed, for a human to look at. */
  readonly review: readonly Flagged[];
  /** How it ended, for an attempt the Sentinel keeps a record of (§18). */
  readonly outcome?: AttemptOutcome;
  /** Its write grants could not be scanned for protected entries, so nothing it left there is trusted. */
  readonly scanFailed?: boolean;
};

/** Limits the Sentinel enforces itself, outside the kernel. */
export type AttemptLimits = {
  /** The most bytes an attempt may add to its write grants and temporary directory, together. */
  readonly diskBytes?: number;
  /** How often the disk use is measured. */
  readonly checkMs?: number;
  /** The most entries measured; a tree with more counts as over the allowance. */
  readonly maxEntries?: number;
};

type Running = {
  attempt: Attempt;
  /** Whether its record was open when it started: only then can the record's closing stop it. */
  readonly openAtStart: boolean;
  readonly child: ChildProcess;
  readonly policy: SandboxPolicy;
  readonly scanRoots: readonly CanonicalPath[];
  readonly watch?: NodeJS.Timeout;
  readonly tools: Set<ChildProcess>;
  /** Set by `end()`: no tool may start for this attempt any more. */
  ended?: boolean;
  /** Set when the Sentinel stopped it (stop, revoke, a lapsed contract): its record says reaped. */
  stopped?: boolean;
  /** When the sweep first found its contract chain lapsed. */
  lapsedAt?: number;
  /** Run once the attempt has ended, such as closing its relay. */
  readonly cleanups: (() => void)[];
  stoppedFor?: 'disk';
};

/** The most a tool may print as its result, and how long it may run. */
export const MAX_TOOL_OUTPUT = 1024 * 1024;
export const TOOL_TIMEOUT_MS = 60_000;
export const APPROVAL_TIMEOUT_MS = 10 * 60_000;
export const MAX_TOOL_ARGS = 64 * 1024;
export const WIND_DOWN_MS = 5 * 60_000;
/** The Sentinel's approval policy, recorded with each approval it makes. */
export const POLICY_VERSION = 1;
export const POLICY_APPROVALS_PER_HOUR = 30;

const NODE_ID = /^[A-Za-z0-9_-]{1,32}$/;

export class Sentinel {
  readonly controlPath: string;
  private readonly attempts = new Map<string, Running>();
  private server: Server | undefined;
  private nodeServer: Server | undefined;
  private readonly sockets = new Map<Server, Set<Socket>>();
  /** Which file each server published, so a leader notices when its path no longer names it. */
  private readonly published = new Map<Server, string>();
  private readonly hands: Hands;
  private timer: NodeJS.Timeout | undefined;
  private ticking: Promise<void> = Promise.resolve();
  private leave: (() => void) | undefined;
  private ownNode: ClusterNode | undefined;
  private latest: LeaseState | undefined;
  private catching: Promise<void> | undefined;
  private term = 0;
  private readonly endListeners = new Set<(e: AttemptEnd) => void>();
  private readonly leaderListeners = new Set<() => void>();
  /** The contract each attempt last ran under, kept after it ends so a late reply is still charged. */
  private readonly contractFor = new Map<string, string>();
  private readonly warned = new Set<string>();
  private readonly policyApprovals = new Map<string, number[]>();
  private fenced = 0;
  private ticks = 0;
  /** When this node's lease runs out, on the monotonic clock: leader-only operations stop then, tick or not. */
  private leaseUntil = 0;
  private unreadableSweeps = 0;
  private halted = false;
  private lockPath: string | undefined;
  private laya: Engine | undefined;
  private readonly ending = new Set<Promise<void>>();
  private readonly now: () => Timestamp;
  private readonly page: ApprovalPage;

  constructor(private readonly options: SentinelOptions) {
    if (options.maxAgents !== undefined && options.maxAgents !== 'auto' && !(Number.isSafeInteger(options.maxAgents) && options.maxAgents >= 1)) throw new AasFailure('usage.invalid_argument', 'maxAgents is a whole number of at least 1, or auto.', {});
    if (options.cluster !== undefined && !NODE_ID.test(options.cluster.node)) throw new AasFailure('usage.invalid_argument', 'A node id is 1 to 32 letters, digits, _ or -.', {});
    this.controlPath = join(options.controlSocket?.dir ?? options.stateDir, 'control.sock');
    this.hands = options.hands ?? new LocalHands({ helper: options.helper, dir: options.stateDir });
    this.now = options.now ?? (() => timestamp(new Date().toISOString()));
    // One recorder for the web interface, so its bound holds across requests.
    const webRefusal = this.recordRefusal('web');
    // The web interface may sign only its listener proofs and the decisions it records (ASVS V13.3.2).
    const machine = options.cluster?.machine;
    this.page = new ApprovalPage({ db: options.db, ...(machine === undefined ? {} : { machinePasskeys: () => (machine.prepare('SELECT COUNT(*) AS n FROM machine_passkeys WHERE id NOT IN (SELECT credential FROM machine_passkey_revocations)').get() as { n: number }).n }), onSession: (kind) => {
      try {
        audited(this.options.db, this.now(), { event: 'session.opened', kind }, () => undefined);
      } catch {
        // The sign-in goes on regardless.
      }
    }, onRefusal: (code, path) => {
      webRefusal({ op: path, code });
    }, custody: restrictCustody(options.custody, ['ui.listener', 'approval.decision']), now: this.now, requireUserVerification: options.requireUserVerification ?? true, term: () => this.leaderTerm(), console: () => this.consoleView() });
  }

  /**
   * Starts serving. A single node opens the control socket at once. One of several opens its own node
   * socket, then takes part in the leader election every tick. Directories are 0700 and sockets 0600,
   * owned by whoever runs the Sentinel.
   */
  async listen(): Promise<string> {
    ownerOnlyDirectory(this.options.stateDir);
    await this.openLaya();
    const cluster = this.options.cluster;
    if (cluster === undefined) {
      this.takeLock();
      this.leaseUntil = Number.POSITIVE_INFINITY;
      await this.lead();
      // A single node sweeps on its own timer: revocations, and contracts that lapse while attempts run.
      this.timer = setInterval(() => {
        this.sweep();
        this.revokeApprovedPasskeys();
        this.runLeaderListeners();
      }, 1000);
      this.timer.unref();
      return this.controlPath;
    }
    const nodesDir = join(this.options.stateDir, 'nodes');
    ownerOnlyDirectory(nodesDir);
    this.nodeServer = await this.bind(join(nodesDir, `${cluster.node}.sock`), (r) => this.nodeControl(r));
    // The process's cluster node, or one of its own (a Sentinel run alone on several nodes, as the tests do): one
    // lease path either way (architecture review, Phase 9).
    const node = cluster.shared ?? new ClusterNode({
      machine: cluster.machine, node: cluster.node, stop: (pgid, started) => this.hands.stop(pgid, started), now: () => Date.parse(this.now()),
      reaped: (project, attempt) => {
        if (project === this.projectId) this.closeReaped(attempt);
      },
      ...(cluster.tickMs === undefined ? {} : { tickMs: cluster.tickMs }), ...(cluster.leaseTtlMs === undefined ? {} : { leaseTtlMs: cluster.leaseTtlMs }),
    });
    if (cluster.shared === undefined) this.ownNode = node;
    this.leave = await node.join((s) => this.hear(s));
    if (cluster.shared === undefined) await node.start();
    return join(nodesDir, `${cluster.node}.sock`);
  }

  /**
   * A single node holds `sentinel.lock` in its state directory while it runs, so a second Sentinel on the
   * same project refuses to start. A lock whose process is gone (its id and start time no longer name a
   * live process) is stale and taken over.
   */
  private takeLock(): void {
    const path = join(this.options.stateDir, 'sentinel.lock');
    const mine = `${String(process.pid)}\n${processStart(process.pid)}\n`;
    for (let i = 0; i < 2; i += 1) {
      try {
        writeFileSync(path, mine, { flag: 'wx', mode: 0o600 });
        this.lockPath = path;
        return;
      } catch (e) {
        if ((e as NodeJS.ErrnoException).code !== 'EEXIST') throw e;
      }
      const [pid, started] = readFileSync(path, 'utf8').split('\n');
      if (pid !== undefined && /^\d+$/.test(pid) && started !== undefined && started !== '' && processStart(Number(pid)) === started) {
        throw new AasFailure('conflict.live_attempt_exists', 'Another Sentinel is already running for this project.', { pid: Number(pid) });
      }
      unlinkSync(path);
    }
    throw new AasFailure('unavailable.sentinel', 'The Sentinel lock could not be taken; try again.', {});
  }

  /** Opens Laya if a bundle is named; records which engine second opinions come from, or that there is none. */
  private async openLaya(): Promise<void> {
    const dir = this.options.layaDir ?? process.env.AAS_LAYA_DIR;
    let why = 'no bundle named';
    if (this.options.engine === null) why = 'the machine Sentinel has none';
    else if (this.options.engine !== undefined) this.laya = this.options.engine;
    else if (dir !== undefined) {
      try {
        this.laya = await Laya.load(dir);
      } catch (e) {
        why = e instanceof Error ? e.message : 'it could not be opened';
      }
    }
    try {
      audited(this.options.db, this.now(), { event: 'decisions.engine', build: this.laya?.build ?? null, ...(this.laya === undefined ? { why } : {}) }, () => undefined);
      // The isolation it starts under, so a change of mode is in the record (ASVS V16.3.3; docs/specs/audit-log.md).
      audited(this.options.db, this.now(), { event: 'sentinel.started', isolation: this.options.isolation ?? 'basic', node: this.options.cluster?.node ?? null }, () => undefined);
    } catch {
      // Recorded where it can be.
    }
  }

  /** The project this Sentinel serves, by its id. */
  get projectId(): string {
    return this.options.projectId ?? 'project';
  }

  /** The engine second opinions come from, or none (every second opinion then escalates). */
  get engine(): Engine | undefined {
    return this.laya;
  }

  /** What the console shows (Phase 8): read from the project database, never written. */
  /** The machine console's challenge for one decision on these requests (aas docs/console-plan.md). */
  consoleChallenge(requestIds: readonly string[], decision: 'approve' | 'deny', shown?: readonly string[]): { readonly challenge: string; readonly allow: readonly string[]; readonly rpId: string } {
    this.requireLease();
    return this.page.challengeFor(requestIds, decision, shown);
  }

  /** A decision the machine console carried, checked and recorded by this project as its own page would. */
  consoleDecide(requestIds: readonly string[], body: Record<string, unknown>, origin: string): 'approve' | 'deny' {
    this.requireLease();
    return this.page.decideFromConsole(requestIds, body, origin);
  }

  private consoleView(): ConsoleView {
    const db = this.options.db;
    const last = db.prepare('SELECT revision, at FROM library_revisions ORDER BY revision DESC LIMIT 1').get() as { revision: number; at: string } | undefined;
    return {
      project: this.options.projectName ?? 'project',
      pending: pendingRequests(db).map((p) => ({ id: p.id, view: p.view, requestedAt: p.requestedAt })),
      groups: db.prepare('SELECT id, completion, state FROM task_groups ORDER BY id').all() as { id: string; completion: string; state: string }[],
      installs: db.prepare('SELECT library, revision, at FROM library_installs ORDER BY at, id').all() as { library: string; revision: number; at: string }[],
      library: { revision: last?.revision ?? 0, at: last?.at ?? null },
    };
  }

  /** True while this node serves the control socket. */
  get leading(): boolean {
    return this.server !== undefined;
  }

  /** One round of a Sentinel's own cluster node; nothing for a single node or one the process's node drives. */
  async tick(): Promise<void> {
    await this.ownNode?.round();
  }

  /**
   * Hears a round's result. While one is being followed, only the newest waiting result is kept, so a project that
   * is slow to follow catches up to where the node is rather than through every round it missed.
   */
  private hear(s: LeaseState): Promise<void> {
    this.latest = s;
    if (this.catching === undefined) {
      this.catching = (async () => {
        try {
          for (let next = this.latest; next !== undefined; next = this.latest) {
            this.latest = undefined;
            await this.follows(next);
          }
        } finally {
          this.catching = undefined;
        }
      })();
    }
    return this.catching;
  }

  /** Follows one round's result: leads or steps down, does the leader's work, and sweeps revoked attempts. */
  private async follows(s: LeaseState): Promise<void> {
    this.term = s.term;
    this.leaseUntil = s.leaseUntil;
    try {
      if (s.leader) this.leaderDuties();
      if (s.leader && this.server === undefined) await this.lead();
      else if (s.leader) await this.republish();
      else if (this.server !== undefined) await this.follow();
    } catch {
      this.leaseUntil = 0;
      await this.follow();
    }
    this.sweep();
  }

  private async lead(): Promise<void> {
    this.server = await this.bindControl();
    await this.page.start();
  }

  private bindControl(): Promise<Server> {
    const shared = this.options.controlSocket;
    if (shared !== undefined) groupDirectory(shared.dir, shared.group);
    return this.bind(this.controlPath, (r) => this.control(r), this.options.cluster !== undefined, shared?.group);
  }

  /** A leader whose control socket was removed or replaced (by a node that has since stepped down) publishes it again. */
  private async republish(): Promise<void> {
    const old = this.server;
    if (old === undefined || identity(this.controlPath) === this.published.get(old)) return;
    this.server = await this.bindControl();
    await this.closeServer(old);
  }

  /** Steps down; on the way out (`final`) it also removes its control socket's path, if that still names its own. */
  private async follow(final = false): Promise<void> {
    const server = this.server;
    this.server = undefined;
    await this.page.close();
    if (server !== undefined) await this.closeServer(server, final ? this.controlPath : undefined);
  }

  /**
   * Stops every running attempt whose contract has been revoked, wherever the revocation was made. If the
   * revocation state cannot be read for `MAX_UNREADABLE_SWEEPS` rounds in a row, it stops them all.
   */
  /**
   * Stops every running attempt whose contract (or one above it) has been revoked, at once; and every attempt
   * whose contract chain has lapsed, once it has had `windDownMs` to finish (five minutes by default, founder
   * ruling, decision log §53): its calls are already refused.
   */
  /** Whether the task or group of an attempt this node runs has ended in the record (as a leader's wind-down ends it). */
  private recordSaysOver(id: string): boolean {
    const row = this.options.db.prepare("SELECT a.state AS attempt, t.state AS task, g.state AS grp FROM attempts a JOIN tasks t ON t.id = a.task JOIN task_groups g ON g.id = t.group_id WHERE a.id = ?").get(id) as { attempt: string; task: string; grp: string } | undefined;
    if (row === undefined) return false;
    return ['succeeded', 'failed', 'cancelled', 'reaped'].includes(row.task) || ['succeeded', 'failed', 'ended', 'reaped'].includes(row.grp);
  }

  sweep(): void {
    try {
      const now = Date.parse(this.now());
      for (const running of this.attempts.values()) {
        const { attempt, child } = running;
        if (isRevoked(this.options.db, attempt.contract)) {
          running.stopped = true;
          this.hands.stop(child);
          continue;
        }
        // The record says it is over (its group was ended or stopped, or the leader closed it, on another node):
        // every node stops what it runs, not just the leader (security review, 2026-11-28).
        if (running.openAtStart && this.recordSaysOver(attempt.id)) {
          running.stopped = true;
          this.hands.stop(child);
          continue;
        }
        // Any break in the chain (expired, suspended, replaced, no longer within its parent) winds it down.
        let lapsed = false;
        try {
          this.live(attempt.contract);
        } catch {
          lapsed = true;
        }
        if (!lapsed) continue;
        running.lapsedAt ??= now;
        if (now - running.lapsedAt >= (this.options.windDownMs ?? WIND_DOWN_MS)) {
          running.stopped = true;
          this.hands.stop(child);
        }
      }
      this.unreadableSweeps = 0;
    } catch {
      this.unreadableSweeps += 1;
      if (this.unreadableSweeps >= MAX_UNREADABLE_SWEEPS) this.stopAll();
    }
  }

  private async bind(path: string, handle: (r: Request) => Json, takeOver = false, group?: number): Promise<Server> {
    await clearStaleSocket(path, takeOver);
    const open = new Set<Socket>();
    const server = createServer((socket) => {
      open.add(socket);
      socket.on('close', () => open.delete(socket));
      serveLines(socket, socket, handle, () => socket.destroy(), undefined, this.recordRefusal('control'));
    });
    this.sockets.set(server, open);
    const protect = (bound: string): void => {
      if (group === undefined) chmodSync(bound, 0o600);
      else {
        chownSync(bound, process.getuid?.() ?? -1, group);
        chmodSync(bound, 0o660);
      }
    };
    try {
      // A socket nodes hand over is published by rename (socket.ts); one that is this node's alone is bound in place.
      if (takeOver) this.published.set(server, await publishSocket(server, path, protect));
      else {
        await new Promise<void>((resolve, reject) => {
          server.once('error', reject);
          server.listen(path, resolve);
        });
        protect(path);
        this.published.set(server, identity(path) as string);
      }
    } catch (e) {
      this.sockets.delete(server);
      throw e;
    }
    return server;
  }

  /** Closes a server and every connection to it, so no client can hold the node in the middle of a tick. */
  private async closeServer(server: Server, path?: string): Promise<void> {
    // Only while the lease is still held, and only the path's own socket: never one another node has published.
    if (path !== undefined && identity(path) === this.published.get(server)) rmSync(path, { force: true });
    for (const s of this.sockets.get(server) ?? []) s.destroy();
    this.sockets.delete(server);
    this.published.delete(server);
    await new Promise<void>((resolve) => {
      server.close(() => {
        resolve();
      });
    });
  }

  /**
   * Records a refusal (ASVS V16.3.1, V16.3.2): an audit entry with where, what and why; for an error no one expected,
   * a redacted line in the diagnostic log, never its stack (V16.3.4). A database that cannot take the entry costs
   * the record, never the reply.
   */
  private recordRefusal(channel: 'control' | 'gateway' | 'web', attempt?: string): (r: Refusal) => void {
    // A flood cannot grow the record without bound: 20 at once, 5 a second after; past that each is counted, and the
    // count is one entry when recording resumes (Phase 10 review).
    const bucket = { allowance: REFUSAL_BURST, at: Date.now(), suppressed: 0 };
    return (r) => {
      if (r.unexpected !== undefined) {
        process.stderr.write(diagnosticLine('error', 'unexpected', { channel, op: r.op, ...(attempt === undefined ? {} : { attempt }), ...describeError(r.unexpected) }));
        return;
      }
      const t = Date.now();
      bucket.allowance = Math.min(REFUSAL_BURST, bucket.allowance + ((t - bucket.at) / 1000) * REFUSALS_PER_SECOND);
      bucket.at = t;
      if (bucket.allowance < 1) {
        bucket.suppressed += 1;
        return;
      }
      bucket.allowance -= 1;
      try {
        if (bucket.suppressed > 0) audited(this.options.db, this.now(), { event: 'refused.suppressed', channel, count: bucket.suppressed, ...(attempt === undefined ? {} : { attempt }) }, () => undefined);
        bucket.suppressed = 0;
        audited(this.options.db, this.now(), { event: 'refused', channel, op: r.op.slice(0, 64), code: r.code, ...(attempt === undefined ? {} : { attempt }) }, () => undefined);
      } catch {
        // The reply goes out regardless.
      }
    };
  }

  /** A node's own socket: status and stop only; everything that writes goes to the leader. */
  private nodeControl(r: Request): Json {
    if (r.op === 'status' || r.op === 'stop') return this.control(r);
    throw new AasFailure('usage.unknown_command', 'Only status and stop are served by a node; ask the leader on control.sock.', { op: r.op });
  }

  /** Leader-only operations stop the moment the lease runs out, even before the next tick notices. */
  private requireLease(): void {
    if (performance.now() >= this.leaseUntil) throw new AasFailure('unavailable.sentinel', 'This node is no longer the leader; try again.', {});
  }

  /** The term leader-only writes carry, or none on a single node. */
  private leaderTerm(): number | undefined {
    return this.options.cluster === undefined ? undefined : this.term;
  }

  /**
   * Each round as leader: raise the fencing term on taking over (a paused former leader's writes are then
   * refused) and prune tokens long expired. The node stops what dead nodes left behind.
   */
  private leaderDuties(): void {
    if (this.fenced !== this.term) {
      raiseFence(this.options.db, this.term, this.now());
      this.fenced = this.term;
    }
    this.ticks += 1;
    if (this.ticks % 600 === 1) asLeader(this.options.db, this.term, () => pruneTokens(this.options.db, this.now()));
    this.revokeApprovedPasskeys();
    this.runLeaderListeners();
  }

  /**
   * Revokes each passkey the human approved revoking (with another passkey), once. One that cannot be (the last) is
   * marked acted on all the same, so it is not tried every round; the human adds another and asks again.
   */
  private revokeApprovedPasskeys(): void {
    const db = this.options.db;
    for (const r of approvedToAct(db, 'passkey revoke')) {
      const at = this.now();
      try {
        // One transaction, so a passkey is never revoked without its approval marked handled, nor the reverse.
        this.leaderWrite(() => {
          together(db, () => {
            revokePasskey(db, String(r.subject.credential), at);
            markHandled(db, r.id, at);
          });
        });
        // A revoked passkey's sessions end with it; so do all others, to be safe (ASVS V7.4.3).
        this.page.endSessions();
      } catch (e) {
        if (!(e instanceof AasFailure) || e.code.startsWith('unavailable')) continue;
        this.leaderWrite(() => {
          audited(db, at, { event: 'passkey.not_revoked', request: r.id, code: e.code }, () => {
            markHandled(db, r.id, at);
          });
        });
      }
    }
  }

  /**
   * Work the leader does every round (the group runtime): on several nodes under the fencing term, so a
   * paused former leader's writes are refused. One listener's failure never stops the others or the tick.
   */
  onLeaderTick(listen: () => void): () => void {
    this.leaderListeners.add(listen);
    return () => this.leaderListeners.delete(listen);
  }

  /**
   * An attempt a dead node was running, now stopped by this node as leader: its record is closed as reaped, under the
   * fencing term (Phase 9 review, open 1). What it changed is not scanned: the dead node held its baseline.
   */
  closeReaped(id: string): void {
    const db = this.options.db;
    this.leaderWrite(() => {
      const place = attemptPlace(db, id);
      if (place === undefined || liveAttempt(db, place.task) !== id) return;
      // Recorded as lost with its node, not stopped for what it did: its task may run again (Phase 11).
      audited(db, this.now(), { event: 'attempt.lost_with_node', attempt: id }, () => {
        closeAttempt(db, id, 'reaped', this.now());
      });
    });
  }

  private runLeaderListeners(): void {
    for (const listen of this.leaderListeners) {
      try {
        this.leaderWrite(listen);
      } catch {
        // Logged by the listener itself; the next round tries again.
      }
    }
  }

  /**
   * Runs a leader's decision (a supervisor's or the group runtime's write): on several nodes, only while this
   * node holds the lease, and under its fencing term, so the database refuses it once a newer leader has
   * written. Writes about an attempt's own run (its end, its evidence, its spend) are the running node's and
   * are not fenced (docs/phase-5-review.md).
   */
  leaderWrite<T>(write: () => T): T {
    const term = this.leaderTerm();
    if (term === undefined) return write();
    this.requireLease();
    return asLeader(this.options.db, term, write);
  }

  /**
   * A private, empty temporary folder for one attempt, made by the hands where the attempt will run (the agent host's
   * in Standard mode, which the Sentinel's own folder is not), and a file read from such a folder.
   */
  attemptTmp(): Promise<string> {
    return this.hands.toolTmp();
  }

  readAttemptFile(path: string): Promise<string | null> {
    return this.hands.readFile(path);
  }

  /** A boxed agent's folders where it will run (the harness's AttemptHost): the hands make them. */
  agentFolders(attemptId: string, tmp: string): Promise<{ dir: string; home: string }> {
    return this.hands.agentFolders(`${this.projectId}/${attemptId}`, tmp);
  }

  /** A boxed agent's configuration files, written by the hands. */
  writeAgentFiles(files: Readonly<Record<string, string>>): Promise<void> {
    return this.hands.writeFiles(files);
  }

  /**
   * A one-time link to register a passkey (aas register, the console's setup): the first one, during setup; or
   * another, under an approved request to add one. Only the leader gives it.
   */
  registerLink(): string {
    this.requireLease();
    return this.page.link('register', approvedToAct(this.options.db, 'passkey add', new Date(Date.parse(this.now()) - ADD_PASSKEY_MS).toISOString())[0]?.id);
  }

  /** Stops one running attempt's whole process group, if it runs here. */
  stopAttempt(attemptId: string): boolean {
    return this.stopWhere((a) => a.id === attemptId) > 0;
  }

  private control(r: Request): Json {
    const term = this.leaderTerm();
    return term === undefined || r.op === 'status' || r.op === 'stop' ? this.controlOp(r) : asLeader(this.options.db, term, () => this.controlOp(r));
  }

  private controlOp(r: Request): Json {
    switch (r.op) {
      case 'status':
        return {
          attempts: [...this.attempts.keys()].sort(), pid: process.pid, halted: this.halted,
          ...(this.options.cluster === undefined ? {} : { node: this.options.cluster.node, leader: this.leading, term: this.term }),
        };
      case 'stop':
        this.halted = true;
        // Which node answered, so a client reaching one node on two sockets counts it once.
        return { stopped: this.stopAll(), pid: process.pid, node: this.options.cluster?.node ?? null };
      case 'end-sessions':
        // Every web-interface session ends at once (ASVS V7.4.5): the human asks over the control socket.
        return { ended: this.page.endSessions() };
      case 'resume':
        this.requireLease();
        this.halted = false;
        return { halted: false };
      case 'feed':
        this.requireLease();
        return {
          // Whether each is decided with your passkey, or is routine work you answer without one.
          pending: pendingRequests(this.options.db).map((p) => ({ id: p.id, view: p.view, requestedAt: p.requestedAt, preset: p.preset, passkey: withPasskey(this.options.db, p) })),
          // Groups that ended in the last day, and why, so a run that failed is never silent (decision log §84).
          ended: this.options.db.prepare('SELECT group_id AS "group", how, reason, at FROM group_endings WHERE at >= ? ORDER BY at DESC LIMIT 20')
            .all(new Date(Date.parse(this.now()) - 24 * 3_600_000).toISOString()) as unknown as Json,
        };
      case 'approval-link': {
        this.requireLease();
        // Requests named whole or by the start of their id, or none: everything waiting (decision log §84). Several
        // are decided together, with one passkey, on one page that shows each of them whole.
        const pending = pendingRequests(this.options.db).map((p) => p.id);
        const named = Array.isArray(r.requestIds) ? r.requestIds : typeof r.requestId === 'string' && r.requestId !== '' ? [r.requestId] : [];
        if (named.some((n) => typeof n !== 'string' || n === '')) throw new AasFailure('usage.invalid_argument', 'Name each request by its id, or the start of it.', {});
        const ids = named.length === 0 ? pending : (named as string[]).map((n) => {
          if (pending.includes(n)) return n;
          const matches = pending.filter((id) => id.startsWith(n));
          if (matches.length === 1) return matches[0] as string;
          throw new AasFailure('usage.invalid_argument', matches.length === 0 ? `Nothing waiting starts with ${n}.` : `More than one request starts with ${n}: give more of its id.`, { request: n });
        });
        if (ids.length === 0) throw new AasFailure('usage.invalid_argument', 'Nothing is waiting for you in this project.', {});
        if (ids.length > MAX_TOGETHER) throw new AasFailure('usage.invalid_argument', `${String(ids.length)} requests are waiting; name up to ${String(MAX_TOGETHER)} at a time (aas feed lists them).`, { count: ids.length });
        return { url: this.page.link('approve', [...new Set(ids)]), requests: [...new Set(ids)] };
      }
      case 'register-link':
        return { url: this.registerLink() };
      case 'passkeys':
        return { passkeys: passkeys(this.options.db) };
      case 'audit-export':
        // The signed checkpoints and the keys that check them (the current one, and any it replaced), for the human to
        // keep outside the machine (ASVS V16.4.3).
        return {
          project: this.projectId, auditKey: Buffer.from(this.options.custody.publicKey('audit.checkpoint')).toString('base64'),
          auditKeys: this.options.custody.verifyKeys('audit.checkpoint').map((k) => Buffer.from(k).toString('base64')),
          checkpoints: this.options.db.prepare('SELECT sequence, head_seq AS headSeq, head_hash AS headHash, entry_count AS entryCount, issued_at AS issuedAt FROM audit_checkpoints ORDER BY sequence').all() as Json,
        };
      case 'audit-verify': {
        // The whole chain and every checkpoint, against the machine-level log and any anchors the human kept.
        const kept = Array.isArray(r.anchors) ? r.anchors : [];
        const anchors = kept.map((a) => {
          const x = (typeof a === 'object' && a !== null ? a : {}) as Record<string, unknown>;
          if (!Number.isSafeInteger(x.sequence) || !Number.isSafeInteger(x.headSeq) || typeof x.headHash !== 'string') throw new AasFailure('usage.invalid_argument', 'An anchor is a checkpoint as aas audit export wrote it.', {});
          return { sequence: x.sequence as number, headSeq: x.headSeq as number, headHash: x.headHash };
        });
        const machine = this.options.cluster === undefined ? undefined : projectAnchor(this.options.cluster.machine, this.projectId);
        return verifyAudit(this.options.db, this.options.custody.verifyKeys('audit.checkpoint'), [...anchors, ...(machine === undefined ? [] : [machine])]);
      }
      case 'passkey-add':
      case 'passkey-revoke': {
        this.requireLease();
        const credential = typeof r.credential === 'string' ? r.credential : '';
        if (r.op === 'passkey-revoke' && passkey(this.options.db, credential) === undefined) throw new AasFailure('usage.invalid_argument', 'Name a passkey that can still decide: aas passkeys lists them.', {});
        const adding = r.op === 'passkey-add';
        const view = adding ? 'Add another passkey for this machine (every project on it)?\nApproving lets you register one more passkey, once: aas register.'
          : `Revoke the passkey ${credential} for this machine (every project on it)?\nIt will decide nothing more, anywhere. The last passkey cannot be revoked.`;
        const id = addRequest(this.options.db, {
          id: `passkey-${adding ? 'add' : 'revoke'}-${randomBytes(8).toString('hex')}`, projectId: this.projectId,
          subject: adding ? { ask: 'passkey add' } : { ask: 'passkey revoke', credential },
          view: cleanView(view), requestedBy: { human: true }, requestedAt: this.now(), preset: 'supervised',
        });
        return { request: id };
      }
      case 'console-link':
        this.requireLease();
        // With the Sentinel's public key, so the CLI can check the listener answering on the port is this one.
        return { url: this.page.link('console'), origin: this.page.origin, publicKey: Buffer.from(this.options.custody.publicKey('ui.listener')).toString('base64') };
      case 'revoke': {
        this.requireLease();
        if (typeof r.contract !== 'string' || typeof r.reason !== 'string' || r.reason.trim() === '') throw new AasFailure('usage.invalid_argument', 'Name the contract and give a reason.', {});
        // Attempts under the named contract stop first, so a full or locked database cannot keep them running.
        let stopped = this.stopWhere((a) => a.contract === r.contract);
        const revoked = revokeContract(this.options.db, { id: `rv-${randomBytes(8).toString('hex')}`, contract: r.contract, reason: r.reason, by: 'human', at: this.now() });
        // Then whatever ran under a descendant (invariant 6).
        stopped += this.stopWhere((a) => a.contract !== r.contract && revoked.includes(a.contract));
        return { revoked, stopped };
      }
      default: {
        const extra = this.options.ops?.[r.op];
        if (extra === undefined || !Object.hasOwn(this.options.ops ?? {}, r.op)) throw new AasFailure('usage.unknown_command', 'Unknown control operation.', { op: r.op });
        return extra(r);
      }
    }
  }

  private stopWhere(match: (a: Attempt) => boolean): number {
    return [...this.attempts.values()].filter((running) => {
      const { attempt, child, tools } = running;
      if (!match(attempt)) return false;
      running.stopped = true;
      for (const t of tools) this.hands.stop(t);
      return this.hands.stop(child);
    }).length;
  }

  /**
   * Starts one attempt in the sandbox with its gateway on the `GATEWAY` channel (the policy's first). The
   * protected entries in its write grants are recorded first, for the scan when it ends.
   */
  startAttempt(attempt: Attempt, policy: SandboxPolicy, request: LaunchRequest, limits: AttemptLimits = {}): ChildProcess {
    if (this.halted) throw new AasFailure('denied.revoked', 'Everything was stopped; resume before starting anything.', {});
    if (policy.channels[0] !== GATEWAY) throw new AasFailure('usage.invalid_argument', 'An attempt\'s first channel is its gateway.', { channels: policy.channels });
    if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/.test(attempt.id)) throw new AasFailure('usage.invalid_argument', 'An attempt id is plain letters, digits and . _ -.', {});
    if (this.attempts.has(attempt.id)) throw new AasFailure('conflict.live_attempt_exists', 'That attempt is already running.', { attempt: attempt.id });
    const busy = this.runningOnMachine();
    if (busy >= this.maxAgents()) throw new AasFailure('unavailable.sentinel', 'The machine is already running as many agents as it may; try again when one ends.', { running: busy, limit: this.maxAgents() });
    this.checkSystemRoots(policy);
    this.checkProtected(policy);
    // The contract's write grants, not just the sandbox's: its tools may write there too (§27).
    const scanRoots = this.checkContract(attempt, policy);
    // Autonomous work needs Standard isolation (decision log §42).
    checkPreset(this.live(attempt.contract).preset, this.options.isolation ?? 'basic');
    // No new attempt buys more spend once a budget above it is spent.
    const spent = this.budgets(attempt.id, attempt.contract, this.now()).find((b) => b.used.microUnits >= b.budget.microUnits);
    if (spent !== undefined) throw new AasFailure('denied.budget_exceeded', `The ${spent.scope} budget is spent.`, { scope: spent.scope });
    // Keyed by project too: in Standard mode one agent host serves every project's attempts.
    this.hands.baseline(`${this.projectId}/${attempt.id}`, scanRoots);
    const args = helperArguments(this.options.platform, policy, request);
    audited(this.options.db, this.now(), { event: 'attempt.started', attempt: attempt.id, contract: attempt.contract }, () => undefined);
    const child = this.hands.spawn(args, ['ignore', 'pipe', 'pipe'], policy, ['pipe', ...policy.channels.slice(1).map(() => 'pipe' as const)]);
    const gateway = child.stdio[3] as Duplex;
    // Only a record that was open when it started can later say it is over (a re-run of a closed id says nothing).
    const running: Running = { attempt, child, policy, scanRoots, tools: new Set(), cleanups: [], openAtStart: !this.recordSaysOver(attempt.id), ...(limits.diskBytes === undefined ? {} : { watch: this.watchDisk(attempt.id, [...scanRoots, policy.tmp], limits.diskBytes, limits) }) };
    this.attempts.set(attempt.id, running);
    this.contractFor.set(attempt.id, attempt.contract);
    const cluster = this.options.cluster;
    // Recorded once its process exists (at once here; when the agent host has started it, in Standard mode).
    const record = (): void => {
      if (cluster === undefined || child.pid === undefined) return;
      try {
        recordProcess(cluster.machine, this.projectId, attempt.id, cluster.node, child.pid, processStart(child.pid));
      } catch {
        // Without the record a dead node's attempt is stopped by its parent-death signal (Linux) only.
      }
    };
    if (child.pid !== undefined) record();
    else child.once('spawn', record);
    serveLines(gateway, gateway, (r) => this.gateway(attempt, r), undefined, undefined, this.recordRefusal('gateway', attempt.id));
    child.on('exit', (code) => {
      const done = this.end(attempt.id, code);
      this.ending.add(done);
      void done.finally(() => this.ending.delete(done));
    });
    return child;
  }

  /** Measures an attempt's writable trees on a timer and stops it once it has added more than `allowance`. */
  private watchDisk(id: string, trees: readonly string[], allowance: number, limits: AttemptLimits): NodeJS.Timeout {
    const start = this.hands.diskBytes(trees);
    // Awaited at each check; a first measure that fails counts as over then.
    start.catch(() => undefined);
    let checking = false;
    const timer = setInterval(() => {
      const running = this.attempts.get(id);
      if (running === undefined || checking) return;
      checking = true;
      void (async () => {
        let over = true;
        try {
          over = (await this.hands.diskBytes(trees, limits.maxEntries)) - (await start) > allowance;
        } catch {
          // Too large to measure counts as over.
        }
        if (over && this.attempts.get(id) === running) {
          running.stoppedFor = 'disk';
          this.hands.stop(running.child);
        }
      })().finally(() => {
        checking = false;
      });
    }, limits.checkMs ?? 1000);
    timer.unref();
    return timer;
  }


  /**
   * An attempt runs only under its own task contract: stored, signed and verified, bound to this attempt,
   * neither revoked nor expired, and covering every grant the sandbox policy makes.
   */
  /**
   * System roots are read-only grants outside the contract (the OS, a runtime, an agent's own install), so
   * none may be the whole disk or hold the project, the Sentinel's state or the human's home: an install
   * found at `~/bin/agent` must not turn into a grant on all of `~`.
   */
  private checkSystemRoots(policy: SandboxPolicy): void {
    const holds = (root: string, p: string): boolean => p === root || p.startsWith(root.endsWith('/') ? root : `${root}/`);
    const guarded = [policy.projectRoot, ...homeFolders(), ...this.protectedRoots()];
    for (const root of policy.system) {
      if (root === '/' || guarded.some((g) => holds(root, g))) throw new AasFailure('denied.outside_authority', 'A system grant may not hold the project, the Sentinel\'s state or the home folder.', { root });
    }
  }

  /** The Sentinel's own state, and the machine's state, keys and models: no read or write grant may reach them. */
  private protectedRoots(): string[] {
    return [...(existsSync(this.options.stateDir) ? [realpathSync(this.options.stateDir)] : []), ...(this.options.protectedRoots ?? [])];
  }

  private checkProtected(policy: SandboxPolicy): void {
    const holds = (root: string, p: string): boolean => p === root || p.startsWith(root.endsWith('/') ? root : `${root}/`);
    for (const root of [...policy.read, ...policy.write]) {
      if (this.protectedRoots().some((g) => holds(root, g) || holds(g, root))) throw new AasFailure('denied.outside_authority', 'An attempt may not reach the Sentinel\'s own state, keys or models.', { root });
    }
  }

  /** Checks the attempt's contract and returns its write grants: the trees every scan of the attempt covers. */
  private checkContract(attempt: Attempt, policy: SandboxPolicy): readonly CanonicalPath[] {
    const signed = loadContract(this.options.db, attempt.contract, this.options.custody.verifyKeys('contract.award'));
    const c = signed.contract;
    const refuse = (why: string): never => {
      throw new AasFailure('denied.outside_authority', `The attempt cannot start: ${why}.`, { attempt: attempt.id, contract: attempt.contract });
    };
    if (c.kind !== 'task' || signed.binding === undefined || !('attempt' in signed.binding) || signed.binding.attempt !== attempt.id) refuse('its contract is not a task contract bound to this attempt');
    if (isRevoked(this.options.db, c.id)) throw new AasFailure('denied.revoked', 'The attempt cannot start: its contract has been revoked.', { contract: c.id });
    if (c.expiresAt !== null && Date.parse(this.now()) >= Date.parse(c.expiresAt)) refuse('its contract has expired');
    // The whole chain above it too: a supervision lease that lapsed ends its tasks (§13).
    const { authority } = this.live(c.id);
    if (!pathsSubset(policy.read, authority.files.read) || !pathsSubset(policy.write, authority.files.write)) refuse('the sandbox would grant more than its contract');
    return authority.files.write;
  }

  /**
   * An attempt's leading process exited: kill the rest of its group, wait until none is left, then scan its
   * write grants and quarantine any protected entry it created. Any such entry fails the attempt.
   */
  private async end(id: string, code: number | null = null): Promise<void> {
    const running = this.attempts.get(id);
    if (running === undefined) return;
    const pid = running.child.pid;
    if (running.watch !== undefined) clearInterval(running.watch);
    running.ended = true;
    this.hands.stop(running.child);
    try {
      withdrawRequests(this.options.db, { attempt: id }, 'The attempt ended.', this.now());
    } catch {
      // A locked database leaves them pending; any decision on them is refused, since the attempt is gone.
    }
    for (const c of running.cleanups) {
      try {
        c();
      } catch {
        // A cleanup that fails must not keep the attempt from being scanned.
      }
    }
    for (const t of running.tools) this.hands.stop(t);
    const tools = [...running.tools].map((t) => t.pid);
    // Off the list at once: its group is already being killed, and status should not show it as running.
    this.attempts.delete(id);
    try {
      if (this.options.cluster !== undefined) forgetProcess(this.options.cluster.machine, this.projectId, id);
    } catch {
      // A stale record is harmless: its start time no longer matches any process.
    }
    // Tools write under the same grants, so the scan waits for them as well as for the attempt.
    const gone = (await Promise.all([pid, ...tools].map((p) => (p === undefined ? Promise.resolve(true) : this.hands.gone(p))))).every(Boolean);
    let result: AttemptEnd;
    let changes: readonly FileChange[] = [];
    try {
      const f = await this.hands.finish(`${this.projectId}/${id}`, gone, running.policy.projectRoot, join(running.policy.projectRoot, '.aas', 'quarantine', id));
      changes = f.changes ?? [];
      result = f.scanFailed ? { attempt: id, quarantined: [], unmoved: [], failed: true, review: [], scanFailed: true }
        : { attempt: id, quarantined: f.quarantined, unmoved: f.unmoved, failed: f.created || !gone, review: [] };
      // A review that could not be made fails the attempt; it never costs the quarantine.
      result = f.review === undefined ? { ...result, failed: true } : { ...result, review: f.review };
    } catch {
      result = { attempt: id, quarantined: [], unmoved: [], failed: true, review: [], scanFailed: true };
    }
    if (running.stoppedFor !== undefined) result = { ...result, failed: true, stoppedFor: running.stoppedFor };
    try {
      audited(this.options.db, this.now(), { event: 'attempt.ended', attempt: id, quarantined: [...result.quarantined], unmoved: [...result.unmoved], failed: result.failed, stoppedFor: result.stoppedFor ?? null, review: result.review.map((f) => ({ ...f })), ...(result.scanFailed === true ? { scanFailed: true } : {}) }, () => undefined);
      // Its record, if it is one the Sentinel tracks: how it ended decides whether it may be retried (§18). An
      // attempt whose grants could not be scanned is a policy violation, never retried: what it left is not
      // trusted, and the human is told (security review, 2026-11-28).
      const outcome: AttemptOutcome = result.quarantined.length > 0 || result.unmoved.length > 0 || result.scanFailed === true ? 'policy_violation'
        : running.stopped === true || result.stoppedFor !== undefined ? 'reaped'
        : code === 0 && !result.failed ? 'succeeded' : 'failed_retryable';
      const place = attemptPlace(this.options.db, id);
      // What it changed, for the console's diffs; kept only for attempts the Sentinel records.
      // How many files it could not look at goes in the record, so the console says the list is not whole.
      const files = changes.filter((c) => c.change !== 'unexamined');
      const left = Number(changes.find((c) => c.change === 'unexamined')?.after ?? 0);
      if (place !== undefined && (files.length > 0 || left > 0)) {
        audited(this.options.db, this.now(), { event: 'attempt.changes', attempt: id, files: files.length, ...(left > 0 ? { unexamined: left } : {}) }, () => {
          for (const c of files) this.options.db.prepare('INSERT INTO attempt_changes (attempt, path, change, before, after) VALUES (?, ?, ?, ?, ?) ON CONFLICT DO NOTHING').run(id, c.path, c.change, c.before, c.after);
        });
      }
      if (place !== undefined && liveAttempt(this.options.db, place.task) === id) {
        closeAttempt(this.options.db, id, outcome, this.now());
        // The harness's own record that this attempt succeeded: evidence that can corroborate a goal (§17).
        if (outcome === 'succeeded') recordEvidence(this.options.db, { id: `${id}:ended`, group: place.group, task: place.task, provenance: 'harness', kind: 'harness_record', ref: id }, this.now());
        result = { ...result, outcome };
      }
    } catch {
      // The database may be locked or corrupt; the attempt is over either way.
    }
    this.options.onAttemptEnd?.(result);
    for (const listen of this.endListeners) {
      try {
        listen(result);
      } catch {
        // One listener's failure must not keep the others from hearing.
      }
    }
  }

  private gateway(attempt: Attempt, r: Request): Json | Promise<Json> {
    switch (r.op) {
      case 'call':
        return this.callTool(attempt.id, r.tool, r.args ?? null);
      case 'hello':
        return { attempt: attempt.id, protocol: 1 };
      case 'redeem': {
        const { token, tool, scope } = r as unknown as { token: CapabilityToken | null; tool: string; scope: Json };
        if (typeof tool !== 'string' || token === null || typeof token !== 'object') throw new AasFailure('usage.invalid_argument', 'A redemption names a token, a tool and a scope.', {});
        if (token.contract !== attempt.contract) throw new AasFailure('denied.token_invalid', 'The token is not valid here: it was issued under another contract.', {});
        if (isRevoked(this.options.db, attempt.contract)) throw new AasFailure('denied.revoked', 'The contract this attempt runs under has been revoked.', { contract: attempt.contract });
        const now = this.now();
        checkToken(token, { project: this.projectId, attempt: attempt.id, tool, scope, now, sentinelKey: this.options.custody.verifyKeys('token') });
        redeemToken(this.options.db, token.nonce, now);
        return { redeemed: token.nonce };
      }
      default:
        throw new AasFailure('usage.unknown_command', 'Unknown gateway operation.', { op: r.op });
    }
  }

  /**
   * One tool call (§25, §27): the attempt's contract must grant this tool version and contain its declared
   * authority; a single-use token is minted, issued and redeemed for exactly this call; the tool's code on
   * disk must match its manifest byte for byte; then it runs in its own sandbox with only what it declared,
   * no network and no channels, tracked under the attempt so stop and revoke reach it.
   */
  async callTool(attemptId: string, tool: Json | undefined, args: Json): Promise<Json> {
    const running = this.attempts.get(attemptId);
    const attempt = running?.attempt;
    const ref = typeof tool === 'string' ? parseToolRef(tool) : undefined;
    if (running === undefined || attempt === undefined || ref === undefined) throw new AasFailure('usage.invalid_argument', 'A call names a granted tool as lineage@version, from a running attempt.', {});
    const name = `${ref.lineage}@${String(ref.version)}`;
    if (Buffer.byteLength(canonicalise(args)) > MAX_TOOL_ARGS) throw new AasFailure('usage.invalid_argument', 'A tool call\'s arguments are at most 64 KiB.', { limit: MAX_TOOL_ARGS });
    this.stillLive(running);
    const m = grantedTool(this.options.db, attempt.contract, ref.lineage, ref.version);
    const live = this.live(attempt.contract);
    if (!authorityWithin(m.spec.declared, live.authority)) throw new AasFailure('denied.outside_authority', 'The tool declares more than this contract holds.', { tool: name });
    if (live.preset === 'observe') await this.approved(running, m, name, args);
    // Again after any wait: the attempt may have ended, been stopped or revoked, or its contract expired.
    this.stillLive(running);
    const now = this.now();
    const token = mintToken({ project: this.projectId, contract: attempt.contract, attempt: attempt.id, tool: name, scope: callScope(m, args), now }, this.options.custody);
    issueToken(this.options.db, token);
    checkToken(token, { project: this.projectId, attempt: attempt.id, tool: name, scope: callScope(m, args), now, sentinelKey: this.options.custody.verifyKeys('token') });
    redeemToken(this.options.db, token.nonce, now);
    const dir = await this.hands.stageTool(m);
    const node = realpathSync(process.execPath);
    const tmp = await this.hands.toolTmp();
    try {
      return await this.runTool(running, m, dir, node, tmp, args);
    } finally {
      // Off the event loop, and never a reason to lose the tool's answer: a tool can leave a great many files, and
      // removing them in one go would stall every sweep, renewal and gateway on this node (security review, 2026-11-28).
      void rm(tmp, { recursive: true, force: true }).catch(() => undefined);
    }
  }

  /**
   * What a contract confers right now (decision log §50): its own effective authority, provided it and every
   * contract above it verify, none is revoked or expired, and each holds what it passed down; and the
   * preset, which comes from the human's root grant only (`observe`: a human approves every action). Read
   * afresh at the start of an attempt, at each call and before each tool launches.
   */
  live(contractId: string): { authority: Authority; preset: Preset } {
    const key = this.options.custody.verifyKeys('contract.award');
    const now = Date.parse(this.now());
    if (isRevoked(this.options.db, contractId)) throw new AasFailure('denied.revoked', 'The contract or one above it has been revoked.', { contract: contractId });
    const chain: Contract[] = [];
    for (let id: string | null = contractId; id !== null; ) {
      const c: Contract = loadContract(this.options.db, id, key).contract;
      if (c.expiresAt !== null && now >= Date.parse(c.expiresAt)) throw new AasFailure('denied.revoked', `The contract ${c.id === contractId ? 'this attempt runs under' : 'above this attempt'} has expired.`, { contract: c.id });
      // Suspended, replaced by a renewal, or fulfilled: no longer a contract anyone works under.
      const status = contractStatus(c, this.options.db.prepare('SELECT contract, status, at FROM contract_status_changes WHERE contract = ?').all(c.id) as StatusChange[], timestamp(new Date(now).toISOString()));
      // A root grant replaced by a library install (§32) stands for the root grant in force, which only adds
      // to it: what was within the old one is within the new one, so running work carries on.
      const successor = c.kind === 'root' && status === 'superseded' ? rootSuccessor(this.options.db, c.id) : undefined;
      if (successor !== undefined) {
        const current = loadContract(this.options.db, successor, key).contract;
        // The root grant in force must itself be in force: not revoked, suspended or replaced.
        const currentStatus = contractStatus(current, this.options.db.prepare('SELECT contract, status, at FROM contract_status_changes WHERE contract = ?').all(current.id) as StatusChange[], timestamp(new Date(now).toISOString()));
        if (currentStatus !== 'active' || isRevoked(this.options.db, current.id)) throw new AasFailure('denied.revoked', `The root grant in force is ${currentStatus === 'active' ? 'revoked' : currentStatus}.`, { contract: current.id });
        if (!authorityWithin(effectiveAuthority(c), effectiveAuthority(current))) throw new AasFailure('denied.outside_authority', 'The root grant in force holds less than the one it replaced.', { contract: successor });
        chain.push(current);
        id = null;
        continue;
      }
      if (status !== 'active') throw new AasFailure('denied.revoked', `The contract ${c.id === contractId ? 'this attempt runs under' : 'above this attempt'} is ${status}.`, { contract: c.id, status });
      chain.push(c);
      id = c.parent;
      if (chain.length > 32) throw new AasFailure('integrity.hash_mismatch', 'The contract chain is too deep.', { contract: contractId });
    }
    const [first] = chain;
    const root = chain.at(-1);
    if (first === undefined || root?.kind !== 'root') throw new AasFailure('integrity.hash_mismatch', 'The contract chain does not end at a root grant.', { contract: contractId });
    const authority = effectiveAuthority(first);
    for (const above of chain.slice(1)) {
      if (!authorityWithin(authority, effectiveAuthority(above))) throw new AasFailure('denied.outside_authority', 'A contract holds more than the one above it.', { contract: first.id, above: above.id });
    }
    return { authority, preset: root.preset ?? 'supervised' };
  }

  /**
   * Refuses unless this exact attempt is still running, not stopped, its contract neither revoked nor
   * expired. Checked before a call and again just before its tool launches, with nothing awaited between
   * that check and adding the tool to the attempt, so `end()` either sees the tool or the call is refused.
   */
  private stillLive(running: Running): void {
    const { attempt } = running;
    if (this.halted) throw new AasFailure('denied.revoked', 'Everything was stopped.', {});
    if (running.ended || this.attempts.get(attempt.id) !== running) throw new AasFailure('denied.revoked', 'The attempt is no longer running.', { attempt: attempt.id });
    this.live(attempt.contract);
  }

  private async runTool(running: Running, m: ToolManifest, dir: string, node: string, tmp: string, args: Json): Promise<Json> {
    const policy: SandboxPolicy = {
      projectRoot: running.policy.projectRoot,
      read: m.spec.declared.files.read,
      write: m.spec.declared.files.write,
      system: [...running.policy.system, canonicalPath(dir), canonicalPath(dirname(dirname(node)))],
      devices: running.policy.devices,
      tmp: canonicalPath(tmp),
      env: { PATH: '/usr/bin:/bin', TMPDIR: tmp },
      limits: running.policy.limits,
      channels: [],
    };
    const args0 = helperArguments(this.options.platform, policy, { program: canonicalPath(node), args: [join(dir, m.spec.source.entrypoint)], cwd: running.policy.projectRoot });
    this.stillLive(running);
    const child = this.hands.spawn(args0, ['pipe', 'pipe', 'ignore'], policy);
    running.tools.add(child);
    const result = await new Promise<Json>((resolve) => {
      let out = '';
      let over = false;
      let done = false;
      const finish = (code: number | null): void => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        clearTimeout(hard);
        resolve({ exitCode: code, output: out, truncated: over });
      };
      const limit = this.options.toolTimeoutMs ?? TOOL_TIMEOUT_MS;
      const timer = setTimeout(() => this.hands.stop(child), limit);
      // A descendant holding the output open must not hold the call open: give up a little after the kill.
      const hard = setTimeout(finish, limit + 5000, null);
      // A tool that exits without reading its input, or a pipe that breaks, is the tool's failure, never the Sentinel's.
      child.on('error', () => {
        finish(null);
      });
      child.stdin?.on('error', () => undefined);
      child.stdout?.on('error', () => undefined);
      child.stdout?.setEncoding('utf8');
      child.stdout?.on('data', (d: string) => {
        if (out.length + d.length > MAX_TOOL_OUTPUT) {
          over = true;
          this.hands.stop(child);
        } else out += d;
      });
      child.on('close', (code) => {
        finish(code);
      });
      child.stdin?.end(JSON.stringify(args));
    });
    running.tools.delete(child);
    try {
      audited(this.options.db, this.now(), { event: 'tool.ran', attempt: running.attempt.id, tool: `${m.lineage}@${String(m.version)}`, exitCode: (result as { exitCode: number | null }).exitCode, outputHash: fingerprint('record/tool_output', (result as { output: string }).output) }, () => undefined);
    } catch {
      // The result is still the caller's; the record is evidence, and a locked database must not lose the run.
    }
    return result;
  }

  /**
   * At `observe`, a tool call waits for the human (§30): it becomes an approval request showing exactly
   * what will run, with what reach and which arguments, and proceeds only on a decision signed by this
   * Sentinel that cites that request's hash. A denial, a timeout, a stop or a revocation refuses the call.
   */
  private async approved(running: Running, m: ToolManifest, name: string, args: Json): Promise<void> {
    await this.waitForHuman(running, 'call', { scope: callScope(m, args) }, [
      `Attempt ${running.attempt.id} asks to run the tool ${name}.`,
      `Code: ${toolHash(m.spec)}`,
      `It may read: ${m.spec.declared.files.read.join(', ') || 'nothing'}`,
      `It may write: ${m.spec.declared.files.write.join(', ') || 'nothing'}`,
      'Arguments:',
    ], args);
  }

  /**
   * Files an approval request showing `lines` and then `shown` (pretty-printed, at most 40 lines), and waits
   * for a decision signed by this Sentinel over that request's hash. Anything else refuses.
   */
  private async waitForHuman(running: Running, kind: 'call' | 'action', subject: Json, lines: readonly string[], shown: Json): Promise<void> {
    const { attempt } = running;
    // The human must see every argument: input too long to show in full is refused, never cut.
    const more = JSON.stringify(shown, null, 2).split('\n');
    const full = [...lines, ...more, `Input hash: ${fingerprint('record/approval_input', shown)}`].join('\n');
    if (more.length > 40 || cleanView(full) !== full || full.length >= MAX_VIEW) {
      throw new AasFailure('usage.invalid_argument', 'At observe every argument is shown to the human; this input is too long, or holds characters that cannot be shown.', {});
    }
    // A fresh nonce in the subject: identical requests made at once are never merged, so one approval allows one run.
    const nonce = randomBytes(8).toString('hex');
    const id = addRequest(this.options.db, {
      id: `${kind}-${attempt.id}-${nonce}`, projectId: this.projectId, subject: { attempt: attempt.id, kind, nonce, ...(subject as Record<string, Json>) }, view: full,
      requestedBy: { attempt: attempt.id }, requestedAt: this.now(), preset: 'observe',
    });
    const stored = request(this.options.db, id);
    const deadline = Date.now() + (this.options.approvalTimeoutMs ?? APPROVAL_TIMEOUT_MS);
    for (;;) {
      const d = decision(this.options.db, id);
      if (d !== undefined) {
        if (stored === undefined || d.requestHash !== stored.hash || !verifyDecision(d, this.options.custody.verifyKeys('approval.decision'))) throw new AasFailure('integrity.signature_invalid', 'The decision on this request does not verify.', { request: id });
        if (d.decision !== 'approve') throw new AasFailure('denied.not_approved', 'The human did not approve this.', { request: id });
        return;
      }
      if (this.halted || !this.attempts.has(attempt.id) || isRevoked(this.options.db, attempt.contract)) throw new AasFailure('denied.revoked', 'The attempt was stopped while this waited.', { request: id });
      if (Date.now() > deadline) throw new AasFailure('denied.not_approved', 'No human decided on this in time.', { request: id });
      await new Promise((resolve) => setTimeout(resolve, this.options.approvalPollMs ?? 250));
    }
  }

  /**
   * How many agents may run at once on this machine (§19): as configured, or `auto`, the cores less two,
   * between two and eight, and no more than one per free gigabyte of memory (at least two).
   */
  maxAgents(): number {
    const set = this.options.maxAgents ?? 'auto';
    if (set !== 'auto') return set;
    const byCores = Math.min(8, Math.max(2, availableParallelism() - 2));
    return Math.min(byCores, Math.max(2, Math.floor(freemem() / 2 ** 30)));
  }

  /** The agents running on this machine: every node's, in a cluster. */
  private runningOnMachine(): number {
    const cluster = this.options.cluster;
    if (cluster === undefined) return this.attempts.size;
    try {
      return Math.max(this.attempts.size, (cluster.machine.prepare('SELECT COUNT(*) AS n FROM attempt_processes').get() as { n: number }).n);
    } catch {
      return this.attempts.size;
    }
  }

  /** The contract a running attempt works under, if it is running here. */
  contractOf(attemptId: string): string | undefined {
    return this.attempts.get(attemptId)?.attempt.contract;
  }

  /**
   * Moves a running attempt to a new task contract (after its group's lease renewed): it must be bound to
   * the same attempt, live, and confer no more than the old one did.
   */
  rebind(attemptId: string, contract: string): void {
    const running = this.attempts.get(attemptId);
    if (running === undefined) throw new AasFailure('usage.invalid_argument', 'That attempt is not running here.', { attempt: attemptId });
    const signed = loadContract(this.options.db, contract, this.options.custody.verifyKeys('contract.award'));
    if (signed.binding === undefined || !('attempt' in signed.binding) || signed.binding.attempt !== attemptId) throw new AasFailure('denied.outside_authority', 'The new contract is not bound to this attempt.', { contract });
    // Against what the old contract granted: its lease has just been replaced, so it is no longer live.
    if (!authorityWithin(this.live(contract).authority, effectiveAuthority(loadContract(this.options.db, running.attempt.contract, this.options.custody.verifyKeys('contract.award')).contract))) throw new AasFailure('denied.outside_authority', 'The new contract confers more than the old one.', { contract });
    audited(this.options.db, this.now(), { event: 'attempt.rebound', attempt: attemptId, from: running.attempt.contract, to: contract }, () => undefined);
    running.attempt = { ...running.attempt, contract };
    this.contractFor.set(attemptId, contract);
  }

  /**
   * Whether a model request may be sent on (the relay asks before each): the attempt runs, its contract
   * chain is live (not lapsed, revoked or winding down), and no budget above it is spent.
   */
  admitModelRequest(attemptId: string): void {
    const running = this.attempts.get(attemptId);
    if (this.halted || running === undefined || running.stopped === true) throw new AasFailure('denied.revoked', 'The attempt is not running.', { attempt: attemptId });
    this.live(running.attempt.contract);
    const spent = this.budgets(attemptId, running.attempt.contract, this.now()).find((b) => b.used.microUnits >= b.budget.microUnits);
    if (spent !== undefined) throw new AasFailure('denied.budget_exceeded', `The ${spent.scope} budget is spent.`, { scope: spent.scope });
  }

  /** The budgets above an attempt (its task's, its group's, the day's) and what each has used. */
  private budgets(attemptId: string, contract: string, at: Timestamp): { scope: 'task' | 'group' | 'day'; mark: string; budget: Money; used: Money }[] {
    const db = this.options.db;
    const place = attemptPlace(db, attemptId);
    if (place === undefined) return [];
    const key = this.options.custody.verifyKeys('contract.award');
    const task = loadContract(db, contract, key).contract;
    const day = at.slice(0, 10);
    const all: { scope: 'task' | 'group' | 'day'; mark: string; budget: Money | undefined; spent: (c: string) => Money }[] = [
      { scope: 'task', mark: `task:${place.task}`, budget: task.limits.budget, spent: (c) => taskSpend(db, place.task, c) },
      { scope: 'group', mark: `group:${place.group}`, budget: task.parent === null ? undefined : loadContract(db, task.parent, key).contract.limits.budget, spent: (c) => groupSpend(db, place.group, c) },
      { scope: 'day', mark: `day:${day}`, budget: this.options.dailyBudget, spent: (c) => spendSince(db, timestamp(`${day}T00:00:00.000Z`), c) },
    ];
    return all.flatMap((b) => (b.budget === undefined ? [] : [{ scope: b.scope, mark: b.mark, budget: b.budget, used: b.spent(b.budget.currency) }]));
  }

  /** The preset the human's root grant sets above this contract. */
  presetFor(contract: string): Preset {
    return this.live(contract).preset;
  }

  /** Keeps one relay record (the hash and size of a model request, and its status) as evidence of the attempt's traffic. */
  recordModelRequest(attemptId: string, r: { readonly at: string; readonly path: string; readonly bytes: number; readonly sha256: string; readonly status: number; readonly model?: string; readonly usage?: { readonly input: number; readonly output: number; readonly cacheWrite?: number; readonly cacheRead?: number; readonly estimated?: true } | null }): void {
    try {
      audited(this.options.db, this.now(), { event: 'model.request', attempt: attemptId, path: r.path, bytes: r.bytes, sha256: r.sha256, status: r.status }, () => undefined);
    } catch {
      // Evidence, not control: a locked database must not break the agent's model call.
    }
    // Requests with no usage to speak of (a vendor's own API, such as Cursor's) are not charged here.
    if (r.usage === undefined) return;
    try {
      this.charge(attemptId, r.model, r.usage);
    } catch (e) {
      this.overBudget(attemptId, e instanceof AasFailure ? e.message : 'The spend could not be recorded.');
    }
  }

  /**
   * Charges one model request to the ledger and checks the budgets (§18, decision log §53): the task's (its
   * contract's budget, across all its attempts), the group's (its supervision contract's) and the day's. A
   * request whose usage cannot be read, or whose model has no price the human approved, stops the work. A
   * warning is recorded at `warnAt` of a budget, once.
   */
  private charge(attemptId: string, model: string | undefined, usage: { readonly input: number; readonly output: number; readonly cacheWrite?: number; readonly cacheRead?: number; readonly estimated?: true } | null): void {
    const db = this.options.db;
    const place = attemptPlace(db, attemptId);
    // Charged from the contract it ran under, even when the reply comes after the attempt ended.
    const contract = this.contractFor.get(attemptId);
    if (place === undefined || contract === undefined) return;
    if (usage === null) throw new AasFailure('denied.budget_exceeded', 'The model request\'s usage could not be read, so it cannot be counted.', { attempt: attemptId });
    const price = model === undefined ? undefined : priceOf(db, model);
    if (price === undefined) throw new AasFailure('denied.budget_exceeded', 'The model has no price you approved, so its use cannot be counted.', { model: model ?? null });
    const at = this.now();
    // No currency conversion, ever: a model priced in a currency some budget above it is not in stops the work, so
    // its spend is never left uncounted (docs/specs/money.md).
    const other = this.budgets(attemptId, contract, at).find((b) => b.budget.currency !== price.inputPerMTok.currency);
    if (other !== undefined) throw new AasFailure('denied.currency_mismatch', `The model is priced in ${price.inputPerMTok.currency}, but the ${other.scope} budget is in ${other.budget.currency}.`, { model: price.model });
    recordSpend(db, { attempt: attemptId, model: price.model, inputTokens: usage.input, outputTokens: usage.output, cacheWriteTokens: usage.cacheWrite ?? 0, cacheReadTokens: usage.cacheRead ?? 0, price }, at);
    for (const { scope, mark, budget, used } of this.budgets(attemptId, contract, at)) {
      if (!moneyWithin(used, budget)) throw new AasFailure('denied.budget_exceeded', `The ${scope} budget is spent.`, { scope });
      if (used.microUnits * 100n >= budget.microUnits * BigInt(this.options.warnAtPercent ?? 80) && !this.warned.has(mark)) {
        this.warned.add(mark);
        audited(db, at, { event: 'budget.warned', scope, attempt: attemptId, spent: used.microUnits.toString(), budget: budget.microUnits.toString(), currency: budget.currency }, () => undefined);
      }
    }
    // Its true usage never arrived: it was charged at the most it could have cost, and the work stops (§53).
    if (usage.estimated === true) throw new AasFailure('denied.budget_exceeded', 'A model reply was cut short, so it was charged at the most it could have cost.', { attempt: attemptId });
  }

  /** Stops an attempt that went over a budget and asks the human, who decides in every preset (§18). */
  private overBudget(attemptId: string, why: string): void {
    this.stopWhere((a) => a.id === attemptId);
    try {
      audited(this.options.db, this.now(), { event: 'budget.exceeded', attempt: attemptId, why }, () => undefined);
      addRequest(this.options.db, {
        id: `budget-${attemptId}-${randomBytes(6).toString('hex')}`, projectId: this.projectId, subject: { attempt: attemptId, ask: 'exceed a budget' },
        view: cleanView(`Attempt ${attemptId} was stopped: ${why}\nAllow more spend?`), requestedBy: { sentinel: true }, requestedAt: this.now(), preset: 'supervised',
      });
    } catch {
      // The attempt is stopped either way.
    }
  }

  /** Hears every attempt's end, after it has been scanned and recorded (supervisors listen here). */
  onAttemptEnded(listen: (e: AttemptEnd) => void): () => void {
    this.endListeners.add(listen);
    return () => {
      this.endListeners.delete(listen);
    };
  }

  /** Runs `cleanup` when the attempt ends (at once if it is not running), such as closing its relay. */
  onEnd(attemptId: string, cleanup: () => void): void {
    const running = this.attempts.get(attemptId);
    if (running === undefined || running.ended === true) cleanup();
    else running.cleanups.push(cleanup);
  }

  /**
   * The hook bridge (§30): the boxed agent's own hook system asks here before each built-in action. At
   * `observe` a human decides each one; otherwise the action is allowed and recorded in the audit log by
   * the hash of its input, as evidence of what the agent did. Malformed reports and stopped attempts are
   * refused. The sandbox bounds the agent either way: this adds per-action checks, it does not replace them.
   */
  hookBridge(attemptId: string): { check: (action: Json) => Promise<{ allow: boolean; reason: string }> } {
    return {
      check: async (action) => {
        const running = this.attempts.get(attemptId);
        const a = action !== null && typeof action === 'object' && !Array.isArray(action) ? (action as Record<string, Json>) : {};
        const tool = typeof a.tool === 'string' && /^[A-Za-z0-9_.:-]{1,64}$/.test(a.tool) ? a.tool : undefined;
        if (running === undefined || this.halted) return { allow: false, reason: 'The attempt is not running.' };
        if (tool === undefined) return { allow: false, reason: 'An action names the agent\'s tool in letters, digits and . _ : -.' };
        const input = a.input ?? null;
        try {
          // What the action is (deterministic code), and what that needs under the human's preset.
          const command = input !== null && typeof input === 'object' && !Array.isArray(input) ? (input as Record<string, Json>).command ?? (input as Record<string, Json>).cmd : undefined;
          const kind = typeof command === 'string' ? classifyCommand(command) : 'any';
          const need = needsHuman(kind, this.live(running.attempt.contract).preset);
          if (need === 'ask' || (need === 'notify' && !this.policyMayApprove(attemptId))) {
            await this.waitForHuman(running, 'action', { tool, input, kind }, [`Attempt ${running.attempt.id}'s agent asks to use its own tool ${tool}${kind === 'any' ? '' : ` (${kind.replaceAll('_', ' ')})`}.`, 'Input:'], input);
            return { allow: true, reason: 'Approved.' };
          }
          const event = need === 'notify' ? 'action.approved_by_policy' : 'action.reported';
          audited(this.options.db, this.now(), { event, attempt: attemptId, tool, kind, inputHash: fingerprint('record/hook_action', input), ...(need === 'notify' ? { policy: POLICY_VERSION } : {}) }, () => undefined);
          return { allow: true, reason: need === 'notify' ? 'Approved by the Sentinel\'s policy; the human is told.' : 'Recorded.' };
        } catch (e) {
          return { allow: false, reason: e instanceof AasFailure ? e.message : 'The action could not be checked.' };
        }
      },
    };
  }

  /**
   * Whether the Sentinel's own policy may approve one more `notify` action for this attempt (autonomous
   * preset): at most `POLICY_APPROVALS_PER_HOUR` an hour, after which the human decides.
   */
  private policyMayApprove(attemptId: string): boolean {
    const now = Date.parse(this.now());
    const recent = (this.policyApprovals.get(attemptId) ?? []).filter((t) => now - t < 60 * 60_000);
    if (recent.length >= POLICY_APPROVALS_PER_HOUR) return false;
    this.policyApprovals.set(attemptId, [...recent, now]);
    return true;
  }

  /**
   * The attempt's granted tools as a boxed agent sees them over MCP (§30): `lineage@version` becomes
   * `lineage_v<version>` with dots as underscores and an installed tool's colons as double underscores
   * (`lib:novelist:fmt` is `lib__novelist__fmt_v1`), since model APIs allow only letters, digits, `_` and `-`
   * in a function name. Names that would collide or run too long are left out rather than guessed between;
   * those tools stay callable through the gateway. Every call goes through `callTool`, and every refusal
   * or failure comes back as a tool error the model can read, never as a crash of the bridge.
   */
  toolBridge(attemptId: string): { list: () => { name: string; description: string }[]; call: (name: string, args: Json) => Promise<{ isError: boolean; text: string }> } {
    const names = (): Map<string, ToolManifest> => {
      const running = this.attempts.get(attemptId);
      if (running === undefined) return new Map();
      const all = new Map<string, ToolManifest[]>();
      for (const m of grantedTools(this.options.db, running.attempt.contract)) {
        const n = `${m.lineage.replaceAll('.', '_').replaceAll(':', '__')}_v${String(m.version)}`;
        all.set(n, [...(all.get(n) ?? []), m]);
      }
      return new Map([...all].flatMap(([n, ms]) => (ms.length === 1 && ms[0] !== undefined && n.length <= 64 ? [[n, ms[0]] as const] : [])));
    };
    return {
      list: () => [...names()].map(([name, m]) => ({ name, description: m.spec.description })),
      call: async (name, args) => {
        try {
          const m = names().get(name);
          if (m === undefined) return { isError: true, text: 'No granted tool has that name.' };
          const r = (await this.callTool(attemptId, `${m.lineage}@${String(m.version)}`, args)) as { exitCode: number | null; output: string; truncated: boolean };
          return { isError: r.exitCode !== 0 || r.truncated, text: r.truncated ? `${r.output}\n[output cut at ${String(MAX_TOOL_OUTPUT)} bytes]` : r.output };
        } catch (e) {
          return { isError: true, text: e instanceof AasFailure ? e.message : 'The tool call failed.' };
        }
      },
    };
  }



  /** Kills every attempt's whole process group at once. Touches nothing but memory. */
  stopAll(): number {
    return this.stopWhere(() => true);
  }

  /** Waits until every attempt that has ended has been scanned and recorded. */
  async settled(): Promise<void> {
    await Promise.all([...this.ending]);
  }

  async close(): Promise<void> {
    if (this.timer !== undefined) clearInterval(this.timer);
    this.leave?.();
    this.leave = undefined;
    await this.ticking;
    await this.catching;
    this.stopAll();
    await this.settled();
    await this.follow(true);
    const nodeServer = this.nodeServer;
    this.nodeServer = undefined;
    if (nodeServer !== undefined) await this.closeServer(nodeServer, join(this.options.stateDir, 'nodes', `${this.options.cluster?.node ?? ''}.sock`));
    if (this.options.engine === undefined) await this.laya?.close();
    this.laya = undefined;
    if (this.lockPath !== undefined) {
      rmSync(this.lockPath, { force: true });
      this.lockPath = undefined;
    }
    // Its own node gives up the lease last, so another node takes over at once.
    await this.ownNode?.close();
    this.ownNode = undefined;
  }
}

/** Creates the directory owner-only, or tightens an existing one; refuses a symlink in its place. */

/**
 * A socket left by a Sentinel that died is removed. A socket that still answers belongs to a running
 * Sentinel, and anything that is not a socket is refused: never two Sentinels on one socket. Only a
 * refused or vanished connection counts as dead; any other failure (a full backlog, a permission error)
 * is treated as alive.
 */
/**
 * Clears a dead Sentinel's socket file, or refuses if a live one answers. With `takeOver` (a node that has
 * just won the lease), a socket that still answers is replaced too: it belongs to a leader that was paused
 * while the lease passed, which steps down the moment it runs again.
 */
async function clearStaleSocket(path: string, takeOver = false): Promise<void> {
  let isSocket: boolean;
  try {
    isSocket = lstatSync(path).isSocket();
  } catch {
    return;
  }
  if (!isSocket) throw new AasFailure('conflict.version_mismatch', 'Something other than a socket is at the control path.', { path });
  const dead = !(await socketAnswers(path));
  if (!dead && !takeOver) throw new AasFailure('conflict.version_mismatch', 'Another Sentinel is already running on this state directory.', { path });
  // A live socket this node takes over is replaced when its own is renamed over it; a dead one is removed.
  if (dead) rmSync(path, { force: true });
}
