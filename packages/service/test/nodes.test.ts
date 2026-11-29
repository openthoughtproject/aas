import { existsSync, mkdirSync, mkdtempSync, readdirSync, realpathSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { cores, nodeCount, startMachine } from '../src/index.js';
import { ask } from '../../../test/support/e2e.js';

const program = join(import.meta.dirname, 'fixtures', 'fake-engine.mjs');
// /tmp, not the platform's deep temporary folder: socket paths have a small limit.
const dir = realpathSync(mkdtempSync('/tmp/aas-nodes-'));
afterAll(() => {
  rmSync(dir, { recursive: true, force: true });
});
const gone = (pid: number | null): boolean => {
  try {
    process.kill(pid ?? 0, 0);
    return pid === null;
  } catch {
    return true;
  }
};

describe('the service and its nodes', () => {
  it('fits three nodes on 4 or more cores, two on 2 or 3, one below, and fewer when asked', () => {
    expect([1, 2, 3, 4, 16].map((c) => nodeCount(c))).toEqual([1, 2, 2, 3, 3]);
    expect([nodeCount(16, 2), nodeCount(16, '9'), nodeCount(2, 3), nodeCount(4, 0), nodeCount(4, 'many'), nodeCount(4, '')]).toEqual([2, 3, 2, 1, 3, 1]);
    expect(cores()).toBeGreaterThan(0);
  });

  it('starts Laya and the nodes, says what runs, refuses a second service, and stops them all', { timeout: 20_000 }, async () => {
    const runDir = join(dir, 'm1');
    // Agents sockets nodes left behind are cleared before any node starts.
    mkdirSync(join(runDir, 'agents'), { recursive: true });
    writeFileSync(join(runDir, 'agents', 'old.sock'), '');
    writeFileSync(join(runDir, 'agents', 'keep.txt'), '');
    const machine = await startMachine({ stateDir: runDir, runDir, nodes: 2, program, args: ['node'], layaDir: join(dir, 'ready'), engine: program });
    expect(readdirSync(join(runDir, 'agents'))).toEqual(['keep.txt']);
    expect(machine).toMatchObject({ control: join(runDir, 'host.sock'), isolation: 'basic', nodes: 2, engineProblem: undefined });
    const pids = machine.pids();
    expect(pids.every((p) => !gone(p))).toBe(true);
    expect(statSync(join(runDir, 'service.sock')).mode & 0o777).toBe(0o600);
    const said = await ask(join(runDir, 'service.sock'), { id: '1', op: 'nodes' });
    expect(said).toMatchObject({ ok: true, data: { nodes: [{ pid: pids[0], restarts: 0 }, { pid: pids[1], restarts: 0 }], engine: { restarts: 0 } } });
    // Each start of a node has an id the service gave it.
    const ids = (said as { data: { nodes: { node: string }[] } }).data.nodes.map((n) => n.node);
    expect(ids.every((n) => /^host-[0-9a-f]{8}$/.test(n))).toBe(true);
    expect(new Set(ids).size).toBe(2);
    await expect(startMachine({ stateDir: runDir, runDir, nodes: 1, program, args: ['node'] })).rejects.toThrow('Another aas-sentinel');
    await machine.close();
    expect(pids.every((p) => gone(p))).toBe(true);
    expect(existsSync(join(runDir, 'service.sock'))).toBe(false);
  });

  it('says why there is no Laya, and gives up, having started nothing, when a node does not start', { timeout: 20_000 }, async () => {
    const runDir = join(dir, 'm2');
    const lines: string[] = [];
    const machine = await startMachine({ stateDir: runDir, runDir, nodes: 1, program, args: ['node'], layaDir: join(dir, 'fail'), engine: program, log: (l) => lines.push(l) });
    expect(machine.engineProblem).toContain('pinned hash');
    expect(await ask(join(runDir, 'service.sock'), { id: '1', op: 'nodes' })).toMatchObject({ ok: true, data: { engine: null } });
    await machine.close();
    // The real Laya program, given no bundle; and a node whose ready message names no node, ending once.
    const real = await startMachine({ stateDir: runDir, runDir, nodes: 1, program, args: ['die-once', join(dir, 'm2-marker')], layaDir: join(dir, 'nothing'), restartMs: 10, startMs: 20_000, aliveMs: 10_000 });
    expect(real.engineProblem).toBeDefined();
    const first = real.pids()[0];
    for (let i = 0; i < 200 && (real.pids()[0] === first || real.pids()[0] === null); i += 1) await new Promise((r) => setTimeout(r, 20));
    await real.close();
    await expect(startMachine({ stateDir: runDir, runDir, nodes: 2, program, args: ['exit'] })).rejects.toThrow('Node 1 ended before it was ready (3)');
    expect(existsSync(join(runDir, 'service.sock'))).toBe(false);
  });

  it('starts a node again when it ends, clearing the agents socket it left, in a folder the human\'s group may enter', { timeout: 20_000 }, async () => {
    const runDir = join(dir, 'm3');
    const gid = process.getgid?.() ?? 0;
    mkdirSync(join(runDir, 'agents'), { recursive: true });
    const machine = await startMachine({ stateDir: join(dir, 'm3-state'), runDir, socketGroup: gid, nodes: 1, program, args: ['node-die-once', join(runDir, 'agents')], restartMs: 10 });
    expect(statSync(runDir).mode & 0o777).toBe(0o750);
    expect(machine.isolation).toBe('standard');
    const first = machine.pids()[0];
    for (let i = 0; i < 200 && (machine.pids()[0] === first || machine.pids()[0] === null); i += 1) await new Promise((r) => setTimeout(r, 20));
    expect(machine.pids()[0]).not.toBe(first);
    expect(readdirSync(join(runDir, 'agents')).filter((n) => n.endsWith('.sock'))).toEqual([]);
    await machine.close();
  });
});
