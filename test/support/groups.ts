import type { ChildProcess } from 'node:child_process';

const groups = new Set<number>();

/**
 * Remembers a long-lived process (a Sentinel, a node) that was started with `detached: true`, so in a process group of
 * its own, so `killGroups` ends it and everything it started even when a test fails part way, instead of leaving
 * nodes and Laya running.
 */
export const inGroup = <T extends ChildProcess>(child: T): T => {
  if (child.pid !== undefined) groups.add(child.pid);
  return child;
};

/** Kills every group `inGroup` remembered that is still there. */
export const killGroups = (): void => {
  for (const pid of groups) {
    try {
      process.kill(-pid, 'SIGKILL');
    } catch {
      // The group has already gone.
    }
  }
  groups.clear();
};
