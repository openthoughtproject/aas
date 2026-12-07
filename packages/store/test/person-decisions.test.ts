import { describe, expect, it } from 'vitest';
import type { ApprovalRequest, Json } from '@aas/core';
import { canonicalise, generateKeyPair, requestHashOf, seedCustody, signDecision, timestamp } from '@aas/core';
import { checkSchema, migrate, open } from '../src/database.js';
import { PROJECT_MIGRATIONS } from '../src/migrations/project.js';
import { addPasskey, addRequest, approvedToAct, decideAsPerson, decision, decisionOn, groupDecisions, needsPasskey, pendingRequests, recordDecision, request, withdrawRequests } from '../src/approvals.js';

/**
 * Routine work decided by the person without a passkey (founder ruling, 2026-12-04; migration 6). The database holds
 * the list of what may be decided so, and every other request still needs the passkey, whatever the code above says.
 */
const T = timestamp('2026-12-04T09:00:00.000Z');
const custody = seedCustody(generateKeyPair().privateKey);

function fresh(granted = true) {
  const db = open(':memory:');
  migrate(db, PROJECT_MIGRATIONS, { now: T });
  addPasskey(db, { id: 'pk', publicKey: 'AA', signCount: 0 }, T);
  // A project with its grant in place, so a start it asks for can run.
  if (granted) db.prepare("INSERT INTO contracts (id, kind, parent, issued_at, expires_at, terms_hash, body) VALUES ('root', 'root', NULL, ?, NULL, ?, '{}')").run(T, 'a'.repeat(64));
  return db;
}

const req = (id: string, subject: Json, requestedBy: Json = { human: true }): ApprovalRequest => ({ id, projectId: 'pr', subject, view: `Decide ${id}?`, requestedBy, requestedAt: T, preset: 'supervised' });
const signed = (r: ApprovalRequest, signCount = 1) => signDecision({ requestId: r.id, requestHash: requestHashOf(r), decision: 'approve', decidedAt: T, credentialId: 'pk', signCount }, custody);
/** Straight into the table, past the code: only the database's own rules apply. */
const insert = (db: ReturnType<typeof fresh>, r: ApprovalRequest, channel = 'cli', hash = requestHashOf(r), decided = 'approve') =>
  db.prepare('INSERT INTO person_decisions (request, request_hash, decision, channel, decided_at) VALUES (?, ?, ?, ?, ?)').run(r.id, hash, decided, channel, T);

function message(fn: () => unknown): string {
  try {
    fn();
  } catch (e) {
    return (e as Error).message;
  }
  return 'no failure';
}

/** Each kind a person may decide without a passkey. */
const ROUTINE: readonly ApprovalRequest[] = [
  req('start-1', { ask: 'start', group: 'g', spec: {}, fingerprint: 'f' }),
  req('run-plan-g-1', { ask: 'run plan', group: 'g-1', tasks: [] }, { sentinel: true }),
  req('judge-1', { ask: 'judge', group: 'g-1', goal: 'done', work: 'w' }, { supervisor: 's' }),
  req('end-1', { ask: 'end', group: 'g-1' }),
  req('end-2', { ask: 'end', group: 'g-2' }, { supervisor: 's' }),
  req('renew-1', { ask: 'renew', group: 'g-1' }),
  req('renew-3', { ask: 'renew', group: 'g-3', grants: [] }),
];

/** Each kind that still needs the passkey: authority, money, trust, and any start not asked by a person. */
const AUTHORITY: readonly ApprovalRequest[] = [
  req('grant-1', { ask: 'grant root', fingerprint: 'f', root: {} }),
  req('price-1', { ask: 'price', model: 'm' }),
  req('install-1', { ask: 'install library', library: 'l', fileSha256: 'a'.repeat(64), root: 'r' }),
  req('passkey-add-1', { ask: 'passkey add' }),
  req('passkey-revoke-1', { ask: 'passkey revoke', credential: 'pk' }),
  req('enrol-1', { ask: 'enrol signing key', key: 'k' }),
  req('loosen-1', { ask: 'loosen guardrail', guardrail: 'g', version: 2 }),
  req('call-1', { attempt: 'a', kind: 'call', nonce: 'n', scope: {} }, { attempt: 'a' }),
  req('action-1', { attempt: 'a', kind: 'action', nonce: 'n', tool: 't', input: {} }, { attempt: 'a' }),
  req('budget-1', { attempt: 'a', ask: 'exceed a budget' }, { sentinel: true }),
  req('review-1', { ask: 'review grant', group: 'g' }, { supervisor: 's' }),
  req('renew-tools-1', { ask: 'renew', group: 'g', grants: [{ lineage: 'wordcount', version: 1, contentHash: 'a'.repeat(64) }] }),
  req('renew-odd-1', { ask: 'renew', group: 'g', grants: { lineage: 'wordcount' } }),
  req('renew-null-1', { ask: 'renew', group: 'g', grants: null }),
  // Raised by the Sentinel because the group may not renew itself (Laya flagged it, or it is high-risk): the passkey's.
  req('renew-sentinel-1', { ask: 'renew', group: 'g-2', lease: T }, { sentinel: true }),
  req('start-sentinel-1', { ask: 'start', group: 'g', spec: {} }, { sentinel: true }),
  req('start-mixed-1', { ask: 'start', group: 'g', spec: {} }, { human: true, supervisor: 's' }),
  req('start-one-1', { ask: 'start', group: 'g', spec: {} }, { human: 1 }),
  req('plain-1', 'not an object'),
  req('none-1', { group: 'g' }),
];

