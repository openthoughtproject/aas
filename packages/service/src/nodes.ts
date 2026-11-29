import { randomBytes } from 'node:crypto';
import { chmodSync, mkdirSync, readdirSync, rmSync } from 'node:fs';
import type { Server, Socket } from 'node:net';
import { createServer } from 'node:net';
import { availableParallelism } from 'node:os';
import { join } from 'node:path';
import { engineProgram } from '@aas/decisions';
import { groupDirectory, serveLines } from '@aas/sentinel';
import { checkDepth, claimSocket } from './host.js';
import type { Isolation } from './mode.js';
import type { SupervisedOptions } from './supervised.js';
import { Supervised } from './supervised.js';

/**
 * The service for the machine (Phase 9 plan, ruling 1): one process that starts the machine's Laya process and
 * several nodes, watches them and starts any that end or stop answering again. The nodes share the machine
 * database; the leading one serves the host's socket and every project's control socket, and when it dies
 * another takes over within a lease period. The service holds `service.sock`, so a second one refuses to start.
 */

/** Three nodes on 4 or more cores, two on 2 or 3, one below; a machine setting may ask for fewer (ruling 2). */
export function nodeCount(cores: number, asked?: number | string): number {
  const fit = cores >= 4 ? 3 : cores >= 2 ? 2 : 1;
  const n = Number(asked ?? Number.NaN);
  return Number.isSafeInteger(n) ? Math.max(1, Math.min(n, fit)) : fit;
}

export type MachineOptions = {
  readonly stateDir: string;
  /** Where the sockets go: the state folder in Basic mode, the run folder in Standard mode. */
  readonly runDir: string;
  /** Standard mode: the human's group, which may enter the run folder. */
  readonly socketGroup?: number;
  readonly nodes: number;
  /** aas-sentinel's own program, run once for each node with `--node` and `args`. */
  readonly program: string;
  readonly args: readonly string[];
  readonly layaDir?: string;
  /** The Laya program; the built one by default. */
  readonly engine?: string;
  readonly startMs?: number;
  readonly aliveMs?: number;
  readonly restartMs?: number;
  readonly stableMs?: number;
  readonly graceMs?: number;
  readonly log?: (line: string) => void;
};

export type Machine = {
  readonly control: string;
  /** Standard when the sockets are for the human's group. */
  readonly isolation: Isolation;
  readonly nodes: number;
  /** Why there is no Laya, when a bundle was named but did not check out. */
  readonly engineProblem: string | undefined;
  /** Each node's process id, while it runs. */
  pids(): (number | null)[];
  close(): Promise<void>;
};

const listen = (srv: Server, path: string): Promise<void> => new Promise<void>((resolve, reject) => {
  srv.once('error', reject);
  srv.listen(path, () => {
    srv.off('error', reject);
    resolve();
  });
});

export async function startMachine(o: MachineOptions): Promise<Machine> {
  checkDepth(o.stateDir, o.runDir);
  mkdirSync(o.stateDir, { recursive: true, mode: 0o700 });
  if (o.socketGroup === undefined) mkdirSync(o.runDir, { recursive: true, mode: 0o700 });
  else groupDirectory(o.runDir, o.socketGroup);
  const control = join(o.runDir, 'host.sock');
  const own = join(o.runDir, 'service.sock');
  // Neither a host on its own nor another service may be serving the machine.
  await claimSocket(control);
  await claimSocket(own);
  // The agents sockets nodes left behind when they ended without closing: the agent host would keep trying them.
  try {
    for (const name of readdirSync(join(o.runDir, 'agents'))) if (name.endsWith('.sock')) rmSync(join(o.runDir, 'agents', name), { force: true });
  } catch {
    // No agents folder yet.
  }
  // The timings and log, as given: what is not given keeps the supervisor's own default.
  const timing = Object.fromEntries(Object.entries({ startMs: o.startMs, aliveMs: o.aliveMs, restartMs: o.restartMs, stableMs: o.stableMs, log: o.log }).filter(([, v]) => v !== undefined)) as Pick<SupervisedOptions, 'startMs' | 'aliveMs' | 'restartMs' | 'stableMs' | 'log'>;
  let laya: Supervised | undefined;
  let engineProblem: string | undefined;
  const engineArgs: string[] = [];
  if (o.layaDir !== undefined) {
    const socket = join(o.runDir, 'laya.sock');
    laya = new Supervised({ name: 'The Laya process', program: o.engine ?? engineProgram(), args: ['--dir', o.layaDir, '--socket', socket], ...timing });
    try {
      const ready = await laya.start();
      engineArgs.push('--engine-socket', socket, '--engine-build', String(ready.build), '--engine-calibration', String(ready.calibration));
    } catch (e) {
      engineProblem = (e as Error).message;
      engineArgs.push('--engine-problem', engineProblem);
      laya = undefined;
    }
  }
  // Each start of a node is given a fresh id by the service, which then knows whose agents socket to clear when that
  // start ends without closing, with no need to believe what the node says (security review, Phase 9).
  const ids: string[] = [];
  const nodes = Array.from({ length: o.nodes }, (_, i) => new Supervised({
    name: `Node ${String(i + 1)}`, program: o.program,
    args: () => {
      ids[i] = `host-${randomBytes(4).toString('hex')}`;
      return ['--node', '--node-id', ids[i], ...o.args, ...engineArgs];
    },
    ...timing,
    // A node closing its projects may still be scanning attempts that ended.
    graceMs: o.graceMs ?? 30_000,
    ended: () => {
      rmSync(join(o.runDir, 'agents', `${String(ids[i])}.sock`), { force: true });
    },
  }));
  const sockets = new Set<Socket>();
  const server = createServer((socket) => {
    sockets.add(socket);
    socket.on('close', () => sockets.delete(socket));
    serveLines(socket, socket, () => ({
      nodes: nodes.map((n, i) => ({ pid: n.pid, node: ids[i] ?? null, restarts: n.restarts })),
      engine: laya === undefined ? null : { pid: laya.pid, restarts: laya.restarts },
    }), () => socket.destroy());
  });
  const close = async (): Promise<void> => {
    for (const s of sockets) s.destroy();
    await new Promise<void>((resolve) => server.close(() => {
      resolve();
    }));
    rmSync(own, { force: true });
    await Promise.all(nodes.map((n) => n.close()));
    await laya?.close();
  };
  try {
    await listen(server, own);
    chmodSync(own, 0o600);
    // One at a time, so the first is the one that leads.
    for (const n of nodes) await n.start();
  } catch (e) {
    await close();
    throw e;
  }
  return { control, isolation: o.socketGroup === undefined ? 'basic' : 'standard', nodes: nodes.length, engineProblem, pids: () => nodes.map((n) => n.pid), close };
}

/** The cores this machine has. */
export const cores = (): number => availableParallelism();
