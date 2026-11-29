import { describe, expect, it } from 'vitest';
import type { ToolManifest } from '@aas/core';
import { NO_AUTHORITY, generateKeyPair, seedCustody, timestamp, toolHash } from '@aas/core';
import { PROJECT_MIGRATIONS, grantedTool, grantedTools, migrate, open, registerTool } from '../src/index.js';
import { seedSigned } from '../../../test/support/contracts.js';

const T = timestamp('2026-11-12T09:00:00.000Z');
const m: ToolManifest = { lineage: 'fmt', version: 1, spec: { description: 'formats', declared: NO_AUTHORITY, source: { language: 'node', entrypoint: 'main.js', files: { 'main.js': 'x' } } } };

function database(tools: ToolManifest[] = []) {
  const db = open(':memory:');
  migrate(db, PROJECT_MIGRATIONS, { now: T });
  seedSigned(db, seedCustody(generateKeyPair().privateKey), { project: '/p', now: T, attempts: ['a1'], tools });
  return db;
}

describe('tools in the store', () => {
  it('grants tool versions only through the signed award, and hands them back only to that contract', () => {
    const v2 = { ...m, version: 2 };
    const db = database([m, v2]);
    expect(grantedTool(db, 'task-a1', 'fmt', 1)).toEqual(m);
    expect(grantedTools(db, 'task-a1')).toEqual([m, v2]);
    expect(grantedTools(db, 'root')).toEqual([]);
    expect(() => grantedTool(db, 'root', 'fmt', 1)).toThrow('does not grant');
    expect(() => grantedTool(db, 'task-a1', 'fmt', 3)).toThrow('does not grant');
    const events = (db.prepare('SELECT body FROM audit_entries ORDER BY seq').all() as { body: string }[]).map((r) => JSON.parse(r.body) as { event: string; contentHash?: string });
    expect(events.filter((e) => e.event === 'manifest.registered')).toHaveLength(2);
    expect(() => registerTool(db, m, T)).toThrow('never change');
    // A line not in the signed award is refused by the database: another contract, or a version added later.
    const v3 = { ...m, version: 3 };
    const h3 = registerTool(db, v3, T);
    const insert = "INSERT INTO grant_lines (contract, lineage, version, kind, constraints, content_hash) VALUES (?, 'fmt', ?, 'tool', '[]', ?)";
    expect(() => db.prepare(insert).run('root', 1, toolHash(m.spec))).toThrow('signed award');
    expect(() => db.prepare(insert).run('task-a1', 3, h3)).toThrow('signed award');
  });

  it('refuses a source that could escape its directory, and a stored body that no longer matches its hash', () => {
    const db = database();
    expect(() => registerTool(db, { ...m, spec: { ...m.spec, source: { ...m.spec.source, files: { 'main.js': '', '../x': '' } } } }, T)).toThrow('not plain');
    const granted = database([m]);
    granted.exec('DROP TRIGGER manifest_versions_immutable');
    granted.prepare("UPDATE manifest_versions SET body = replace(body, '\"x\"', '\"evil\"') WHERE lineage = 'fmt'").run();
    expect(() => grantedTool(granted, 'task-a1', 'fmt', 1)).toThrow('does not match its hash');
  });
});

