import { spawn } from 'node:child_process';
import { closeSync, existsSync, mkdirSync, mkdtempSync, openSync, realpathSync, rmSync, writeFileSync, writeSync } from 'node:fs';
import { connect } from 'node:net';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterAll, describe, expect, it, onTestFinished } from 'vitest';
import type { AgentWritablePath, CapabilityToken } from '@aas/core';
import { canonicalPath, canonicalise, generateKeyPair, mintToken, seedCustody, timestamp } from '@aas/core';
import type { SandboxPolicy } from '@aas/sandbox';
import { currentPlatform, devicePaths, systemRoots } from '@aas/sandbox';
import { GATEWAY, Sentinel } from '@aas/sentinel';
import { MACHINE_MIGRATIONS, PROJECT_MIGRATIONS, issueToken, migrate, open } from '@aas/store';
import { run } from '../../packages/cli/src/main.js';
import { seedSigned } from '../support/contracts.js';

/**
 * Two and three Sentinel nodes on one machine (plan Phase 3: CI runs two nodes from this phase; Phase 9: three by
 * default). They share the machine database (the lease) and the project database; one leads. Covers failover,
 * single-use tokens across nodes, revocation seen by every node, and "stop everything" with the leader dead, the
 * database locked and the database corrupt. The service with real node processes is in failover.test.ts.
 */

const helper = process.env.AAS_SANDBOX_HELPER ?? join(import.meta.dirname, '../../target/release/sandbox-helper');
const platform = currentPlatform();
const root = realpathSync(mkdtempSync(join(tmpdir(), 'aas-nodes-')));
const sh = canonicalPath(realpathSync('/bin/sh'));
const seed = generateKeyPair().privateKey;
const custody = seedCustody(seed);
const T = new Date().toISOString();
afterAll(() => {
  rmSync(root, { recursive: true, force: true });
});

function world(name: string) {
  const dir = join(root, name);
  const project = join(dir, 'project');
  mkdirSync(join(project, 'src'), { recursive: true });
  mkdirSync(join(dir, 'tmp'));
  const machinePath = join(dir, 'machine.db');
  const projectPath = join(dir, 'project.db');
  const m = open(machinePath);
  migrate(m, MACHINE_MIGRATIONS, { now: T });
  m.close();
  const db = open(projectPath);
  migrate(db, PROJECT_MIGRATIONS, { now: T });
  seedSigned(db, custody, { project, now: timestamp(T), attempts: ['a1', 'a2'] });
  db.close();
  const policy: SandboxPolicy = {
    projectRoot: canonicalPath(project), read: [canonicalPath(project)], write: [canonicalPath(join(project, 'src')) as AgentWritablePath],
    system: systemRoots(platform), devices: devicePaths(), tmp: canonicalPath(join(dir, 'tmp')), env: { PATH: '/usr/bin:/bin' },
    limits: { files: 256, cpuSeconds: 20, fileSizeBytes: 1 << 20, processes: 100_000 }, channels: [GATEWAY],
  };
  const node = (id: string) => new Sentinel({
    stateDir: join(dir, 'state'), db: open(projectPath), custody, helper, platform, cluster: { machine: open(machinePath), node: id, tickMs: 50, leaseTtlMs: 400 },
  });
  return { dir, project, machinePath, projectPath, policy, node, stateDir: join(dir, 'state') };
}

function ask(path: string, request: object): Promise<Record<string, unknown>> {
  return new Promise((resolve, reject) => {
    const socket = connect(path);
    let text = '';
    socket.on('data', (d) => {
      text += d.toString();
      if (text.includes('\n')) {
        socket.end();
        resolve(JSON.parse(text.slice(0, text.indexOf('\n'))) as Record<string, unknown>);
      }
    });
    socket.on('error', reject);
    socket.write(`${JSON.stringify(request)}\n`);
  });
}

async function until(check: () => boolean | Promise<boolean>, ms = 3000): Promise<void> {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (await check()) return;
    await new Promise((r) => setTimeout(r, 25));
  }
  throw new Error('timed out waiting');
}

async function aasStop(stateDir: string) {
  const out: string[] = [];
  const code = await run(['stop', '--json', '--state-dir', stateDir], { stdout: { write: (c: string) => out.push(c) }, stderr: { write: () => undefined } });
  return { code, ...(JSON.parse(out.join('')) as { ok: boolean; data: { stopped: number; nodes: number } }) };
}

const exited = (child: { on: (e: 'close', f: () => void) => unknown }) => new Promise<void>((resolve) => child.on('close', () => resolve()));

