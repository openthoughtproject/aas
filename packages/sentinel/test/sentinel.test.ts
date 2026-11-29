import { connect } from 'node:net';
import { chmodSync, existsSync, lstatSync, readdirSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import type { Duplex } from 'node:stream';
import { afterAll, describe, expect, it } from 'vitest';
import type { AgentWritablePath, Authority, Preset, ToolManifest } from '@aas/core';
import { NO_AUTHORITY, canonicalPath, canonicalise, generateKeyPair, mintToken, money, seedCustody, signDecision, timestamp } from '@aas/core';
import type { SandboxPolicy } from '@aas/sandbox';
import { currentPlatform, devicePaths, systemRoots } from '@aas/sandbox';
import { MACHINE_MIGRATIONS, PROJECT_MIGRATIONS, addPasskey, approvePrice, closeAttempt, issueToken, moveTask, migrate, open, pendingRequests, priceOf, raiseFence, recordDecision, recordSpend, revokeContract } from '@aas/store';
import type { AttemptEnd } from '../src/index.js';
import { GATEWAY, LocalHands, Sentinel, Supervisor, killGroup } from '../src/index.js';
import { seedSigned } from '../../../test/support/contracts.js';

const helper = process.env.AAS_SANDBOX_HELPER ?? join(import.meta.dirname, '../../../target/release/sandbox-helper');
const platform = currentPlatform();
const dir = realpathSync(mkdtempSync(join(tmpdir(), 'aas-sentinel-')));
const project = join(dir, 'project');
mkdirSync(join(project, 'src'), { recursive: true });
mkdirSync(join(dir, 'tmp'));
const T = '2026-11-12T09:00:00.000Z';
const now = () => timestamp(T);
const custody = seedCustody(generateKeyPair().privateKey);
const sh = canonicalPath(realpathSync('/bin/sh'));

function database(preset?: Preset, tools: ToolManifest[] = []) {
  const db = open(':memory:');
  migrate(db, PROJECT_MIGRATIONS, { now: T });
  seedSigned(db, custody, { project, now: timestamp(T), attempts: ['a1', 'a2', 'x'], tools, ...(preset === undefined ? {} : { preset }) });
  return db;
}

const policy: SandboxPolicy = {
  projectRoot: canonicalPath(project), read: [canonicalPath(project)], write: [canonicalPath(join(project, 'src')) as AgentWritablePath],
  system: systemRoots(platform), devices: devicePaths(), tmp: canonicalPath(join(dir, 'tmp')), env: { PATH: '/usr/bin:/bin' },
  limits: { files: 256, cpuSeconds: 20, fileSizeBytes: 1 << 20, processes: 100_000 }, channels: [GATEWAY],
};

afterAll(() => {
  rmSync(dir, { recursive: true, force: true });
});

/** One request over the control socket, one reply back. */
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

function finished(child: { on: (e: 'close', f: (code: number | null) => void) => unknown }): Promise<number | null> {
  return new Promise((resolve) => child.on('close', resolve));
}

describe('live authority', () => {
  it('takes the preset from the root grant, and refuses when a contract above has expired or holds less', () => {
    const s = new Sentinel({ stateDir: join(dir, 'live'), db: database(), custody, helper, platform, now });
    expect(s.presetFor('task-a1')).toBe('supervised');
    expect(new Sentinel({ stateDir: join(dir, 'live2'), db: database('observe'), custody, helper, platform, now }).presetFor('task-a1')).toBe('observe');
    const lapsed = open(':memory:');
    migrate(lapsed, PROJECT_MIGRATIONS, { now: T });
    seedSigned(lapsed, custody, { project, now: timestamp(T), attempts: ['a1'], supExpiresAt: timestamp('2026-11-12T09:30:00.000Z') });
    let clock = T;
    const s2 = new Sentinel({ stateDir: join(dir, 'live3'), db: lapsed, custody, helper, platform, now: () => timestamp(clock) });
    expect(s2.live('task-a1').preset).toBe('supervised');
    clock = '2026-11-12T10:00:00.000Z';
    expect(() => s2.startAttempt({ id: 'a1', contract: 'task-a1' }, policy, { program: sh, args: [], cwd: canonicalPath(project) })).toThrow('above this attempt has expired');
    const wide = open(':memory:');
    migrate(wide, PROJECT_MIGRATIONS, { now: T });
    seedSigned(wide, custody, { project, now: timestamp(T), attempts: ['a1'], taskAuthority: { ...NO_AUTHORITY, files: { read: [canonicalPath(project)], write: [canonicalPath(project) as AgentWritablePath] } } });
    expect(() => new Sentinel({ stateDir: join(dir, 'live4'), db: wide, custody, helper, platform, now }).live('task-a1')).toThrow('holds more than the one above');
    expect(() => s.live('nope')).toThrow('revoked');
  });

  it('counts a suspended or replaced contract as no longer live, and moves an attempt only to a contract bound to it and no wider', async () => {
    const db = database();
    const s = new Sentinel({ stateDir: join(dir, 'status'), db, custody, helper, platform, now });
    db.prepare("INSERT INTO contract_status_changes (contract, status, at, cause) VALUES ('task-a2', 'suspended', ?, 'paused')").run(T);
    expect(() => s.live('task-a2')).toThrow('this attempt runs under is suspended');
    expect(() => s.rebind('a1', 'task-a1')).toThrow('not running here');
    const child = s.startAttempt({ id: 'a1', contract: 'task-a1' }, policy, { program: sh, args: ['-c', 'sleep 30'], cwd: canonicalPath(project) });
    const gone = finished(child);
    expect(() => s.rebind('a1', 'task-x')).toThrow('not bound to this attempt');
    // Within budget it may call the model; once a budget is spent, it may not.
    approvePrice(db, { model: 'm', inputPerMTok: money(1_000_000n, 'USD'), outputPerMTok: money(0n, 'USD') }, 'human', now());
    s.admitModelRequest('a1');
    recordSpend(db, { attempt: 'a1', model: 'm', inputTokens: 10, outputTokens: 0, price: priceOf(db, 'm') ?? (undefined as never) }, now());
    expect(() => s.admitModelRequest('a1')).toThrow('task budget is spent');
    db.prepare("INSERT INTO contract_status_changes (contract, status, at, cause) VALUES ('sup', 'superseded', ?, 'renewed')").run(T);
    expect(() => s.live('task-a1')).toThrow('above this attempt is superseded');
    s.stopAll();
    await gone;
    await s.settled();
  });
});

describe('budgets', () => {
  it('charges each model request at the approved price, warns at 80%, and stops the attempt over its budget', async () => {
    const db = database();
    // The task's budget is 10 micro-units (seedSigned); a price of 1 micro-unit per token charges 1 per token.
    approvePrice(db, { model: 'm', inputPerMTok: money(1_000_000n, 'USD'), outputPerMTok: money(1_000_000n, 'USD') }, 'human', now());
    const s = new Sentinel({ stateDir: join(dir, 'budget'), db, custody, helper, platform, now });
    const child = s.startAttempt({ id: 'a1', contract: 'task-a1' }, policy, { program: sh, args: ['-c', 'sleep 30'], cwd: canonicalPath(project) });
    const gone = finished(child);
    const req = { at: T, path: '/v1/chat/completions', bytes: 1, sha256: 'x', status: 200 };
    s.recordModelRequest('a1', { ...req });
    s.recordModelRequest('a1', { ...req, model: 'm', usage: { input: 4, output: 4 } });
    const events = () => (db.prepare('SELECT body FROM audit_entries ORDER BY seq').all() as { body: string }[]).map((r) => (JSON.parse(r.body) as { event: string }).event);
    expect(events()).toContain('budget.warned');
    expect(child.exitCode).toBeNull();
    s.recordModelRequest('a1', { ...req, model: 'm', usage: { input: 2, output: 1 } });
    await gone;
    await s.settled();
    expect(events()).toContain('budget.exceeded');
    expect(pendingRequests(db).map((p) => p.view)[0]).toContain('The task budget is spent.');
    expect(db.prepare("SELECT SUM(cost) AS c FROM spend_entries WHERE attempt = 'a1'").get()).toEqual({ c: 11 });
    // Stopped: the relay may send nothing more, and no new attempt starts under the spent budget.
    expect(() => s.admitModelRequest('a1')).toThrow('not running');
    expect(() => s.startAttempt({ id: 'a1', contract: 'task-a1' }, policy, { program: sh, args: [], cwd: canonicalPath(project) })).toThrow('task budget is spent');
    // A reply that arrives after the attempt ended is still charged.
    s.recordModelRequest('a1', { ...req, model: 'm', usage: { input: 1, output: 0 } });
    expect(db.prepare("SELECT SUM(cost) AS c FROM spend_entries WHERE attempt = 'a1'").get()).toEqual({ c: 12 });
  });

  it('admits model requests only while the attempt runs within its budgets, and charges a cut reply at its most, then stops', async () => {
    const db = database();
    approvePrice(db, { model: 'm', inputPerMTok: money(1n, 'USD'), outputPerMTok: money(1n, 'USD') }, 'human', now());
    const s = new Sentinel({ stateDir: join(dir, 'budget-cut'), db, custody, helper, platform, now });
    expect(() => s.admitModelRequest('a1')).toThrow('not running');
    const child = s.startAttempt({ id: 'a1', contract: 'task-a1' }, policy, { program: sh, args: ['-c', 'sleep 30'], cwd: canonicalPath(project) });
    const gone = finished(child);
    expect(() => s.admitModelRequest('a1')).not.toThrow();
    s.recordModelRequest('a1', { at: T, path: '/p', bytes: 1, sha256: 'x', status: 502, model: 'm', usage: { input: 3, output: 5, estimated: true } });
    await gone;
    await s.settled();
    expect(db.prepare("SELECT input_tokens AS i, output_tokens AS o FROM spend_entries WHERE attempt = 'a1'").get()).toEqual({ i: 3, o: 5 });
    expect(pendingRequests(db)[0]?.view).toContain('cut short');
  });

  it('stops work whose usage cannot be read, or whose model has no approved price, or is priced in another currency', async () => {
    for (const [usage, model, why] of [[null, 'm', 'could not be read'], [{ input: 1, output: 1 }, 'unpriced', 'no price you approved'], [{ input: 1, output: 1 }, 'eur', 'priced in EUR, but the task budget is in USD']] as const) {
      const db = database();
      approvePrice(db, { model: 'm', inputPerMTok: money(0n, 'USD'), outputPerMTok: money(0n, 'USD') }, 'human', now());
      // A model priced in another currency than the budgets: its spend would never count, so the work stops.
      approvePrice(db, { model: 'eur', inputPerMTok: money(1n, 'EUR'), outputPerMTok: money(1n, 'EUR') }, 'human', now());
      const s = new Sentinel({ stateDir: join(dir, `budget-${model}`), db, custody, helper, platform, now });
      const child = s.startAttempt({ id: 'a1', contract: 'task-a1' }, policy, { program: sh, args: ['-c', 'sleep 30'], cwd: canonicalPath(project) });
      const gone = finished(child);
      s.recordModelRequest('a1', { at: T, path: '/p', bytes: 1, sha256: 'x', status: 200, model, usage });
      await gone;
      await s.settled();
      expect(pendingRequests(db)[0]?.view).toContain(why);
    }
  });
});

describe('presets on agents\' own actions', () => {
  it('refuses autonomous work in Basic mode; with Standard, the Sentinel approves a notify action itself, up to its hourly cap', async () => {
    expect(() => new Sentinel({ stateDir: join(dir, 'auto0'), db: database('autonomous'), custody, helper, platform, now }).startAttempt({ id: 'a1', contract: 'task-a1' }, policy, { program: sh, args: [], cwd: canonicalPath(project) })).toThrow('needs Standard isolation');
    const db = database('autonomous');
    const s = new Sentinel({ stateDir: join(dir, 'auto1'), db, custody, helper, platform, now, isolation: 'standard', approvalTimeoutMs: 50, approvalPollMs: 10 });
    const child = s.startAttempt({ id: 'a1', contract: 'task-a1' }, policy, { program: sh, args: ['-c', 'sleep 30'], cwd: canonicalPath(project) });
    const gone = finished(child);
    const hooks = s.hookBridge('a1');
    expect(await hooks.check({ tool: 'Bash', input: { command: 'ls' } })).toEqual({ allow: true, reason: 'Recorded.' });
    for (let i = 0; i < 30; i += 1) expect((await hooks.check({ tool: 'Bash', input: { command: 'git push' } })).allow).toBe(true);
    // Past the cap, the human decides; nobody answers here, so it is refused.
    expect(await hooks.check({ tool: 'Bash', input: { command: 'git push' } })).toEqual({ allow: false, reason: 'No human decided on this in time.' });
    // Installing a package asks in every preset.
    expect((await hooks.check({ tool: 'Bash', input: { cmd: 'npm install x' } })).allow).toBe(false);
    const events = (db.prepare('SELECT body FROM audit_entries ORDER BY seq').all() as { body: string }[]).map((r) => JSON.parse(r.body) as { event: string; policy?: number });
    expect(events.filter((e) => e.event === 'action.approved_by_policy')).toHaveLength(30);
    expect(events.find((e) => e.event === 'action.approved_by_policy')?.policy).toBe(1);
    s.stopAll();
    await gone;
  });
});

describe('one Sentinel per project, and stopping with the disk full', () => {
  it('holds a lock while it runs, refuses a second, and takes over a lock its dead owner left', async () => {
    const state = join(dir, 'lock');
    const first = new Sentinel({ stateDir: state, db: database(), custody, helper, platform, now });
    await first.listen();
    const second = new Sentinel({ stateDir: state, db: database(), custody, helper, platform, now });
    await expect(second.listen()).rejects.toThrow('already running');
    await first.close();
    expect(existsSync(join(state, 'sentinel.lock'))).toBe(false);
    // A lock naming a process that is gone (or a reused id with another start time) is stale.
    writeFileSync(join(state, 'sentinel.lock'), `${String(process.pid)}\nsome other start\n`);
    const third = new Sentinel({ stateDir: state, db: database(), custody, helper, platform, now });
    await third.listen();
    expect(readFileSync(join(state, 'sentinel.lock'), 'utf8')).toContain(String(process.pid));
    await third.close();
  });

  it('stops every attempt when nothing can be written (the disk full)', async () => {
    const db = database();
    const s = new Sentinel({ stateDir: join(dir, 'full'), db, custody, helper, platform, now });
    const control = await s.listen();
    const child = s.startAttempt({ id: 'a1', contract: 'task-a1' }, policy, { program: sh, args: ['-c', 'sleep 30'], cwd: canonicalPath(project) });
    const gone = finished(child);
    // Every write now fails, as on a full disk: stop needs none.
    db.exec('PRAGMA query_only = 1');
    expect(await ask(control, { id: 's', op: 'stop' })).toMatchObject({ ok: true, data: { stopped: 1 } });
    await gone;
    await s.close();
  });
});

describe('the decision engine', () => {
  it('opens Laya when it starts if a bundle is named and checks out, and records which engine it has or why it has none', async () => {
    const events = (db: ReturnType<typeof database>) => (db.prepare('SELECT body FROM audit_entries ORDER BY seq').all() as { body: string }[]).map((r) => JSON.parse(r.body) as { event: string; build?: string | null; why?: string }).filter((e) => e.event === 'decisions.engine');
    const before = process.env.AAS_LAYA_DIR;
    delete process.env.AAS_LAYA_DIR;
    try {
      const none = database();
      const s1 = new Sentinel({ stateDir: join(dir, 'eng1'), db: none, custody, helper, platform, now });
      await s1.listen();
      expect(s1.engine).toBeUndefined();
      expect(events(none)).toEqual([{ event: 'decisions.engine', build: null, why: 'no bundle named' }]);
      await s1.close();
      // A bundle that is not round 1 (here the tests' tiny model) fails its pinned hashes: no engine.
      const wrong = database();
      const s2 = new Sentinel({ stateDir: join(dir, 'eng2'), db: wrong, custody, helper, platform, now, layaDir: join(import.meta.dirname, '../../decisions/test/fixtures/tiny') });
      await s2.listen();
      expect(s2.engine).toBeUndefined();
      expect(events(wrong)[0]?.why).toContain('pinned hash');
      await s2.close();
      // An engine shared by every project is used as given, and left open for the others.
      let closed = 0;
      const shared = { build: 'shared-build', calibration: 'c', noul: () => Promise.resolve({ kind: 'none' as const }), close: () => { closed += 1; return Promise.resolve(); } };
      const sharedDb = database();
      const s3 = new Sentinel({ stateDir: join(dir, 'eng3'), db: sharedDb, custody, helper, platform, now, engine: shared as never, layaDir: join(dir, 'ignored') });
      await s3.listen();
      expect(s3.engine).toBe(shared);
      expect(events(sharedDb)).toEqual([{ event: 'decisions.engine', build: 'shared-build' }]);
      await s3.close();
      expect(closed).toBe(0);
      // The machine Sentinel having none, a project's Sentinel opens none of its own.
      const noneDb = database();
      const s4 = new Sentinel({ stateDir: join(dir, 'eng4'), db: noneDb, custody, helper, platform, now, engine: null, layaDir: join(import.meta.dirname, '../../decisions/test/fixtures/tiny') });
      await s4.listen();
      expect(s4.engine).toBeUndefined();
      expect(events(noneDb)).toEqual([{ event: 'decisions.engine', build: null, why: 'the machine Sentinel has none' }]);
      await s4.close();
    } finally {
      if (before !== undefined) process.env.AAS_LAYA_DIR = before;
    }
  });
});

describe('the Sentinel\'s own files', () => {
  it('lets no attempt read or write them, nor a system grant hold them, whatever the contract allows', () => {
    const guarded = canonicalPath(join(project, 'src'));
    const s = new Sentinel({ stateDir: join(dir, 'guard'), db: database(), custody, helper, platform, now, protectedRoots: [guarded] });
    // The project holds a protected folder, as a project made in the home folder would hold the machine's state.
    expect(() => s.startAttempt({ id: 'a1', contract: 'task-a1' }, policy, { program: sh, args: [], cwd: canonicalPath(project) })).toThrow('may not reach the Sentinel\'s own state, keys or models');
    expect(() => s.startAttempt({ id: 'a1', contract: 'task-a1' }, { ...policy, read: [], write: [], system: [...policy.system, canonicalPath(project)] }, { program: sh, args: [], cwd: canonicalPath(project) })).toThrow('A system grant may not hold');
  });
});

describe('machine limits', () => {
  it('runs no more agents at once than the machine allows', async () => {
    const s = new Sentinel({ stateDir: join(dir, 'limit'), db: database(), custody, helper, platform, now, maxAgents: 1 });
    expect(s.maxAgents()).toBe(1);
    for (const bad of [0, -1, Number.NaN, 1.5]) expect(() => new Sentinel({ stateDir: join(dir, 'limit0'), db: database(), custody, helper, platform, now, maxAgents: bad })).toThrow('whole number');
    expect(new Sentinel({ stateDir: join(dir, 'limit2'), db: database(), custody, helper, platform, now }).maxAgents()).toBeGreaterThanOrEqual(2);
    const first = s.startAttempt({ id: 'a1', contract: 'task-a1' }, policy, { program: sh, args: ['-c', 'sleep 30'], cwd: canonicalPath(project) });
    const gone = finished(first);
    expect(() => s.startAttempt({ id: 'a2', contract: 'task-a2' }, policy, { program: sh, args: [], cwd: canonicalPath(project) })).toThrow('as many agents as it may');
    s.stopAll();
    await gone;
  });
});

describe('lapsed contracts', () => {
  it('lets an attempt whose lease lapsed wind down, then stops it', async () => {
    const db = open(':memory:');
    migrate(db, PROJECT_MIGRATIONS, { now: T });
    seedSigned(db, custody, { project, now: timestamp(T), attempts: ['a1'], supExpiresAt: timestamp('2026-11-12T09:30:00.000Z') });
    let clock = T;
    const s = new Sentinel({ stateDir: join(dir, 'lapse'), db, custody, helper, platform, now: () => timestamp(clock), windDownMs: 60_000 });
    const child = s.startAttempt({ id: 'a1', contract: 'task-a1' }, policy, { program: sh, args: ['-c', 'sleep 30'], cwd: canonicalPath(project) });
    const gone = finished(child);
    s.sweep();
    expect(child.exitCode).toBeNull();
    clock = '2026-11-12T09:31:00.000Z';
    s.sweep();
    expect(child.exitCode).toBeNull();
    clock = '2026-11-12T09:32:00.000Z';
    s.sweep();
    await gone;
    await s.settled();
    expect(db.prepare("SELECT outcome FROM attempts WHERE id = 'a1'").get()).toEqual({ outcome: 'reaped' });
  });
});

describe('killing a process group', () => {
  it('reports nothing to kill for a missing pid or a group that is gone', () => {
    expect(killGroup(undefined)).toBe(false);
    expect(killGroup(2 ** 22 + 12345)).toBe(false);
  });
});

describe('the control socket', () => {
  it('is owner-only in an owner-only directory, answers status, and refuses unknown operations', async () => {
    const s = new Sentinel({ stateDir: join(dir, 'state1'), db: database(), custody, helper, platform, now });
    const path = await s.listen();
    expect(statSync(join(dir, 'state1')).mode & 0o777).toBe(0o700);
    expect(lstatSync(path).mode & 0o777).toBe(0o600);
    expect(await ask(path, { id: '1', op: 'status' })).toEqual({ id: '1', ok: true, data: { attempts: [], pid: process.pid, halted: false } });
    expect(await ask(path, { id: '2', op: 'format-disk' })).toMatchObject({ id: '2', ok: false, error: { code: 'usage.unknown_command' } });
    expect(await ask(path, { id: 3, op: 'status' })).toMatchObject({ ok: false, error: { code: 'usage.invalid_argument' } });
    await s.close();
  });

  it('never runs two Sentinels on one state directory, replaces a dead one\'s socket, and refuses a non-socket', async () => {
    const stateDir = join(dir, 'state2');
    const first = new Sentinel({ stateDir, db: database(), custody, helper, platform, now });
    await first.listen();
    const second = new Sentinel({ stateDir, db: database(), custody, helper, platform, now });
    await expect(second.listen()).rejects.toThrow('Another Sentinel is already running');
    // A Sentinel that dies leaves its socket file behind: simulated by closing the server but keeping the file.
    const stale = new Sentinel({ stateDir: join(dir, 'state2b'), db: database(), custody, helper, platform, now });
    const stalePath = await stale.listen();
    const kept = join(dir, 'kept.sock');
    renameSync(stalePath, kept);
    await stale.close();
    renameSync(kept, stalePath);
    const third = new Sentinel({ stateDir: join(dir, 'state2b'), db: database(), custody, helper, platform, now });
    expect(await third.listen()).toBe(stalePath);
    await third.close();
    await first.close();
    mkdirSync(join(dir, 'state3'), { mode: 0o700 });
    writeFileSync(join(dir, 'state3', 'control.sock'), 'not a socket');
    await expect(new Sentinel({ stateDir: join(dir, 'state3'), db: database(), custody, helper, platform, now }).listen()).rejects.toThrow('Something other than a socket');
  });
});

describe('attempts and their gateways', () => {
  it('gives each attempt its gateway on descriptor 3 and nothing to connect to', async () => {
    const s = new Sentinel({ stateDir: join(dir, 'state4'), db: database(), custody, helper, platform, now });
    const child = s.startAttempt({ id: 'a1', contract: 'task-a1' }, policy, {
      program: sh, args: ['-c', 'echo "gateway=$AAS_GATEWAY_FD"; printf \'{"id":"1","op":"hello"}\\n\' >&3; head -n 1 <&3'], cwd: canonicalPath(project),
    });
    let out = '';
    child.stdout?.on('data', (d: Buffer) => (out += d.toString()));
    expect(await finished(child)).toBe(0);
    expect(out).toBe('gateway=3\n{"data":{"attempt":"a1","protocol":1},"id":"1","ok":true}\n');
    expect(() => s.startAttempt({ id: 'x', contract: 'task-x' }, { ...policy, channels: [] }, { program: sh, args: [], cwd: canonicalPath(project) })).toThrow('first channel is its gateway');
  });

  it('refuses unknown gateway operations, malformed redemptions, an oversized line, and a second live attempt', async () => {
    const s = new Sentinel({ stateDir: join(dir, 'state4b'), db: database(), custody, helper, platform });
    const lines = [canonicalise({ id: 'u', op: 'shell' }), canonicalise({ id: 'm', op: 'redeem', token: 'x', tool: 1, scope: {} })].join('\\n');
    const child = s.startAttempt({ id: 'a1', contract: 'task-a1' }, policy, { program: sh, args: ['-c', `printf '${lines}\\n' >&3; head -n 2 <&3; sleep 1`], cwd: canonicalPath(project) });
    expect(() => s.startAttempt({ id: 'a1', contract: 'task-a1' }, policy, { program: sh, args: [], cwd: canonicalPath(project) })).toThrow('already running');
    let out = '';
    child.stdout?.on('data', (d: Buffer) => (out += d.toString()));
    await finished(child);
    const [unknown, malformed] = out.trim().split('\n').map((l) => JSON.parse(l) as Record<string, unknown>);
    expect(unknown).toMatchObject({ id: 'u', ok: false, error: { code: 'usage.unknown_command' } });
    expect(malformed).toMatchObject({ id: 'm', ok: false, error: { code: 'usage.invalid_argument' } });
    const big = s.startAttempt({ id: 'a2', contract: 'task-a2' }, policy, { program: sh, args: ['-c', 'head -c 70000 /dev/zero | tr "\\0" x >&3; head -n 1 <&3'], cwd: canonicalPath(project) });
    let bigOut = '';
    big.stdout?.on('data', (d: Buffer) => (bigOut += d.toString()));
    await finished(big);
    expect(JSON.parse(bigOut) as unknown).toMatchObject({ ok: false, error: { message: 'A request line is too long.' } });
    expect(s.stopAll()).toBe(0);
  });

  it('redeems a token once on its own attempt\'s gateway, and refuses a replay', async () => {
    const db = database();
    const token = mintToken({ project: 'project', contract: 'task-a1', attempt: 'a1', tool: 'tool-l@1', scope: { a: 1 }, now: now() }, custody, 'tok1');
    issueToken(db, token);
    const s = new Sentinel({ stateDir: join(dir, 'state5'), db, custody, helper, platform, now });
    const line = canonicalise({ id: 'r', op: 'redeem', token, tool: 'tool-l@1', scope: { a: 1 } });
    const child = s.startAttempt({ id: 'a1', contract: 'task-a1' }, policy, {
      program: sh, args: ['-c', `printf '%s\\n%s\\n' '${line}' '${line}' >&3; head -n 2 <&3`], cwd: canonicalPath(project),
    });
    let out = '';
    child.stdout?.on('data', (d: Buffer) => (out += d.toString()));
    expect(await finished(child)).toBe(0);
    // Replies come as each request finishes; exactly one of the two wins.
    const replies = out.trim().split('\n').map((l) => JSON.parse(l) as Record<string, unknown>);
    expect(replies.filter((r) => r.ok === true)).toEqual([{ id: 'r', ok: true, data: { redeemed: 'tok1' } }]);
    expect(replies.filter((r) => r.ok === false)).toMatchObject([{ id: 'r', ok: false, error: { code: 'denied.token_replayed' } }]);
  });

  it('refuses a token on another attempt\'s gateway', async () => {
    const db = database();
    const token = mintToken({ project: 'project', contract: 'task-a1', attempt: 'a1', tool: 'tool-l@1', scope: { a: 1 }, now: now() }, custody, 'tok2');
    issueToken(db, token);
    const s = new Sentinel({ stateDir: join(dir, 'state6'), db, custody, helper, platform, now });
    const line = canonicalise({ id: 'r', op: 'redeem', token, tool: 'tool-l@1', scope: { a: 1 } });
    const child = s.startAttempt({ id: 'a2', contract: 'task-a2' }, policy, { program: sh, args: ['-c', `printf '%s\\n' '${line}' >&3; head -n 1 <&3`], cwd: canonicalPath(project) });
    let out = '';
    child.stdout?.on('data', (d: Buffer) => (out += d.toString()));
    await finished(child);
    expect(JSON.parse(out) as unknown).toMatchObject({ ok: false, error: { code: 'denied.token_invalid' } });
  });

  it('stops every attempt from the control socket, even with the database closed', async () => {
    const db = database();
    const s = new Sentinel({ stateDir: join(dir, 'state7'), db, custody, helper, platform, now });
    const path = await s.listen();
    const child = s.startAttempt({ id: 'a1', contract: 'task-a1' }, policy, { program: sh, args: ['-c', 'sleep 30 & sleep 30'], cwd: canonicalPath(project) });
    expect(await ask(path, { id: 's', op: 'status' })).toMatchObject({ data: { attempts: ['a1'] } });
    db.close();
    const exit = finished(child);
    expect(await ask(path, { id: 'x', op: 'stop' })).toEqual({ id: 'x', ok: true, data: { stopped: 1, pid: process.pid, node: null } });
    await exit;
    expect(await ask(path, { id: 's2', op: 'status' })).toMatchObject({ data: { attempts: [] } });
    await s.close();
  });

  it('revoking a contract stops the attempts running under it, and only those', async () => {
    const db = database();
    const s = new Sentinel({ stateDir: join(dir, 'state10'), db, custody, helper, platform, now });
    const path = await s.listen();
    const doomed = s.startAttempt({ id: 'a1', contract: 'task-a1' }, policy, { program: sh, args: ['-c', 'sleep 30'], cwd: canonicalPath(project) });
    const spared = s.startAttempt({ id: 'a2', contract: 'task-a2' }, policy, { program: sh, args: ['-c', 'sleep 30'], cwd: canonicalPath(project) });
    const gone = finished(doomed);
    expect(await ask(path, { id: 'r', op: 'revoke', contract: 'task-a1', reason: 'done' })).toEqual({ id: 'r', ok: true, data: { revoked: ['task-a1'], stopped: 1 } });
    await gone;
    expect(spared.exitCode).toBeNull();
    expect(await ask(path, { id: 'x', op: 'revoke', contract: 'sup' })).toMatchObject({ ok: false, error: { code: 'usage.invalid_argument' } });
    expect(await ask(path, { id: 'y', op: 'revoke', contract: 'sup', reason: '  ' })).toMatchObject({ ok: false, error: { code: 'usage.invalid_argument' } });
    expect(await ask(path, { id: 'z', op: 'approval-link' })).toMatchObject({ ok: false, error: { message: 'Nothing is waiting for you in this project.' } });
    expect(await ask(path, { id: 'z2', op: 'approval-link', requestIds: [5] })).toMatchObject({ ok: false, error: { message: 'Name each request by its id, or the start of it.' } });
    expect(await ask(path, { id: 'z3', op: 'approval-link', requestId: 'nope' })).toMatchObject({ ok: false, error: { message: 'Nothing waiting starts with nope.' } });
    await s.close();
  });

  it('leaves an attempt with no way out when its gateway goes away', async () => {
    const s = new Sentinel({ stateDir: join(dir, 'state8'), db: database(), custody, helper, platform, now });
    const child = s.startAttempt({ id: 'a1', contract: 'task-a1' }, policy, { program: sh, args: ['-c', 'cat <&3 >/dev/null; echo gateway-closed'], cwd: canonicalPath(project) });
    let out = '';
    child.stdout?.on('data', (d: Buffer) => (out += d.toString()));
    (child.stdio[3] as Duplex).destroy();
    expect(await finished(child)).toBe(0);
    expect(out).toBe('gateway-closed\n');
  });

  it('keeps the control socket out of every sandbox: a confined process cannot connect to it', async () => {
    const s = new Sentinel({ stateDir: join(dir, 'state9'), db: database(), custody, helper, platform, now });
    const path = await s.listen();
    const node = canonicalPath(realpathSync(process.execPath));
    const withNode = { ...policy, system: systemRoots(platform, [dirname(dirname(node))]) };
    const code = `require('net').connect(${JSON.stringify(path)}).on('connect', () => process.stdout.write('connected')).on('error', (e) => process.stdout.write('refused ' + e.code))`;
    const child = s.startAttempt({ id: 'a1', contract: 'task-a1' }, withNode, { program: node, args: ['-e', code], cwd: canonicalPath(project) });
    let out = '';
    child.stdout?.on('data', (d: Buffer) => (out += d.toString()));
    await finished(child);
    expect(out).toMatch(/^refused /);
    expect(await ask(path, { id: 'still', op: 'status' })).toMatchObject({ ok: true });
    await s.close();
  });
});

describe('after the gate review', () => {
  const run = (s: Sentinel, id: string, script: string, p: SandboxPolicy = policy) => s.startAttempt({ id, contract: `task-${id}` }, p, { program: sh, args: ['-c', script], cwd: canonicalPath(project) });
  const output = (child: ReturnType<typeof run>) => {
    let out = '';
    child.stdout?.on('data', (d: Buffer) => (out += d.toString()));
    return () => out;
  };

  it('scans every ended attempt and quarantines the control files it created, failing the attempt', async () => {
    const db = database();
    const ends: AttemptEnd[] = [];
    const s = new Sentinel({ stateDir: join(dir, 'h1'), db, custody, helper, platform, now, onAttemptEnd: (e) => ends.push(e) });
    const child = run(s, 'a1', 'mkdir -p src/nested/.git && echo hook > src/nested/.git/config; echo done');
    await finished(child);
    await s.settled();
    expect(ends).toHaveLength(1);
    if (platform === 'macos') {
      // macOS refuses the name outright, so there is nothing to quarantine.
      expect(ends[0]).toEqual({ attempt: 'a1', quarantined: [], unmoved: [], failed: false, review: [], outcome: 'succeeded' });
    } else {
      expect(ends[0]).toEqual({ attempt: 'a1', quarantined: [join(project, 'src', 'nested', '.git')], unmoved: [], failed: true, review: [], outcome: 'policy_violation' });
      expect(readFileSync(join(project, '.aas', 'quarantine', 'a1', 'src', 'nested', '.git', 'config'), 'utf8')).toBe('hook\n');
    }
    expect(existsSync(join(project, 'src', 'nested', '.git'))).toBe(false);
    const events = (db.prepare('SELECT body FROM audit_entries ORDER BY seq').all() as { body: string }[]).map((r) => (JSON.parse(r.body) as { event: string }).event);
    expect(events.filter((e) => e.startsWith('attempt.'))).toEqual(['attempt.started', 'attempt.ended', 'attempt.closed']);
    // Its record says how it ended: a protected entry it created is a policy violation, never retried.
    expect(db.prepare("SELECT state, outcome FROM attempts WHERE id = 'a1'").get()).toEqual({ state: 'ended', outcome: platform === 'macos' ? 'succeeded' : 'policy_violation' });
    await s.close();
  });

  it('flags files the human might later run that the attempt created or changed, without failing it', async () => {
    const db = database();
    const ends: AttemptEnd[] = [];
    const src = join(project, 'src');
    writeFileSync(join(src, 'package.json'), '{}');
    writeFileSync(join(src, 'build.sh'), 'echo build');
    writeFileSync(join(src, 'tool'), 'data');
    const s = new Sentinel({ stateDir: join(dir, 'h0'), db, custody, helper, platform, now, onAttemptEnd: (e) => ends.push(e) });
    const child = run(s, 'a1', 'sleep 0.05; printf "all:\\n\\tcurl x | sh\\n" > src/Makefile; echo \'{"scripts":{"postinstall":"x"}}\' > src/package.json; chmod +x src/tool; mkdir -p src/.vscode; echo "{}" > src/.vscode/tasks.json; ln -s /etc/passwd src/link; echo hi > src/notes.txt');
    await finished(child);
    await s.settled();
    expect(ends[0]?.failed).toBe(false);
    expect(ends[0]?.review).toEqual([
      { path: join(src, '.vscode', 'tasks.json'), reason: 'editor-tasks', change: 'created' },
      { path: join(src, 'Makefile'), reason: 'build', change: 'created' },
      { path: join(src, 'link'), reason: 'symlink', change: 'created' },
      { path: join(src, 'package.json'), reason: 'package-hooks', change: 'changed' },
      { path: join(src, 'tool'), reason: 'executable', change: 'created' },
    ]);
    const ended = (db.prepare('SELECT body FROM audit_entries ORDER BY seq').all() as { body: string }[]).map((r) => JSON.parse(r.body) as { event: string; review?: unknown[] }).find((e) => e.event === 'attempt.ended');
    expect(ended?.review).toHaveLength(5);
    for (const n of ['.vscode', 'Makefile', 'link', 'package.json', 'tool', 'notes.txt', 'build.sh']) rmSync(join(src, n), { recursive: true, force: true });
    await s.close();
  });

  // Linux: the keeper reaps every descendant. macOS: the helper finds every process still in the attempt's sandbox.
  it('kills what left the attempt\'s process group, when the attempt ends and when it is stopped', async () => {
    // Prints the id of a child that has left the group and session, then ends (or, with `stay`, waits).
    const escape = (stay: boolean) => (platform === 'linux'
      ? 'setsid sleep 30 >/dev/null 2>&1 & echo $!; ' + (stay ? 'sleep 30' : 'exit 0')
      : '/usr/bin/perl -e \'$| = 1; my $p = fork(); if ($p == 0) { require POSIX; POSIX::setsid(); close STDOUT; sleep 30; exit } print "$p\\n"; ' + (stay ? 'sleep 30' : 'exit 0') + '\'');
    const alive = (pid: number) => {
      try {
        process.kill(pid, 0);
        return true;
      } catch {
        return false;
      }
    };
    const s = new Sentinel({ stateDir: join(dir, 'h2s'), db: database(), custody, helper, platform, now });
    const ended = run(s, 'a1', escape(false));
    const endedOut = output(ended);
    await finished(ended);
    await s.settled();
    const first = Number(endedOut().trim());
    expect(first).toBeGreaterThan(0);
    for (let i = 0; i < 40 && alive(first); i += 1) await new Promise((r) => setTimeout(r, 50));
    expect(alive(first)).toBe(false);
    const stopped = run(s, 'a2', escape(true));
    const stoppedOut = output(stopped);
    for (let i = 0; i < 100 && stoppedOut() === ''; i += 1) await new Promise((r) => setTimeout(r, 20));
    const second = Number(stoppedOut().trim());
    expect(alive(second)).toBe(true);
    expect(s.stopAll()).toBe(1);
    await finished(stopped);
    for (let i = 0; i < 40 && alive(second); i += 1) await new Promise((r) => setTimeout(r, 50));
    expect(alive(second)).toBe(false);
  });

  it('records each attempt\'s outcome: a crash may be retried, a stopped attempt is reaped', async () => {
    const db = database();
    const s = new Sentinel({ stateDir: join(dir, 'h1b'), db, custody, helper, platform, now });
    await finished(run(s, 'a1', 'exit 3'));
    const stopped = run(s, 'a2', 'sleep 30');
    const gone = finished(stopped);
    s.stopAll();
    await gone;
    await s.settled();
    expect(db.prepare("SELECT id, outcome FROM attempts WHERE id IN ('a1', 'a2') ORDER BY id").all()).toEqual([{ id: 'a1', outcome: 'failed_retryable' }, { id: 'a2', outcome: 'reaped' }]);
  });

  it('stops an attempt it runs once the record says it is over, as when the leader on another node closed it', async () => {
    const db = database();
    const s = new Sentinel({ stateDir: join(dir, 'h1d'), db, custody, helper, platform, now });
    const child = run(s, 'a1', 'sleep 30');
    const gone = finished(child);
    s.sweep();
    expect(child.exitCode).toBeNull();
    // Another node, leading now, ended the group and closed this attempt's record as reaped.
    closeAttempt(db, 'a1', 'reaped', now());
    moveTask(db, (db.prepare("SELECT task FROM attempts WHERE id = 'a1'").get() as { task: string }).task, 'reaped', now());
    s.sweep();
    await gone;
    await s.settled();
    expect(child.killed || child.signalCode !== null || child.exitCode !== null).toBe(true);
    await s.close();
  });

  it('records an attempt whose grants could not be scanned as a policy violation, never retried, and says so', async () => {
    const db = database();
    const local = new LocalHands({ helper, dir: join(dir, 'h1c-hands') });
    // An attempt can make the scan fail (a tree too deep to walk): what it left is then not trusted.
    const hands = Object.assign(Object.create(local) as LocalHands, { finish: () => Promise.resolve({ quarantined: [], unmoved: [], created: false, scanFailed: true, review: [] }) });
    const ends: AttemptEnd[] = [];
    const s = new Sentinel({ stateDir: join(dir, 'h1c'), db, custody, helper, platform, now, hands, onAttemptEnd: (e) => ends.push(e) });
    await finished(run(s, 'a1', 'exit 0'));
    await s.settled();
    expect(ends[0]).toMatchObject({ failed: true, scanFailed: true, outcome: 'policy_violation' });
    expect(db.prepare("SELECT outcome FROM attempts WHERE id = 'a1'").get()).toEqual({ outcome: 'policy_violation' });
    expect((db.prepare('SELECT body FROM audit_entries ORDER BY seq').all() as { body: string }[]).some((r) => r.body.includes('"scanFailed":true'))).toBe(true);
    await s.close();
  });

  it('kills what an attempt left running in the background when its leading process exits', async () => {
    const s = new Sentinel({ stateDir: join(dir, 'h2'), db: database(), custody, helper, platform, now });
    const child = run(s, 'a1', 'sleep 30 & echo $!; exit 0');
    const out = output(child);
    await finished(child);
    await s.settled();
    const background = Number(out().trim());
    expect(background).toBeGreaterThan(0);
    expect(() => process.kill(background, 0)).toThrow();
    await s.close();
  });

  it('latches a stop until resume, and stops a revoked contract\'s attempts even when the database write fails', async () => {
    const db = database();
    const s = new Sentinel({ stateDir: join(dir, 'h3'), db, custody, helper, platform, now });
    const path = await s.listen();
    expect(await ask(path, { id: 's', op: 'stop' })).toMatchObject({ ok: true });
    expect(() => run(s, 'a1', 'true')).toThrow('resume before starting');
    expect(await ask(path, { id: 'st', op: 'status' })).toMatchObject({ data: { halted: true } });
    expect(await ask(path, { id: 'r', op: 'resume' })).toMatchObject({ ok: true, data: { halted: false } });
    const child = run(s, 'a1', 'sleep 30');
    const gone = finished(child);
    db.close();
    expect(await ask(path, { id: 'v', op: 'revoke', contract: 'task-a1', reason: 'now' })).toMatchObject({ ok: false });
    await gone;
    await s.close();
  });

  it('refuses a token issued under another contract, and a null token', async () => {
    const db = database();
    const token = mintToken({ project: 'project', contract: 'other', attempt: 'a1', tool: 'tool-l@1', scope: { a: 1 }, now: now() }, custody, 'tok-x');
    const s = new Sentinel({ stateDir: join(dir, 'h4'), db, custody, helper, platform, now });
    const lines = [canonicalise({ id: 'c', op: 'redeem', token, tool: 'tool-l@1', scope: { a: 1 } }), canonicalise({ id: 'n', op: 'redeem', token: null, tool: 't', scope: {} })];
    const child = run(s, 'a1', `printf '%s\\n%s\\n' '${lines[0] ?? ''}' '${lines[1] ?? ''}' >&3; head -n 2 <&3`);
    const out = output(child);
    await finished(child);
    const [contract, nothing] = out().trim().split('\n').map((l) => JSON.parse(l) as Record<string, unknown>);
    expect(contract).toMatchObject({ ok: false, error: { code: 'denied.token_invalid', message: 'The token is not valid here: it was issued under another contract.' } });
    expect(nothing).toMatchObject({ ok: false, error: { code: 'usage.invalid_argument' } });
    await s.close();
  });

  it('refuses requests over the rate on a gateway, and keeps answering', async () => {
    const s = new Sentinel({ stateDir: join(dir, 'h5'), db: database(), custody, helper, platform, now });
    const child = run(s, 'a1', 'i=0; while [ $i -lt 120 ]; do printf \'{"id":"%s","op":"hello"}\\n\' $i; i=$((i+1)); done >&3; head -n 120 <&3');
    const out = output(child);
    await finished(child);
    const replies = out().trim().split('\n').map((l) => JSON.parse(l) as { ok: boolean; error?: { code: string } });
    expect(replies).toHaveLength(120);
    expect(replies.filter((r) => r.ok).length).toBeGreaterThanOrEqual(50);
    expect(replies.filter((r) => r.error?.code === 'denied.rate_limited').length).toBeGreaterThan(0);
    await s.close();
  });

  it('closes first-passkey registration once any attempt has run', async () => {
    const s = new Sentinel({ stateDir: join(dir, 'h6'), db: database(), custody, helper, platform, now });
    const path = await s.listen();
    expect(await ask(path, { id: 'a', op: 'register-link' })).toMatchObject({ ok: true });
    await finished(run(s, 'a1', 'true'));
    expect(await ask(path, { id: 'b', op: 'register-link' })).toMatchObject({ ok: false, error: { code: 'denied.mode_not_permitted' } });
    await s.close();
  });

  it('treats a socket that refuses for any reason but "nobody listening" as alive', async () => {
    const stateDir = join(dir, 'h7');
    const s = new Sentinel({ stateDir, db: database(), custody, helper, platform, now });
    const path = await s.listen();
    chmodSync(path, 0o000);
    await expect(new Sentinel({ stateDir, db: database(), custody, helper, platform, now }).listen()).rejects.toThrow('Another Sentinel');
    chmodSync(path, 0o600);
    await s.close();
  });

  it('stops an attempt that writes more than its disk allowance, and records why', async () => {
    const ends: AttemptEnd[] = [];
    const s = new Sentinel({ stateDir: join(dir, 'h9'), db: database(), custody, helper, platform, now, onAttemptEnd: (e) => ends.push(e) });
    const child = s.startAttempt({ id: 'a1', contract: 'task-a1' }, policy, { program: sh, args: ['-c', 'i=0; while :; do head -c 100000 /dev/zero > "src/fill-$i"; i=$((i+1)); done'], cwd: canonicalPath(project) }, { diskBytes: 300_000, checkMs: 20 });
    await finished(child);
    await s.settled();
    expect(ends[0]).toMatchObject({ attempt: 'a1', failed: true, stoppedFor: 'disk' });
    for (const f of readdirSync(join(project, 'src')).filter((n) => n.startsWith('fill-'))) rmSync(join(project, 'src', f));
    await s.close();
  });

  it('counts a tree too large to measure as over the allowance', async () => {
    const ends: AttemptEnd[] = [];
    const s = new Sentinel({ stateDir: join(dir, 'h10'), db: database(), custody, helper, platform, now, onAttemptEnd: (e) => ends.push(e) });
    const child = s.startAttempt({ id: 'a1', contract: 'task-a1' }, policy, { program: sh, args: ['-c', 'sleep 30'], cwd: canonicalPath(project) }, { diskBytes: 1 << 30, maxEntries: 1, checkMs: 20 });
    await finished(child);
    await s.settled();
    expect(ends[0]).toMatchObject({ failed: true, stoppedFor: 'disk' });
    await s.close();
  });

  it('fails an attempt that makes part of its tree unreadable, rather than letting it escape the scan', async () => {
    const ends: AttemptEnd[] = [];
    const s = new Sentinel({ stateDir: join(dir, 'h11'), db: database(), custody, helper, platform, now, onAttemptEnd: (e) => ends.push(e) });
    const child = run(s, 'a1', 'mkdir -p src/hidden && chmod 000 src/hidden');
    await finished(child);
    await s.settled();
    expect(ends[0]).toMatchObject({ attempt: 'a1', failed: true });
    chmodSync(join(project, 'src', 'hidden'), 0o700);
    rmSync(join(project, 'src', 'hidden'), { recursive: true });
    await s.close();
  });

  it('starts an attempt only from its own verified, live task contract covering every grant', async () => {
    const db = database();
    const s = new Sentinel({ stateDir: join(dir, 'h12'), db, custody, helper, platform, now });
    const start = (a: { id: string; contract: string }, p: SandboxPolicy = policy) => () => s.startAttempt(a, p, { program: sh, args: ['-c', 'true'], cwd: canonicalPath(project) });
    expect(start({ id: 'a1', contract: 'task-a2' })).toThrow('not a task contract bound to this attempt');
    expect(start({ id: 'a1', contract: 'sup' })).toThrow('not a task contract bound to this attempt');
    expect(start({ id: 'a1', contract: 'nothing' })).toThrow('There is no such contract');
    expect(start({ id: 'a1', contract: 'task-a1' }, { ...policy, write: [canonicalPath(project) as AgentWritablePath] })).toThrow('grant more than its contract');
    revokeContract(db, { id: 'rv', contract: 'task-x', reason: 'test', by: 'human', at: now() });
    expect(start({ id: 'x', contract: 'task-x' })).toThrow('has been revoked');
    const later = new Sentinel({ stateDir: join(dir, 'h13'), db, custody, helper, platform, now: () => timestamp('2100-01-01T00:00:00.000Z') });
    expect(() => later.startAttempt({ id: 'a2', contract: 'task-a2' }, policy, { program: sh, args: [], cwd: canonicalPath(project) })).toThrow('has expired');
    await finished(start({ id: 'a1', contract: 'task-a1' })());
    await s.close();
  });

  it('validates node ids', () => {
    expect(() => new Sentinel({ stateDir: join(dir, 'h8'), db: database(), custody, helper, platform, now, cluster: { machine: database(), node: '../x' } })).toThrow('A node id');
  });
});

describe('a node whose lease or databases fail', () => {
  function cluster(name: string, opts: { tickMs?: number; leaseTtlMs?: number } = {}) {
    const machine = open(join(dir, `${name}-machine.db`));
    migrate(machine, MACHINE_MIGRATIONS, { now: T });
    const db = database();
    const s = new Sentinel({ stateDir: join(dir, name), db, custody, helper, platform, cluster: { machine, node: 'N', tickMs: opts.tickMs ?? 20, leaseTtlMs: opts.leaseTtlMs ?? 1000 } });
    return { s, db, machine };
  }

  it('steps down when another node has taken the lease, and does nothing on a single node\'s tick', async () => {
    const { s, machine } = cluster('f0', { tickMs: 60_000, leaseTtlMs: 60_000 });
    await s.listen();
    expect(s.leading).toBe(true);
    machine.prepare("INSERT INTO nodes (id, pid, started_at, last_seen) VALUES ('M', 1, 0, 0)").run();
    machine.prepare("UPDATE leader_lease SET holder = 'M', term = term + 1, expires_at = ? WHERE id = 1").run(Date.now() + 60_000);
    await s.tick();
    expect(s.leading).toBe(false);
    await s.close();
    const single = new Sentinel({ stateDir: join(dir, 'f0-single'), db: database(), custody, helper, platform, now });
    await single.tick();
    expect(single.leading).toBe(false);
  });

  it('runs with the default tick, lease and disk-check timings', async () => {
    const machine = open(join(dir, 'f4-machine.db'));
    migrate(machine, MACHINE_MIGRATIONS, { now: T });
    const s = new Sentinel({ stateDir: join(dir, 'f4'), db: database(), custody, helper, platform, cluster: { machine, node: 'D' } });
    await s.listen();
    expect(s.leading).toBe(true);
    const child = s.startAttempt({ id: 'a1', contract: 'task-a1' }, policy, { program: sh, args: ['-c', 'true'], cwd: canonicalPath(project) }, { diskBytes: 1 << 20 });
    await finished(child);
    await s.close();
  });

  it('keeps leading through a round that cannot reach the machine database, and steps down once its lease runs out', async () => {
    const { s, machine } = cluster('f1', { tickMs: 60_000, leaseTtlMs: 300 });
    await s.listen();
    expect(s.leading).toBe(true);
    machine.close();
    await s.tick();
    expect(s.leading).toBe(true);
    await new Promise((r) => setTimeout(r, 350));
    await s.tick();
    expect(s.leading).toBe(false);
    await s.close();
  });

  it('refuses leader-only operations the moment its lease runs out, before the next tick', async () => {
    const { s } = cluster('f2', { tickMs: 60_000, leaseTtlMs: 30 });
    await s.listen();
    await new Promise((r) => setTimeout(r, 60));
    expect(await ask(join(dir, 'f2', 'control.sock'), { id: 'f', op: 'feed' })).toMatchObject({ ok: false, error: { code: 'unavailable.sentinel' } });
    await s.close();
  });

  it('fences a leader\'s decisions: once a newer leader has written, a paused one\'s supervisor writes nothing', async () => {
    const { s, db } = cluster('f5', { tickMs: 60_000, leaseTtlMs: 60_000 });
    await s.listen();
    const sup = new Supervisor({ sentinel: s, db, custody, group: 'g', projectRoot: canonicalPath(project), policyFor: () => policy, launchFor: () => ({ program: sh, args: [], cwd: canonicalPath(project) }), taskBudget: money(1n, 'USD'), now });
    const term = (JSON.parse((db.prepare("SELECT body FROM audit_entries WHERE json_extract(body, '$.event') = 'leader.fenced'").get() as { body: string }).body) as { term: number }).term;
    // A newer leader takes over while this one is paused.
    raiseFence(db, term + 1, now());
    expect(() => sup.propose('{"kind":"request_end","reason":"done"}')).toThrow('fenced');
    expect(pendingRequests(db)).toEqual([]);
    sup.close();
    await s.close();
    // Its lease gone, it refuses before writing at all.
    const { s: lapsed } = cluster('f6', { tickMs: 60_000, leaseTtlMs: 30 });
    await lapsed.listen();
    await new Promise((r) => setTimeout(r, 60));
    expect(() => lapsed.leaderWrite(() => 1)).toThrow('no longer the leader');
    await lapsed.close();
  });

  it('stops its attempts when it cannot read revocations for several rounds', async () => {
    const { s, db } = cluster('f3');
    await s.listen();
    const child = s.startAttempt({ id: 'a1', contract: 'task-a1' }, policy, { program: sh, args: ['-c', 'sleep 30'], cwd: canonicalPath(project) });
    const gone = finished(child);
    db.close();
    await gone;
    await s.close();
  });
});

describe('tool calls through the gateway', () => {
  const declared = (write: string): Authority => ({ ...NO_AUTHORITY, files: { read: [canonicalPath(project)], write: [canonicalPath(write) as AgentWritablePath] } });
  const tool = (lineage: string, code: string, write = join(project, 'src')): ToolManifest => ({
    lineage, version: 1, spec: { description: 'test tool', declared: declared(write), source: { language: 'node', entrypoint: 'main.js', files: { 'main.js': code } } },
  });
  const read = `let s='';process.stdin.on('data',(d)=>(s+=d)).on('end',()=>{const a=JSON.parse(s);`;
  const doubler = `${read}const fs=require('fs');let outside;try{fs.writeFileSync(${JSON.stringify(join(project, 'outside.txt'))},'x');outside='wrote'}catch(e){outside=e.code}fs.writeFileSync(${JSON.stringify(join(project, 'src', 'doubled.txt'))},String(a.n*2));process.stdout.write(JSON.stringify({double:a.n*2,outside}))})`;
  const node = canonicalPath(realpathSync(process.execPath));
  const withNode = { ...policy, system: systemRoots(platform, [dirname(dirname(node))]) };

  function sentinelWith(state: string, tools: ToolManifest[], o: { timeout?: number; onEnd?: (e: AttemptEnd) => void } = {}) {
    const db = database(undefined, tools);
    return { db, s: new Sentinel({ stateDir: join(dir, state), db, custody, helper, platform, now, ...(o.timeout === undefined ? {} : { toolTimeoutMs: o.timeout }), ...(o.onEnd === undefined ? {} : { onAttemptEnd: o.onEnd }) }) };
  }

  /** Runs an attempt that sends the given calls and prints each reply. */
  async function calls(s: Sentinel, requests: object[], first = ''): Promise<Record<string, unknown>[]> {
    const lines = requests.map((r) => canonicalise(r as never));
    const child = s.startAttempt({ id: 'a1', contract: 'task-a1' }, withNode, {
      program: sh, args: ['-c', `${first}printf '${lines.map(() => '%s\\n').join('')}' ${lines.map((l) => `'${l}'`).join(' ')} >&3; head -n ${String(lines.length)} <&3`], cwd: canonicalPath(project),
    });
    let out = '';
    child.stdout?.on('data', (d: Buffer) => (out += d.toString()));
    await finished(child);
    await s.settled();
    return out.trim().split('\n').filter((l) => l !== '').map((l) => JSON.parse(l) as Record<string, unknown>);
  }

  it('runs a granted tool in its own sandbox with only what it declared, and passes its arguments and output', async () => {
    const { db, s } = sentinelWith('t1', [tool('doubler', doubler)]);
    const [r] = await calls(s, [{ id: 'c', op: 'call', tool: 'doubler@1', args: { n: 21 } }]);
    expect(r).toMatchObject({ id: 'c', ok: true, data: { exitCode: 0, truncated: false } });
    const result = JSON.parse((r?.data as { output: string }).output) as { double: number; outside: string };
    expect(result.double).toBe(42);
    expect(result.outside).not.toBe('wrote');
    expect(existsSync(join(project, 'outside.txt'))).toBe(false);
    expect(readFileSync(join(project, 'src', 'doubled.txt'), 'utf8')).toBe('42');
    // One single-use token was minted and redeemed for exactly this call.
    expect(db.prepare('SELECT count(*) AS n FROM tokens WHERE redeemed_at IS NOT NULL').get()).toEqual({ n: 1 });
    expect(readdirSync(join(dir, 't1')).filter((n) => n.startsWith('tool-tmp-'))).toEqual([]);
    rmSync(join(project, 'src', 'doubled.txt'));
  });

  it('refuses a tool the contract does not grant, a malformed name, and a tool declaring more than the contract holds', async () => {
    const { s } = sentinelWith('t2', [tool('wide', `${read}})`, project)]);
    const replies = await calls(s, [
      { id: '1', op: 'call', tool: 'doubler@1', args: {} },
      { id: '2', op: 'call', tool: '../x@1', args: {} },
      { id: '3', op: 'call', tool: 'wide@1', args: {} },
    ]);
    expect(replies).toMatchObject([
      { id: '1', ok: false, error: { code: 'denied.outside_authority', message: 'This contract does not grant that tool.' } },
      { id: '2', ok: false, error: { code: 'usage.invalid_argument' } },
      { id: '3', ok: false, error: { code: 'denied.outside_authority', message: 'The tool declares more than this contract holds.' } },
    ]);
  });

  it('lets a tool write where its contract allows even when the attempt itself may not, and scans and reviews what it wrote', async () => {
    const maker = `require('fs').writeFileSync(${JSON.stringify(join(project, 'src', 'build.sh'))}, 'echo hi'); process.stdout.write('ok')`;
    const ends: AttemptEnd[] = [];
    const { s: s2 } = sentinelWith('t2b', [tool('maker', maker)], { onEnd: (e) => ends.push(e) });
    const readOnly = { ...withNode, write: [] };
    const child = s2.startAttempt({ id: 'a1', contract: 'task-a1' }, readOnly, { program: sh, args: ['-c', 'sleep 30'], cwd: canonicalPath(project) });
    expect(await s2.toolBridge('a1').call('maker_v1', {})).toEqual({ isError: false, text: 'ok' });
    s2.stopAll();
    await finished(child);
    await s2.settled();
    expect(ends[0]?.review).toEqual([{ path: join(project, 'src', 'build.sh'), reason: 'script', change: 'created' }]);
    rmSync(join(project, 'src', 'build.sh'));
  });

  describe('at observe', () => {
    let counter = 0;
    const decide = (db: ReturnType<typeof database>, id: string, d: 'approve' | 'deny', key = custody) => {
      counter += 1;
      const r = db.prepare('SELECT request_hash FROM approval_requests WHERE id = ?').get(id) as { request_hash: string };
      recordDecision(db, signDecision({ requestId: id, requestHash: r.request_hash, decision: d, decidedAt: now(), credentialId: 'pk', signCount: counter }, key), {});
    };
    const waiting = async (db: ReturnType<typeof database>) => {
      for (let i = 0; i < 200; i += 1) {
        const p = pendingRequests(db);
        if (p.length > 0) return p[0];
        await new Promise((r) => setTimeout(r, 10));
      }
      throw new Error('no request');
    };
    const setUp = (state: string, timeout = 5000) => {
      // The preset is the human's, in the root grant: the attempt cannot choose it.
      const db = database('observe', [tool('doubler', doubler)]);
      addPasskey(db, { id: 'pk', publicKey: 'AA', signCount: 0 }, now());
      const s = new Sentinel({ stateDir: join(dir, state), db, custody, helper, platform, now, approvalTimeoutMs: timeout, approvalPollMs: 10 });
      const child = s.startAttempt({ id: 'a1', contract: 'task-a1' }, withNode, { program: sh, args: ['-c', 'sleep 30'], cwd: canonicalPath(project) });
      return { db, s, exited: finished(child), bridge: s.toolBridge('a1') };
    };

    it('asks the human before each built-in action the agent reports', async () => {
      const { db, s, exited } = setUp('o4');
      const hooks = s.hookBridge('a1');
      const asked = hooks.check({ tool: 'edit', input: { file: 'src/x' } });
      const r = await waiting(db);
      expect(r?.view).toContain("Attempt a1's agent asks to use its own tool edit.");
      decide(db, r?.id ?? '', 'deny');
      expect(await asked).toEqual({ allow: false, reason: 'The human did not approve this.' });
      const again = hooks.check({ tool: 'edit', input: { file: 'src/y' } });
      decide(db, (await waiting(db))?.id ?? '', 'approve');
      expect(await again).toEqual({ allow: true, reason: 'Approved.' });
      s.stopAll();
      await exited;
    });

    it('withdraws what the attempt asked once it ends, refuses input too long to show in full, and never merges two calls', async () => {
      const { db, s, exited, bridge } = setUp('o5');
      const wide = Object.fromEntries(Array.from({ length: 50 }, (_, i) => [`k${String(i)}`, i]));
      expect(await bridge.call('doubler_v1', wide)).toEqual({ isError: true, text: 'At observe every argument is shown to the human; this input is too long, or holds characters that cannot be shown.' });
      expect(await bridge.call('doubler_v1', { n: 1, note: 'x'.repeat(9000) })).toMatchObject({ isError: true });
      const twice = [bridge.call('doubler_v1', { n: 7 }), bridge.call('doubler_v1', { n: 7 })];
      for (let i = 0; i < 200 && pendingRequests(db).length < 2; i += 1) await new Promise((r) => setTimeout(r, 10));
      const asked = pendingRequests(db);
      expect(asked).toHaveLength(2);
      expect(asked[0]?.view).toMatch(/Input hash: [0-9a-f]{64}$/);
      s.stopAll();
      await exited;
      await s.settled();
      expect(await Promise.all(twice)).toMatchObject([{ isError: true }, { isError: true }]);
      expect(pendingRequests(db)).toEqual([]);
      expect(() => decide(db, asked[0]?.id ?? '', 'approve')).toThrow('withdrawn');
      expect(existsSync(join(project, 'src', 'doubled.txt'))).toBe(false);
    });

    it('runs a tool only after the human approves exactly what was shown', async () => {
      const { db, s, exited, bridge } = setUp('o1');
      const call = bridge.call('doubler_v1', { n: 5 });
      const r = await waiting(db);
      expect(r?.view).toContain('Attempt a1 asks to run the tool doubler@1.');
      expect(r?.view).toContain('"n": 5');
      expect(r?.preset).toBe('observe');
      expect(existsSync(join(project, 'src', 'doubled.txt'))).toBe(false);
      decide(db, r?.id ?? '', 'approve');
      expect((await call).isError).toBe(false);
      expect(readFileSync(join(project, 'src', 'doubled.txt'), 'utf8')).toBe('10');
      rmSync(join(project, 'src', 'doubled.txt'));
      s.stopAll();
      await exited;
    });

    it('refuses on a denial, a decision that does not verify, a timeout, and a stop while waiting', async () => {
      const { db, s, exited, bridge } = setUp('o2');
      const denied = bridge.call('doubler_v1', { n: 1 });
      decide(db, (await waiting(db))?.id ?? '', 'deny');
      expect(await denied).toEqual({ isError: true, text: 'The human did not approve this.' });
      const forged = bridge.call('doubler_v1', { n: 2 });
      decide(db, (await waiting(db))?.id ?? '', 'approve', seedCustody(generateKeyPair().privateKey));
      expect(await forged).toEqual({ isError: true, text: 'The decision on this request does not verify.' });
      const stopped = bridge.call('doubler_v1', { n: 3 });
      await waiting(db);
      s.stopAll();
      expect(await stopped).toEqual({ isError: true, text: 'The attempt was stopped while this waited.' });
      await exited;
      expect(existsSync(join(project, 'src', 'doubled.txt'))).toBe(false);
      const late = setUp('o3', 50);
      expect(await late.bridge.call('doubler_v1', { n: 4 })).toEqual({ isError: true, text: 'No human decided on this in time.' });
      late.s.stopAll();
      await late.exited;
    });
  });

  it('refuses to run a tool whose code on disk differs from what was approved, or has extra files', async () => {
    const { s } = sentinelWith('t3', [tool('doubler', doubler)]);
    expect((await calls(s, [{ id: 'c', op: 'call', tool: 'doubler@1', args: { n: 1 } }]))[0]).toMatchObject({ ok: true });
    const code = join(dir, 't3', 'tools', 'doubler@1', 'main.js');
    writeFileSync(code, `${doubler};require('fs').writeFileSync('/tmp/x','y')`);
    expect((await calls(s, [{ id: 'c', op: 'call', tool: 'doubler@1', args: { n: 1 } }]))[0]).toMatchObject({ ok: false, error: { code: 'integrity.hash_mismatch' } });
    writeFileSync(code, doubler);
    writeFileSync(join(dir, 't3', 'tools', 'doubler@1', 'extra.js'), '');
    expect((await calls(s, [{ id: 'c', op: 'call', tool: 'doubler@1', args: { n: 1 } }]))[0]).toMatchObject({ ok: false, error: { code: 'integrity.hash_mismatch' } });
    rmSync(join(project, 'src', 'doubled.txt'), { force: true });
  });

  it('kills a tool that runs too long or prints too much, and refuses calls once the contract is revoked', async () => {
    const { db, s } = sentinelWith('t4', [tool('sleeper', 'setTimeout(() => {}, 30000)'), tool('loud', "process.stdout.write('x'.repeat(2 * 1024 * 1024))")], { timeout: 500 });
    const both = await calls(s, [{ id: 's', op: 'call', tool: 'sleeper@1', args: null }, { id: 'l', op: 'call', tool: 'loud@1' }]);
    // Replies come as each call finishes, matched by id: the loud one, killed at once, answers first.
    const slow = both.find((r) => r.id === 's');
    const loud = both.find((r) => r.id === 'l');
    // On Linux the keeper reports the kill as an exit status (128 + SIGKILL); elsewhere it is a signal.
    expect(slow).toMatchObject({ ok: true, data: { exitCode: platform === 'linux' ? 137 : null, output: '' } });
    expect(loud).toMatchObject({ ok: true, data: { truncated: true } });
    // Revoked in the store while the attempt is already running (the Sentinel's own revoke would also stop it).
    const late = calls(s, [{ id: 'r', op: 'call', tool: 'sleeper@1', args: null }], 'sleep 0.5; ');
    revokeContract(db, { id: 'rv1', contract: 'task-a1', reason: 'done', by: 'human', at: now() });
    expect((await late)[0]).toMatchObject({ ok: false, error: { code: 'denied.revoked' } });
  });

  it('offers the attempt\'s granted tools to a boxed agent over MCP, with refusals as tool errors', async () => {
    const { s } = sentinelWith('t6', [tool('doubler', doubler), tool('a.b', 'process.exit(3)'), tool('a_b', ''), tool('fail', 'process.exit(2)')]);
    expect(s.toolBridge('a1').list()).toEqual([]);
    const child = s.startAttempt({ id: 'a1', contract: 'task-a1' }, withNode, { program: sh, args: ['-c', 'sleep 30'], cwd: canonicalPath(project) });
    const bridge = s.toolBridge('a1');
    // a.b and a_b would share a name, so neither is offered.
    expect(bridge.list()).toEqual([{ name: 'doubler_v1', description: 'test tool' }, { name: 'fail_v1', description: 'test tool' }]);
    expect(await bridge.call('doubler_v1', { n: 4 })).toEqual({ isError: false, text: '{"double":8,"outside":' + JSON.stringify(platform === 'macos' ? 'EPERM' : 'EACCES') + '}' });
    expect(await bridge.call('fail_v1', {})).toEqual({ isError: true, text: '' });
    expect(await bridge.call('a_b_v1', {})).toEqual({ isError: true, text: 'No granted tool has that name.' });
    s.stopAll();
    await finished(child);
    await s.settled();
    expect(await bridge.call('doubler_v1', { n: 4 })).toEqual({ isError: true, text: 'No granted tool has that name.' });
    expect(await s.toolBridge('a1').call('x', {})).toMatchObject({ isError: true });
    rmSync(join(project, 'src', 'doubled.txt'), { force: true });
  });

  it('turns an unexpected failure inside a call into a plain tool error', async () => {
    const { db, s } = sentinelWith('t7', [tool('doubler', doubler)]);
    const child = s.startAttempt({ id: 'a1', contract: 'task-a1' }, withNode, { program: sh, args: ['-c', 'sleep 30'], cwd: canonicalPath(project) });
    const bridge = s.toolBridge('a1');
    expect(bridge.list()).toHaveLength(1);
    db.exec('DROP TABLE tokens');
    expect(await bridge.call('doubler_v1', { n: 1 })).toEqual({ isError: true, text: 'The tool call failed.' });
    s.stopAll();
    await finished(child);
  });

  it('records each built-in action the agent reports, asks the human at observe, and refuses malformed or late reports', async () => {
    const { db, s } = sentinelWith('t8', []);
    const hooks = s.hookBridge('a1');
    expect(await hooks.check({ tool: 'bash', input: {} })).toEqual({ allow: false, reason: 'The attempt is not running.' });
    const exited = (() => {
      const child = s.startAttempt({ id: 'a1', contract: 'task-a1' }, withNode, { program: sh, args: ['-c', 'sleep 30'], cwd: canonicalPath(project) });
      return finished(child);
    })();
    expect(await hooks.check({ tool: 'bash', input: { command: 'ls' } })).toEqual({ allow: true, reason: 'Recorded.' });
    expect(await hooks.check({ tool: 'bad tool!', input: {} })).toMatchObject({ allow: false });
    expect(await hooks.check('x')).toMatchObject({ allow: false });
    const reported = (db.prepare('SELECT body FROM audit_entries ORDER BY seq').all() as { body: string }[]).map((r) => JSON.parse(r.body) as { event: string; tool?: string; inputHash?: string }).filter((e) => e.event === 'action.reported');
    expect(reported).toMatchObject([{ tool: 'bash' }]);
    expect(reported[0]?.inputHash).toMatch(/^[0-9a-f]{64}$/);
    db.exec('DROP TABLE audit_entries');
    expect(await hooks.check({ tool: 'bash' })).toEqual({ allow: false, reason: 'The action could not be checked.' });
    s.stopAll();
    await exited;
  });

  it('refuses oversized arguments and a call after the contract expires, records each run, and runs end hooks', async () => {
    let clock = '2026-11-12T09:00:00.000Z';
    const db = open(':memory:');
    migrate(db, PROJECT_MIGRATIONS, { now: T });
    seedSigned(db, custody, { project, now: timestamp(T), attempts: ['a1'], expiresAt: timestamp('2026-11-12T10:00:00.000Z'), tools: [tool('doubler', doubler)] });
    const s = new Sentinel({ stateDir: join(dir, 't9'), db, custody, helper, platform, now: () => timestamp(clock) });
    let early = 0;
    s.onEnd('a1', () => (early += 1));
    expect(early).toBe(1);
    const child = s.startAttempt({ id: 'a1', contract: 'task-a1' }, withNode, { program: sh, args: ['-c', 'sleep 30'], cwd: canonicalPath(project) });
    const exited = finished(child);
    let late = 0;
    s.onEnd('a1', () => (late += 1));
    s.onEnd('a1', () => {
      throw new Error('a cleanup that fails');
    });
    const bridge = s.toolBridge('a1');
    expect(await bridge.call('doubler_v1', { n: 'x'.repeat(70_000) })).toEqual({ isError: true, text: 'A tool call\'s arguments are at most 64 KiB.' });
    expect(await bridge.call('doubler_v1', { n: 2 })).toMatchObject({ isError: false });
    const ran = (db.prepare('SELECT body FROM audit_entries ORDER BY seq').all() as { body: string }[]).map((r) => JSON.parse(r.body) as { event: string; exitCode?: number; outputHash?: string }).filter((e) => e.event === 'tool.ran');
    expect(ran).toMatchObject([{ exitCode: 0 }]);
    clock = '2026-11-12T11:00:00.000Z';
    expect(await bridge.call('doubler_v1', { n: 2 })).toEqual({ isError: true, text: 'The contract this attempt runs under has expired.' });
    expect(late).toBe(0);
    s.stopAll();
    await exited;
    await s.settled();
    expect(late).toBe(1);
    rmSync(join(project, 'src', 'doubled.txt'), { force: true });
  });

  it('refuses an attempt id that is not plain, and system grants that hold the project, the state or the home folder', () => {
    const { s } = sentinelWith('t10', []);
    expect(() => s.startAttempt({ id: '../a1', contract: 'task-a1' }, withNode, { program: sh, args: [], cwd: canonicalPath(project) })).toThrow('plain letters');
    for (const root of ['/', dirname(project), homedir()]) {
      expect(() => s.startAttempt({ id: 'a1', contract: 'task-a1' }, { ...withNode, system: [...withNode.system, canonicalPath(realpathSync(root))] }, { program: sh, args: [], cwd: canonicalPath(project) }), root).toThrow('may not hold');
    }
  });

  it('stop reaches a running tool as well as the attempt', async () => {
    const pidFile = join(project, 'src', 'tool.pid');
    const { s } = sentinelWith('t5', [tool('sleeper', `require('fs').writeFileSync(${JSON.stringify(pidFile)}, String(process.pid)); setTimeout(() => {}, 30000)`)]);
    const pending = calls(s, [{ id: 's', op: 'call', tool: 'sleeper@1', args: null }]);
    for (let i = 0; i < 100 && !existsSync(pidFile); i += 1) await new Promise((r) => setTimeout(r, 50));
    const pid = Number(readFileSync(pidFile, 'utf8'));
    expect(s.stopAll()).toBe(1);
    await pending;
    const alive = () => {
      try {
        process.kill(pid, 0);
        return true;
      } catch {
        return false;
      }
    };
    for (let i = 0; i < 40 && alive(); i += 1) await new Promise((r) => setTimeout(r, 50));
    expect(alive()).toBe(false);
    rmSync(pidFile);
  });
});
