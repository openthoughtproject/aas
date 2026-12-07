import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { AAS_VERSION, describeError, diagnosticLine, standardPaths } from '@aas/core';
import { detectIsolation, modeFileFor, modeGroup } from './mode.js';
import type { Host } from './host.js';
import { startHost } from './host.js';
import type { Machine } from './nodes.js';
import { cores, nodeCount, startMachine } from './nodes.js';

type Where = { readonly execPath: string; readonly platform: NodeJS.Platform; readonly modeFile?: string };

/** Only the values that are given. */
const given = <T extends Record<string, unknown>>(o: T): { [K in keyof T]?: Exclude<T[K], undefined> } => Object.fromEntries(Object.entries(o).filter(([, v]) => v !== undefined)) as { [K in keyof T]?: Exclude<T[K], undefined> };

const optionIn = (args: readonly string[]) => (name: string): string | undefined => {
  const i = args.indexOf(`--${name}`);
  return i < 0 ? undefined : args[i + 1];
};

/** Where everything is, from the arguments, the environment, and whether there is a Standard-mode record. */
function places(args: readonly string[], env: NodeJS.ProcessEnv, o: Where) {
  const option = optionIn(args);
  const home = homedir();
  // A Standard-mode record means the system's places, and the group it names for the sockets (the host checks the
  // record itself before anything starts).
  const std = standardPaths(o.platform);
  const modeFile = o.modeFile ?? std.mode;
  const group = existsSync(modeFile) ? modeGroup(modeFile) : undefined;
  const standard = group !== undefined;
  const stateDir = option('state-dir') ?? (standard ? std.state : env.AAS_STATE_DIR ?? (o.platform === 'darwin' ? join(home, 'Library', 'Application Support', 'AAS') : join(env.XDG_STATE_HOME ?? join(home, '.local', 'state'), 'aas')));
  const models = standard ? join(std.models, 'round1') : o.platform === 'darwin' ? join(home, 'Library', 'Application Support', 'aas', 'models', 'round1') : join(env.XDG_DATA_HOME ?? join(home, '.local', 'share'), 'aas', 'models', 'round1');
  const layaDir = option('laya-dir') ?? env.AAS_LAYA_DIR ?? (existsSync(join(models, 'laya.onnx')) ? models : undefined);
  return { stateDir, layaDir, group, standard, runDir: standard ? std.run : stateDir, option };
}

/**
 * aas-sentinel's arguments and defaults for one node, apart from the process (bin.ts):
 *   aas-sentinel [--state-dir <dir>] [--key-dir <dir>] [--helper <path>] [--laya-dir <dir>]
 *                [--node [--node-id <id>] [--engine-socket <path> [--engine-build <b> --engine-calibration <c>]
 *                         | --engine-problem <why>]]
 * It serves every project registered with it; aas init registers one (host.ts). Defaults: AAS_STATE_DIR or the
 * platform's state folder; <state>/keys; the sandbox helper beside this program (or AAS_SANDBOX_HELPER); the
 * machine-wide Laya bundle if present (§62 ruling 7). With `--node` it is one of the nodes the service started,
 * asking the service's Laya process.
 */
export async function runSentinel(args: readonly string[], env: NodeJS.ProcessEnv, o: Where): Promise<Host> {
  const { stateDir, layaDir, group, option } = places(args, env, o);
  const std = standardPaths(o.platform);
  const node = args.includes('--node');
  const engineSocket = option('engine-socket');
  const engineProblem = option('engine-problem');
  return startHost({
    stateDir, keyDir: option('key-dir') ?? join(stateDir, 'keys'),
    helper: option('helper') ?? env.AAS_SANDBOX_HELPER ?? join(dirname(o.execPath), 'sandbox-helper'),
    requiresAas: AAS_VERSION, ...given({ modeFile: o.modeFile }),
    ...(node ? { supervised: true, ...given({ engineSocket, engineProblem, node: option('node-id'), engineBuild: engineBuildOf(option) }) } : given({ layaDir })),
    ...(group === undefined ? {} : { runDir: std.run, socketGroup: group }),
    // A desktop notice when a group ends: on macOS, where the Sentinel runs in the person's own session (Basic mode).
    ...(o.platform === 'darwin' && group === undefined && env.AAS_NO_NOTIFY === undefined ? { notify: desktopNotice } : {}),
  });
}

/** A macOS notification; the text goes in as arguments, never into the script, so nothing in it can run. */
export function desktopNotice(title: string, text: string, spawnFn: typeof spawn = spawn): void {
  const child = spawnFn('/usr/bin/osascript', ['-e', 'on run argv', '-e', 'display notification (item 2 of argv) with title (item 1 of argv)', '-e', 'end run', title, text], { stdio: 'ignore', detached: true });
  child.on('error', () => undefined);
  child.unref();
}

/** The Laya build the service saw start, from `--engine-build` and `--engine-calibration`, when both are given. */
function engineBuildOf(option: (name: string) => string | undefined): { build: string; calibration: string } | undefined {
  const [build, calibration] = [option('engine-build'), option('engine-calibration')];
  return build === undefined || calibration === undefined ? undefined : { build, calibration };
}

/** The service with its nodes, as aas-sentinel reports it. */
export type MachineService = Machine;

/**
 * aas-sentinel as started at login (Phase 9): with `--node`, or where one node is all the machine fits (or all
 * `--nodes` / AAS_NODES asks for), it is that node; otherwise the service, running its nodes as `program`.
 */
