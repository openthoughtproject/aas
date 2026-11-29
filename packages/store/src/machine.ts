import type { DatabaseSync } from 'node:sqlite';
import { audited, together } from './tx.js';
import type { Anchor, Timestamp } from '@aas/core';
import type { Migration } from './database.js';

/**
 * The machine database (catalogue "Sentinel": `storage.machine`; decision log §18, §32): the nodes of the
 * Sentinel and the single leader lease. A node holds the lease until it stops renewing it; when the lease
 * expires another node takes it and the term rises, so a node that wakes up after losing it can tell.
 */

export const MACHINE_MIGRATIONS: readonly Migration[] = [
  {
    version: 1,
    name: 'nodes and the leader lease',
    sql: `
CREATE TABLE nodes (
  id TEXT PRIMARY KEY,
  pid INTEGER NOT NULL,
  started_at INTEGER NOT NULL,
  last_seen INTEGER NOT NULL
) STRICT;

CREATE TABLE leader_lease (
  id INTEGER PRIMARY KEY CHECK (id = 1),                                          -- one lease per machine
  holder TEXT NOT NULL REFERENCES nodes(id),
  term INTEGER NOT NULL CHECK (term >= 1),
  expires_at INTEGER NOT NULL
) STRICT;
CREATE TRIGGER lease_term_never_falls BEFORE UPDATE ON leader_lease
  WHEN NEW.term < OLD.term OR (NEW.holder <> OLD.holder AND NEW.term = OLD.term)
  BEGIN SELECT RAISE(ABORT, 'a new leader takes a new term'); END;

-- Each running attempt's process group, so a new leader can stop a dead node's attempts. The start time
-- tells a reused process id from the original.
CREATE TABLE attempt_processes (
  attempt TEXT PRIMARY KEY,
  node TEXT NOT NULL REFERENCES nodes(id),
  pgid INTEGER NOT NULL CHECK (pgid > 1),
  started TEXT NOT NULL
) STRICT;
`,
  },
  {
    version: 2,
    name: 'the projects this Sentinel serves',
    sql: `
-- One Sentinel serves every project on the machine (decision log §24, Chosen). Each project keeps its state in its
-- own .aas folder (§32); this records which folders are projects, by the id in their aas.yaml. A project's sockets
-- live under a short slot number, since a socket path has a small limit (104 bytes on macOS).
CREATE TABLE projects (
  id TEXT PRIMARY KEY CHECK (length(id) BETWEEN 1 AND 64),
  root TEXT NOT NULL UNIQUE CHECK (substr(root, 1, 1) = '/'),
  slot INTEGER NOT NULL UNIQUE CHECK (slot >= 1),
  added_at TEXT NOT NULL
) STRICT;
`,
  },
  {
    version: 3,
    name: 'running attempts kept per project',
    sql: `
-- Attempt ids are chosen per project, so two projects' attempts can share one; the record is kept per project.
CREATE TABLE attempt_processes_by_project (
  project TEXT NOT NULL,
  attempt TEXT NOT NULL,
  node TEXT NOT NULL REFERENCES nodes(id),
  pgid INTEGER NOT NULL CHECK (pgid > 1),
  started TEXT NOT NULL,
  PRIMARY KEY (project, attempt)
) STRICT;
INSERT INTO attempt_processes_by_project (project, attempt, node, pgid, started) SELECT 'project', attempt, node, pgid, started FROM attempt_processes;
DROP TABLE attempt_processes;
ALTER TABLE attempt_processes_by_project RENAME TO attempt_processes;
`,
  },
  {
    version: 4,
    name: 'the machine-level log',
    sql: `
-- Kept outside every project folder (decision log §42 ruling 3): for each project, the newest audit checkpoint the
-- Sentinel signed, and every contract it revoked. A project's .aas restored from an older copy, or replaced, no
-- longer holds them, and the project is not served.
CREATE TABLE project_anchors (
  project TEXT PRIMARY KEY,
  sequence INTEGER NOT NULL CHECK (sequence >= 1),
  head_seq INTEGER NOT NULL CHECK (head_seq >= 1),
  head_hash TEXT NOT NULL,
  at TEXT NOT NULL
) STRICT;
CREATE TABLE project_revocations (
  project TEXT NOT NULL,
  contract TEXT NOT NULL,
  at TEXT NOT NULL,
  PRIMARY KEY (project, contract)
) STRICT;
`,
  },
  {
    version: 5,
    name: 'projects moved and removed',
    sql: `
-- A project's folder can move (its aas.yaml goes with it, and the old folder no longer holds it); every move is kept.
CREATE TABLE project_moves (
  project TEXT NOT NULL,
  from_root TEXT NOT NULL,
  to_root TEXT NOT NULL,
  at TEXT NOT NULL
) STRICT;
-- A removed project is never served again under its id, so an old copy of its folder cannot come back (Phase 8 open 11).
-- Its anchor and revocations stay.
CREATE TABLE project_tombstones (
  project TEXT PRIMARY KEY,
  root TEXT NOT NULL,
  why TEXT NOT NULL CHECK (why IN ('removed', 'started_afresh')),
  at TEXT NOT NULL
) STRICT;
`,
  },
  {
    version: 6,
    name: 'key rotations',
    sql: `
-- Each rotation of the Sentinel's keys, kept with the machine (the keys are the machine's): which key was retired and
-- which took its place. Each project's audit log records it too, if the project was running.
CREATE TABLE key_rotations (
  at TEXT NOT NULL,
  keys TEXT NOT NULL CHECK (json_valid(keys))
) STRICT;
CREATE TRIGGER key_rotations_final_u BEFORE UPDATE ON key_rotations
  BEGIN SELECT RAISE(ABORT, 'a key rotation record is final'); END;
CREATE TRIGGER key_rotations_final_d BEFORE DELETE ON key_rotations
  BEGIN SELECT RAISE(ABORT, 'a key rotation record is final'); END;
`,
  },
  {
    version: 7,
    name: 'machine passkeys',
    sql: `
-- One passkey for the machine (decision log §84): a passkey registered or revoked in any project is kept here, and
-- copied into every project the Sentinel serves. Each project still records the passkeys it trusts and every decision.
CREATE TABLE machine_passkeys (
  id TEXT PRIMARY KEY,
  public_key TEXT NOT NULL,
  registered_at TEXT NOT NULL,
  origin TEXT NOT NULL                                                           -- the project it was registered in
) STRICT;
CREATE TRIGGER machine_passkeys_final_u BEFORE UPDATE ON machine_passkeys
  BEGIN SELECT RAISE(ABORT, 'a machine passkey is final'); END;
CREATE TRIGGER machine_passkeys_final_d BEFORE DELETE ON machine_passkeys
  BEGIN SELECT RAISE(ABORT, 'a machine passkey is final'); END;
CREATE TABLE machine_passkey_revocations (
  credential TEXT PRIMARY KEY,
  revoked_at TEXT NOT NULL
) STRICT;
CREATE TRIGGER machine_passkey_revocations_final_u BEFORE UPDATE ON machine_passkey_revocations
  BEGIN SELECT RAISE(ABORT, 'a passkey revocation is final'); END;
CREATE TRIGGER machine_passkey_revocations_final_d BEFORE DELETE ON machine_passkey_revocations
  BEGIN SELECT RAISE(ABORT, 'a passkey revocation is final'); END;
`,
  },
];

