import type { DatabaseSync } from 'node:sqlite';
import type { ApprovalRecord, ApprovalRequest, Decision, Json, PasskeyCredential, Signature, Timestamp } from '@aas/core';
import { AasFailure, MAX_VIEW, canonicalise, cleanView, requestHashOf, strictParse } from '@aas/core';
import { audited, together } from './tx.js';

/**
 * Passkeys, approval requests and decisions (decision log §18). A request that repeats one still pending
 * is not added twice, and the number pending is capped, so a flood cannot bury a real item. Recording a
 * decision and raising the passkey's counter happen in one transaction. Routine work is decided by the person
 * without a passkey (founder ruling, 2026-12-04): those decisions are kept apart, in `person_decisions`, so a row in
 * `approvals` is always a passkey's proof.
 */

/** The most requests that may wait at once, in all and from any one requester. */
export const MAX_PENDING = 100;
export const MAX_PENDING_PER_REQUESTER = 10;
/** The most lines a view may have, so the real content cannot be pushed off screen. */
export const MAX_VIEW_LINES = 60;
const SAFE_ID = /^[A-Za-z0-9._:-]{1,128}$/;

export function addPasskey(db: DatabaseSync, cred: PasskeyCredential, at: Timestamp): void {
  audited(db, at, { event: 'passkey.registered', credential: cred.id }, () => {
    db.prepare('INSERT INTO passkeys (id, public_key, sign_count, registered_at) VALUES (?, ?, ?, ?)').run(cred.id, cred.publicKey, cred.signCount, at);
  });
}

/** A passkey that may still decide: registered and not revoked. */
export function passkey(db: DatabaseSync, id: string): PasskeyCredential | undefined {
  const row = db.prepare('SELECT id, public_key, sign_count FROM passkeys WHERE id = ? AND id NOT IN (SELECT credential FROM passkey_revocations)').get(id) as { id: string; public_key: string; sign_count: number } | undefined;
  return row === undefined ? undefined : { id: row.id, publicKey: row.public_key, signCount: row.sign_count };
}

/** How many passkeys may still decide. */
export function passkeyCount(db: DatabaseSync): number {
  return (db.prepare('SELECT COUNT(*) AS n FROM passkeys WHERE id NOT IN (SELECT credential FROM passkey_revocations)').get() as { n: number }).n;
}

/** Every passkey ever registered here, with when, and whether it was revoked. */
export function passkeys(db: DatabaseSync): { id: string; registeredAt: string; revokedAt: string | null }[] {
  return db.prepare('SELECT p.id, p.registered_at AS registeredAt, r.revoked_at AS revokedAt FROM passkeys p LEFT JOIN passkey_revocations r ON r.credential = p.id ORDER BY p.registered_at, p.id').all() as { id: string; registeredAt: string; revokedAt: string | null }[];
}

/**
 * Approved requests of one kind (`subject.ask`) not yet acted on, oldest first, with their subjects; with `since`,
 * only those decided at or after it (an approval to add a passkey lasts ten minutes).
 */
export function approvedToAct(db: DatabaseSync, ask: string, since = ''): { id: string; subject: Record<string, unknown> }[] {
  return (db.prepare(`SELECT r.id, json_extract(r.body, '$.subject') AS subject FROM approval_requests r JOIN approvals a ON a.request = r.id
    WHERE a.decision = 'approve' AND json_extract(r.body, '$.subject.ask') = ? AND a.decided_at >= ?
      AND NOT EXISTS (SELECT 1 FROM handled_requests h WHERE h.request = r.id) ORDER BY r.requested_at, r.id`).all(ask, since) as { id: string; subject: string }[])
    .map((r) => ({ id: r.id, subject: JSON.parse(r.subject) as Record<string, unknown> }));
}

/**
 * A decided request about a group, as the group runtime acts on it (Phase 8 open 10): typed here, where requests are
 * stored, rather than read field by field where they are used.
 */
export type GroupDecision =
  | { readonly id: string; readonly decided: 'approve' | 'deny'; readonly ask: 'renew'; readonly group: string; readonly grants: readonly { readonly lineage: string; readonly version: number; readonly contentHash: string }[] }
  | { readonly id: string; readonly decided: 'approve' | 'deny'; readonly ask: 'end'; readonly group: string }
  | { readonly id: string; readonly decided: 'approve' | 'deny'; readonly ask: 'judge'; readonly group: string; readonly goal: string; readonly work: string }
  | { readonly id: string; readonly decided: 'approve' | 'deny'; readonly ask: 'start'; readonly spec: Record<string, unknown> | null; readonly byHuman: boolean };

