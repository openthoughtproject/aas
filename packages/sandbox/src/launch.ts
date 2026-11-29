import { spawn } from 'node:child_process';
import { homedir } from 'node:os';
import { join } from 'node:path';
import type { ChildProcess, StdioOptions } from 'node:child_process';
import { lstatSync, readdirSync, realpathSync, statSync } from 'node:fs';
import type { Dirent } from 'node:fs';
import type { CanonicalPath } from '@aas/core';
import { AasFailure, canonicalPath, isCanonicalPath, within } from '@aas/core';
import type { EntryKind, TreeReader } from './linux.js';
import { linuxRules } from './linux.js';
import type { SandboxPolicy } from './policy.js';
import { channelFd, channelVariable, checkPolicy } from './policy.js';
import { seatbeltProfile } from './seatbelt.js';

/**
 * Starting a process in the sandbox: the helper's arguments for a policy, and the spawn itself. Every
 * process started for an agent goes through here (decision log §22). The helper starts with an empty
 * environment in its own session (no controlling terminal), and passes on only what the policy names.
 */

export type Platform = 'linux' | 'macos';

export type LaunchRequest = {
  /** Real, absolute path of the program: no PATH lookup. */
  readonly program: CanonicalPath;
  readonly args: readonly string[];
  readonly cwd: CanonicalPath;
};

export function currentPlatform(): Platform {
  if (process.platform === 'linux') return 'linux';
  if (process.platform === 'darwin') return 'macos';
  throw new AasFailure('unavailable.sandbox', 'AAS sandboxes agents on Linux and macOS only.', { platform: process.platform });
}

function kindOf(entry: { isDirectory(): boolean; isFile(): boolean; isSymbolicLink(): boolean }): EntryKind {
  if (entry.isSymbolicLink()) return 'symlink';
  if (entry.isDirectory()) return 'dir';
  return entry.isFile() ? 'file' : 'other';
}

/** The real filesystem, read without following symlinks. */
export const nodeTree: TreeReader = {
  kind: (path) => {
    try {
      return kindOf(lstatSync(path));
    } catch {
      return 'missing';
    }
  },
  list: (dir) => readdirSync(dir, { withFileTypes: true }).map((e: Dirent) => ({ name: e.name, kind: kindOf(e) })),
};

/** Real paths of those that exist, without duplicates: both kernels enforce on real paths. */
export function realPaths(paths: readonly string[]): CanonicalPath[] {
  const out = new Set<CanonicalPath>();
  for (const p of paths) {
    try {
      out.add(canonicalPath(realpathSync(p)));
    } catch {
      // A root that does not exist on this machine grants nothing.
    }
  }
  return [...out].sort();
}

const SYSTEM_ROOTS: Record<Platform, readonly string[]> = {
  linux: ['/usr', '/bin', '/sbin', '/lib', '/lib64', '/etc'],
  macos: ['/usr', '/bin', '/sbin', '/System', '/private/etc', '/private/var/db/timezone', '/Library/Apple', '/Library/Developer/CommandLineTools', '/Applications/Xcode.app/Contents/Developer'],
};

const DEVICES = ['/dev/null', '/dev/zero', '/dev/random', '/dev/urandom'];

/** The read-only system roots that exist on this machine, as real paths. */
export function systemRoots(platform: Platform, extra: readonly string[] = []): CanonicalPath[] {
  return realPaths([...SYSTEM_ROOTS[platform], ...extra]);
}

/**
 * Every account's home folder this machine shows, as real paths: this process's own, and each folder under
 * /Users or /home. In Standard mode the Sentinel's account has no home, while the human's (where agents run) is the
 * one to guard, so a check against this process's home alone guards nothing (security review, 2026-11-28).
 */
export function homeFolders(bases: readonly string[] = ['/Users', '/home'], own: string = homedir()): CanonicalPath[] {
  const found = [own];
  for (const base of bases) {
    let names: string[];
    try {
      names = readdirSync(base);
    } catch {
      continue;
    }
    for (const name of names) if (!name.startsWith('.') && name !== 'Shared') found.push(join(base, name));
  }
  return realPaths(found);
}

