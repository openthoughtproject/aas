import type { DatabaseSync } from 'node:sqlite';

/**
 * True once any attempt has ever started in this project (from the audit log, which never loses an entry).
 * Registering the first passkey is allowed only before then (founder ruling, decision log §47).
 */
export function attemptsEverStarted(db: DatabaseSync): boolean {
  return db.prepare('SELECT 1 FROM audit_entries WHERE body LIKE ? LIMIT 1').get('%"event":"attempt.started"%') !== undefined;
}
