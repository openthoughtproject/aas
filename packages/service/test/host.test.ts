import { chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, statSync, unlinkSync, writeFileSync } from 'node:fs';
import { request } from 'node:http';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { randomUUID } from 'node:crypto';
import { homedir } from 'node:os';
import { timestamp } from '@aas/core';
import { initProject } from '@aas/library';
import { serveEngine } from '@aas/decisions';
import { heartbeat, moveProject, open, recordProcess, registerProject, removeProject } from '@aas/store';
import { startAgentHost, startHost } from '../src/index.js';
import { setupSteps } from '../src/setup.js';
import { ask } from '../../../test/support/e2e.js';
import { NO_MODE_FILE } from '../../../test/support/mode.js';

// /tmp, not the platform's deep temporary folder: socket paths have a small limit.
const dir = realpathSync(mkdtempSync('/tmp/aas-host-'));
afterAll(() => {
  rmSync(dir, { recursive: true, force: true });
});
const helper = process.env.AAS_SANDBOX_HELPER ?? join(import.meta.dirname, '../../../target/release/sandbox-helper');
const project = (path: string, name: string) => {
  mkdirSync(path, { recursive: true });
  return initProject(path, { name, commitLibrary: true }).id;
};

/** A made-up home with an agent installed where its installer puts it, so setup never looks at the real one. */
const fakeHome = (name: string): string => {
  const home = join(dir, name);
  mkdirSync(join(home, '.local', 'share', 'claude', 'v1'), { recursive: true });
  mkdirSync(join(home, '.local', 'bin'), { recursive: true });
  writeFileSync(join(home, '.local', 'share', 'claude', 'v1', 'claude'), '#!/bin/sh\n');
  chmodSync(join(home, '.local', 'share', 'claude', 'v1', 'claude'), 0o755);
  if (!existsSync(join(home, '.local', 'bin', 'claude'))) copyFileSync(join(home, '.local', 'share', 'claude', 'v1', 'claude'), join(home, '.local', 'bin', 'claude'));
  chmodSync(join(home, '.local', 'bin', 'claude'), 0o755);
  mkdirSync(join(home, 'code', 'novel', '.git'), { recursive: true });
  return realpathSync(home);
};

/** The console of a host, signed in: its setup route, posted to as the page does. */
async function consoleOf(control: string): Promise<(body: Record<string, unknown>) => Promise<{ ok: boolean; data?: unknown; error?: { message: string } }>> {
  const link = new URL(((await ask(control, { id: 'c', op: 'console-link' })).data as { url: string }).url);
  const call = (path: string, method: string, headers: Record<string, string>, body?: string) => new Promise<{ headers: Record<string, unknown>; body: string }>((resolve, reject) => {
    const r = request({ host: '127.0.0.1', port: link.port, path, method, headers: { host: link.host, ...headers } }, (res) => {
      let text = '';
      res.on('data', (c: Buffer) => { text += c.toString(); });
      res.on('end', () => resolve({ headers: res.headers, body: text }));
    });
    r.on('error', reject);
    r.end(body);
  });
  const session = String((await call(`${link.pathname}${link.search}`, 'GET', {})).headers.location).split('#s=')[1] ?? '';
  return async (body) => JSON.parse((await call('/setup', 'POST', { 'content-type': 'application/json', origin: link.origin, 'x-aas-session': session }, JSON.stringify(body))).body) as { ok: boolean; data?: unknown; error?: { message: string } };
}