/**
 * Shares passkeys between a project and the machine (decision log §84): the project's passkeys and revocations are
 * kept with the machine, and the machine's are copied into the project, each copy audited in the project's log. A
 * passkey this project revoked is never copied back in; a revocation anywhere reaches every project. Returns what was
 * copied in.
 */
export function sharePasskeys(machine: DatabaseSync, project: DatabaseSync, projectId: string, at: Timestamp): { readonly added: string[]; readonly revoked: string[] } {
  const local = project.prepare('SELECT id, public_key AS key, registered_at AS at FROM passkeys').all() as { id: string; key: string; at: string }[];
  const localRevoked = new Set((project.prepare('SELECT credential FROM passkey_revocations').all() as { credential: string }[]).map((r) => r.credential));
  for (const p of local) machine.prepare('INSERT INTO machine_passkeys (id, public_key, registered_at, origin) VALUES (?, ?, ?, ?) ON CONFLICT(id) DO NOTHING').run(p.id, p.key, p.at, projectId);
  for (const c of localRevoked) machine.prepare('INSERT INTO machine_passkey_revocations (credential, revoked_at) VALUES (?, ?) ON CONFLICT(credential) DO NOTHING').run(c, at);
  const machineRevoked = new Set((machine.prepare('SELECT credential FROM machine_passkey_revocations').all() as { credential: string }[]).map((r) => r.credential));
  const known = new Set(local.map((p) => p.id));
  const added: string[] = [];
  const revoked: string[] = [];
  // All or nothing, revocations first: a passkey revoked on the machine is never live here, not even for a moment.
  together(project, () => {
    const live = (): number => (project.prepare('SELECT COUNT(*) AS n FROM passkeys WHERE id NOT IN (SELECT credential FROM passkey_revocations)').get() as { n: number }).n;
    for (const c of [...machineRevoked].sort()) {
      if (localRevoked.has(c) || !known.has(c)) continue;
      // The last passkey that can decide here is never revoked from elsewhere; this project keeps it until the
      // machine has another (the rule `revokePasskey` keeps within one project).
      if (live() <= 1) continue;
      audited(project, at, { event: 'passkey.revoked', credential: c, from: 'machine' }, () => {
        project.prepare('INSERT INTO passkey_revocations (credential, revoked_at) VALUES (?, ?)').run(c, at);
      });
      revoked.push(c);
    }
    for (const p of machine.prepare('SELECT id, public_key AS key, origin FROM machine_passkeys ORDER BY registered_at, id').all() as { id: string; key: string; origin: string }[]) {
      if (known.has(p.id) || machineRevoked.has(p.id)) continue;
      audited(project, at, { event: 'passkey.shared', credential: p.id, from: p.origin }, () => {
        project.prepare('INSERT INTO passkeys (id, public_key, sign_count, registered_at) VALUES (?, ?, 0, ?)').run(p.id, p.key, at);
      });
      added.push(p.id);
    }
  });
  return { added, revoked };
}