export function devicePaths(): CanonicalPath[] {
  return realPaths(DEVICES);
}

/** The helper's arguments for one launch. Pure apart from reading the granted trees on Linux. */
export function helperArguments(platform: Platform, policy: SandboxPolicy, request: LaunchRequest, tree: TreeReader = nodeTree): string[] {
  checkPolicy(policy);
  const out = ['launch'];
  if (platform === 'linux') for (const [access, path] of linuxRules(policy, tree)) out.push('--path', `${access}:${path}`);
  else out.push('--seatbelt-profile', seatbeltProfile(policy));
  const env: Record<string, string> = { ...policy.env };
  policy.channels.forEach((name, i) => (env[channelVariable(name)] = String(channelFd(i))));
  for (const [key, value] of Object.entries(env).sort(([a], [b]) => (a < b ? -1 : 1))) out.push('--env', `${key}=${value}`);
  out.push('--cwd', request.cwd);
  policy.channels.forEach((_, i) => out.push('--keep-fd', String(channelFd(i))));
  const l = policy.limits;
  out.push('--limit', `files=${String(l.files)}`, '--limit', `cpu=${String(l.cpuSeconds)}`, '--limit', `file-size=${String(l.fileSizeBytes)}`, '--limit', `processes=${String(l.processes)}`);
  if (platform === 'linux' && l.memoryBytes !== undefined) out.push('--limit', `memory=${String(l.memoryBytes)}`);
  if (platform === 'linux' && policy.relayPort !== undefined) out.push('--allow-connect', `127.0.0.1:${String(policy.relayPort)}`);
  out.push('--', request.program, ...request.args);
  return out;
}

/**
 * Refuses a helper the confined process could have replaced: it must be its own real path, a file owned by
 * this user or root, writable by no one else, and outside everything the policy grants.
 */
export function checkHelper(helper: string, policy?: SandboxPolicy): void {
  const refuse = (why: string): never => {
    throw new AasFailure('unavailable.sandbox', `The sandbox helper cannot be trusted: ${why}.`, { helper });
  };
  let real: string;
  try {
    real = realpathSync(helper);
  } catch {
    return refuse('it does not exist');
  }
  if (real !== helper || !isCanonicalPath(real)) refuse('it is not its own real, absolute path');
  const st = statSync(real);
  // Linux and macOS only (currentPlatform), where getuid always exists.
  const uid = (process.getuid as () => number)();
  if (!st.isFile()) refuse('it is not a file');
  if (st.uid !== uid && st.uid !== 0) refuse('it belongs to another user');
  if ((st.mode & 0o022) !== 0) refuse('others can write to it');
  if (policy !== undefined) {
    const reachable = [policy.projectRoot, policy.tmp, ...policy.read, ...policy.write];
    if (reachable.some((root) => within(canonicalPath(real), root))) refuse('it lies inside what the sandbox can reach');
  }
}

/**
 * Starts the helper, which confines itself and becomes the program. The helper is checked first. Each
 * entry in `channels` is placed where its named channel expects it (descriptor 3 + i): an open descriptor,
 * or `'pipe'` for a fresh connected pair whose other end is `child.stdio[3 + i]` (how the Sentinel hands
 * each attempt its gateway: nothing to connect to, nothing another process can reach).
 */
export function launch(helper: string, args: readonly string[], stdio: StdioOptions = 'pipe', policy?: SandboxPolicy, channels: readonly (number | 'pipe')[] = []): ChildProcess {
  checkHelper(helper, policy);
  if (channels.length !== (policy?.channels.length ?? 0)) {
    throw new AasFailure('usage.invalid_argument', 'Pass one descriptor or pipe for each channel the policy names.', { expected: policy?.channels.length ?? 0, given: channels.length });
  }
  const base: StdioOptions = Array.isArray(stdio) ? stdio.slice(0, 3) : [stdio, stdio, stdio];
  return spawn(helper, args, { env: {}, stdio: [...base, ...channels], detached: true });
}
