import { DatabaseSync } from 'node:sqlite';
import { chmodSync, existsSync } from 'node:fs';
import { AasFailure, sha256Hex } from '@aas/core';

/**
 * Opening and migrating an AAS database (docs/specs/migrations.md, ADR 0004). Foreign keys on, recursive
 * triggers on (so a REPLACE's implicit delete fires delete triggers too), untrusted schema off, WAL, strict
 * tables, files readable by the owner only. Forward-only migrations, each in one transaction, each recorded
 * with the hash of its SQL. The live schema is compared with what the migrations produce, so a dropped or
 * altered trigger is caught on open rather than trusted.
 */

export type Migration = { readonly version: number; readonly name: string; readonly sql: string };

/**
 * How long a write waits for another process's lock before failing (Phase 9: several nodes write the machine and
 * project databases). Well inside the leader lease and the service's watchdog, so a busy database delays a round
 * rather than costing a node its leadership.
 */
export const BUSY_TIMEOUT_MS = 1000; // written as a literal in open(): SQL is never built from values

export function open(path: string): DatabaseSync {
  const db = new DatabaseSync(path);
  db.exec('PRAGMA busy_timeout = 1000; PRAGMA foreign_keys = ON; PRAGMA recursive_triggers = ON; PRAGMA trusted_schema = OFF; PRAGMA journal_mode = WAL; PRAGMA synchronous = FULL;');
  if (path !== ':memory:') chmodSync(path, 0o600);
  return db;
}

function applied(db: DatabaseSync): { version: number; sha256: string }[] {
  db.exec('CREATE TABLE IF NOT EXISTS schema_migrations (version INTEGER PRIMARY KEY, name TEXT NOT NULL, sha256 TEXT NOT NULL, applied_at TEXT NOT NULL) STRICT');
  return db.prepare('SELECT version, sha256 FROM schema_migrations ORDER BY version').all() as { version: number; sha256: string }[];
}

/** A fingerprint of every table, index and trigger definition. */
export function schemaFingerprint(db: DatabaseSync): string {
  const rows = db.prepare("SELECT type, name, sql FROM sqlite_master WHERE name NOT LIKE 'sqlite_%' ORDER BY type, name").all() as { type: string; name: string; sql: string | null }[];
  return sha256Hex(Buffer.from(JSON.stringify(rows), 'utf8'));
}

/** What a clean database looks like after these migrations. */
export function expectedFingerprint(migrations: readonly Migration[]): string {
  const db = new DatabaseSync(':memory:');
  try {
    migrate(db, migrations, { now: '1970-01-01T00:00:00.000Z' });
    return schemaFingerprint(db);
  } finally {
    db.close();
  }
}

/** Refuses a database whose schema differs from what the shipped migrations produce. */
export function checkSchema(db: DatabaseSync, migrations: readonly Migration[]): void {
  if (schemaFingerprint(db) !== expectedFingerprint(migrations)) {
    throw new AasFailure('integrity.hash_mismatch', 'The database schema has been changed outside AAS (a table, index or trigger differs).', {});
  }
}

/** Applies pending migrations. Returns the backup path if a backup was taken. */
export function migrate(db: DatabaseSync, migrations: readonly Migration[], options: { backupTo?: string; now: string }): string | undefined {
  const done = applied(db);
  const known = new Map(migrations.map((m) => [m.version, m]));
  for (const row of done) {
    const m = known.get(row.version);
    if (m === undefined) throw new AasFailure('conflict.version_mismatch', 'The database is newer than this version of AAS.', { version: row.version });
    if (sha256Hex(Buffer.from(m.sql, 'utf8')) !== row.sha256) throw new AasFailure('integrity.hash_mismatch', 'A recorded migration differs from the shipped one.', { version: row.version });
  }
  const pending = migrations.filter((m) => !done.some((d) => d.version === m.version)).sort((a, b) => a.version - b.version);
  if (pending.length === 0) return undefined;
  let backup: string | undefined;
  if (done.length > 0 && options.backupTo !== undefined) {
    if (existsSync(options.backupTo)) throw new AasFailure('conflict.version_mismatch', 'A backup already exists at that path.', { path: options.backupTo });
    db.prepare('VACUUM INTO ?').run(options.backupTo);
    chmodSync(options.backupTo, 0o600);
    const check = new DatabaseSync(options.backupTo, { readOnly: true });
    try {
      const result = check.prepare('PRAGMA integrity_check').get() as { integrity_check: string };
      if (result.integrity_check !== 'ok') throw new AasFailure('integrity.hash_mismatch', 'The pre-migration backup failed its integrity check.', {});
    } finally {
      check.close();
    }
    backup = options.backupTo;
  }
  for (const m of pending) {
    db.exec('BEGIN IMMEDIATE');
    try {
      db.exec(m.sql);
      db.prepare('INSERT INTO schema_migrations (version, name, sha256, applied_at) VALUES (?, ?, ?, ?)').run(m.version, m.name, sha256Hex(Buffer.from(m.sql, 'utf8')), options.now);
      db.exec('COMMIT');
    } catch (error) {
      db.exec('ROLLBACK');
      throw error;
    }
  }
  return backup;
}