/** The newest audit checkpoint signed for a project, kept outside its folder. */
export function recordAnchor(db: DatabaseSync, project: string, a: Anchor, at: Timestamp): void {
  db.prepare('INSERT INTO project_anchors (project, sequence, head_seq, head_hash, at) VALUES (?, ?, ?, ?, ?) ON CONFLICT(project) DO UPDATE SET sequence = excluded.sequence, head_seq = excluded.head_seq, head_hash = excluded.head_hash, at = excluded.at')
    .run(project, a.sequence, a.headSeq, a.headHash, at);
}

export function projectAnchor(db: DatabaseSync, project: string): Anchor | undefined {
  const r = db.prepare('SELECT sequence, head_seq, head_hash FROM project_anchors WHERE project = ?').get(project) as { sequence: number; head_seq: number; head_hash: string } | undefined;
  return r === undefined ? undefined : { sequence: r.sequence, headSeq: r.head_seq, headHash: r.head_hash };
}

/** A contract revoked in a project, kept outside its folder. */
export function recordRevocation(db: DatabaseSync, project: string, contract: string, at: string): void {
  db.prepare('INSERT INTO project_revocations (project, contract, at) VALUES (?, ?, ?) ON CONFLICT DO NOTHING').run(project, contract, at);
}

export function projectRevocations(db: DatabaseSync, project: string): string[] {
  return (db.prepare('SELECT contract FROM project_revocations WHERE project = ? ORDER BY contract').all(project) as { contract: string }[]).map((r) => r.contract);
}

export type RegisteredProject = { readonly id: string; readonly root: string; readonly slot: number; readonly addedAt: string };

/** Records that the folder `root` is the project `id`, under the next slot; returns the slot. */
export function registerProject(db: DatabaseSync, p: Omit<RegisteredProject, 'slot'>): number {
  const row = db.prepare('INSERT INTO projects (id, root, slot, added_at) VALUES (?, ?, (SELECT COALESCE(MAX(slot), 0) + 1 FROM projects), ?) RETURNING slot').get(p.id, p.root, p.addedAt) as { slot: number };
  return row.slot;
}

