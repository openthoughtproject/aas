import type { ChildProcess } from 'node:child_process';
import { execFileSync } from 'node:child_process';
import { chmodSync, chownSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join, relative } from 'node:path';
import type { CanonicalPath, ToolManifest } from '@aas/core';
import { AasFailure } from '@aas/core';
import type { Flagged, LaterRun, MetaReader, SandboxPolicy, TreeReader } from '@aas/sandbox';
import type { FileChange, Snapshot } from './changes.js';
import { compare, snapshot } from './changes.js';
import { createdDuring, diskBytes, laterRunSnapshot, launch, nodeMeta, nodeTree, protectedEntries, quarantine, reviewChanges } from '@aas/sandbox';

/**
 * AAS's hands in the human's account (docs/standard-mode-design.md): everything the Sentinel does among the
 * human's files and processes, behind one interface. In Basic mode the Sentinel shares the human's account and
 * does it itself (`LocalHands`); in Standard mode the agent host does it when the Sentinel asks. Nothing here
 * decides anything: the Sentinel checks contracts, tokens and budgets before it asks.
 */
export type Finished = {
  /** Protected entries the attempt created, moved to quarantine, and those that could not be moved. */
  readonly quarantined: readonly string[];
  readonly unmoved: readonly string[];
  /** Whether it created any protected entry at all. */
  readonly created: boolean;
  /** The scan could not be made: the attempt fails. */
  readonly scanFailed: boolean;
  /** Later-run changes for the human to review, or undefined if the review could not be made. */
  readonly review: readonly Flagged[] | undefined;
  /** What it changed in the folders it may write, relative to the project, for the console's diffs. */
  readonly changes?: readonly FileChange[];
};

export interface Hands {
  /** Snapshots an attempt's write grants before it starts: its protected entries and what could run later. */
  baseline(attempt: string, roots: readonly CanonicalPath[]): void;
  /** Starts a sandboxed process through the sandbox helper: an attempt with its channels, or a tool. */
  spawn(args: readonly string[], stdio: readonly ('ignore' | 'pipe')[], policy: SandboxPolicy, channels?: readonly 'pipe'[]): ChildProcess;
  /** Stops a process group: one it started (given as the process), or one recorded by its id. */
  /** `started`: the group's recorded start time, for a group these hands may not have launched (a dead node's). */
  stop(target: ChildProcess | number | undefined, started?: string): boolean;
  /** Resolves true once the group is gone, false if it outlasts the wait. */
  gone(pid: number): Promise<boolean>;
  /** Bytes under the trees, counting at most `maxEntries` entries (it throws past them). */
  diskBytes(trees: readonly string[], maxEntries?: number): Promise<number>;
  /** After an attempt: quarantines the protected entries it created (if its processes are gone), and reviews changes. */
  finish(attempt: string, gone: boolean, projectRoot: CanonicalPath, quarantineDir: string): Promise<Finished>;
  /** Writes a tool's files into a folder of the hands' own and checks them byte for byte; returns the folder. */
  stageTool(m: ToolManifest): Promise<string>;
  /** A private, empty folder for one tool call's temporary files. */
  toolTmp(): Promise<string>;
  /** A boxed agent's configuration folder (made afresh, under the hands' own folder) and its home inside `tmp`. */
  agentFolders(key: string, tmp: string): Promise<{ dir: string; home: string }>;
  /** Writes files owner-only (0600), making their folders (0700). */
  writeFiles(files: Readonly<Record<string, string>>): Promise<void>;
  /** A folder's real, canonical path in the case the disk stores it, or null if there is no such folder. */
  realpath(path: string): Promise<string | null>;
  /** A file in the human's folders as text (a project's aas.yaml), or null if it is not there. */
  readFile(path: string): Promise<string | null>;
  /** Writes a file in the human's folders whole (the living library file): a temporary file, then a rename. */
  writeFile(path: string, text: string): Promise<void>;
}