// Each attempt has its own temporary folder, as every real one does: on macOS its sandbox is known by it.
const ownTmp = (p: SandboxPolicy): SandboxPolicy => ({ ...p, tmp: canonicalPath(realpathSync(mkdtempSync(join(dirname(p.tmp), 'tmp-')))) });

describe('two Sentinel nodes', () => {
  it('elects exactly one leader; a follower serves only status and stop', async () => {
    const w = world('elect');
    const a = w.node('A');
    const b = w.node('B');
    await a.listen();
    await b.listen();
    expect([a.leading, b.leading]).toEqual([true, false]);
    expect(await ask(join(w.stateDir, 'control.sock'), { id: '1', op: 'status' })).toMatchObject({ data: { node: 'A', leader: true, term: 1 } });
    expect(await ask(join(w.stateDir, 'nodes', 'B.sock'), { id: '2', op: 'status' })).toMatchObject({ data: { node: 'B', leader: false, term: 1 } });
    expect(await ask(join(w.stateDir, 'nodes', 'B.sock'), { id: '3', op: 'feed' })).toMatchObject({ ok: false, error: { code: 'usage.unknown_command' } });
    await a.close();
    await until(() => b.leading);
    expect(await ask(join(w.stateDir, 'control.sock'), { id: '4', op: 'status' })).toMatchObject({ data: { node: 'B', leader: true, term: 2 } });
    await b.close();
  });

  it('never loses the control socket to a deposed leader stepping down, and a leader publishes it again when it is gone', async () => {
    const w = world('handover');
    const a = w.node('A');
    const b = w.node('B');
    await a.listen();
    await b.listen();
    const control = join(w.stateDir, 'control.sock');
    expect(await ask(control, { id: '1', op: 'status' })).toMatchObject({ data: { node: 'A', leader: true } });
    // B takes the lease while A has not yet noticed (a pause): B publishes, then A steps down and closes its server.
    const m = open(w.machinePath);
    m.prepare('UPDATE leader_lease SET holder = ?, term = term + 1, expires_at = ? WHERE id = 1').run('B', Date.now() + 60_000);
    m.close();
    await until(() => b.leading && !a.leading);
    await new Promise((r) => setTimeout(r, 150));
    expect(await ask(control, { id: '2', op: 'status' })).toMatchObject({ data: { node: 'B', leader: true } });
    // Removed from under the leader: it is published again within a round.
    rmSync(control);
    await until(async () => (await ask(control, { id: '3', op: 'status' }).catch(() => undefined))?.ok === true);
    await a.close();
    await b.close();
    // A clean close removes the path it still owns.
    expect(existsSync(control)).toBe(false);
  });

  it('keeps tokens single-use across nodes: a replay to the other node is refused', async () => {
    const w = world('tokens');
    const db = open(w.projectPath);
    const token = mintToken({ project: 'project', contract: 'task-a1', attempt: 'a1', tool: 'tool-l@1', scope: { a: 1 }, now: timestamp(new Date().toISOString()) }, custody, 'tok');
    issueToken(db, token);
    const a = w.node('A');
    const b = w.node('B');
    await a.listen();
    await b.listen();
    const line = canonicalise({ id: 'r', op: 'redeem', token, tool: 'tool-l@1', scope: { a: 1 } });
    const redeemOn = async (node: Sentinel) => {
      const child = node.startAttempt({ id: 'a1', contract: 'task-a1' }, ownTmp(w.policy), { program: sh, args: ['-c', `printf '%s\\n' '${line}' >&3; head -n 1 <&3`], cwd: canonicalPath(w.project) });
      let out = '';
      child.stdout?.on('data', (d: Buffer) => (out += d.toString()));
      await exited(child);
      return JSON.parse(out) as Record<string, unknown>;
    };
    expect(await redeemOn(b)).toMatchObject({ ok: true, data: { redeemed: 'tok' } });
    expect(await redeemOn(a)).toMatchObject({ ok: false, error: { code: 'denied.token_replayed' } });
    await a.close();
    await b.close();
    db.close();
  });

  it('stops an attempt on the follower when the leader revokes its contract', async () => {
    const w = world('revoke');
    const a = w.node('A');
    const b = w.node('B');
    await a.listen();
    await b.listen();
    const child = b.startAttempt({ id: 'a1', contract: 'task-a1' }, w.policy, { program: sh, args: ['-c', 'sleep 30'], cwd: canonicalPath(w.project) });
    const gone = exited(child);
    expect(await ask(join(w.stateDir, 'control.sock'), { id: 'r', op: 'revoke', contract: 'sup', reason: 'done' })).toMatchObject({ ok: true, data: { revoked: ['sup', 'task-a1', 'task-a2'], stopped: 0 } });
    await gone;
    await a.close();
    await b.close();
  });

  it('fails over when the leader process is killed, and stop reaches the follower with the leader dead', async () => {
    const w = world('failover');
    const leader = spawn(process.execPath, [join(import.meta.dirname, 'fixtures', 'node.mjs'), w.stateDir, w.machinePath, w.projectPath, 'P', helper, Buffer.from(seed).toString('hex')], { stdio: ['ignore', 'pipe', 'inherit'] });
    await new Promise<void>((resolve) => leader.stdout.once('data', () => resolve()));
    const b = w.node('B');
    await b.listen();
    expect(b.leading).toBe(false);
    const child = b.startAttempt({ id: 'a1', contract: 'task-a1' }, w.policy, { program: sh, args: ['-c', 'sleep 30'], cwd: canonicalPath(w.project) });
    const gone = exited(child);
    leader.kill('SIGKILL');
    await exited(leader);
    // The leader is dead and its socket is stale; the follower still answers on its own socket.
    expect(await aasStop(w.stateDir)).toMatchObject({ code: 0, ok: true, data: { stopped: 1, nodes: 1 } });
    await gone;
    await until(() => b.leading);
    expect(await ask(join(w.stateDir, 'control.sock'), { id: 's', op: 'status' })).toMatchObject({ data: { node: 'B', leader: true, term: 2 } });
    await b.close();
  });

  it('fences a leader that was paused while another took over, and the new leader stops a dead node\'s attempts', { timeout: 30_000 }, async () => {
    const w = world('fence');
    writeFileSync(join(w.dir, 'policy.json'), JSON.stringify({ ...w.policy, system: [...w.policy.system] }));
    const spawnP = (extra: string[]) => spawn(process.execPath, [join(import.meta.dirname, 'fixtures', 'node.mjs'), w.stateDir, w.machinePath, w.projectPath, 'P', helper, Buffer.from(seed).toString('hex'), ...extra], { stdio: ['ignore', 'pipe', 'inherit'] });
    const p = spawnP([join(w.dir, 'policy.json')]);
    let said = '';
    p.stdout.on('data', (d: Buffer) => (said += d.toString()));
    // A paused node must never outlive the test, whatever fails.
    onTestFinished(() => {
      p.kill('SIGKILL');
    });
    await until(() => /attempt \d+/.test(said), 5000);
    const attemptPid = Number(/attempt (\d+)/.exec(said)?.[1]);
    const b = w.node('B');
    await b.listen();
    expect(b.leading).toBe(false);
    // Pause the leader past its lease: B takes over and raises the fencing term.
    p.kill('SIGSTOP');
    await until(() => b.leading, 5000);
    const fence = () => {
      const db = open(w.projectPath);
      try {
        return (db.prepare('SELECT term FROM leader_fence').get() as { term: number } | undefined)?.term;
      } finally {
        db.close();
      }
    };
    await until(() => fence() === 2, 3000);
    // Now kill the paused leader outright: B stops the attempt it left behind (on Linux it dies with its node anyway).
    p.kill('SIGKILL');
    await exited(p);
    const alive = () => {
      try {
        process.kill(attemptPid, 0);
        return true;
      } catch {
        return false;
      }
    };
    await until(() => !alive(), 8000);
    expect(alive()).toBe(false);
    // Its record is closed as reaped by the node that stopped it.
    const outcome = () => {
      const db = open(w.projectPath);
      try {
        return db.prepare("SELECT state, outcome FROM attempts WHERE id = 'a2'").get();
      } finally {
        db.close();
      }
    };
    await until(() => (outcome() as { state?: string } | undefined)?.state === 'ended', 3000);
    expect(outcome()).toEqual({ state: 'ended', outcome: 'reaped' });
    await b.close();
  });

  it('stops everything with the project database locked, and with it corrupt', async () => {
    const w = world('broken');
    const a = w.node('A');
    await a.listen();
    const first = a.startAttempt({ id: 'a1', contract: 'task-a1' }, w.policy, { program: sh, args: ['-c', 'sleep 30'], cwd: canonicalPath(w.project) });
    const locker = open(w.projectPath);
    locker.exec('BEGIN EXCLUSIVE');
    const firstGone = exited(first);
    expect(await aasStop(w.stateDir)).toMatchObject({ code: 0, data: { stopped: 1 } });
    await firstGone;
    locker.exec('ROLLBACK');
    locker.close();
    // A stop latches: nothing starts again until someone resumes.
    expect(() => a.startAttempt({ id: 'a2', contract: 'task-a2' }, w.policy, { program: sh, args: [], cwd: canonicalPath(w.project) })).toThrow('resume before starting');
    expect(await ask(join(w.stateDir, 'control.sock'), { id: 'r', op: 'resume' })).toMatchObject({ ok: true, data: { halted: false } });
    const second = a.startAttempt({ id: 'a2', contract: 'task-a2' }, w.policy, { program: sh, args: ['-c', 'sleep 30'], cwd: canonicalPath(w.project) });
    const fd = openSync(w.projectPath, 'r+');
    writeSync(fd, Buffer.alloc(4096, 0xee), 0, 4096, 0);
    closeSync(fd);
    const secondGone = exited(second);
    expect(await aasStop(w.stateDir)).toMatchObject({ code: 0, data: { stopped: 1 } });
    await secondGone;
    await a.close();
  });
});

