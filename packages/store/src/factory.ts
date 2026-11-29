import type { DatabaseSync } from 'node:sqlite';
import type { Authority, Guardrail, Json, Timestamp, ToolManifest } from '@aas/core';
import { AasFailure, atLeastAsStrict, canonicalise, checkParties, decodeMoney, encodeMoney, isDraftable, strictParse, toolHash, validateDraft } from '@aas/core';
import { registerTool } from './tools.js';
import { audited } from './tx.js';

/**
 * The factory's records (decision log §25, §26; invariants 4, 10, 11). A request names a draftable kind and
 * a ceiling; a draft, by someone other than the requester, is validated by code against that ceiling; an
 * approval, by a third party, lets the Sentinel register it. Guardrails attach by reference and only tighten.
 */

export function openFactoryRequest(db: DatabaseSync, r: { id: string; requester: string; kind: string; purpose: string; ceiling: Authority }, at: Timestamp): void {
  if (!isDraftable(r.kind)) throw new AasFailure('denied.outside_authority', 'The factory never drafts a protected kind (invariant 10).', { kind: r.kind });
  audited(db, at, { event: 'factory.requested', request: r.id, requester: r.requester, kind: r.kind }, () => {
    db.prepare('INSERT INTO factory_requests (id, requester, kind, purpose, ceiling, at) VALUES (?, ?, ?, ?, ?, ?)').run(r.id, r.requester, r.kind, r.purpose, canonicalise(r.ceiling as unknown as Json), at);
  });
}

function requestRow(db: DatabaseSync, id: string): { requester: string; kind: string; ceiling: Authority } {
  const row = db.prepare('SELECT requester, kind, ceiling FROM factory_requests WHERE id = ?').get(id) as { requester: string; kind: string; ceiling: string } | undefined;
  if (row === undefined) throw new AasFailure('usage.invalid_argument', 'There is no such factory request.', { request: id });
  return { requester: row.requester, kind: row.kind, ceiling: strictParse(row.ceiling) as unknown as Authority };
}

/** Records a drafted tool, after code has checked it against the request's ceiling. */
export function submitDraft(db: DatabaseSync, d: { id: string; request: string; drafter: string; manifest: ToolManifest }, at: Timestamp): string {
  const req = requestRow(db, d.request);
  if (req.kind !== 'tool') throw new AasFailure('usage.invalid_argument', 'Only tool drafts are validated so far.', { kind: req.kind });
  checkParties(req.requester, d.drafter);
  validateDraft(d.manifest, req.ceiling);
  const hash = toolHash(d.manifest.spec);
  audited(db, at, { event: 'factory.drafted', draft: d.id, request: d.request, drafter: d.drafter, contentHash: hash }, () => {
    db.prepare('INSERT INTO drafts (id, request, drafter, lineage, version, content_hash, body, at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)')
      .run(d.id, d.request, d.drafter, d.manifest.lineage, d.manifest.version, hash, canonicalise(d.manifest as never), at);
  });
  return hash;
}

/**
 * A third party approves a draft, and the Sentinel registers it (the only path from a draft to a manifest
 * version). The stored draft must still match its hash.
 */
export function approveDraft(db: DatabaseSync, draft: string, approver: string, at: Timestamp): string {
  const row = db.prepare('SELECT d.drafter, d.content_hash, d.body, r.requester FROM drafts d JOIN factory_requests r ON r.id = d.request WHERE d.id = ?').get(draft) as { drafter: string; content_hash: string; body: string; requester: string } | undefined;
  if (row === undefined) throw new AasFailure('usage.invalid_argument', 'There is no such draft.', { draft });
  checkParties(row.requester, row.drafter, approver);
  const m = strictParse(row.body) as unknown as ToolManifest;
  if (toolHash(m.spec) !== row.content_hash) throw new AasFailure('integrity.hash_mismatch', 'The stored draft does not match its hash.', { draft });
  return audited(db, at, { event: 'factory.approved', draft, approver }, () => {
    db.prepare('INSERT INTO draft_approvals (draft, approver, at) VALUES (?, ?, ?)').run(draft, approver, at);
    return registerTool(db, m, at, { origin: 'factory', approvedBy: approver });
  });
}

const guardrailJson = (g: Guardrail): string => canonicalise({ ...g, limits: { ...g.limits, ...(g.limits.budget === undefined ? {} : { budget: encodeMoney(g.limits.budget) }) } } as unknown as Json);

function guardrailFrom(text: string): Guardrail {
  const raw = strictParse(text) as unknown as Omit<Guardrail, 'limits'> & { limits: Record<string, Json> };
  const { budget, ...rest } = raw.limits;
  return { ...raw, limits: { ...(rest as Guardrail['limits']), ...(budget === undefined ? {} : { budget: decodeMoney(budget) }) } };
}

/**
 * Attaches a guardrail version to a target (invariant 11): attachments are only ever added. A newer version
 * over one already attached must be at least as strict as the one stored, unless the human approved this
 * loosening with a passkey (`approval`, a request asking to 'loosen guardrail' for this exact version).
 */
export function attachGuardrail(db: DatabaseSync, a: { guardrail: Guardrail; target: string; parameters?: Json }, approval: string | undefined, at: Timestamp): number {
  const prior = db.prepare('SELECT id, guardrail_version, body FROM guardrail_attachments WHERE guardrail_lineage = ? AND target_lineage = ? ORDER BY guardrail_version DESC, id DESC LIMIT 1').get(a.guardrail.id, a.target) as { id: number; guardrail_version: number; body: string } | undefined;
  if (prior !== undefined) {
    if (a.guardrail.version <= prior.guardrail_version) throw new AasFailure('usage.invalid_argument', 'A guardrail is replaced only by a newer version.', { attached: prior.guardrail_version });
    if (!atLeastAsStrict(a.guardrail, guardrailFrom(prior.body)) && approval === undefined) throw new AasFailure('needs_approval.human_required', 'A looser guardrail needs the human\'s approval (invariant 11).', { guardrail: a.guardrail.id });
  }
  const by = approval === undefined ? 'sentinel' : 'human';
  return audited(db, at, { event: 'guardrail.attached', guardrail: a.guardrail.id, version: a.guardrail.version, target: a.target, by }, () => Number(db.prepare('INSERT INTO guardrail_attachments (guardrail_lineage, guardrail_version, target_lineage, parameters, supersedes, approved_by, body, approval, attached_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)')
    .run(a.guardrail.id, a.guardrail.version, a.target, canonicalise(a.parameters ?? {}), prior?.id ?? null, by, guardrailJson(a.guardrail), approval ?? null, at).lastInsertRowid));
}

/** The latest version of each guardrail the project has attached, for its living library (§31). */
export function projectGuardrails(db: DatabaseSync): Guardrail[] {
  const rows = db.prepare('SELECT g.body FROM guardrail_attachments g WHERE g.id = (SELECT h.id FROM guardrail_attachments h WHERE h.guardrail_lineage = g.guardrail_lineage ORDER BY h.guardrail_version DESC, h.id DESC LIMIT 1) ORDER BY g.guardrail_lineage').all() as { body: string }[];
  return rows.map((r) => guardrailFrom(r.body));
}