function killOutright(pid: number): boolean {
  try {
    process.kill(-pid, 'SIGKILL');
    return true;
  } catch {
    return false;
  }
}

/** Stops a process group on this machine, as a cluster node stops what a dead node left (this platform's way). */
export function stopGroup(pgid: number): boolean {
  return killGroup(pgid);
}

export function killGroup(pid: number | undefined, platform: NodeJS.Platform = process.platform): boolean {
  if (pid === undefined) return false;
  if (platform !== 'linux') return killOutright(pid);
  // On Linux the helper stays as the attempt's keeper, a child subreaper: told to stop, it kills every
  // process below it, including any that left the process group or session, then exits. The group is
  // killed outright a moment later in case the keeper itself is stuck.
  try {
    process.kill(pid, 'SIGTERM');
  } catch {
    // The keeper is gone (killed with a node that died): what is left of its group is killed outright.
    return killOutright(pid);
  }
  setTimeout(killOutright, 1000, pid).unref();
  return true;
}

/**
 * When a process started, as the system reports it, or '' if it is gone: with its id, it names one process
 * for all time, so a recorded group is never confused with a later process that reused the id.
 */
export function processStart(pid: number, platform: NodeJS.Platform = process.platform): string {
  try {
    if (platform === 'linux') {
      // The start time is field 22; the command name before it may hold spaces, so count from its last ')'.
      const stat = readFileSync(`/proc/${String(pid)}/stat`, 'utf8');
      return stat.slice(stat.lastIndexOf(')') + 2).split(' ')[19] ?? '';
    }
    return execFileSync('/bin/ps', ['-o', 'lstart=', '-p', String(pid)], { encoding: 'utf8' }).trim();
  } catch {
    return '';
  }
}

/**
 * macOS: every process still confined by the sandbox whose private temporary folder is `tmp`, killed by the
 * helper; returns how many are left (none, normally), or -1 if the helper could not say. Seatbelt cannot be left,
 * so this finds a process that left its group or session, which a group kill misses (no keeper on macOS).
 */
export function reapSandbox(helper: string, tmp: string, countOnly = false): number {
  try {
    const out = execFileSync(helper, ['reap', ...(countOnly ? ['--count'] : []), '--tmp', tmp], { encoding: 'utf8', timeout: 10_000 });
    const left = /^left=(\d+)$/m.exec(out);
    return left === null ? -1 : Number(left[1]);
  } catch {
    return -1;
  }
}

/** Waits until no process of the group is left, up to `ms`. */
export async function groupGone(pid: number, ms = 2000): Promise<boolean> {
  const end = Date.now() + ms;
  for (;;) {
    try {
      process.kill(-pid, 0);
    } catch {
      return true;
    }
    if (Date.now() > end) return false;
    await new Promise((r) => setTimeout(r, 10));
  }
}

/** Creates the directory owner-only, or tightens an existing one; refuses a symlink in its place. */
export function ownerOnlyDirectory(path: string): void {
  mkdirSync(path, { recursive: true, mode: 0o700 });
  if (lstatSync(path).isSymbolicLink()) throw new AasFailure('conflict.version_mismatch', 'The Sentinel\'s directory is a symlink.', { path });
  chmodSync(path, 0o700);
}

/** A promise of `f()`: its throw becomes the rejection, as it would arrive from the agent host. */
function settle<T>(f: () => T): Promise<T> {
  try {
    return Promise.resolve(f());
  } catch (e) {
    // eslint-disable-next-line @typescript-eslint/prefer-promise-reject-errors -- everything thrown here is an Error (the file system's or an AasFailure)
    return Promise.reject(e);
  }
}

