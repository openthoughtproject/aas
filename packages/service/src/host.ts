import { randomBytes } from 'node:crypto';
import { chmodSync, chownSync, existsSync, lstatSync, mkdirSync, readFileSync, realpathSync, rmSync } from 'node:fs';
import type { Server, Socket } from 'node:net';
import { createServer } from 'node:net';
import { homedir } from 'node:os';
import { join } from 'node:path';
import type { Json, Timestamp } from '@aas/core';
import { AasFailure, describeError, diagnosticLine, canonicalPath, timestamp } from '@aas/core';
import type { Engine } from '@aas/decisions';
import { RemoteEngine, engineProgram } from '@aas/decisions';
import { Supervised } from './supervised.js';
import { PROJECT_FILE, readProject } from '@aas/library';
import type { Request } from '@aas/sentinel';
import { ClusterNode, RemoteHands, groupDirectory, identity, stopGroup, publishSocket, serveLines, socketAnswers } from '@aas/sentinel';
import { MACHINE_MIGRATIONS, audited, ensureKeyDirectory, migrate, moveProject, open, projectTombstone, registerProject, registeredProjects, removeProject, replaceProject } from '@aas/store';
import type { Isolation } from './mode.js';
import { detectIsolation, modeFileFor } from './mode.js';
import type { Service, ServiceOptions } from './service.js';
import { custodyFor, rotateKeys, startService } from './service.js';
import { agentsSetUp, writeAgentSetup } from './work.js';
import { MachineConsole } from './console.js';
import { AGENT_KINDS, setupSteps } from './setup.js';
import { homeFolders } from '@aas/sandbox';

/**
 * The Sentinel for the whole machine (decision log §24: one Sentinel per machine, serving all projects). This
 * process is one node. It keeps the projects it serves in the machine database (`machine.db` in the state
 * folder) and runs each one's service. A project's database stays in its own `.aas` folder (§32); its control
 * socket and approval page are in `p/<slot>/` under the state folder (a short path: sockets have a small limit). The signing key, one Laya engine
 * and the machine-wide agent limit are shared by every project.
 *
 * Its own socket, `host.sock` (owner-only), answers:
 * - `add {root}`: serve the project in that folder (what `aas init` asks). A copied aas.yaml (another
 *   project's id) and projects inside one another are refused;
 * - `which {dir}`: the project a folder is in, so the command line finds that project's control socket;
 * - `projects`: every project, whether it is running, and why not.
 */
export type HostOptions = {
  readonly stateDir: string;
  /** Whose home and environment setup looks in, in Basic mode: the person's own (tests give a made-up one). */
  readonly setupFor?: { readonly home: string; readonly env: NodeJS.ProcessEnv };
  readonly keyDir: string;
  readonly helper: string;
  readonly layaDir?: string;
  /** A Laya engine the caller opened, used instead of `layaDir`; the caller closes it, never the host. */
  readonly engine?: Engine;
  readonly requiresAas: string;
  /** This node's id: a fresh one each start, so attempts a crashed run left are another node's, and stopped. */
  readonly node?: string;
  readonly tickMs?: number;
  readonly leaseTtlMs?: number;
  /**
   * One of several nodes the service started (Phase 9): it does not refuse to start beside the others, and asks the
   * machine's Laya process on `engineSocket` instead of starting one; `engineProblem` says why there is none.
   */
  readonly supervised?: boolean;
  readonly engineSocket?: string;
  readonly engineProblem?: string;
  /** The build the service saw its Laya process start with: given, the node connects when it first asks. */
  readonly engineBuild?: { readonly build: string; readonly calibration: string };
  /** Where the Standard-mode record is; the platform's own place by default (mode.ts). */
  readonly modeFile?: string;
  /** Standard mode: where the sockets go (a folder the human's group can enter) and that group's id. */
  readonly runDir?: string;
  readonly socketGroup?: number;
  /** For tests in one account: the isolation to run as, instead of reading the root-owned record. */
  readonly assumeIsolation?: Isolation;
  readonly now?: () => Timestamp;
  /** For tests: agents to box besides AAS's own, their setup, and when a retry is due (work.ts). */
  readonly work?: Pick<ServiceOptions, 'adapters' | 'agent' | 'schedule' | 'transport'>;
  /** Tells the person when a group ends (a desktop notice in Basic mode on macOS). */
  readonly notify?: (title: string, text: string) => void;
};

