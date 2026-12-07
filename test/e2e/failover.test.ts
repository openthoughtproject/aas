import { spawn, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, describe, expect, it } from 'vitest';
import { PROJECT_FILE, readProject, writeProject } from '@aas/library';
import { fileCustody, open, projectAnchor, registeredProjects, verifyAudit } from '@aas/store';
import { ask } from '../support/e2e.js';
import { inGroup, killGroups } from '../support/groups.ts';

/**
 * Phase 9's proof on the real service: aas-sentinel with three node processes, the built aas command line, and the
 * leader killed while requests are being written. Nothing acknowledged is lost or written twice, another node
 * takes over under a higher term, the service starts the killed node again, and the audit log with its signed
 * checkpoints is one unbroken chain across the failover.
 */

// The Sentinel, through the test launcher, which never reads this machine's Standard-mode record.
const sentinel = fileURLToPath(new URL('../support/sentinel-bin.mjs', import.meta.url));
const cli = fileURLToPath(new URL('../../packages/cli/dist/bin.js', import.meta.url));
const helper = process.env.AAS_SANDBOX_HELPER ?? join(import.meta.dirname, '../../target/release/sandbox-helper');
const dir = realpathSync(mkdtempSync('/tmp/aas-failover-'));
afterAll(() => {
  killGroups();
  rmSync(dir, { recursive: true, force: true });
});
const env = { PATH: process.env.PATH ?? '' };
const aas = (...a: string[]) => spawnSync(process.execPath, ['--no-warnings', cli, ...a], { encoding: 'utf8', env });
/** The command line without blocking this process, so the leader can be killed while it runs. */
const aasLater = (...a: string[]) => new Promise<{ status: number | null; stdout: string }>((resolve) => {
  const child = spawn(process.execPath, ['--no-warnings', cli, ...a], { env, stdio: ['ignore', 'pipe', 'ignore'] });
  let stdout = '';
  child.stdout.on('data', (d: Buffer) => (stdout += d.toString()));
  child.on('close', (status) => {
    resolve({ status, stdout });
  });
});
const until = async (check: () => boolean | Promise<boolean>, ms = 15_000): Promise<void> => {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (await check()) return;
    await new Promise((r) => setTimeout(r, 50));
  }
  throw new Error('timed out waiting');
};
type Status = { ok: boolean; data: { node: string; leader: boolean; term: number } };