/** Records that the project `id` now lives in `root`, its old folder no longer holding it. */
export function moveProject(db: DatabaseSync, id: string, from: string, root: string, at: Timestamp): void {
  db.exec('BEGIN IMMEDIATE');
  try {
    if (Number(db.prepare('UPDATE projects SET root = ? WHERE id = ? AND root = ?').run(root, id, from).changes) !== 1) throw new Error(`The project ${id} is not registered in ${from}.`);
    db.prepare('INSERT INTO project_moves (project, from_root, to_root, at) VALUES (?, ?, ?, ?)').run(id, from, root, at);
    db.exec('COMMIT');
  } catch (e) {
    db.exec('ROLLBACK');
    throw e;
  }
}

/** Stops serving a project for good under its id: it is forgotten, and its tombstone refuses it from then on. */
export function removeProject(db: DatabaseSync, id: string, why: 'removed' | 'started_afresh', at: Timestamp): void {
  db.exec('BEGIN IMMEDIATE');
  try {
    const row = db.prepare('DELETE FROM projects WHERE id = ? RETURNING root').get(id) as { root: string } | undefined;
    if (row === undefined) throw new Error(`The project ${id} is not registered.`);
    db.prepare('INSERT INTO project_tombstones (project, root, why, at) VALUES (?, ?, ?, ?)').run(id, row.root, why, at);
    db.exec('COMMIT');
  } catch (e) {
    db.exec('ROLLBACK');
    throw e;
  }
}

/**
 * Starts the project in `root` afresh: the old identity is tombstoned and the new one registered there, under the
 * old one's slot, in one transaction, so a failure leaves the old project as it was.
 */
export function replaceProject(db: DatabaseSync, old: string, id: string, root: string, at: Timestamp): number {
  db.exec('BEGIN IMMEDIATE');
  try {
    const row = db.prepare('DELETE FROM projects WHERE id = ? AND root = ? RETURNING slot').get(old, root) as { slot: number } | undefined;
    if (row === undefined) throw new Error(`The project ${old} is not registered in ${root}.`);
    db.prepare("INSERT INTO project_tombstones (project, root, why, at) VALUES (?, ?, 'started_afresh', ?)").run(old, root, at);
    db.prepare('INSERT INTO projects (id, root, slot, added_at) VALUES (?, ?, ?, ?)').run(id, root, row.slot, at);
    db.exec('COMMIT');
    return row.slot;
  } catch (e) {
    db.exec('ROLLBACK');
    throw e;
  }
}

/** Why and when a project was removed, if it was. */
export function projectTombstone(db: DatabaseSync, id: string): { readonly root: string; readonly why: string; readonly at: string } | undefined {
  return db.prepare('SELECT root, why, at FROM project_tombstones WHERE project = ?').get(id) as { root: string; why: string; at: string } | undefined;
}

/** The projects this Sentinel serves, in the order they were added. */
export function registeredProjects(db: DatabaseSync): RegisteredProject[] {
  return (db.prepare('SELECT id, root, slot, added_at FROM projects ORDER BY slot').all() as { id: string; root: string; slot: number; added_at: string }[])
    .map((r) => ({ id: r.id, root: r.root, slot: r.slot, addedAt: r.added_at }));
}

export type Lease = { readonly leader: boolean; readonly holder: string; readonly term: number };

/** Records that a node is alive. */
export function heartbeat(db: DatabaseSync, node: string, pid: number, nowMs: number): void {
  db.prepare('INSERT INTO nodes (id, pid, started_at, last_seen) VALUES (?, ?, ?, ?) ON CONFLICT(id) DO UPDATE SET pid = excluded.pid, last_seen = excluded.last_seen')
    .run(node, pid, nowMs, nowMs);
}

