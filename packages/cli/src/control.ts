import { existsSync, lstatSync, readdirSync, readFileSync } from 'node:fs';
import { connect } from 'node:net';
import { homedir } from 'node:os';
import { join } from 'node:path';
import type { Json } from '@aas/core';
import { AasFailure, isReasonCode, standardPaths } from '@aas/core';

/** Talking to the Sentinel's control socket: one request, one reply, then the connection closes. */

export function defaultStateDir(env: NodeJS.ProcessEnv = process.env, platform: NodeJS.Platform = process.platform, modeFile = standardPaths(platform).mode): string {
  // In Standard mode the sockets are in the system's run folder, whatever the environment says.
  if (existsSync(modeFile)) return standardPaths(platform).run;
  if (env.AAS_STATE_DIR !== undefined && env.AAS_STATE_DIR !== '') return env.AAS_STATE_DIR;
  return platform === 'darwin' ? join(homedir(), 'Library', 'Application Support', 'AAS') : join(env.XDG_STATE_HOME ?? join(homedir(), '.local', 'state'), 'aas');
}

/**
 * In Standard mode a socket in the run folder must belong to the account the root-owned record names, so nothing in
 * the human's account can stand in for the Sentinel there. Throws if it does not.
 */
export function checkOwner(socketPath: string, platform: NodeJS.Platform = process.platform, modeFile = standardPaths(platform).mode, runDir = standardPaths(platform).run): void {
  if (!socketPath.startsWith(`${runDir}/`) || !existsSync(modeFile)) return;
  const m = /^aas-mode\/1 standard uid=(\d{1,10}) gid=\d{1,10}\n$/.exec(readFileSync(modeFile, 'utf8'));
  let owner: number | undefined;
  try {
    owner = lstatSync(socketPath).uid;
  } catch {
    return;
  }
  if (m === null || owner !== Number(m[1])) throw new AasFailure('integrity.hash_mismatch', `${socketPath} does not belong to the Sentinel's account; AAS will not talk to it.`, { socket: socketPath });
}

export function ask(stateDir: string, op: string, args: Record<string, Json> = {}, timeoutMs = 10_000, socketPath = join(stateDir, 'control.sock')): Promise<Json> {
  return new Promise((resolve, reject) => {
    // A throw here is the rejection.
    checkOwner(socketPath);
    const socket = connect(socketPath);
    let text = '';
    const timer = setTimeout(() => {
      socket.destroy();
      reject(new AasFailure('unavailable.sentinel', 'The Sentinel did not answer in time.', {}));
    }, timeoutMs);
    socket.on('connect', () => socket.write(`${JSON.stringify({ id: '1', op, ...args })}\n`));
    socket.on('data', (chunk: Buffer) => {
      text += chunk.toString('utf8');
      const nl = text.indexOf('\n');
      if (nl < 0) return;
      clearTimeout(timer);
      socket.end();
      const reply = JSON.parse(text.slice(0, nl)) as { ok: boolean; data?: Json; error?: { code: string; message: string } };
      if (reply.ok) resolve(reply.data ?? null);
      else {
        const code = reply.error?.code ?? '';
        reject(new AasFailure(isReasonCode(code) ? code : 'internal.unexpected', reply.error?.message ?? 'The Sentinel refused.', {}));
      }
    });
    socket.on('error', () => {
      clearTimeout(timer);
      reject(new AasFailure('unavailable.sentinel', 'The Sentinel is not running (no control socket answered).', { stateDir }));
    });
  });
}

/**
 * The state folder of the project `dir` is in. With the machine's Sentinel running (its `host.sock`), it says
 * which project that is and where its sockets are; a Sentinel serving one project directly uses `stateDir`.
 */
export async function projectState(stateDir: string, dir: string, timeoutMs = 10_000): Promise<string> {
  const host = join(stateDir, 'host.sock');
  if (!existsSync(host)) return stateDir;
  const p = (await ask(stateDir, 'which', { dir }, timeoutMs, host)) as { state: string };
  return p.state;
}

const sockets = (folder: string, sub: string): string[] => {
  try {
    return readdirSync(join(folder, sub)).sort().map((f) => join(folder, sub, f));
  } catch {
    return [];
  }
};

/**
 * "Stop everything" sent to every socket there is, for every project: each leader's control socket and each
 * node's own socket, so it works with a leader dead or the machine's Sentinel unable to answer. Succeeds if any
 * node answered; counts what all of them stopped.
 */
export async function stopEverywhere(stateDir: string, timeoutMs = 10_000): Promise<{ stopped: number; nodes: number }> {
  const folders = [stateDir, ...sockets(stateDir, 'p')];
  const targets = folders.flatMap((f) => [join(f, 'control.sock'), ...sockets(f, 'nodes').filter((s) => s.endsWith('.sock'))].map((path) => ({ folder: f, path })));
  const answers = await Promise.allSettled(targets.map(async (t) => ({ folder: t.folder, v: (await ask(stateDir, 'stop', {}, timeoutMs, t.path)) as { stopped?: number; pid?: number; node?: string | null } })));
  const byProject = new Map<string, number>();
  const nodes = new Set<string>();
  for (const a of answers) {
    if (a.status !== 'fulfilled') continue;
    const { folder, v } = a.value;
    // A leader answers on control.sock and on its own socket: one project on one node, counted once, at its best.
    const node = `${String(v.pid)}/${String(v.node)}`;
    nodes.add(node);
    const key = `${folder}|${node}`;
    byProject.set(key, Math.max(byProject.get(key) ?? 0, v.stopped ?? 0));
  }
  if (nodes.size === 0) throw new AasFailure('unavailable.sentinel', 'No Sentinel node answered the stop.', { stateDir });
  return { stopped: [...byProject.values()].reduce((n, x) => n + x, 0), nodes: nodes.size };
}