export async function runService(args: readonly string[], env: NodeJS.ProcessEnv, o: Where & { readonly program?: string; readonly cores?: number }): Promise<Host | MachineService> {
  const { stateDir, layaDir, group, runDir, option } = places(args, env, o);
  if (o.program === undefined || args.includes('--node')) return runSentinel(args, env, o);
  const count = nodeCount(o.cores ?? cores(), option('nodes') ?? env.AAS_NODES);
  if (count === 1) return runSentinel(args, env, o);
  // The record is checked before the service takes the run folder, so a Sentinel started in the wrong account is told
  // why (this machine runs Standard mode in another account), not refused by the folder's owner.
  detectIsolation({ path: o.modeFile ?? modeFileFor(o.platform), uid: process.getuid?.() ?? -1 });
  // Each node is given the same places, and none starts a Laya of its own.
  const passed = ['state-dir', 'key-dir', 'helper'].flatMap((name) => {
    const value = option(name);
    return value === undefined ? [] : [`--${name}`, value];
  });
  return startMachine({
    stateDir, runDir, nodes: count, program: o.program, args: passed, ...given({ socketGroup: group, layaDir }),
    log: (line) => process.stderr.write(diagnosticLine('warn', 'service', { message: line })),
  });
}

/** A node tells the service it is ready, then that it is alive each second; what this returns stops that. */
export function reportToService(node: string, send: (m: object) => void, everyMs = 1000): () => void {
  send({ type: 'ready', node });
  const timer = setInterval(() => {
    send({ type: 'alive' });
  }, everyMs);
  return () => {
    clearInterval(timer);
  };
}

/** The parts of the process aas-sentinel uses: the real one, or a test's. */
export type Proc = {
  readonly env: NodeJS.ProcessEnv;
  readonly execPath: string;
  readonly platform: NodeJS.Platform;
  readonly send?: (message: object) => boolean;
  /** Lets go of the channel to the service, which would otherwise keep a node's process alive once it has closed. */
  readonly disconnect?: () => void;
  on(event: 'SIGTERM' | 'SIGINT' | 'disconnect', listener: () => void): unknown;
  on(event: 'uncaughtException', listener: (e: unknown) => void): unknown;
  /** Ends the process at once. */
  readonly exit?: (code: number) => void;
  readonly stderr: { write(text: string): unknown };
  readonly connected?: boolean;
  exitCode?: number | string | null | undefined;
};

/** How long a node's closing may take before the node ends anyway. */
export const NODE_STOP_MS = 10_000;

/**
 * aas-sentinel itself (bin.ts): it serves until SIGTERM or SIGINT. A node tells the service it is up instead of
 * announcing itself, and ends when the service is gone; anything that stops it starting is said, with status 1.
 * `modeFile` is for tests alone, which must not read this machine's Standard-mode record; the installed program never
 * passes it, and it never comes from the environment (core/standard.ts).
 */
export async function runProgram(args: readonly string[], proc: Proc, program: string, o: { readonly modeFile?: string } = {}): Promise<void> {
  // An error nothing caught is written as one redacted line, never Node's stack, and the process ends: its state can
  // no longer be trusted, and the service starts a node again (ASVS V16.3.4, V16.5.4).
  proc.on('uncaughtException', (e) => {
    proc.stderr.write(diagnosticLine('error', 'uncaught', describeError(e)));
    proc.exit?.(70);
  });
  try {
    const service = await runService(args, proc.env, { execPath: proc.execPath, platform: proc.platform, program, ...given({ modeFile: o.modeFile }) });
    const send = proc.send;
    const report = 'node' in service && args.includes('--node') && send !== undefined ? reportToService(service.node, (m) => send.call(proc, m)) : undefined;
    if (report === undefined) proc.stderr.write(announce(service));
    // Once: a node told to end by the service also loses the service's channel.
    let stopping: Promise<void> | undefined;
    const stop = (): void => {
      report?.();
      stopping ??= service.close().then(() => {
        proc.exitCode = 0;
        if (report !== undefined && proc.connected === true) proc.disconnect?.();
      });
      // A node whose service is gone must not outlive it, holding the cluster's lead from the one that replaces it,
      // even if something keeps its closing from finishing: it ends after ten seconds regardless.
      if (report !== undefined) setTimeout(() => proc.exit?.(0), NODE_STOP_MS).unref();
    };
    proc.on('SIGTERM', stop);
    proc.on('SIGINT', stop);
    if (report !== undefined) proc.on('disconnect', stop);
  } catch (e) {
    // One redacted JSON line, which a message cannot break (ASVS V16.2.4, V16.2.5, V16.4.1).
    proc.stderr.write(diagnosticLine('error', 'start_failed', describeError(e)));
    proc.exitCode = 1;
  }
}

/** What aas-sentinel says when it has started. */
export function announce(host: Pick<Host, 'control' | 'services' | 'engineProblem' | 'isolation'> | Pick<MachineService, 'control' | 'nodes' | 'engineProblem' | 'isolation'>): string {
  const mode = host.isolation === 'standard' ? 'Standard' : 'Basic';
  const lines = ['nodes' in host ? `aas-sentinel: ${String(host.nodes)} nodes serving every project on ${host.control}, in ${mode} mode` : `aas-sentinel: serving ${String(host.services.size)} project(s) on ${host.control}, in ${mode} mode`];
  // Basic is said plainly (decision log §42): the Sentinel shares your account, so the sandbox is the only wall.
  if (host.isolation === 'basic') lines.push('aas-sentinel: Basic mode: the Sentinel runs in your account, so the sandbox is the only wall, and autonomous work is refused.');
  if (host.engineProblem !== undefined) lines.push(`aas-sentinel: Laya is not available (${host.engineProblem}); every second opinion goes to you.`);
  return `${lines.join('\n')}\n`;
}