/** Creates a folder the owner and one group may enter (0750), for sockets the human's group must reach; refuses a symlink. */
export function groupDirectory(path: string, group: number): void {
  mkdirSync(path, { recursive: true, mode: 0o750 });
  if (lstatSync(path).isSymbolicLink()) throw new AasFailure('conflict.version_mismatch', 'The Sentinel\'s directory is a symlink.', { path });
  chownSync(path, process.getuid?.() ?? -1, group);
  chmodSync(path, 0o750);
}

/**
 * The hands in the Sentinel's own process, for Basic mode: `dir` is an owner-only folder for tools and temporary
 * files. The readers of the file tree are the system's own unless a test gives others.
 */
export class LocalHands implements Hands {
  // macOS: each sandbox this process started, by its process id, known by its private temporary folder.
  private readonly sandboxes = new Map<number, string>();
  private readonly snapshots = new Map<string, { readonly roots: readonly CanonicalPath[]; readonly baseline: readonly CanonicalPath[]; readonly laterRun: LaterRun; readonly files: Snapshot }>();
  private readonly tree: TreeReader;
  private readonly meta: MetaReader;

  constructor(private readonly o: { readonly helper: string; readonly dir: string; readonly tree?: TreeReader; readonly meta?: MetaReader; readonly platform?: NodeJS.Platform }) {
    this.tree = o.tree ?? nodeTree;
    this.meta = o.meta ?? nodeMeta;
  }

  baseline(attempt: string, roots: readonly CanonicalPath[]): void {
    this.snapshots.set(attempt, { roots, baseline: protectedEntries(roots, this.tree), laterRun: laterRunSnapshot(roots, this.meta), files: snapshot(roots, '/') });
  }

  spawn(args: readonly string[], stdio: readonly ('ignore' | 'pipe')[], policy: SandboxPolicy, channels: readonly 'pipe'[] = []): ChildProcess {
    const child = launch(this.o.helper, args, [...stdio], policy, channels);
    if ((this.o.platform ?? process.platform) === 'darwin' && child.pid !== undefined) this.sandboxes.set(child.pid, policy.tmp);
    return child;
  }

  stop(target: ChildProcess | number | undefined): boolean {
    const pid = typeof target === 'object' ? target.pid : target;
    const stopped = killGroup(pid);
    // What left the group is still in the sandbox, and is stopped with it.
    const tmp = pid === undefined ? undefined : this.sandboxes.get(pid);
    if (tmp !== undefined) reapSandbox(this.o.helper, tmp);
    return stopped;
  }

  async gone(pid: number): Promise<boolean> {
    const group = await groupGone(pid);
    const tmp = this.sandboxes.get(pid);
    if (tmp === undefined) return group;
    // Gone only once nothing in its sandbox is left: an attempt's processes never outlive it.
    for (let i = 0; i < 20; i += 1) {
      const left = reapSandbox(this.o.helper, tmp);
      if (left === 0) {
        this.sandboxes.delete(pid);
        return group;
      }
      await new Promise((r) => setTimeout(r, 50));
    }
    return false;
  }

  diskBytes(trees: readonly string[], maxEntries?: number): Promise<number> {
    return settle(() => diskBytes(trees, maxEntries));
  }

  finish(attempt: string, gone: boolean, projectRoot: CanonicalPath, quarantineDir: string): Promise<Finished> {
    const before = this.snapshots.get(attempt);
    this.snapshots.delete(attempt);
    if (before === undefined) return Promise.resolve({ quarantined: [], unmoved: [], created: false, scanFailed: true, review: undefined });
    let scan: Pick<Finished, 'quarantined' | 'unmoved' | 'created' | 'scanFailed'>;
    try {
      const created = createdDuring(before.baseline, protectedEntries(before.roots, this.tree));
      const { moved, failed } = gone ? quarantine(created, projectRoot, quarantineDir) : { moved: [], failed: created };
      scan = { quarantined: moved.map((m) => m.from), unmoved: failed, created: created.length > 0, scanFailed: false };
    } catch {
      scan = { quarantined: [], unmoved: [], created: false, scanFailed: true };
    }
    // Separately, so a review that cannot finish never costs the quarantine, and the reverse.
    let review: readonly Flagged[] | undefined;
    try {
      review = reviewChanges(before.laterRun, laterRunSnapshot(before.roots, this.meta));
    } catch {
      review = undefined;
    }
    // What it changed, for the console: a picture that never fails the attempt (unreadable files are left out), and
    // never costs the scan's result: a tree too deep to walk gives no picture, and the scan above has said so.
    let changes: FileChange[];
    try {
      changes = compare(before.files, snapshot(before.roots, '/')).map((c) => (c.change === 'unexamined' ? c : { ...c, path: relative(projectRoot, `/${c.path}`) }));
    } catch {
      changes = [];
    }
    return Promise.resolve({ ...scan, review, changes });
  }

