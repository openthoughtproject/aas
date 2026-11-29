import { describe, expect, it } from 'vitest';
import type { ApprovalRequest } from '@aas/core';
import { generateKeyPair, requestHashOf, seedCustody, signDecision, timestamp } from '@aas/core';
import { migrate, open } from '../src/database.js';
import { PROJECT_MIGRATIONS } from '../src/migrations/project.js';
import { MAX_PENDING, MAX_PENDING_PER_REQUESTER, MAX_VIEW_LINES, addPasskey, addRequest, decision, passkey, passkeyCount, pendingRequests, recordDecision, request } from '../src/approvals.js';

const T = timestamp('2026-11-13T09:00:00.000Z');
const custody = seedCustody(generateKeyPair().privateKey);

function fresh() {
  const db = open(':memory:');
  migrate(db, PROJECT_MIGRATIONS, { now: T });
  addPasskey(db, { id: 'pk', publicKey: 'AA', signCount: 0 }, T);
  return db;
}

const req = (id: string, view = 'Allow fetch', at = T): ApprovalRequest => ({ id, projectId: 'pr', subject: { manifest: 'tool:1' }, view, requestedBy: { sentinel: true }, requestedAt: at, preset: 'supervised' });
const decide = (r: ApprovalRequest, signCount: number, d: 'approve' | 'deny' = 'approve') =>
  signDecision({ requestId: r.id, requestHash: requestHashOf(r), decision: d, decidedAt: T, credentialId: 'pk', signCount }, custody);

function code(fn: () => unknown): string {
  try {
    fn();
  } catch (e) {
    return (e as Error).message;
  }
  return 'no failure';
}

describe('approval requests', () => {
  it('merges a repeat of a pending request, lists pending ones oldest first, and caps how many wait', () => {
    const db = fresh();
    expect(addRequest(db, req('r1'))).toBe('r1');
    expect(addRequest(db, req('r2', 'Allow fetch', timestamp('2026-11-13T09:01:00.000Z')))).toBe('r1');
    expect(addRequest(db, req('r0', 'Something else', timestamp('2026-11-13T08:59:00.000Z')))).toBe('r0');
    expect(pendingRequests(db).map((r) => r.id)).toEqual(['r0', 'r1']);
    expect(request(db, 'r1')).toEqual({ request: req('r1'), hash: requestHashOf(req('r1')), decided: false });
    expect(request(db, 'none')).toBeUndefined();
    for (let i = 2; i < MAX_PENDING; i += 1) addRequest(db, { ...req(`f${String(i)}`, `flood ${String(i)}`), requestedBy: { supervisor: `s${String(i)}` } });
    expect(code(() => addRequest(db, { ...req('over', 'one too many'), requestedBy: { supervisor: 'new' } }))).toContain('Too many requests are waiting');
  });

  it('caps one requester, and refuses views that were not cleaned or are too long, and odd ids', () => {
    const db = fresh();
    const flood = (i: number) => ({ ...req(`q${String(i)}`, `junk ${String(i)}`), requestedBy: { supervisor: 'noisy' } });
    for (let i = 0; i < MAX_PENDING_PER_REQUESTER; i += 1) addRequest(db, flood(i));
    expect(code(() => addRequest(db, flood(99)))).toContain('too many requests waiting');
    expect(addRequest(db, req('calm', 'A real request'))).toBe('calm');
    expect(code(() => addRequest(db, req('ansi', 'red \u001b[31mtext')))).toContain('must be cleaned');
    expect(code(() => addRequest(db, req('tall', 'x\n'.repeat(MAX_VIEW_LINES))))).toContain('at most 60 lines');
    expect(code(() => addRequest(db, req('bad id\u001b', 'fine')))).toContain('plain letters');
  });

  it('writes an audit entry with every request, decision and passkey, in the same transaction', async () => {
    const { verifyAudit } = await import('../src/audit.js');
    const db = fresh();
    const r = req('r1');
    addRequest(db, r);
    recordDecision(db, decide(r, 1), { credentialId: 'pk', signature: 'sig' });
    const bodies = (db.prepare('SELECT body FROM audit_entries ORDER BY seq').all() as { body: string }[]).map((b) => (JSON.parse(b.body) as { event: string }).event);
    expect(bodies).toEqual(['passkey.registered', 'approval.requested', 'approval.decided']);
    expect(verifyAudit(db, custody.publicKey('audit.checkpoint')).entries).toBe(3);
    expect(JSON.parse((db.prepare('SELECT assertion FROM approvals').get() as { assertion: string }).assertion) as unknown).toEqual({ credentialId: 'pk', signature: 'sig' });
    // A refused decision leaves no audit entry behind.
    expect(code(() => recordDecision(db, decide(r, 2), {}))).toContain('decided once');
    expect((db.prepare('SELECT COUNT(*) AS n FROM audit_entries').get() as { n: number }).n).toBe(3);
  });

  it('records a decision once with the passkey counter, and never a decision for a different request hash', () => {
    const db = fresh();
    const r = req('r1');
    addRequest(db, r);
    recordDecision(db, decide(r, 3), {});
    expect(passkey(db, 'pk')?.signCount).toBe(3);
    expect(decision(db, 'r1')).toEqual(decide(r, 3));
    expect(request(db, 'r1')?.decided).toBe(true);
    expect(pendingRequests(db)).toEqual([]);
    expect(decision(db, 'none')).toBeUndefined();
    const r2 = req('r2', 'other');
    addRequest(db, r2);
    expect(code(() => recordDecision(db, decide(r, 4), {}))).toContain('decided once');
    expect(code(() => recordDecision(db, { ...decide(r2, 4), requestHash: 'f'.repeat(64) }, {}))).toContain('cites exactly the request');
    // A counter that does not rise fails the whole decision: nothing is recorded.
    expect(code(() => recordDecision(db, decide(r2, 2), {}))).toContain('counter only rises');
    expect(decision(db, 'r2')).toBeUndefined();
    expect(passkey(db, 'pk')?.signCount).toBe(3);
  });

  it('keeps passkeys and requests immutable and registered once', () => {
    const db = fresh();
    addRequest(db, req('r1'));
    expect(passkeyCount(db)).toBe(1);
    expect(passkey(db, 'none')).toBeUndefined();
    expect(code(() => addPasskey(db, { id: 'pk', publicKey: 'BB', signCount: 0 }, T))).toContain('registered once');
    expect(code(() => db.prepare("UPDATE passkeys SET public_key = 'BB' WHERE id = 'pk'").run())).toContain('keeps its key');
    expect(code(() => db.prepare("UPDATE approval_requests SET body = '{}'").run())).toContain('never changes');
    expect(code(() => db.prepare('DELETE FROM approval_requests').run())).toContain('never changes');
  });
});

