import { createHash } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import type { Authority, CanonicalPath, Contract, Json, KeyCustody, StatusChange, Timestamp } from '@aas/core';
import { AasFailure, MAX_VIEW, canonicalise, checkSupersession, cleanView, contractStatus } from '@aas/core';
import type { ProjectFile } from '@aas/library';
import { inProject } from '@aas/library';
import { addRequest, audited, currentRoot, loadContract, request, issueContract } from '@aas/store';

/**
 * The root grant (catalogue "Project"; decision log §19, §24, §32): aas.yaml proposes the project's
 * permissions; the live grant is the root contract, issued only when the human approves exactly those
 * permissions with a passkey. Applying a changed aas.yaml supersedes the root grant (and may narrow it:
 * work outside the new one then stops).
 */
type Root = Extract<Contract, { kind: 'root' }>;

function authorityOf(p: ProjectFile, root: CanonicalPath): Authority {
  return inProject({ files: { read: p.permissions.read, write: p.permissions.write }, network: p.permissions.hosts.length === 0 ? { mode: 'off' } : { mode: 'allowlist', hosts: p.permissions.hosts }, commands: [], credentials: [] }, root);
}

function current(db: DatabaseSync): string | null {
  try {
    return currentRoot(db);
  } catch {
    return null;
  }
}

function fingerprintOf(p: ProjectFile, authority: Authority, root: string | null): string {
  return createHash('sha256').update(canonicalise({ project: p.id, preset: p.autonomy, authority: authority as unknown as Json, root })).digest('hex');
}

/** Asks the human to grant the project the permissions aas.yaml proposes; returns the request. */
export function requestGrant(db: DatabaseSync, p: ProjectFile, projectRoot: CanonicalPath, now: () => Timestamp): string {
  const authority = authorityOf(p, projectRoot);
  const root = current(db);
  const fingerprint = fingerprintOf(p, authority, root);
  const id = `grant-${fingerprint.slice(0, 16)}`;
  if (request(db, id) === undefined) {
    const view = [
      `Grant the project ${p.name} these permissions (${p.autonomy})${root === null ? '' : ', replacing its current grant'}?`,
      `Read: ${authority.files.read.join(', ') || 'nothing'}`,
      `Write: ${authority.files.write.join(', ') || 'nothing'}`,
      `Network: ${authority.network.mode === 'allowlist' ? authority.network.hosts.join(', ') : 'none'}`,
    ].join('\n');
    // Shown whole or not at all: a view cut short could hide the write and network lines the passkey would grant.
    if (cleanView(view) !== view || view.length >= MAX_VIEW) throw new AasFailure('usage.invalid_argument', 'aas.yaml asks for more permissions than can be shown for approval: shorten its read, write and hosts lists.', { length: view.length });
    addRequest(db, { id, projectId: p.id, subject: { ask: 'grant root', fingerprint, root }, view, requestedBy: { human: true }, requestedAt: now(), preset: p.autonomy });
  }
  return id;
}

/** Issues each root grant the human approved whose aas.yaml and root grant are still as approved. */
export function completeGrants(db: DatabaseSync, custody: KeyCustody, projectRoot: CanonicalPath, project: () => ProjectFile, now: () => Timestamp): string[] {
  const rows = db.prepare(`SELECT r.id, json_extract(r.body, '$.subject.fingerprint') AS fp FROM approval_requests r JOIN approvals a ON a.request = r.id
    WHERE a.decision = 'approve' AND json_extract(r.body, '$.subject.ask') = 'grant root'
      AND NOT EXISTS (SELECT 1 FROM handled_requests h WHERE h.request = r.id) ORDER BY r.requested_at`).all() as { id: string; fp: string }[];
  const issued: string[] = [];
  for (const r of rows) {
    const at = now();
    const p = project();
    const authority = authorityOf(p, projectRoot);
    const rootId = current(db);
    const handled = (event: Json): void => {
      audited(db, at, event, () => {
        db.prepare('INSERT INTO handled_requests (request, at) VALUES (?, ?)').run(r.id, at);
      });
    };
    // aas.yaml or the root grant changed since you approved: not issued; ask again.
    if (fingerprintOf(p, authority, rootId) !== r.fp) {
      handled({ event: 'grant.stale', request: r.id });
      continue;
    }
    const id = `root-${r.fp.slice(0, 16)}`;
    const key = custody.verifyKeys('contract.award');
    const base = { id, projectId: p.id, purpose: 'The project', issuedAt: at, authority, limits: {}, kind: 'root' as const, awarder: { human: 'human' }, awardee: { sentinel: true as const }, parent: null, expiresAt: null, approval: r.id, preset: p.autonomy };
    audited(db, at, { event: 'grant.issued', root: id, request: r.id }, () => {
      if (rootId === null) issueContract(db, custody, base, {}, at);
      else {
        const previous = loadContract(db, rootId, key) as { contract: Root; terms: Json };
        const next: Root = { ...previous.contract, ...base, purpose: previous.contract.purpose, projectId: previous.contract.projectId, awarder: previous.contract.awarder, supersedes: rootId };
        const changes = (c: string): StatusChange[] => db.prepare('SELECT contract, status, at FROM contract_status_changes WHERE contract = ?').all(c) as StatusChange[];
        checkSupersession(next, previous.contract, undefined, { projectRoot, now: at, statusOf: (c) => contractStatus(previous.contract, changes(c), at), forCause: new Set() });
        issueContract(db, custody, next, previous.terms, at);
        db.prepare("INSERT INTO contract_status_changes (contract, status, at, cause) VALUES (?, 'superseded', ?, 'aas.yaml applied')").run(rootId, at);
      }
      db.prepare('INSERT INTO handled_requests (request, at) VALUES (?, ?)').run(r.id, at);
    });
    issued.push(id);
  }
  return issued;
}