/** Takes or renews the lease if it is free, expired or already this node's; reports who holds it. */
export function acquireLease(db: DatabaseSync, node: string, nowMs: number, ttlMs: number): Lease {
  db.exec('BEGIN IMMEDIATE');
  try {
    const row = db.prepare('SELECT holder, term, expires_at FROM leader_lease WHERE id = 1').get() as { holder: string; term: number; expires_at: number } | undefined;
    let lease: Lease;
    if (row === undefined) {
      db.prepare('INSERT INTO leader_lease (id, holder, term, expires_at) VALUES (1, ?, 1, ?)').run(node, nowMs + ttlMs);
      lease = { leader: true, holder: node, term: 1 };
    } else if (row.holder === node || row.expires_at <= nowMs) {
      const term = row.holder === node ? row.term : row.term + 1;
      db.prepare('UPDATE leader_lease SET holder = ?, term = ?, expires_at = ? WHERE id = 1').run(node, term, nowMs + ttlMs);
      lease = { leader: true, holder: node, term };
    } else {
      lease = { leader: false, holder: row.holder, term: row.term };
    }
    db.exec('COMMIT');
    return lease;
  } catch (e) {
    db.exec('ROLLBACK');
    throw e;
  }
}

/** Gives the lease up at once (a clean shutdown), so another node need not wait for it to expire. */
export function releaseLease(db: DatabaseSync, node: string): void {
  db.prepare('UPDATE leader_lease SET expires_at = 0 WHERE id = 1 AND holder = ?').run(node);
}

/**
 * True if the contract or any contract above it has been revoked (read on every node, invariant 6): a
 * child awarded after its parent's revocation is caught too. An unknown contract counts as revoked.
 */
export function isRevoked(db: DatabaseSync, contract: string): boolean {
  const known = db.prepare('SELECT 1 FROM contracts WHERE id = ?').get(contract) !== undefined;
  if (!known) return true;
  // Up the parent chain, and from a replaced root grant on to every root grant that replaced it (§32).
  return db.prepare(`WITH RECURSIVE up(id) AS (SELECT ? UNION SELECT c.parent FROM contracts c JOIN up ON c.id = up.id WHERE c.parent IS NOT NULL
      UNION SELECT n.id FROM contracts n JOIN up ON n.supersedes = up.id JOIN contracts o ON o.id = up.id WHERE o.kind = 'root' AND n.kind = 'root')
    SELECT 1 FROM contract_status_changes s JOIN up ON s.contract = up.id WHERE s.status = 'revoked' LIMIT 1`).get(contract) !== undefined;
}

/** Records an attempt's process group, with its process's start time, under its project. */
export function recordProcess(db: DatabaseSync, project: string, attempt: string, node: string, pgid: number, started: string): void {
  db.prepare('INSERT INTO attempt_processes (project, attempt, node, pgid, started) VALUES (?, ?, ?, ?, ?) ON CONFLICT(project, attempt) DO UPDATE SET node = excluded.node, pgid = excluded.pgid, started = excluded.started').run(project, attempt, node, pgid, started);
}

export function forgetProcess(db: DatabaseSync, project: string, attempt: string): void {
  db.prepare('DELETE FROM attempt_processes WHERE project = ? AND attempt = ?').run(project, attempt);
}

/**
 * Forgets nodes not seen since `seenBefore` (milliseconds) that neither hold the lease nor have a process recorded:
 * each start of a node is a new id, so a node restarted many times would otherwise leave a row for each.
 */
export function pruneNodes(db: DatabaseSync, seenBefore: number): number {
  return Number(db.prepare('DELETE FROM nodes WHERE last_seen < ? AND id NOT IN (SELECT node FROM attempt_processes) AND id NOT IN (SELECT holder FROM leader_lease)').run(seenBefore).changes);
}

/** The process groups recorded by nodes not seen since `seenBefore` (milliseconds), other than `self`, in every project. */
export function orphanedProcesses(db: DatabaseSync, self: string, seenBefore: number): { project: string; attempt: string; node: string; pgid: number; started: string }[] {
  return db.prepare('SELECT p.project, p.attempt, p.node, p.pgid, p.started FROM attempt_processes p JOIN nodes n ON n.id = p.node WHERE p.node <> ? AND n.last_seen < ? ORDER BY p.project, p.attempt').all(self, seenBefore) as { project: string; attempt: string; node: string; pgid: number; started: string }[];
}
