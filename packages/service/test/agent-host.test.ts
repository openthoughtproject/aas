import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import type { Socket } from 'node:net';
import { createServer } from 'node:net';
import { join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { vi } from 'vitest';
import { agentHostOptions, startAgentHost } from '../src/index.js';

// /tmp, not the platform's deep temporary folder: socket paths have a small limit.
const dir = realpathSync(mkdtempSync('/tmp/aas-agent-host-'));
afterAll(() => {
  rmSync(dir, { recursive: true, force: true });
});
async function until(f: () => boolean): Promise<void> {
  for (let i = 0; i < 200 && !f(); i += 1) await new Promise((r) => setTimeout(r, 10));
  expect(f()).toBe(true);
}

describe('the agent host\'s connection', () => {
  it('connects to every node there is, again when one goes, and to nothing once closed', async () => {
    const sockets = join(dir, 'agents');
    // No folder yet: nothing to connect to.
    const host = startAgentHost({ sockets, helper: '/none', dir: join(dir, 'own'), retryMs: 20 });
    await new Promise((r) => setTimeout(r, 60));
    expect(host.connected()).toBe(0);
    mkdirSync(sockets);
    // A socket a dead node left behind is tried and dropped.
    writeFileSync(join(sockets, 'dead.sock'), '');
    writeFileSync(join(sockets, 'notes.txt'), '');
    const seen: Socket[] = [];
    const servers = ['n1', 'n2'].map(() => createServer((s) => seen.push(s)));
    await new Promise<void>((r) => servers[0]?.listen(join(sockets, 'n1.sock'), r));
    await new Promise<void>((r) => servers[1]?.listen(join(sockets, 'n2.sock'), r));
    await until(() => host.connected() === 2 && seen.length === 2);
    seen[0]?.destroy();
    await until(() => seen.length === 3 && host.connected() === 2);
    host.close();
    await until(() => host.connected() === 0);
    await new Promise((r) => setTimeout(r, 80));
    expect(seen.length).toBe(3);
    for (const s of servers) s.close();
  });

  it('takes its socket from Standard mode\'s run folder, and runs as a program until told to stop', async () => {
    expect(agentHostOptions({ XDG_STATE_HOME: '/st', AAS_SANDBOX_HELPER: '/h' }, { platform: 'linux', execPath: '/x/node' })).toEqual({ sockets: '/run/aas/agents', helper: '/h', dir: '/st/aas-agent-host' });
    expect(agentHostOptions({}, { platform: 'darwin', execPath: '/x/node' })).toMatchObject({ sockets: '/Library/Application Support/AAS/run/agents', helper: '/x/sandbox-helper' });
    const handlers: Record<string, () => void> = {};
    const on = vi.spyOn(process, 'on').mockImplementation(((event: string, f: () => void) => {
      handlers[event] = f;
      return process;
    }) as never);
    try {
      const program = '../src/agent-host-bin.js';
      await import(/* @vite-ignore */ program);
      handlers.SIGTERM?.();
      expect(process.exitCode).toBe(0);
    } finally {
      on.mockRestore();
      process.exitCode = undefined;
    }
  });
});
