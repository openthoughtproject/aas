import { mkdirSync, mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import type { ToolManifest } from '@aas/core';
import { NO_AUTHORITY, canonicalPath, effectiveAuthority, generateKeyPair, money, seedCustody, timestamp } from '@aas/core';
import type { SandboxPolicy } from '@aas/sandbox';
import { currentPlatform, devicePaths, systemRoots } from '@aas/sandbox';
import { PROJECT_MIGRATIONS, createGroup, endGroup, groupTasks, liveAttempt, loadContract, migrate, open, pendingRequests, recordEvidence } from '@aas/store';
import type { Engine, NoulAnswer } from '@aas/decisions';
import type { AttemptEnd } from '../src/index.js';
import { GATEWAY, Leases, MAX_LIVE_TASKS, Sentinel, Supervisor, parseProposal } from '../src/index.js';
import { seedSigned } from '../../../test/support/contracts.js';

const helper = process.env.AAS_SANDBOX_HELPER ?? join(import.meta.dirname, '../../../target/release/sandbox-helper');
const platform = currentPlatform();
const dir = realpathSync(mkdtempSync(join(tmpdir(), 'aas-sup-')));
const project = join(dir, 'project');
mkdirSync(join(project, 'src'), { recursive: true });
mkdirSync(join(dir, 'tmp'));
const T = timestamp('2026-11-16T09:00:00.000Z');
const custody = seedCustody(generateKeyPair().privateKey);
const sh = canonicalPath(realpathSync('/bin/sh'));
afterAll(() => {
  rmSync(dir, { recursive: true, force: true });
});
/** A stand-in for Laya that gives one answer to everything. */
function laya(answer: NoulAnswer): Engine & { asked: number } {
  const e = { asked: 0, build: 'stub', calibration: 'noul-T5', close: () => Promise.resolve(), noul: () => {
    e.asked += 1;
    return Promise.resolve(answer);
  } };
  return e;
}
const agrees = laya({ ok: true, pTrue: 0.95, inputTokens: 100 });
const tool: ToolManifest = { lineage: 'fmt', version: 1, spec: { description: 'formats', declared: NO_AUTHORITY, source: { language: 'node', entrypoint: 'main.js', files: { 'main.js': '' } } } };

function world(name: string, exits: Record<string, number> = {}, checked = true, checkScript = 'test -d src', engine: Engine | null = agrees, preset?: 'autonomous') {
  const db = open(':memory:');
  migrate(db, PROJECT_MIGRATIONS, { now: T });
  seedSigned(db, custody, { project, now: T, attempts: [], tools: [tool], ...(preset === undefined ? {} : { preset }), goals: [{ id: 'built', statement: 'It builds', ...(checked ? { check: { program: sh, args: ['-c', checkScript] } } : {}) }, { id: 'reviewed', statement: 'Someone reviewed it' }] });
  const sentinel = new Sentinel({ stateDir: join(dir, name), db, custody, helper, platform, now: () => T, ...(preset === undefined ? {} : { isolation: 'standard' as const }) });
  const policyFor = (c: Parameters<SupervisorOptions['policyFor']>[0]): SandboxPolicy => {
    const a = effectiveAuthority(c);
    return { projectRoot: canonicalPath(project), read: a.files.read, write: a.files.write, system: systemRoots(platform), devices: devicePaths(), tmp: canonicalPath(join(dir, 'tmp')), env: {}, limits: { files: 256, cpuSeconds: 20, fileSizeBytes: 1 << 20, processes: 100_000 }, channels: [GATEWAY] };
  };
  const later: (() => void)[] = [];
  const sup = new Supervisor({
    sentinel, db, custody, group: 'g', projectRoot: canonicalPath(project), policyFor, taskBudget: money(1n, 'USD'), now: () => T,
    launchFor: (_task, attempt) => ({ program: sh, args: ['-c', `exit ${String(exits[attempt] ?? 0)}`], cwd: canonicalPath(project) }),
    schedule: (_ms, run) => later.push(run), ...(engine === null ? {} : { engine }),
  });
  const ended = () => new Promise<AttemptEnd>((resolve) => {
    const stop = sentinel.onAttemptEnded((e) => {
      stop();
      resolve(e);
    });
  });
  return { db, sentinel, sup, ended, later };
}
type SupervisorOptions = ConstructorParameters<typeof Supervisor>[0];

describe('proposals', () => {
  it('refuses anything that would set the supervisor\'s own terms, and anything malformed or unknown', () => {
    for (const kind of ['set_goals', 'set_criteria', 'set_benchmarks', 'end_group', 'renew', 'raise_budget', 'grant_tool']) {
      expect(() => parseProposal(JSON.stringify({ kind }))).toThrow('never sets its own terms');
    }
    expect(() => parseProposal('{"kind":"launch_missiles"}')).toThrow('not one this supervisor can make');
    expect(() => parseProposal('{"kind":"create_task","id":"t","purpose":"p","criteria":[]}')).toThrow('not one');
    expect(() => parseProposal('{"kind":"start_attempt","task":1}')).toThrow('not one');
    expect(() => parseProposal('{"kind":"handoff","id":"h","from":"a","toTask":"b"}')).toThrow('not one');
    expect(() => parseProposal('{"kind":"cancel_task","task":"t"}')).toThrow('not one');
    expect(() => parseProposal('{"kind":"request_end"}')).toThrow('not one');
    expect(() => parseProposal('[1]')).toThrow('one strict JSON object');
    expect(() => parseProposal('{"kind":"x",')).toThrow('one strict JSON object');
    expect(parseProposal('{"kind":"create_task","id":"t","purpose":"p","criteria":["built"],"slot":"writer"}')).toEqual({ kind: 'create_task', id: 't', purpose: 'p', criteria: ['built'], slot: 'writer' });
    expect(parseProposal('{"kind":"start_attempt","task":"t","tools":["fmt@1"]}')).toEqual({ kind: 'start_attempt', task: 't', tools: ['fmt@1'] });
  });
});

describe('a supervisor run by the Sentinel', () => {
  it('runs a group to success: tasks trace to its goals, a signed check or the human proves each goal, never an agent\'s exit', async () => {
    const { db, sup, sentinel } = world('s1');
    const ends: AttemptEnd[] = [];
    sentinel.onAttemptEnded((e) => ends.push(e));
    const until = async (n: number) => {
      for (let i = 0; i < 400 && ends.length < n; i += 1) await new Promise((r) => setTimeout(r, 25));
      await sentinel.settled();
    };
    const group = () => db.prepare("SELECT state FROM task_groups WHERE id = 'g'").get();
    expect(() => sup.propose('{"kind":"create_task","id":"w","purpose":"write","criteria":["shipped"]}')).toThrow('trace to one of the group');
    expect(() => sup.propose('{"kind":"create_task","id":"check-built-x","purpose":"fake","criteria":["built"]}')).toThrow('Sentinel\'s own');
    // Planning tasks are the Sentinel's too: none may be made, started or cancelled by a proposal.
    expect(() => sup.propose('{"kind":"create_task","id":"plan-g","purpose":"fake","criteria":["built"]}')).toThrow('Sentinel\'s own');
    expect(() => sup.propose('{"kind":"start_attempt","task":"plan-g"}')).toThrow('a group\'s planning');
    expect(() => sup.propose('{"kind":"cancel_task","task":"plan-g","reason":"x"}')).toThrow('only its own group');
    sup.propose('{"kind":"create_task","id":"w","purpose":"write","criteria":["built"]}');
    sup.propose('{"kind":"create_task","id":"r","purpose":"review","criteria":["reviewed"]}');
    expect(() => sup.propose('{"kind":"start_attempt","task":"w","tools":["other@1"]}')).toThrow('only tools its group holds');
    expect(sup.propose('{"kind":"start_attempt","task":"w","tools":["fmt@1"]}')).toEqual({ started: 'w.1' });
    // The task's attempt, then the goal's check, run read-only under its own signed contract.
    await until(2);
    await sup.settled();
    expect(ends.map((e) => e.outcome)).toEqual(['succeeded', 'succeeded']);
    expect(db.prepare("SELECT kind, parent FROM contracts WHERE id = 'task-w.1'").get()).toEqual({ kind: 'task', parent: 'sup' });
    expect(db.prepare("SELECT lineage FROM grant_lines WHERE contract = 'task-w.1'").all()).toEqual([{ lineage: 'fmt' }]);
    const check = groupTasks(db, 'g').find((t) => t.id.startsWith('check-built-'));
    expect(check?.state).toBe('succeeded');
    expect(loadContract(db, `task-${check?.id ?? ''}.1`, custody.publicKey('contract.award')).contract.authority.files.write).toEqual([]);
    expect(() => sup.propose(`{"kind":"start_attempt","task":"${check?.id ?? ''}"}`)).toThrow('Only the Sentinel');
    expect(() => sup.propose(`{"kind":"cancel_task","task":"${check?.id ?? ''}","reason":"x"}`)).toThrow('only its own');
    // One goal met is not enough.
    expect(group()).toEqual({ state: 'active' });
    for (const bad of ['../secret', '/etc/passwd', 'README.md', 'src/../x']) {
      expect(() => sup.propose(`{"kind":"handoff","id":"hx","from":"w.1","toTask":"r","artefacts":["${bad}"]}`)).toThrow('could write');
    }
    sup.propose('{"kind":"handoff","id":"h1","from":"w.1","toTask":"r","artefacts":["src/x.ts"]}');
    sup.propose('{"kind":"start_attempt","task":"r"}');
    await until(3);
    // The review goal has no check: its task exiting 0 proves nothing, and the human is asked to judge it, once.
    expect(group()).toEqual({ state: 'needs_you' });
    const judge = pendingRequests(db).filter((r) => (r.subject as { ask?: string }).ask === 'judge');
    expect(judge).toHaveLength(1);
    expect(judge[0]?.view).toContain('Someone reviewed it');
    sup.assess();
    expect(pendingRequests(db).filter((r) => (r.subject as { ask?: string }).ask === 'judge')).toHaveLength(1);
    // The human says yes (the runtime records that as the human's judgement).
    const work = (judge[0]?.subject as { work: string }).work;
    recordEvidence(db, { id: `judged:reviewed:${work}`, group: 'g', provenance: 'observed', kind: 'human_judgement', ref: judge[0]?.id ?? '' }, T);
    expect(sup.assess()).toBe(true);
    expect(groupTasks(db, 'g').filter((t) => !t.id.startsWith('check-'))).toEqual([{ id: 'r', state: 'succeeded' }, { id: 'w', state: 'succeeded' }]);
    expect(group()).toEqual({ state: 'succeeded' });
    expect(db.prepare("SELECT how, reason FROM group_endings WHERE group_id = 'g'").get()).toEqual({ how: 'succeeded', reason: 'goals_met' });
    sup.close();
  });

  it.each([
    ['disagrees', laya({ ok: true, pTrue: 0.05, inputTokens: 90 }), 'Laya\'s second opinion disagrees', { out_of_distribution: 0, p_true_ppm: 50_000 }],
    ['is unsure', laya({ ok: true, pTrue: 0.5, inputTokens: 90 }), null, { out_of_distribution: 0, p_true_ppm: 500_000 }],
    ['cannot judge the input', laya({ ok: false, why: 'too_long', inputTokens: 600 }), 'could not give a second opinion', { out_of_distribution: 1, p_true_ppm: null }],
    ['is missing', null, 'could not give a second opinion', undefined],
  ] as const)('lowers a passed check to the human when Laya %s; a check alone never decides', async (_name, engine, asked, judgement) => {
    const { db, sup, sentinel } = world(`lower-${_name.replace(/\W/g, '')}`, {}, true, 'test -d src', engine);
    const ends: AttemptEnd[] = [];
    sentinel.onAttemptEnded((e) => ends.push(e));
    sup.propose('{"kind":"create_task","id":"w","purpose":"write","criteria":["built"]}');
    sup.propose('{"kind":"start_attempt","task":"w"}');
    for (let i = 0; i < 400 && ends.length < 2; i += 1) await new Promise((r) => setTimeout(r, 25));
    await sentinel.settled();
    await sup.settled();
    const proof = db.prepare("SELECT COUNT(*) AS n FROM evidence WHERE kind = 'test_result'").get();
    const judge = pendingRequests(db).find((r) => (r.subject as { ask?: string }).ask === 'judge');
    if (asked === null) {
      // Unsure is no disagreement: code's "met" stands.
      expect(proof).toEqual({ n: 1 });
      expect(judge).toBeUndefined();
    } else {
      expect(proof).toEqual({ n: 0 });
      expect(judge?.view).toContain(asked);
      expect(db.prepare("SELECT state FROM task_groups WHERE id = 'g'").get()).toEqual({ state: 'needs_you' });
    }
    const recorded = db.prepare('SELECT out_of_distribution, p_true_ppm, escalated_to FROM judgements').all() as { out_of_distribution: number; p_true_ppm: number | null; escalated_to: string | null }[];
    if (judgement === undefined) expect(recorded).toEqual([]);
    else {
      expect(recorded).toHaveLength(1);
      expect(recorded[0]).toMatchObject(judgement);
      if (judgement.out_of_distribution === 1) expect(recorded[0]?.escalated_to).toBe(judge?.id);
    }
    sup.close();
  });

  it('grants a sub-group only within its group\'s ceiling, and shortens it when Laya flags drift, is unsure or cannot judge', async () => {
    const sub = (id: string, extra = '') => `{"kind":"create_subgroup","id":"${id}","purpose":"Write the parser","goals":["built"],"read":["src"],"write":["src"]${extra}}`;
    const row = (db: ReturnType<typeof open>, id: string) => db.prepare('SELECT parent, completion, deadline, state FROM task_groups WHERE id = ?').get(id);
    // Laya agrees: a quarter of the group's budget for a day, renewable as usual.
    const ok = world('sg-ok');
    expect(ok.sup.propose(sub('g-a'))).toEqual({ requested: 'g-a' });
    await ok.sup.settled();
    expect(row(ok.db, 'g-a')).toEqual({ parent: 'g', completion: 'terminal', deadline: '2026-11-17T09:00:00.000Z', state: 'proposed' });
    const c = loadContract(ok.db, 'g-a-sup', custody.publicKey('contract.award')).contract;
    expect(c).toMatchObject({ kind: 'supervision', parent: 'sup', limits: { budget: { microUnits: 25n } }, goals: [{ id: 'built' }] });
    expect(c.authority.files.write).toEqual([canonicalPath(join(project, 'src'))]);
    expect(ok.db.prepare('SELECT COUNT(*) AS n FROM group_holds').get()).toEqual({ n: 0 });
    expect(ok.db.prepare("SELECT question, p_true_ppm, length(input_sha256) AS h FROM judgements WHERE question = 'grant'").get()).toEqual({ question: 'grant', p_true_ppm: 950_000, h: 64 });
    expect(pendingRequests(ok.db).filter((r) => (r.subject as { ask?: string }).ask === 'review grant')).toEqual([]);
    // Code refuses outright what the group does not hold: Laya is never asked.
    const asked = agrees.asked;
    for (const [bad, why] of [[sub('g-b').replace('"write":["src"]', '"write":["docs"]'), 'only what its group holds'], [sub('g-b').replace('"read":["src"]', '"read":["../x"]'), 'plain paths'], [sub('g-b').replace('"goals":["built"]', '"goals":["shipped"]'), 'some of its group'], [sub('g-b').replace('"write":["src"]', '"write":["src-evil"]'), 'only what its group holds'], [sub('g-b').replace('"write":["src"]', '"write":["SRC"]'), 'only what its group holds'], [sub('g-b').replace('"write":["src"]', '"write":["src/../docs"]'), 'plain paths'], [sub('g-a'), 'already exists'], [sub('bad id'), 'plain letters']] as const) {
      expect(() => ok.sup.propose(bad)).toThrow(why);
    }
    expect(agrees.asked).toBe(asked);
    ok.sup.close();
    // Laya disagrees: an eighth of the budget, a quarter of the lease, and only the human renews it.
    const drift = world('sg-drift', {}, true, 'test -d src', laya({ ok: true, pTrue: 0.1, inputTokens: 80 }));
    drift.sup.propose(sub('g-c'));
    await drift.sup.settled();
    expect(row(drift.db, 'g-c')).toMatchObject({ deadline: '2026-11-16T15:00:00.000Z' });
    expect(loadContract(drift.db, 'g-c-sup', custody.publicKey('contract.award')).contract.limits.budget?.microUnits).toBe(12n);
    expect(drift.db.prepare("SELECT reason FROM group_holds WHERE group_id = 'g-c'").get()).toEqual({ reason: 'Laya: disagrees' });
    // Every shortened grant is put to the human, who alone may renew it.
    expect(pendingRequests(drift.db).find((r) => (r.subject as { ask?: string }).ask === 'review grant')?.view).toContain('flagged it as drifting');
    const leases = new Leases({ db: drift.db, custody, projectRoot: canonicalPath(project), now: () => T, scratch: [canonicalPath(join(project, 'src'))] });
    expect(leases.autoRenewable('g-c')).toEqual({ ok: false, why: 'Laya flagged its grant, so its renewal is yours.' });
    expect(() => leases.renew('g-c', 'auto')).toThrow('only you may renew it');
    drift.sup.close();
    // Laya cannot judge it: shortened too, and the human is told.
    const ood = world('sg-ood', {}, true, 'test -d src', laya({ ok: false, why: 'too_long', inputTokens: 600 }));
    ood.sup.propose(sub('g-d'));
    await ood.sup.settled();
    expect(ood.db.prepare("SELECT reason FROM group_holds WHERE group_id = 'g-d'").get()).toEqual({ reason: 'Laya: out_of_distribution' });
    const review = pendingRequests(ood.db).find((r) => (r.subject as { ask?: string }).ask === 'review grant');
    expect(review?.view).toContain('could not judge');
    expect(ood.db.prepare("SELECT out_of_distribution, escalated_to FROM judgements WHERE question = 'grant'").get()).toEqual({ out_of_distribution: 1, escalated_to: review?.id });
    ood.sup.close();
    // No model: shortened, with nothing to record.
    const none = world('sg-none', {}, true, 'test -d src', null);
    none.sup.propose(sub('g-e'));
    await none.sup.settled();
    expect(none.db.prepare("SELECT reason FROM group_holds WHERE group_id = 'g-e'").get()).toEqual({ reason: 'Laya: unavailable' });
    expect(none.db.prepare('SELECT COUNT(*) AS n FROM judgements').get()).toEqual({ n: 0 });
    none.sup.close();
  });

  it('refuses an exact duplicate in code, merges a near one when Laya says so, and can undo a merge', async () => {
    const { db, sup } = world('dedup');
    sup.propose('{"kind":"create_task","id":"w","purpose":"Write the parser","criteria":["built"]}');
    expect(() => sup.propose('{"kind":"create_task","id":"w2","purpose":" write the PARSER ","criteria":["built"]}')).toThrow('already in the group');
    sup.propose('{"kind":"create_task","id":"w3","purpose":"Implement the parser module","criteria":["built"]}');
    // Different goals are never compared.
    sup.propose('{"kind":"create_task","id":"r","purpose":"Implement the parser module","criteria":["reviewed"]}');
    await sup.settled();
    const state = (id: string) => groupTasks(db, 'g').find((t) => t.id === id)?.state;
    expect(state('w3')).toBe('cancelled');
    expect(state('r')).toBe('proposed');
    expect(db.prepare("SELECT into_task FROM task_merges WHERE task = 'w3'").get()).toEqual({ into_task: 'w' });
    expect(db.prepare("SELECT question, json_extract(subject, '$.with') AS w FROM judgements WHERE question = 'dedup'").get()).toEqual({ question: 'dedup', w: 'w' });
    for (const as of ['check-x', 'plan-x']) expect(() => sup.propose(`{"kind":"unmerge","task":"w3","as":"${as}"}`)).toThrow('Sentinel\'s own');
    expect(sup.propose('{"kind":"unmerge","task":"w3","as":"w4"}')).toEqual({ created: 'w4' });
    expect(state('w4')).toBe('proposed');
    expect(() => sup.propose('{"kind":"unmerge","task":"w3","as":"w5"}')).toThrow('was not merged');
    expect(() => sup.propose('{"kind":"unmerge","task":"w","as":"check-x"}')).toThrow('was not merged');
    expect(() => db.prepare("UPDATE task_merges SET undone_by = NULL WHERE task = 'w3'").run()).toThrow('undone once');
    sup.close();
    // Laya says different, or the new task is already under way: kept apart.
    const apart = world('dedup-apart', {}, true, 'test -d src', laya({ ok: true, pTrue: 0.1, inputTokens: 50 }));
    apart.sup.propose('{"kind":"create_task","id":"w","purpose":"Write the parser","criteria":["built"]}');
    apart.sup.propose('{"kind":"create_task","id":"w3","purpose":"Implement the parser module","criteria":["built"]}');
    await apart.sup.settled();
    expect(groupTasks(apart.db, 'g').find((t) => t.id === 'w3')?.state).toBe('proposed');
    apart.sup.close();
    const started = world('dedup-started', { 'w3.1': 0 });
    started.sup.propose('{"kind":"create_task","id":"w","purpose":"Write the parser","criteria":["built"]}');
    started.sup.propose('{"kind":"create_task","id":"w3","purpose":"Implement the parser module","criteria":["built"]}');
    started.sup.propose('{"kind":"start_attempt","task":"w3"}');
    await started.sup.settled();
    expect(started.db.prepare('SELECT COUNT(*) AS n FROM task_merges').get()).toEqual({ n: 0 });
    started.sentinel.stopAll();
    await started.sentinel.settled();
    started.sup.close();
  });

  it('fails closed in autonomous mode exactly as in supervised: a doubted pass goes to the human, carrying the preset', async () => {
    const { db, sup, sentinel } = world('auto', {}, true, 'test -d src', laya({ ok: true, pTrue: 0.05, inputTokens: 90 }), 'autonomous');
    const ends: AttemptEnd[] = [];
    sentinel.onAttemptEnded((e) => ends.push(e));
    sup.propose('{"kind":"create_task","id":"w","purpose":"write","criteria":["built"]}');
    sup.propose('{"kind":"start_attempt","task":"w"}');
    for (let i = 0; i < 400 && ends.length < 2; i += 1) await new Promise((r) => setTimeout(r, 25));
    await sentinel.settled();
    await sup.settled();
    expect(db.prepare("SELECT COUNT(*) AS n FROM evidence WHERE kind = 'test_result'").get()).toEqual({ n: 0 });
    expect(pendingRequests(db).find((r) => (r.subject as { ask?: string }).ask === 'judge')?.preset).toBe('autonomous');
    sup.close();
  });

  it('asks the human when a passed check\'s second opinion was lost', () => {
    const { db, sup } = world('lost');
    sup.propose('{"kind":"create_task","id":"w","purpose":"write","criteria":["built"]}');
    db.prepare("UPDATE tasks SET state = 'succeeded' WHERE id = 'w'").run();
    // As if the Sentinel stopped after the check passed and before its second opinion was written.
    sup.assess();
    const check = groupTasks(db, 'g').find((t) => t.id.startsWith('check-'))?.id ?? '';
    db.prepare("UPDATE tasks SET state = 'succeeded' WHERE id = ?").run(check);
    sup.assess();
    expect(pendingRequests(db).find((r) => (r.subject as { ask?: string }).ask === 'judge')?.view).toContain('second opinion was lost');
    sup.close();
  });

  it('bounds what one supervisor can set going: live tasks, sub-groups, nesting and the budget they share', async () => {
    const { db, sup } = world('bounds', {}, true, 'test -d src', null);
    for (let i = 0; i < MAX_LIVE_TASKS; i += 1) sup.propose(`{"kind":"create_task","id":"t${String(i)}","purpose":"task number ${String(i)}","criteria":["reviewed"]}`);
    expect(() => sup.propose('{"kind":"create_task","id":"one-more","purpose":"one more","criteria":["reviewed"]}')).toThrow('at most 64 live tasks');
    const sub = (id: string) => `{"kind":"create_subgroup","id":"${id}","purpose":"Part ${id}","goals":["built"],"read":["src"],"write":["src"]}`;
    // With no engine each grant is shortened to an eighth of the budget; four fit, and a fifth may not be asked.
    for (const id of ['s1', 's2', 's3', 's4']) sup.propose(sub(id));
    expect(() => sup.propose(sub('s5'))).toThrow('at most 4 sub-groups');
    expect(() => sup.propose(sub('s1'))).toThrow('already exists');
    await sup.settled();
    expect(db.prepare("SELECT COUNT(*) AS n FROM task_groups WHERE parent = 'g'").get()).toEqual({ n: 4 });
    // Nesting: a supervisor three groups down may not nest further.
    db.prepare("UPDATE task_groups SET parent = 's1' WHERE id = 'g'").run();
    db.prepare("UPDATE task_groups SET parent = 's2' WHERE id = 's1'").run();
    db.prepare("UPDATE task_groups SET parent = 's3' WHERE id = 's2'").run();
    expect(() => sup.propose(sub('deep'))).toThrow('nest at most 3 deep');
    sup.close();
  });

  it('records a sub-group refused when it is awarded, such as when its group\'s budget left is too small', async () => {
    const { db, sup } = world('budget-left');
    for (const id of ['a1', 'a2', 'a3']) sup.propose(`{"kind":"create_subgroup","id":"${id}","purpose":"Part ${id}","goals":["built"],"read":["src"],"write":["src"]}`);
    await sup.settled();
    // A child holding the whole budget (as if left from before), and one fewer quarter: the next share does not fit.
    createGroup(db, { id: 'ghost', parent: 'g', supervisionContract: 'sup', supervisor: 'x', completion: 'terminal', deadline: T }, T);
    endGroup(db, 'a3', 'ended', 'stopped_by_human', T);
    sup.propose('{"kind":"create_subgroup","id":"a5","purpose":"Part five","goals":["built"],"read":["src"],"write":["src"]}');
    await sup.settled();
    const events = (db.prepare('SELECT body FROM audit_entries ORDER BY seq').all() as { body: string }[]).map((r) => JSON.parse(r.body) as { event: string; why?: string });
    expect(events.find((e) => e.event === 'subgroup.refused')?.why).toContain('budget left');
    expect(db.prepare("SELECT 1 FROM task_groups WHERE id = 'a5'").get()).toBeUndefined();
    sup.close();
  });

  it('never merges a task into one that does not cover all its goals', async () => {
    const { db, sup } = world('cover');
    sup.propose('{"kind":"create_task","id":"w","purpose":"Write the parser","criteria":["built"]}');
    sup.propose('{"kind":"create_task","id":"w2","purpose":"Implement the parser module","criteria":["built","reviewed"]}');
    await sup.settled();
    expect(groupTasks(db, 'g').find((t) => t.id === 'w2')?.state).toBe('proposed');
    sup.close();
  });

  it('treats a failed check as final until the work changes, and retries a check that could not start', async () => {
    const { db, sup, sentinel } = world('s5', {}, true, 'test -d nowhere');
    const ends: AttemptEnd[] = [];
    sentinel.onAttemptEnded((e) => ends.push(e));
    const until = async (n: number) => {
      for (let i = 0; i < 400 && ends.length < n; i += 1) await new Promise((r) => setTimeout(r, 25));
      await sentinel.settled();
    };
    const checks = () => groupTasks(db, 'g').filter((t) => t.id.startsWith('check-'));
    sup.propose('{"kind":"create_task","id":"w","purpose":"write","criteria":["built"]}');
    sup.propose('{"kind":"start_attempt","task":"w"}');
    await until(2);
    expect(checks().map((t) => t.state)).toEqual(['failed']);
    // Assessed again with the same work: the failed check is not run again.
    expect(sup.assess()).toBe(false);
    expect(checks()).toHaveLength(1);
    // A check's end heard twice (by a supervisor that did not start it) is no evidence.
    const hear = (e: AttemptEnd) => (sup as unknown as { attemptEnded: (x: AttemptEnd) => void }).attemptEnded(e);
    hear({ ...(ends[1] as AttemptEnd), outcome: 'succeeded' });
    expect(db.prepare("SELECT COUNT(*) AS n FROM evidence WHERE kind = 'test_result'").get()).toEqual({ n: 0 });
    // New work: a new check, which cannot start while everything is stopped, and starts on the next assessment.
    sup.propose('{"kind":"create_task","id":"w2","purpose":"fix","criteria":["built"]}');
    sup.propose('{"kind":"start_attempt","task":"w2"}');
    (sentinel as unknown as { halted: boolean }).halted = true;
    await until(3);
    expect(checks().map((t) => t.state).sort()).toEqual(['active', 'failed']);
    (sentinel as unknown as { halted: boolean }).halted = false;
    sup.assess();
    await until(4);
    expect(checks().map((t) => t.state)).toEqual(['failed', 'failed']);
    sup.close();
  });

  it('retries a crashed attempt within the cap, and fails the task past it', async () => {
    const { db, sup, ended, later } = world('s2', { 'w.1': 2, 'w.2': 0, 'r.1': 2, 'r.2': 2 }, false);
    sup.propose('{"kind":"create_task","id":"w","purpose":"write","criteria":["built"]}');
    let done = ended();
    sup.propose('{"kind":"start_attempt","task":"w"}');
    expect((await done).outcome).toBe('failed_retryable');
    done = ended();
    later.shift()?.();
    expect((await done).outcome).toBe('succeeded');
    expect(groupTasks(db, 'g').filter((t) => !t.id.startsWith('check-'))).toEqual([{ id: 'w', state: 'succeeded' }]);
    // A task allowed two attempts fails after its second crash.
    sup.close();
    const capped = new Supervisor({ ...(sup as unknown as { o: SupervisorOptions }).o, attemptsPerTask: 2 });
    capped.propose('{"kind":"create_task","id":"r","purpose":"review","criteria":["reviewed"]}');
    done = ended();
    capped.propose('{"kind":"start_attempt","task":"r"}');
    await done;
    done = ended();
    later.shift()?.();
    await done;
    expect(groupTasks(db, 'g').find((t) => t.id === 'r')?.state).toBe('failed');
    capped.close();
  });

  it('starts a proposed group on its first proposal, ignores attempts that are not its own, and gives up a retry it can no longer start', async () => {
    const { db, sup, ended, later } = world('s4', { 'w.1': 2 }, false);
    createGroup(db, { id: 'g2', supervisionContract: 'sup', supervisor: 's1', completion: 'terminal', deadline: timestamp('2099-01-01T00:00:00.000Z') }, T);
    const other = new Supervisor({ ...(sup as unknown as { o: SupervisorOptions }).o, group: 'g2' });
    other.propose('{"kind":"create_task","id":"x","purpose":"p","criteria":["built"]}');
    expect(db.prepare("SELECT state FROM task_groups WHERE id = 'g2'").get()).toEqual({ state: 'active' });
    // An attempt the Sentinel runs without a record, or in another group, is no supervisor's business.
    const hear = (e: AttemptEnd) => (sup as unknown as { attemptEnded: (x: AttemptEnd) => void }).attemptEnded(e);
    expect(() => hear({ attempt: 'loose', quarantined: [], unmoved: [], failed: false, review: [] })).not.toThrow();
    expect(() => new Supervisor({ ...(sup as unknown as { o: SupervisorOptions }).o, group: 'nope' }).propose('{"kind":"request_end","reason":"r"}')).toThrow('no such group');
    sup.propose('{"kind":"create_task","id":"w","purpose":"write","criteria":["built"]}');
    const done = ended();
    sup.propose('{"kind":"start_attempt","task":"w"}');
    await done;
    // The group is ended by the human before the retry is due: the retry does nothing.
    endGroup(db, 'g', 'ended', 'stopped_by_human', T);
    expect(() => later.shift()?.()).not.toThrow();
    expect(liveAttempt(db, 'w')).toBeUndefined();
    expect(() => sup.propose('{"kind":"create_task","id":"y","purpose":"p","criteria":["built"]}')).toThrow('has ended');
    other.close();
    sup.close();
  });

  it('never counts the agent\'s own account or a cancelled task, and sends a request to end the group to the human', () => {
    const { db, sup } = world('s3');
    sup.propose('{"kind":"create_task","id":"w","purpose":"write","criteria":["built"]}');
    sup.propose('{"kind":"create_task","id":"r","purpose":"review","criteria":["reviewed"]}');
    recordEvidence(db, { id: 'claim', group: 'g', task: 'w', provenance: 'agent', kind: 'summary', ref: 'I did it' }, T);
    sup.propose('{"kind":"cancel_task","task":"r","reason":"not needed"}');
    expect(sup.assess()).toBe(false);
    expect(db.prepare("SELECT state FROM task_groups WHERE id = 'g'").get()).toEqual({ state: 'active' });
    expect(sup.propose('{"kind":"request_end","reason":"we are done"}')).toMatchObject({ requested: expect.stringContaining('end-g-') as string });
    expect(pendingRequests(db)[0]?.view).toContain('asks to end the group');
    expect(db.prepare("SELECT state FROM task_groups WHERE id = 'g'").get()).toEqual({ state: 'needs_you' });
    sup.propose('{"kind":"request_end","reason":"still done"}');
    expect(db.prepare("SELECT state FROM task_groups WHERE id = 'g'").get()).toEqual({ state: 'needs_you' });
    expect(() => sup.propose('{"kind":"handoff","id":"h","from":"elsewhere.1","toTask":"w","artefacts":["a"]}')).toThrow('from an attempt in this group');
    expect(() => sup.propose('{"kind":"start_attempt","task":"nope"}')).toThrow('not in this group');
    sup.close();
  });
});