describe('the distributed Sentinel', () => {
  it('loses nothing when the leader is killed mid-write, and keeps one audit chain across the failover', { timeout: 120_000 }, async () => {
    const state = join(dir, 'state');
    const service = inGroup(spawn(process.execPath, ['--no-warnings', sentinel, '--state-dir', state, '--helper', helper, '--nodes', '3'], { stdio: ['ignore', 'ignore', 'pipe'], env, detached: true }));
    let err = '';
    service.stderr.on('data', (d: Buffer) => (err += d.toString()));
    await until(() => err.includes('3 nodes serving every project'), 60_000); // slow to start on a loaded machine
    const project = join(dir, 'novel');
    mkdirSync(project);
    expect(aas('init', '--name', 'novelist', '--commit-library', 'yes', '--dir', project, '--state-dir', state).stdout).toContain('The Sentinel serves this project.');
    const at = ['--state-dir', state, '--dir', project];
    const status = (): Status => JSON.parse(aas('status', ...at, '--json').stdout) as Status;
    const nodes = async () => ((await ask(join(state, 'service.sock'), { id: '1', op: 'nodes' })) as { data: { nodes: { pid: number; node: string; restarts: number }[] } }).data.nodes;
    // Every node serves the project: each answers status on its own socket.
    await until(async () => (await nodes()).every((n) => existsSync(join(state, 'p', '1', 'nodes', `${n.node}.sock`))));
    const before = status();
    expect(before.data.leader).toBe(true);

    // Distinct requests are written one after another (each asks for a different folder, so each is its own record);
    // the leader is killed while they are.
    const acknowledged: string[] = [];
    let failed = 0;
    let n = 0;
    const request = (): Promise<{ status: number | null; stdout: string }> => {
      n += 1;
      mkdirSync(join(project, `w${String(n)}`));
      const p = readProject(readFileSync(join(project, PROJECT_FILE), 'utf8'));
      writeFileSync(join(project, PROJECT_FILE), writeProject({ ...p, permissions: { ...p.permissions, write: ['src', `w${String(n)}`] } }));
      return aasLater('grant', ...at);
    };
    const writing = (async () => {
      // Seven, so that with a failed write or two it stays below the ten waiting requests one requester may have.
      while (acknowledged.length < 7) {
        const r = await request();
        const id = /aas approve (grant-[0-9a-f]{16})/.exec(r.stdout)?.[1];
        if (r.status === 0 && id !== undefined) acknowledged.push(id);
        else failed += 1;
      }
    })();
    await until(() => acknowledged.length >= 3);
    const leader = (await nodes()).find((n) => n.node === before.data.node);
    expect(leader).toBeDefined();
    // The newest checkpoint the old leader recorded outside the project folder.
    const machineLog = open(join(state, 'machine.db'));
    const projectId = registeredProjects(machineLog)[0]?.id ?? '';
    const anchoredBefore = projectAnchor(machineLog, projectId)?.headSeq ?? 0;
    machineLog.close();
    // A write certainly in flight: the leader is paused, a request reaches its socket, and then it is killed.
    process.kill(leader?.pid ?? 0, 'SIGSTOP');
    const inFlight = request();
    await new Promise((r) => setTimeout(r, 300));
    process.kill(leader?.pid ?? 0, 'SIGKILL');
    const caught = await inFlight;
    await writing;

    // Another node leads, under a higher term, and the service has started the killed one again.
    const after = status();
    expect(after.data.node).not.toBe(before.data.node);
    expect(after.data.term).toBeGreaterThan(before.data.term);
    await until(async () => (await nodes()).some((n) => n.restarts === 1));
    // Every acknowledged request is there, once; a write the dead leader never answered may be there too.
    const feed = JSON.parse(aas('feed', ...at, '--json').stdout) as { data: { pending: { id: string }[] } };
    const pending = feed.data.pending.map((p) => p.id);
    expect(new Set(acknowledged).size).toBe(acknowledged.length);
    for (const id of acknowledged) expect(pending.filter((p) => p === id)).toHaveLength(1);
    expect(new Set(pending).size).toBe(pending.length);
    // The request in flight was never acknowledged, and the paused leader never wrote it.
    expect(caught.status).not.toBe(0);
    expect(/grant-[0-9a-f]{16}/.exec(caught.stdout)).toBeNull();
    expect(pending.length - acknowledged.length).toBeLessThanOrEqual(failed);
    expect(failed).toBeGreaterThan(0);

    // The audit log is one chain, and holds the newest signed checkpoint the machine-level log recorded, which the
    // new leader wrote after taking over.
    const machine = open(join(state, 'machine.db'));
    const db = open(join(project, '.aas', 'state.db'));
    try {
      await until(() => (projectAnchor(machine, projectId)?.headSeq ?? 0) >= (db.prepare('SELECT MAX(seq) AS n FROM audit_entries').get() as { n: number }).n);
      const anchor = projectAnchor(machine, projectId);
      expect(anchor?.headSeq).toBeGreaterThan(anchoredBefore);
      const checked = verifyAudit(db, fileCustody(join(state, 'keys'), 'sentinel-audit').publicKey('audit.checkpoint'), anchor === undefined ? [] : [anchor]);
      expect(checked.entries).toBe(anchor?.headSeq);
      expect(checked.checkpoints).toBeGreaterThanOrEqual(2);
    } finally {
      db.close();
      machine.close();
    }

    const exited = new Promise<number | null>((r) => service.on('exit', r));
    service.kill('SIGTERM');
    expect(await exited).toBe(0);
  });

  it('hands over when the leader is paused, and keeps both sockets with the new leader when the old one wakes', { timeout: 120_000 }, async () => {
    const state = join(dir, 'paused');
    const service = inGroup(spawn(process.execPath, ['--no-warnings', sentinel, '--state-dir', state, '--helper', helper, '--nodes', '3'], { stdio: ['ignore', 'ignore', 'pipe'], env, detached: true }));
    let err = '';
    service.stderr.on('data', (d: Buffer) => (err += d.toString()));
    await until(() => err.includes('3 nodes serving every project'), 60_000); // slow to start on a loaded machine
    const project = join(dir, 'sleepy');
    mkdirSync(project);
    expect(aas('init', '--name', 'sleepy', '--commit-library', 'yes', '--dir', project, '--state-dir', state).status).toBe(0);
    const at = ['--state-dir', state, '--dir', project];
    const status = (): Status | undefined => {
      const r = aas('status', ...at, '--json');
      return r.status === 0 ? JSON.parse(r.stdout) as Status : undefined;
    };
    const nodes = async () => ((await ask(join(state, 'service.sock'), { id: '1', op: 'nodes' })) as { data: { nodes: { pid: number; node: string }[] } }).data.nodes;
    const before = status();
    const leader = (await nodes()).find((n) => n.node === before?.data.node);
    // Paused (a laptop asleep, a long stall): another node takes the lease and both sockets.
    process.kill(leader?.pid ?? 0, 'SIGSTOP');
    await until(() => {
      const s = status();
      return s !== undefined && s.data.node !== before?.data.node;
    }, 30_000);
    const during = status();
    // It wakes, finds it no longer leads, and steps down; its closing never takes the new leader's sockets away.
    process.kill(leader?.pid ?? 0, 'SIGCONT');
    await new Promise((r) => setTimeout(r, 3000));
    expect(existsSync(join(state, 'host.sock'))).toBe(true);
    expect(existsSync(join(state, 'p', '1', 'control.sock'))).toBe(true);
    expect(status()).toMatchObject({ ok: true, data: { node: during?.data.node, leader: true } });
    expect(during?.data.term).toBeGreaterThan(before?.data.term ?? 0);
    expect(await ask(join(state, 'host.sock'), { id: '1', op: 'projects' })).toMatchObject({ ok: true, data: { node: during?.data.node } });
    // The woken node is still one of the service's, now following, and writes still go through.
    expect((await nodes()).map((n) => n.pid)).toContain(leader?.pid);
    expect(aas('grant', ...at).status).toBe(0);
    const exited = new Promise<number | null>((r) => service.on('exit', r));
    service.kill('SIGTERM');
    expect(await exited).toBe(0);
  });
});