/** The decided requests about groups not yet acted on, oldest first: decided with a passkey or by the person. */
export function groupDecisions(db: DatabaseSync): GroupDecision[] {
  const rows = db.prepare(`SELECT r.id, a.decision, json_extract(r.body, '$.subject') AS subject, json_extract(r.body, '$.requestedBy.human') AS byHuman
    FROM approval_requests r JOIN (SELECT request, decision FROM approvals UNION ALL SELECT request, decision FROM person_decisions) a ON a.request = r.id
    WHERE json_extract(r.body, '$.subject.ask') IN ('renew', 'end', 'judge', 'start') AND r.id NOT IN (SELECT request FROM handled_requests)
    ORDER BY r.requested_at, r.id`).all() as { id: string; decision: 'approve' | 'deny'; subject: string; byHuman: number | null }[];
  return rows.map((r) => {
    const s = JSON.parse(r.subject) as { ask: string; group?: string; goal?: string; work?: string; grants?: unknown; spec?: unknown };
    const base = { id: r.id, decided: r.decision };
    if (s.ask === 'start') return { ...base, ask: 'start', spec: s.spec !== null && typeof s.spec === 'object' ? s.spec as Record<string, unknown> : null, byHuman: r.byHuman === 1 };
    if (s.ask === 'judge') return { ...base, ask: 'judge', group: String(s.group), goal: String(s.goal), work: String(s.work) };
    if (s.ask === 'end') return { ...base, ask: 'end', group: String(s.group) };
    return { ...base, ask: 'renew', group: String(s.group), grants: Array.isArray(s.grants) ? s.grants as { lineage: string; version: number; contentHash: string }[] : [] };
  });
}

/** Marks an approved request as acted on, once. */
export function markHandled(db: DatabaseSync, id: string, at: Timestamp): void {
  db.prepare('INSERT INTO handled_requests (request, at) VALUES (?, ?)').run(id, at);
}

/**
 * Revokes a passkey, which then decides nothing more (an approval from a passkey asked for it). The last passkey is
 * never revoked: the human would be left unable to approve anything; add another first.
 */
export function revokePasskey(db: DatabaseSync, id: string, at: Timestamp): void {
  audited(db, at, { event: 'passkey.revoked', credential: id }, () => {
    if (passkey(db, id) === undefined) throw new AasFailure('usage.invalid_argument', 'There is no such passkey that can still decide.', { credential: id });
    if (passkeyCount(db) === 1) throw new AasFailure('conflict.version_mismatch', 'This is the last passkey: add another before revoking it.', { credential: id });
    db.prepare('INSERT INTO passkey_revocations (credential, revoked_at) VALUES (?, ?)').run(id, at);
  });
}

/**
 * Adds a request, or returns the id of an identical one still pending. Refuses a view that was not cleaned or that
 * reaches `MAX_VIEW` (cleaning cuts a longer one there, so such a view may have lost its end), an id that is not plain, and more than `MAX_PENDING_PER_REQUESTER` waiting from one requester, so one
 * flooding requester cannot block everyone else's requests.
 */
export function addRequest(db: DatabaseSync, r: ApprovalRequest): string {
  if (cleanView(r.view) !== r.view || r.view.length >= MAX_VIEW || r.view.split('\n').length > MAX_VIEW_LINES) throw new AasFailure('usage.invalid_argument', 'A request\'s view must be cleaned, shorter than 8000 characters and at most 60 lines.', {});
  if (!SAFE_ID.test(r.id)) throw new AasFailure('usage.invalid_argument', 'A request id is plain letters, digits and . _ : -.', {});
  const hash = requestHashOf(r);
  const pending = db.prepare(`SELECT r.id, r.body FROM approval_requests r LEFT JOIN approvals a ON a.request = r.id LEFT JOIN person_decisions p ON p.request = r.id
    LEFT JOIN approval_withdrawals w ON w.request = r.id WHERE a.request IS NULL AND p.request IS NULL AND w.request IS NULL`).all() as { id: string; body: string }[];
  const others = pending.map((p) => ({ id: p.id, request: strictParse(p.body) as unknown as ApprovalRequest }));
  const same = others.find((o) => canonicalise({ ...o.request, id: '', requestedAt: '' }) === canonicalise({ ...r, id: '', requestedAt: '' }));
  if (same !== undefined) return same.id;
  const requester = canonicalise(r.requestedBy);
  if (others.filter((o) => canonicalise(o.request.requestedBy) === requester).length >= MAX_PENDING_PER_REQUESTER) {
    throw new AasFailure('conflict.version_mismatch', 'This requester already has too many requests waiting.', {});
  }
  if (pending.length >= MAX_PENDING) throw new AasFailure('conflict.version_mismatch', 'Too many requests are waiting; decide some first.', { pending: pending.length });
  audited(db, r.requestedAt, { event: 'approval.requested', request: r.id, requestHash: hash }, () => {
    db.prepare('INSERT INTO approval_requests (id, request_hash, body, requested_at) VALUES (?, ?, ?, ?)').run(r.id, hash, canonicalise(r), r.requestedAt);
  });
  return r.id;
}

