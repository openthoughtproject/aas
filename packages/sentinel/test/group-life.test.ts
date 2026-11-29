import { mkdirSync, mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import type { AgentWritablePath, Authority, Timestamp, ToolManifest } from '@aas/core';
import { NO_AUTHORITY, canonicalPath, effectiveAuthority, generateKeyPair, money, seedCustody, timestamp, toolHash } from '@aas/core';
import type { SandboxPolicy } from '@aas/sandbox';
import { currentPlatform, devicePaths, systemRoots } from '@aas/sandbox';
import { PROJECT_MIGRATIONS, approveDraft, approvePrice, createGroup, groupTasks, migrate, open, openFactoryRequest, pendingRequests, recordEvidence, submitDraft } from '@aas/store';
import type { AttemptEnd } from '../src/index.js';
import { GATEWAY, Leases, Sentinel, Supervisor } from '../src/index.js';
import { seedSigned } from '../../../test/support/contracts.js';

/**
 * Phase 5's proof: one standing group's whole life. It is made from a template; its supervisor creates
 * tasks that trace to its goals and runs them in the sandbox under contracts the Sentinel signs; a handoff
 * passes work on; the factory drafts a tool, code checks it and a third party approves it; renewal is the
 * moment the group may use it; the budget warns; and when the lease lapses the group ends, not renewed.
 */
const helper = process.env.AAS_SANDBOX_HELPER ?? join(import.meta.dirname, '../../../target/release/sandbox-helper');
const platform = currentPlatform();
const dir = realpathSync(mkdtempSync(join(tmpdir(), 'aas-life-')));
const project = join(dir, 'project');
mkdirSync(join(project, 'src'), { recursive: true });
mkdirSync(join(dir, 'tmp'));
const custody = seedCustody(generateKeyPair().privateKey);
const sh = canonicalPath(realpathSync('/bin/sh'));
const H = 60 * 60_000;
const at = (ms: number): Timestamp => timestamp(new Date(Date.parse('2026-11-16T09:00:00.000Z') + ms).toISOString());
afterAll(() => {
  rmSync(dir, { recursive: true, force: true });
});
const base: ToolManifest = { lineage: 'fmt', version: 1, spec: { description: 'formats', declared: NO_AUTHORITY, source: { language: 'node', entrypoint: 'main.js', files: { 'main.js': '' } } } };

describe('a standing group, from template to lapse', () => {
  it('lives its whole life under the wall', { timeout: 60_000 }, async () => {
    let clock = 0;
    const now = () => at(clock);
    const db = open(':memory:');
    migrate(db, PROJECT_MIGRATIONS, { now: at(0) });
    seedSigned(db, custody, { project, now: at(0), attempts: [], expiresAt: at(24 * H), tools: [base], goals: [{ id: 'kept', statement: 'The code is kept formatted' }] });
    approvePrice(db, { model: 'm', inputPerMTok: money(100_000n, 'USD'), outputPerMTok: money(100_000n, 'USD') }, 'human', at(0));
    // The template it is made from.
    db.prepare("INSERT INTO manifest_versions (lineage, version, kind, content_hash, body, registered_at) VALUES ('formatting', 1, 'task_group_template', ?, '{}', ?)").run('d'.repeat(64), at(0));
    createGroup(db, { id: 'life', supervisionContract: 'sup', supervisor: 's1', completion: 'standing', leaseExpiresAt: at(24 * H), template: { lineage: 'formatting', version: 1 }, pinned: [{ lineage: 'fmt', version: 1 }] }, at(0));

    const sentinel = new Sentinel({ stateDir: join(dir, 'state'), db, custody, helper, platform, now, windDownMs: 0 });
    const policyFor = (c: Parameters<ConstructorParameters<typeof Supervisor>[0]['policyFor']>[0]): SandboxPolicy => {
      const a = effectiveAuthority(c);
      return { projectRoot: canonicalPath(project), read: a.files.read, write: a.files.write, system: systemRoots(platform), devices: devicePaths(), tmp: canonicalPath(join(dir, 'tmp')), env: {}, limits: { files: 256, cpuSeconds: 20, fileSizeBytes: 1 << 20, processes: 100_000 }, channels: [GATEWAY] };
    };
    const scripts: Record<string, string> = { 'watch.1': 'sleep 30' };
    const sup = new Supervisor({ sentinel, db, custody, group: 'life', projectRoot: canonicalPath(project), policyFor, taskBudget: money(5n, 'USD'), now,
      launchFor: (_t, attempt) => ({ program: sh, args: ['-c', scripts[attempt] ?? 'exit 0'], cwd: canonicalPath(project) }) });
    const ended = () => new Promise<AttemptEnd>((resolve) => {
      const stop = sentinel.onAttemptEnded((e) => {
        stop();
        resolve(e);
      });
    });

    // Work: two tasks tracing to the goal, a handoff between them.
    sup.propose('{"kind":"create_task","id":"fmt-run","purpose":"format the code","criteria":["kept"]}');
    sup.propose('{"kind":"create_task","id":"fmt-check","purpose":"check the formatting","criteria":["kept"]}');
    let done = ended();
    sup.propose('{"kind":"start_attempt","task":"fmt-run","tools":["fmt@1"]}');
    expect((await done).outcome).toBe('succeeded');
    sup.propose('{"kind":"handoff","id":"h1","from":"fmt-run.1","toTask":"fmt-check","artefacts":["src/a.ts"]}');
    done = ended();
    sup.propose('{"kind":"start_attempt","task":"fmt-check"}');
    await done;
    expect(groupTasks(db, 'life').map((t) => t.state)).toEqual(['succeeded', 'succeeded']);
    // The goal has no check, so the tasks exiting 0 prove nothing: the human is asked to judge it.
    expect(sup.assess()).toBe(false);
    const judge = pendingRequests(db).find((r) => (r.subject as { ask?: string }).ask === 'judge');
    expect(db.prepare("SELECT state FROM task_groups WHERE id = 'life'").get()).toEqual({ state: 'needs_you' });
    recordEvidence(db, { id: `judged:kept:${(judge?.subject as { work: string }).work}`, group: 'life', provenance: 'observed', kind: 'human_judgement', ref: judge?.id ?? '' }, now());
    // A standing group never succeeds, however well its work goes.
    expect(sup.assess()).toBe(true);
    expect(db.prepare("SELECT state FROM task_groups WHERE id = 'life'").get()).toEqual({ state: 'needs_you' });

    // The factory: the supervisor asks, a drafter drafts, code checks it, a third party approves it.
    const ceiling: Authority = { ...NO_AUTHORITY, files: { read: [canonicalPath(project)], write: [canonicalPath(join(project, 'src')) as AgentWritablePath] } };
    openFactoryRequest(db, { id: 'need-lint', requester: 's1', kind: 'tool', purpose: 'a linter', ceiling }, now());
    const lint: ToolManifest = { lineage: 'lint', version: 1, spec: { description: 'lints', declared: ceiling, source: { language: 'node', entrypoint: 'main.js', files: { 'main.js': "require('fs')" } } } };
    submitDraft(db, { id: 'lint-draft', request: 'need-lint', drafter: 'drafting-agent', manifest: lint }, now());
    approveDraft(db, 'lint-draft', 'human', now());

    // Renewal: the one moment the group may start using the new tool.
    const leases = new Leases({ db, custody, projectRoot: canonicalPath(project), now, leaseMs: 24 * H, scratch: [canonicalPath(join(project, 'src'))] });
    clock = 23 * H;
    const renewed = leases.renew('life', 'auto', [{ lineage: 'lint', version: 1, contentHash: toolHash(lint.spec) }]);
    expect(db.prepare('SELECT lineage FROM grant_lines WHERE contract = ? ORDER BY lineage').all(renewed)).toEqual([{ lineage: 'fmt' }, { lineage: 'lint' }]);

    // The budget warns as a long-running task spends.
    sup.propose('{"kind":"create_task","id":"watch","purpose":"watch for changes","criteria":["kept"]}');
    const watching = ended();
    sup.propose('{"kind":"start_attempt","task":"watch","tools":["lint@1"]}');
    sentinel.recordModelRequest('watch.1', { at: now(), path: '/v1/chat/completions', bytes: 1, sha256: 'x', status: 200, model: 'm', usage: { input: 20, output: 20 } });
    const events = () => (db.prepare('SELECT body FROM audit_entries ORDER BY seq').all() as { body: string }[]).map((r) => (JSON.parse(r.body) as { event: string }).event);
    expect(events()).toContain('budget.warned');

    // The lease lapses: the group ends, not renewed, and its running attempt is stopped.
    clock = 48 * H;
    expect(leases.tick().ended).toEqual(['life']);
    sentinel.sweep();
    expect((await watching).outcome).toBe('reaped');
    expect(db.prepare("SELECT how, reason FROM group_endings WHERE group_id = 'life'").get()).toEqual({ how: 'ended', reason: 'not_renewed' });
    expect(events()).toEqual(expect.arrayContaining(['group.created', 'task.created', 'handoff.recorded', 'factory.approved', 'group.renewed', 'budget.warned', 'group.ended']));
    sup.close();
  });
});