describe('three Sentinel nodes (Phase 9)', () => {
  const line = (token: CapabilityToken) => canonicalise({ id: 'r', op: 'redeem', token, tool: 'tool-l@1', scope: { a: 1 } });
  const redeemOn = async (w: ReturnType<typeof world>, node: Sentinel, token: CapabilityToken) => {
    const child = node.startAttempt({ id: 'a1', contract: 'task-a1' }, ownTmp(w.policy), { program: sh, args: ['-c', `printf '%s\\n' '${line(token)}' >&3; head -n 1 <&3`], cwd: canonicalPath(w.project) });
    let out = '';
    child.stdout?.on('data', (d: Buffer) => (out += d.toString()));
    await exited(child);
    return JSON.parse(out) as Record<string, unknown>;
  };

  it('keeps a token used on the leader single-use on every follower, and after the leader is gone', { timeout: 30_000 }, async () => {
    const w = world('tokens3');
    const db = open(w.projectPath);
    const token = mintToken({ project: 'project', contract: 'task-a1', attempt: 'a1', tool: 'tool-l@1', scope: { a: 1 }, now: timestamp(new Date().toISOString()) }, custody, 'tok3');
    issueToken(db, token);
    const [a, b, c] = [w.node('A'), w.node('B'), w.node('C')];
    for (const n of [a, b, c]) await n.listen();
    expect([a.leading, b.leading, c.leading]).toEqual([true, false, false]);
    expect(await redeemOn(w, a, token)).toMatchObject({ ok: true, data: { redeemed: 'tok3' } });
    expect(await redeemOn(w, b, token)).toMatchObject({ ok: false, error: { code: 'denied.token_replayed' } });
    expect(await redeemOn(w, c, token)).toMatchObject({ ok: false, error: { code: 'denied.token_replayed' } });
    await a.close();
    await until(() => b.leading || c.leading);
    expect(await redeemOn(w, b.leading ? b : c, token)).toMatchObject({ ok: false, error: { code: 'denied.token_replayed' } });
    await b.close();
    await c.close();
    // Every refused replay is in the audit log, with where and why (ASVS V16.3).
    const refused = (db.prepare("SELECT body FROM audit_entries WHERE body LIKE '%\"event\":\"refused\"%'").all() as { body: string }[]).map((r) => JSON.parse(r.body) as Record<string, unknown>);
    expect(refused).toHaveLength(3);
    for (const r of refused) expect(r).toMatchObject({ channel: 'gateway', op: 'redeem', code: 'denied.token_replayed', attempt: 'a1' });
    db.close();
  });

  it('makes a revocation live on every node at once, before and after a failover', { timeout: 30_000 }, async () => {
    const w = world('revoke3');
    const [a, b, c] = [w.node('A'), w.node('B'), w.node('C')];
    for (const n of [a, b, c]) await n.listen();
    const sleep = (node: Sentinel, id: string) => exited(node.startAttempt({ id, contract: `task-${id}` }, w.policy, { program: sh, args: ['-c', 'sleep 30'], cwd: canonicalPath(w.project) }));
    // One attempt on each follower: the leader's revocation stops both.
    const [onB, onC] = [sleep(b, 'a1'), sleep(c, 'a2')];
    expect(await ask(join(w.stateDir, 'control.sock'), { id: 'r', op: 'revoke', contract: 'task-a1', reason: 'done' })).toMatchObject({ ok: true });
    await onB;
    // After the leader goes, the new leader's revocation reaches the remaining follower.
    await a.close();
    await until(() => b.leading || c.leading);
    expect(await ask(join(w.stateDir, 'control.sock'), { id: 'r2', op: 'revoke', contract: 'sup', reason: 'done' })).toMatchObject({ ok: true, data: { revoked: ['sup', 'task-a2'] } });
    await onC;
    await b.close();
    await c.close();
  });
});
