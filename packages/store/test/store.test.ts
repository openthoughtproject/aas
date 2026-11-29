import { afterEach, describe, expect, it } from 'vitest';
import { chmodSync, existsSync, linkSync, mkdirSync, mkdtempSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { AasFailure, generateKeyPair, mintToken, publicKeyFromSeed, seedCustody, timestamp } from '@aas/core';
import { BUSY_TIMEOUT_MS, checkSchema, migrate, open } from '../src/database.js';
import { PROJECT_MIGRATIONS } from '../src/migrations/project.js';
import { GENESIS, appendEntry, checkpoint, verifyAudit } from '../src/audit.js';
import { ensureKeyDirectory, fileCustody, readKey, writeKey } from '../src/keys.js';
import { issueToken, redeemToken } from '../src/tokens.js';

const dirs: string[] = [];
const dbs: DatabaseSync[] = [];
function tmp(): string {
  const d = mkdtempSync(path.join(tmpdir(), 'aas-store-'));
  dirs.push(d);
  return d;
}
function fresh(): DatabaseSync {
  const db = open(path.join(tmp(), 'state.db'));
  dbs.push(db);
  migrate(db, PROJECT_MIGRATIONS, { now: '2026-10-30T09:00:00.000Z' });
  return db;
}
afterEach(() => {
  for (const db of dbs.splice(0)) if (db.isOpen) db.close();
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

function code(fn: () => unknown): string {
  try {
    fn();
  } catch (e) {
    return e instanceof AasFailure ? e.code : (e as Error).message;
  }
  return 'no failure';
}
const T = '2026-10-30T09:00:00.000Z';
const H = 'a'.repeat(64);
// How many project migrations there are; a test's own come after them.
const N = PROJECT_MIGRATIONS.length;

describe('migrations', () => {
  it('applies once, records the hash, and is idempotent', () => {
    const db = fresh();
    expect(migrate(db, PROJECT_MIGRATIONS, { now: T })).toBeUndefined();
    const rows = db.prepare('SELECT version, name FROM schema_migrations').all();
    expect(rows).toEqual(PROJECT_MIGRATIONS.map((m) => ({ version: m.version, name: m.name })));
    expect(rows).toEqual(PROJECT_MIGRATIONS.map((m) => ({ version: m.version, name: m.name })));
  });

  it('refuses a database newer than this binary, or a changed migration', () => {
    const db = fresh();
    expect(code(() => migrate(db, [], { now: T }))).toBe('conflict.version_mismatch');
    const tampered = [{ ...PROJECT_MIGRATIONS[0], sql: `${PROJECT_MIGRATIONS[0]?.sql ?? ''} ` } as (typeof PROJECT_MIGRATIONS)[0]];
    expect(code(() => migrate(db, tampered, { now: T }))).toBe('integrity.hash_mismatch');
  });

  it('backs up before migrating an existing database, and verifies the backup', () => {
    const db = fresh();
    const backup = path.join(tmp(), 'backup.db');
    const next = [...PROJECT_MIGRATIONS, { version: N + 1, name: 'extra', sql: 'CREATE TABLE extra (x INTEGER) STRICT;' }];
    expect(migrate(db, next, { now: T, backupTo: backup })).toBe(backup);
    expect(existsSync(backup)).toBe(true);
    const again = [...next, { version: N + 2, name: 'more', sql: 'CREATE TABLE more (x INTEGER) STRICT;' }];
    expect(code(() => migrate(db, again, { now: T, backupTo: backup }))).toBe('conflict.version_mismatch');
  });

  it('applies several pending migrations in version order, whatever order they are listed in', () => {
    const db = fresh();
    const later = [{ version: N + 2, name: 'c', sql: 'ALTER TABLE b ADD COLUMN y INTEGER;' }, { version: N + 1, name: 'b', sql: 'CREATE TABLE b (x INTEGER) STRICT;' }];
    migrate(db, [...PROJECT_MIGRATIONS, ...later], { now: T });
    expect(db.prepare('SELECT version FROM schema_migrations ORDER BY version').all()).toEqual(Array.from({ length: N + 2 }, (_, i) => ({ version: i + 1 })));
  });

  it('detects a schema changed outside AAS, such as a dropped trigger', () => {
    const db = fresh();
    expect(() => {
      checkSchema(db, PROJECT_MIGRATIONS);
    }).not.toThrow();
    db.exec('DROP TRIGGER contracts_immutable');
    expect(code(() => checkSchema(db, PROJECT_MIGRATIONS))).toBe('integrity.hash_mismatch');
  });

  it('creates the database readable by its owner only', () => {
    const file = path.join(tmp(), 'state.db');
    const db = open(file);
    dbs.push(db);
    expect(statSync(file).mode & 0o777).toBe(0o600);
    const mem = open(':memory:');
    dbs.push(mem);
    expect(mem.isOpen).toBe(true);
  });

  it('rolls a failed migration back completely', () => {
    const db = fresh();
    const bad = [...PROJECT_MIGRATIONS, { version: N + 1, name: 'bad', sql: 'CREATE TABLE half (x INTEGER) STRICT; THIS IS NOT SQL;' }];
    expect(() => migrate(db, bad, { now: T })).toThrow();
    expect(db.prepare("SELECT name FROM sqlite_master WHERE name = 'half'").get()).toBeUndefined();
    expect(db.prepare('SELECT MAX(version) AS v FROM schema_migrations').get()).toEqual({ v: N });
  });
});

describe('the database refuses what the wall forbids', () => {
  function seed(db: DatabaseSync) {
    db.prepare("INSERT INTO contracts (id, kind, parent, issued_at, expires_at, terms_hash, body) VALUES ('root', 'root', NULL, ?, NULL, ?, '{}')").run(T, H);
    db.prepare("INSERT INTO contracts (id, kind, parent, issued_at, expires_at, terms_hash, body) VALUES ('sup', 'supervision', 'root', ?, '2026-10-30T12:00:00.000Z', ?, '{}')").run(T, H);
    db.prepare("INSERT INTO contracts (id, kind, parent, issued_at, expires_at, terms_hash, body) VALUES ('tc', 'task', 'sup', ?, '2026-10-30T11:00:00.000Z', ?, '{}')").run(T, H);
    db.prepare("INSERT INTO task_groups (id, supervision_contract, supervisor, completion, deadline, state) VALUES ('g', 'sup', 's1', 'terminal', '2026-10-31T00:00:00.000Z', 'active')").run();
    db.prepare("INSERT INTO tasks (id, group_id, purpose, criteria, created_by, state) VALUES ('t', 'g', 'x', '[\"c\"]', 's1', 'active')").run();
    db.prepare("INSERT INTO attempts (id, task, number, state, started_at) VALUES ('a1', 't', 1, 'live', '2026-11-01T00:00:00.000Z')").run();
    db.prepare("INSERT INTO manifest_versions (lineage, version, kind, content_hash, body, registered_at) VALUES ('tool-l', 1, 'tool', ?, '{}', ?)").run(H, T);
  }
  const fails = (db: DatabaseSync, sql: string, ...args: (string | number | null)[]) => code(() => db.prepare(sql).run(...args));

  it('issues a token and redeems it exactly once; an unknown token is refused', () => {
    const db = fresh();
    seed(db);
    const t = mintToken({ project: 'project', contract: 'tc', attempt: 'a1', tool: 'tool-l@1', scope: { a: 1 }, now: timestamp(T) }, seedCustody(generateKeyPair().privateKey), 'tok1');
    issueToken(db, t);
    expect(() => {
      redeemToken(db, 'tok1', timestamp('2026-10-30T09:00:10.000Z'));
    }).not.toThrow();
    expect(code(() => redeemToken(db, 'tok1', timestamp('2026-10-30T09:00:11.000Z')))).toBe('denied.token_replayed');
    expect(code(() => redeemToken(db, 'never', timestamp(T)))).toBe('denied.token_invalid');
    expect(code(() => issueToken(db, t))).not.toBe('no failure');
  });

  it('accepts the well-formed rows', () => {
    const db = fresh();
    expect(() => {
      seed(db);
    }).not.toThrow();
  });

  it('invariant 5: root grants have no parent or expiry, other contracts have both; contracts never change', () => {
    const db = fresh();
    seed(db);
    expect(fails(db, "INSERT INTO contracts (id, kind, parent, issued_at, expires_at, terms_hash, body) VALUES ('r2', 'root', 'root', ?, NULL, ?, '{}')", T, H)).toContain('CHECK');
    expect(fails(db, "INSERT INTO contracts (id, kind, parent, issued_at, expires_at, terms_hash, body) VALUES ('t2', 'task', 'sup', ?, NULL, ?, '{}')", T, H)).toContain('CHECK');
    expect(fails(db, "INSERT INTO contracts (id, kind, parent, issued_at, expires_at, terms_hash, body) VALUES ('t3', 'task', 'sup', ?, ?, ?, '{}')", T, T, H)).toContain('CHECK');
    expect(fails(db, "UPDATE contracts SET body = '{\"x\":1}' WHERE id = 'sup'")).toContain('never change');
    expect(fails(db, "DELETE FROM contracts WHERE id = 'sup'")).toContain('never deleted');
    expect(fails(db, "INSERT INTO contracts (id, kind, parent, issued_at, expires_at, terms_hash, body) VALUES ('t4', 'task', 'missing', ?, '2026-10-30T12:00:00.000Z', ?, '{}')", T, H)).toContain('FOREIGN KEY');
  });

  it('invariant 7: token nonces are unique, and a token is redeemed once and never otherwise changed', () => {
    const db = fresh();
    seed(db);
    expect(fails(db, "INSERT INTO tokens (nonce, contract, attempt, tool, scope_hash, issued_at, expires_at) VALUES ('n0', 'sup', 'a1', 'tool:1', ?, ?, '2026-10-30T09:01:00.000Z')", H, T)).toContain('task contracts');
    const insert = "INSERT INTO tokens (nonce, contract, attempt, tool, scope_hash, issued_at, expires_at) VALUES ('n1', 'tc', 'a1', 'tool:1', ?, ?, '2026-10-30T09:01:00.000Z')";
    db.prepare(insert).run(H, T);
    expect(fails(db, insert, H, T)).toContain('used once');
    db.prepare("UPDATE tokens SET redeemed_at = ? WHERE nonce = 'n1'").run(T);
    expect(fails(db, "UPDATE tokens SET redeemed_at = '2026-10-30T09:00:30.000Z' WHERE nonce = 'n1'")).toContain('redeemed once');
    db.prepare("INSERT INTO tokens (nonce, contract, attempt, tool, scope_hash, issued_at, expires_at) VALUES ('n2', 'tc', 'a1', 'tool:1', ?, ?, '2026-10-30T09:01:00.000Z')").run(H, T);
    expect(fails(db, "UPDATE tokens SET scope_hash = ? WHERE nonce = 'n2'", 'b'.repeat(64))).toContain('redeemed once');
    // Tokens are pruned only well past expiry: n2 expired long ago; a live one is kept.
    db.prepare("INSERT INTO tokens (nonce, contract, attempt, tool, scope_hash, issued_at, expires_at) VALUES ('n3', 'tc', 'a1', 'tool:1', ?, ?, '2099-01-01T00:00:00.000Z')").run(H, T);
    expect(fails(db, "DELETE FROM tokens WHERE nonce = 'n3'")).toContain('kept');
    expect(fails(db, "DELETE FROM tokens WHERE nonce = 'n2'")).toBe('no failure');
  });

  it('refuses INSERT OR REPLACE on every guarded table (it would otherwise delete without firing delete triggers)', () => {
    const db = fresh();
    // These cases test the table's own guards; signed grant lines are tested in tools.test.ts.
    db.exec('DROP TRIGGER grant_lines_signed');
    seed(db);
    db.prepare("INSERT INTO tokens (nonce, contract, attempt, tool, scope_hash, issued_at, expires_at, redeemed_at) VALUES ('n1', 'tc', 'a1', 'tool:1', ?, ?, '2026-10-30T09:01:00.000Z', ?)").run(H, T, T);
    db.prepare("INSERT INTO grant_lines (contract, lineage, version, kind, constraints, content_hash) VALUES ('tc', 'tool-l', 1, 'tool', '[]', 'cccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccc')").run();
    db.prepare("INSERT INTO revocations VALUES ('r1', 'contract', 'sup', ?, 'h', 'x', 0, NULL)").run(T);
    db.prepare("INSERT INTO contract_status_changes (id, contract, status, at, cause) VALUES (1, 'sup', 'suspended', ?, 'r1')").run(T);
    db.prepare("INSERT INTO guardrail_attachments (id, guardrail_lineage, target_lineage, attached_at) VALUES (1, 'gr', 'tool-l', ?)").run(T);
    const attacks: [string, ...(string | number | null)[]][] = [
      ["INSERT OR REPLACE INTO contracts (id, kind, parent, issued_at, expires_at, terms_hash, body) VALUES ('sup', 'supervision', 'root', ?, '2026-10-30T12:00:00.000Z', ?, 'FORGED')", T, H],
      ["INSERT OR REPLACE INTO tokens (nonce, contract, attempt, tool, scope_hash, issued_at, expires_at) VALUES ('n1', 'tc', 'a1', 'tool:1', ?, ?, '2026-10-30T09:01:00.000Z')", H, T],
      ["INSERT OR REPLACE INTO manifest_versions (lineage, version, kind, content_hash, body, registered_at) VALUES ('tool-l', 1, 'tool', ?, 'FORGED', ?)", H, T],
      ["INSERT OR REPLACE INTO grant_lines (contract, lineage, version, kind, constraints, content_hash) VALUES ('tc', 'tool-l', 1, 'tool', 'FORGED', 'cccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccc')"],
      ["INSERT OR REPLACE INTO revocations VALUES ('r1', 'contract', 'sup', ?, 'h', 'FORGED', 0, NULL)", T],
      ["INSERT OR REPLACE INTO contract_status_changes (id, contract, status, at, cause) VALUES (1, 'sup', 'reinstated', ?, 'x')", T],
      ["INSERT OR REPLACE INTO guardrail_attachments (id, guardrail_lineage, target_lineage, attached_at) VALUES (1, 'gr', 'tool-l', 'later')"],
      ["INSERT OR REPLACE INTO attempts (id, task, number, state) VALUES ('a1', 't', 1, 'live')"],
    ];
    for (const [sql, ...args] of attacks) expect(fails(db, sql, ...args)).not.toBe('no failure');
    expect(db.prepare("SELECT body FROM contracts WHERE id = 'sup'").get()).toEqual({ body: '{}' });
    expect(db.prepare("SELECT redeemed_at FROM tokens WHERE nonce = 'n1'").get()).toEqual({ redeemed_at: T });
  });

  it('freezes grant lines, keeps supersession linear, and keeps kinds consistent', () => {
    const db = fresh();
    // These cases test the table's own guards; signed grant lines are tested in tools.test.ts.
    db.exec('DROP TRIGGER grant_lines_signed');
    seed(db);
    db.prepare("INSERT INTO grant_lines (contract, lineage, version, kind, constraints, content_hash) VALUES ('tc', 'tool-l', 1, 'tool', '[]', 'cccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccc')").run();
    expect(fails(db, "UPDATE grant_lines SET constraints = '[1]'")).toContain('never change');
    expect(fails(db, "DELETE FROM grant_lines")).toContain('never change');
    db.prepare("INSERT INTO contracts (id, kind, parent, supersedes, issued_at, expires_at, terms_hash, body) VALUES ('tc2', 'task', 'sup', 'tc', ?, '2026-10-30T11:00:00.000Z', ?, '{}')").run(T, H);
    expect(fails(db, "INSERT INTO contracts (id, kind, parent, supersedes, issued_at, expires_at, terms_hash, body) VALUES ('tc3', 'task', 'sup', 'tc', ?, '2026-10-30T11:00:00.000Z', ?, '{}')", T, H)).toContain('UNIQUE');
    expect(fails(db, "INSERT INTO manifest_versions (lineage, version, kind, content_hash, body, registered_at) VALUES ('tool-l', 2, 'skill', ?, '{}', ?)", H, T)).toContain('one kind');
    expect(fails(db, "INSERT INTO task_groups (id, supervision_contract, supervisor, completion, deadline, state) VALUES ('g2', 'tc', 's1', 'terminal', ?, 'active')", T)).toContain('supervision contract');
  });

  it('invariant 8: one task per agent, one live attempt per task, every task in a group; standing groups never succeed', () => {
    const db = fresh();
    seed(db);
    db.prepare("INSERT INTO agents (id, task) VALUES ('ag1', 't')").run();
    expect(fails(db, "INSERT INTO agents (id, task) VALUES ('ag2', 't')")).toContain('UNIQUE');
    expect(fails(db, "INSERT INTO attempts (id, task, number, state, started_at) VALUES ('a2', 't', 2, 'live', '2026-11-01T00:00:00.000Z')")).toContain('UNIQUE');
    // An attempt ends only with when and how it ended.
    expect(fails(db, "UPDATE attempts SET state = 'ended' WHERE id = 'a1'")).toContain('CHECK');
    db.prepare("UPDATE attempts SET state = 'ended', ended_at = '2026-11-01T01:00:00.000Z', outcome = 'failed_retryable' WHERE id = 'a1'").run();
    expect(fails(db, "UPDATE attempts SET state = 'live' WHERE id = 'a1'")).toContain('live to ended');
    expect(() => db.prepare("INSERT INTO attempts (id, task, number, state, started_at) VALUES ('a2', 't', 2, 'live', '2026-11-01T00:00:00.000Z')").run()).not.toThrow();
    expect(fails(db, "INSERT INTO tasks (id, group_id, purpose, criteria, created_by, state) VALUES ('t2', NULL, 'x', '[\"c\"]', 's1', 'active')")).toContain('NOT NULL');
    expect(fails(db, "INSERT INTO task_groups (id, supervision_contract, supervisor, completion, lease_expires_at, state) VALUES ('s', 'sup', 's1', 'standing', ?, 'succeeded')", T)).toContain('CHECK');
    expect(fails(db, "INSERT INTO task_groups (id, supervision_contract, supervisor, completion, state) VALUES ('s2', 'sup', 's1', 'terminal', 'active')")).toContain('CHECK');
  });

  it('invariant 9: only grantable kinds, and only the manifest\'s own kind, can be granted', () => {
    const db = fresh();
    // These cases test the table's own guards; signed grant lines are tested in tools.test.ts.
    db.exec('DROP TRIGGER grant_lines_signed');
    seed(db);
    db.prepare("INSERT INTO manifest_versions (lineage, version, kind, content_hash, body, registered_at) VALUES ('sup-l', 1, 'supervisor', ?, '{}', ?)").run(H, T);
    expect(fails(db, "INSERT INTO grant_lines (contract, lineage, version, kind, constraints, content_hash) VALUES ('sup', 'sup-l', 1, 'supervisor', '[]', 'cccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccc')")).toContain('CHECK');
    expect(fails(db, "INSERT INTO grant_lines (contract, lineage, version, kind, constraints, content_hash) VALUES ('sup', 'tool-l', 1, 'skill', '[]', 'cccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccc')")).toContain('own kind');
    expect(() => db.prepare("INSERT INTO grant_lines (contract, lineage, version, kind, constraints, content_hash) VALUES ('sup', 'tool-l', 1, 'tool', '[]', 'cccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccc')").run()).not.toThrow();
  });

  it('invariants 11, 15, 16: guardrails only added, logs append-only, fixed manifest kinds', () => {
    const db = fresh();
    seed(db);
    db.prepare("INSERT INTO guardrail_attachments (id, guardrail_lineage, target_lineage, attached_at) VALUES (1, 'gr', 'tool-l', ?)").run(T);
    expect(fails(db, "DELETE FROM guardrail_attachments")).toContain('only ever added');
    expect(fails(db, "UPDATE guardrail_attachments SET attached_at = 'x'")).toContain('only ever added');
    expect(fails(db, "INSERT INTO manifest_versions (lineage, version, kind, content_hash, body, registered_at) VALUES ('lib', 1, 'library', ?, '{}', ?)", H, T)).toContain('CHECK');
    expect(fails(db, "UPDATE manifest_versions SET body = 'x'")).toContain('never change');
    expect(fails(db, "DELETE FROM manifest_versions")).toContain('never deleted');
    db.prepare("INSERT INTO revocations VALUES ('r1', 'contract', 'sup', ?, 'h', 'x', 0, NULL)").run(T);
    expect(fails(db, "INSERT INTO revocations VALUES ('r2', 'contract', 'sup', ?, 'h', 'x', 1, NULL)", T)).toContain('CHECK');
    expect(fails(db, "UPDATE revocations SET reason = 'y'")).toContain('append-only');
    expect(fails(db, "DELETE FROM revocations")).toContain('append-only');
    db.prepare("INSERT INTO contract_status_changes (contract, status, at, cause) VALUES ('sup', 'revoked', ?, 'r1')").run(T);
    expect(fails(db, "UPDATE contract_status_changes SET status = 'reinstated'")).toContain('append-only');
    expect(fails(db, "DELETE FROM contract_status_changes")).toContain('append-only');
  });
});

describe('the audit log', () => {
  const t = (m: number) => timestamp(new Date(Date.UTC(2026, 9, 30, 9, m)).toISOString());

  it('chains entries, signs checkpoints, and verifies from the first entry', () => {
    const db = fresh();
    const key = generateKeyPair();
    expect(code(() => checkpoint(db, seedCustody(key.privateKey), t(0)))).toBe('conflict.version_mismatch');
    const first = appendEntry(db, { event: 'contract.awarded', contract: 'c1' }, t(1));
    expect(first.seq).toBe(1);
    expect(db.prepare('SELECT prev_hash FROM audit_entries WHERE seq = 1').get()).toEqual({ prev_hash: GENESIS });
    appendEntry(db, { event: 'token.issued', fingerprint: 'ab' }, t(2));
    checkpoint(db, seedCustody(key.privateKey), t(3));
    appendEntry(db, { event: 'approval', decision: 'approved' }, t(4));
    expect(checkpoint(db, seedCustody(key.privateKey), t(5)).sequence).toBe(2);
    expect(verifyAudit(db, key.publicKey)).toEqual({ entries: 3, checkpoints: 2 });
  });

  it('catches a cut tail with exported anchors, which the database alone cannot show', () => {
    const db = fresh();
    const key = generateKeyPair();
    appendEntry(db, { a: 1 }, t(1));
    const early = checkpoint(db, seedCustody(key.privateKey), t(2));
    appendEntry(db, { a: 2 }, t(3));
    const late = checkpoint(db, seedCustody(key.privateKey), t(4));
    expect(verifyAudit(db, key.publicKey, [early, late])).toEqual({ entries: 2, checkpoints: 2 });
    db.exec('DROP TRIGGER audit_append_only_d; DROP TRIGGER checkpoints_append_only_d; PRAGMA foreign_keys = OFF;');
    db.prepare('DELETE FROM audit_checkpoints WHERE sequence = 2').run();
    db.prepare('DELETE FROM audit_entries WHERE seq = 2').run();
    expect(verifyAudit(db, key.publicKey)).toEqual({ entries: 1, checkpoints: 1 });
    expect(code(() => verifyAudit(db, key.publicKey, [early, late]))).toBe('integrity.audit_chain_broken');
  });

  it('refuses checkpoints out of order or moving backwards, and non-canonical bodies', () => {
    const db = fresh();
    const key = generateKeyPair();
    appendEntry(db, { a: 1 }, t(1));
    checkpoint(db, seedCustody(key.privateKey), t(2));
    expect(code(() => db.prepare('INSERT INTO audit_checkpoints VALUES (5, 1, ?, 1, ?, ?)').run(H, t(3), '{}'))).toContain('in order');
    db.exec('DROP TRIGGER audit_append_only_u');
    db.prepare("UPDATE audit_entries SET body = '{ \"a\": 1 }' WHERE seq = 1").run();
    expect(code(() => verifyAudit(db, key.publicKey))).toBe('integrity.audit_chain_broken');
  });

  it('refuses out-of-order inserts and any update or delete', () => {
    const db = fresh();
    appendEntry(db, { a: 1 }, t(1));
    expect(code(() => db.prepare('INSERT INTO audit_entries VALUES (5, ?, ?, ?, ?)').run(GENESIS, H, t(2), '{}'))).toContain('in order');
    expect(code(() => db.prepare("UPDATE audit_entries SET body = '{}'").run())).toContain('append-only');
    expect(code(() => db.prepare('DELETE FROM audit_entries').run())).toContain('append-only');
  });

  it('detects an edit made by someone who bypasses the triggers', () => {
    const db = fresh();
    const key = generateKeyPair();
    appendEntry(db, { amount: 1 }, t(1));
    appendEntry(db, { amount: 2 }, t(2));
    checkpoint(db, seedCustody(key.privateKey), t(3));
    db.exec('DROP TRIGGER audit_append_only_u');
    db.prepare('UPDATE audit_entries SET body = ? WHERE seq = 1').run('{"amount":100}');
    expect(code(() => verifyAudit(db, key.publicKey))).toBe('integrity.audit_chain_broken');
  });

  it('detects a rewritten chain whose checkpoint no longer matches, a forged checkpoint, and gaps', () => {
    const key = generateKeyPair();
    const other = generateKeyPair();
    const db = fresh();
    appendEntry(db, { a: 1 }, t(1));
    checkpoint(db, seedCustody(other.privateKey), t(2));
    expect(code(() => verifyAudit(db, key.publicKey))).toBe('integrity.audit_chain_broken');

    const db2 = fresh();
    appendEntry(db2, { a: 1 }, t(1));
    checkpoint(db2, seedCustody(key.privateKey), t(2));
    db2.exec('DROP TRIGGER audit_append_only_u');
    db2.prepare("UPDATE audit_entries SET entry_hash = ? WHERE seq = 1").run('c'.repeat(64));
    expect(code(() => verifyAudit(db2, key.publicKey))).toBe('integrity.audit_chain_broken');

    const db3 = fresh();
    appendEntry(db3, { a: 1 }, t(1));
    appendEntry(db3, { a: 2 }, t(2));
    db3.exec('DROP TRIGGER audit_append_only_u');
    db3.prepare('UPDATE audit_entries SET prev_hash = ? WHERE seq = 2').run(GENESIS);
    expect(code(() => verifyAudit(db3, key.publicKey))).toBe('integrity.audit_chain_broken');

    const db4 = fresh();
    appendEntry(db4, { a: 1 }, t(1));
    appendEntry(db4, { a: 2 }, t(2));
    db4.exec('DROP TRIGGER audit_append_only_d; PRAGMA foreign_keys = OFF;');
    db4.prepare('DELETE FROM audit_entries WHERE seq = 1').run();
    expect(code(() => verifyAudit(db4, key.publicKey))).toBe('integrity.audit_chain_broken');

    const db5 = fresh();
    appendEntry(db5, { a: 1 }, t(1));
    checkpoint(db5, seedCustody(key.privateKey), t(2));
    db5.exec('DROP TRIGGER checkpoints_append_only_u');
    db5.prepare('UPDATE audit_checkpoints SET head_hash = ?').run('d'.repeat(64));
    expect(code(() => verifyAudit(db5, key.publicKey))).toBe('integrity.audit_chain_broken');
  });
});

describe('key files', () => {
  it('writes 0600 keys in a 0700 directory and reads them back', () => {
    const dir = path.join(tmp(), 'keys');
    const seed = generateKeyPair().privateKey;
    writeKey(dir, 'audit', seed);
    expect(readKey(dir, 'audit').equals(seed)).toBe(true);
    const custody = fileCustody(dir, 'audit');
    expect(Buffer.from(custody.publicKey('token')).equals(publicKeyFromSeed(seed))).toBe(true);
    expect(() => {
      ensureKeyDirectory(dir);
    }).not.toThrow();
  });

  it('never overwrites, and refuses bad names, sizes and contents', () => {
    const dir = path.join(tmp(), 'keys');
    const seed = generateKeyPair().privateKey;
    writeKey(dir, 'audit', seed);
    expect(code(() => writeKey(dir, 'audit', seed))).toContain('EEXIST');
    expect(code(() => writeKey(dir, '../escape', seed))).toBe('usage.invalid_argument');
    expect(code(() => writeKey(dir, 'short', Buffer.alloc(16)))).toBe('usage.invalid_argument');
    writeFileSync(path.join(dir, 'garbage.key'), 'not hex', { mode: 0o600 });
    expect(code(() => readKey(dir, 'garbage'))).toBe('integrity.hash_mismatch');
  });

  it('never follows a symlink or accepts a hard-linked key', () => {
    const real = path.join(tmp(), 'keys');
    writeKey(real, 'audit', generateKeyPair().privateKey);
    const elsewhere = path.join(tmp(), 'keys2');
    ensureKeyDirectory(elsewhere);
    symlinkSync(path.join(real, 'audit.key'), path.join(elsewhere, 'audit.key'));
    expect(code(() => readKey(elsewhere, 'audit'))).toBe('integrity.hash_mismatch');
    const linkedDir = path.join(tmp(), 'linked');
    symlinkSync(real, linkedDir);
    expect(code(() => readKey(linkedDir, 'audit'))).toBe('integrity.hash_mismatch');
    const third = path.join(tmp(), 'keys3');
    ensureKeyDirectory(third);
    linkSync(path.join(real, 'audit.key'), path.join(third, 'audit.key'));
    expect(code(() => readKey(third, 'audit'))).toBe('integrity.hash_mismatch');
    expect(code(() => writeKey(elsewhere, 'audit', generateKeyPair().privateKey))).toContain('EEXIST');
  });

  it('refuses keys and directories that others could read', () => {
    const dir = path.join(tmp(), 'keys');
    writeKey(dir, 'audit', generateKeyPair().privateKey);
    chmodSync(path.join(dir, 'audit.key'), 0o644);
    expect(code(() => readKey(dir, 'audit'))).toBe('integrity.hash_mismatch');
    chmodSync(path.join(dir, 'audit.key'), 0o600);
    chmodSync(dir, 0o755);
    expect(code(() => readKey(dir, 'audit'))).toBe('integrity.hash_mismatch');
    const notDir = path.join(tmp(), 'file');
    writeFileSync(notDir, 'x', { mode: 0o600 });
    expect(code(() => ensureKeyDirectory(notDir))).toBe('integrity.hash_mismatch');
    const sub = path.join(tmp(), 'k2');
    mkdirSync(sub, { mode: 0o700 });
    mkdirSync(path.join(sub, 'dir.key'));
    expect(code(() => readKey(sub, 'dir'))).toBe('integrity.hash_mismatch');
  });
});

describe('a database several processes write', () => {
  it('waits for another process\'s lock instead of failing at once, then fails', () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'aas-busy-'));
    try {
      const file = path.join(dir, 'shared.db');
      const [a, b] = [open(file), open(file)];
      expect(a.prepare('PRAGMA busy_timeout').get()).toEqual({ timeout: BUSY_TIMEOUT_MS });
      a.exec('CREATE TABLE t (x INTEGER) STRICT');
      a.exec('BEGIN IMMEDIATE');
      const started = Date.now();
      expect(() => b.exec('BEGIN IMMEDIATE')).toThrow('locked');
      expect(Date.now() - started).toBeGreaterThanOrEqual(BUSY_TIMEOUT_MS - 50);
      a.exec('COMMIT');
      b.exec('BEGIN IMMEDIATE; INSERT INTO t VALUES (1); COMMIT');
      // SQLite's own files beside the database are the owner's alone, as the database is (ASVS V14.2.4).
      for (const side of ['-wal', '-shm']) expect(statSync(`${file}${side}`).mode & 0o777).toBe(0o600);
      a.close();
      b.close();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