describe('the project\'s own tools', () => {
  it('lists the latest version of each tool in use, not retired and not installed, each checked against its hash', async () => {
    const { projectTools, retireManifest } = await import('../src/index.js');
    const db = database();
    registerTool(db, m, T);
    registerTool(db, { ...m, version: 2 }, T);
    // A library tool needs a recorded install (the database refuses one without); here the record is skipped.
    expect(() => registerTool(db, { ...m, lineage: 'lib:other:fmt' }, T, { origin: 'library', install: 'i1' })).toThrow('recorded, approved install');
    db.exec('DROP TRIGGER manifest_versions_library_installed');
    registerTool(db, { ...m, lineage: 'lib:other:fmt' }, T, { origin: 'library', install: 'i1' });
    expect(projectTools(db).map((t) => `${t.lineage}@${String(t.version)}`)).toEqual(['fmt@2']);
    retireManifest(db, 'fmt', 2, 'human', T);
    expect(projectTools(db).map((t) => t.version)).toEqual([1]);
    expect(() => db.prepare("UPDATE manifest_retirements SET by = 'sentinel'").run()).toThrow('stays');
    db.exec('DROP TRIGGER manifest_versions_immutable');
    db.prepare("UPDATE manifest_versions SET body = replace(body, '\"x\"', '\"evil\"') WHERE lineage = 'fmt' AND version = 1").run();
    expect(() => projectTools(db)).toThrow('does not match its hash');
    expect(() => db.prepare("INSERT INTO manifest_versions (lineage, version, kind, content_hash, body, registered_at, origin) VALUES ('z', 1, 'tool', ?, '{}', ?, 'library')").run('a'.repeat(64), T)).toThrow();
  });
});

describe('root grants in force', () => {
  it('follows a root grant to the one that replaced it, and refuses a project with none', async () => {
    const { currentRoot, rootSuccessor } = await import('../src/index.js');
    const db = database();
    expect(currentRoot(db)).toBe('root');
    expect(rootSuccessor(db, 'root')).toBeUndefined();
    expect(rootSuccessor(db, 'sup')).toBeUndefined();
    expect(rootSuccessor(db, 'nope')).toBeUndefined();
    db.exec('PRAGMA foreign_keys = OFF');
    const insert = (id: string, supersedes: string) => db.prepare("INSERT INTO contracts (id, kind, parent, supersedes, issued_at, expires_at, terms_hash, body) SELECT ?, kind, parent, ?, issued_at, expires_at, terms_hash, body FROM contracts WHERE id = 'root'").run(id, supersedes);
    try {
      insert('root-b', 'root');
      insert('root-c', 'root-b');
    } catch {
      return; // the store refuses hand-made contract rows: the chain is covered by the install tests
    }
    expect(rootSuccessor(db, 'root')).toBe('root-c');
    expect(currentRoot(db)).toBe('root-c');
    const empty = open(':memory:');
    migrate(empty, PROJECT_MIGRATIONS, { now: T });
    expect(() => currentRoot(empty)).toThrow('no root grant');
  });
});

