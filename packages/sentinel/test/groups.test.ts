import { mkdirSync, mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import type { AgentWritablePath, Authority, Timestamp } from '@aas/core';
import { NO_AUTHORITY, bind, canonicalPath, effectiveAuthority, generateKeyPair, money, seedCustody, signAward, timestamp } from '@aas/core';
import type { SandboxPolicy } from '@aas/sandbox';
import { currentPlatform, devicePaths, systemRoots } from '@aas/sandbox';
import { PROJECT_MIGRATIONS, addPasskey, addRequest, createTask, endGroup, groupTasks, loadContract, migrate, open, saveContract } from '@aas/store';
import type { GroupSpec } from '../src/index.js';
import { GATEWAY, GroupRuntime, Leases, Sentinel, Supervisor, groupPlan, nextRun, parseBudget, startGroup } from '../src/index.js';

const helper = process.env.AAS_SANDBOX_HELPER ?? join(import.meta.dirname, '../../../target/release/sandbox-helper');
const platform = currentPlatform();
const dir = realpathSync(mkdtempSync(join(tmpdir(), 'aas-groups-')));
const project = join(dir, 'project');
mkdirSync(join(project, 'src'), { recursive: true });
mkdirSync(join(dir, 'tmp'));
const custody = seedCustody(generateKeyPair().privateKey);
const H = 60 * 60_000;
const at = (ms: number): Timestamp => timestamp(new Date(Date.parse('2026-11-22T09:00:00.000Z') + ms).toISOString());
afterAll(() => {
  rmSync(dir, { recursive: true, force: true });
});

const spec: GroupSpec = {
  id: 'tidy', purpose: 'Tidy the code', completion: 'terminal', hours: 2, budget: '5.25 USD', goals: [{ id: 'done', statement: 'It is tidy' }],
  tasks: [{ id: 'one', purpose: 'Tidy src', criteria: ['done'] }], agent: { name: 'opencode', model: 'm' },
};

/** A project database with a root grant over the project. */
function withRoot() {
  const db = open(':memory:');
  migrate(db, PROJECT_MIGRATIONS, { now: at(0) });
  const authority: Authority = { ...NO_AUTHORITY, files: { read: [canonicalPath(project)], write: [canonicalPath(join(project, 'src')) as AgentWritablePath] } };
  saveContract(db, bind(signAward({ id: 'root', projectId: 'pr', purpose: 'The project', issuedAt: at(0), authority, limits: {}, kind: 'root', awarder: { human: 'h' }, awardee: { sentinel: true }, parent: null, expiresAt: null, approval: 'ap' }, {}, custody), custody), custody.publicKey('contract.award'), at(0));
  return db;
}

describe('a group started from aas.yaml', () => {
  it('reads a budget to the micro-unit, and nothing else', () => {
    expect(parseBudget('5.25 USD')).toEqual(money(5_250_000n, 'USD'));
    expect(parseBudget('7 EUR')).toEqual(money(7_000_000n, 'EUR'));
    expect(parseBudget('0.000001 GBP')).toEqual(money(1n, 'GBP'));
    for (const bad of ['5 usd', '5.1234567 USD', '-1 USD', '05 USD', '']) expect(() => parseBudget(bad)).toThrow('amount and a currency');
  });

  it('is awarded within the root grant, with its goals, budget and time, and its plan kept fixed beside it', () => {
    const db = withRoot();
    const o = { db, custody, projectRoot: canonicalPath(project), now: () => at(0) };
    const id = startGroup(o, spec, 'req-1');
    expect(id).toBe('tidy-1');
    const row = db.prepare('SELECT supervision_contract AS c, completion, deadline, state FROM task_groups WHERE id = ?').get(id) as { c: string; completion: string; deadline: string; state: string };
    expect(row).toMatchObject({ completion: 'terminal', deadline: at(2 * H), state: 'active' });
    const c = loadContract(db, row.c, custody.publicKey('contract.award')).contract;
    expect(c).toMatchObject({ kind: 'supervision', parent: 'root', goals: spec.goals, limits: { budget: money(5_250_000n, 'USD') }, expiresAt: at(2 * H) });
    expect(effectiveAuthority(c).files.write).toEqual([canonicalPath(join(project, 'src'))]);
    expect(groupPlan(db, id)).toEqual({ purpose: spec.purpose, tasks: spec.tasks, agent: spec.agent });
    expect(groupPlan(db, 'none')).toBeUndefined();
    expect(() => db.prepare("UPDATE group_plans SET plan = '{}'").run()).toThrow('fixed');
    expect(() => db.prepare('DELETE FROM group_plans').run()).toThrow('fixed');
    // While it runs, it cannot start again; once it ends, the next run is its own group.
    expect(() => nextRun(db, 'tidy')).toThrow('already running');
    endGroup(db, 'tidy-1', 'ended', 'stopped_by_human', at(0));
    expect(nextRun(db, 'tidy')).toBe('tidy-2');
    // A group whose name merely starts the same is not a run of it.
    expect(nextRun(db, 'tid')).toBe('tid-1');
    const standing = startGroup(o, { ...spec, completion: 'standing' }, 'req-2');
    expect(db.prepare('SELECT completion, lease_expires_at AS lease FROM task_groups WHERE id = ?').get(standing)).toEqual({ completion: 'standing', lease: at(2 * H) });
  });

  it('checks the group again where it is started, whatever made the request', () => {
    const db = withRoot();
    const o = { db, custody, projectRoot: canonicalPath(project), now: () => at(0) };
    const bad: [Partial<GroupSpec>, string][] = [
      [{ id: 'plan-x' }, 'id is not a plain name'], [{ completion: 'forever' as never }, 'neither terminal nor standing'], [{ hours: 0 }, 'hours are not 1 to 720'],
      [{ agent: { name: 'Bad Name', model: 'm' } }, 'agent is not named plainly'], [{ goals: [] }, 'goals are not'], [{ planned: true }, 'tasks do not match'],
      [{ tasks: [] }, 'tasks do not match'], [{ tasks: [{ id: 'one', purpose: 'p', criteria: ['nope'] }] }, 'traced to its goals'],
    ];
    for (const [change, why] of bad) expect(() => startGroup(o, { ...spec, ...change }, 'req')).toThrow(why);
    expect(startGroup(o, { ...spec, planned: true, tasks: [] }, 'req')).toBe('tidy-1');
  });

  it('starts when you approve it, and a start that cannot happen is recorded, not lost', () => {
    const db = withRoot();
    addPasskey(db, { id: 'pk', publicKey: 'x', signCount: 0 }, at(0));
    const sentinel = new Sentinel({ stateDir: join(dir, 'rt'), db, custody, helper, platform, now: () => at(0) });
    const leases = new Leases({ db, custody, projectRoot: canonicalPath(project), now: () => at(0) });
    const started: string[] = [];
    const ask = (id: string, human = true) => {
      addRequest(db, { id, projectId: 'pr', subject: { ask: 'start', group: 'tidy', spec: spec as never }, view: `Start tidy? (${id})`, requestedBy: human ? { human: true } : { sentinel: true }, requestedAt: at(0), preset: 'supervised' });
      const h = (db.prepare('SELECT request_hash FROM approval_requests WHERE id = ?').get(id) as { request_hash: string }).request_hash;
      db.prepare("INSERT INTO approvals (request, request_hash, decision, decided_at, credential, sign_count, signature, assertion) VALUES (?, ?, 'approve', ?, 'pk', 1, '{}', '{}')").run(id, h, at(0));
    };
    const events = () => (db.prepare('SELECT body FROM audit_entries ORDER BY seq').all() as { body: string }[]).map((r) => JSON.parse(r.body) as { event: string; why?: string });
    // A runtime that was not given the project cannot start groups; it says so.
    const blind = new GroupRuntime({ sentinel, db, leases, supervisorOf: () => undefined, now: () => at(0) });
    ask('s1');
    blind.tick();
    expect(events().filter((e) => e.event === 'group.start_refused').at(-1)?.why).toBe('This Sentinel cannot start groups.');
    blind.close();
    const runtime = new GroupRuntime({ sentinel, db, leases, supervisorOf: () => undefined, now: () => at(0), projectRoot: canonicalPath(project), custody, started: (g) => started.push(g) });
    // A start put in the feed by anything but you is never acted on, even approved.
    ask('s0', false);
    runtime.tick();
    expect(events().filter((e) => e.event === 'group.start_refused').at(-1)?.why).toBe('Only a start you asked for, with aas start, is acted on.');
    expect(started).toEqual([]);
    ask('s2');
    ask('s3');
    runtime.tick();
    expect(started).toEqual(['tidy-1']);
    expect(events().filter((e) => e.event === 'group.start_refused').at(-1)?.why).toContain('already running');
    runtime.close();
  });

  it('closes an attempt whose agent could not be started, and tries again within the cap', async () => {
    const db = withRoot();
    const group = startGroup({ db, custody, projectRoot: canonicalPath(project), now: () => at(0) }, spec, 'req');
    const sentinel = new Sentinel({ stateDir: join(dir, 'begin'), db, custody, helper, platform, now: () => at(0) });
    const policyFor = (c: Parameters<ConstructorParameters<typeof Supervisor>[0]['policyFor']>[0]): SandboxPolicy => {
      const a = effectiveAuthority(c);
      return { projectRoot: canonicalPath(project), read: a.files.read, write: a.files.write, system: systemRoots(platform), devices: devicePaths(), tmp: canonicalPath(join(dir, 'tmp')), env: {}, limits: { files: 256, cpuSeconds: 60, fileSizeBytes: 1 << 20, processes: 100_000 }, channels: [GATEWAY] };
    };
    const later: (() => void)[] = [];
    let begun = 0;
    const sup = new Supervisor({ sentinel, db, custody, group, projectRoot: canonicalPath(project), policyFor, taskBudget: money(1n, 'USD'), now: () => at(0), attemptsPerTask: 2,
      launchFor: () => ({ program: canonicalPath('/usr/bin/false'), args: [], cwd: canonicalPath(project) }),
      begin: () => {
        begun += 1;
        return Promise.reject(new Error('The agent is not set up.'));
      },
      schedule: (_ms, run) => later.push(run) });
    createTask(db, { id: `${group}.one`, group, purpose: 'Tidy', criteria: ['done'], createdBy: 's' }, at(0));
    sup.propose(JSON.stringify({ kind: 'start_attempt', task: `${group}.one` }));
    for (let i = 0; i < 50 && later.length === 0; i += 1) await new Promise((r) => setTimeout(r, 10));
    expect(db.prepare('SELECT state, outcome FROM attempts').all()).toEqual([{ state: 'ended', outcome: 'failed_retryable' }]);
    later.shift()?.();
    for (let i = 0; i < 50 && groupTasks(db, group)[0]?.state !== 'failed'; i += 1) await new Promise((r) => setTimeout(r, 10));
    // The second attempt fails to start too: the cap is two, so the task fails.
    expect(begun).toBe(2);
    expect(groupTasks(db, group)[0]?.state).toBe('failed');
    const events = (db.prepare('SELECT body FROM audit_entries ORDER BY seq').all() as { body: string }[]).map((r) => JSON.parse(r.body) as { event: string; why?: string });
    expect(events.filter((e) => e.event === 'attempt.not_started').map((e) => e.why)).toEqual(['The agent is not set up.', 'The agent is not set up.']);
    sup.close();
  });
});
