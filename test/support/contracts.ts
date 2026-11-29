import type { DatabaseSync } from 'node:sqlite';
import type { AgentWritablePath, Authority, Contract, Goal, KeyCustody, Preset, Timestamp, ToolManifest } from '@aas/core';
import { NO_AUTHORITY, bind, canonicalPath, encodeMoney, money, signAward, timestamp, toolHash } from '@aas/core';
import { registerTool, saveContract } from '@aas/store';

/**
 * Seeds a project database with properly signed contracts for tests: a root grant, a supervision
 * contract, and one task contract per attempt (`task-<attempt>`, bound to that attempt), each granting
 * read on the project and write on its `src` folder, plus the task and attempt rows tokens refer to.
 */
export function seedSigned(db: DatabaseSync, custody: KeyCustody, o: { project: string; now: Timestamp; attempts: readonly string[]; expiresAt?: Timestamp; preset?: Preset; supExpiresAt?: Timestamp; taskAuthority?: Authority; tools?: readonly ToolManifest[]; goals?: readonly Goal[] }): void {
  // Tools are registered first, so each task contract's signed award can grant them by content hash.
  for (const t of o.tools ?? []) registerTool(db, t, o.now);
  const grants = (o.tools ?? []).map((t) => ({ lineage: t.lineage, version: t.version, contentHash: toolHash(t.spec) }));
  const expiresAt = o.expiresAt ?? timestamp('2099-01-01T00:00:00.000Z');
  const authority: Authority = { ...NO_AUTHORITY, files: { read: [canonicalPath(o.project)], write: [canonicalPath(`${o.project}/src`) as AgentWritablePath] } };
  const terms = { budget: encodeMoney(money(100n, 'USD')) };
  const save = (c: Contract) => {
    saveContract(db, bind(signAward(c, terms, custody), custody), custody.publicKey('contract.award'), o.now);
  };
  const base = { projectId: 'pr', issuedAt: o.now, authority };
  save({ ...base, id: 'root', purpose: 'The project', limits: {}, kind: 'root', awarder: { human: 'h' }, awardee: { sentinel: true }, parent: null, expiresAt: null, approval: 'ap', ...(o.preset === undefined ? {} : { preset: o.preset }) });
  save({ ...base, id: 'sup', purpose: 'Do the work', limits: { budget: money(100n, 'USD') }, kind: 'supervision', awarder: { sentinel: true }, awardee: { supervisor: 's1' }, parent: 'root', expiresAt: o.supExpiresAt ?? expiresAt, ...(grants.length === 0 ? {} : { grants }), ...(o.goals === undefined ? {} : { goals: o.goals }) });
  db.prepare("INSERT INTO task_groups (id, supervision_contract, supervisor, completion, deadline, state) VALUES ('g', 'sup', 's1', 'terminal', ?, 'active')").run(expiresAt);
  o.attempts.forEach((a, i) => {
    save({ ...base, ...(o.taskAuthority === undefined ? {} : { authority: o.taskAuthority }), ...(grants.length === 0 ? {} : { grants }), id: `task-${a}`, purpose: `Task for ${a}`, limits: { budget: money(10n, 'USD') }, kind: 'task', awarder: { supervisor: 's1' }, awardee: { attempt: a }, parent: 'sup', expiresAt });
    db.prepare("INSERT INTO tasks (id, group_id, purpose, criteria, created_by, state) VALUES (?, 'g', 'x', '[\"done\"]', 's1', 'active')").run(`t-${a}`);
    db.prepare("INSERT INTO attempts (id, task, number, state, started_at) VALUES (?, ?, ?, 'live', ?)").run(a, `t-${a}`, i + 1, o.now);
  });
}