describe('a request\'s view', () => {
  it('is refused when it reaches the length at which cleaning cuts, so nothing shown can have lost its end', async () => {
    const { addRequest } = await import('../src/approvals.js');
    const db = fresh();
    const r = (id: string, view: string) => ({ id, projectId: 'p', subject: { ask: 'x' }, view, requestedBy: { sentinel: true }, requestedAt: T, preset: 'supervised' as const });
    expect(code(() => addRequest(db, r('long', 'x'.repeat(8000))))).toContain('shorter than 8000');
    expect(addRequest(db, r('fits', 'x'.repeat(7999)))).toBe('fits');
  });
});

describe('revoking a contract', () => {
  it('revokes the contract and every descendant once, in one record', async () => {
    const { revokeContract } = await import('../src/revoke.js');
    const db = fresh();
    const H = 'a'.repeat(64);
    const add = (id: string, kind: string, parent: string | null, expires: string | null) =>
      db.prepare('INSERT INTO contracts (id, kind, parent, issued_at, expires_at, terms_hash, body) VALUES (?, ?, ?, ?, ?, ?, ?)').run(id, kind, parent, T, expires, H, '{}');
    add('root', 'root', null, null);
    add('sup', 'supervision', 'root', '2026-11-13T12:00:00.000Z');
    add('t1', 'task', 'sup', '2026-11-13T11:00:00.000Z');
    add('t2', 'task', 'sup', '2026-11-13T11:00:00.000Z');
    add('other', 'supervision', 'root', '2026-11-13T12:00:00.000Z');
    expect(revokeContract(db, { id: 'rv1', contract: 't1', reason: 'misbehaved', by: 'human', at: T })).toEqual(['t1']);
    expect(revokeContract(db, { id: 'rv2', contract: 'sup', reason: 'done', by: 'human', at: T })).toEqual(['sup', 't2']);
    expect((db.prepare("SELECT contract FROM contract_status_changes WHERE status = 'revoked' ORDER BY contract").all() as { contract: string }[]).map((r) => r.contract)).toEqual(['sup', 't1', 't2']);
    expect(code(() => revokeContract(db, { id: 'rv3', contract: 'nothing', reason: 'x', by: 'human', at: T }))).toContain('no such contract');
    expect(code(() => revokeContract(db, { id: 'rv1', contract: 'other', reason: 'x', by: 'human', at: T }))).toContain('append-only');
    expect((db.prepare("SELECT COUNT(*) AS n FROM contract_status_changes WHERE contract = 'other'").get() as { n: number }).n).toBe(0);
    expect((db.prepare("SELECT COUNT(*) AS n FROM audit_entries WHERE body LIKE '%contract.revoked%'").get() as { n: number }).n).toBe(2);
  });

  it('counts a contract as revoked when anything above it is, and an unknown contract as revoked', async () => {
    const { revokeContract } = await import('../src/revoke.js');
    const { isRevoked } = await import('../src/machine.js');
    const db = fresh();
    const H = 'a'.repeat(64);
    const add = (id: string, kind: string, parent: string | null, expires: string | null) =>
      db.prepare('INSERT INTO contracts (id, kind, parent, issued_at, expires_at, terms_hash, body) VALUES (?, ?, ?, ?, ?, ?, ?)').run(id, kind, parent, T, expires, H, '{}');
    add('root', 'root', null, null);
    add('sup', 'supervision', 'root', '2026-11-13T12:00:00.000Z');
    revokeContract(db, { id: 'rv', contract: 'sup', reason: 'x', by: 'human', at: T });
    // Awarded after the parent's revocation: no status row of its own, still revoked through its parent.
    add('late', 'task', 'sup', '2026-11-13T11:00:00.000Z');
    expect(isRevoked(db, 'late')).toBe(true);
    expect(isRevoked(db, 'root')).toBe(false);
    expect(isRevoked(db, 'never-awarded')).toBe(true);
  });

  it('reaches a renewed lease and its work from the id of the lease it replaced, and back', async () => {
    const { revokeContract } = await import('../src/revoke.js');
    const db = fresh();
    const H = 'a'.repeat(64);
    const add = (id: string, kind: string, parent: string | null, supersedes: string | null) =>
      db.prepare('INSERT INTO contracts (id, kind, parent, supersedes, issued_at, expires_at, terms_hash, body) VALUES (?, ?, ?, ?, ?, ?, ?, ?)').run(id, kind, parent, supersedes, T, kind === 'root' ? null : '2026-11-13T12:00:00.000Z', H, '{}');
    add('root', 'root', null, null);
    add('l1', 'supervision', 'root', null);
    add('t1', 'task', 'l1', null);
    add('l2', 'supervision', 'root', 'l1');
    add('t2', 'task', 'l2', null);
    add('l3', 'supervision', 'root', 'l2');
    add('other', 'supervision', 'root', null);
    // Naming the oldest lease reaches every renewal and the work under each; naming the newest reaches back.
    expect(revokeContract(db, { id: 'rv1', contract: 'l1', reason: 'stop', by: 'human', at: T })).toEqual(['l1', 'l2', 'l3', 't1', 't2']);
    add('m1', 'supervision', 'root', null);
    add('u1', 'task', 'm1', null);
    add('m2', 'supervision', 'root', 'm1');
    expect(revokeContract(db, { id: 'rv2', contract: 'm2', reason: 'stop', by: 'human', at: T })).toEqual(['m1', 'm2', 'u1']);
    expect((db.prepare("SELECT COUNT(*) AS n FROM contract_status_changes WHERE contract = 'other'").get() as { n: number }).n).toBe(0);
  });
});

describe('audited writes', () => {
  it('join a transaction already open, and roll back with it', async () => {
    const { audited } = await import('../src/tx.js');
    const db = fresh();
    db.exec('BEGIN IMMEDIATE');
    audited(db, T, { event: 'inner' }, () => db.prepare("INSERT INTO approval_requests (id, request_hash, body, requested_at) VALUES ('x', ?, '{}', ?)").run('a'.repeat(64), T));
    db.exec('ROLLBACK');
    expect(db.prepare("SELECT COUNT(*) AS n FROM audit_entries WHERE body LIKE '%inner%'").get()).toEqual({ n: 0 });
    expect(request(db, 'x')).toBeUndefined();
  });
});