/** A request, its hash, and whether it is settled: decided (with a passkey or by the person) or withdrawn. */
export function request(db: DatabaseSync, id: string): { request: ApprovalRequest; hash: string; decided: boolean } | undefined {
  const row = db.prepare(`SELECT r.body, r.request_hash, coalesce(a.request, p.request, w.request) AS decided FROM approval_requests r LEFT JOIN approvals a ON a.request = r.id
    LEFT JOIN person_decisions p ON p.request = r.id LEFT JOIN approval_withdrawals w ON w.request = r.id WHERE r.id = ?`).get(id) as { body: string; request_hash: string; decided: string | null } | undefined;
  return row === undefined ? undefined : { request: strictParse(row.body) as unknown as ApprovalRequest, hash: row.request_hash, decided: row.decided !== null };
}

/** Pending requests, oldest first. */
export function pendingRequests(db: DatabaseSync): ApprovalRequest[] {
  const rows = db.prepare(`SELECT r.body FROM approval_requests r LEFT JOIN approvals a ON a.request = r.id LEFT JOIN person_decisions p ON p.request = r.id
    LEFT JOIN approval_withdrawals w ON w.request = r.id WHERE a.request IS NULL AND p.request IS NULL AND w.request IS NULL ORDER BY r.requested_at, r.id`).all() as { body: string }[];
  return rows.map((r) => strictParse(r.body) as unknown as ApprovalRequest);
}

/**
 * Whether deciding a request needs the passkey. Everything does but routine work: a start the person asked for (and
 * no one else), the agent's plan, a goal's judgement, ending a group, and a renewal that adds no tools. The database
 * keeps the same list (migration 6), so a mistake here is still refused there.
 */
export function needsPasskey(r: ApprovalRequest): boolean {
  const s: { readonly [k: string]: Json | undefined } = r.subject !== null && typeof r.subject === 'object' && !Array.isArray(r.subject) ? r.subject : {};
  switch (s.ask) {
    case 'run plan':
    case 'judge':
    case 'end':
      return false;
    case 'start':
      return canonicalise(r.requestedBy) !== '{"human":true}';
    case 'renew':
      // One the Sentinel raised is raised because the group may not renew itself: authority (leases.ts autoRenewable).
      return canonicalise(r.requestedBy) !== '{"human":true}' || (s.grants !== undefined && !(Array.isArray(s.grants) && s.grants.length === 0));
    default:
      return true;
  }
}

/**
 * Whether a pending request is decided on the passkey's page: it needs the passkey, or it is a start that cannot run
 * yet, waiting for the project's grant or its model's price, which are approved with it on one page with one passkey
 * (decision log §84). Answered alone first, such a start would only be refused.
 */
export function withPasskey(db: DatabaseSync, r: ApprovalRequest): boolean {
  if (needsPasskey(r)) return true;
  const s = r.subject as { ask?: Json; spec?: { agent?: { model?: Json } } };
  if (s.ask !== 'start') return false;
  if (db.prepare("SELECT 1 FROM contracts WHERE kind = 'root'").get() === undefined) return true;
  const model = s.spec?.agent?.model;
  return typeof model === 'string' && db.prepare('SELECT 1 FROM model_prices WHERE model = ?').get(model) === undefined;
}

/** Where a person's decision came in: the machine's console, or the control socket the command line uses. */
export type Channel = 'console' | 'cli';

/**
 * Records the person's decision on a routine request, with no passkey, and its audit entry (which says so, and names
 * the channel), together or not at all. A request that needs the passkey is refused here, and by the database; so is a
 * start still waiting for the grant or the price, which is decided with them.
 * The channel is the entry point's, never anything the request itself says.
 */
export function decideAsPerson(db: DatabaseSync, d: { readonly request: string; readonly decision: Decision; readonly channel: Channel; readonly at: Timestamp }): void {
  const found = request(db, d.request);
  if (found === undefined || found.decided) throw new AasFailure('conflict.version_mismatch', 'That request is no longer pending.', { requestId: d.request });
  if (needsPasskey(found.request)) throw new AasFailure('needs_approval.human_required', `This needs your passkey: aas approve ${d.request}`, { requestId: d.request });
  // A start that cannot run yet is approved with the grant and the price it waits for, never answered alone.
  if (withPasskey(db, found.request)) throw new AasFailure('needs_approval.human_required', `This start needs the project's grant or its model's price first: approve them together with your passkey: aas approve ${d.request}`, { requestId: d.request });
  audited(db, d.at, { event: 'approval.decided', request: d.request, requestHash: found.hash, decision: d.decision, passkey: false, channel: d.channel }, () => {
    db.prepare('INSERT INTO person_decisions (request, request_hash, decision, channel, decided_at) VALUES (?, ?, ?, ?, ?)').run(d.request, found.hash, d.decision, d.channel, d.at);
  });
}

