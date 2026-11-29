import type { ChildProcess } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync } from 'node:fs';
import type { Socket } from 'node:net';
import { connect, createServer } from 'node:net';
import { dirname, join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import type { AgentWritablePath, Authority, ToolManifest } from '@aas/core';
import { NO_AUTHORITY, canonicalPath, canonicalise, generateKeyPair, seedCustody, timestamp } from '@aas/core';
import type { SandboxPolicy } from '@aas/sandbox';
import { currentPlatform, devicePaths, systemRoots } from '@aas/sandbox';
import { PROJECT_MIGRATIONS, migrate, open } from '@aas/store';
import type { AttemptEnd } from '@aas/sentinel';
import { GATEWAY, RemoteHands, Sentinel } from '@aas/sentinel';
import { startAgentHost } from '@aas/service';
import { seedSigned } from '../support/contracts.js';

/**
 * Standard mode's hands at a distance, proved in one account first (docs/standard-mode-design.md, step 2): the
 * Sentinel starts, watches, stops and scans attempts, and runs tools, only through the agent host's connection.
 */
const dir = realpathSync(mkdtempSync('/tmp/aas-ah-'));
afterAll(() => {
  rmSync(dir, { recursive: true, force: true });
});
const helper = process.env.AAS_SANDBOX_HELPER ?? join(import.meta.dirname, '../../target/release/sandbox-helper');
const platform = currentPlatform();
const T = timestamp('2026-11-18T09:00:00.000Z');
const custody = seedCustody(generateKeyPair().privateKey);
const project = join(dir, 'project');
mkdirSync(join(project, 'src'), { recursive: true });
mkdirSync(join(dir, 'tmp'));
const sh = canonicalPath(realpathSync('/bin/sh'));
const node = canonicalPath(realpathSync(process.execPath));
const policy: SandboxPolicy = {
  projectRoot: canonicalPath(project), read: [canonicalPath(project)], write: [canonicalPath(join(project, 'src')) as AgentWritablePath],
  system: systemRoots(platform, [dirname(dirname(node))]), devices: devicePaths(), tmp: canonicalPath(join(dir, 'tmp')), env: { PATH: '/usr/bin:/bin' },
  limits: { files: 256, cpuSeconds: 20, fileSizeBytes: 1 << 20, processes: 100_000 }, channels: [GATEWAY],
};
const finished = (child: ChildProcess) => new Promise<void>((resolve) => child.on('close', () => resolve()));
async function until(f: () => boolean): Promise<void> {
  for (let i = 0; i < 200 && !f(); i += 1) await new Promise((r) => setTimeout(r, 25));
  expect(f()).toBe(true);
}

describe('the agent host', () => {
  it('runs attempts and tools for the Sentinel, carries the gateway, and quarantines and stops as asked', { timeout: 60_000 }, async () => {
    const remote = new RemoteHands();
    const server = createServer((s) => remote.attach(s));
    mkdirSync(join(dir, 'agents'));
    await new Promise<void>((r) => server.listen(join(dir, 'agents', 'n1.sock'), r));
    const agentHost = startAgentHost({ sockets: join(dir, 'agents'), helper, dir: join(dir, 'agent-own'), retryMs: 50 });
    await until(() => remote.connected);

    const declared: Authority = { ...NO_AUTHORITY, files: { read: [canonicalPath(project)], write: [canonicalPath(join(project, 'src')) as AgentWritablePath] } };
    const code = `let s='';process.stdin.on('data',(d)=>(s+=d)).on('end',()=>{require('fs').writeFileSync(${JSON.stringify(join(project, 'src', 'doubled.txt'))},String(JSON.parse(s).n*2));process.stdout.write('done')})`;
    const tool: ToolManifest = { lineage: 'doubler', version: 1, spec: { description: 'doubles', declared, source: { language: 'node', entrypoint: 'main.js', files: { 'main.js': code } } } };
    const db = open(':memory:');
    migrate(db, PROJECT_MIGRATIONS, { now: T });
    seedSigned(db, custody, { project, now: T, attempts: ['a1', 'a2', 'a3'], tools: [tool] });
    const ends: AttemptEnd[] = [];
    const sentinel = new Sentinel({ stateDir: join(dir, 'state'), db, custody, helper, platform, now: () => T, hands: remote, onAttemptEnd: (e) => ends.push(e) });

    // An attempt asks for the tool through its gateway; the agent host started both, and the tool wrote where it may.
    const call = canonicalise({ id: 'c', op: 'call', tool: 'doubler@1', args: { n: 21 } });
    const first = sentinel.startAttempt({ id: 'a1', contract: 'task-a1' }, policy, { program: sh, args: ['-c', `printf '%s\\n' '${call}' >&3; head -n 1 <&3; mkdir src/.git`], cwd: canonicalPath(project) });
    let out = '';
    first.stdout?.on('data', (d: Buffer) => (out += d.toString()));
    await finished(first);
    await sentinel.settled();
    expect(JSON.parse(out.trim().split('\n')[0] ?? '{}')).toMatchObject({ id: 'c', ok: true, data: { exitCode: 0, output: 'done' } });
    expect(readFileSync(join(project, 'src', 'doubled.txt'), 'utf8')).toBe('42');
    expect(first.pid).toBeGreaterThan(1);
    // What it made that it must not have is quarantined, by the agent host, and the attempt fails. (macOS's sandbox
    // refuses the name outright, so there it is never made.)
    if (platform === 'macos') expect(ends[0]).toMatchObject({ attempt: 'a1', quarantined: [], failed: false });
    else expect(ends[0]).toMatchObject({ attempt: 'a1', quarantined: [join(project, 'src', '.git')], failed: true });
    expect(existsSync(join(project, 'src', '.git'))).toBe(false);

    // Stop reaches what the agent host runs.
    const second = sentinel.startAttempt({ id: 'a2', contract: 'task-a2' }, policy, { program: sh, args: ['-c', 'sleep 30'], cwd: canonicalPath(project) });
    await until(() => second.pid !== undefined);
    expect(sentinel.stopAttempt('a2')).toBe(true);
    await finished(second);
    await sentinel.settled();
    expect(ends[1]).toMatchObject({ attempt: 'a2' });

    // Without an agent host nothing can start: the attempt ends at once, failed.
    agentHost.close();
    await until(() => !remote.connected);
    const third = sentinel.startAttempt({ id: 'a3', contract: 'task-a3' }, policy, { program: sh, args: ['-c', 'true'], cwd: canonicalPath(project) });
    await finished(third);
    await sentinel.settled();
    expect(ends[2]).toMatchObject({ attempt: 'a3', failed: true });

    await sentinel.close();
    server.close();
    db.close();
  });

  it('drops a connection that sends anything but strict, bounded frames, and takes one agent host at a time', async () => {
    const remote = new RemoteHands();
    const server = createServer((s) => remote.attach(s));
    const socket = join(dir, 'agents2.sock');
    await new Promise<void>((r) => server.listen(socket, r));
    const dial = () => new Promise<Socket>((r) => {
      const s = connect(socket, () => {
        r(s);
      });
    });
    const bad = await dial();
    await until(() => remote.connected);
    // A second is refused while the first is open.
    const second = await dial();
    await new Promise<void>((r) => second.on('close', () => r()));
    bad.write('{"t": "out", "proc": 1, "fd": 1, "data": "x"} trailing\n');
    await until(() => !remote.connected);
    server.close();
  });
});
