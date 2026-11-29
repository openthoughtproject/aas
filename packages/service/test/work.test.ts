import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import type { DatabaseSync } from 'node:sqlite';
import type { AgentAdapter } from '@aas/harness';
import type { ProjectFile } from '@aas/library';
import { initProject, writeProject } from '@aas/library';
import { addPasskey, approvePrice, pendingRequests } from '@aas/store';
import { money } from '@aas/core';
import { readAgentSetup, startService, writeAgentSetup } from '../src/index.js';
import { LocalHands } from '@aas/sentinel';
import { ask } from '../../../test/support/e2e.js';

// /tmp, not the platform's deep temporary folder: socket paths have a small limit.
const dir = realpathSync(mkdtempSync('/tmp/aas-work-'));
afterAll(() => {
  rmSync(dir, { recursive: true, force: true });
});
const helper = process.env.AAS_SANDBOX_HELPER ?? join(import.meta.dirname, '../../../target/release/sandbox-helper');

/** An agent that does its task with a shell script: the whole path of a boxed agent but its model. */
const standIn = (script: string): AgentAdapter => ({ name: 'stand-in', api: 'openai-chat', installRoots: () => [], configure: () => ({ args: ['-c', script], env: {} }) });

const approve = (db: DatabaseSync, request: string): void => {
  const h = (db.prepare('SELECT request_hash FROM approval_requests WHERE id = ?').get(request) as { request_hash: string }).request_hash;
  db.prepare("INSERT INTO approvals (request, request_hash, decision, decided_at, credential, sign_count, signature, assertion) VALUES (?, ?, 'approve', ?, 'pk', 1, '{}', '{}')").run(request, h, new Date().toISOString());
};
/** Approved prices for the stand-in models, so a start needs nothing more than its own approval. */
const priced = (db: DatabaseSync): void => {
  for (const model of ['scripted', 'm']) approvePrice(db, { model, inputPerMTok: money(0n, 'USD'), outputPerMTok: money(0n, 'USD') }, 'test', new Date().toISOString() as never);
};
const until = async (what: () => boolean, ms = 20_000): Promise<void> => {
  for (let i = 0; i < ms / 50 && !what(); i += 1) await new Promise((r) => setTimeout(r, 50));
};