/** The decision on a request, made with a passkey or by the person, if it has one. */
export function decisionOn(db: DatabaseSync, id: string): Decision | undefined {
  const row = db.prepare('SELECT decision FROM approvals WHERE request = ? UNION ALL SELECT decision FROM person_decisions WHERE request = ?').get(id, id) as { decision: Decision } | undefined;
  return row?.decision;
}

/**
 * Records a decision, the raw passkey assertion behind it (so presence can be checked later without
 * trusting the Sentinel), the passkey's new counter and the audit entry, together or not at all.
 */
export function recordDecision(db: DatabaseSync, d: ApprovalRecord, assertion: Json): void {
  audited(db, d.decidedAt, { event: 'approval.decided', request: d.requestId, requestHash: d.requestHash, decision: d.decision, credential: d.credentialId }, () => {
    db.prepare('INSERT INTO approvals (request, request_hash, decision, decided_at, credential, sign_count, signature, assertion) VALUES (?, ?, ?, ?, ?, ?, ?, ?)')
      .run(d.requestId, d.requestHash, d.decision, d.decidedAt, d.credentialId, d.signCount, canonicalise(d.signature), canonicalise(assertion));
    db.prepare('UPDATE passkeys SET sign_count = ? WHERE id = ?').run(d.signCount, d.credentialId);
  });
}

/**
 * Records one decision on several requests shown together (decision log §84), all proven by the same passkey
 * assertion: every decision, each with its own Sentinel signature and audit entry, and the passkey's counter raised
 * once, together or not at all. The assertion kept beside each names the whole set it covered.
 */
export function recordDecisions(db: DatabaseSync, records: readonly ApprovalRecord[], assertion: Json): void {
  const [first] = records;
  if (first === undefined) throw new AasFailure('usage.invalid_argument', 'A decision is on at least one request.', {});
  if (records.some((r) => r.credentialId !== first.credentialId || r.signCount !== first.signCount || r.decision !== first.decision)) throw new AasFailure('usage.invalid_argument', 'Requests decided together share one passkey proof and one decision.', {});
  together(db, () => {
    for (const d of records) {
      audited(db, d.decidedAt, { event: 'approval.decided', request: d.requestId, requestHash: d.requestHash, decision: d.decision, credential: d.credentialId, ...(records.length > 1 ? { together: records.length } : {}) }, () => {
        db.prepare('INSERT INTO approvals (request, request_hash, decision, decided_at, credential, sign_count, signature, assertion) VALUES (?, ?, ?, ?, ?, ?, ?, ?)')
          .run(d.requestId, d.requestHash, d.decision, d.decidedAt, d.credentialId, d.signCount, canonicalise(d.signature), canonicalise(assertion));
      });
    }
    audited(db, first.decidedAt, { event: 'passkey.used', credential: first.credentialId, signCount: first.signCount }, () => {
      db.prepare('UPDATE passkeys SET sign_count = ? WHERE id = ?').run(first.signCount, first.credentialId);
    });
  });
}

export function decision(db: DatabaseSync, requestId: string): ApprovalRecord | undefined {
  const row = db.prepare('SELECT request, request_hash, decision, decided_at, credential, sign_count, signature FROM approvals WHERE request = ?').get(requestId) as
    { request: string; request_hash: string; decision: 'approve' | 'deny'; decided_at: Timestamp; credential: string; sign_count: number; signature: string } | undefined;
  if (row === undefined) return undefined;
  return { requestId: row.request, requestHash: row.request_hash, decision: row.decision, decidedAt: row.decided_at, credentialId: row.credential, signCount: row.sign_count, signature: strictParse(row.signature) as unknown as Signature };
}

/**
 * Withdraws every pending request this requester made, such as an attempt's when it ends: the feed stops
 * showing them and none can be decided any more. Returns their ids.
 */
export function withdrawRequests(db: DatabaseSync, requestedBy: Json, reason: string, at: Timestamp): string[] {
  const who = canonicalise(requestedBy);
  const mine = pendingRequests(db).filter((r) => canonicalise(r.requestedBy) === who).map((r) => r.id);
  for (const id of mine) {
    audited(db, at, { event: 'approval.withdrawn', request: id, reason }, () => {
      db.prepare('INSERT INTO approval_withdrawals (request, reason, withdrawn_at) VALUES (?, ?, ?)').run(id, reason, at);
    });
  }
  return mine;
}
