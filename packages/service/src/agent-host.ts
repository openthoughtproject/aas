import { readdirSync } from 'node:fs';
import type { Socket } from 'node:net';
import { connect } from 'node:net';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { standardPaths } from '@aas/core';
import type { Json } from '@aas/core';
import { LocalHands, serveHands } from '@aas/sentinel';
import { setupSteps } from './setup.js';

/**
 * The agent host (docs/standard-mode-design.md): AAS's hands in the human's account, for a Sentinel that runs in its
 * own. Every node of the Sentinel has a socket in `sockets` (Phase 9); the agent host keeps a connection to each and
 * does what it is asked with its own LocalHands (`dir` is its owner-only folder for tools and temporary files). If a
 * node goes away it stops what that node started, and it looks for nodes again until it is told to close.
 */
export type AgentHostOptions = {
  /** The folder holding each node's agents socket. */
  readonly sockets: string;
  readonly helper: string;
  readonly dir: string;
  /** How long to wait before dialling again; a second by default. */
  readonly retryMs?: number;
  /** The setup steps it does in the person's account (setup.ts); the person's own by default. */
  readonly setup?: Readonly<Record<string, (a: { readonly [k: string]: unknown }) => unknown>>;
};

export type AgentHost = {
  /** How many nodes it is connected to. */
  connected(): number;
  close(): void;
};

export function startAgentHost(o: AgentHostOptions): AgentHost {
  const hands = new LocalHands({ helper: o.helper, dir: o.dir });
  // What it launched for any node: the only groups any node may ask it to stop.
  const started = new Set<number>();
  // Setup from the console, done here because only this account can see the person's agents and folders.
  const setup = (o.setup ?? setupSteps(homedir(), process.env)) as Readonly<Record<string, (a: { readonly [k: string]: Json }) => Json>>;
  let closed = false;
  // Each node's socket, while dialling or connected.
  const links = new Map<string, { socket: Socket; up: boolean }>();
  const dial = (path: string): void => {
    const s = connect(path);
    const link = { socket: s, up: false };
    links.set(path, link);
    s.on('connect', () => {
      link.up = true;
      serveHands(s, hands, started, setup);
    });
    // A path is dialled again only once its last connection has closed.
    s.on('close', () => links.delete(path));
    s.on('error', () => undefined);
  };
  const look = (): void => {
    if (closed) return;
    let names: string[] = [];
    try {
      names = readdirSync(o.sockets).filter((n) => n.endsWith('.sock'));
    } catch {
      // No nodes yet.
    }
    for (const name of names) if (!links.has(join(o.sockets, name))) dial(join(o.sockets, name));
  };
  look();
  const timer = setInterval(look, o.retryMs ?? 1000);
  timer.unref();
  return {
    connected: () => [...links.values()].filter((l) => l.up && !l.socket.destroyed).length,
    close: () => {
      closed = true;
      clearInterval(timer);
      for (const l of links.values()) l.socket.destroy();
    },
  };
}

/**
 * aas-agent-host's defaults, apart from the process (agent-host-bin.ts): the nodes' agents sockets in Standard
 * mode's run folder, the sandbox helper beside this program (or AAS_SANDBOX_HELPER), and an owner-only folder of its
 * own in the human's state folder.
 */
export function agentHostOptions(env: NodeJS.ProcessEnv, o: { readonly platform: NodeJS.Platform; readonly execPath: string }): AgentHostOptions {
  return {
    sockets: join(standardPaths(o.platform).run, 'agents'),
    helper: env.AAS_SANDBOX_HELPER ?? join(dirname(o.execPath), 'sandbox-helper'),
    dir: join(env.XDG_STATE_HOME ?? join(homedir(), '.local', 'state'), 'aas-agent-host'),
  };
}
