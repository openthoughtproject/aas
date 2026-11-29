import type { DatabaseSync } from 'node:sqlite';
import type { Json, Timestamp } from '@aas/core';
import { appendEntry } from './audit.js';

const leaderTerms = new WeakMap<DatabaseSync, number>();

/**
 * Runs `write` as the leader of `term`: every audited write inside carries the term, and the database
 * refuses it if a newer leader has written since (the fencing term). Synchronous only, so nothing else
 * can write under the term while it runs.
 */
export function asLeader<T>(db: DatabaseSync, term: number, write: () => T): T {
  const before = leaderTerms.get(db);
  leaderTerms.set(db, term);
  try {
    return write();
  } finally {
    if (before === undefined) leaderTerms.delete(db);
    else leaderTerms.set(db, before);
  }
}

/** Raises the fencing term to `term` (never lowers it): the first write of a new leader. */
export function raiseFence(db: DatabaseSync, term: number, at: Timestamp): void {
  asLeader(db, term, () => {
    audited(db, at, { event: 'leader.fenced', term }, () => {
      db.prepare('INSERT INTO leader_fence (id, term) VALUES (1, ?) ON CONFLICT(id) DO UPDATE SET term = max(term, excluded.term)').run(term);
    });
  });
}

/**
 * Several writes together or not at all, each audited write inside joining this one transaction. Used where two
 * changes must never be split, such as revoking a passkey and marking the approval for it handled.
 */
export function together<T>(db: DatabaseSync, write: () => T): T {
  if ((db as { isTransaction?: boolean }).isTransaction === true) return write();
  db.exec('BEGIN IMMEDIATE');
  try {
    const result = write();
    db.exec('COMMIT');
    return result;
  } catch (e) {
    db.exec('ROLLBACK');
    throw e;
  }
}

/**
 * One write and its audit entry, together or not at all (invariant 15: every state change is audited in
 * the same transaction as the change). Nested calls join the transaction already open.
 */
export function audited<T>(db: DatabaseSync, at: Timestamp, body: Json, write: () => T): T {
  const term = leaderTerms.get(db);
  const entry: Json = term === undefined || body === null || typeof body !== 'object' || Array.isArray(body) ? body : { ...body, term };
  if ((db as { isTransaction?: boolean }).isTransaction === true) {
    const result = write();
    appendEntry(db, entry, at);
    return result;
  }
  db.exec('BEGIN IMMEDIATE');
  try {
    const result = write();
    appendEntry(db, entry, at);
    db.exec('COMMIT');
    return result;
  } catch (e) {
    db.exec('ROLLBACK');
    throw e;
  }
}