describe('work started from aas.yaml', () => {
  it('runs a group you approved, task by task, as the boxed agent inside the sandbox, until its goal is met', { timeout: 60_000 }, async () => {
    const project = join(dir, 'tidy');
    mkdirSync(join(project, 'src'), { recursive: true });
    const p = initProject(project, { name: 'tidy', commitLibrary: true });
    const grouped: ProjectFile = {
      ...p, agent: { name: 'opencode', model: 'scripted' },
      groups: [{ id: 'tidy', purpose: 'Tidy the code', completion: 'terminal', hours: 2, budget: '5.00 USD',
        goals: [{ id: 'done', statement: 'Both notes are written', check: { program: '/bin/sh', args: ['-c', 'test -f src/one.txt && test -f src/two.txt'] } }],
        tasks: [{ id: 'one', purpose: 'Write the first note', criteria: ['done'] }, { id: 'two', purpose: 'Write the second note', criteria: ['done'] }] }],
    };
    writeFileSync(join(project, 'aas.yaml'), writeProject(grouped));
    // Each attempt writes the note its task asks for, and only inside src, which the grant lets it write.
    const script = 'case "$(ls src | wc -l | tr -d " ")" in 0) echo 1 > src/one.txt ;; *) echo 2 > src/two.txt ;; esac; echo no > /etc/aas-escape 2>/dev/null; exit 0';
    const svc = await startService({
      projectDir: project, stateDir: join(dir, 'state'), keyDir: join(dir, 'keys'), helper, requiresAas: '0.1.0',
      adapters: { opencode: standIn(script) }, agent: () => ({ binary: '/bin/sh', upstream: { baseUrl: 'https://api.example.com/v1', key: 'sk-never-seen', api: 'openai-chat' } }),
    });
    try {
      addPasskey(svc.db, { id: 'pk', publicKey: 'x', signCount: 0 }, new Date().toISOString() as never);
      priced(svc.db);
      const call = async (op: string, args: object = {}) => ask(svc.control, { id: '1', op, ...args });
      // Nothing starts without a grant, a known group, and your approval.
      // With no grant yet, a start brings the grant onto the same page.
      const first = (await call('start', { group: 'tidy' })).data as { request: string; requests: string[] };
      expect(first.requests).toEqual([expect.stringMatching(/^grant-/) as unknown, first.request]);
      // Before any grant, the console shows no grant and both requests waiting, each with what its passkey signs.
      const before = (await call('console-data')).data as { project: { grant: unknown; agent: { model: string } }; pending: { ask: string; requestHash: string }[]; groups: unknown[]; prices: { model: string; input: string }[] };
      expect(before.project.grant).toBeNull();
      expect(before.project.agent.model).toBe('scripted');
      expect(before.pending.map((x) => x.ask)).toEqual(['grant root', 'start']);
      expect(before.pending[0]?.requestHash).toMatch(/^[0-9a-f]{64}$/);
      expect(before.groups).toEqual([]);
      expect(before.prices.map((x) => [x.model, x.input])).toEqual([['m', '0.00'], ['scripted', '0.00']]);
      const grant = { request: first.requests[0] as string };
      approve(svc.db, grant.request);
      await until(() => svc.db.prepare("SELECT 1 FROM contracts WHERE kind = 'root'").get() !== undefined);
      expect(await call('start', { group: 'other' })).toMatchObject({ ok: false, error: { message: expect.stringContaining('aas.yaml has no group called other.') as unknown } });
      expect(await call('start')).toMatchObject({ ok: false, error: { message: 'Name a group from aas.yaml, or give a goal in quotes.' } });
      const started = (await call('start', { group: 'tidy' })).data as { request: string; group: string };
      expect(started.group).toBe('tidy-1');
      const view = pendingRequests(svc.db).find((r) => r.id === started.request)?.view ?? '';
      expect(view).toContain('Start the group tidy as tidy-1: Tidy the code');
      expect(view).toContain('Budget: 5.00 USD. Agent: opencode, model scripted.');
      expect(view).toContain('- two: Write the second note (for done)');
      expect(svc.db.prepare('SELECT COUNT(*) AS n FROM task_groups').get()).toEqual({ n: 0 });
      approve(svc.db, started.request);

      // Approved: the group is awarded within the grant, and its tasks run one after another.
      await until(() => existsSync(join(project, 'src', 'two.txt')));
      expect(readFileSync(join(project, 'src', 'one.txt'), 'utf8')).toBe('1\n');
      expect(readFileSync(join(project, 'src', 'two.txt'), 'utf8')).toBe('2\n');
      // What each attempt changed is kept, and the console shows it.
      await until(() => svc.db.prepare("SELECT 1 FROM attempt_changes WHERE path = 'src/two.txt'").get() !== undefined);
      const shownAttempt = ((await call('console-data')).data as { groups: { id: string; tasks: { id: string; attempts: { id: string; changes: { path: string; change: string; text: boolean }[] }[] }[] }[] }).groups.find((x) => x.id === 'tidy-1')?.tasks.find((t) => t.id === 'tidy-1.one')?.attempts[0];
      // The list, then each file's text when it is opened.
      expect(shownAttempt?.changes).toEqual([{ path: 'src/one.txt', change: 'added', text: true }]);
      expect(svc.consoleDiff(shownAttempt?.id ?? '', 'src/one.txt')).toEqual({ before: null, after: '1\n' });
      expect(svc.consoleDiff(shownAttempt?.id ?? '', 'src/none.txt')).toEqual({ before: null, after: null });
      expect(existsSync('/etc/aas-escape')).toBe(false);
      // The check passes; with no Laya to agree, you are asked to judge it, and approving it finishes the group.
      await until(() => svc.db.prepare("SELECT 1 FROM approval_requests WHERE json_extract(body, '$.subject.ask') = 'judge'").get() !== undefined);
      const judge = svc.db.prepare("SELECT id FROM approval_requests WHERE json_extract(body, '$.subject.ask') = 'judge'").get() as { id: string };
      // The console: the goal's check, and the judgement waiting, tied to its group.
      const during = (await call('console-data')).data as { pending: { ask: string; group: string | null }[]; groups: { id: string; goals: { check: string | null }[] }[] };
      expect(during.pending).toContainEqual(expect.objectContaining({ ask: 'judge', group: 'tidy-1' }));
      expect(during.groups.find((x) => x.id === 'tidy-1')?.goals[0]?.check).toBe('/bin/sh -c test -f src/one.txt && test -f src/two.txt');
      // Listed for you with Laya's opinion on the same work, when it gave one.
      const waiting = async () => { const r = await call('judge'); if (r.ok !== true) throw new Error(JSON.stringify(r)); return r; };
      expect(((await waiting()).data as { waiting: { request: string; laya: unknown }[] }).waiting).toEqual([expect.objectContaining({ request: judge.id, group: 'tidy-1', goal: 'done', laya: null })]);
      const sub = (svc.db.prepare('SELECT body FROM approval_requests WHERE id = ?').get(judge.id) as { body: string }).body;
      const { work } = (JSON.parse(sub) as { subject: { work: string } }).subject;
      const judged = (id: string, ood: number, ppm: number | null, at: string) => svc.db.prepare("INSERT INTO judgements (id, subject, question, engine_build, calibration, evidence, input_tokens, out_of_distribution, p_true_ppm, escalated_to, at) VALUES (?, ?, 'completion', 'laya-x', 'c', '[\"e\"]', 10, ?, ?, ?, ?)").run(id, JSON.stringify({ group: 'tidy-1', goal: 'done', work }), ood, ppm, ood === 1 ? judge.id : null, at);
      judged('j1', 1, null, '2026-01-01T00:00:00.000Z');
      expect(((await waiting()).data as { waiting: { laya: unknown }[] }).waiting[0]?.laya).toEqual({ build: 'laya-x', opinion: 'unsure' });
      judged('j2', 0, 874_000, '2026-01-02T00:00:00.000Z');
      expect(((await waiting()).data as { waiting: { laya: unknown }[] }).waiting[0]?.laya).toEqual({ build: 'laya-x', opinion: 'met', percent: 87 });
      approve(svc.db, judge.id);
      await until(() => (svc.db.prepare("SELECT state FROM task_groups WHERE id = 'tidy-1'").get() as { state: string } | undefined)?.state === 'succeeded');
      expect(svc.db.prepare("SELECT state FROM task_groups WHERE id = 'tidy-1'").get()).toEqual({ state: 'succeeded' });
      expect(svc.db.prepare("SELECT id, state FROM tasks WHERE group_id = 'tidy-1' AND id NOT LIKE 'check-%' ORDER BY id").all()).toEqual([{ id: 'tidy-1.one', state: 'succeeded' }, { id: 'tidy-1.two', state: 'succeeded' }]);
      const events = (svc.db.prepare('SELECT body FROM audit_entries ORDER BY seq').all() as { body: string }[]).map((r) => (JSON.parse(r.body) as { event: string }).event);
      expect(events).toEqual(expect.arrayContaining(['group.started', 'group.created', 'task.created', 'attempt.opened']));
      // A second run is its own group; the first one's supervisor is let go once it has finished.
      expect(((await call('start', { group: 'tidy' })).data as { group: string }).group).toBe('tidy-2');
      await new Promise((r) => setTimeout(r, 1500));
    } finally {
      await svc.close();
    }
  });

  it('fails a terminal group as soon as a task of its plan fails for good, rather than at its deadline', { timeout: 60_000 }, async () => {
    const notices: string[] = [];
    const project = join(dir, 'futile');
    mkdirSync(join(project, 'src'), { recursive: true });
    const p = initProject(project, { name: 'futile', commitLibrary: true });
    writeFileSync(join(project, 'aas.yaml'), writeProject({
      ...p, agent: { name: 'opencode', model: 'scripted' },
      groups: [{ id: 'try', purpose: 'Try it', completion: 'terminal', hours: 2, budget: '1.00 USD',
        goals: [{ id: 'done', statement: 'It is done' }], tasks: [{ id: 'one', purpose: 'Do it', criteria: ['done'] }, { id: 'two', purpose: 'Then this', criteria: ['done'] }] }],
    }));
    const svc = await startService({
      projectDir: project, stateDir: join(dir, 'futile-state'), keyDir: join(dir, 'futile-keys'), helper, requiresAas: '0.1.0', schedule: (_ms, run) => setTimeout(run, 10),
      notify: (title, text) => notices.push(`${title}: ${text}`),
      adapters: { opencode: standIn('exit 1') }, agent: () => ({ binary: '/bin/sh', upstream: { baseUrl: 'https://api.example.com/v1', key: 'k', api: 'openai-chat' } }),
    });
    try {
      addPasskey(svc.db, { id: 'pk', publicKey: 'x', signCount: 0 }, new Date().toISOString() as never);
      priced(svc.db);
      const call = async (op: string, args: object = {}) => ask(svc.control, { id: '1', op, ...args });
      // No grant yet: the start and the grant are approved together, and the start waits for the grant.
      const asked = (await call('start', { group: 'try' })).data as { requests: string[] };
      expect(asked.requests).toHaveLength(2);
      for (const id of [...asked.requests].reverse()) approve(svc.db, id);
      // Every attempt fails; after the last, the group fails for futility and the second task never runs.
      await until(() => (svc.db.prepare("SELECT state FROM task_groups WHERE id = 'try-1'").get() as { state: string } | undefined)?.state === 'failed');
      expect(svc.db.prepare("SELECT how, reason FROM group_endings WHERE group_id = 'try-1'").get()).toEqual({ how: 'failed', reason: 'futility' });
      // You are told, and aas feed says why.
      await until(() => notices.length > 0);
      expect(notices).toEqual(['AAS: futile: try-1 failed. aas feed says why.']);
      expect(((await call('feed')).data as { ended: unknown[] }).ended).toEqual([expect.objectContaining({ group: 'try-1', how: 'failed', reason: 'futility' })]);
      // The console's view of the project: the group with its goal, tasks in order, each attempt, and the record.
      const seen = (await call('console-data')).data as { project: { name: string; grant: { write: string[] } | null }; groups: { id: string; state: string; budget: string; spent: string; ended: { reason: string } | null; goals: { id: string }[]; tasks: { id: string; attempts: { outcome: string | null }[] }[] }[]; record: { event: string }[]; pending: unknown[] };
      expect(seen.project.name).toBe('futile');
      expect(seen.project.grant?.write).toEqual([`${realpathSync(project)}/src`]);
      const g = seen.groups.find((x) => x.id === 'try-1');
      expect(g).toMatchObject({ state: 'failed', budget: '1.00', spent: '0.00', ended: { reason: 'futility' }, goals: [{ id: 'done' }] });
      expect(g?.tasks.map((t) => t.id)).toEqual(['try-1.one', 'try-1.two']);
      expect(g?.tasks[0]?.attempts.map((a) => a.outcome)).toEqual(['failed_retryable', 'failed_retryable', 'failed_retryable']);
      expect(seen.record[0]?.event).toEqual(expect.any(String));
      expect(svc.db.prepare("SELECT id, state FROM tasks WHERE group_id = 'try-1' ORDER BY id").all()).toEqual([{ id: 'try-1.one', state: 'failed' }, { id: 'try-1.two', state: 'proposed' }]);
      // And the group can be started again at once.
      expect(((await call('start', { group: 'try' })).data as { group: string }).group).toBe('try-2');
      // Stopping a group needs no passkey, refuses one that has ended or does not exist, and stops it at once.
      expect(await call('stop-group', { group: 'try-1' })).toMatchObject({ ok: false, error: { message: 'That group has already ended.' } });
      expect(await call('stop-group', { group: 'nope' })).toMatchObject({ ok: false, error: { message: 'There is no such group.' } });
      expect(await call('stop-group', {})).toMatchObject({ ok: false });
      const second = svc.db.prepare("SELECT id FROM approval_requests WHERE id LIKE 'start-try-%' AND id NOT IN (SELECT request FROM approvals)").get() as { id: string };
      approve(svc.db, second.id);
      await until(() => (svc.db.prepare("SELECT state FROM task_groups WHERE id = 'try-2'").get() as { state: string } | undefined) !== undefined);
      expect((await call('stop-group', { group: 'try-2' })).data).toEqual({ stopped: 'try-2' });
      expect(svc.db.prepare("SELECT how, reason FROM group_endings WHERE group_id = 'try-2'").get()).toEqual({ how: 'reaped', reason: 'stopped_by_human' });
    } finally {
      await svc.close();
    }
  });

  it('says what it would start, and gives up on a task whose agent is not set up, within the cap', { timeout: 60_000 }, async () => {
    const project = join(dir, 'watch');
    mkdirSync(join(project, 'src'), { recursive: true });
    const p = initProject(project, { name: 'watch', commitLibrary: true });
    const group = (agent: string): ProjectFile => ({
      ...p, agent: { name: agent as 'codex', model: 'm' },
      groups: [{ id: 'watch', purpose: 'Keep an eye on it', completion: 'standing', hours: 1, budget: '1 USD',
        goals: [{ id: 'seen', statement: 'It was looked at' }], tasks: [{ id: 'look', purpose: 'Look at it', criteria: ['seen'] }] }],
    });
    writeFileSync(join(project, 'aas.yaml'), writeProject({ ...p, groups: group('codex').groups ?? [] }));
    const svc = await startService({ projectDir: project, stateDir: join(dir, 'watch-state'), keyDir: join(dir, 'watch-keys'), helper, requiresAas: '0.1.0', schedule: (_ms, run) => setTimeout(run, 10) });
    try {
      addPasskey(svc.db, { id: 'pk', publicKey: 'x', signCount: 0 }, new Date().toISOString() as never);
      priced(svc.db);
      const call = async (op: string, args: object = {}) => ask(svc.control, { id: '1', op, ...args });
      approve(svc.db, ((await call('grant')).data as { request: string }).request);
      await until(() => svc.db.prepare("SELECT 1 FROM contracts WHERE kind = 'root'").get() !== undefined);
      // aas.yaml names no agent yet.
      expect(await call('start', { group: 'watch' })).toMatchObject({ ok: false, error: { message: expect.stringContaining('names no agent') as unknown } });
      // A group too long to show whole is refused, never shown cut short.
      const long = group('codex');
      writeFileSync(join(project, 'aas.yaml'), writeProject({ ...long, groups: [{ ...(long.groups ?? [])[0] as NonNullable<ProjectFile['groups']>[number], tasks: Array.from({ length: 60 }, (_, i) => ({ id: `t${String(i)}`, purpose: 'Look', criteria: ['seen'] })) }] }));
      expect(await call('start', { group: 'watch' })).toMatchObject({ ok: false, error: { message: expect.stringContaining('too long to show you whole') as unknown } });
      writeFileSync(join(project, 'aas.yaml'), writeProject(group('codex')));
      const started = (await call('start', { group: 'watch' })).data as { request: string };
      const view = pendingRequests(svc.db).find((r) => r.id === started.request)?.view ?? '';
      expect(view).toContain('Start the standing group watch as watch-1: Keep an eye on it');
      expect(view).toContain('Lease: 1 hour. Budget: 1 USD. Agent: codex, model m.');
      expect(view).toContain('- seen: It was looked at (you judge it)');
      approve(svc.db, started.request);
      // codex is not set up on this machine: each attempt fails to start, and after three the task fails.
      await until(() => (svc.db.prepare("SELECT state FROM tasks WHERE id = 'watch-1.look'").get() as { state: string } | undefined)?.state === 'failed');
      expect(svc.db.prepare("SELECT COUNT(*) AS n FROM attempts WHERE task = 'watch-1.look'").get()).toEqual({ n: 3 });
      const why = (svc.db.prepare('SELECT body FROM audit_entries ORDER BY seq').all() as { body: string }[]).map((r) => JSON.parse(r.body) as { event: string; why?: string }).filter((e) => e.event === 'attempt.not_started').map((e) => e.why);
      expect(why[0]).toContain('The agent codex is not set up on this machine');
    } finally {
      await svc.close();
    }
  });

  it('has the agent plan the work for a goal, reading only, and runs the plan once you approve it', { timeout: 180_000 }, async () => {
    // The stand-in plans when told to (writing its plan where it is told), and otherwise does its task.
    const planner = (plan: string): AgentAdapter => ({ name: 'stand-in', api: 'openai-chat', installRoots: () => [], configure: (setup) => ({
      args: ['-c', `case "$AAS_PROMPT" in *"Plan the work"*) echo touched > src/planner.txt 2>/dev/null; case '${plan}' in '') : ;; FAIL) exit 1 ;; ONCE) case "$AAS_PROMPT" in *"was refused, because the plan has no list"*) printf '%s' '{"tasks":[{"id":"only","purpose":"Write the First note"}]}' > "$TMPDIR/aas-plan.json" ;; *) printf '%s' '{"tasks":[]}' > "$TMPDIR/aas-plan.json" ;; esac ;; LINK) ln -s /etc/hosts "$TMPDIR/aas-plan.json" ;; DIR) mkdir "$TMPDIR/aas-plan.json" ;; HARD) printf x > "$TMPDIR/other" && ln "$TMPDIR/other" "$TMPDIR/aas-plan.json" ;; *) printf '%s' '${plan}' > "$TMPDIR/aas-plan.json" ;; esac ;; *First*) echo 1 > src/first.txt ;; *) echo 2 > src/second.txt ;; esac; exit 0`],
      env: { AAS_PROMPT: setup.prompt } }) });
    const setUp = async (name: string, plan: string, autonomy: 'supervised' | 'autonomous' = 'supervised', remote = false) => {
      const project = join(dir, name);
      mkdirSync(join(project, 'src'), { recursive: true });
      const p = initProject(project, { name, commitLibrary: true });
      writeFileSync(join(project, 'aas.yaml'), writeProject({ ...p, autonomy, agent: { name: 'opencode', model: 'scripted' } }));
      const svc = await startService({ projectDir: project, stateDir: join(dir, `${name}-state`), keyDir: join(dir, `${name}-keys`), helper, requiresAas: '0.1.0', isolation: autonomy === 'autonomous' ? 'standard' : 'basic',
        ...(remote ? { hands: new LocalHands({ helper, dir: join(dir, `${name}-hands`) }), stateFile: join(dir, `${name}-state`, 'state.db') } : {}),
        schedule: (_ms, run) => setTimeout(run, 10), adapters: { opencode: planner(plan) }, agent: () => ({ binary: '/bin/sh', upstream: { baseUrl: 'https://api.example.com/v1', key: 'sk-never-seen', api: 'openai-chat' } }) });
      addPasskey(svc.db, { id: 'pk', publicKey: 'x', signCount: 0 }, new Date().toISOString() as never);
      priced(svc.db);
      const call = async (op: string, args: object = {}) => ask(svc.control, { id: '1', op, ...args });
      approve(svc.db, ((await call('grant')).data as { request: string }).request);
      await until(() => svc.db.prepare("SELECT 1 FROM contracts WHERE kind = 'root'").get() !== undefined);
      return { project, svc, call };
    };
    const state = (svc: { db: DatabaseSync }, group: string) => (svc.db.prepare('SELECT state FROM task_groups WHERE id = ?').get(group) as { state: string } | undefined)?.state;
    // The second task's name sorts before the first's: the plan's order is kept, not the names'.
    const good = '{"tasks":[{"id":"first","purpose":"Write the First note"},{"id":"after","purpose":"Write the second note"}]}';
    const a = await setUp('goal-a', good);
    try {
      // A single unknown word is not a goal; a sentence is. Its hours and budget are checked.
      expect(await a.call('start', { group: 'tidy' })).toMatchObject({ ok: false, error: { message: expect.stringContaining('give a goal as a sentence') as unknown } });
      expect(await a.call('start', { group: 'Write two notes', hours: 0 })).toMatchObject({ ok: false, error: { message: 'Hours are a whole number, 1 to 720.' } });
      expect(await a.call('start', { group: 'Write two notes', budget: 5 })).toMatchObject({ ok: false, error: { message: expect.stringContaining('amount and a currency') as unknown } });
      expect(await a.call('start', { group: 'Write\u0007 two notes' })).toMatchObject({ ok: false, error: { message: expect.stringContaining('plain sentence') as unknown } });
      const started = (await a.call('start', { group: 'Write two notes', hours: 3, budget: '2.50 USD' })).data as { request: string; group: string };
      expect(started.group).toBe('goal-1');
      const view = pendingRequests(a.svc.db).find((r) => r.id === started.request)?.view ?? '';
      expect(view).toContain('Have opencode plan and do the work for this goal, as goal-1: Write two notes');
      expect(view).toContain('Deadline: 3 hours. Budget: 2.50 USD.');
      approve(a.svc.db, started.request);
      // It plans, reading only: its write into the project is refused. Its plan is put to you before anything runs.
      await until(() => pendingRequests(a.svc.db).some((r) => r.id === 'run-plan-goal-1'));
      expect(existsSync(join(a.project, 'src', 'planner.txt'))).toBe(false);
      expect(pendingRequests(a.svc.db).find((r) => r.id === 'run-plan-goal-1')?.view).toBe('Run the plan the agent proposed for goal-1?\n- first: Write the First note\n- after: Write the second note');
      expect(existsSync(join(a.project, 'src', 'first.txt'))).toBe(false);
      approve(a.svc.db, 'run-plan-goal-1');
      await until(() => existsSync(join(a.project, 'src', 'second.txt')));
      expect(readFileSync(join(a.project, 'src', 'first.txt'), 'utf8')).toBe('1\n');
      const opened = (a.svc.db.prepare("SELECT json_extract(body, '$.task') AS t FROM audit_entries WHERE json_extract(body, '$.event') = 'attempt.opened' AND json_extract(body, '$.task') LIKE 'goal-1.%' ORDER BY seq").all() as { t: string }[]).map((r) => r.t);
      expect(opened).toEqual(['goal-1.first', 'goal-1.after']);
      // The goal is yours to judge; then the group has succeeded.
      await until(() => a.svc.db.prepare("SELECT 1 FROM approval_requests WHERE json_extract(body, '$.subject.ask') = 'judge'").get() !== undefined);
      approve(a.svc.db, (a.svc.db.prepare("SELECT id FROM approval_requests WHERE json_extract(body, '$.subject.ask') = 'judge'").get() as { id: string }).id);
      await until(() => state(a.svc, 'goal-1') === 'succeeded');
      expect(state(a.svc, 'goal-1')).toBe('succeeded');
      // Denied, a plan ends its group with nothing run.
      const again = (await a.call('start', { group: 'Write two notes' })).data as { request: string };
      approve(a.svc.db, again.request);
      await until(() => pendingRequests(a.svc.db).some((r) => r.id === 'run-plan-goal-2'));
      const h = (a.svc.db.prepare('SELECT request_hash FROM approval_requests WHERE id = ?').get('run-plan-goal-2') as { request_hash: string }).request_hash;
      a.svc.db.prepare("INSERT INTO approvals (request, request_hash, decision, decided_at, credential, sign_count, signature, assertion) VALUES ('run-plan-goal-2', ?, 'deny', ?, 'pk', 1, '{}', '{}')").run(h, new Date().toISOString());
      await until(() => state(a.svc, 'goal-2') === 'ended');
      expect(state(a.svc, 'goal-2')).toBe('ended');
    } finally {
      await a.svc.close();
    }
    // Where the attempts' folders are the hands' (Standard mode), the plan is read through them.
    const r = await setUp('goal-r', good, 'supervised', true);
    try {
      approve(r.svc.db, ((await r.call('start', { group: 'Write two notes' })).data as { request: string }).request);
      await until(() => pendingRequests(r.svc.db).some((x) => x.id === 'run-plan-goal-1'));
      expect(pendingRequests(r.svc.db).find((x) => x.id === 'run-plan-goal-1')?.view).toContain('- after: Write the second note');
    } finally {
      await r.svc.close();
    }
    for (const [name, plan, why] of [['goal-rn', '', 'wrote no plan'], ['goal-rb', `{"tasks":[{"id":"a","purpose":"${'x'.repeat(40_000)}"}]}`, 'over 32 KiB']] as const) {
      const b = await setUp(name, plan, 'supervised', true);
      try {
        approve(b.svc.db, ((await b.call('start', { group: 'Write two notes' })).data as { request: string }).request);
        await until(() => state(b.svc, 'goal-1') === 'failed');
        const refused = (b.svc.db.prepare('SELECT body FROM audit_entries ORDER BY seq').all() as { body: string }[]).map((x) => JSON.parse(x.body) as { event: string; why?: string }).find((e) => e.event === 'plan.refused');
        expect(refused?.why).toContain(why);
      } finally {
        await b.svc.close();
      }
    }
    // A refused plan is planned once more, told why; the second plan is put to you as any plan is.
    const o = await setUp('goal-once', 'ONCE');
    try {
      approve(o.svc.db, ((await o.call('start', { group: 'Write two notes' })).data as { request: string }).request);
      await until(() => pendingRequests(o.svc.db).some((x) => x.id === 'run-plan-goal-1'));
      expect(pendingRequests(o.svc.db).find((x) => x.id === 'run-plan-goal-1')?.view).toBe('Run the plan the agent proposed for goal-1?\n- only: Write the First note');
      const events = (o.svc.db.prepare('SELECT body FROM audit_entries ORDER BY seq').all() as { body: string }[]).map((x) => JSON.parse(x.body) as { event: string; why?: string; again?: boolean }).filter((e) => e.event === 'plan.refused');
      expect(events).toEqual([expect.objectContaining({ why: 'the plan has no list of 1 to 16 tasks', again: true })]);
      expect((o.svc.db.prepare("SELECT id FROM tasks WHERE id LIKE 'plan-%' ORDER BY rowid").all() as { id: string }[]).map((t) => t.id)).toEqual(['plan-goal-1', 'plan-goal-1.again']);
      approve(o.svc.db, 'run-plan-goal-1');
      await until(() => existsSync(join(o.project, 'src', 'first.txt')));
    } finally {
      await o.svc.close();
    }
    // A plan that cannot be read, twice, fails its group, and says why.
    for (const [name, plan, why] of [['goal-b', '{"tasks":[]}', 'no list of 1 to 16 tasks'], ['goal-c', 'not json', 'not one strict JSON object'], ['goal-d', '{"tasks":[{"id":"A B","purpose":"x"}]}', 'short plain name'], ['goal-e', '{"tasks":[{"id":"a","purpose":""}]}', 'no plain purpose'], ['goal-l', `{"tasks":[{"id":"a","purpose":"${'x'.repeat(281)}"}]}`, 'at most 280 characters'], ['goal-m', `{"tasks":[{"id":"a","purpose":"${'x'.repeat(40_000)}"}]}`, 'over 32 KiB'], ['goal-f', '', 'wrote no plan'], ['goal-g', 'LINK', 'not a plain file'], ['goal-i', 'DIR', 'not a plain file'], ['goal-j', 'HARD', 'not a plain file'], ['goal-h', 'FAIL', '']] as const) {
      const b = await setUp(name, plan);
      try {
        approve(b.svc.db, ((await b.call('start', { group: 'Write two notes' })).data as { request: string }).request);
        await until(() => state(b.svc, 'goal-1') === 'failed');
        expect(state(b.svc, 'goal-1')).toBe('failed');
        const refused = (b.svc.db.prepare('SELECT body FROM audit_entries ORDER BY seq').all() as { body: string }[]).map((r) => JSON.parse(r.body) as { event: string; why?: string; again?: boolean }).filter((e) => e.event === 'plan.refused');
        // A planning attempt that fails three times fails the group without a plan to refuse.
        if (why === '') expect(refused).toEqual([]);
        else expect(refused).toEqual([expect.objectContaining({ why: expect.stringContaining(why) as unknown, again: true }), expect.objectContaining({ why: expect.stringContaining(why) as unknown, again: false })]);
      } finally {
        await b.svc.close();
      }
    }
  });

  it('runs an autonomous project\'s plan without asking', { timeout: 60_000 }, async () => {
    const planner: AgentAdapter = { name: 'stand-in', api: 'openai-chat', installRoots: () => [], configure: (setup) => ({
      args: ['-c', 'case "$AAS_PROMPT" in "Plan the work"*) printf \'{"tasks":[{"id":"only","purpose":"Write it"}]}\' > "$TMPDIR/aas-plan.json" ;; *) echo done > src/only.txt ;; esac'], env: { AAS_PROMPT: setup.prompt } }) };
    const project = join(dir, 'goal-auto');
    mkdirSync(join(project, 'src'), { recursive: true });
    const p = initProject(project, { name: 'auto', commitLibrary: true, autonomy: 'autonomous' });
    writeFileSync(join(project, 'aas.yaml'), writeProject({ ...p, agent: { name: 'opencode', model: 'scripted' } }));
    const svc = await startService({ projectDir: project, stateDir: join(dir, 'auto-state'), keyDir: join(dir, 'auto-keys'), helper, requiresAas: '0.1.0', isolation: 'standard',
      adapters: { opencode: planner }, agent: () => ({ binary: '/bin/sh', upstream: { baseUrl: 'https://api.example.com/v1', key: 'sk-never-seen', api: 'openai-chat' } }) });
    try {
      addPasskey(svc.db, { id: 'pk', publicKey: 'x', signCount: 0 }, new Date().toISOString() as never);
      priced(svc.db);
      approve(svc.db, ((await ask(svc.control, { id: '1', op: 'grant' })).data as { request: string }).request);
      await until(() => svc.db.prepare("SELECT 1 FROM contracts WHERE kind = 'root'").get() !== undefined);
      approve(svc.db, ((await ask(svc.control, { id: '2', op: 'start', group: 'Write it down' })).data as { request: string }).request);
      await until(() => existsSync(join(project, 'src', 'only.txt')));
      expect(readFileSync(join(project, 'src', 'only.txt'), 'utf8')).toBe('done\n');
      expect(pendingRequests(svc.db).some((r) => r.id === 'run-plan-goal-1')).toBe(false);
    } finally {
      await svc.close();
    }
  });

  it('keeps an agent\'s setup beside the keys, owner-only, and refuses one it cannot use', () => {
    const keys = join(dir, 'agent-keys');
    // An agent installed in a folder of its own: that folder is what its sandbox may read.
    const install = join(dir, 'agent-install');
    mkdirSync(join(install, 'bin'), { recursive: true });
    writeFileSync(join(install, 'bin', 'agent'), '#!/bin/sh\n', { mode: 0o755 });
    writeFileSync(join(install, 'bin', 'plain'), 'not runnable', { mode: 0o644 });
    expect(writeAgentSetup(keys, 'codex', join(install, 'bin', 'agent'), 'https://api.example.com/v1/', 'sk-test-key')).toEqual({ installRoot: install });
    expect(readAgentSetup(keys, 'codex')).toEqual({ binary: join(install, 'bin', 'agent'), upstream: { baseUrl: 'https://api.example.com/v1', key: 'sk-test-key', api: 'openai-responses' } });
    expect(statSync(join(keys, 'agents', 'codex.json')).mode & 0o777).toBe(0o600);
    expect(readAgentSetup(keys, 'opencode')).toBeUndefined();
    expect(readAgentSetup(keys, '../x')).toBeUndefined();
    expect(readAgentSetup(keys, 'constructor')).toBeUndefined();
    // A setup that does not read as one is not used.
    writeFileSync(join(keys, 'agents', 'opencode.json'), '{"binary":"/x","upstream":{"baseUrl":"https://x","key":"k","api":"anthropic-messages"}}');
    expect(readAgentSetup(keys, 'opencode')).toBeUndefined();
    const agent = join(install, 'bin', 'agent');
    expect(() => writeAgentSetup(keys, 'vim', agent, 'https://x.example', 'sk-test-key')).toThrow('AAS boxes');
    expect(() => writeAgentSetup(keys, 'constructor', agent, 'https://x.example', 'sk-test-key')).toThrow('AAS boxes');
    expect(() => writeAgentSetup(keys, 'codex', join(install, 'missing'), 'https://x.example', 'sk-test-key')).toThrow('absolute path that exists');
    expect(() => writeAgentSetup(keys, 'codex', join(install, 'bin', 'plain'), 'https://x.example', 'sk-test-key')).toThrow('can be run');
    expect(() => writeAgentSetup(keys, 'codex', join(install, 'bin'), 'https://x.example', 'sk-test-key')).toThrow('can be run');
    // Its install folder must not hold the root, the home folder or the Sentinel's own files.
    // macOS's /bin/sh is installed at the root (/bin), Linux's in /usr.
    if (process.platform === 'darwin') expect(() => writeAgentSetup(keys, 'codex', '/bin/sh', 'https://x.example', 'sk-test-key')).toThrow('install the agent in a folder of its own');
    else expect(() => writeAgentSetup(keys, 'codex', realpathSync('/bin/sh'), 'https://x.example', 'sk-test-key', ['/usr/local'])).toThrow('install the agent in a folder of its own');
    expect(() => writeAgentSetup(keys, 'codex', agent, 'https://x.example', 'sk-test-key', [join(install, 'state')])).toThrow('install the agent in a folder of its own');
    expect(() => writeAgentSetup(join(install, 'keys'), 'codex', agent, 'https://x.example', 'sk-test-key')).toThrow('install the agent in a folder of its own');
    expect(() => writeAgentSetup(keys, 'codex', agent, 'not a url', 'sk-test-key')).toThrow('https:// URL');
    expect(() => writeAgentSetup(keys, 'codex', agent, 'http://x.example', 'sk-test-key')).toThrow('no credentials');
    expect(() => writeAgentSetup(keys, 'codex', agent, 'https://u:p@x.example', 'sk-test-key')).toThrow('no credentials');
    expect(() => writeAgentSetup(keys, 'codex', agent, 'https://x.example', 'short')).toThrow('standard input');
  });

});

describe('amounts for the console', () => {
  it('reads micro-units as an amount with at least two decimals', async () => {
    const { amount } = await import('../src/console-data.js');
    expect([amount(0), amount(140_000), amount(1_000_000), amount(1_234_567n), amount(10_000)]).toEqual(['0.00', '0.14', '1.00', '1.234567', '0.01']);
  });
});
