/**
 * The project database (`.aas/state.db`, decision log §32). Every invariant the catalogue marks **D** is a
 * constraint or trigger here, so the database itself refuses a violation even if code above it is wrong.
 * Forward-only; never edit a shipped migration (docs/specs/migrations.md).
 */
export const PROJECT_MIGRATIONS: readonly { version: number; name: string; sql: string }[] = [
  {
    version: 1,
    name: 'wall',
    sql: `
CREATE TABLE manifest_versions (
  lineage TEXT NOT NULL,
  version INTEGER NOT NULL CHECK (version >= 1),
  kind TEXT NOT NULL CHECK (kind IN ('sentinel','project','factory','supervisor','task_group_template',
    'agent','skill','tool','benchmark','guardrail','model_profile')),            -- invariant 16
  content_hash TEXT NOT NULL CHECK (length(content_hash) = 64),
  body TEXT NOT NULL,
  registered_at TEXT NOT NULL,
  origin TEXT NOT NULL DEFAULT 'local' CHECK (origin IN ('release','human','factory','local','library')),  -- who vouches for it
  source_library TEXT,                                                           -- the install it came from, for origin 'library' (§30)
  approved_by TEXT,                                                              -- the key that signed it, for release or human
  PRIMARY KEY (lineage, version),
  CHECK ((origin = 'library') = (source_library IS NOT NULL))
) STRICT;
-- Invariant 10: protected kinds come only from a trust root the human chose (a release key or their own
-- key), never drafted by the factory or approved by the Sentinel itself.
-- The key that signed it must be one the database holds: a release key in the newest accepted key set, in
-- force when it is registered, or a signing key the human enrolled with a passkey (decision log §53).
CREATE TRIGGER manifest_versions_protected BEFORE INSERT ON manifest_versions
  WHEN NEW.kind IN ('sentinel','project','factory') AND NOT (
    (NEW.origin = 'human' AND EXISTS (SELECT 1 FROM trust_human_keys WHERE key = NEW.approved_by))
    OR (NEW.origin = 'release' AND EXISTS (SELECT 1 FROM trust_release_keys r JOIN trust_keysets k ON k.sequence = r.sequence
      WHERE r.key = NEW.approved_by AND k.sequence = (SELECT MAX(sequence) FROM trust_keysets) AND NEW.registered_at < k.expires_at)))
  BEGIN SELECT RAISE(ABORT, 'a protected manifest comes only from a trust root'); END;
CREATE TRIGGER manifest_versions_immutable BEFORE UPDATE ON manifest_versions
  BEGIN SELECT RAISE(ABORT, 'manifest versions never change'); END;
CREATE TRIGGER manifest_versions_kept BEFORE DELETE ON manifest_versions
  BEGIN SELECT RAISE(ABORT, 'manifest versions are never deleted; retire them'); END;
CREATE TRIGGER manifest_versions_no_replace BEFORE INSERT ON manifest_versions
  WHEN EXISTS (SELECT 1 FROM manifest_versions WHERE lineage = NEW.lineage AND version = NEW.version)
  BEGIN SELECT RAISE(ABORT, 'manifest versions never change'); END;
CREATE TRIGGER manifest_lineage_one_kind BEFORE INSERT ON manifest_versions
  WHEN EXISTS (SELECT 1 FROM manifest_versions WHERE lineage = NEW.lineage AND kind <> NEW.kind)
  BEGIN SELECT RAISE(ABORT, 'a lineage has one kind'); END;

CREATE TABLE contracts (
  id TEXT PRIMARY KEY,
  kind TEXT NOT NULL CHECK (kind IN ('root','supervision','task','factory')),
  parent TEXT REFERENCES contracts(id),
  supersedes TEXT UNIQUE REFERENCES contracts(id),                                -- supersession is linear
  issued_at TEXT NOT NULL,
  expires_at TEXT,
  terms_hash TEXT NOT NULL CHECK (length(terms_hash) = 64),
  body TEXT NOT NULL,
  -- invariant 5: a root grant has no parent and never expires; every other contract has both
  CHECK ((kind = 'root' AND parent IS NULL AND expires_at IS NULL)
      OR (kind <> 'root' AND parent IS NOT NULL AND expires_at IS NOT NULL AND expires_at > issued_at))
) STRICT;
CREATE TRIGGER contracts_immutable BEFORE UPDATE ON contracts
  BEGIN SELECT RAISE(ABORT, 'contracts never change; supersede them'); END;
CREATE TRIGGER contracts_kept BEFORE DELETE ON contracts
  BEGIN SELECT RAISE(ABORT, 'contracts are never deleted'); END;
-- INSERT OR REPLACE deletes without firing delete triggers; refuse any insert onto an existing key.
CREATE TRIGGER contracts_no_replace BEFORE INSERT ON contracts
  WHEN EXISTS (SELECT 1 FROM contracts WHERE id = NEW.id)
  BEGIN SELECT RAISE(ABORT, 'contracts never change; supersede them'); END;

CREATE TABLE contract_status_changes (
  id INTEGER PRIMARY KEY,
  contract TEXT NOT NULL REFERENCES contracts(id),
  status TEXT NOT NULL CHECK (status IN ('suspended','superseded','expired','revoked','fulfilled','reinstated')),
  at TEXT NOT NULL,
  cause TEXT NOT NULL
) STRICT;
CREATE TRIGGER status_changes_append_only_u BEFORE UPDATE ON contract_status_changes
  BEGIN SELECT RAISE(ABORT, 'status changes are append-only'); END;
CREATE TRIGGER status_changes_append_only_d BEFORE DELETE ON contract_status_changes
  BEGIN SELECT RAISE(ABORT, 'status changes are append-only'); END;
CREATE TRIGGER status_changes_no_replace BEFORE INSERT ON contract_status_changes
  WHEN EXISTS (SELECT 1 FROM contract_status_changes WHERE id = NEW.id)
  BEGIN SELECT RAISE(ABORT, 'status changes are append-only'); END;

CREATE TABLE grant_lines (
  contract TEXT NOT NULL REFERENCES contracts(id),
  lineage TEXT NOT NULL,
  version INTEGER NOT NULL,
  kind TEXT NOT NULL CHECK (kind IN ('agent','skill','tool','benchmark')),      -- invariant 9
  constraints TEXT NOT NULL,
  content_hash TEXT NOT NULL CHECK (length(content_hash) = 64),
  PRIMARY KEY (contract, lineage, version),
  FOREIGN KEY (lineage, version) REFERENCES manifest_versions(lineage, version)
) STRICT;
CREATE TRIGGER grant_lines_kind_matches BEFORE INSERT ON grant_lines
  WHEN NEW.kind <> (SELECT kind FROM manifest_versions WHERE lineage = NEW.lineage AND version = NEW.version)
  BEGIN SELECT RAISE(ABORT, 'a grant line must name the manifest''s own kind'); END;
-- A grant line exists only as part of its contract's signed award: the same version and content hash must
-- appear in the stored contract's grants, and match the manifest version it names.
CREATE TRIGGER grant_lines_signed BEFORE INSERT ON grant_lines
  WHEN NOT EXISTS (SELECT 1 FROM contracts c, json_each(c.body, '$.contract.grants') g
      WHERE c.id = NEW.contract AND json_extract(g.value, '$.lineage') = NEW.lineage
        AND json_extract(g.value, '$.version') = NEW.version AND json_extract(g.value, '$.contentHash') = NEW.content_hash)
    OR NEW.content_hash <> (SELECT content_hash FROM manifest_versions WHERE lineage = NEW.lineage AND version = NEW.version)
  BEGIN SELECT RAISE(ABORT, 'a grant line must be part of its contract''s signed award'); END;
CREATE TRIGGER grant_lines_immutable_u BEFORE UPDATE ON grant_lines
  BEGIN SELECT RAISE(ABORT, 'grant lines are part of a signed contract and never change'); END;
CREATE TRIGGER grant_lines_immutable_d BEFORE DELETE ON grant_lines
  BEGIN SELECT RAISE(ABORT, 'grant lines are part of a signed contract and never change'); END;
CREATE TRIGGER grant_lines_no_replace BEFORE INSERT ON grant_lines
  WHEN EXISTS (SELECT 1 FROM grant_lines WHERE contract = NEW.contract AND lineage = NEW.lineage AND version = NEW.version)
  BEGIN SELECT RAISE(ABORT, 'grant lines are part of a signed contract and never change'); END;

CREATE TABLE task_groups (
  id TEXT PRIMARY KEY,
  parent TEXT REFERENCES task_groups(id),
  supervision_contract TEXT NOT NULL REFERENCES contracts(id),
  supervisor TEXT NOT NULL CHECK (length(supervisor) > 0),                       -- its supervisor instance
  template_lineage TEXT,                                                         -- the template it was made from (§12)
  template_version INTEGER,
  completion TEXT NOT NULL CHECK (completion IN ('terminal','standing')),
  deadline TEXT,
  lease_expires_at TEXT,
  state TEXT NOT NULL CHECK (state IN ('proposed','active','waiting','needs_you','succeeded','failed','ended','reaped')),
  -- invariant 8 and §30: only groups stand; a standing group has a lease and can never succeed or fail
  CHECK ((completion = 'terminal' AND deadline IS NOT NULL AND lease_expires_at IS NULL)
      OR (completion = 'standing' AND lease_expires_at IS NOT NULL AND deadline IS NULL
          AND state NOT IN ('succeeded','failed')))
) STRICT;

CREATE TRIGGER task_groups_supervised BEFORE INSERT ON task_groups
  WHEN (SELECT kind FROM contracts WHERE id = NEW.supervision_contract) IS NOT 'supervision'
  BEGIN SELECT RAISE(ABORT, 'a task group is held under a supervision contract'); END;

-- Why a group stopped (§13). A group reaches a final state only with its ending recorded, and never leaves it.
CREATE TABLE group_endings (
  group_id TEXT PRIMARY KEY REFERENCES task_groups(id),
  how TEXT NOT NULL CHECK (how IN ('succeeded','failed','ended','reaped')),
  reason TEXT NOT NULL CHECK (reason IN ('goals_met','goals_unmet','deadline','not_renewed','purpose_moot','parent_ended',
    'project_cleared','futility','rogue','budget','authority_violation','stopped_by_human')),
  at TEXT NOT NULL,
  CHECK ((how = 'succeeded') = (reason = 'goals_met'))
) STRICT;
CREATE TRIGGER group_endings_final BEFORE UPDATE ON group_endings
  BEGIN SELECT RAISE(ABORT, 'a group ending is final'); END;
CREATE TRIGGER task_groups_end_with_reason BEFORE UPDATE OF state ON task_groups
  WHEN NEW.state IN ('succeeded','failed','ended','reaped')
    AND (SELECT how FROM group_endings WHERE group_id = NEW.id) IS NOT NEW.state
  BEGIN SELECT RAISE(ABORT, 'a group ends only with its ending recorded'); END;
CREATE TRIGGER task_groups_final BEFORE UPDATE ON task_groups
  WHEN OLD.state IN ('succeeded','failed','ended','reaped')
  BEGIN SELECT RAISE(ABORT, 'an ended group never changes'); END;

-- Each renewal of a standing group's lease, and who renewed it: a run of automatic renewals is bounded
-- (founder ruling, decision log §53). Append-only.
CREATE TABLE group_renewals (
  seq INTEGER PRIMARY KEY AUTOINCREMENT,
  group_id TEXT NOT NULL REFERENCES task_groups(id),
  contract TEXT NOT NULL REFERENCES contracts(id),
  by TEXT NOT NULL CHECK (by IN ('auto','human')),
  at TEXT NOT NULL
) STRICT;
CREATE TRIGGER group_renewals_append_only_u BEFORE UPDATE ON group_renewals
  BEGIN SELECT RAISE(ABORT, 'renewals are append-only'); END;
CREATE TRIGGER group_renewals_append_only_d BEFORE DELETE ON group_renewals
  BEGIN SELECT RAISE(ABORT, 'renewals are append-only'); END;

-- Every manifest version a group uses, pinned until it renews (§26).
CREATE TABLE group_pins (
  group_id TEXT NOT NULL REFERENCES task_groups(id),
  lineage TEXT NOT NULL,
  version INTEGER NOT NULL,
  PRIMARY KEY (group_id, lineage),
  FOREIGN KEY (lineage, version) REFERENCES manifest_versions(lineage, version)
) STRICT;

CREATE TABLE tasks (
  id TEXT PRIMARY KEY,
  group_id TEXT NOT NULL REFERENCES task_groups(id),                             -- invariant 8: every task in one group
  slot TEXT,
  purpose TEXT NOT NULL,
  criteria TEXT NOT NULL CHECK (json_valid(criteria) AND json_type(criteria) = 'array' AND json_array_length(criteria) >= 1),
  created_by TEXT NOT NULL CHECK (length(created_by) > 0),
  state TEXT NOT NULL CHECK (state IN ('proposed','active','waiting','needs_you','succeeded','failed','cancelled','reaped'))
) STRICT;
-- "cancelled" exists only with a cancellation row, and a task in a final state never changes (§30).
CREATE TABLE task_cancellations (
  task TEXT PRIMARY KEY REFERENCES tasks(id),
  by TEXT NOT NULL CHECK (length(by) > 0),
  reason TEXT NOT NULL CHECK (length(reason) > 0),
  at TEXT NOT NULL
) STRICT;
CREATE TRIGGER tasks_cancelled_with_reason BEFORE UPDATE OF state ON tasks
  WHEN NEW.state = 'cancelled' AND NOT EXISTS (SELECT 1 FROM task_cancellations WHERE task = NEW.id)
  BEGIN SELECT RAISE(ABORT, 'a task is cancelled only with its cancellation recorded'); END;
CREATE TRIGGER tasks_final BEFORE UPDATE ON tasks
  WHEN OLD.state IN ('succeeded','failed','cancelled','reaped')
  BEGIN SELECT RAISE(ABORT, 'a finished task never changes'); END;

CREATE TABLE agents (
  id TEXT PRIMARY KEY,
  task TEXT NOT NULL UNIQUE REFERENCES tasks(id)                                 -- invariant 8: one task per agent
) STRICT;

CREATE TABLE attempts (
  id TEXT PRIMARY KEY,
  task TEXT NOT NULL REFERENCES tasks(id),
  number INTEGER NOT NULL CHECK (number >= 1),
  agent TEXT,                                                                    -- lineage@version of its agent
  state TEXT NOT NULL CHECK (state IN ('live','ended')),
  started_at TEXT NOT NULL,
  ended_at TEXT,
  outcome TEXT CHECK (outcome IN ('succeeded','failed_retryable','failed_final','guard_blocked','policy_violation','reaped')),
  CHECK ((state = 'live' AND ended_at IS NULL AND outcome IS NULL) OR (state = 'ended' AND ended_at IS NOT NULL AND outcome IS NOT NULL)),
  UNIQUE (task, number)
) STRICT;
CREATE UNIQUE INDEX one_live_attempt_per_task ON attempts(task) WHERE state = 'live';  -- invariant 8
CREATE TRIGGER attempts_end_once BEFORE UPDATE ON attempts
  WHEN OLD.state = 'ended' OR NEW.id <> OLD.id OR NEW.task <> OLD.task OR NEW.number <> OLD.number OR NEW.started_at <> OLD.started_at
  BEGIN SELECT RAISE(ABORT, 'an attempt only ever goes from live to ended'); END;
CREATE TRIGGER attempts_no_replace BEFORE INSERT ON attempts
  WHEN EXISTS (SELECT 1 FROM attempts WHERE id = NEW.id)
  BEGIN SELECT RAISE(ABORT, 'attempts are never replaced'); END;

-- Evidence about a group's work (§17, §30): only what the Sentinel observed or the harness recorded can
-- corroborate a goal; the agent's own account never does. Append-only.
CREATE TABLE evidence (
  id TEXT PRIMARY KEY,
  group_id TEXT NOT NULL REFERENCES task_groups(id),
  task TEXT REFERENCES tasks(id),
  provenance TEXT NOT NULL CHECK (provenance IN ('observed','harness','agent')),
  kind TEXT NOT NULL CHECK (kind IN ('test_result','artefact_hash','gateway_log','token_use','harness_record','human_judgement','summary')),
  ref TEXT NOT NULL,
  at TEXT NOT NULL
) STRICT;
CREATE TRIGGER evidence_append_only_u BEFORE UPDATE ON evidence
  BEGIN SELECT RAISE(ABORT, 'evidence is append-only'); END;
CREATE TRIGGER evidence_append_only_d BEFORE DELETE ON evidence
  BEGIN SELECT RAISE(ABORT, 'evidence is append-only'); END;
-- A goal's assessment, linked to its proof; the latest one for each goal counts. Append-only.
-- Laya's judgements (catalogue "Judgement"; §15, §39, §40): raw and reusable, each tied to the evidence it
-- read and the engine that read it. Probabilities in parts per million (§43). Out of distribution means no
-- answer and an escalation instead (fails safe).
CREATE TABLE judgements (
  id TEXT PRIMARY KEY,
  subject TEXT NOT NULL CHECK (json_valid(subject) AND json_type(subject) = 'object'),
  question TEXT NOT NULL CHECK (question IN ('completion','grant','dedup')),
  engine_build TEXT NOT NULL CHECK (length(engine_build) > 0),
  calibration TEXT NOT NULL CHECK (length(calibration) > 0),
  evidence TEXT NOT NULL CHECK (json_valid(evidence) AND json_type(evidence) = 'array' AND json_array_length(evidence) >= 1),
  input_tokens INTEGER NOT NULL CHECK (input_tokens BETWEEN 0 AND 512),
  input_sha256 TEXT CHECK (input_sha256 IS NULL OR length(input_sha256) = 64),   -- exactly what the engine read
  cut INTEGER NOT NULL DEFAULT 0 CHECK (cut IN (0, 1)),                           -- whether any field was cut
  out_of_distribution INTEGER NOT NULL CHECK (out_of_distribution IN (0, 1)),
  p_true_ppm INTEGER CHECK (p_true_ppm BETWEEN 0 AND 1000000),
  escalated_to TEXT REFERENCES approval_requests(id),
  at TEXT NOT NULL,
  CHECK ((out_of_distribution = 1) = (p_true_ppm IS NULL)),
  CHECK (out_of_distribution = 0 OR escalated_to IS NOT NULL)
) STRICT;
CREATE TRIGGER judgements_kept_u BEFORE UPDATE ON judgements
  BEGIN SELECT RAISE(ABORT, 'a judgement never changes'); END;
CREATE TRIGGER judgements_kept_d BEFORE DELETE ON judgements
  BEGIN SELECT RAISE(ABORT, 'a judgement never changes'); END;

-- A group whose renewal is the human's alone (§40: Laya flagged its grant, or could not judge it).
CREATE TABLE group_holds (
  group_id TEXT PRIMARY KEY REFERENCES task_groups(id),
  reason TEXT NOT NULL CHECK (length(reason) > 0),
  at TEXT NOT NULL
) STRICT;
CREATE TRIGGER group_holds_kept_u BEFORE UPDATE ON group_holds
  BEGIN SELECT RAISE(ABORT, 'a hold stays'); END;
CREATE TRIGGER group_holds_kept_d BEFORE DELETE ON group_holds
  BEGIN SELECT RAISE(ABORT, 'a hold stays'); END;

-- Housekeeping merges (§16, §39): Laya judged a new task the same as live work; the merge can be undone.
CREATE TABLE task_merges (
  task TEXT PRIMARY KEY REFERENCES tasks(id),
  into_task TEXT NOT NULL REFERENCES tasks(id),
  group_id TEXT NOT NULL REFERENCES task_groups(id),
  purpose TEXT NOT NULL,
  criteria TEXT NOT NULL CHECK (json_valid(criteria)),
  slot TEXT,
  at TEXT NOT NULL,
  undone_by TEXT REFERENCES tasks(id)
) STRICT;
CREATE TRIGGER task_merges_undo_once BEFORE UPDATE ON task_merges
  WHEN OLD.undone_by IS NOT NULL OR NEW.task IS NOT OLD.task OR NEW.into_task IS NOT OLD.into_task OR NEW.purpose IS NOT OLD.purpose OR NEW.criteria IS NOT OLD.criteria OR NEW.slot IS NOT OLD.slot OR NEW.at IS NOT OLD.at
  BEGIN SELECT RAISE(ABORT, 'a merge is undone once, and otherwise never changes'); END;
CREATE TRIGGER task_merges_kept BEFORE DELETE ON task_merges
  BEGIN SELECT RAISE(ABORT, 'a merge is undone, not deleted'); END;

CREATE TABLE goal_assessments (
  seq INTEGER PRIMARY KEY AUTOINCREMENT,
  group_id TEXT NOT NULL REFERENCES task_groups(id),
  goal TEXT NOT NULL,
  at TEXT NOT NULL,
  passed INTEGER NOT NULL CHECK (passed IN (0, 1)),
  corroborated_by TEXT NOT NULL CHECK (json_valid(corroborated_by) AND json_type(corroborated_by) = 'array')
) STRICT;
CREATE TRIGGER goal_assessments_append_only_u BEFORE UPDATE ON goal_assessments
  BEGIN SELECT RAISE(ABORT, 'assessments are append-only'); END;
CREATE TRIGGER goal_assessments_append_only_d BEFORE DELETE ON goal_assessments
  BEGIN SELECT RAISE(ABORT, 'assessments are append-only'); END;

-- Prices the human approved for each model (decision log §53): spend is usage times this price, and a
-- model with no approved price cannot be used. A new price replaces the old for later use.
CREATE TABLE model_prices (
  seq INTEGER PRIMARY KEY AUTOINCREMENT,
  model TEXT NOT NULL CHECK (length(model) > 0),
  currency TEXT NOT NULL CHECK (length(currency) = 3),
  input_per_mtok INTEGER NOT NULL CHECK (input_per_mtok >= 0),                   -- micro-units per million tokens
  output_per_mtok INTEGER NOT NULL CHECK (output_per_mtok >= 0),
  approved_by TEXT NOT NULL CHECK (length(approved_by) > 0),
  at TEXT NOT NULL
) STRICT;
CREATE TRIGGER model_prices_append_only_u BEFORE UPDATE ON model_prices
  BEGIN SELECT RAISE(ABORT, 'prices are append-only'); END;
CREATE TRIGGER model_prices_append_only_d BEFORE DELETE ON model_prices
  BEGIN SELECT RAISE(ABORT, 'prices are append-only'); END;

-- The spend ledger (§18, §32): one entry per model request, from the usage the provider reported. Spend is
-- always summed from here, never kept as a counter. Append-only.
CREATE TABLE spend_entries (
  seq INTEGER PRIMARY KEY AUTOINCREMENT,
  attempt TEXT NOT NULL REFERENCES attempts(id),
  model TEXT NOT NULL,
  input_tokens INTEGER NOT NULL CHECK (input_tokens >= 0),
  output_tokens INTEGER NOT NULL CHECK (output_tokens >= 0),
  cost INTEGER NOT NULL CHECK (cost >= 0),                                       -- micro-units
  currency TEXT NOT NULL CHECK (length(currency) = 3),
  at TEXT NOT NULL
) STRICT;
CREATE TRIGGER spend_entries_append_only_u BEFORE UPDATE ON spend_entries
  BEGIN SELECT RAISE(ABORT, 'the spend ledger is append-only'); END;
CREATE TRIGGER spend_entries_append_only_d BEFORE DELETE ON spend_entries
  BEGIN SELECT RAISE(ABORT, 'the spend ledger is append-only'); END;

-- A handoff passes artefacts from one attempt to another task in the same group: never the task itself or
-- its token (§17). The receiving attempt gets its own contract and tokens.
CREATE TABLE handoffs (
  id TEXT PRIMARY KEY,
  group_id TEXT NOT NULL REFERENCES task_groups(id),
  from_attempt TEXT NOT NULL REFERENCES attempts(id),
  to_task TEXT NOT NULL REFERENCES tasks(id),
  artefacts TEXT NOT NULL CHECK (json_valid(artefacts) AND json_type(artefacts) = 'array' AND json_array_length(artefacts) >= 1),
  at TEXT NOT NULL
) STRICT;
CREATE TRIGGER handoffs_within_group BEFORE INSERT ON handoffs
  WHEN (SELECT t.group_id FROM attempts a JOIN tasks t ON t.id = a.task WHERE a.id = NEW.from_attempt) IS NOT NEW.group_id
    OR (SELECT group_id FROM tasks WHERE id = NEW.to_task) IS NOT NEW.group_id
    OR (SELECT task FROM attempts WHERE id = NEW.from_attempt) = NEW.to_task
  BEGIN SELECT RAISE(ABORT, 'a handoff passes artefacts to another task in the same group'); END;
CREATE TRIGGER handoffs_final_u BEFORE UPDATE ON handoffs
  BEGIN SELECT RAISE(ABORT, 'a handoff never changes'); END;
CREATE TRIGGER handoffs_final_d BEFORE DELETE ON handoffs
  BEGIN SELECT RAISE(ABORT, 'a handoff never changes'); END;

CREATE TABLE tokens (
  nonce TEXT PRIMARY KEY,                                                        -- invariant 7: single use
  contract TEXT NOT NULL REFERENCES contracts(id),
  attempt TEXT NOT NULL REFERENCES attempts(id),
  tool TEXT NOT NULL CHECK (length(tool) > 0),                                   -- the tool version this token runs
  scope_hash TEXT NOT NULL CHECK (length(scope_hash) = 64),
  issued_at TEXT NOT NULL,
  expires_at TEXT NOT NULL CHECK (expires_at > issued_at),
  redeemed_at TEXT
) STRICT;
CREATE TRIGGER tokens_redeem_once BEFORE UPDATE ON tokens
  WHEN OLD.redeemed_at IS NOT NULL OR NEW.nonce <> OLD.nonce OR NEW.contract <> OLD.contract
    OR NEW.attempt <> OLD.attempt OR NEW.tool <> OLD.tool OR NEW.scope_hash <> OLD.scope_hash OR NEW.issued_at <> OLD.issued_at
    OR NEW.expires_at <> OLD.expires_at OR NEW.redeemed_at IS NULL
  BEGIN SELECT RAISE(ABORT, 'a token is redeemed once and never otherwise changed'); END;
CREATE TRIGGER tokens_kept BEFORE DELETE ON tokens
  WHEN OLD.expires_at > strftime('%Y-%m-%dT%H:%M:%fZ', 'now', '-1 hour')       -- pruned only well past expiry
  BEGIN SELECT RAISE(ABORT, 'tokens are kept until pruned by retention'); END;
CREATE TRIGGER tokens_no_replace BEFORE INSERT ON tokens
  WHEN EXISTS (SELECT 1 FROM tokens WHERE nonce = NEW.nonce)
  BEGIN SELECT RAISE(ABORT, 'a token nonce is used once'); END;
CREATE TRIGGER tokens_task_contracts_only BEFORE INSERT ON tokens
  WHEN (SELECT kind FROM contracts WHERE id = NEW.contract) IS NOT 'task'
  BEGIN SELECT RAISE(ABORT, 'tokens are issued only under task contracts'); END;

CREATE TABLE revocations (
  id TEXT PRIMARY KEY,
  target_kind TEXT NOT NULL CHECK (target_kind IN ('contract','manifest','approval','key')),
  target TEXT NOT NULL,
  revoked_at TEXT NOT NULL,
  revoked_by TEXT NOT NULL,
  reason TEXT NOT NULL,
  for_cause INTEGER NOT NULL CHECK (for_cause IN (0, 1)),
  authority_hash TEXT CHECK (authority_hash IS NULL OR length(authority_hash) = 64),
  CHECK ((for_cause = 1) = (authority_hash IS NOT NULL))
) STRICT;
CREATE TRIGGER revocations_append_only_u BEFORE UPDATE ON revocations
  BEGIN SELECT RAISE(ABORT, 'revocations are append-only'); END;
CREATE TRIGGER revocations_append_only_d BEFORE DELETE ON revocations
  BEGIN SELECT RAISE(ABORT, 'revocations are append-only'); END;
CREATE TRIGGER revocations_no_replace BEFORE INSERT ON revocations
  WHEN EXISTS (SELECT 1 FROM revocations WHERE id = NEW.id)
  BEGIN SELECT RAISE(ABORT, 'revocations are append-only'); END;

CREATE TABLE guardrail_attachments (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  guardrail_lineage TEXT NOT NULL,
  guardrail_version INTEGER NOT NULL DEFAULT 1 CHECK (guardrail_version >= 1),
  target_lineage TEXT NOT NULL,
  parameters TEXT NOT NULL DEFAULT '{}' CHECK (json_valid(parameters)),
  supersedes INTEGER REFERENCES guardrail_attachments(id),                       -- a newer version on the same target
  approved_by TEXT NOT NULL DEFAULT 'sentinel' CHECK (approved_by IN ('sentinel','human')),
  body TEXT NOT NULL DEFAULT '{}' CHECK (json_valid(body)),                     -- the guardrail itself, to compare the next against
  approval TEXT REFERENCES approvals(request),                                   -- the human's passkey approval, for a loosening
  attached_at TEXT NOT NULL,
  UNIQUE (guardrail_lineage, guardrail_version, target_lineage, parameters),
  CHECK ((approved_by = 'human') = (approval IS NOT NULL))
) STRICT;
CREATE TRIGGER guardrails_human_approved BEFORE INSERT ON guardrail_attachments
  WHEN NEW.approval IS NOT NULL AND NOT EXISTS (SELECT 1 FROM approvals a JOIN approval_requests r ON r.id = a.request WHERE a.request = NEW.approval
    AND a.decision = 'approve' AND json_extract(r.body, '$.subject.ask') = 'loosen guardrail'
    AND json_extract(r.body, '$.subject.guardrail') = NEW.guardrail_lineage AND json_extract(r.body, '$.subject.version') = NEW.guardrail_version)
  BEGIN SELECT RAISE(ABORT, 'a looser guardrail needs your passkey approval of that version'); END;
CREATE TRIGGER guardrails_supersede_own BEFORE INSERT ON guardrail_attachments
  WHEN NEW.supersedes IS NOT NULL AND NOT EXISTS (SELECT 1 FROM guardrail_attachments
    WHERE id = NEW.supersedes AND guardrail_lineage = NEW.guardrail_lineage AND target_lineage = NEW.target_lineage AND guardrail_version < NEW.guardrail_version)
  BEGIN SELECT RAISE(ABORT, 'an attachment supersedes only an older version of the same guardrail on the same target'); END;
CREATE TRIGGER guardrails_only_added_u BEFORE UPDATE ON guardrail_attachments
  BEGIN SELECT RAISE(ABORT, 'guardrail attachments are only ever added'); END;   -- invariant 11
CREATE TRIGGER guardrails_only_added_d BEFORE DELETE ON guardrail_attachments
  BEGIN SELECT RAISE(ABORT, 'guardrail attachments are only ever added'); END;
CREATE TRIGGER guardrails_no_replace BEFORE INSERT ON guardrail_attachments
  WHEN EXISTS (SELECT 1 FROM guardrail_attachments WHERE id = NEW.id)
  BEGIN SELECT RAISE(ABORT, 'guardrail attachments are only ever added'); END;

-- The factory (§25, §26): a request names what may be drafted and its ceiling; a draft is someone else's;
-- an approval is a third party's (invariant 4). Only the Sentinel registers what is approved.
CREATE TABLE factory_requests (
  id TEXT PRIMARY KEY,
  requester TEXT NOT NULL CHECK (length(requester) > 0),
  kind TEXT NOT NULL CHECK (kind IN ('supervisor','task_group_template','agent','skill','tool','benchmark','guardrail','model_profile')),  -- invariant 10
  purpose TEXT NOT NULL,
  ceiling TEXT NOT NULL CHECK (json_valid(ceiling)),
  at TEXT NOT NULL
) STRICT;
CREATE TABLE drafts (
  id TEXT PRIMARY KEY,
  request TEXT NOT NULL REFERENCES factory_requests(id),
  drafter TEXT NOT NULL CHECK (length(drafter) > 0),
  lineage TEXT NOT NULL,
  version INTEGER NOT NULL,
  content_hash TEXT NOT NULL CHECK (length(content_hash) = 64),
  body TEXT NOT NULL,
  at TEXT NOT NULL
) STRICT;
CREATE TRIGGER drafts_not_by_requester BEFORE INSERT ON drafts
  WHEN NEW.drafter = (SELECT requester FROM factory_requests WHERE id = NEW.request)
  BEGIN SELECT RAISE(ABORT, 'the requester does not draft'); END;
CREATE TABLE draft_approvals (
  draft TEXT PRIMARY KEY REFERENCES drafts(id),
  approver TEXT NOT NULL CHECK (length(approver) > 0),
  at TEXT NOT NULL
) STRICT;
CREATE TRIGGER draft_approvals_third_party BEFORE INSERT ON draft_approvals
  WHEN NEW.approver IN (SELECT d.drafter FROM drafts d WHERE d.id = NEW.draft UNION SELECT r.requester FROM drafts d JOIN factory_requests r ON r.id = d.request WHERE d.id = NEW.draft)
  BEGIN SELECT RAISE(ABORT, 'the approver neither requested nor drafted it'); END;
CREATE TRIGGER drafts_final_u BEFORE UPDATE ON drafts BEGIN SELECT RAISE(ABORT, 'a draft never changes'); END;
CREATE TRIGGER draft_approvals_final_u BEFORE UPDATE ON draft_approvals BEGIN SELECT RAISE(ABORT, 'an approval never changes'); END;

CREATE TABLE audit_entries (
  seq INTEGER PRIMARY KEY CHECK (seq >= 1),
  prev_hash TEXT NOT NULL CHECK (length(prev_hash) = 64),
  entry_hash TEXT NOT NULL UNIQUE CHECK (length(entry_hash) = 64),
  at TEXT NOT NULL,
  body TEXT NOT NULL
) STRICT;
CREATE TRIGGER audit_append_only_u BEFORE UPDATE ON audit_entries
  BEGIN SELECT RAISE(ABORT, 'the audit log is append-only'); END;               -- invariant 15
CREATE TRIGGER audit_append_only_d BEFORE DELETE ON audit_entries
  BEGIN SELECT RAISE(ABORT, 'the audit log is append-only'); END;
CREATE TRIGGER audit_in_order BEFORE INSERT ON audit_entries
  WHEN NEW.seq <> COALESCE((SELECT MAX(seq) FROM audit_entries), 0) + 1
  BEGIN SELECT RAISE(ABORT, 'audit entries are appended in order'); END;

-- The fencing term: the highest leader term that has written here. A leader's writes carry its term, and a
-- write from an older term (a leader that was paused while another took over) is refused.
CREATE TABLE leader_fence (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  term INTEGER NOT NULL CHECK (term >= 1)
) STRICT;
CREATE TRIGGER leader_fence_never_falls BEFORE UPDATE ON leader_fence
  WHEN NEW.term < OLD.term
  BEGIN SELECT RAISE(ABORT, 'the fencing term never falls'); END;
CREATE TRIGGER leader_fence_kept BEFORE DELETE ON leader_fence
  BEGIN SELECT RAISE(ABORT, 'the fencing term never falls'); END;
CREATE TRIGGER audit_fenced BEFORE INSERT ON audit_entries
  WHEN json_extract(NEW.body, '$.term') IS NOT NULL
    AND json_extract(NEW.body, '$.term') < COALESCE((SELECT term FROM leader_fence WHERE id = 1), 0)
  BEGIN SELECT RAISE(ABORT, 'fenced: a newer leader has written since this one lost the lease'); END;

CREATE TABLE audit_checkpoints (
  sequence INTEGER PRIMARY KEY CHECK (sequence >= 1),
  head_seq INTEGER NOT NULL REFERENCES audit_entries(seq),
  head_hash TEXT NOT NULL,
  entry_count INTEGER NOT NULL CHECK (entry_count = head_seq),
  issued_at TEXT NOT NULL,
  signature TEXT NOT NULL
) STRICT;
CREATE TRIGGER checkpoints_append_only_u BEFORE UPDATE ON audit_checkpoints
  BEGIN SELECT RAISE(ABORT, 'checkpoints are append-only'); END;
CREATE TRIGGER checkpoints_append_only_d BEFORE DELETE ON audit_checkpoints
  BEGIN SELECT RAISE(ABORT, 'checkpoints are append-only'); END;
CREATE TRIGGER checkpoints_in_order BEFORE INSERT ON audit_checkpoints
  WHEN NEW.sequence <> COALESCE((SELECT MAX(sequence) FROM audit_checkpoints), 0) + 1
    OR NEW.head_seq < COALESCE((SELECT MAX(head_seq) FROM audit_checkpoints), 0)
  BEGIN SELECT RAISE(ABORT, 'checkpoints are appended in order and never move backwards'); END;

CREATE TABLE passkeys (
  id TEXT PRIMARY KEY,
  public_key TEXT NOT NULL,
  sign_count INTEGER NOT NULL CHECK (sign_count >= 0),
  registered_at TEXT NOT NULL
) STRICT;
CREATE TRIGGER passkeys_counter_rises BEFORE UPDATE ON passkeys
  WHEN NEW.id <> OLD.id OR NEW.public_key <> OLD.public_key OR NEW.registered_at <> OLD.registered_at
    OR (NEW.sign_count <= OLD.sign_count AND NOT (NEW.sign_count = 0 AND OLD.sign_count = 0))
  BEGIN SELECT RAISE(ABORT, 'a passkey keeps its key, and its counter only rises'); END;
CREATE TRIGGER passkeys_no_replace BEFORE INSERT ON passkeys
  WHEN EXISTS (SELECT 1 FROM passkeys WHERE id = NEW.id)
  BEGIN SELECT RAISE(ABORT, 'a passkey is registered once'); END;

CREATE TABLE approval_requests (
  id TEXT PRIMARY KEY,
  request_hash TEXT NOT NULL CHECK (length(request_hash) = 64),
  body TEXT NOT NULL,
  requested_at TEXT NOT NULL
) STRICT;
CREATE TRIGGER approval_requests_immutable_u BEFORE UPDATE ON approval_requests
  BEGIN SELECT RAISE(ABORT, 'an approval request never changes'); END;
CREATE TRIGGER approval_requests_immutable_d BEFORE DELETE ON approval_requests
  BEGIN SELECT RAISE(ABORT, 'an approval request never changes'); END;
CREATE TRIGGER approval_requests_no_replace BEFORE INSERT ON approval_requests
  WHEN EXISTS (SELECT 1 FROM approval_requests WHERE id = NEW.id)
  BEGIN SELECT RAISE(ABORT, 'an approval request never changes'); END;

CREATE TABLE approvals (
  request TEXT PRIMARY KEY REFERENCES approval_requests(id),                    -- decided once
  request_hash TEXT NOT NULL,
  decision TEXT NOT NULL CHECK (decision IN ('approve','deny')),
  decided_at TEXT NOT NULL,
  credential TEXT NOT NULL REFERENCES passkeys(id),
  sign_count INTEGER NOT NULL,
  signature TEXT NOT NULL,
  assertion TEXT NOT NULL                                                        -- the passkey's own proof
) STRICT;
CREATE TRIGGER approvals_match_request BEFORE INSERT ON approvals
  WHEN NEW.request_hash IS NOT (SELECT request_hash FROM approval_requests WHERE id = NEW.request)
  BEGIN SELECT RAISE(ABORT, 'a decision cites exactly the request it decides'); END;
CREATE TRIGGER approvals_once BEFORE INSERT ON approvals
  WHEN EXISTS (SELECT 1 FROM approvals WHERE request = NEW.request)
  BEGIN SELECT RAISE(ABORT, 'a request is decided once'); END;
CREATE TRIGGER approvals_final_u BEFORE UPDATE ON approvals
  BEGIN SELECT RAISE(ABORT, 'a decision is final'); END;
CREATE TRIGGER approvals_final_d BEFORE DELETE ON approvals
  BEGIN SELECT RAISE(ABORT, 'a decision is final'); END;

-- Trust roots the database holds (docs/security/trust-roots.md; invariant 10). A key set is accepted only
-- signed by a compiled-in root and newer than the last; a human signing key only with a passkey approval.
CREATE TABLE trust_keysets (
  sequence INTEGER PRIMARY KEY CHECK (sequence >= 1),
  body TEXT NOT NULL,
  signature TEXT NOT NULL,
  issued_at TEXT NOT NULL,
  expires_at TEXT NOT NULL,
  accepted_at TEXT NOT NULL
) STRICT;
CREATE TRIGGER trust_keysets_forward BEFORE INSERT ON trust_keysets
  WHEN NEW.sequence <= coalesce((SELECT MAX(sequence) FROM trust_keysets), 0)
  BEGIN SELECT RAISE(ABORT, 'a key set never rolls back'); END;
CREATE TRIGGER trust_keysets_kept_u BEFORE UPDATE ON trust_keysets
  BEGIN SELECT RAISE(ABORT, 'trust roots never change'); END;
CREATE TRIGGER trust_keysets_kept_d BEFORE DELETE ON trust_keysets
  BEGIN SELECT RAISE(ABORT, 'trust roots never change'); END;
CREATE TABLE trust_release_keys (
  sequence INTEGER NOT NULL REFERENCES trust_keysets(sequence),
  key TEXT NOT NULL,
  PRIMARY KEY (sequence, key)
) STRICT;
CREATE TRIGGER trust_release_keys_kept_u BEFORE UPDATE ON trust_release_keys
  BEGIN SELECT RAISE(ABORT, 'trust roots never change'); END;
CREATE TRIGGER trust_release_keys_kept_d BEFORE DELETE ON trust_release_keys
  BEGIN SELECT RAISE(ABORT, 'trust roots never change'); END;
CREATE TABLE trust_human_keys (
  key TEXT PRIMARY KEY,
  request TEXT NOT NULL REFERENCES approvals(request),
  enrolled_at TEXT NOT NULL
) STRICT;
CREATE TRIGGER trust_human_keys_approved BEFORE INSERT ON trust_human_keys
  WHEN NOT EXISTS (SELECT 1 FROM approvals a JOIN approval_requests r ON r.id = a.request WHERE a.request = NEW.request AND a.decision = 'approve'
    AND json_extract(r.body, '$.subject.ask') = 'enrol signing key' AND json_extract(r.body, '$.subject.key') = NEW.key)
  BEGIN SELECT RAISE(ABORT, 'a signing key is enrolled only with your passkey approval of that key'); END;
CREATE TRIGGER trust_human_keys_kept_u BEFORE UPDATE ON trust_human_keys
  BEGIN SELECT RAISE(ABORT, 'trust roots never change'); END;

-- A manifest version taken out of use (§31): the living library drops it; the version itself is kept.
CREATE TABLE manifest_retirements (
  lineage TEXT NOT NULL,
  version INTEGER NOT NULL,
  at TEXT NOT NULL,
  by TEXT NOT NULL CHECK (by IN ('human','sentinel')),
  PRIMARY KEY (lineage, version),
  FOREIGN KEY (lineage, version) REFERENCES manifest_versions(lineage, version)
) STRICT;
CREATE TRIGGER manifest_retirements_kept_u BEFORE UPDATE ON manifest_retirements
  BEGIN SELECT RAISE(ABORT, 'a retirement stays'); END;
CREATE TRIGGER manifest_retirements_kept_d BEFORE DELETE ON manifest_retirements
  BEGIN SELECT RAISE(ABORT, 'a retirement stays'); END;

-- Each revision of the project's living library file (§31): what it held, by fingerprint.
CREATE TABLE library_revisions (
  revision INTEGER PRIMARY KEY CHECK (revision >= 1),
  content TEXT NOT NULL CHECK (length(content) = 64),                            -- the body's fingerprint, revision aside
  file_sha256 TEXT NOT NULL CHECK (length(file_sha256) = 64),
  at TEXT NOT NULL
) STRICT;
CREATE TRIGGER library_revisions_forward BEFORE INSERT ON library_revisions
  WHEN NEW.revision <> coalesce((SELECT MAX(revision) FROM library_revisions), 0) + 1
  BEGIN SELECT RAISE(ABORT, 'library revisions count up by one'); END;
CREATE TRIGGER library_revisions_kept_u BEFORE UPDATE ON library_revisions
  BEGIN SELECT RAISE(ABORT, 'a library revision never changes'); END;

-- Libraries installed into this project (catalogue "Library install"; §29, §30, §32).
CREATE TABLE library_installs (
  id TEXT PRIMARY KEY,
  library TEXT NOT NULL,
  revision INTEGER NOT NULL,
  release_version TEXT,
  file_sha256 TEXT NOT NULL CHECK (length(file_sha256) = 64),
  source TEXT NOT NULL CHECK (json_valid(source)),                               -- file, URL or git with its commit
  endorsed_by TEXT,                                                              -- the maker's key, if endorsed
  approval TEXT NOT NULL REFERENCES approvals(request),                          -- your install approval (invariant 13)
  root_contract TEXT NOT NULL,                                                   -- the superseding root grant
  results TEXT NOT NULL CHECK (json_valid(results) AND json_type(results) = 'array'),
  at TEXT NOT NULL
) STRICT;
CREATE TRIGGER library_installs_approved BEFORE INSERT ON library_installs
  WHEN NOT EXISTS (SELECT 1 FROM approvals a JOIN approval_requests r ON r.id = a.request WHERE a.request = NEW.approval
    AND a.decision = 'approve' AND json_extract(r.body, '$.subject.ask') = 'install library' AND json_extract(r.body, '$.subject.fileSha256') = NEW.file_sha256 AND json_extract(r.body, '$.subject.root') IS NOT NULL)
  BEGIN SELECT RAISE(ABORT, 'a library is installed only with your passkey approval of that exact file'); END;
CREATE TRIGGER manifest_versions_library_installed BEFORE INSERT ON manifest_versions
  WHEN NEW.origin = 'library' AND NOT EXISTS (SELECT 1 FROM library_installs WHERE id = NEW.source_library)
  BEGIN SELECT RAISE(ABORT, 'a library manifest comes only from a recorded, approved install'); END;
CREATE TRIGGER library_installs_kept_u BEFORE UPDATE ON library_installs
  BEGIN SELECT RAISE(ABORT, 'an install record never changes'); END;
CREATE TRIGGER library_installs_kept_d BEFORE DELETE ON library_installs
  BEGIN SELECT RAISE(ABORT, 'an install record never changes'); END;
-- Library files waiting for the human's install approval (the service installs them once approved).
CREATE TABLE pending_installs (
  request TEXT PRIMARY KEY REFERENCES approval_requests(id),
  text TEXT NOT NULL,
  source TEXT NOT NULL CHECK (json_valid(source)),
  at TEXT NOT NULL
) STRICT;
-- Trusted makers' keys (§59 ruling 2): trusted with a passkey approval naming the key.
CREATE TABLE trusted_makers (
  key TEXT PRIMARY KEY,
  request TEXT NOT NULL REFERENCES approvals(request),
  at TEXT NOT NULL
) STRICT;
CREATE TRIGGER trusted_makers_approved BEFORE INSERT ON trusted_makers
  WHEN NOT EXISTS (SELECT 1 FROM approvals a JOIN approval_requests r ON r.id = a.request WHERE a.request = NEW.request AND a.decision = 'approve'
    AND json_extract(r.body, '$.subject.trustMaker') = NEW.key)
  BEGIN SELECT RAISE(ABORT, 'a maker is trusted only with your passkey approval of their key'); END;
CREATE TRIGGER trusted_makers_kept_u BEFORE UPDATE ON trusted_makers
  BEGIN SELECT RAISE(ABORT, 'a trusted maker never changes'); END;

CREATE TABLE handled_requests (
  request TEXT PRIMARY KEY REFERENCES approval_requests(id),                    -- a decision acted on once
  at TEXT NOT NULL
) STRICT;
CREATE TRIGGER handled_requests_final_u BEFORE UPDATE ON handled_requests
  BEGIN SELECT RAISE(ABORT, 'a handled request stays handled'); END;
CREATE TRIGGER handled_requests_final_d BEFORE DELETE ON handled_requests
  BEGIN SELECT RAISE(ABORT, 'a handled request stays handled'); END;

CREATE TABLE approval_withdrawals (
  request TEXT PRIMARY KEY REFERENCES approval_requests(id),                    -- the asker ended first
  reason TEXT NOT NULL CHECK (length(reason) > 0),
  withdrawn_at TEXT NOT NULL
) STRICT;
CREATE TRIGGER approvals_not_withdrawn BEFORE INSERT ON approvals
  WHEN EXISTS (SELECT 1 FROM approval_withdrawals WHERE request = NEW.request)
  BEGIN SELECT RAISE(ABORT, 'a withdrawn request cannot be decided'); END;
CREATE TRIGGER withdrawals_undecided BEFORE INSERT ON approval_withdrawals
  WHEN EXISTS (SELECT 1 FROM approvals WHERE request = NEW.request)
  BEGIN SELECT RAISE(ABORT, 'a decided request cannot be withdrawn'); END;
CREATE TRIGGER withdrawals_final_u BEFORE UPDATE ON approval_withdrawals
  BEGIN SELECT RAISE(ABORT, 'a withdrawal is final'); END;
CREATE TRIGGER withdrawals_final_d BEFORE DELETE ON approval_withdrawals
  BEGIN SELECT RAISE(ABORT, 'a withdrawal is final'); END;
`,
  },
  {
    version: 2,
    name: 'passkeys revocable',
    sql: `
-- A passkey revoked by an approval from another (ASVS V6.4.4). The passkey's row and the decisions it made stay;
-- it can make no more. A revocation is final.
CREATE TABLE passkey_revocations (
  credential TEXT PRIMARY KEY REFERENCES passkeys(id),
  revoked_at TEXT NOT NULL
) STRICT;
CREATE TRIGGER passkey_revocations_final_u BEFORE UPDATE ON passkey_revocations
  BEGIN SELECT RAISE(ABORT, 'a passkey revocation is final'); END;
CREATE TRIGGER passkey_revocations_final_d BEFORE DELETE ON passkey_revocations
  BEGIN SELECT RAISE(ABORT, 'a passkey revocation is final'); END;
`,
  },
  {
    version: 3,
    name: 'group plans',
    sql: `
-- The tasks a group started from aas.yaml runs, and the agent that does them, as the human approved them
-- (decision log §73). Fixed once written: what runs is what was approved.
CREATE TABLE group_plans (
  group_id TEXT PRIMARY KEY REFERENCES task_groups(id),
  request TEXT NOT NULL,
  plan TEXT NOT NULL CHECK (json_valid(plan)),
  at TEXT NOT NULL
) STRICT;
CREATE TRIGGER group_plans_final_u BEFORE UPDATE ON group_plans
  BEGIN SELECT RAISE(ABORT, 'a group plan is fixed'); END;
CREATE TRIGGER group_plans_final_d BEFORE DELETE ON group_plans
  BEGIN SELECT RAISE(ABORT, 'a group plan is fixed'); END;
`,
  },
  {
    version: 4,
    name: 'prompt-cache spend',
    sql: `
-- Prompt-cache writes and reads, priced apart from uncached input (the first live run, decision log §82). A price
-- with no cache rates charges them at the most a provider asks; the ledger keeps the cached tokens of each request.
ALTER TABLE model_prices ADD COLUMN cache_write_per_mtok INTEGER CHECK (cache_write_per_mtok IS NULL OR cache_write_per_mtok >= 0);
ALTER TABLE model_prices ADD COLUMN cache_read_per_mtok INTEGER CHECK (cache_read_per_mtok IS NULL OR cache_read_per_mtok >= 0);
ALTER TABLE spend_entries ADD COLUMN cache_write_tokens INTEGER NOT NULL DEFAULT 0 CHECK (cache_write_tokens >= 0);
ALTER TABLE spend_entries ADD COLUMN cache_read_tokens INTEGER NOT NULL DEFAULT 0 CHECK (cache_read_tokens >= 0);
`,
  },
  {
    version: 5,
    name: 'attempt changes',
    sql: `
-- What each attempt changed in the folders it may write, for the console's diffs (decision log §87, con2): text on
-- both sides when small, otherwise null. A picture for a person to read; nothing decides on it. Removed with the project.
CREATE TABLE attempt_changes (
  attempt TEXT NOT NULL REFERENCES attempts(id),
  path TEXT NOT NULL CHECK (length(path) > 0),
  change TEXT NOT NULL CHECK (change IN ('added','modified','removed')),
  before TEXT,
  after TEXT,
  PRIMARY KEY (attempt, path)
) STRICT;
CREATE TRIGGER attempt_changes_final_u BEFORE UPDATE ON attempt_changes
  BEGIN SELECT RAISE(ABORT, 'an attempt''s changes are final'); END;
CREATE TRIGGER attempt_changes_final_d BEFORE DELETE ON attempt_changes
  BEGIN SELECT RAISE(ABORT, 'an attempt''s changes are final'); END;
`,
  },
  {
    version: 6,
    name: 'person decisions',
    sql: `
-- Routine work is decided by the person without a passkey (founder ruling, 2026-12-04): a start they asked for, the
-- agent's plan, a goal's judgement, ending a group, and renewing one with no new tools. Each decision names the
-- channel it came through. Authority still needs the passkey: everything else is decided only in approvals, whose
-- rows stay the passkey's proof. A request is decided once, here or there, never both.
CREATE TABLE person_decisions (
  request TEXT PRIMARY KEY REFERENCES approval_requests(id),                    -- decided once
  request_hash TEXT NOT NULL,
  decision TEXT NOT NULL CHECK (decision IN ('approve','deny')),
  channel TEXT NOT NULL CHECK (channel IN ('console','cli')),                  -- the entry point, never the request's word
  decided_at TEXT NOT NULL
) STRICT;
CREATE TRIGGER person_decisions_match_request BEFORE INSERT ON person_decisions
  WHEN NEW.request_hash IS NOT (SELECT request_hash FROM approval_requests WHERE id = NEW.request)
  BEGIN SELECT RAISE(ABORT, 'a decision cites exactly the request it decides'); END;
CREATE TRIGGER person_decisions_once BEFORE INSERT ON person_decisions
  WHEN EXISTS (SELECT 1 FROM person_decisions WHERE request = NEW.request) OR EXISTS (SELECT 1 FROM approvals WHERE request = NEW.request)
  BEGIN SELECT RAISE(ABORT, 'a request is decided once'); END;
CREATE TRIGGER approvals_not_person_decided BEFORE INSERT ON approvals
  WHEN EXISTS (SELECT 1 FROM person_decisions WHERE request = NEW.request)
  BEGIN SELECT RAISE(ABORT, 'a request is decided once'); END;
CREATE TRIGGER person_decisions_final_u BEFORE UPDATE ON person_decisions
  BEGIN SELECT RAISE(ABORT, 'a decision is final'); END;
CREATE TRIGGER person_decisions_final_d BEFORE DELETE ON person_decisions
  BEGIN SELECT RAISE(ABORT, 'a decision is final'); END;
CREATE TRIGGER person_decisions_not_withdrawn BEFORE INSERT ON person_decisions
  WHEN EXISTS (SELECT 1 FROM approval_withdrawals WHERE request = NEW.request)
  BEGIN SELECT RAISE(ABORT, 'a withdrawn request cannot be decided'); END;
DROP TRIGGER withdrawals_undecided;
CREATE TRIGGER withdrawals_undecided BEFORE INSERT ON approval_withdrawals
  WHEN EXISTS (SELECT 1 FROM approvals WHERE request = NEW.request) OR EXISTS (SELECT 1 FROM person_decisions WHERE request = NEW.request)
  BEGIN SELECT RAISE(ABORT, 'a decided request cannot be withdrawn'); END;
-- The only kinds a person decides without a passkey: a start the person asked for (requested by them and no one
-- else), the agent's plan, a goal's judgement, ending a group, and a renewal the person asked for that adds no tools.
-- A renewal the Sentinel raises is raised because the group may not renew itself (Laya flagged its grant, it holds
-- network, credentials or writes outside scratch, or it renewed itself too often): authority, so the passkey's.
CREATE TRIGGER person_decisions_routine BEFORE INSERT ON person_decisions
  WHEN NOT EXISTS (SELECT 1 FROM approval_requests r WHERE r.id = NEW.request AND (
      json_extract(r.body, '$.subject.ask') IN ('run plan', 'judge', 'end')
      OR (json_extract(r.body, '$.subject.ask') = 'start' AND json_extract(r.body, '$.requestedBy') = '{"human":true}')
      OR (json_extract(r.body, '$.subject.ask') = 'renew' AND json_extract(r.body, '$.requestedBy') = '{"human":true}' AND (json_type(r.body, '$.subject.grants') IS NULL
        OR (json_type(r.body, '$.subject.grants') = 'array' AND json_array_length(r.body, '$.subject.grants') = 0)))))
  BEGIN SELECT RAISE(ABORT, 'this needs your passkey: only routine work is decided without one'); END;
`,
  },
];