describe('one Sentinel for the machine', () => {
  it('serves each project it is given, each on its own socket, and finds the project a folder is in', { timeout: 30_000 }, async () => {
    const state = join(dir, 'state');
    const opts = { stateDir: state, keyDir: join(dir, 'keys'), helper, requiresAas: '0.1.0', modeFile: NO_MODE_FILE, tickMs: 50, layaDir: join(import.meta.dirname, '../../decisions/test/fixtures/tiny') };
    const host = await startHost(opts);
    // A bundle that is not round 1 fails its pinned hashes: no engine, and the reason is kept.
    expect(host.engine).toBeUndefined();
    expect(host.engineProblem).toContain('pinned hash');
    expect(statSync(state).mode & 0o777).toBe(0o700);
    expect(statSync(host.control).mode & 0o777).toBe(0o600);
    const call = (op: string, args: object = {}) => ask(host.control, { id: '1', op, ...args });

    const a = project(join(dir, 'a'), 'a');
    const b = project(join(dir, 'b'), 'b');
    expect(await call('add', { root: join(dir, 'a') })).toMatchObject({ ok: true, data: { id: a, root: join(dir, 'a'), state: join(state, 'p', '1'), running: true, problem: null } });
    expect(await call('add', { root: join(dir, 'b') })).toMatchObject({ ok: true, data: { id: b, running: true } });
    // Asking again changes nothing.
    expect(await call('add', { root: join(dir, 'a') })).toMatchObject({ ok: true, data: { id: a, running: true } });
    expect(host.services.size).toBe(2);
    for (const slot of ['1', '2']) expect(await ask(join(state, 'p', slot, 'control.sock'), { id: '1', op: 'status' })).toMatchObject({ ok: true, data: { attempts: [] } });

    mkdirSync(join(dir, 'a', 'src', 'deep'), { recursive: true });
    expect(await call('which', { dir: join(dir, 'a', 'src', 'deep') })).toMatchObject({ ok: true, data: { id: a } });
    expect(await call('which', { dir: join(dir, 'b') })).toMatchObject({ ok: true, data: { id: b } });
    mkdirSync(join(dir, 'ab'));
    expect(await call('which', { dir: join(dir, 'ab') })).toMatchObject({ ok: false, error: { code: 'usage.invalid_argument' } });
    expect(await call('projects')).toMatchObject({ ok: true, data: { engine: null, projects: [{ id: a, running: true }, { id: b, running: true }] } });

    // A copied aas.yaml, projects one inside the other, and folders that are not projects are refused.
    mkdirSync(join(dir, 'copy'));
    copyFileSync(join(dir, 'a', 'aas.yaml'), join(dir, 'copy', 'aas.yaml'));
    expect(await call('add', { root: join(dir, 'copy') })).toMatchObject({ ok: false, error: { code: 'conflict.version_mismatch', message: expect.stringContaining('was copied') as unknown } });
    // aas init refuses to nest projects; an aas.yaml moved in by hand meets the same refusal here.
    project(join(dir, 'loose'), 'inner');
    mkdirSync(join(dir, 'a', 'src', 'inner'));
    renameSync(join(dir, 'loose', 'aas.yaml'), join(dir, 'a', 'src', 'inner', 'aas.yaml'));
    expect(await call('add', { root: join(dir, 'a', 'src', 'inner') })).toMatchObject({ ok: false, error: { message: expect.stringContaining('do not nest') as unknown } });
    project(join(dir, 'n', 'inner'), 'inner2');
    expect(await call('add', { root: join(dir, 'n', 'inner') })).toMatchObject({ ok: true });
    project(join(dir, 'n'), 'outer');
    expect(await call('add', { root: join(dir, 'n') })).toMatchObject({ ok: false, error: { message: expect.stringContaining('do not nest') as unknown } });
    expect(await call('add', { root: join(dir, 'ab') })).toMatchObject({ ok: false, error: { message: 'This folder is not a project: run aas init first.' } });
    expect(await call('add', { root: join(dir, 'missing') })).toMatchObject({ ok: false, error: { message: 'There is no such folder.' } });
    expect(await call('add')).toMatchObject({ ok: false, error: { message: 'Give a folder.' } });
    // No project may be or hold the home folder, or be, hold or sit in the Sentinel's own state or keys.
    expect(await call('add', { root: homedir() })).toMatchObject({ ok: false, error: { code: 'denied.outside_authority', message: 'This folder is or holds the home folder; make the project in a folder of its own.' } });
    expect(await call('add', { root: dir })).toMatchObject({ ok: false, error: { message: expect.stringContaining("is or holds the Sentinel's own files") as unknown } });
    mkdirSync(join(dir, 'keys', 'inside'));
    expect(await call('add', { root: join(dir, 'keys', 'inside') })).toMatchObject({ ok: false, error: { code: 'denied.outside_authority' } });
    // Two asks at once for a new project start it once.
    const twice = project(join(dir, 'twice'), 'twice');
    const [one, two] = await Promise.all([call('add', { root: join(dir, 'twice') }), call('add', { root: join(dir, 'twice') })]);
    expect([one, two]).toMatchObject([{ ok: true, data: { id: twice, running: true } }, { ok: true, data: { id: twice, running: true } }]);
    expect(await call('status')).toMatchObject({ ok: false, error: { code: 'usage.unknown_command' } });

    // A second host on the same machine refuses to start.
    await expect(startHost(opts)).rejects.toThrow('Another aas-sentinel is already serving this machine.');
    await host.close();
    expect(existsSync(host.control)).toBe(false);

    // Restarted, it serves what it served before; a project whose aas.yaml went or changed is reported, not run.
    unlinkSync(join(dir, 'b', 'aas.yaml'));
    unlinkSync(join(dir, 'n', 'inner', 'aas.yaml'));
    project(join(dir, 'loose2'), 'other');
    renameSync(join(dir, 'loose2', 'aas.yaml'), join(dir, 'n', 'inner', 'aas.yaml'));
    writeFileSync(join(state, 'host.sock'), 'left by a crash');
    // A project registered before the home-folder rule is reported, not served.
    const machine = open(join(state, 'machine.db'));
    registerProject(machine, { id: randomUUID(), root: realpathSync(homedir()), addedAt: '2026-11-18T09:00:00.000Z' });
    machine.close();
    const again = await startHost({ stateDir: opts.stateDir, keyDir: opts.keyDir, helper, requiresAas: opts.requiresAas, modeFile: NO_MODE_FILE, tickMs: opts.tickMs });
    expect(again.engineProblem).toBeUndefined();
    const listed = await ask(again.control, { id: '1', op: 'projects' });
    expect(listed).toMatchObject({ ok: true, data: { engineProblem: null, projects: [
      { id: a, running: true, problem: null },
      { id: b, running: false, problem: `There is no aas.yaml in ${join(dir, 'b')} any more.` },
      { running: false, problem: `The aas.yaml in ${join(dir, 'n', 'inner')} now names another project.` },
      { id: twice, running: true },
      { running: false, problem: `The folder ${realpathSync(homedir())} is or holds the home folder, so it is not served.` },
    ] } });
    await again.close();
  });

  it('refuses what would mix projects up when one moves, starts afresh or is removed, and follows changes another node made', { timeout: 60_000 }, async () => {
    const state = join(dir, 'life-state');
    const host = await startHost({ stateDir: state, keyDir: join(dir, 'life-keys'), helper, requiresAas: '0.1.0', modeFile: NO_MODE_FILE, tickMs: 30 });
    const call = (op: string, args: object = {}) => ask(host.control, { id: '1', op, ...args });
    try {
      const one = project(join(dir, 'life-one'), 'one');
      const two = project(join(dir, 'life-two'), 'two');
      expect(await call('add', { root: join(dir, 'life-one') })).toMatchObject({ ok: true });
      expect(await call('add', { root: join(dir, 'life-two') })).toMatchObject({ ok: true });
      // Starting afresh names only the project registered in this very folder, under a new identity.
      expect(await call('add', { root: join(dir, 'life-one'), replaces: two })).toMatchObject({ ok: false, error: { message: 'Only the project registered in this folder can be started afresh.' } });
      expect(await call('add', { root: join(dir, 'life-one'), replaces: one })).toMatchObject({ ok: false, error: { message: expect.stringContaining('still names the old project') as unknown } });
      // A move may not land inside another project.
      renameSync(join(dir, 'life-one'), join(dir, 'life-two', 'src-one'));
      expect(await call('add', { root: join(dir, 'life-two', 'src-one') })).toMatchObject({ ok: false, error: { message: expect.stringContaining('do not nest') as unknown } });
      renameSync(join(dir, 'life-two', 'src-one'), join(dir, 'life-one'));
      expect(await call('remove', { dir: join(dir, 'ab') })).toMatchObject({ ok: false, error: { code: 'usage.invalid_argument' } });
      // A move is told from a copy only when the old folder can be read: otherwise it is refused, never guessed.
      const lone = project(join(dir, 'life-lone'), 'lone');
      expect(await call('add', { root: join(dir, 'life-lone') })).toMatchObject({ ok: true });
      mkdirSync(join(dir, 'life-lone-copy'));
      copyFileSync(join(dir, 'life-lone', 'aas.yaml'), join(dir, 'life-lone-copy', 'aas.yaml'));
      writeFileSync(join(dir, 'life-lone', 'aas.yaml'), 'not: [valid');
      expect(await call('add', { root: join(dir, 'life-lone-copy') })).toMatchObject({ ok: false, error: { message: expect.stringContaining('cannot be read, so whether this is a copy') as unknown } });
      if (process.getuid?.() !== 0) {
        rmSync(join(dir, 'life-lone', 'aas.yaml'));
        writeFileSync(join(dir, 'life-lone', 'aas.yaml'), 'x', { mode: 0 });
        expect(await call('add', { root: join(dir, 'life-lone-copy') })).toMatchObject({ ok: false, error: { message: expect.stringContaining('cannot be read, so whether this is a copy') as unknown } });
      }
      rmSync(join(dir, 'life-lone', 'aas.yaml'), { force: true });
      expect(await call('add', { root: join(dir, 'life-lone-copy') })).toMatchObject({ ok: true, data: { id: lone, root: join(dir, 'life-lone-copy') } });
      // Starting afresh onto an identity already registered is refused.
      expect(await call('add', { root: join(dir, 'life-lone-copy'), replaces: two })).toMatchObject({ ok: false });
      // Moved or removed through another node, it stops being served here within a round.
      const machine = open(join(state, 'machine.db'));
      removeProject(machine, two, 'removed', timestamp('2026-11-22T09:00:00.000Z'));
      for (let i = 0; i < 200 && host.services.has(two); i += 1) await new Promise((r) => setTimeout(r, 10));
      expect(host.services.has(two)).toBe(false);
      mkdirSync(join(dir, 'life-elsewhere'));
      renameSync(join(dir, 'life-one'), join(dir, 'life-elsewhere', 'one'));
      moveProject(machine, one, join(dir, 'life-one'), join(dir, 'life-elsewhere', 'one'), timestamp('2026-11-22T09:00:00.000Z'));
      expect(() => moveProject(machine, one, join(dir, 'life-one'), join(dir, 'x'), timestamp('2026-11-22T09:00:00.000Z'))).toThrow('is not registered in');
      expect(() => removeProject(machine, two, 'removed', timestamp('2026-11-22T09:00:00.000Z'))).toThrow('is not registered');
      expect(machine.prepare('SELECT project, why FROM project_tombstones').all()).toEqual([{ project: two, why: 'removed' }]);
      machine.close();
      for (let i = 0; i < 300 && (await call('projects') as { data: { projects: { running: boolean }[] } }).data.projects[0]?.running !== true; i += 1) await new Promise((r) => setTimeout(r, 10));
      const listed = (await call('projects') as { data: { projects: { id: string; root: string; running: boolean; problem: string | null }[] } }).data.projects;
      expect(listed.find((x) => x.id === one)).toMatchObject({ root: join(dir, 'life-elsewhere', 'one'), running: true });
      // The copy served where the original was moved from has a state that is not the one recorded: not served.
      expect(listed.find((x) => x.id === lone)).toMatchObject({ running: false, problem: expect.stringContaining('restored from an older copy or replaced') as unknown });
    } finally {
      await host.close();
    }
  });

  it('shares an engine it is given with every project, and leaves it open', { timeout: 30_000 }, async () => {
    let closed = 0;
    const engine = { build: 'shared', calibration: 'c', noul: () => Promise.resolve({ kind: 'none' as const }), close: () => { closed += 1; return Promise.resolve(); } };
    const state = join(dir, 'shared');
    const host = await startHost({ stateDir: state, keyDir: join(dir, 'keys'), helper, requiresAas: '0.1.0', modeFile: NO_MODE_FILE, tickMs: 50, engine: engine as never, now: () => '2026-11-18T09:00:00.000Z' as never });
    const p = project(join(dir, 'with-engine'), 'with-engine');
    expect(await ask(host.control, { id: '1', op: 'add', root: join(dir, 'with-engine') })).toMatchObject({ ok: true, data: { id: p, running: true } });
    expect(host.services.get(p)?.sentinel.engine).toBe(engine);
    expect(await ask(host.control, { id: '1', op: 'projects' })).toMatchObject({ ok: true, data: { isolation: 'basic', engine: 'shared' } });
    await host.close();
    expect(closed).toBe(0);
  });

  it('in Standard mode, keeps project state in its own folder, puts sockets where the human\'s group can reach them, and takes the agent host', { timeout: 30_000 }, async () => {
    const gid = process.getgid?.() ?? 0;
    const base = { stateDir: join(dir, 'std-state'), keyDir: join(dir, 'std-keys'), helper, requiresAas: '0.1.0', modeFile: NO_MODE_FILE, tickMs: 50, assumeIsolation: 'standard' as const };
    await expect(startHost(base)).rejects.toThrow('needs the group');
    const runDir = join(dir, 'std-run');
    const host = await startHost({ ...base, runDir, socketGroup: gid });
    expect(host.control).toBe(join(runDir, 'host.sock'));
    expect(statSync(runDir).mode & 0o777).toBe(0o750);
    expect(statSync(host.control).mode & 0o777).toBe(0o660);
    expect(statSync(join(runDir, 'agents')).mode & 0o777).toBe(0o750);
    const [agentsSocket] = readdirSync(join(runDir, 'agents'));
    expect(statSync(join(runDir, 'agents', agentsSocket ?? '')).mode & 0o777).toBe(0o660);
    // Before an agent host connects (it starts at the person's next sign-in), setup says so and finds nothing.
    const setup = await consoleOf(host.control);
    expect(await setup({ op: 'detect' })).toMatchObject({ ok: true, data: { isolation: 'standard', agentHost: false, agents: [{ name: 'claude-code', found: null }, { name: 'codex', found: null }] } });
    const stdHome = fakeHome('std-home');
    const agentHost = startAgentHost({ sockets: join(runDir, 'agents'), helper, dir: join(dir, 'std-agent'), retryMs: 20, setup: setupSteps(stdHome, { PATH: join(stdHome, '.local', 'bin') }, () => '') });
    for (let i = 0; i < 200 && agentHost.connected() === 0; i += 1) await new Promise((r) => setTimeout(r, 10));
    expect(agentHost.connected()).toBe(1);
    // Setup through the agent host, in the person's account: it finds the agent and checks its executable there.
    // (Codex may really be installed on this machine, where Homebrew puts it; only the made-up Claude Code is checked.)
    expect(await setup({ op: 'detect' })).toMatchObject({ ok: true, data: { agentHost: true, agents: [{ name: 'claude-code', found: join(stdHome, '.local', 'bin', 'claude') }, { name: 'codex' }] } });
    expect(await setup({ op: 'connect', name: 'claude-code', binary: join(stdHome, '.local', 'share', 'claude', 'v1', 'claude'), key: 'sk-ant-test-key-1234', model: 'claude-opus-5-5' })).toEqual({ ok: true, data: { agent: 'claude-code' } });
    expect(readFileSync(join(dir, 'std-keys', 'agents', 'claude-code.json'), 'utf8')).toContain('"model":"claude-opus-5-5"');
    expect(await setup({ op: 'folders', path: join(stdHome, 'code') })).toMatchObject({ ok: true, data: { folders: [{ name: 'novel' }] } });
    const id = project(join(dir, 'std-project'), 'std');
    expect(await ask(host.control, { id: '1', op: 'add', root: join(dir, 'std-project') })).toMatchObject({ ok: true, data: { id, running: true, state: join(runDir, 'p', '1') } });
    // The project's state is the Sentinel's, out of the human's folder; its socket is in the run folder.
    expect(existsSync(join(dir, 'std-state', 'projects', id, 'state.db'))).toBe(true);
    expect(existsSync(join(dir, 'std-project', '.aas'))).toBe(false);
    expect(statSync(join(runDir, 'p', '1', 'control.sock')).mode & 0o777).toBe(0o660);
    expect(statSync(join(runDir, 'p')).mode & 0o777).toBe(0o750);
    expect(await ask(join(runDir, 'p', '1', 'control.sock'), { id: '1', op: 'status' })).toMatchObject({ ok: true });
    // Closed while the agent host is still connected: its connection is ended, not waited on, so the node stops.
    await host.close();
    agentHost.close();
    // Restarted, the project waits for the agent host (only it can read aas.yaml), then starts.
    const again = await startHost({ ...base, runDir, socketGroup: gid });
    expect(await ask(again.control, { id: '1', op: 'projects' })).toMatchObject({ ok: true, data: { projects: [{ id, running: false, problem: expect.stringContaining('No agent host') as unknown }] } });
    // The stopped node's socket is gone; the new node's is the only one.
    expect(readdirSync(join(runDir, 'agents'))).toHaveLength(1);
    const back = startAgentHost({ sockets: join(runDir, 'agents'), helper, dir: join(dir, 'std-agent'), retryMs: 20 });
    for (let i = 0; i < 200 && !again.services.has(id); i += 1) await new Promise((r) => setTimeout(r, 10));
    expect(again.services.has(id)).toBe(true);
    expect(await ask(again.control, { id: '1', op: 'which', dir: join(dir, 'std-project') })).toMatchObject({ ok: true, data: { id } });
    // The living library file is written into the project by the agent host.
    for (let i = 0; i < 300 && !existsSync(join(dir, 'std-project', 'std.library.yaml')); i += 1) await new Promise((r) => setTimeout(r, 10));
    expect(existsSync(join(dir, 'std-project', 'std.library.yaml'))).toBe(true);
    back.close();
    await again.close();
  });

  it('runs as one of several nodes: the leader serves the host socket, every node serves every project, and another takes over', { timeout: 90_000 }, async () => {
    const engineSocket = join(dir, 'laya.sock');
    const laya = await serveEngine({ build: 'laya-x', calibration: 'c', noul: () => Promise.resolve({ ok: false, why: 'unavailable' }), close: () => Promise.resolve() }, engineSocket);
    const base = { stateDir: join(dir, 'multi'), keyDir: join(dir, 'multi-keys'), helper, requiresAas: '0.1.0', modeFile: NO_MODE_FILE, tickMs: 30, leaseTtlMs: 300, supervised: true, engineSocket };
    const a = await startHost({ ...base, node: 'na' });
    expect(a.engine?.build).toBe('laya-x');
    const b = await startHost({ ...base, node: 'nb' });
    expect(await ask(a.control, { id: '1', op: 'projects' })).toMatchObject({ ok: true, data: { node: 'na', engine: 'laya-x' } });
    const id = project(join(dir, 'multi-project'), 'multi');
    expect(await ask(a.control, { id: '1', op: 'add', root: join(dir, 'multi-project') })).toMatchObject({ ok: true, data: { id, running: true } });
    // The follower picks up the project registered through the leader.
    for (let i = 0; i < 200 && !b.services.has(id); i += 1) await new Promise((r) => setTimeout(r, 10));
    expect(b.services.get(id)?.sentinel.leading).toBe(false);
    await a.close();
    // The follower takes over the host's socket and the project's control socket.
    let answer: unknown;
    for (let i = 0; i < 200; i += 1) {
      answer = await ask(b.control, { id: '1', op: 'projects' }).catch(() => undefined);
      if ((answer as { data?: { node?: string } } | undefined)?.data?.node === 'nb') break;
      await new Promise((r) => setTimeout(r, 20));
    }
    expect(answer).toMatchObject({ ok: true, data: { node: 'nb', projects: [{ id, running: true }] } });
    for (let i = 0; i < 200 && b.services.get(id)?.sentinel.leading !== true; i += 1) await new Promise((r) => setTimeout(r, 10));
    expect(await ask(join(dir, 'multi', 'p', '1', 'control.sock'), { id: '1', op: 'status' })).toMatchObject({ ok: true, data: { node: 'nb', leader: true } });
    // Removed from under the leader, the host's socket is published again within a round.
    rmSync(b.control);
    for (let i = 0; i < 200 && !existsSync(b.control); i += 1) await new Promise((r) => setTimeout(r, 10));
    expect(await ask(b.control, { id: '1', op: 'projects' })).toMatchObject({ ok: true, data: { node: 'nb' } });
    // Another node takes the lease: the leader steps down and stops serving; the new one serves.
    const c = await startHost({ ...base, node: 'nc', engineBuild: { build: 'laya-x', calibration: 'c' } });
    expect(c.engine?.build).toBe('laya-x');
    const machine = open(join(dir, 'multi', 'machine.db'));
    machine.prepare("UPDATE leader_lease SET holder = 'nc', term = term + 1, expires_at = ? WHERE id = 1").run(Date.now() + 60_000);
    machine.close();
    for (let i = 0; i < 300; i += 1) {
      answer = await ask(c.control, { id: '1', op: 'projects' }).catch(() => undefined);
      if ((answer as { data?: { node?: string } } | undefined)?.data?.node === 'nc') break;
      await new Promise((r) => setTimeout(r, 20));
    }
    expect(answer).toMatchObject({ ok: true, data: { node: 'nc' } });
    await b.close();
    // A leader whose socket was replaced under it leaves the replacement when it closes.
    const stranger = createServer(() => undefined);
    await new Promise<void>((r) => stranger.listen(join(dir, 'multi', 'x.sock'), r));
    renameSync(join(dir, 'multi', 'x.sock'), c.control);
    await c.close();
    expect(existsSync(c.control)).toBe(true);
    stranger.close();
    rmSync(c.control, { force: true });
    await laya.close();
    // Without the machine's Laya process: the reason it gave, or that it does not answer.
    const told = await startHost({ ...base, node: 'nt', engineSocket: undefined, engineProblem: 'the bundle did not check out' } as never);
    expect(told.engineProblem).toBe('the bundle did not check out');
    await told.close();
    // A project that will not start (its aas.yaml gone) is tried again later, not every round.
    rmSync(join(dir, 'multi-project', 'aas.yaml'));
    const silent = await startHost({ ...base, node: 'nd' });
    expect(silent.engine).toBeUndefined();
    expect(silent.engineProblem).toContain('does not answer');
    await new Promise((r) => setTimeout(r, 300));
    expect(silent.services.has(id)).toBe(false);
    expect(await ask(silent.control, { id: '1', op: 'projects' })).toMatchObject({ ok: true, data: { projects: [{ id, running: false, problem: expect.stringContaining('aas.yaml') as unknown }] } });
    await silent.close();
  });

  it('starts three nodes at once on a machine with a project, each serving it, with one leading', { timeout: 60_000 }, async () => {
    const base = { stateDir: join(dir, 'three'), keyDir: join(dir, 'three-keys'), helper, requiresAas: '0.1.0', modeFile: NO_MODE_FILE, tickMs: 30, leaseTtlMs: 600, supervised: true };
    // The project is registered and its databases made by one node, then all three start together.
    const first = await startHost({ ...base, node: 'n0' });
    const id = project(join(dir, 'three-project'), 'three');
    expect(await ask(first.control, { id: '1', op: 'add', root: join(dir, 'three-project') })).toMatchObject({ ok: true, data: { id, running: true } });
    await first.close();
    // A node that died long ago left a process record: the new leader forgets it (the process is gone) and its project
    // is told, though it has no such attempt to close.
    const machine = open(join(dir, 'three', 'machine.db'));
    heartbeat(machine, 'ghost', 1, 0);
    recordProcess(machine, id, 'a-ghost', 'ghost', 2 ** 22 + 12345, 'long ago');
    machine.close();
    const nodes = await Promise.all(['n1', 'n2', 'n3'].map((node) => startHost({ ...base, node })));
    for (let i = 0; i < 300 && !nodes.every((n) => n.services.has(id)); i += 1) await new Promise((r) => setTimeout(r, 20));
    expect(nodes.map((n) => n.services.has(id))).toEqual([true, true, true]);
    for (let i = 0; i < 300 && nodes.filter((n) => n.services.get(id)?.sentinel.leading === true).length !== 1; i += 1) await new Promise((r) => setTimeout(r, 20));
    expect(nodes.filter((n) => n.services.get(id)?.sentinel.leading === true)).toHaveLength(1);
    expect(await ask(join(dir, 'three', 'p', '1', 'control.sock'), { id: '1', op: 'status' })).toMatchObject({ ok: true, data: { leader: true } });
    const after = open(join(dir, 'three', 'machine.db'));
    expect(after.prepare('SELECT COUNT(*) AS n FROM attempt_processes').get()).toEqual({ n: 0 });
    after.close();
    for (const n of nodes) await n.close();
    // A host on its own does not start while the service holds its socket, even with no node serving host.sock.
    mkdirSync(join(dir, 'lone'), { mode: 0o700 });
    const service = createServer(() => undefined);
    await new Promise<void>((r) => service.listen(join(dir, 'lone', 'service.sock'), r));
    await expect(startHost({ ...base, stateDir: join(dir, 'lone'), supervised: false, node: 'lone' })).rejects.toThrow('Another aas-sentinel');
    service.close();
  });

  it('sets the machine up from its console: finds the agents, connects one, lists folders, makes and serves a project, links a passkey', { timeout: 60_000 }, async () => {
    const home = fakeHome('basic-home');
    const host = await startHost({ stateDir: join(dir, 'setup-state'), keyDir: join(dir, 'setup-keys'), helper, requiresAas: '0.1.0', modeFile: NO_MODE_FILE, tickMs: 50, setupFor: { home, env: { PATH: join(home, '.local', 'bin') } } });
    try {
      const setup = await consoleOf(host.control);
      const found = await setup({ op: 'detect' }) as { data: { isolation: string; agentHost: boolean; agents: { name: string; found: string | null; setUp: boolean }[] } };
      expect(found.data).toMatchObject({ isolation: 'basic', agentHost: true });
      expect(found.data.agents.find((a) => a.name === 'claude-code')).toMatchObject({ found: join(home, '.local', 'bin', 'claude'), setUp: false });
      // Connected with its key: kept owner-only by the Sentinel, never given back.
      expect(await setup({ op: 'connect', name: 'claude-code', binary: join(home, '.local', 'share', 'claude', 'v1', 'claude'), key: 'sk-ant-test-key-1234' })).toEqual({ ok: true, data: { agent: 'claude-code' } });
      expect(readFileSync(join(dir, 'setup-keys', 'agents', 'claude-code.json'), 'utf8')).toContain('"model":"claude-sonnet-5-5"');
      expect(((await setup({ op: 'detect' })) as typeof found).data.agents.find((a) => a.name === 'claude-code')?.setUp).toBe(true);
      expect(await setup({ op: 'connect', name: 'vim', key: 'sk-x' })).toMatchObject({ ok: false, error: { message: 'Connect Claude Code or Codex.' } });
      // Folders inside the home, a project made in one and served at once.
      expect(await setup({ op: 'folders' })).toMatchObject({ ok: true, data: { path: home, folders: [{ name: 'code' }] } });
      expect(await setup({ op: 'folders', path: join(home, 'code') })).toMatchObject({ ok: true, data: { folders: [{ name: 'novel', git: true, project: false }] } });
      const made = await setup({ op: 'project', path: join(home, 'code', 'novel'), name: 'novel', commitLibrary: false }) as { data: { project: string; id: string; root: string } };
      expect(made.data).toMatchObject({ project: 'novel', root: join(home, 'code', 'novel') });
      expect(readFileSync(join(home, 'code', 'novel', 'aas.yaml'), 'utf8')).toContain('claude-code');
      for (let i = 0; i < 300 && !host.services.has(made.data.id); i += 1) await new Promise((r) => setTimeout(r, 10));
      // The passkey's registration link, for the first passkey on this machine.
      const linked = await setup({ op: 'register', project: made.data.id }) as { data: { url: string } };
      expect(linked.data.url).toMatch(/^http:\/\/localhost:\d+\//);
      expect(await setup({ op: 'nothing' })).toMatchObject({ ok: false, error: { message: 'Setup does detect, connect, folders, project and register.' } });
    } finally {
      await host.close();
    }
  });

  it('refuses a state folder too deep for its sockets', async () => {
    const deep = join(tmpdir(), 'x'.repeat(80));
    await expect(startHost({ stateDir: deep, keyDir: join(dir, 'keys'), helper, requiresAas: '0.1.0', modeFile: NO_MODE_FILE })).rejects.toThrow('too deep for the Sentinel\'s sockets');
  });
});