  stageTool(m: ToolManifest): Promise<string> {
    return settle(() => this.stage(m));
  }

  private stage(m: ToolManifest): string {
    ownerOnlyDirectory(this.o.dir);
    ownerOnlyDirectory(join(this.o.dir, 'tools'));
    const dir = join(realpathSync(this.o.dir), 'tools', `${m.lineage}@${String(m.version)}`);
    if (!existsSync(dir)) {
      for (const [name, text] of Object.entries(m.spec.source.files)) {
        mkdirSync(dirname(join(dir, name)), { recursive: true, mode: 0o700 });
        writeFileSync(join(dir, name), text, { mode: 0o600 });
      }
    }
    const onDisk: string[] = [];
    const walk = (d: string): void => {
      for (const e of readdirSync(d, { withFileTypes: true })) {
        const p = join(d, e.name);
        if (e.isDirectory()) walk(p);
        else onDisk.push(relative(dir, p));
      }
    };
    walk(dir);
    const declared = Object.keys(m.spec.source.files).sort();
    const same = onDisk.sort().join('\n') === declared.join('\n') && declared.every((n) => readFileSync(join(dir, n), 'utf8') === m.spec.source.files[n]);
    if (!same) throw new AasFailure('integrity.hash_mismatch', 'The tool\'s code on disk differs from what was approved; it will not run.', { tool: `${m.lineage}@${String(m.version)}` });
    return dir;
  }

  agentFolders(key: string, tmp: string): Promise<{ dir: string; home: string }> {
    return settle(() => {
      ownerOnlyDirectory(this.o.dir);
      const dir = join(realpathSync(this.o.dir), 'agents', ...key.split('/').filter((x) => x !== '' && x !== '.' && x !== '..'));
      rmSync(dir, { recursive: true, force: true });
      mkdirSync(dir, { recursive: true, mode: 0o700 });
      const home = join(tmp, 'home');
      mkdirSync(home, { recursive: true, mode: 0o700 });
      return { dir, home };
    });
  }

  writeFiles(files: Readonly<Record<string, string>>): Promise<void> {
    return settle(() => {
      for (const [path, text] of Object.entries(files)) {
        mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
        writeFileSync(path, text, { mode: 0o600 });
      }
    });
  }

  realpath(path: string): Promise<string | null> {
    return settle(() => (existsSync(path) ? realpathSync.native(path).normalize('NFC') : null));
  }

  readFile(path: string): Promise<string | null> {
    return settle(() => (existsSync(path) ? readFileSync(path, 'utf8') : null));
  }

  writeFile(path: string, text: string): Promise<void> {
    return settle(() => {
      const temp = `${path}.${String(process.pid)}.${String(Date.now())}.tmp`;
      try {
        writeFileSync(temp, text, { mode: 0o644, flag: 'wx' });
        renameSync(temp, path);
      } finally {
        rmSync(temp, { force: true });
      }
    });
  }

  toolTmp(): Promise<string> {
    return settle(() => {
      ownerOnlyDirectory(this.o.dir);
      return mkdtempSync(join(realpathSync(this.o.dir), 'tool-tmp-'));
    });
  }
}