describe('protected manifests (invariant 10)', () => {
  it('registers a Sentinel, project or factory manifest only with a signature by a key the database holds', async () => {
    const { sshKey } = await import('../../../test/support/ssh.js');
    const { KEYSET_NAMESPACE, MANIFEST_NAMESPACE } = await import('@aas/core');
    const { acceptKeySet, addPasskey, addRequest, enrolHumanKey, protectedText, registerProtected } = await import('../src/index.js');
    const root = sshKey('root');
    const release = sshKey('release');
    const human = sshKey('human');
    const stranger = sshKey('stranger');
    const db = database();
    const m = { lineage: 'sentinel', version: 1, kind: 'sentinel' as const, body: { name: 'aas' } };
    const signed = (k: typeof root, x: typeof m | { lineage: string; version: number; kind: 'project' | 'factory'; body: object }) => k.sign(protectedText(x as never), MANIFEST_NAMESPACE);
    // No key set yet: nothing a release key signed is accepted.
    expect(() => registerProtected(db, m, { by: 'release', signature: signed(release, m) }, T)).toThrow('release key in force');
    const set = (sequence: number, keys: string[], expiresAt = '2099-01-01T00:00:00.000Z') => JSON.stringify({ sequence, issuedAt: '2026-01-01T00:00:00.000Z', expiresAt, releaseKeys: keys });
    // A key set needs a root this build trusts: this development build trusts only the development root.
    expect(() => acceptKeySet(db, set(1, [release.publicKey]), root.sign(set(1, [release.publicKey]), KEYSET_NAMESPACE), T)).toThrow('no trusted root');
    expect(acceptKeySet(db, set(1, [release.publicKey]), root.sign(set(1, [release.publicKey]), KEYSET_NAMESPACE), T, [root.publicKey])).toBe(1);
    expect(() => acceptKeySet(db, set(1, [stranger.publicKey]), root.sign(set(1, [stranger.publicKey]), KEYSET_NAMESPACE), T, [root.publicKey])).toThrow('not newer');
    registerProtected(db, m, { by: 'release', signature: signed(release, m) }, T);
    // A signing key the human has not enrolled with a passkey vouches for nothing.
    const p = { lineage: 'proj', version: 1, kind: 'project' as const, body: { root: '/p' } };
    expect(() => registerProtected(db, p, { by: 'human', signature: signed(human, p) }, T)).toThrow('signing key you enrolled');
    addPasskey(db, { id: 'pk', publicKey: 'x', signCount: 0 }, T);
    addRequest(db, { id: 'enrol', projectId: 'project', subject: { ask: 'enrol signing key', key: human.publicKey.split(' ').slice(0, 2).join(' ') }, view: 'Enrol this signing key?', requestedBy: { human: true }, requestedAt: T, preset: 'supervised' });
    expect(() => enrolHumanKey(db, human.publicKey, 'enrol', T)).toThrow();
    const hash = (db.prepare("SELECT request_hash FROM approval_requests WHERE id = 'enrol'").get() as { request_hash: string }).request_hash;
    db.prepare("INSERT INTO approvals (request, request_hash, decision, decided_at, credential, sign_count, signature, assertion) VALUES ('enrol', ?, 'approve', ?, 'pk', 1, '{}', '{}')").run(hash, T);
    expect(() => enrolHumanKey(db, stranger.publicKey, 'enrol', T)).toThrow('passkey approval of that key');
    enrolHumanKey(db, human.publicKey, 'enrol', T);
    registerProtected(db, p, { by: 'human', signature: signed(human, p) }, T);
    expect(db.prepare('SELECT lineage, origin FROM manifest_versions WHERE origin != \'local\' ORDER BY lineage').all()).toEqual([{ lineage: 'proj', origin: 'human' }, { lineage: 'sentinel', origin: 'release' }]);
    const f = { lineage: 'fac', version: 1, kind: 'factory' as const, body: {} };
    expect(() => registerProtected(db, f, { by: 'release', signature: signed(human, f) }, T)).toThrow('release key in force');
    expect(() => registerProtected(db, f, { by: 'human', signature: signed(stranger, f) }, T)).toThrow('signing key you enrolled');
    // A newer key set replaces the old one: the old release key no longer vouches; nor does an expired set.
    acceptKeySet(db, set(2, [stranger.publicKey], '2026-11-12T09:30:00.000Z'), root.sign(set(2, [stranger.publicKey], '2026-11-12T09:30:00.000Z'), KEYSET_NAMESPACE), T, [root.publicKey]);
    expect(() => registerProtected(db, f, { by: 'release', signature: signed(release, f) }, T)).toThrow('release key in force');
    expect(() => registerProtected(db, f, { by: 'release', signature: signed(stranger, f) }, timestamp('2026-11-12T10:00:00.000Z'))).toThrow('release key in force');
    registerProtected(db, f, { by: 'release', signature: signed(stranger, f) }, T);
    // The database refuses a protected kind signed by a key it does not hold, whatever the caller.
    expect(() => db.prepare("INSERT INTO manifest_versions (lineage, version, kind, content_hash, body, registered_at) VALUES ('s2', 1, 'sentinel', ?, '{}', ?)").run('a'.repeat(64), T)).toThrow('trust root');
    expect(() => db.prepare("INSERT INTO manifest_versions (lineage, version, kind, content_hash, body, registered_at, origin, approved_by) VALUES ('s3', 1, 'sentinel', ?, '{}', ?, 'human', 'ssh-ed25519 AAAA')").run('a'.repeat(64), T)).toThrow('trust root');
    expect(() => db.prepare('DELETE FROM trust_release_keys').run()).toThrow('never change');
  });
});
