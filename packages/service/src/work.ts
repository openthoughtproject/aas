import { closeSync, constants, existsSync, fstatSync, mkdirSync, openSync, readFileSync, readSync, realpathSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import type { CanonicalPath, Contract, KeyCustody, Money, Timestamp } from '@aas/core';
import { AasFailure, canonicalPath, cleanView, effectiveAuthority, money, retryDelayMs, strictParse } from '@aas/core';
import type { Engine } from '@aas/decisions';
import type { AgentAdapter, Transport, Upstream } from '@aas/harness';
import { claudeCode, codex, cursor, openCode, startBoxed } from '@aas/harness';
import type { Platform, SandboxPolicy } from '@aas/sandbox';
import { devicePaths, homeFolders, systemRoots } from '@aas/sandbox';
import type { Sentinel } from '@aas/sentinel';
import type { GroupPlan } from '@aas/sentinel';
import { GATEWAY, Supervisor, groupPlan } from '@aas/sentinel';
import { addRequest, audited, currentRoot, decisionOn, endGroup, groupTasks, liveAttempt, loadContract, markHandled, request, together } from '@aas/store';

/**
 * Work in the service (decision log §73): on the leader, every running group started from aas.yaml has its
 * supervisor here, and its plan is run through it, one task after another in the order written. Each task's
 * attempts are the project's boxed agent, inside the sandbox its task contract allows, its only way out the
 * attempt's own relay, which holds the provider's key. Each task may spend a tenth of its group's budget. A new
 * leader picks every running group up from the record.
 */

/** Each agent AAS can box, by the name aas.yaml uses. */
export const ADAPTERS: Readonly<Record<string, AgentAdapter>> = { 'claude-code': claudeCode, codex, opencode: openCode, cursor };

/** Where an agent's executable is on this machine, and the provider its relay forwards to (with the key). */
export type AgentSetup = { readonly binary: string; readonly upstream: Upstream };

const NAME = /^[a-z][a-z-]{0,31}$/;

/**
 * An agent's setup on this machine, kept beside the Sentinel's keys (owner-only, out of every sandbox's reach), since
 * it holds the provider's key. Set with `aas agent <name>`; the key is read from standard input, never an argument.
 */
export function writeAgentSetup(keyDir: string, name: string, binary: string, baseUrl: string, key: string, guarded: readonly string[] = [], model?: string, checked?: { readonly real: string; readonly runnable: boolean }): { readonly installRoot: string } {
  const adapter = Object.hasOwn(ADAPTERS, name) ? ADAPTERS[name] : undefined;
  if (!NAME.test(name) || adapter === undefined) throw new AasFailure('usage.invalid_argument', `AAS boxes ${Object.keys(ADAPTERS).join(', ')}.`, { agent: name });
  // The executable as the account that runs agents sees it: in Standard mode the agent host checked it there
  // (`checked`, setup.ts checkBinary), since the Sentinel's own account cannot look inside the person's home.
  let real: string;
  let runnable: boolean;
  if (checked !== undefined) ({ real, runnable } = checked);
  else {
    try {
      real = realpathSync(binary);
    } catch {
      throw new AasFailure('usage.invalid_argument', 'Give the agent\'s executable as an absolute path that exists.', {});
    }
    const st = statSync(real);
    runnable = st.isFile() && (st.mode & 0o111) !== 0;
  }
  if (!binary.startsWith('/') || !real.startsWith('/') || !runnable) throw new AasFailure('usage.invalid_argument', 'Give the agent\'s executable as an absolute path to a file that can be run.', {});
  // Its install folder is readable to the agent in its sandbox: never the home folder, the root, or a folder that
  // holds the Sentinel's keys or state.
  const installRoot = dirname(dirname(real));
  // Every account's home, not just this process's: in Standard mode that is the Sentinel's, which has none.
  const homes = homeFolders();
  const holds = (outer: string, inner: string): boolean => inner === outer || inner.startsWith(`${outer === '/' ? '' : outer}/`);
  if (installRoot === '/' || homes.some((h) => holds(installRoot, h)) || [keyDir, ...guarded].some((g) => holds(installRoot, g) || holds(g, installRoot))) {
    throw new AasFailure('denied.outside_authority', `The agent's install folder, ${installRoot}, would be readable to it in its sandbox, and it holds the home folder, the root or the Sentinel's own files: install the agent in a folder of its own.`, { installRoot });
  }
  let url: URL;
  try {
    url = new URL(baseUrl);
  } catch {
    throw new AasFailure('usage.invalid_argument', 'Give the provider as an https:// URL.', {});
  }
  if (url.protocol !== 'https:' || url.username !== '' || url.password !== '') throw new AasFailure('usage.invalid_argument', 'Give the provider as an https:// URL, with no credentials in it.', {});
  if (key.length < 8 || key.length > 4096 || /[\s]/.test(key)) throw new AasFailure('usage.invalid_argument', 'Give the provider\'s key on standard input, on one line.', {});
  if (model !== undefined && !/^[A-Za-z0-9][A-Za-z0-9._:/-]{0,127}$/.test(model)) throw new AasFailure('usage.invalid_argument', 'A model is named as its provider names it, like claude-sonnet-5-5.', { model });
  const dir = join(keyDir, 'agents');
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const file = join(dir, `${name}.json`);
  // A fresh owner-only file each time, renamed into place: a stale one never lends its mode.
  rmSync(`${file}.new`, { force: true });
  writeFileSync(`${file}.new`, JSON.stringify({ binary: real, upstream: { baseUrl: url.href.replace(/\/$/, ''), key, api: adapter.api }, ...(model === undefined ? {} : { model }) }), { mode: 0o600, flag: 'wx' });
  renameSync(`${file}.new`, file);
  return { installRoot };
}

/**
 * The agents set up on this machine, with the model each one uses by default (`aas setup` records it), and never their
 * keys: what `aas init` needs to name the project's agent.
 */
export function agentsSetUp(keyDir: string): { readonly name: string; readonly model: string | null }[] {
  return Object.keys(ADAPTERS).filter((name) => readAgentSetup(keyDir, name) !== undefined).map((name) => {
    const v = JSON.parse(readFileSync(join(keyDir, 'agents', `${name}.json`), 'utf8')) as { model?: unknown };
    return { name, model: typeof v.model === 'string' ? v.model : null };
  });
}

/** An agent's setup, if it has one and it reads as one. */
export function readAgentSetup(keyDir: string, name: string): AgentSetup | undefined {
  if (!NAME.test(name) || !Object.hasOwn(ADAPTERS, name)) return undefined;
  const file = join(keyDir, 'agents', `${name}.json`);
  if (!existsSync(file)) return undefined;
  const v = JSON.parse(readFileSync(file, 'utf8')) as { binary?: unknown; upstream?: { baseUrl?: unknown; key?: unknown; api?: unknown } };
  const u = v.upstream;
  if (typeof v.binary !== 'string' || typeof u?.baseUrl !== 'string' || typeof u.key !== 'string' || u.api !== ADAPTERS[name]?.api) return undefined;
  return { binary: v.binary, upstream: { baseUrl: u.baseUrl, key: u.key, api: (ADAPTERS[name] as AgentAdapter).api } };
}

export type WorkOptions = {
  readonly sentinel: Sentinel;
  readonly db: DatabaseSync;
  readonly custody: KeyCustody;
  readonly projectRoot: CanonicalPath;
  readonly platform: Platform;
  /** The Sentinel's own folder for this project: each attempt's temporary folder and agent configuration go there. */
  readonly stateDir: string;
  /** The machine's setup for an agent, or none if it has not been set up. */
  readonly agent: (name: string) => AgentSetup | undefined;
  readonly now: () => Timestamp;
  readonly engine?: Engine;
  /** For tests: the relay's transport, when a retry is due, and agents to box besides AAS's own. */
  readonly transport?: Transport;
  readonly schedule?: (ms: number, run: () => void) => void;
  readonly adapters?: Readonly<Record<string, AgentAdapter>>;
  /** Standard mode: attempts' folders are the agent host's, read through it. */
  readonly remote?: boolean;
};

const MAX_PLAN_BYTES = 32 * 1024;
/** A planned task's purpose, short enough that the whole plan is shown to you as it will run. */
const MAX_PURPOSE = 280;
/** As many attempts as the supervisor gives a task (its default cap). */
const ATTEMPTS_PER_TASK = 3;
/** The file a planning attempt writes its plan to, in its own temporary folder. */
const PLAN_FILE = 'aas-plan.json';
const FINAL_TASK = new Set(['succeeded', 'failed', 'cancelled', 'reaped']);
const FINAL_GROUP = new Set(['succeeded', 'failed', 'ended', 'reaped']);

export class Work {
  private readonly supervisors = new Map<string, Supervisor>();
  /** Plans read through the agent host (Standard mode), by attempt: undefined while the read is under way. */
  private readonly fetched = new Map<string, string | null | undefined>();
  private readonly unlisten: () => void;

  constructor(private readonly o: WorkOptions) {
    this.unlisten = o.sentinel.onLeaderTick(() => {
      this.tick();
    });
  }

  /** The supervisor of a group this node runs, for the group runtime. */
  supervisorOf(group: string): Supervisor | undefined {
    return this.supervisors.get(group);
  }

  close(): void {
    this.unlisten();
    for (const s of this.supervisors.values()) s.close();
    this.supervisors.clear();
  }

  /** One round: groups that ended let their supervisor go; running ones get one, and their next task is started. */
  tick(): void {
    const groups = this.o.db.prepare('SELECT g.id, g.state FROM task_groups g JOIN group_plans p ON p.group_id = g.id ORDER BY g.id').all() as { id: string; state: string }[];
    for (const g of groups) {
      try {
        if (FINAL_GROUP.has(g.state)) {
          this.supervisors.get(g.id)?.close();
          this.supervisors.delete(g.id);
          continue;
        }
        this.drive(g.id, this.host(g.id));
      } catch {
        // One group's trouble never holds up the others; the next round tries again.
      }
    }
  }

  private host(group: string): Supervisor {
    const found = this.supervisors.get(group);
    if (found !== undefined) return found;
    const plan = groupPlan(this.o.db, group) as GroupPlan;
    const row = this.o.db.prepare('SELECT supervision_contract AS c FROM task_groups WHERE id = ?').get(group) as { c: string };
    // Every group started from aas.yaml has a budget (startGroup); each task gets its share: an equal part of it for a
    // written plan (all of it for one task), a quarter for a planned group, whose tasks are not known yet. The group's
    // budget bounds them all together either way.
    const groupBudget = loadContract(this.o.db, row.c, this.o.custody.verifyKeys('contract.award')).contract.limits.budget as Money;
    const shares = BigInt(plan.planned === true || plan.tasks.length === 0 ? 4 : plan.tasks.length);
    const supervisor = new Supervisor({
      sentinel: this.o.sentinel, db: this.o.db, custody: this.o.custody, group, projectRoot: this.o.projectRoot,
      policyFor: (c) => this.policyFor(c), taskBudget: money(groupBudget.microUnits / shares, groupBudget.currency), now: this.o.now,
      // Never used: every attempt of a planned group is the boxed agent (begin); a goal's check runs as written.
      launchFor: () => ({ program: canonicalPath('/usr/bin/false'), args: [], cwd: this.o.projectRoot }),
      // Every task of the group was made from its plan (drive), so each has its purpose there.
      folder: () => this.o.sentinel.attemptTmp(),
      begin: (task, attempt, policy) => this.begin(plan.agent, (tmp) => this.promptFor(group, plan, task, tmp), attempt, policy),
      ...(this.o.engine === undefined ? {} : { engine: this.o.engine }),
      ...(this.o.schedule === undefined ? {} : { schedule: this.o.schedule }),
    });
    this.supervisors.set(group, supervisor);
    return supervisor;
  }

  /** The plan's tasks, created once each; then the first unfinished one in the order written gets an attempt. */
  private drive(group: string, supervisor: Supervisor): void {
    // Only groups with a plan are driven (tick's query joins group_plans).
    const plan = groupPlan(this.o.db, group) as GroupPlan;
    if (plan.planned === true) {
      this.drivePlanned(group, supervisor, plan);
      return;
    }
    this.o.sentinel.leaderWrite(() => {
      const made = new Map(groupTasks(this.o.db, group).map((t) => [t.id, t.state]));
      for (const t of plan.tasks) {
        const id = `${group}.${t.id}`;
        if (!made.has(id)) {
          supervisor.propose(JSON.stringify({ kind: 'create_task', id, purpose: t.purpose, criteria: t.criteria }));
          made.set(id, 'proposed');
        }
      }
      // In a terminal group, a task that failed for good (its retries spent, or stopped for what it did) means the plan
      // cannot be finished: the group fails now, rather than waiting out its deadline with nothing left to run.
      const terminal = (this.o.db.prepare('SELECT completion FROM task_groups WHERE id = ?').get(group) as { completion: string }).completion === 'terminal';
      if (terminal && plan.tasks.some((t) => ['failed', 'reaped'].includes(made.get(`${group}.${t.id}`) as string))) {
        endGroup(this.o.db, group, 'failed', 'futility', this.o.now());
        return;
      }
      for (const t of plan.tasks) {
        const id = `${group}.${t.id}`;
        const state = made.get(id) as string;
        if (state === 'succeeded') continue;
        // An unfinished task waits on its attempt; a failed one ends the group's work, which the supervisor judges.
        if (this.due(id, state)) supervisor.propose(JSON.stringify({ kind: 'start_attempt', task: id }));
        break;
      }
      if (plan.tasks.every((t) => FINAL_TASK.has(made.get(`${group}.${t.id}`) as string))) supervisor.assess();
    });
  }

  /**
   * A group planned from its goal (decision log §73): first the agent plans, reading the project and changing
   * nothing; its plan is a proposal, put to the human only if the project is at observe; then each task it proposed
   * runs in turn, through the wall like any other.
   */
  private drivePlanned(group: string, supervisor: Supervisor, plan: GroupPlan): void {
    // In the order the plan gave them (the order they were created), never sorted by name.
    const tasks = this.o.db.prepare('SELECT id, state FROM tasks WHERE group_id = ? ORDER BY rowid').all(group) as { id: string; state: string }[];
    // A refused plan is planned once more (the second planning task); from then on that one is the plan.
    const again = tasks.some((t) => t.id === `plan-${group}.again`);
    const planning = again ? `plan-${group}.again` : `plan-${group}`;
    const planned = tasks.filter((t) => !t.id.startsWith('plan-') && !t.id.startsWith('check-'));
    const state = tasks.find((t) => t.id === planning)?.state;
    if (state === undefined || this.due(planning, state)) {
      supervisor.plan('goal', `Plan the work for: ${plan.purpose}`, again);
      return;
    }
    if (state === 'failed') {
      this.o.sentinel.leaderWrite(() => {
        endGroup(this.o.db, group, 'failed', 'futility', this.o.now());
      });
      return;
    }
    if (state !== 'succeeded') return;
    if (planned.length === 0) {
      this.o.sentinel.leaderWrite(() => {
        this.review(group, supervisor, planning, plan, again);
      });
      return;
    }
    this.o.sentinel.leaderWrite(() => {
      for (const t of planned) {
        if (t.state === 'succeeded') continue;
        if (this.due(t.id, t.state)) supervisor.propose(JSON.stringify({ kind: 'start_attempt', task: t.id }));
        break;
      }
      if (planned.every((t) => FINAL_TASK.has(t.state))) supervisor.assess();
    });
  }

  /**
   * The plan the agent wrote: taken as it is, or put to the person when the project is at observe. A plan that breaks
   * the limits is refused and planned once more, told why; a second refusal fails the group.
   */
  private review(group: string, supervisor: Supervisor, planning: string, plan: GroupPlan, again: boolean): void {
    const at = this.o.now();
    const id = `run-plan-${group}`;
    const asked = request(this.o.db, id);
    if (asked === undefined) {
      const proposed = this.readPlan(planning);
      if (proposed === undefined) return;
      if (typeof proposed === 'string') {
        audited(this.o.db, at, { event: 'plan.refused', group, why: proposed, again: !again }, () => undefined);
        if (again) endGroup(this.o.db, group, 'failed', 'futility', at);
        else supervisor.plan('goal', `Plan the work again for: ${plan.purpose}`, true);
        return;
      }
      const root = loadContract(this.o.db, currentRoot(this.o.db), this.o.custody.verifyKeys('contract.award')).contract;
      const preset = (root as Extract<typeof root, { kind: 'root' }>).preset ?? 'supervised';
      // The person started this work; its plan runs within the group they started, so it needs no second yes (founder
      // ruling, 2026-12-04). Only an observe project, where the person sees each step, is asked. Taken whole or not
      // at all, and recorded as taken with no passkey.
      if (preset !== 'observe') {
        together(this.o.db, () => {
          audited(this.o.db, at, { event: 'plan.accepted', group, passkey: false }, () => undefined);
          this.create(group, supervisor, proposed);
        });
        return;
      }
      addRequest(this.o.db, {
        id, projectId: root.projectId, subject: { ask: 'run plan', group, tasks: proposed },
        // Shown whole: readPlan keeps every line short enough, so nothing you approve is hidden past a cut.
        view: cleanView([`Run the plan the agent proposed for ${group}?`, ...proposed.map((t) => `- ${t.id}: ${t.purpose}`)].map((l) => l.replace(/\s+/g, ' ')).join('\n')),
        requestedBy: { sentinel: true }, requestedAt: at, preset,
      });
      return;
    }
    // Answered by the person, or approved with a passkey: either decides a plan.
    const decided = decisionOn(this.o.db, id);
    if (decided === 'approve' && this.o.db.prepare('SELECT 1 FROM handled_requests WHERE request = ?').get(id) === undefined) {
      // The plan is taken whole or not at all: never marked done with its tasks half made.
      together(this.o.db, () => {
        markHandled(this.o.db, id, at);
        this.create(group, supervisor, (asked.request.subject as unknown as { tasks: { id: string; purpose: string }[] }).tasks);
      });
    } else if (decided === 'deny') {
      endGroup(this.o.db, group, 'ended', 'stopped_by_human', at);
    }
  }

  private create(group: string, supervisor: Supervisor, tasks: readonly { readonly id: string; readonly purpose: string }[]): void {
    for (const t of tasks) supervisor.propose(JSON.stringify({ kind: 'create_task', id: `${group}.${t.id}`, purpose: t.purpose, criteria: ['goal'] }));
  }

  /**
   * The plan file the planning attempt wrote in its own temporary folder, read strictly: one to sixteen tasks, each a
   * plain id and a purpose. Anything else is the reason it is refused.
   */
  private readPlan(planning: string): { id: string; purpose: string }[] | string | undefined {
    const attempt = (this.o.db.prepare('SELECT id FROM attempts WHERE task = ? ORDER BY number DESC LIMIT 1').get(planning) as { id: string }).id;
    // An attempt that succeeded was started, so its folder was recorded (begin).
    const folder = this.o.db.prepare("SELECT json_extract(body, '$.tmp') AS tmp FROM audit_entries WHERE json_extract(body, '$.event') = 'attempt.folder' AND json_extract(body, '$.attempt') = ? ORDER BY seq DESC LIMIT 1").get(attempt) as { tmp: string };
    const file = join(folder.tmp, PLAN_FILE);
    let text: string;
    if (this.o.remote === true) {
      // In Standard mode only the agent host can read the attempt's folder: asked once, the answer is read next round.
      if (!this.fetched.has(attempt)) {
        this.fetched.set(attempt, undefined);
        void this.o.sentinel.readAttemptFile(file).then((t) => this.fetched.set(attempt, t ?? null), () => this.fetched.set(attempt, null));
        return undefined;
      }
      const got = this.fetched.get(attempt);
      if (got === undefined) return undefined;
      if (got === null) return 'the agent wrote no plan';
      if (Buffer.byteLength(got) > MAX_PLAN_BYTES) return 'the plan is over 32 KiB';
      text = got;
    } else {
      // Opened without following a link, then checked and read through the same descriptor, so what is checked is
      // what is read: a plain file the attempt wrote, of at most 32 KiB.
      let fd: number;
      try {
        fd = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
      } catch (e) {
        return (e as NodeJS.ErrnoException).code === 'ENOENT' ? 'the agent wrote no plan' : 'the plan is not a plain file';
      }
      try {
        const st = fstatSync(fd);
        if (!st.isFile() || st.nlink !== 1) return 'the plan is not a plain file';
        if (st.size > MAX_PLAN_BYTES) return 'the plan is over 32 KiB';
        const buf = Buffer.alloc(st.size);
        readSync(fd, buf, 0, st.size, 0);
        text = buf.toString('utf8');
      } finally {
        closeSync(fd);
      }
    }
    let raw: unknown;
    try {
      raw = strictParse(text, { maxBytes: MAX_PLAN_BYTES, maxDepth: 4, maxStringLength: 2000, maxMembers: 64 });
    } catch {
      return 'the plan is not one strict JSON object';
    }
    const list = (raw as { tasks?: unknown } | null)?.tasks;
    if (!Array.isArray(list) || list.length < 1 || list.length > 16) return 'the plan has no list of 1 to 16 tasks';
    const seen = new Set<string>();
    const out: { id: string; purpose: string }[] = [];
    for (const t of list as { id?: unknown; purpose?: unknown }[]) {
      if (typeof t.id !== 'string' || !/^[a-z0-9][a-z0-9-]{0,31}$/.test(t.id) || seen.has(t.id)) return 'a task id in the plan is not a short plain name, unique';
      if (typeof t.purpose !== 'string' || t.purpose.trim().length === 0 || t.purpose.length > MAX_PURPOSE || cleanView(t.purpose) !== t.purpose) return `a task in the plan has no plain purpose of at most ${String(MAX_PURPOSE)} characters`;
      seen.add(t.id);
      out.push({ id: t.id, purpose: t.purpose });
    }
    return out;
  }

  /**
   * Whether a task needs an attempt started now: it has never had one; or, within the cap on attempts and with none
   * running, its last was lost with a node that died (never one stopped for what it did), or failed in a way worth
   * retrying and its retry is overdue.
   */
  private due(task: string, state: string): boolean {
    if (liveAttempt(this.o.db, task) !== undefined) return false;
    if (state === 'proposed') return true;
    if (state !== 'active') return false;
    // An active task has had an attempt, and with none live its last has ended.
    const last = this.o.db.prepare('SELECT id, number, outcome, ended_at FROM attempts WHERE task = ? ORDER BY number DESC LIMIT 1').get(task) as { id: string; number: number; outcome: string; ended_at: string };
    if (last.number >= ATTEMPTS_PER_TASK) return false;
    // A retry the supervisor scheduled but never ran (this node started after it): run it once its backoff, and a
    // minute's grace for the supervisor's own timer, are over.
    if (last.outcome === 'failed_retryable') return Date.parse(this.o.now()) - Date.parse(last.ended_at) > retryDelayMs(last.number + 1) + 60_000;
    if (last.outcome !== 'reaped') return false;
    return this.o.db.prepare("SELECT 1 FROM audit_entries WHERE json_extract(body, '$.event') = 'attempt.lost_with_node' AND json_extract(body, '$.attempt') = ?").get(last.id) !== undefined;
  }

  /** The sandbox for one attempt: what its task contract allows, and the gateway. */
  private policyFor(c: Contract): SandboxPolicy {
    const a = effectiveAuthority(c);
    return {
      projectRoot: this.o.projectRoot, read: a.files.read, write: a.files.write, system: systemRoots(this.o.platform), devices: devicePaths(),
      // Every attempt gets its own folder from the hands when it starts (begin, folder); none is used from here.
      tmp: canonicalPath(join(this.o.stateDir, 'no-folder-yet')), env: {},
      limits: { files: 4096, cpuSeconds: 3600, fileSizeBytes: 64 << 20, processes: 100_000 }, channels: [GATEWAY],
    };
  }

  /** What the agent is told: its task, in its group's purpose; or, planning, how to write its plan. */
  private promptFor(group: string, plan: GroupPlan, task: string, tmp: string): string {
    if (task === `plan-${group}` || task === `plan-${group}.again`) {
      // Planning again: told exactly why the first plan was refused (the reason readPlan gave, recorded with it).
      const refused = task === `plan-${group}` ? undefined : (this.o.db.prepare("SELECT json_extract(body, '$.why') AS why FROM audit_entries WHERE json_extract(body, '$.event') = 'plan.refused' AND json_extract(body, '$.group') = ? ORDER BY seq DESC LIMIT 1").get(group) as { why: string }).why;
      return `${refused === undefined ? '' : `A plan written before for this goal was refused, because ${refused}. Write a new one that keeps to the limits below.\n\n`}Plan the work to meet this goal: ${plan.purpose}\n\nRead the project; do not change it (you cannot). Then write the plan as JSON to ${join(tmp, PLAN_FILE)}, exactly in this form: {"tasks":[{"id":"short-name","purpose":"what to do, in a sentence or two"}]}, with 1 to 16 tasks in the order to do them. Each id is lowercase letters, digits and hyphens, at most 32 characters, and unique. Each purpose is plain text on one line, at most ${String(MAX_PURPOSE)} characters: a plan that breaks these limits is refused, so split a task rather than write a long purpose. Each task is done later by an agent like you, with only its purpose to go on. When the file is written, stop.`;
    }
    const written = plan.tasks.find((t) => `${group}.${t.id}` === task);
    const purpose = written?.purpose ?? (this.o.db.prepare('SELECT purpose FROM tasks WHERE id = ?').get(task) as { purpose: string }).purpose;
    return `${purpose}\n\nThis is one task of a group of work: ${plan.purpose}\nWork only in this project. When the task is done, stop.`;
  }

  private async begin(agent: { readonly name: string; readonly model: string }, promptFor: (tmp: string) => string, attempt: { readonly id: string; readonly contract: string }, given: SandboxPolicy): Promise<void> {
    const adapter = this.o.adapters?.[agent.name] ?? (Object.hasOwn(ADAPTERS, agent.name) ? ADAPTERS[agent.name] : undefined);
    if (adapter === undefined) throw new Error(`AAS cannot box the agent ${agent.name}.`);
    const setup = this.o.agent(agent.name);
    if (setup === undefined) throw new Error(`The agent ${agent.name} is not set up on this machine: connect it in the console’s setup (aas open), then start the work again.`);
    // Its temporary folder is made where it runs (the agent host's, in Standard mode), and recorded.
    const tmp = await this.o.sentinel.attemptTmp();
    this.o.sentinel.leaderWrite(() => {
      audited(this.o.db, this.o.now(), { event: 'attempt.folder', attempt: attempt.id, tmp }, () => undefined);
    });
    const policy: SandboxPolicy = { ...given, tmp: canonicalPath(tmp) };
    const prompt = promptFor(tmp);
    await startBoxed(this.o.sentinel, adapter, {
      attempt, policy, upstream: setup.upstream, model: agent.model, binary: setup.binary, prompt, stateDir: join(this.o.stateDir, 'agents'),
      ...(this.o.transport === undefined ? {} : { transport: this.o.transport }),
    });
  }
}
