import { spawn, spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, realpathSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { generateKeyPair, seedCustody, timestamp } from '@aas/core';
import { currentPlatform } from '@aas/sandbox';
import { MACHINE_MIGRATIONS, PROJECT_MIGRATIONS, heartbeat, migrate, open, recordProcess } from '@aas/store';
import type { LeaseState } from '../src/index.js';
import { ClusterNode, Sentinel, identity, killGroup, publishSocket, reapOrphans, socketAnswers, stopGroup, sweepLeftovers } from '../src/index.js';
import { processStart } from '../src/hands.js';
import { seedSigned } from '../../../test/support/contracts.js';

const helper = process.env.AAS_SANDBOX_HELPER ?? join(import.meta.dirname, '../../../target/release/sandbox-helper');
const platform = currentPlatform();
const dir = realpathSync(mkdtempSync(join(tmpdir(), 'aas-node-')));
const T = '2026-11-19T09:00:00.000Z';
const custody = seedCustody(generateKeyPair().privateKey);
afterAll(() => {
  rmSync(dir, { recursive: true, force: true });
});

function machineDb(name: string) {
  const machine = open(join(dir, `${name}.db`));
  migrate(machine, MACHINE_MIGRATIONS, { now: T });
  return machine;
}

function project(name: string, node: ClusterNode) {
  const db = open(':memory:');
  migrate(db, PROJECT_MIGRATIONS, { now: T });
  seedSigned(db, custody, { project: dir, now: timestamp(T), attempts: [] });
  return new Sentinel({ stateDir: join(dir, name), db, custody, helper, platform, cluster: { machine: node.machine, node: node.node, shared: node } });
}

describe('one cluster node for every project in a process', () => {
  it('leads for every project, keeps the lease when a project leaves, and steps them all down together', async () => {
    const machine = machineDb('m1');
    const node = new ClusterNode({ machine, node: 'N', stop: () => true, tickMs: 60_000, leaseTtlMs: 60_000 });
    expect(node.state).toBeUndefined();
    await node.start();
    expect(node.state).toMatchObject({ leader: true, term: 1 });
    const [a, b] = [project('a', node), project('b', node)];
    await a.listen();
    await b.listen();
    expect([a.leading, b.leading]).toEqual([true, true]);
    // A project closing no longer gives up the machine's lease.
    await a.close();
    await node.round();
    expect(b.leading).toBe(true);
    const lease = () => machine.prepare('SELECT holder, term, expires_at FROM leader_lease WHERE id = 1').get() as { holder: string; term: number; expires_at: number };
    expect(lease()).toMatchObject({ holder: 'N', term: 1 });
    expect(lease().expires_at).toBeGreaterThan(Date.now());
    // Another node takes over: every project here follows.
    heartbeat(machine, 'M', 1, Date.now());
    machine.prepare("UPDATE leader_lease SET holder = 'M', term = 2, expires_at = ? WHERE id = 1").run(Date.now() + 60_000);
    await node.round();
    expect(node.state).toMatchObject({ leader: false, term: 2, leaseUntil: 0 });
    expect(b.leading).toBe(false);
    await b.close();
    // Closing gives up only this node's own lease.
    await node.close();
    expect(lease().holder).toBe('M');
    expect(lease().expires_at).toBeGreaterThan(Date.now());
    machine.close();
  });

  it('keeps going past a member that fails or hangs, and keeps its role through a lost machine database until the lease runs out', async () => {
    const machine = machineDb('m2');
    const node = new ClusterNode({ machine, node: 'N2', stop: () => true, tickMs: 60_000, leaseTtlMs: 300, memberWaitMs: 50 });
    const heard: LeaseState[] = [];
    // Joined before any round: nothing is heard until the first. One member fails, one never answers.
    await node.join(() => Promise.reject(new Error('broken')));
    await node.join(() => new Promise<void>(() => undefined));
    const leave = await node.join((s) => {
      heard.push(s);
      return Promise.resolve();
    });
    expect(heard).toEqual([]);
    await node.round();
    expect(heard).toMatchObject([{ leader: true, term: 1 }]);
    // A member joining later hears the current state at once.
    await node.join((s) => {
      heard.push(s);
      return Promise.reject(new Error('broken too'));
    });
    expect(heard).toHaveLength(2);
    leave();
    // The machine database is gone: the node keeps leading while its lease lasts, then follows.
    machine.close();
    await node.round();
    expect(node.state).toMatchObject({ leader: true, term: 1 });
    await new Promise((r) => setTimeout(r, 350));
    await node.round();
    expect(node.state).toEqual({ leader: false, term: 1, leaseUntil: 0 });
    expect(heard).toHaveLength(4);
    await node.close();
  });

  it('stops, as leader, the process groups a dead node left behind, only those it started, keeps one it cannot stop yet, and forgets long-dead nodes', async () => {
    const machine = machineDb('m3');
    heartbeat(machine, 'dead', 1, 0);
    heartbeat(machine, 'ancient', 1, 0);
    const child = spawn('/bin/sh', ['-c', 'sleep 30'], { detached: true, stdio: 'ignore' });
    const stubborn = spawn('/bin/sh', ['-c', 'sleep 30'], { detached: true, stdio: 'ignore' });
    const [pid, kept] = [child.pid ?? 0, stubborn.pid ?? 0];
    recordProcess(machine, 'p1', 'a1', 'dead', pid, processStart(pid));
    // A process id since reused by something else: forgotten, never signalled.
    recordProcess(machine, 'p1', 'a2', 'dead', process.pid, 'some other start');
    // One that cannot be stopped now (no agent host yet, say): kept for the next round.
    recordProcess(machine, 'p1', 'a3', 'dead', kept, processStart(kept));
    const stopped: number[] = [];
    const node = new ClusterNode({ machine, node: 'N3', stop: (pgid) => {
      stopped.push(pgid);
      return pgid === kept ? false : killGroup(pgid);
    } });
    await node.start();
    expect(stopped.sort()).toEqual([pid, kept].sort());
    expect(machine.prepare('SELECT attempt FROM attempt_processes').all()).toEqual([{ attempt: 'a3' }]);
    // The long-dead node with nothing recorded is forgotten; the one still holding a record stays.
    expect((machine.prepare('SELECT id FROM nodes ORDER BY id').all() as { id: string }[]).map((r) => r.id)).toEqual(['N3', 'dead']);
    await node.close();
    killGroup(kept);
    machine.close();
  });
});

describe('a dead node\'s orphans', () => {
  it('stops what is left of a group whose first process died with its node', async () => {
    const machine = machineDb('orphans');
    // A group whose first process has gone, leaving a long sleep in it: as a keeper killed with its node leaves.
    const leader = spawn('/bin/sh', ['-c', 'sleep 47 >/dev/null 2>&1 & echo $!; exit 0'], { detached: true, stdio: ['ignore', 'pipe', 'ignore'] });
    const pgid = leader.pid as number;
    const started = processStart(pgid);
    const sleeper = Number(await new Promise<string>((r) => leader.stdout.once('data', (d: Buffer) => r(d.toString().trim()))));
    await new Promise<void>((r) => leader.on('exit', () => r()));
    for (let i = 0; i < 100 && processStart(pgid) !== ''; i += 1) await new Promise((r) => setTimeout(r, 10));
    expect(processStart(pgid)).toBe('');
    heartbeat(machine, 'gone', 1, 0);
    recordProcess(machine, 'p', 'a1', 'gone', pgid, started);
    const reaped: string[] = [];
    reapOrphans(machine, 'me', 10_000, 1000, (g) => stopGroup(g), (_p, a) => reaped.push(a));
    expect(reaped).toEqual(['a1']);
    for (let i = 0; i < 100 && processStart(sleeper) !== ''; i += 1) await new Promise((r) => setTimeout(r, 20));
    expect(processStart(sleeper)).toBe('');
    // Once nothing of the group is left, stopping it again does nothing.
    expect(killGroup(pgid)).toBe(false);
    machine.close();
  });
});

describe('a socket nodes hand over', () => {
  it('is published by rename, names its own socket, and leaves nothing behind when it cannot be', async () => {
    const path = join(dir, 'h.sock');
    expect(identity(path)).toBeUndefined();
    const first = createServer();
    const id = await publishSocket(first, path, (bound) => {
      expect(bound).not.toBe(path);
    });
    expect(identity(path)).toBe(id);
    expect(statSync(path).isSocket()).toBe(true);
    // Another published over it: the path now names the second, and closing the first leaves it.
    const second = createServer();
    const id2 = await publishSocket(second, path, () => undefined);
    expect(id2).not.toBe(id);
    await new Promise<void>((r) => first.close(() => {
      r();
    }));
    expect(identity(path)).toBe(id2);
    // One that cannot be protected is not published, and its private name is gone.
    const third = createServer();
    await expect(publishSocket(third, path, () => {
      throw new Error('no such group');
    })).rejects.toThrow('no such group');
    expect(identity(path)).toBe(id2);
    expect(readdirSync(dir).filter((n) => n.startsWith('.t-'))).toEqual([]);
    expect(existsSync(path)).toBe(true);
    // Something answers there; nothing does at a missing path, a plain file, or a socket whose server has gone.
    expect(await socketAnswers(path)).toBe(true);
    second.close();
    expect(await socketAnswers(join(dir, 'none.sock'))).toBe(false);
    writeFileSync(join(dir, 'plain.sock'), 'left by a crash');
    expect(await socketAnswers(join(dir, 'plain.sock'))).toBe(false);
    // One it may not reach counts as alive, so it is never removed as dead.
    mkdirSync(join(dir, 'locked'));
    const guarded = createServer();
    await new Promise<void>((r) => guarded.listen(join(dir, 'locked', 'g.sock'), r));
    chmodSync(join(dir, 'locked', 'g.sock'), 0);
    if (process.getuid?.() !== 0) expect(await socketAnswers(join(dir, 'locked', 'g.sock'))).toBe(true);
    guarded.close();
  });

  it('sweeps the private names a node that died left behind, never one still being published', async () => {
    const sub = join(dir, 'sweep');
    mkdirSync(sub);
    // A node killed between binding and renaming leaves its private name as a dead socket.
    const dead = join(sub, '.t-abc123');
    spawnSync(process.execPath, ['-e', `require('node:net').createServer().listen(${JSON.stringify(dead)}, () => process.kill(process.pid, 'SIGKILL'))`]);
    expect(statSync(dead).isSocket()).toBe(true);
    const live = createServer();
    await new Promise<void>((r) => live.listen(join(sub, '.t-def456'), r));
    writeFileSync(join(sub, '.t-0a0a0a'), 'not a socket');
    const server = createServer();
    await publishSocket(server, join(sub, 'c.sock'), () => undefined);
    expect(readdirSync(sub).sort()).toEqual(['.t-0a0a0a', '.t-def456', 'c.sock']);
    await sweepLeftovers(join(sub, 'missing'));
    server.close();
    live.close();
  });
});
