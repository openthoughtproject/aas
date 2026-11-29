import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { PROJECT_FILE, findProject, initProject, readProject, writeProject } from '../src/index.js';

const dir = realpathSync(mkdtempSync(join(tmpdir(), 'aas-project-')));
afterAll(() => {
  rmSync(dir, { recursive: true, force: true });
});

describe('a project', () => {
  it('is made by init: aas.yaml at the folder\'s root, with a random id and safe defaults', () => {
    const folder = join(dir, 'novel');
    mkdirSync(folder);
    const p = initProject(folder, { name: 'novelist', commitLibrary: true });
    expect(p).toMatchObject({ name: 'novelist', autonomy: 'supervised', library: { commitToGit: true, licence: 'UNLICENSED' }, permissions: { read: ['.'], write: ['src'], hosts: [] } });
    expect(p.id).toMatch(/^[0-9a-f-]{36}$/);
    expect(readProject(readFileSync(join(folder, PROJECT_FILE), 'utf8'))).toEqual(p);
    expect(findProject(join(folder))).toBe(folder);
  });

  it('never nests, and is never made twice', () => {
    const outer = join(dir, 'outer');
    mkdirSync(join(outer, 'inner', 'deeper'), { recursive: true });
    initProject(outer, { name: 'outer', commitLibrary: true });
    expect(findProject(join(outer, 'inner', 'deeper'))).toBe(outer);
    expect(() => initProject(join(outer, 'inner'), { name: 'inner', commitLibrary: true })).toThrow('projects do not nest');
    expect(() => initProject(outer, { name: 'outer', commitLibrary: true })).toThrow('already a project');
    expect(findProject('/')).toBeUndefined();
  });

  it('keeps the living library file out of git unless told to commit it', () => {
    const repo = join(dir, 'repo');
    mkdirSync(join(repo, '.git'), { recursive: true });
    writeFileSync(join(repo, '.gitignore'), 'node_modules');
    initProject(repo, { name: 'repo-lib', commitLibrary: false, autonomy: 'observe', licence: 'MIT' });
    expect(readFileSync(join(repo, '.gitignore'), 'utf8')).toBe('node_modules\n# The living library file (AAS); remove this line to commit it.\nrepo-lib.library.yaml\n');
    const plain = join(dir, 'plain');
    mkdirSync(plain);
    initProject(plain, { name: 'plain', commitLibrary: false });
    expect(() => readFileSync(join(plain, '.gitignore'), 'utf8')).toThrow();
    const fresh = join(dir, 'fresh');
    mkdirSync(join(fresh, '.git'), { recursive: true });
    initProject(fresh, { name: 'fresh', commitLibrary: false });
    expect(readFileSync(join(fresh, '.gitignore'), 'utf8')).toContain('fresh.library.yaml');
  });

  it.each([
    ['an unknown field', (y: string) => `${y}secrets: "x"\n`, 'does not know'],
    ['another format', (y: string) => y.replace('aas-project/1', 'aas-project/2'), 'format'],
    ['an id that is not a UUID', (y: string) => y.replace(/id: "[^"]+"/, 'id: "1"'), 'random UUID'],
    ['a name with capitals', (y: string) => y.replace('name: "x"', 'name: "X"'), 'plain lowercase'],
    ['an unknown autonomy', (y: string) => y.replace('"supervised"', '"wild"'), 'autonomy'],
    ['library with more in it', (y: string) => y.replace('licence: "UNLICENSED"', 'licence: "UNLICENSED"\n  extra: 1'), 'nothing else'],
    ['a licence that is not SPDX', (y: string) => y.replace('"UNLICENSED"', '"anything goes"'), 'SPDX'],
    ['commitToGit that is not a boolean', (y: string) => y.replace('commitToGit: false', 'commitToGit: "no"'), 'true or false'],
    ['a list', () => '- a\n', 'not a map'],
    ['permissions with more in it', (y: string) => y.replace('hosts: []', 'hosts: []\n  delete: true'), 'nothing else'],
    ['a write to the whole project', (y: string) => y.replace('write:\n    - "src"', 'write:\n    - "."'), 'never the whole project'],
    ['a path out of the project', (y: string) => y.replace('read:\n    - "."', 'read:\n    - "../x"'), 'plain path'],
    ['a write that is not a list', (y: string) => y.replace('write:\n    - "src"', 'write: "src"'), 'list of paths'],
    ['a host that is not a name', (y: string) => y.replace('hosts: []', 'hosts:\n    - "http://x"'), 'host names'],
  ])('refuses %s in aas.yaml', (_name, change, why) => {
    const base = writeProject({ format: 'aas-project/1', id: '0b8f7c1e-2d3a-4b5c-8d6e-7f8091a2b3c4', name: 'x', autonomy: 'supervised', library: { commitToGit: false, licence: 'UNLICENSED' }, permissions: { read: ['.'], write: ['src'], hosts: [] } });
    expect(() => readProject(change(base))).toThrow(why);
  });

  it('refuses a name that is not plain', () => {
    const folder = join(dir, 'bad');
    mkdirSync(folder);
    expect(() => initProject(folder, { name: '../x', commitLibrary: true })).toThrow('plain lowercase');
  });

  it('reads the agent and the groups of work written in it, and refuses anything else', () => {
    mkdirSync(join(dir, 'grouped-base'));
    const base = writeProject(initProject(join(dir, 'grouped-base'), { name: 'g', commitLibrary: true })).trimEnd();
    const group = { id: 'tidy', purpose: 'Keep the code tidy', completion: 'terminal', hours: 2, budget: '5.00 USD',
      goals: [{ id: 'formatted', statement: 'The code is formatted', check: { program: '/bin/sh', args: ['-c', 'exit 0'] } }, { id: 'read', statement: 'The README says how' }],
      tasks: [{ id: 'format', purpose: 'Format every file in src', criteria: ['formatted'] }, { id: 'doc', purpose: 'Say how in the README', criteria: ['read', 'formatted'] }] };
    const withAll = (agent: unknown, groups: unknown) => `${base}\nagent: ${JSON.stringify(agent)}\ngroups: ${JSON.stringify(groups)}\n`;
    const p = readProject(withAll({ name: 'claude-code', model: 'claude-sonnet-5-5' }, [group]));
    expect(p.agent).toEqual({ name: 'claude-code', model: 'claude-sonnet-5-5' });
    expect(p.groups).toEqual([group]);
    // Written back, it reads the same.
    expect(readProject(writeProject(p))).toEqual(p);
    const refused = (agent: unknown, groups: unknown, why: string) => {
      expect(() => readProject(withAll(agent, groups))).toThrow(why);
    };
    const ok = { name: 'codex', model: 'gpt-5' };
    refused('x', [group], 'agent is a map');
    refused({ name: 'vim', model: 'm' }, [group], 'agent.name is one of');
    refused({ name: 'codex', model: 'no spaces' }, [group], 'agent.model is a model name');
    refused({ name: 'codex', model: 'm', extra: 1 }, [group], 'agent has fields AAS does not know (extra)');
    refused(ok, 'x', 'groups is a list');
    refused(ok, ['x'], 'groups[0] is a map');
    refused(ok, [{ ...group, id: 'a b' }], 'groups[0].id is plain');
    refused(ok, [group, group], 'two groups are called tidy');
    refused(ok, [{ ...group, completion: 'forever' }], 'completion is terminal or standing');
    refused(ok, [{ ...group, hours: 0 }], 'hours is a whole number');
    refused(ok, [{ ...group, budget: '5 dollars' }], 'budget is an amount and a currency');
    refused(ok, [{ ...group, goals: [] }], 'goals lists 1 to 16 goals');
    refused(ok, [{ ...group, goals: ['x'] }], 'goals[0] is a map');
    refused(ok, [{ ...group, goals: [{ statement: 'x' }] }], 'goals[0] needs id');
    refused(ok, [{ ...group, goals: [group.goals[1], group.goals[1]] }], 'unique in its group');
    refused(ok, [{ ...group, goals: [{ id: 'g', statement: 'x', check: 'run it' }] }], 'check is a map');
    refused(ok, [{ ...group, goals: [{ id: 'g', statement: 'x', check: { program: 'sh', args: [] } }] }], 'check.program is an absolute path');
    refused(ok, [{ ...group, goals: [{ id: 'g', statement: 'x', check: { program: '/bin/sh', args: [1] } }] }], 'check.args is a list');
    refused(ok, [{ ...group, goals: [{ id: 'g', statement: '\u0007' }] }], 'statement is plain text');
    refused(ok, [{ ...group, tasks: [] }], 'tasks lists 1 to 64 tasks');
    refused(ok, [{ ...group, tasks: ['x'] }], 'tasks[0] is a map');
    refused(ok, [{ ...group, tasks: [{ id: 'check-1', purpose: 'p', criteria: ['read'] }] }], 'not starting check-');
    refused(ok, [{ ...group, tasks: [{ id: 't', purpose: 'p', criteria: ['nope'] }] }], "criteria names one or more of its group's goals");
  });
});
