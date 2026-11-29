import { describe, expect, it } from 'vitest';
import type { AgentWritablePath, Authority, Guardrail, ToolManifest } from '@aas/core';
import { NO_AUTHORITY, canonicalPath, generateKeyPair, money, seedCustody, timestamp } from '@aas/core';
import { PROJECT_MIGRATIONS, addPasskey, addRequest, approveDraft, attachGuardrail, migrate, open, openFactoryRequest, submitDraft } from '../src/index.js';
import { seedSigned } from '../../../test/support/contracts.js';

const T = timestamp('2026-11-16T09:00:00.000Z');
const ceiling: Authority = { ...NO_AUTHORITY, files: { read: [canonicalPath('/p')], write: [canonicalPath('/p/src') as AgentWritablePath] } };
const tool: ToolManifest = { lineage: 'fmt', version: 1, spec: { description: 'formats', declared: ceiling, source: { language: 'node', entrypoint: 'main.js', files: { 'main.js': "require('fs')" } } } };

function database() {
  const db = open(':memory:');
  migrate(db, PROJECT_MIGRATIONS, { now: T });
  seedSigned(db, seedCustody(generateKeyPair().privateKey), { project: '/p', now: T, attempts: [] });
  return db;
}

describe('the factory', () => {
  it('registers a draft only after code checks it and a third party approves it', () => {
    const db = database();
    expect(() => openFactoryRequest(db, { id: 'r0', requester: 'sup', kind: 'sentinel', purpose: 'p', ceiling }, T)).toThrow('protected kind');
    openFactoryRequest(db, { id: 'r1', requester: 'sup', kind: 'tool', purpose: 'a formatter', ceiling }, T);
    expect(() => submitDraft(db, { id: 'd0', request: 'r1', drafter: 'sup', manifest: tool }, T)).toThrow('requester drafted');
    const wide = { ...tool, spec: { ...tool.spec, declared: { ...ceiling, files: { ...ceiling.files, write: [canonicalPath('/p') as AgentWritablePath] } } } };
    expect(() => submitDraft(db, { id: 'd0', request: 'r1', drafter: 'drafter', manifest: wide }, T)).toThrow('more than the request');
    submitDraft(db, { id: 'd1', request: 'r1', drafter: 'drafter', manifest: tool }, T);
    expect(() => approveDraft(db, 'd1', 'drafter', T)).toThrow('approver also');
    expect(() => approveDraft(db, 'd1', 'sup', T)).toThrow('approver also');
    approveDraft(db, 'd1', 'human', T);
    expect(db.prepare("SELECT kind, origin, approved_by FROM manifest_versions WHERE lineage = 'fmt'").get()).toEqual({ kind: 'tool', origin: 'factory', approved_by: 'human' });
    // The database holds the same lines.
    expect(() => db.prepare("INSERT INTO draft_approvals (draft, approver, at) VALUES ('d1', 'drafter', ?)").run(T)).toThrow();
    expect(() => db.prepare("UPDATE drafts SET drafter = 'x'").run()).toThrow('never changes');
    expect(() => submitDraft(db, { id: 'd2', request: 'nope', drafter: 'drafter', manifest: tool }, T)).toThrow('no such factory request');
    expect(() => approveDraft(db, 'nope', 'human', T)).toThrow('no such draft');
    openFactoryRequest(db, { id: 'r2', requester: 'sup', kind: 'agent', purpose: 'p', ceiling }, T);
    expect(() => submitDraft(db, { id: 'd3', request: 'r2', drafter: 'drafter', manifest: tool }, T)).toThrow('Only tool drafts');
  });
});

describe('guardrails (invariant 11)', () => {
  it('attaches guardrails that only tighten unless the human approves, and never removes one', () => {
    const db = database();
    const v1: Guardrail = { id: 'spend', version: 1, protection: 'enforced', limits: { budget: money(100n, 'USD') } };
    const tighter: Guardrail = { ...v1, version: 2, limits: { budget: money(50n, 'USD') } };
    const looser: Guardrail = { ...v1, version: 3, limits: { budget: money(500n, 'USD') } };
    const first = attachGuardrail(db, { guardrail: v1, target: 'fmt' }, undefined, T);
    expect(() => attachGuardrail(db, { guardrail: v1, target: 'fmt', parameters: { again: true } }, undefined, T)).toThrow('only by a newer version');
    const second = attachGuardrail(db, { guardrail: tighter, target: 'fmt' }, undefined, T);
    expect(db.prepare('SELECT supersedes FROM guardrail_attachments WHERE id = ?').get(second)).toEqual({ supersedes: first });
    // Compared with what is stored, not with anything the caller says was attached before.
    expect(() => attachGuardrail(db, { guardrail: looser, target: 'fmt' }, undefined, T)).toThrow('needs the human');
    // The human's approval must be a passkey decision on loosening this exact version.
    addPasskey(db, { id: 'pk', publicKey: 'x', signCount: 0 }, T);
    const ask = (id: string, version: number) => {
      addRequest(db, { id, projectId: 'project', subject: { ask: 'loosen guardrail', guardrail: 'spend', version }, view: 'Loosen?', requestedBy: { sentinel: true }, requestedAt: T, preset: 'supervised' });
      const hash = (db.prepare('SELECT request_hash FROM approval_requests WHERE id = ?').get(id) as { request_hash: string }).request_hash;
      db.prepare("INSERT INTO approvals (request, request_hash, decision, decided_at, credential, sign_count, signature, assertion) VALUES (?, ?, 'approve', ?, 'pk', 1, '{}', '{}')").run(id, hash, T);
    };
    ask('wrong', 9);
    expect(() => attachGuardrail(db, { guardrail: looser, target: 'fmt' }, 'wrong', T)).toThrow('passkey approval of that version');
    ask('loosen', 3);
    attachGuardrail(db, { guardrail: looser, target: 'fmt', parameters: { why: 'approved' } }, 'loosen', T);
    expect(db.prepare("SELECT approved_by, approval FROM guardrail_attachments WHERE guardrail_version = 3").get()).toEqual({ approved_by: 'human', approval: 'loosen' });
    expect(() => db.prepare('DELETE FROM guardrail_attachments').run()).toThrow('only ever added');
    expect(() => db.prepare("INSERT INTO guardrail_attachments (guardrail_lineage, guardrail_version, target_lineage, supersedes, attached_at) VALUES ('spend', 1, 'other', ?, ?)").run(first, T)).toThrow('same guardrail on the same target');
  });
});