describe('decisions the person makes without a passkey', () => {
  it('accepts exactly the routine kinds, in code and in the database', () => {
    const db = fresh();
    for (const r of ROUTINE) {
      addRequest(db, r);
      expect(needsPasskey(r)).toBe(false);
      decideAsPerson(db, { request: r.id, decision: 'approve', channel: 'cli', at: T });
      expect(decisionOn(db, r.id)).toBe('approve');
      expect(request(db, r.id)?.decided).toBe(true);
    }
    expect(pendingRequests(db)).toEqual([]);
    // Straight into the database too: the allow-list there agrees.
    const raw = fresh();
    for (const r of ROUTINE) {
      addRequest(raw, r);
      insert(raw, r);
    }
    expect((raw.prepare('SELECT COUNT(*) AS n FROM person_decisions').get() as { n: number }).n).toBe(ROUTINE.length);
  });

  it('refuses every kind that needs the passkey, in code and in the database', () => {
    for (const r of AUTHORITY) {
      const db = fresh();
      addRequest(db, r);
      expect(needsPasskey(r)).toBe(true);
      expect(message(() => decideAsPerson(db, { request: r.id, decision: 'approve', channel: 'console', at: T }))).toBe(`This needs your passkey: aas approve ${r.id}`);
      // Past the code, the database refuses it all the same.
      expect(message(() => insert(db, r))).toContain('this needs your passkey');
      expect(decisionOn(db, r.id)).toBeUndefined();
      expect(pendingRequests(db).map((x) => x.id)).toEqual([r.id]);
      // And nothing was written for it, not even an audit entry.
      expect((db.prepare("SELECT COUNT(*) AS n FROM audit_entries WHERE json_extract(body, '$.event') = 'approval.decided'").get() as { n: number }).n).toBe(0);
    }
  });

  it('records the decision with an audit entry saying no passkey was used, and through which channel', () => {
    const db = fresh();
    const [start, plan] = ROUTINE as [ApprovalRequest, ApprovalRequest];
    addRequest(db, start);
    addRequest(db, plan);
    decideAsPerson(db, { request: start.id, decision: 'approve', channel: 'cli', at: T });
    decideAsPerson(db, { request: plan.id, decision: 'deny', channel: 'console', at: T });
    const decided = (db.prepare("SELECT body FROM audit_entries WHERE json_extract(body, '$.event') = 'approval.decided' ORDER BY seq").all() as { body: string }[]).map((r) => JSON.parse(r.body) as unknown);
    expect(decided).toEqual([
      { event: 'approval.decided', request: start.id, requestHash: requestHashOf(start), decision: 'approve', passkey: false, channel: 'cli' },
      { event: 'approval.decided', request: plan.id, requestHash: requestHashOf(plan), decision: 'deny', passkey: false, channel: 'console' },
    ]);
    expect(db.prepare('SELECT request, decision, channel FROM person_decisions ORDER BY rowid').all()).toEqual([
      { request: start.id, decision: 'approve', channel: 'cli' },
      { request: plan.id, decision: 'deny', channel: 'console' },
    ]);
    // Never a passkey's proof: nothing in approvals, and nothing that needs one may act on it.
    expect(decision(db, start.id)).toBeUndefined();
    expect(approvedToAct(db, 'start')).toEqual([]);
    expect(approvedToAct(db, 'run plan')).toEqual([]);
  });

  it('decides a request once, here or with a passkey, never both, and never changes it', () => {
    const db = fresh();
    const [start, plan, judge] = ROUTINE as [ApprovalRequest, ApprovalRequest, ApprovalRequest];
    for (const r of [start, plan, judge]) addRequest(db, r);
    decideAsPerson(db, { request: start.id, decision: 'approve', channel: 'cli', at: T });
    // A passkey decision on a request the person already decided is refused, by the database.
    expect(message(() => recordDecision(db, signed(start), {}))).toContain('decided once');
    expect(decision(db, start.id)).toBeUndefined();
    // And the other way: decided with a passkey, it cannot be decided again by the person.
    recordDecision(db, signed(plan), {});
    expect(message(() => decideAsPerson(db, { request: plan.id, decision: 'deny', channel: 'cli', at: T }))).toBe('That request is no longer pending.');
    expect(message(() => insert(db, plan))).toContain('decided once');
    expect(decisionOn(db, plan.id)).toBe('approve');
    // Twice by the person: refused.
    expect(message(() => decideAsPerson(db, { request: start.id, decision: 'deny', channel: 'cli', at: T }))).toBe('That request is no longer pending.');
    expect(message(() => insert(db, start, 'cli', requestHashOf(start), 'deny'))).toContain('decided once');
    // Final: no update, no delete, no replace.
    expect(message(() => db.prepare("UPDATE person_decisions SET decision = 'deny'").run())).toContain('a decision is final');
    expect(message(() => db.prepare('DELETE FROM person_decisions').run())).toContain('a decision is final');
    expect(message(() => db.prepare("INSERT OR REPLACE INTO person_decisions (request, request_hash, decision, channel, decided_at) VALUES (?, ?, 'deny', 'cli', ?)").run(start.id, requestHashOf(start), T))).toContain('decided once');
    expect(decisionOn(db, start.id)).toBe('approve');
    // It cites exactly the request it decides, and only the channels and decisions there are.
    expect(message(() => insert(db, judge, 'cli', 'f'.repeat(64)))).toContain('cites exactly the request');
    expect(message(() => insert(db, judge, 'web'))).toContain('CHECK constraint failed');
    expect(message(() => insert(db, judge, 'cli', requestHashOf(judge), 'maybe'))).toContain('CHECK constraint failed');
    expect(message(() => decideAsPerson(db, { request: 'nothing', decision: 'approve', channel: 'cli', at: T }))).toBe('That request is no longer pending.');
  });

  it('never decides a withdrawn request, and never withdraws one the person decided', () => {
    const db = fresh();
    const judge = req('judge-w', { ask: 'judge', group: 'g', goal: 'done', work: 'w' }, { attempt: 'a1' });
    const other = req('judge-x', { ask: 'judge', group: 'g', goal: 'more', work: 'w' }, { attempt: 'a1' });
    addRequest(db, judge);
    addRequest(db, other);
    decideAsPerson(db, { request: other.id, decision: 'approve', channel: 'cli', at: T });
    // Withdrawing the asker's requests passes over the one already decided.
    expect(withdrawRequests(db, { attempt: 'a1' }, 'the attempt ended', T)).toEqual([judge.id]);
    expect(message(() => decideAsPerson(db, { request: judge.id, decision: 'approve', channel: 'cli', at: T }))).toBe('That request is no longer pending.');
    expect(message(() => insert(db, judge))).toContain('a withdrawn request cannot be decided');
    expect(message(() => db.prepare("INSERT INTO approval_withdrawals (request, reason, withdrawn_at) VALUES (?, 'late', ?)").run(other.id, T))).toContain('a decided request cannot be withdrawn');
    // A passkey decision still keeps its own withdrawal rule.
    const signedOne = req('end-s', { ask: 'end', group: 'g' });
    addRequest(db, signedOne);
    recordDecision(db, signed(signedOne), {});
    expect(message(() => db.prepare("INSERT INTO approval_withdrawals (request, reason, withdrawn_at) VALUES (?, 'late', ?)").run(signedOne.id, T))).toContain('a decided request cannot be withdrawn');
  });

  it('leaves the feed, lets the same request be asked again, and reaches the group runtime as any decision does', () => {
    const db = fresh();
    const end = req('end-a', { ask: 'end', group: 'g' });
    addRequest(db, end);
    // While it waits, the same request asked again is the same one.
    expect(addRequest(db, { ...end, id: 'end-b' })).toBe('end-a');
    decideAsPerson(db, { request: end.id, decision: 'approve', channel: 'cli', at: T });
    expect(pendingRequests(db)).toEqual([]);
    // Once decided it no longer waits, so asking again is a new request.
    expect(addRequest(db, { ...end, id: 'end-b' })).toBe('end-b');
    const start = req('start-a', { ask: 'start', group: 'g', spec: { id: 'g' } });
    const judge = req('judge-a', { ask: 'judge', group: 'g', goal: 'done', work: 'w' }, { supervisor: 's' });
    const renew = req('renew-a', { ask: 'renew', group: 'g', grants: [{ lineage: 't', version: 1, contentHash: 'a'.repeat(64) }] });
    for (const r of [start, judge, renew]) addRequest(db, r);
    decideAsPerson(db, { request: start.id, decision: 'approve', channel: 'console', at: T });
    decideAsPerson(db, { request: judge.id, decision: 'deny', channel: 'cli', at: T });
    // A renewal that adds tools needs the passkey, and is decided with it.
    recordDecision(db, signed(renew), {});
    expect(groupDecisions(db)).toEqual([
      { id: 'end-a', decided: 'approve', ask: 'end', group: 'g' },
      { id: 'judge-a', decided: 'deny', ask: 'judge', group: 'g', goal: 'done', work: 'w' },
      { id: 'renew-a', decided: 'approve', ask: 'renew', group: 'g', grants: [{ lineage: 't', version: 1, contentHash: 'a'.repeat(64) }] },
      { id: 'start-a', decided: 'approve', ask: 'start', spec: { id: 'g' }, byHuman: true },
    ]);
  });

  it('never answers alone a start still waiting for the grant or its model\'s price', () => {
    const waiting = req('start-w', { ask: 'start', group: 'g', spec: { agent: { name: 'codex', model: 'm' } } });
    const ungranted = fresh(false);
    addRequest(ungranted, waiting);
    expect(message(() => decideAsPerson(ungranted, { request: waiting.id, decision: 'approve', channel: 'cli', at: T }))).toBe(`This start needs the project's grant or its model's price first: approve them together with your passkey: aas approve ${waiting.id}`);
    // Granted, it still waits for its model's price; priced, it is answered.
    const db = fresh();
    addRequest(db, waiting);
    expect(message(() => decideAsPerson(db, { request: waiting.id, decision: 'approve', channel: 'cli', at: T }))).toContain('grant or its model\'s price first');
    db.prepare("INSERT INTO model_prices (model, currency, input_per_mtok, output_per_mtok, approved_by, at) VALUES ('m', 'USD', 0, 0, 'test', ?)").run(T);
    decideAsPerson(db, { request: waiting.id, decision: 'approve', channel: 'cli', at: T });
    expect(decisionOn(db, waiting.id)).toBe('approve');
    // A passkey decides it together with what it waits for, as before.
    recordDecision(ungranted, signed(waiting), {});
    expect(decision(ungranted, waiting.id)?.decision).toBe('approve');
  });

  it('comes with migration 6 onto a database made before it, keeping what was decided there', () => {
    const db = open(':memory:');
    migrate(db, PROJECT_MIGRATIONS.filter((m) => m.version <= 5), { now: T });
    addPasskey(db, { id: 'pk', publicKey: 'AA', signCount: 0 }, T);
    const before = req('judge-old', { ask: 'judge', group: 'g', goal: 'done', work: 'w' });
    const waiting = req('judge-new', { ask: 'judge', group: 'g', goal: 'more', work: 'w' });
    // Written as the release before this one wrote them.
    for (const r of [before, waiting]) db.prepare('INSERT INTO approval_requests (id, request_hash, body, requested_at) VALUES (?, ?, ?, ?)').run(r.id, requestHashOf(r), canonicalise(r), T);
    db.prepare("INSERT INTO approvals (request, request_hash, decision, decided_at, credential, sign_count, signature, assertion) VALUES (?, ?, 'approve', ?, 'pk', 1, '{}', '{}')").run(before.id, requestHashOf(before), T);
    migrate(db, PROJECT_MIGRATIONS, { now: T });
    expect(() => checkSchema(db, PROJECT_MIGRATIONS)).not.toThrow();
    expect(decisionOn(db, before.id)).toBe('approve');
    expect(pendingRequests(db).map((r) => r.id)).toEqual([waiting.id]);
    decideAsPerson(db, { request: waiting.id, decision: 'approve', channel: 'cli', at: T });
    expect(pendingRequests(db)).toEqual([]);
  });
});
