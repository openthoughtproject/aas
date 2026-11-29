import type { AgentWritablePath, CanonicalPath } from '@aas/core';
import { AasFailure, isAgentWritable, within } from '@aas/core';

/**
 * What one sandboxed process may touch (decision log §22; plan Phase 2). The Sentinel builds it from the
 * attempt's contract; the platform back-ends turn it into Landlock rules or a Seatbelt profile. Every
 * path is a real path (symlinks resolved by the caller), because both kernels enforce on real paths.
 */
export type SandboxLimits = {
  /** Open descriptors. */
  readonly files: number;
  readonly cpuSeconds: number;
  /** The largest file the process may write. */
  readonly fileSizeBytes: number;
  /** Processes of this user, counted the kernel's way: set it to the current count plus an allowance. */
  readonly processes: number;
  /** Address space in bytes. Linux only: macOS does not enforce it, so it is not sent there. */
  readonly memoryBytes?: number;
};

export type SandboxPolicy = {
  readonly projectRoot: CanonicalPath;
  /** Read grants from the contract, inside the project. Protected names are cut out of them. */
  readonly read: readonly CanonicalPath[];
  /** Write grants from the contract (they include read). Protected names are cut out of them. */
  readonly write: readonly AgentWritablePath[];
  /** Read-only system and toolchain roots, outside the project. */
  readonly system: readonly CanonicalPath[];
  /** Device files the process may read and write, such as /dev/null. */
  readonly devices: readonly CanonicalPath[];
  /** A private temporary directory, read-write, outside the project. */
  readonly tmp: CanonicalPath;
  /** The whole environment: nothing is inherited. */
  readonly env: Readonly<Record<string, string>>;
  readonly limits: SandboxLimits;
  /**
   * Named channels passed in besides stdin, stdout and stderr, such as the gateway connection. Channel i
   * reaches the program as descriptor 3 + i, announced in its environment as `AAS_<NAME>_FD`.
   */
  readonly channels: readonly string[];
  /**
   * The one loopback port the program may connect to (the model relay, founder ruling 2026-11-13): on Linux
   * through the connection supervisor, which allows exactly `127.0.0.1:<port>`; on macOS by the profile.
   */
  readonly relayPort?: number;
  /**
   * Linux: let the program read its own `/proc/self` and the system counters `/proc/cpuinfo`, `/proc/meminfo`
   * and `/proc/stat`, which runtimes such as Bun read at start (Phase 4 spike). Nothing else under `/proc`.
   */
  readonly selfInfo?: boolean;
};

/** Characters a path in a profile or rule may not contain: quotes, backslashes and control characters. */
const UNSAFE = /["\\\p{Cc}]/u;
const ENV_KEY = /^[A-Za-z_][A-Za-z0-9_]*$/;
const CHANNEL = /^[A-Z][A-Z0-9_]{0,31}$/;

/** The descriptor a channel reaches the program on, and the variable that announces it. */
export function channelFd(index: number): number {
  return 3 + index;
}
export function channelVariable(name: string): string {
  return `AAS_${name}_FD`;
}

function refuse(message: string, details: unknown): never {
  throw new AasFailure('usage.invalid_argument', message, details);
}

/** Refuses a policy that could grant more than its parts say. Returns nothing when it is sound. */
export function checkPolicy(p: SandboxPolicy): void {
  const all = [p.projectRoot, p.tmp, ...p.read, ...p.write, ...p.system, ...p.devices];
  const unsafe = all.filter((path) => UNSAFE.test(path));
  if (unsafe.length > 0) refuse('A sandbox path may not contain quotes, backslashes or control characters.', { paths: unsafe });
  // Both kinds of grant lie inside the project and never on or under a protected name (checked from the
  // project root down, so a project kept under a folder such as ~/.aas is still a project).
  const outside = [...p.read, ...p.write].filter((g) => !isAgentWritable(g, p.projectRoot));
  if (outside.length > 0) refuse('A grant must lie inside the project and never be a protected path.', { paths: outside });
  if (within(p.tmp, p.projectRoot) || within(p.projectRoot, p.tmp)) refuse('The private temporary directory must lie outside the project.', { tmp: p.tmp });
  const overlapping = p.system.filter((s) => within(s, p.projectRoot) || within(p.projectRoot, s));
  if (overlapping.length > 0) refuse('System paths are read-only roots outside the project.', { paths: overlapping });
  const keys = Object.keys(p.env).filter((k) => !ENV_KEY.test(k) || (p.env[k] ?? '').includes('\0'));
  if (keys.length > 0) refuse('Environment names are identifiers and values contain no NUL.', { keys });
  const limits = Object.entries(p.limits).filter(([, v]) => !Number.isSafeInteger(v) || v < 1);
  if (limits.length > 0) refuse('Every limit is a positive integer.', { limits: limits.map(([k]) => k) });
  const badNames = p.channels.filter((c, i) => !CHANNEL.test(c) || p.channels.indexOf(c) !== i);
  if (badNames.length > 0) refuse('Channel names are distinct upper-case identifiers.', { channels: badNames });
  if (p.relayPort !== undefined && (!Number.isSafeInteger(p.relayPort) || p.relayPort < 1 || p.relayPort > 65535)) refuse('The relay port is between 1 and 65535.', { relayPort: p.relayPort });
  const clashes = p.channels.map(channelVariable).filter((v) => Object.hasOwn(p.env, v));
  if (clashes.length > 0) refuse('The environment may not set a channel\'s own variable.', { keys: clashes });
}
