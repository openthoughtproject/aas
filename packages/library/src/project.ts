import { randomUUID } from 'node:crypto';
import { appendFileSync, existsSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import type { Json } from '@aas/core';
import { AasFailure } from '@aas/core';
import { portablePath } from './model.js';
import { readYaml, writeYaml } from './yaml.js';

/**
 * The project file (catalogue "Project"; decision log §19, §31, §32): `aas.yaml` at a folder's root makes
 * the folder a project. It is a proposal the human edits freely; the live grant is the root contract.
 * Projects do not nest: init refuses inside one. Init asks whether to commit the living library file to
 * git, and adds it to .gitignore if not (§31).
 */

export const PROJECT_FILE = 'aas.yaml';
export const PROJECT_FORMAT = 'aas-project/1';

export type ProjectFile = {
  readonly format: typeof PROJECT_FORMAT;
  readonly id: string;
  readonly name: string;
  readonly autonomy: 'observe' | 'supervised' | 'autonomous';
  readonly library: { readonly commitToGit: boolean; readonly licence: string };
  /** The ceiling of everything in the project (§19): applying it, with your passkey, issues the root grant. */
  readonly permissions: { readonly read: readonly string[]; readonly write: readonly string[]; readonly hosts: readonly string[] };
  /** The boxed agent that does the work, and the model it uses (Phase 11). */
  readonly agent?: ProjectAgent;
  /** Groups of work you can start with `aas start <group>` (decision log §73). */
  readonly groups?: readonly ProjectGroup[];
};

export const AGENTS = ['claude-code', 'codex', 'opencode', 'cursor'] as const;
export type ProjectAgent = { readonly name: (typeof AGENTS)[number]; readonly model: string };

/** One group of work, as you write it: what it is for, how long it may run, what it may spend, its goals and its tasks. */
export type ProjectGroup = {
  readonly id: string;
  readonly purpose: string;
  readonly completion: 'terminal' | 'standing';
  /** A terminal group's deadline, or a standing group's lease, in hours from its start. */
  readonly hours: number;
  /** The group's budget, as "<amount> <currency>" (for example "5.00 USD"). */
  readonly budget: string;
  readonly goals: readonly { readonly id: string; readonly statement: string; readonly check?: { readonly program: string; readonly args: readonly string[] } }[];
  readonly tasks: readonly { readonly id: string; readonly purpose: string; readonly criteria: readonly string[] }[];
};

const NAME = /^[a-z0-9][a-z0-9._-]{0,63}$/;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const LICENCE = /^(UNLICENSED|[A-Za-z0-9.+-]{1,64}( (AND|OR|WITH) [A-Za-z0-9.+-]{1,64}){0,7})$/;

const refuse = (why: string): never => {
  throw new AasFailure('usage.invalid_argument', `aas.yaml is refused: ${why}.`, {});
};

const ID = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/;
const MODEL = /^[A-Za-z0-9][A-Za-z0-9._:/-]{0,127}$/;
const BUDGET = /^(0|[1-9][0-9]{0,9})(\.[0-9]{1,6})? [A-Z]{3}$/;
const isMap = (v: Json | undefined): v is Record<string, Json> => v !== null && v !== undefined && typeof v === 'object' && !Array.isArray(v);
const only = (v: Record<string, Json>, keys: readonly string[], what: string, required: readonly string[] = keys): void => {
  const extra = Object.keys(v).filter((k) => !keys.includes(k));
  if (extra.length > 0) refuse(`${what} has fields AAS does not know (${extra.join(', ')})`);
  const missing = required.filter((k) => !Object.hasOwn(v, k));
  if (missing.length > 0) refuse(`${what} needs ${missing.join(', ')}`);
};
// No control characters: a statement or purpose is shown to the human, and a terminal must never act on it.
const plain = (v: string): boolean => Array.from({ length: v.length }, (_, i) => v.charCodeAt(i)).every((n) => n >= 0x20 && n !== 0x7f);
const text = (v: Json | undefined, what: string, max = 2000): string => (typeof v === 'string' && v.trim().length > 0 && v.length <= max && plain(v) ? v : refuse(`${what} is plain text of at most ${String(max)} characters`));

function readAgent(v: Json | undefined): ProjectAgent | undefined {
  if (v === undefined) return undefined;
  if (!isMap(v)) return refuse('agent is a map');
  only(v, ['name', 'model'], 'agent');
  if (!AGENTS.includes(v.name as ProjectAgent['name'])) refuse(`agent.name is one of ${AGENTS.join(', ')}`);
  if (typeof v.model !== 'string' || !MODEL.test(v.model)) refuse('agent.model is a model name');
  return { name: v.name as ProjectAgent['name'], model: v.model as string };
}

function readGroups(v: Json | undefined): ProjectGroup[] | undefined {
  if (v === undefined) return undefined;
  if (!Array.isArray(v) || v.length > 32) return refuse('groups is a list of at most 32 groups');
  const seen = new Set<string>();
  return v.map((g, i) => {
    const at = `groups[${String(i)}]`;
    if (!isMap(g)) return refuse(`${at} is a map`);
    only(g, ['id', 'purpose', 'completion', 'hours', 'budget', 'goals', 'tasks'], at);
    if (typeof g.id !== 'string' || !ID.test(g.id)) refuse(`${at}.id is plain letters, digits, _ and -`);
    // goal is the name of groups planned from a goal; check- and plan- start the Sentinel's own tasks' names.
    const gid = g.id as string;
    if (gid === 'goal' || gid.startsWith('check-') || gid.startsWith('plan-')) refuse(`${at}.id may not be goal, or start check- or plan-`);
    if (seen.has(g.id as string)) refuse(`two groups are called ${g.id as string}`);
    seen.add(g.id as string);
    if (g.completion !== 'terminal' && g.completion !== 'standing') refuse(`${at}.completion is terminal or standing`);
    if (typeof g.hours !== 'number' || !Number.isInteger(g.hours) || g.hours < 1 || g.hours > 24 * 30) refuse(`${at}.hours is a whole number of hours, 1 to 720`);
    if (typeof g.budget !== 'string' || !BUDGET.test(g.budget)) refuse(`${at}.budget is an amount and a currency, like "5.00 USD"`);
    if (!Array.isArray(g.goals) || g.goals.length < 1 || g.goals.length > 16) refuse(`${at}.goals lists 1 to 16 goals`);
    const goalIds = new Set<string>();
    const goals = (g.goals as Json[]).map((goal, j) => {
      const gw = `${at}.goals[${String(j)}]`;
      if (!isMap(goal)) return refuse(`${gw} is a map`);
      only(goal, ['id', 'statement', 'check'], gw, ['id', 'statement']);
      if (typeof goal.id !== 'string' || !ID.test(goal.id) || goalIds.has(goal.id)) refuse(`${gw}.id is a plain name, unique in its group`);
      goalIds.add(goal.id as string);
      const check = goal.check;
      if (check !== undefined) {
        if (!isMap(check)) return refuse(`${gw}.check is a map`);
        only(check, ['program', 'args'], `${gw}.check`);
        if (typeof check.program !== 'string' || !check.program.startsWith('/')) refuse(`${gw}.check.program is an absolute path`);
        if (!Array.isArray(check.args) || check.args.length > 32 || !check.args.every((a) => typeof a === 'string' && a.length <= 512)) refuse(`${gw}.check.args is a list of arguments`);
      }
      return { id: goal.id as string, statement: text(goal.statement, `${gw}.statement`), ...(isMap(check) ? { check: { program: check.program as string, args: check.args as string[] } } : {}) };
    });
    if (!Array.isArray(g.tasks) || g.tasks.length < 1 || g.tasks.length > 64) refuse(`${at}.tasks lists 1 to 64 tasks`);
    const taskIds = new Set<string>();
    const tasks = (g.tasks as Json[]).map((t, j) => {
      const tw = `${at}.tasks[${String(j)}]`;
      if (!isMap(t)) return refuse(`${tw} is a map`);
      only(t, ['id', 'purpose', 'criteria'], tw);
      if (typeof t.id !== 'string' || !ID.test(t.id) || t.id.startsWith('check-') || taskIds.has(t.id)) refuse(`${tw}.id is a plain name, unique in its group, not starting check-`);
      taskIds.add(t.id as string);
      if (!Array.isArray(t.criteria) || t.criteria.length < 1 || !t.criteria.every((c) => typeof c === 'string' && goalIds.has(c))) refuse(`${tw}.criteria names one or more of its group's goals`);
      return { id: t.id as string, purpose: text(t.purpose, `${tw}.purpose`), criteria: t.criteria as string[] };
    });
    return { id: g.id as string, purpose: text(g.purpose, `${at}.purpose`, 512), completion: g.completion as ProjectGroup['completion'], hours: g.hours as number, budget: g.budget as string, goals, tasks };
  });
}

/** Reads and checks a project file; nothing unknown is accepted. */
export function readProject(text: string): ProjectFile {
  const v = readYaml(text, 64 * 1024);
  if (v === null || typeof v !== 'object' || Array.isArray(v)) return refuse('it is not a map');
  const p = v;
  const extra = Object.keys(p).filter((k) => !['format', 'id', 'name', 'autonomy', 'library', 'permissions', 'agent', 'groups'].includes(k));
  if (extra.length > 0) refuse(`it has fields AAS does not know (${extra.join(', ')})`);
  if (p.format !== PROJECT_FORMAT) refuse(`its format is not ${PROJECT_FORMAT}`);
  if (typeof p.id !== 'string' || !UUID.test(p.id)) refuse('its id is not a random UUID');
  if (typeof p.name !== 'string' || !NAME.test(p.name)) refuse('its name is not a plain lowercase name');
  if (p.autonomy !== 'observe' && p.autonomy !== 'supervised' && p.autonomy !== 'autonomous') refuse('autonomy is observe, supervised or autonomous');
  const lib = p.library;
  if (lib === null || typeof lib !== 'object' || Array.isArray(lib) || Object.keys(lib).sort().join(',') !== 'commitToGit,licence') return refuse('library has commitToGit and licence, and nothing else');
  const { commitToGit, licence } = lib as { commitToGit: Json; licence: Json };
  if (typeof commitToGit !== 'boolean') refuse('library.commitToGit is true or false');
  if (typeof licence !== 'string' || !LICENCE.test(licence)) refuse('library.licence is an SPDX expression or UNLICENSED');
  const perm = p.permissions;
  if (perm === null || typeof perm !== 'object' || Array.isArray(perm) || Object.keys(perm).sort().join(',') !== 'hosts,read,write') return refuse('permissions has read, write and hosts, and nothing else');
  const lists = perm as { read: Json; write: Json; hosts: Json };
  const paths = (v: Json, what: string, write: boolean): string[] => {
    if (!Array.isArray(v) || v.length > 64 || !v.every((x) => typeof x === 'string')) return refuse(`permissions.${what} is a list of paths`);
    return (v).map((x) => {
      if (write && x === '.') return refuse('permissions.write names folders, never the whole project');
      return portablePath(x, `permissions.${what}`);
    });
  };
  if (!Array.isArray(lists.hosts) || lists.hosts.length > 64 || !lists.hosts.every((h) => typeof h === 'string' && /^[a-z0-9.-]{1,253}$/.test(h))) refuse('permissions.hosts is a list of host names');
  const agent = readAgent(p.agent);
  const groups = readGroups(p.groups);
  return { format: PROJECT_FORMAT, id: p.id as string, name: p.name as string, autonomy: p.autonomy as ProjectFile['autonomy'], library: { commitToGit: commitToGit as boolean, licence: licence as string }, permissions: { read: paths(lists.read, 'read', false), write: paths(lists.write, 'write', true), hosts: lists.hosts as string[] },
    ...(agent === undefined ? {} : { agent }), ...(groups === undefined ? {} : { groups }) };
}

export function writeProject(p: ProjectFile): string {
  return writeYaml({ format: p.format, id: p.id, name: p.name, autonomy: p.autonomy, library: { commitToGit: p.library.commitToGit, licence: p.library.licence }, permissions: { read: [...p.permissions.read], write: [...p.permissions.write], hosts: [...p.permissions.hosts] },
    ...(p.agent === undefined ? {} : { agent: { name: p.agent.name, model: p.agent.model } }),
    ...(p.groups === undefined ? {} : { groups: JSON.parse(JSON.stringify(p.groups)) as Json }) });
}

/** The project folder containing `dir` (itself or the nearest folder above with aas.yaml), if any. */
export function findProject(dir: string): string | undefined {
  for (let d = resolve(dir); ; d = dirname(d)) {
    if (existsSync(join(d, PROJECT_FILE))) return d;
    if (dirname(d) === d) return undefined;
  }
}

/** Makes `dir` a project: writes aas.yaml and, unless the library file is to be committed, ignores it in git. */
export function initProject(dir: string, o: { readonly name: string; readonly commitLibrary: boolean; readonly autonomy?: ProjectFile['autonomy']; readonly licence?: string }): ProjectFile {
  const folder = resolve(dir);
  const inside = findProject(folder);
  if (inside !== undefined) throw new AasFailure('conflict.version_mismatch', inside === folder ? 'This folder is already a project.' : `This folder is inside the project at ${inside}; projects do not nest.`, { project: inside });
  if (!NAME.test(o.name)) throw new AasFailure('usage.invalid_argument', 'A project name is a plain lowercase name (letters, digits, . _ -).', {});
  // Starter permissions (§19): read the project, write its src folder, no network. Edit aas.yaml, then grant.
  const p: ProjectFile = { format: PROJECT_FORMAT, id: randomUUID(), name: o.name, autonomy: o.autonomy ?? 'supervised', library: { commitToGit: o.commitLibrary, licence: o.licence ?? 'UNLICENSED' }, permissions: { read: ['.'], write: ['src'], hosts: [] } };
  readProject(writeProject(p));
  writeFileSync(join(folder, PROJECT_FILE), writeProject(p), { flag: 'wx', mode: 0o644 });
  const gitignore = join(folder, '.gitignore');
  const entry = `${o.name}.library.yaml`;
  if (!o.commitLibrary && existsSync(join(folder, '.git'))) {
    const now = existsSync(gitignore) ? readFileSync(gitignore, 'utf8') : '';
    if (!now.split('\n').includes(entry)) appendFileSync(gitignore, `${now === '' || now.endsWith('\n') ? '' : '\n'}# The living library file (AAS); remove this line to commit it.\n${entry}\n`);
  }
  return p;
}

/**
 * Gives the project in `dir` a new identity, for starting it afresh (Phase 11): its aas.yaml keeps everything but the
 * id. Returns the old id and the text it replaced, so the caller can put it back if the Sentinel refuses.
 */
export function renewProjectId(dir: string): { readonly old: string; readonly id: string; readonly before: string } {
  const file = join(resolve(dir), PROJECT_FILE);
  if (!existsSync(file)) throw new AasFailure('usage.invalid_argument', 'This folder is not a project: there is nothing to start afresh.', {});
  const before = readFileSync(file, 'utf8');
  const p = readProject(before);
  const next: ProjectFile = { ...p, id: randomUUID() };
  writeFileSync(file, writeProject(next), { mode: 0o644 });
  return { old: p.id, id: next.id, before };
}
