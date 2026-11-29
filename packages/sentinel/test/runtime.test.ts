import { mkdirSync, mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import type { Json } from '@aas/core';
import { NO_AUTHORITY, canonicalPath, effectiveAuthority, generateKeyPair, money, seedCustody, timestamp, toolHash } from '@aas/core';
import type { SandboxPolicy } from '@aas/sandbox';
import { currentPlatform, devicePaths, systemRoots } from '@aas/sandbox';
import { PROJECT_MIGRATIONS, addPasskey, addRequest, createGroup, createTask, endGroup, groupTasks, liveAttempt, loadContract, migrate, moveGroup, open, openAttempt, pendingRequests, registerTool } from '@aas/store';
import { GATEWAY, GroupRuntime, Leases, Sentinel, Supervisor } from '../src/index.js';
import { seedSigned } from '../../../test/support/contracts.js';

const helper = process.env.AAS_SANDBOX_HELPER ?? join(import.meta.dirname, '../../../target/release/sandbox-helper');
const platform = currentPlatform();
const dir = realpathSync(mkdtempSync(join(tmpdir(), 'aas-rt-')));
const project = join(dir, 'project');
mkdirSync(join(project, 'src'), { recursive: true });
mkdirSync(join(dir, 'tmp'));
const H = 60 * 60_000;
const at = (ms: number) => timestamp(new Date(Date.parse('2026-11-16T09:00:00.000Z') + ms).toISOString());
const custody = seedCustody(generateKeyPair().privateKey);
const sh = canonicalPath(realpathSync('/bin/sh'));
afterAll(() => {
  rmSync(dir, { recursive: true, force: true });
});

function world(name: string, script = 'sleep 30', windDownMs: number | null = 60_000) {
  const db = open(':memory:');
  migrate(db, PROJECT_MIGRATIONS, { now: at(0) });
  seedSigned(db, custody, { project, now: at(0), attempts: [], expiresAt: at(24 * H), goals: [{ id: 'kept', statement: 'Kept up' }] });
  createGroup(db, { id: 's', supervisionContract: 'sup', supervisor: 's1', completion: 'standing', leaseExpiresAt: at(24 * H) }, at(0));
  moveGroup(db, 's', 'active', at(0));
  let clock = 0;
  const now = () => at(clock);
  const sentinel = new Sentinel({ stateDir: join(dir, name), db, custody, helper, platform, now, windDownMs: 60_000 });
  const policyFor = (c: Parameters<ConstructorParameters<typeof Supervisor>[0]['policyFor']>[0]): SandboxPolicy => {
    const a = effectiveAuthority(c);
    return { projectRoot: canonicalPath(project), read: a.files.read, write: a.files.write, system: systemRoots(platform), devices: devicePaths(), tmp: canonicalPath(join(dir, 'tmp')), env: {}, limits: { files: 256, cpuSeconds: 60, fileSizeBytes: 1 << 20, processes: 100_000 }, channels: [GATEWAY] };
  };
  const sup = new Supervisor({
    sentinel, db, custody, group: 's', projectRoot: canonicalPath(project), policyFor, taskBudget: money(1n, 'USD'), now,
    launchFor: () => ({ program: sh, args: ['-c', script], cwd: canonicalPath(project) }), schedule: () => undefined,
  });
  const leases = new Leases({ db, custody, projectRoot: canonicalPath(project), now, leaseMs: 24 * H, scratch: [canonicalPath(join(project, 'src'))] });
  const runtime = new GroupRuntime({ sentinel, db, leases, supervisorOf: (g) => (g === 's' ? sup : undefined), now, ...(windDownMs === null ? {} : { windDownMs }) });
  const state = () => (db.prepare("SELECT state, supervision_contract AS c FROM task_groups WHERE id = 's'").get() as { state: string; c: string });
  return { db, sentinel, sup, leases, runtime, state, set: (ms: number) => (clock = ms) };
}

/** Records a decision on a request as the page would after a passkey proof (the proof itself is the page's business). */
function decide(db: ReturnType<typeof open>, id: string, decision: 'approve' | 'deny', when: string): void {
  const row = db.prepare('SELECT request_hash FROM approval_requests WHERE id = ?').get(id) as { request_hash: string };
  db.prepare('INSERT INTO approvals (request, request_hash, decision, decided_at, credential, sign_count, signature, assertion) VALUES (?, ?, ?, ?, ?, ?, ?, ?)')
    .run(id, row.request_hash, decision, when, 'pk', 1, '{}', '{}');
}

describe('the group runtime', () => {
  it('adds the tools you approved to a group as it renews, and records a renewal the project cannot honour', { timeout: 30_000 }, () => {
    const { db, runtime, state, set } = world('tools');
    addPasskey(db, { id: 'pk', publicKey: 'x', signCount: 0 }, at(0));
    const spec = { description: 'formats', declared: { ...NO_AUTHORITY, files: { read: [canonicalPath(project)], write: [] } }, source: { language: 'node' as const, entrypoint: 'main.js', files: { 'main.js': '1' } } };
    registerTool(db, { lineage: 'fmt', version: 1, spec }, at(0));
    const grant = { lineage: 'fmt', version: 1, contentHash: toolHash(spec) };
    addRequest(db, { id: 'with-tool', projectId: 'project', subject: { group: 's', ask: 'renew', grants: [grant] }, view: 'Renew, and let it use fmt@1?', requestedBy: { human: true }, requestedAt: at(H), preset: 'supervised' });
    decide(db, 'with-tool', 'approve', at(H));
    set(H);
    runtime.tick();
    expect(loadContract(db, state().c, custody.publicKey('contract.award')).contract.grants).toEqual([grant]);
    // A tool whose pinned code is not the project's is refused at renewal; the group keeps its lease.
    const lease = state().c;
    addRequest(db, { id: 'bad-tool', projectId: 'project', subject: { group: 's', ask: 'renew', grants: [{ ...grant, version: 2 }] }, view: 'Renew, and let it use fmt@2?', requestedBy: { human: true }, requestedAt: at(2 * H), preset: 'supervised' });
    decide(db, 'bad-tool', 'approve', at(2 * H));
    set(2 * H);
    runtime.tick();
    expect(state().c).toBe(lease);
    const refused = (db.prepare('SELECT body FROM audit_entries ORDER BY seq').all() as { body: string }[]).map((r) => JSON.parse(r.body) as { event: string; request?: string }).filter((e) => e.event === 'group.renewal_refused');
    expect(refused).toMatchObject([{ event: 'group.renewal_refused', request: 'bad-tool' }]);
  });

  it('renews a lease on the leader\'s tick and keeps a running attempt alive past the old lease', { timeout: 30_000 }, async () => {
    const { sentinel, sup, runtime, state, set, db } = world('renew');
    sup.propose('{"kind":"create_task","id":"w","purpose":"keep it up","criteria":["kept"]}');
    const attempt = (sup.propose('{"kind":"start_attempt","task":"w"}') as { started: string }).started;
    const before = sentinel.contractOf(attempt);
    set(22 * H);
    runtime.tick();
    const lease = state().c;
    expect(lease).not.toBe('sup');
    const after = sentinel.contractOf(attempt) ?? '';
    expect(after).not.toBe(before);
    expect(loadContract(db, after, custody.publicKey('contract.award')).contract.parent).toBe(lease);
    // Past the old lease and the wind-down: the attempt still runs, under the new lease.
    set(26 * H);
    sentinel.sweep();
    expect(sentinel.contractOf(attempt)).toBe(after);
    expect(liveAttempt(db, 'w')).toBe(attempt);
    expect(sentinel.stopAll()).toBe(1);
    await sentinel.settled();
    runtime.close();
    sup.close();
    await sentinel.close();
  });

  it('acts once on the human\'s decisions: a renewal approved, then an end approved, and the work winds down', { timeout: 30_000 }, async () => {
    const { db, sentinel, sup, leases, runtime, state, set } = world('decide');
    addPasskey(db, { id: 'pk', publicKey: 'x', signCount: 0 }, at(0));
    sup.propose('{"kind":"create_task","id":"w","purpose":"keep it up","criteria":["kept"]}');
    const attempt = (sup.propose('{"kind":"start_attempt","task":"w"}') as { started: string }).started;
    // High risk: the lease asks the human, and the group needs you.
    const risky = new Leases({ ...(leases as unknown as { o: ConstructorParameters<typeof Leases>[0] }).o, scratch: [] });
    (runtime as unknown as { o: { leases: Leases } }).o.leases = risky;
    set(23 * H);
    runtime.tick();
    expect(state().state).toBe('needs_you');
    const ask = pendingRequests(db)[0]?.id ?? '';
    decide(db, ask, 'approve', at(23 * H));
    runtime.tick();
    expect(state()).toMatchObject({ state: 'active' });
    expect(state().c).not.toBe('sup');
    expect(sentinel.contractOf(attempt)).not.toBe('task-' + attempt);
    // Handled once: the next round renews nothing more.
    const lease = state().c;
    runtime.tick();
    expect(state().c).toBe(lease);
    // The supervisor asks to end; the human agrees; the work gets its wind-down, then stops.
    sup.propose('{"kind":"request_end","reason":"done for now"}');
    const end = pendingRequests(db).find((r) => (r.subject as { ask?: Json }).ask === 'end')?.id ?? '';
    decide(db, end, 'approve', at(23 * H));
    runtime.tick();
    expect(state().state).toBe('ended');
    expect(liveAttempt(db, 'w')).toBe(attempt);
    set(23 * H + 61_000);
    runtime.tick();
    expect(groupTasks(db, 's')).toEqual([{ id: 'w', state: 'reaped' }]);
    await sentinel.settled();
    for (let i = 0; i < 100 && liveAttempt(db, 'w') !== undefined; i += 1) await new Promise((r) => setTimeout(r, 50));
    expect(liveAttempt(db, 'w')).toBeUndefined();
    // A request for a group that has ended is marked handled and does nothing.
    addRequest(db, { id: 'late', projectId: 'project', subject: { group: 's', ask: 'renew' }, view: 'renew?', requestedBy: { sentinel: true }, requestedAt: at(23 * H), preset: 'supervised' });
    decide(db, 'late', 'approve', at(23 * H));
    runtime.tick();
    expect(db.prepare("SELECT request FROM handled_requests WHERE request = 'late'").get()).toEqual({ request: 'late' });
    runtime.close();
    sup.close();
    await sentinel.close();
  });

  it('closes an attempt that could not start, and never restarts a finished task', { timeout: 30_000 }, async () => {
    const { db, sentinel, sup, runtime } = world('stuck', 'exit 0');
    sup.propose('{"kind":"create_task","id":"w","purpose":"p","criteria":["kept"]}');
    (sentinel as unknown as { halted: boolean }).halted = true;
    expect(() => sup.propose('{"kind":"start_attempt","task":"w"}')).toThrow();
    expect(liveAttempt(db, 'w')).toBeUndefined();
    (sentinel as unknown as { halted: boolean }).halted = false;
    const done = new Promise<void>((resolve) => sentinel.onAttemptEnded(() => resolve()));
    sup.propose('{"kind":"start_attempt","task":"w"}');
    await done;
    await sentinel.settled();
    expect(groupTasks(db, 's')).toEqual([{ id: 'w', state: 'succeeded' }]);
    expect(() => sup.propose('{"kind":"start_attempt","task":"w"}')).toThrow('has finished');
    // The goal has no check: the human judges it, and the runtime records that judgement as the goal's proof.
    const judge = pendingRequests(db).find((r) => (r.subject as { ask?: Json }).ask === 'judge')?.id ?? '';
    expect(db.prepare("SELECT state FROM task_groups WHERE id = 's'").get()).toEqual({ state: 'needs_you' });
    addPasskey(db, { id: 'pk', publicKey: 'x', signCount: 0 }, at(0));
    decide(db, judge, 'approve', at(0));
    runtime.tick();
    expect(db.prepare("SELECT kind, provenance FROM evidence WHERE id LIKE 'judged:kept:%'").get()).toEqual({ kind: 'human_judgement', provenance: 'observed' });
    expect(db.prepare("SELECT passed FROM goal_assessments ORDER BY seq DESC LIMIT 1").get()).toEqual({ passed: 1 });
    // A standing group never succeeds; it is active again.
    expect(db.prepare("SELECT state FROM task_groups WHERE id = 's'").get()).toEqual({ state: 'active' });
    runtime.close();
    sup.close();
    await sentinel.close();
  });

  it('runs on the Sentinel\'s own tick, reaps a reaped group\'s work at once, and closes attempts no node is running', { timeout: 30_000 }, async () => {
    const { db, sentinel, sup, runtime, set } = world('reap', 'sleep 30', null);
    sup.propose('{"kind":"create_task","id":"w","purpose":"p","criteria":["kept"]}');
    sup.propose('{"kind":"start_attempt","task":"w"}');
    // A task whose attempt a dead node left open.
    createTask(db, { id: 'orphan', group: 's', purpose: 'p', criteria: ['kept'], createdBy: 's1' }, at(0));
    const lost = openAttempt(db, 'orphan', undefined, at(0));
    // Renewal moves only what runs here, and only once.
    set(22 * H);
    runtime.tick();
    expect(sup.reawardRunning()).toEqual([]);
    endGroup(db, 's', 'reaped', 'rogue', at(22 * H));
    const ended = new Promise<void>((resolve) => sentinel.onAttemptEnded(() => resolve()));
    await sentinel.listen();
    // The Sentinel's one-second timer runs the runtime on the leader.
    await ended;
    await sentinel.settled();
    expect(groupTasks(db, 's')).toEqual([{ id: 'orphan', state: 'reaped' }, { id: 'w', state: 'reaped' }]);
    expect(db.prepare('SELECT outcome FROM attempts WHERE id = ?').get(lost)).toEqual({ outcome: 'reaped' });
    // A renewal the human approves for a group no supervisor here runs still renews it.
    const other = world('other', 'exit 0');
    const loose = new GroupRuntime({ sentinel: other.sentinel, db: other.db, leases: other.leases, supervisorOf: () => undefined, now: () => at(23 * H) });
    addPasskey(other.db, { id: 'pk', publicKey: 'x', signCount: 0 }, at(0));
    addRequest(other.db, { id: 'rn', projectId: 'project', subject: { group: 's', ask: 'renew' }, view: 'renew?', requestedBy: { sentinel: true }, requestedAt: at(23 * H), preset: 'supervised' });
    decide(other.db, 'rn', 'approve', at(23 * H));
    // And a denied request changes nothing.
    addRequest(other.db, { id: 'no', projectId: 'project', subject: { group: 's', ask: 'end' }, view: 'end?', requestedBy: { sentinel: true }, requestedAt: at(23 * H), preset: 'supervised' });
    decide(other.db, 'no', 'deny', at(23 * H));
    loose.tick();
    expect(other.state()).toMatchObject({ state: 'active' });
    expect(other.state().c).not.toBe('sup');
    loose.close();
    other.runtime.close();
    other.sup.close();
    await other.sentinel.close();
    runtime.close();
    sup.close();
    await sentinel.close();
  });

  it('fails a terminal group still going at its deadline, and never lets it succeed after', async () => {
    const { db, sentinel, sup, runtime, set } = world('deadline');
    const late = new Supervisor({ ...(sup as unknown as { o: ConstructorParameters<typeof Supervisor>[0] }).o, group: 'g' });
    set(24 * H);
    expect(late.assess()).toBe(false);
    runtime.tick();
    expect(db.prepare("SELECT how, reason FROM group_endings WHERE group_id = 'g'").get()).toEqual({ how: 'failed', reason: 'deadline' });
    late.close();
    runtime.close();
    sup.close();
    await sentinel.close();
  });
});