export type Host = {
  /** Basic or Standard, from the record only root can write. */
  readonly isolation: Isolation;
  /** The host's own socket. */
  readonly control: string;
  /** This node's id in the machine database. */
  readonly node: string;
  readonly engine: Engine | undefined;
  /** Why there is no engine, when a bundle was named but did not check out. */
  readonly engineProblem: string | undefined;
  /** The services running, by project id. */
  readonly services: ReadonlyMap<string, Service>;
  close(): Promise<void>;
};

type Described = { id: string; root: string; state: string; running: boolean; problem: string | null };

/** True if `inner` is a folder strictly inside `outer` (both real, canonical paths). */
const within = (outer: string, inner: string): boolean => inner.startsWith(`${outer}/`);

/** A folder's real path, in the case the disk stores it (realpath.native), so case-folding disks compare alike. */
const real = (path: string): string => canonicalPath(realpathSync.native(path));


/** A Unix socket's path has a small limit (104 bytes on macOS); the deepest one a node or project gets must fit. */
export function checkDepth(stateDir: string, runDir: string, node = 'host-00000000'): void {
  if (Math.max(Buffer.byteLength(join(stateDir, 'p', '99999', 'nodes', `${node}.sock`)), Buffer.byteLength(join(runDir, 'p', '99999', 'control.sock')), Buffer.byteLength(join(runDir, 'agents', `${node}.sock`))) > 103) {
    throw new AasFailure('usage.invalid_argument', `The state folder ${stateDir} is too deep for the Sentinel's sockets; choose a shorter one with --state-dir.`, { stateDir });
  }
}

/** Refuses to start beside a running host (or service); removes the socket a dead one left. */
export async function claimSocket(path: string): Promise<void> {
  if (!existsSync(path)) return;
  if (await socketAnswers(path)) throw new AasFailure('conflict.live_attempt_exists', 'Another aas-sentinel is already serving this machine.', { socket: path });
  rmSync(path, { force: true });
}

