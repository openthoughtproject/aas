import type { ChildProcess } from 'node:child_process';
import { spawn } from 'node:child_process';
import { performance } from 'node:perf_hooks';

/**
 * A process the service starts and watches (Phase 9 plan, rulings 1 and 3): the machine's Laya process, and each
 * node. It is ready when it says so over its IPC channel (`{type: 'ready', ...}`) and then says it is alive
 * (`{type: 'alive'}`); silence for `aliveMs` counts as a hang and the process is killed. A process that ends is
 * started again after a delay that doubles up to 30 seconds, and goes back to the first delay only once a start
 * has stayed up for `stableMs`, so one that fails soon after starting is not restarted every second. While Laya is
 * down its questions get no answer, so they go to the human, as with no engine at all. A watchdog that itself ran
 * late, as when the machine slept, has seen nothing, so it starts counting the silence afresh rather than killing
 * processes that were asleep too.
 */

export type SupervisedOptions = {
  /** The program and its arguments, run with this Node; arguments made afresh for each start, if a function. */
  readonly program: string;
  readonly args: readonly string[] | (() => readonly string[]);
  /** The Node that runs it: this one unless a test says otherwise. */
  readonly node?: string;
  /** How long starting may take: for Laya, hashing the weights is most of it. */
  readonly startMs?: number;
  readonly aliveMs?: number;
  readonly restartMs?: number;
  /** How long a start must stay up for the restart delay to go back to `restartMs`. */
  readonly stableMs?: number;
  /** How long it has to end after being asked before it is killed. */
  readonly graceMs?: number;
  readonly log?: (line: string) => void;
  /** What to call it in what it logs: "The Laya process", "Node 2". */
  readonly name?: string;
  /** Told what a ready process had said, when it ends: for tidying up after it. */
  readonly ended?: (said: Ready) => void;
  /** The clock, in milliseconds: `performance.now` unless a test moves time itself. */
  readonly now?: () => number;
};

/** What the process said when it was ready, apart from the type. */
export type Ready = Readonly<Record<string, unknown>>;

export class Supervised {
  private child: ChildProcess | undefined;
  private ready: ChildProcess | undefined;
  private closing = false;
  private delay: number;
  private restartTimer: NodeJS.Timeout | undefined;
  private readonly watchdog: NodeJS.Timeout;
  private lastAlive = 0;
  private readonly now: () => number;
  /** How many times it has been started again. */
  restarts = 0;

  /** What it said the last time it was ready. */
  said: Ready | undefined;

  constructor(private readonly o: SupervisedOptions) {
    this.delay = o.restartMs ?? 1000;
    this.now = o.now ?? (() => performance.now());
    const aliveMs = o.aliveMs ?? 15_000;
    const every = Math.max(10, Math.floor(aliveMs / 3));
    let ticked = this.now();
    this.watchdog = setInterval(() => {
      const now = this.now();
      const late = now - ticked > every * 2;
      ticked = now;
      // Late by more than a tick: the machine slept, or this process was stopped, and the children with it.
      if (late) this.lastAlive = now;
      else if (this.ready !== undefined && now - this.lastAlive > aliveMs) {
        this.log(`${this.name} stopped answering; ending it.`);
        this.ready.kill('SIGKILL');
      }
    }, every);
    this.watchdog.unref();
  }

  /** How long it will wait before its next start, if it ends now. */
  get backoff(): number {
    return this.delay;
  }

  /** The process's id while it runs. */
  get pid(): number | null {
    return this.child?.pid ?? null;
  }

  private log(line: string): void {
    this.o.log?.(line);
  }

  private get name(): string {
    return this.o.name ?? 'The process';
  }

  /** Starts it the first time. A process that fails to start is reported, and nothing is started again. */
  start(): Promise<Ready> {
    return this.launch();
  }

  private launch(): Promise<Ready> {
    const args = typeof this.o.args === 'function' ? this.o.args() : this.o.args;
    const child = spawn(this.o.node ?? process.execPath, [this.o.program, ...args], { stdio: ['ignore', 'inherit', 'inherit', 'ipc'] });
    this.child = child;
    return new Promise<Ready>((resolve, reject) => {
      let failure: string | undefined;
      let isReady = false;
      let said: Ready = {};
      let readyAt = 0;
      const timer = setTimeout(() => {
        failure ??= `${this.name} took too long to start.`;
        child.kill('SIGKILL');
      }, this.o.startMs ?? 300_000);
      child.on('message', (m: unknown) => {
        const msg = (typeof m === 'object' && m !== null ? m : {}) as Record<string, unknown>;
        if (msg.type === 'alive') this.lastAlive = this.now();
        else if (msg.type === 'failed' && typeof msg.message === 'string') failure = msg.message;
        else if (msg.type === 'ready' && !isReady) {
          isReady = true;
          clearTimeout(timer);
          this.ready = child;
          this.lastAlive = this.now();
          readyAt = this.lastAlive;
          said = Object.fromEntries(Object.entries(msg).filter(([k]) => k !== 'type'));
          this.said = said;
          resolve(said);
        }
      });
      child.on('error', (e) => {
        failure ??= e.message;
      });
      child.on('close', (code, signal) => {
        clearTimeout(timer);
        if (this.child === child) this.child = undefined;
        if (this.ready === child) this.ready = undefined;
        if (!isReady) reject(new Error(failure ?? `${this.name} ended before it was ready (${String(code ?? signal)}).`));
        else if (!this.closing) {
          if (this.now() - readyAt >= (this.o.stableMs ?? 60_000)) this.delay = this.o.restartMs ?? 1000;
          this.o.ended?.(said);
          this.log(`${this.name} ended (${String(code ?? signal)}); starting it again.`);
          this.again();
        }
      });
    });
  }

  private again(): void {
    this.restartTimer = setTimeout(() => {
      this.restartTimer = undefined;
      if (this.closing) return;
      this.restarts += 1;
      this.launch().catch((e: unknown) => {
        this.log(`${this.name} did not start again: ${(e as Error).message}`);
        if (!this.closing) this.again();
      });
    }, this.delay);
    this.delay = Math.min(this.delay * 2, 30_000);
  }

  /** Ends it, and starts nothing again. */
  async close(): Promise<void> {
    this.closing = true;
    clearInterval(this.watchdog);
    if (this.restartTimer !== undefined) clearTimeout(this.restartTimer);
    const child = this.child;
    if (child === undefined || child.exitCode !== null || child.signalCode !== null) return;
    await new Promise<void>((resolve) => {
      const hard = setTimeout(() => child.kill('SIGKILL'), this.o.graceMs ?? 5000);
      child.once('close', () => {
        clearTimeout(hard);
        resolve();
      });
      child.kill('SIGTERM');
    });
  }
}
