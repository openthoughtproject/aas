import { mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { migrate, open } from '../src/database.js';
import { MACHINE_MIGRATIONS, acquireLease, heartbeat, registerProject, registeredProjects, releaseLease } from '../src/machine.js';

const dir = realpathSync(mkdtempSync(join(tmpdir(), 'aas-machine-')));
afterAll(() => {
  rmSync(dir, { recursive: true, force: true });
});

describe('the leader lease', () => {
  it('gives the lease to one node at a time, across connections, and raises the term on every change of leader', () => {
    const path = join(dir, 'machine.db');
    const a = open(path);
    migrate(a, MACHINE_MIGRATIONS, { now: '2026-11-13T09:00:00.000Z' });
    const b = open(path);
    heartbeat(a, 'n1', 1, 0);
    heartbeat(b, 'n2', 2, 0);
    heartbeat(a, 'n1', 1, 500);
    expect(acquireLease(a, 'n1', 1000, 3000)).toEqual({ leader: true, holder: 'n1', term: 1 });
    expect(acquireLease(b, 'n2', 1500, 3000)).toEqual({ leader: false, holder: 'n1', term: 1 });
    expect(acquireLease(a, 'n1', 3000, 3000)).toEqual({ leader: true, holder: 'n1', term: 1 });
    // n1 stops renewing: once its lease expires, n2 takes it with a new term.
    expect(acquireLease(b, 'n2', 5999, 3000)).toEqual({ leader: false, holder: 'n1', term: 1 });
    expect(acquireLease(b, 'n2', 6000, 3000)).toEqual({ leader: true, holder: 'n2', term: 2 });
    expect(acquireLease(a, 'n1', 6100, 3000)).toEqual({ leader: false, holder: 'n2', term: 2 });
    // A clean shutdown releases at once.
    releaseLease(b, 'n2');
    releaseLease(a, 'n1');
    expect(acquireLease(a, 'n1', 6200, 3000)).toEqual({ leader: true, holder: 'n1', term: 3 });
    expect(() => a.prepare("UPDATE leader_lease SET holder = 'n2'").run()).toThrow('new term');
    expect(() => a.prepare('UPDATE leader_lease SET term = 1').run()).toThrow('new term');
    expect(() => a.prepare("INSERT INTO leader_lease (id, holder, term, expires_at) VALUES (2, 'n1', 1, 0)").run()).toThrow();
    expect(() => acquireLease(a, 'unknown-node', 99_999, 3000)).toThrow();
    a.close();
    b.close();
  });
});

describe('the projects the Sentinel serves', () => {
  it('records each project once, by id and by folder, each under its own slot', () => {
    const db = open(':memory:');
    migrate(db, MACHINE_MIGRATIONS, { now: '2026-11-18T09:00:00.000Z' });
    expect(registerProject(db, { id: 'b', root: '/work/b', addedAt: '2026-11-18T09:00:02.000Z' })).toBe(1);
    expect(registerProject(db, { id: 'a', root: '/work/a', addedAt: '2026-11-18T09:00:01.000Z' })).toBe(2);
    expect(registeredProjects(db)).toEqual([{ id: 'b', root: '/work/b', slot: 1, addedAt: '2026-11-18T09:00:02.000Z' }, { id: 'a', root: '/work/a', slot: 2, addedAt: '2026-11-18T09:00:01.000Z' }]);
    expect(() => registerProject(db, { id: 'a', root: '/work/c', addedAt: '2026-11-18T09:00:03.000Z' })).toThrow();
    expect(() => registerProject(db, { id: 'c', root: '/work/a', addedAt: '2026-11-18T09:00:03.000Z' })).toThrow();
    expect(() => registerProject(db, { id: 'd', root: 'relative', addedAt: '2026-11-18T09:00:03.000Z' })).toThrow();
    db.close();
  });
});

describe('the running-attempt record', () => {
  it('keeps the attempts a machine database already had, under the one project there was', () => {
    const db = open(':memory:');
    migrate(db, MACHINE_MIGRATIONS.slice(0, 2), { now: '2026-11-18T09:00:00.000Z' });
    heartbeat(db, 'n1', 1, 0);
    db.prepare("INSERT INTO attempt_processes (attempt, node, pgid, started) VALUES ('a1', 'n1', 111, 's1')").run();
    migrate(db, MACHINE_MIGRATIONS, { now: '2026-11-18T09:00:01.000Z' });
    expect(db.prepare('SELECT project, attempt, node, pgid, started FROM attempt_processes').all()).toEqual([{ project: 'project', attempt: 'a1', node: 'n1', pgid: 111, started: 's1' }]);
    db.close();
  });
});

describe('one passkey for the machine', () => {
  it('shares each project\'s passkeys and revocations with every other project, auditing each copy', async () => {
    const { PROJECT_MIGRATIONS } = await import('../src/migrations/project.js');
    const { addPasskey, passkey, passkeyCount, revokePasskey } = await import('../src/approvals.js');
    const { sharePasskeys } = await import('../src/machine.js');
    const T = '2026-11-26T09:00:00.000Z' as never;
    const machine = open(':memory:');
    migrate(machine, MACHINE_MIGRATIONS, { now: T });
    const project = () => { const db = open(':memory:'); migrate(db, PROJECT_MIGRATIONS, { now: T }); return db; };
    const a = project();
    const b = project();
    const events = (db: ReturnType<typeof open>) => (db.prepare('SELECT body FROM audit_entries ORDER BY seq').all() as { body: string }[]).map((r) => JSON.parse(r.body) as { event: string; credential?: string; from?: string });
    // Registered in a: kept with the machine, then copied into b, with where it came from.
    addPasskey(a, { id: 'touch', publicKey: 'pk-touch', signCount: 0 }, T);
    expect(sharePasskeys(machine, a, 'proj-a', T)).toEqual({ added: [], revoked: [] });
    expect(sharePasskeys(machine, b, 'proj-b', T)).toEqual({ added: ['touch'], revoked: [] });
    expect(passkey(b, 'touch')).toEqual({ id: 'touch', publicKey: 'pk-touch', signCount: 0 });
    expect(events(b).filter((e) => e.event === 'passkey.shared')).toEqual([expect.objectContaining({ credential: 'touch', from: 'proj-a' })]);
    // Copied once, however many rounds pass.
    expect(sharePasskeys(machine, b, 'proj-b', T)).toEqual({ added: [], revoked: [] });
    // A second passkey added in b reaches a; revoking the first in b reaches a too.
    addPasskey(b, { id: 'key', publicKey: 'pk-key', signCount: 5 }, T);
    sharePasskeys(machine, b, 'proj-b', T);
    expect(sharePasskeys(machine, a, 'proj-a', T)).toEqual({ added: ['key'], revoked: [] });
    revokePasskey(b, 'touch', T);
    sharePasskeys(machine, b, 'proj-b', T);
    expect(sharePasskeys(machine, a, 'proj-a', T)).toEqual({ added: [], revoked: ['touch'] });
    expect([passkey(a, 'touch'), passkeyCount(a)]).toEqual([undefined, 1]);
    // A new project gets only the live passkey: one revoked anywhere is never live here, not even for a moment.
    const c = project();
    expect(sharePasskeys(machine, c, 'proj-c', T)).toEqual({ added: ['key'], revoked: [] });
    expect([passkey(c, 'touch'), passkey(c, 'key')?.id]).toEqual([undefined, 'key']);
    // The last passkey that can decide in a project is never revoked from elsewhere.
    const d = project();
    addPasskey(d, { id: 'only', publicKey: 'pk-only', signCount: 0 }, T);
    machine.prepare("INSERT INTO machine_passkey_revocations (credential, revoked_at) VALUES ('only', ?)").run(T);
    expect(sharePasskeys(machine, d, 'proj-d', T)).toEqual({ added: ['key'], revoked: [] });
    expect(passkey(d, 'key')?.id).toBe('key');
    // Once it has another, the revocation applies.
    expect(sharePasskeys(machine, d, 'proj-d', T)).toEqual({ added: [], revoked: ['only'] });
    // The machine's records are final.
    expect(() => machine.prepare('DELETE FROM machine_passkey_revocations').run()).toThrow('final');
    expect(() => machine.prepare("UPDATE machine_passkeys SET public_key = 'x'").run()).toThrow('final');
  });
});
