import { randomBytes } from 'node:crypto';
import { lstatSync, readdirSync, renameSync, rmSync } from 'node:fs';
import type { Server } from 'node:net';
import { connect } from 'node:net';
import { dirname, join } from 'node:path';

/**
 * A socket that passes from node to node (the host's and each project's control socket). It is bound under a private
 * name beside its path and renamed over it, so the path always names a live socket, and a server that closes later
 * (a deposed leader stepping down: closing a Unix socket server removes the path it was bound to) removes only its
 * own private name, never the socket another node has since published (security review, Phase 9).
 */
export async function publishSocket(server: Server, path: string, protect: (bound: string) => void): Promise<string> {
  await sweepLeftovers(dirname(path));
  // No longer than the shortest such path's own name (host.sock), since socket paths have a small limit.
  const bound = join(dirname(path), `.t-${randomBytes(3).toString('hex')}`);
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(bound, () => {
      server.off('error', reject);
      resolve();
    });
  });
  try {
    protect(bound);
    renameSync(bound, path);
  } catch (e) {
    server.close();
    rmSync(bound, { force: true });
    throw e;
  }
  return identity(path) as string;
}

/** A private name publishSocket binds under. */
const PRIVATE_NAME = /^\.t-[0-9a-f]{6}$/;

/**
 * Removes the private names a node left when it died between binding and renaming. Only a socket nothing answers on
 * is removed: another node's that is being published answers, so it is kept.
 */
export async function sweepLeftovers(dir: string): Promise<void> {
  let names: string[];
  try {
    names = readdirSync(dir).filter((n) => PRIVATE_NAME.test(n));
  } catch {
    return;
  }
  for (const name of names) {
    const left = join(dir, name);
    try {
      if (lstatSync(left).isSocket() && !(await socketAnswers(left))) rmSync(left, { force: true });
    } catch {
      // Gone already, or not ours to read: left alone.
    }
  }
}

/** Which file a path names, as device and inode; none if nothing is there. */
export function identity(path: string): string | undefined {
  try {
    const st = lstatSync(path);
    return `${String(st.dev)}:${String(st.ino)}`;
  } catch {
    return undefined;
  }
}

/**
 * Whether something answers on a socket's path. Refused, missing or not a socket means dead (a server that crashed
 * leaves its file behind); any other failure (permissions, say) counts as alive, so nothing live is ever taken for dead and removed.
 * The one test of this, for the host's socket and every control socket.
 */
export function socketAnswers(path: string): Promise<boolean> {
  return new Promise<boolean>((resolve) => {
    const probe = connect(path);
    probe.once('connect', () => {
      probe.destroy();
      resolve(true);
    });
    probe.once('error', (e: NodeJS.ErrnoException) => {
      resolve(!['ECONNREFUSED', 'ENOENT', 'ENOTSOCK'].includes(String(e.code)));
    });
  });
}