export async function startHost(o: HostOptions): Promise<Host> {
  const now = o.now ?? (() => timestamp(new Date().toISOString()));
  // Before anything else: a Standard-mode record that does not hold up stops the Sentinel here.
  const isolation = o.assumeIsolation ?? detectIsolation({ path: o.modeFile ?? modeFileFor(process.platform), uid: process.getuid?.() ?? -1 });
  // Standard mode: the Sentinel in its own account, agents in the human's through the agent host, sockets in a run
  // folder the human's group can reach, and every project's state in the Sentinel's own folder (§64).
  const standard = isolation === 'standard';
  const group = o.socketGroup;
  if (standard && group === undefined) throw new AasFailure('usage.invalid_argument', 'Standard mode needs the group the human reaches the Sentinel through.', {});
  const runDir = standard ? o.runDir ?? join(o.stateDir, 'run') : o.stateDir;
  const node = o.node ?? `host-${randomBytes(4).toString('hex')}`;
  checkDepth(o.stateDir, runDir, node);
  mkdirSync(o.stateDir, { recursive: true, mode: 0o700 });
  if (lstatSync(o.stateDir).isSymbolicLink()) throw new AasFailure('conflict.version_mismatch', `The state folder ${o.stateDir} is a symlink; give the folder itself.`, { stateDir: o.stateDir });
  chmodSync(o.stateDir, 0o700);
  ensureKeyDirectory(o.keyDir);
  // No project may be, hold or sit in the Sentinel's own files, or be or hold the home folder: its agents could
  // otherwise be granted the keys (security review, Phase 8). Every attempt is also kept away from them.
  // A service account has no home folder (/nonexistent), and then there is none to guard.
  // Every account's home: in Standard mode this process's own is the Sentinel's, which has none to guard.
  const homes = homeFolders();
  const guarded = [real(o.stateDir), real(o.keyDir), ...(o.layaDir === undefined || !existsSync(o.layaDir) ? [] : [real(o.layaDir)])];
  const unsafe = (root: string): string | undefined => {
    if (homes.some((h) => root === h || within(root, h))) return 'the home folder';
    const g = guarded.find((x) => x === root || within(root, x) || within(x, root));
    return g === undefined ? undefined : `the Sentinel's own files (${g})`;
  };
  if (standard) {
    // The run folder and the one holding each project's socket folder: the human's group passes through both.
    groupDirectory(runDir, group ?? -1);
    groupDirectory(join(runDir, 'p'), group ?? -1);
    groupDirectory(join(runDir, 'agents'), group ?? -1);
  }
  const control = join(runDir, 'host.sock');
  const remote = standard ? new RemoteHands() : undefined;
  // A host on its own refuses to start beside another, or beside the service and its nodes.
  if (o.supervised !== true) {
    await claimSocket(control);
    await claimSocket(join(runDir, 'service.sock'));
  }
  const machine = open(join(o.stateDir, 'machine.db'));
  migrate(machine, MACHINE_MIGRATIONS, { now: now() });
  // This process's one say in the machine's leadership: every project hears from it whether it leads.
  const cluster = new ClusterNode({
    machine, node, stop: remote === undefined ? stopGroup : remote.stop.bind(remote),
    reaped: (project, attempt) => {
      services.get(project)?.sentinel.closeReaped(attempt);
    },
    ...(o.tickMs === undefined ? {} : { tickMs: o.tickMs }),
    ...(o.leaseTtlMs === undefined ? {} : { leaseTtlMs: o.leaseTtlMs }),
    ...(o.now === undefined ? {} : { now: () => Date.parse(now()) }),
  });
  let engine = o.engine;
  let engineProblem: string | undefined = engine === undefined ? o.engineProblem : undefined;
  if (engine === undefined && o.engineSocket !== undefined) {
    try {
      engine = o.engineBuild === undefined ? await RemoteEngine.connect(o.engineSocket) : RemoteEngine.toward(o.engineSocket, o.engineBuild);
      engineProblem = undefined;
    } catch (e) {
      engineProblem = (e as Error).message;
    }
  }
  // Laya runs in a process of its own (Phase 9 plan, ruling 3): a crash or a hang there costs one question.
  let layaProcess: Supervised | undefined;
  if (engine === undefined && o.engineSocket === undefined && o.layaDir !== undefined) {
    const socket = join(runDir, 'laya.sock');
    layaProcess = new Supervised({ name: 'The Laya process', program: engineProgram(), args: ['--dir', o.layaDir, '--socket', socket], log: (line) => process.stderr.write(diagnosticLine('warn', 'engine', { message: line })) });
    try {
      await layaProcess.start();
      engine = await RemoteEngine.connect(socket);
    } catch (e) {
      engineProblem = (e as Error).message;
      await layaProcess.close();
      layaProcess = undefined;
    }
  }
  const services = new Map<string, Service>();
  // The folder each running service was started for: a project moved or removed through another node stops here too.
  const roots = new Map<string, string>();
  const problems = new Map<string, string>();
  const starting = new Map<string, Promise<void>>();

  // The human's folders: read here in Basic mode; in Standard mode only the agent host can (the Sentinel's account
  // cannot enter them).
  const folder = async (given: Json | undefined): Promise<string> => {
    if (typeof given !== 'string') throw new AasFailure('usage.invalid_argument', 'Give a folder.', {});
    const found = remote === undefined ? (existsSync(given) ? realpathSync.native(given) : null) : await remote.realpath(given).catch(() => null);
    if (found === null) throw new AasFailure('usage.invalid_argument', 'There is no such folder.', { folder: given });
    return canonicalPath(found);
  };
  const readText = async (path: string): Promise<string | null> => (remote === undefined ? (existsSync(path) ? readFileSync(path, 'utf8') : null) : remote.readFile(path));
  const stateOf = (slot: number): string => join(o.stateDir, 'p', String(slot));
  // Where a project's control socket is: its state folder, or in Standard mode the run folder the human can reach.
  const socketsOf = (slot: number): string => (standard ? join(runDir, 'p', String(slot)) : stateOf(slot));
  const start = async (id: string, root: string, slot: number): Promise<void> => {
    try {
      const why = unsafe(root);
      if (why !== undefined) throw new Error(`The folder ${root} is or holds ${why}, so it is not served.`);
      const text = await readText(join(root, PROJECT_FILE));
      if (text === null) throw new Error(`There is no ${PROJECT_FILE} in ${root} any more.`);
      if (readProject(text).id !== id) throw new Error(`The ${PROJECT_FILE} in ${root} now names another project.`);
      roots.set(id, root);
      services.set(id, await startService({
        projectDir: root, stateDir: stateOf(slot), keyDir: o.keyDir, helper: o.helper, requiresAas: o.requiresAas, isolation,
        cluster: { machine, node, shared: cluster }, engine: engine ?? null, protectedRoots: guarded,
        ...(remote === undefined ? {} : { hands: remote, stateFile: join(o.stateDir, 'projects', id, 'state.db'), controlSocket: { dir: socketsOf(slot), group: group ?? -1 } }),
        ...(o.now === undefined ? {} : { now: o.now }), ...(o.notify === undefined ? {} : { notify: o.notify }), ...o.work,
      }));
      problems.delete(id);
    } catch (e) {
      problems.set(id, (e as Error).message);
    }
  };
  // One start at a time for each project: two `aas init`s at once share it.
  const serve = (id: string, root: string, slot: number): Promise<void> => {
    const going = starting.get(id) ?? start(id, root, slot).finally(() => starting.delete(id));
    starting.set(id, going);
    return going;
  };
  // A project no longer served here: any start still going finishes first, then its service closes.
  const stopProject = async (id: string): Promise<void> => {
    await starting.get(id);
    const running = services.get(id);
    services.delete(id);
    roots.delete(id);
    problems.delete(id);
    await running?.close();
  };
  const idOf = (text: string): string | undefined => {
    try {
      return readProject(text).id;
    } catch {
      return undefined;
    }
  };
  const describe = (p: { readonly id: string; readonly root: string; readonly slot: number }): Described => ({ id: p.id, root: p.root, state: socketsOf(p.slot), running: services.has(p.id), problem: problems.get(p.id) ?? null });

  // The running service of the project with this id, for the console.
  const serviceNamed = (id: string): Service => {
    const found = services.get(id);
    if (found === undefined) throw new AasFailure('usage.invalid_argument', 'That project is not running here.', { project: id });
    return found;
  };
  let board: MachineConsole | undefined;
  let boardOrigin: string | undefined;
  const keys = custodyFor(o.keyDir);
  // Setting up from the console (setup.ts): the steps that need the person's files run where those are, here in Basic
  // mode, in the agent host in Standard mode, whose account this one is not.
  const steps = remote === undefined ? setupSteps(o.setupFor?.home ?? homedir(), o.setupFor?.env ?? process.env) : undefined;
  const step = async (name: 'detect' | 'binary' | 'folders' | 'project', args: Record<string, Json> = {}): Promise<Json> => {
    if (remote !== undefined) return remote.setup(name, args);
    return steps?.[`setup.${name}`]?.(args) as Json;
  };
  const connectAgent = async (name: string, binary: string, url: string, key: string, model: string | undefined): Promise<string> => {
    const checked = remote === undefined || !binary.startsWith('/') ? undefined : await remote.setup('binary', { path: binary }) as { real: string; runnable: boolean };
    return writeAgentSetup(o.keyDir, name, binary, url, key, [o.stateDir, ...guarded], model, checked).installRoot;
  };
  const text = (v: Json | undefined): string => (typeof v === 'string' ? v : '');
  const setup = async (op: string, r: { readonly [k: string]: Json }): Promise<Json> => {
    switch (op) {
      case 'detect': {
        const set = new Set(agentsSetUp(o.keyDir).map((a) => a.name));
        // In Standard mode the agent host may not be running yet (it starts at the person's next sign-in).
        const found = await step('detect').then((d) => (d as { agents: { name: string; found: string | null; model: string }[] }).agents, () => undefined);
        return {
          isolation, agentHost: found !== undefined,
          agents: AGENT_KINDS.map((k) => {
            const f = found?.find((x) => x.name === k.name);
            return { name: k.name, label: k.label, provider: k.provider, keyHint: k.keyHint, install: k.install, found: f?.found ?? null, model: f?.model ?? k.model, setUp: set.has(k.name) };
          }),
        };
      }
      case 'connect': {
        const kind = AGENT_KINDS.find((k) => k.name === r.name);
        if (kind === undefined) throw new AasFailure('usage.invalid_argument', `Connect ${AGENT_KINDS.map((k) => k.label).join(' or ')}.`, {});
        await connectAgent(kind.name, text(r.binary), kind.url, text(r.key), typeof r.model === 'string' && r.model !== '' ? r.model : kind.model);
        return { agent: kind.name };
      }
      case 'folders':
        return step('folders', typeof r.path === 'string' ? { path: r.path } : {});
      case 'project': {
        // The first agent set up becomes the project's, with its default model, as aas init names it.
        const agent = agentsSetUp(o.keyDir).map((a) => ({ name: a.name, model: a.model ?? AGENT_KINDS.find((k) => k.name === a.name)?.model ?? null })).find((a) => a.model !== null);
        const made = await step('project', { path: text(r.path), name: text(r.name), commitLibrary: r.commitLibrary === true, ...(agent === undefined ? {} : { agent: agent as Json }) }) as { root: string };
        const served = await ops.add?.({ op: 'add', root: made.root } as unknown as Request) as { id?: string };
        return { project: text(r.name), id: served.id ?? null, root: made.root };
      }
      case 'register':
        return { url: serviceNamed(text(r.project)).sentinel.registerLink() };
      default:
        throw new AasFailure('usage.invalid_argument', 'Setup does detect, connect, folders, project and register.', { op });
    }
  };
  const ops: Readonly<Record<string, (r: Request) => Promise<Json> | Json>> = {
    add: async (r) => {
      const root = await folder(r.root);
      const why = unsafe(root);
      if (why !== undefined) throw new AasFailure('denied.outside_authority', `This folder is or holds ${why}; make the project in a folder of its own.`, { root });
      const text = await readText(join(root, PROJECT_FILE));
      if (text === null) throw new AasFailure('usage.invalid_argument', 'This folder is not a project: run aas init first.', {});
      const id = readProject(text).id;
      const gone = projectTombstone(machine, id);
      if (gone !== undefined) throw new AasFailure('conflict.version_mismatch', `This project was ${gone.why === 'removed' ? 'removed' : 'started afresh'}, so it is never served again under its old identity. To make this folder a project again: aas init --afresh.`, { project: gone.root });
      const all = registeredProjects(machine);
      // Starting afresh: the project registered in this folder gives way to the new identity its aas.yaml now names.
      // Every check comes first; then the old one is tombstoned and the new one registered together.
      if (r.replaces !== undefined) {
        const old = all.find((p) => p.id === r.replaces);
        if (old === undefined || old.root !== root) throw new AasFailure('usage.invalid_argument', 'Only the project registered in this folder can be started afresh.', { root });
        if (old.id === id) throw new AasFailure('usage.invalid_argument', 'aas.yaml still names the old project: aas init --afresh gives it a new identity.', {});
        if (all.some((p) => p.id === id)) throw new AasFailure('conflict.version_mismatch', 'That identity is already registered.', { root });
        // In Basic mode the project's state is its .aas folder: starting afresh never deletes it for you.
        if (remote === undefined && existsSync(join(root, '.aas'))) throw new AasFailure('conflict.version_mismatch', `Starting afresh needs this folder's .aas gone: move or delete ${join(root, '.aas')} first. Its record is never deleted for you.`, { root });
        await stopProject(old.id);
        const slot = replaceProject(machine, old.id, id, root, now());
        await serve(id, root, slot);
        return describe({ id, root, slot });
      }
      const same = all.find((p) => p.id === id);
      let slot = same?.slot;
      if (same !== undefined && same.root !== root) {
        // A copy leaves the original in place; a move does not. Only a move is served in the new folder: the old
        // folder must hold no aas.yaml, or one naming another project. Anything that cannot be read is refused.
        let there: string | null;
        try {
          there = await readText(join(same.root, PROJECT_FILE));
        } catch {
          throw new AasFailure('conflict.version_mismatch', `The project's old folder, ${same.root}, cannot be read, so whether this is a copy cannot be told. Make it readable, or remove the project there first.`, { project: same.root });
        }
        if (there !== null) {
          const was = idOf(there);
          if (was === undefined) throw new AasFailure('conflict.version_mismatch', `The aas.yaml in ${same.root} cannot be read, so whether this is a copy cannot be told.`, { project: same.root });
          if (was === id) throw new AasFailure('conflict.version_mismatch', `The project in ${same.root} has the same id, so this aas.yaml was copied from it. Make a new project with aas init instead.`, { project: same.root });
        }
        const nested = all.find((p) => p.id !== id && (p.root === root || within(root, p.root) || within(p.root, root)));
        if (nested !== undefined) throw new AasFailure('conflict.version_mismatch', `Projects do not nest: this folder and the project in ${nested.root} are one inside the other.`, { project: nested.root });
        // Its state must still match the machine-level log when it is served here, so an old copy is refused.
        await stopProject(id);
        moveProject(machine, id, same.root, root, now());
      }
      if (slot === undefined) {
        const nested = all.find((p) => within(root, p.root) || within(p.root, root));
        if (nested !== undefined) throw new AasFailure('conflict.version_mismatch', `Projects do not nest: this folder and the project in ${nested.root} are one inside the other.`, { project: nested.root });
        slot = registerProject(machine, { id, root, addedAt: now() });
      }
      if (!services.has(id)) await serve(id, root, slot);
      return describe({ id, root, slot });
    },
    // Stops serving the project this folder is in, for good: its tombstone refuses it, or any copy of it, from then on.
    remove: async (r) => {
      const dir = await folder(r.dir);
      const p = registeredProjects(machine).find((x) => x.root === dir || within(x.root, dir));
      if (p === undefined) throw new AasFailure('usage.invalid_argument', 'This folder is not in a project this Sentinel serves.', { dir });
      await stopProject(p.id);
      removeProject(machine, p.id, 'removed', now());
      return { removed: p.id, root: p.root };
    },
    which: async (r) => {
      const dir = await folder(r.dir);
      const p = registeredProjects(machine).find((x) => x.root === dir || within(x.root, dir));
      if (p === undefined) throw new AasFailure('usage.invalid_argument', 'This folder is not in a project this Sentinel serves: run aas init in the project folder.', { dir });
      return describe(p);
    },
    // Rotates the Sentinel's keys (`aas rotate-keys`): every node signs with the new ones from its next signature, and
    // what the old ones signed still verifies. Recorded in every project's audit log.
    'rotate-keys': () => {
      const rotated = rotateKeys(o.keyDir);
      const keys = rotated.map((r) => ({ key: r.key, retired: r.retired, current: r.current }));
      machine.prepare('INSERT INTO key_rotations (at, keys) VALUES (?, ?)').run(now(), JSON.stringify(keys));
      for (const svc of services.values()) {
        try {
          svc.sentinel.leaderWrite(() => {
            audited(svc.db, now(), { event: 'keys.rotated', keys }, () => undefined);
          });
        } catch (e) {
          // The machine keeps the rotation; a project that could not record it now is said in the diagnostic log.
          process.stderr.write(diagnosticLine('warn', 'keys.rotation_unrecorded', { project: svc.sentinel.projectId, ...describeError(e) }));
        }
      }
      return { rotated: rotated as unknown as Json };
    },
    // An agent's setup on this machine (`aas agent`, `aas setup`): where it is, and its provider and key, kept beside
    // the keys. Its executable is checked where agents run (the agent host, in Standard mode).
    agent: async (r) => {
      const text = (v: Json | undefined): string => (typeof v === 'string' ? v : '');
      return { agent: text(r.name), installRoot: await connectAgent(text(r.name), text(r.binary), text(r.url), text(r.key), typeof r.model === 'string' ? r.model : undefined) };
    },
    // What setting up has done on this machine (aas setup, aas init): the agents and their default models, never their
    // keys, and how many passkeys the machine has that can still decide.
    setup: () => ({
      agents: agentsSetUp(o.keyDir),
      passkeys: (machine.prepare('SELECT COUNT(*) AS n FROM machine_passkeys WHERE id NOT IN (SELECT credential FROM machine_passkey_revocations)').get() as { n: number }).n,
    }),
    // A one-time link into the console for the whole machine (docs/console-plan.md), started when first asked for.
    'console-link': async () => {
      board ??= new MachineConsole({
        custody: keys,
        setup,
        challenge: (project, ids, decision, shown) => serviceNamed(project).sentinel.consoleChallenge(ids, decision, shown) as unknown as Json,
        decide: (project, ids, body, origin) => ({ decided: serviceNamed(project).sentinel.consoleDecide(ids, body, origin) }),
        act: (project, op, args) => serviceNamed(project).consoleAct(op, args),
        library: (project, op, args, origin) => serviceNamed(project).consoleLibrary(op, args, origin),
        diff: (project, attempt, path) => serviceNamed(project).consoleDiff(attempt, path),
        data: () => Promise.resolve({
          machine: { node, isolation, engine: engine?.build ?? null, agents: agentsSetUp(o.keyDir), passkeys: (machine.prepare('SELECT COUNT(*) AS n FROM machine_passkeys WHERE id NOT IN (SELECT credential FROM machine_passkey_revocations)').get() as { n: number }).n },
          projects: [...services.values()].map((s) => s.consoleData()),
        } as unknown as Json),
      });
      const origin = boardOrigin ??= await board.start();
      return { url: board.link(), origin, publicKey: Buffer.from(keys.publicKey('ui.listener')).toString('base64') };
    },
    projects: () => ({ node, isolation, engine: engine?.build ?? null, engineProblem: engineProblem ?? null, projects: registeredProjects(machine).map(describe) }),
  };

  // The host's own socket, served by the leading node alone, like each project's control socket.
  const sockets = new Set<Socket>();
  const server = createServer((socket) => {
    sockets.add(socket);
    socket.on('close', () => sockets.delete(socket));
    serveLines(socket, socket, (r) => {
      const op = Object.hasOwn(ops, r.op) ? ops[r.op] : undefined;
      if (op === undefined) throw new AasFailure('usage.unknown_command', `aas-sentinel has no operation ${r.op}; project operations go to the project's own socket.`, { op: r.op });
      return op(r);
    }, () => socket.destroy());
  });
  // Each node's agents socket, which the agent host dials (Standard mode only); every node needs the hands.
  // Projects wait for the agent host, since only it can reach their folders: when it connects, those not running start.
  const agents = remote === undefined ? undefined : createServer((socket) => {
    if (!remote.attach(socket)) return;
    void (async () => {
      for (const p of registeredProjects(machine)) if (!services.has(p.id)) await serve(p.id, p.root, p.slot);
    })();
  });
  const agentsSocket = join(runDir, 'agents', `${node}.sock`);
  // The agent host keeps its connection to each node open for as long as it runs: closing ends it, rather than
  // waiting on it (a node that waited never stopped, and outlived its service; AAS 0.1.2).
  const closeServer = (srv: Server): Promise<void> => new Promise<void>((resolve) => {
    srv.close(() => {
      resolve();
    });
    remote?.socket?.destroy();
  });
  const closeShared = async (): Promise<void> => {
    await board?.close();
    if (agents !== undefined) {
      await closeServer(agents);
      rmSync(agentsSocket, { force: true });
    }
    if (o.engine === undefined) await engine?.close();
    await layaProcess?.close();
    await cluster.close();
    machine.close();
  };
  const listen = (srv: Server, path: string): Promise<void> => new Promise<void>((resolve, reject) => {
    srv.once('error', reject);
    srv.listen(path, () => {
      srv.off('error', reject);
      resolve();
    });
  });
  // Owner-only, or in Standard mode reachable by the human's group alone.
  const protect = (path: string): void => {
    if (group === undefined || !standard) chmodSync(path, 0o600);
    else {
      chownSync(path, process.getuid?.() ?? -1, group);
      chmodSync(path, 0o660);
    }
  };
  try {
    if (agents !== undefined) {
      await listen(agents, agentsSocket);
      protect(agentsSocket);
    }
  } catch (e) {
    await closeShared();
    throw e;
  }
  // Every round: the leader serves the host's socket and a follower stops; every node serves projects registered
  // through another (one at a time, without holding up the round).
  // Which socket this node published at host.sock while it leads (publishSocket: never removing another node's).
  let published: string | undefined;
  let syncing = false;
  // A project that did not start (its database busy while other nodes opened it, say) is tried again, waiting twice
  // as long each time, up to a minute.
  const retry = new Map<string, { at: number; wait: number }>();
  const sync = (): void => {
    if (syncing) return;
    syncing = true;
    void (async () => {
      const registered = new Map(registeredProjects(machine).map((p) => [p.id, p.root]));
      for (const id of [...services.keys()]) if (registered.get(id) !== roots.get(id)) await stopProject(id);
      for (const p of registeredProjects(machine)) {
        const r = retry.get(p.id);
        if (services.has(p.id) || (r !== undefined && Date.now() < r.at)) continue;
        await serve(p.id, p.root, p.slot);
        const wait = Math.min((r?.wait ?? 500) * 2, 60_000);
        if (services.has(p.id)) retry.delete(p.id);
        else retry.set(p.id, { at: Date.now() + wait, wait });
      }
    })().catch(() => undefined).finally(() => {
      syncing = false;
    });
  };
  const stopServing = async (): Promise<void> => {
    published = undefined;
    for (const socket of sockets) socket.destroy();
    await closeServer(server);
  };
  const leave = await cluster.join(async (s) => {
    sync();
    // Leading and not serving, or serving a path a node that has since stepped down took: publish (again).
    if (s.leader && (published === undefined || identity(control) !== published)) {
      if (published !== undefined) await stopServing();
      published = await publishSocket(server, control, protect).catch(() => undefined);
    } else if (!s.leader && published !== undefined) await stopServing();
  });
  await cluster.start();
  for (const p of registeredProjects(machine)) await serve(p.id, p.root, p.slot);

  return {
    control, node, isolation, engine, engineProblem, services,
    close: async () => {
      leave();
      for (const s of sockets) s.destroy();
      if (published !== undefined) {
        // The lease is still held: the path names this node's socket unless it was replaced, and then it is left.
        if (identity(control) === published) rmSync(control, { force: true });
        await stopServing();
      }
      for (const svc of services.values()) await svc.close();
      services.clear();
      await closeShared();
    },
  };
}
