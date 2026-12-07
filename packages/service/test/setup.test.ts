import { chmodSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { AGENT_KINDS, agentDirs, checkBinary, chosen, codexModel, detectAgents, findIn, listFolders, loginPath, makeProject, setupSteps } from '../src/setup.js';

const dir = realpathSync(mkdtempSync(join(tmpdir(), 'aas-setup-')));
afterAll(() => {
  rmSync(dir, { recursive: true, force: true });
});
const home = join(dir, 'home');
const tool = (path: string): void => {
  mkdirSync(join(path, '..'), { recursive: true });
  writeFileSync(path, '#!/bin/sh\n');
  chmodSync(path, 0o755);
};

describe('setting the machine up from the console', () => {
  it('finds the agents where their installers put them, and reads the model Codex is set to use', () => {
    tool(join(home, '.local', 'bin', 'claude'));
    tool(join(home, '.nvm', 'versions', 'node', 'v22.1.0', 'bin', 'codex'));
    writeFileSync(join(home, '.local', 'bin', 'notrun'), 'x');
    const dirs = agentDirs(home, '/nowhere:relative/bin', '');
    expect(dirs).toContain(join(home, '.local', 'bin'));
    expect(dirs).toContain(join(home, '.nvm', 'versions', 'node', 'v22.1.0', 'bin'));
    expect(dirs.every((d) => d.startsWith('/'))).toBe(true);
    expect(findIn('notrun', dirs)).toBeUndefined();
    // Only the made-up home's folders: this machine may have real agents installed elsewhere.
    const found = detectAgents(home, dirs.filter((d) => d.startsWith(home)));
    expect(found.find((a) => a.name === 'claude-code')?.found).toBe(join(home, '.local', 'bin', 'claude'));
    expect(found.find((a) => a.name === 'codex')).toMatchObject({ found: join(home, '.nvm', 'versions', 'node', 'v22.1.0', 'bin', 'codex'), model: 'gpt-5.6-sol' });
    mkdirSync(join(home, '.codex'), { recursive: true });
    writeFileSync(join(home, '.codex', 'config.toml'), 'model = "gpt-5.7"\n');
    expect(codexModel(home)).toBe('gpt-5.7');
    expect(detectAgents(home, []).map((a) => a.found)).toEqual([null, null]);
    expect(AGENT_KINDS.map((a) => a.name)).toEqual(['claude-code', 'codex']);
    expect(agentDirs(join(dir, 'no-nvm'))).toContain('/opt/homebrew/bin');
  });

  it('asks the login shell for its PATH, and gives nothing when it does not answer', () => {
    const calls: string[] = [];
    const answer = (status: number | null, stdout: unknown) => ((sh: string) => { calls.push(sh); return { status, stdout }; }) as never;
    expect(loginPath('/bin/sh', answer(0, '/a:/b'))).toBe('/a:/b');
    expect(loginPath('relative-shell', answer(1, ''))).toBe('');
    expect(loginPath(undefined, answer(0, null))).toBe('');
    expect(calls[0]).toBe('/bin/sh');
    expect(calls[1]).toMatch(/^\/bin\/(zsh|sh)$/);
    // A real shell answers.
    expect(loginPath('/bin/sh')).toContain('/');
  });

  it('lists folders inside the home folder only, marking git repositories and projects', () => {
    mkdirSync(join(home, 'code', 'app', '.git'), { recursive: true });
    mkdirSync(join(home, 'code', 'done'), { recursive: true });
    writeFileSync(join(home, 'code', 'done', 'aas.yaml'), '');
    mkdirSync(join(home, 'code', '.hidden'), { recursive: true });
    writeFileSync(join(home, 'code', 'file.txt'), '');
    symlinkSync(join(home, 'code', 'app'), join(home, 'code', 'link'));
    symlinkSync(join(home, 'code', 'gone'), join(home, 'code', 'dangling'));
    const top = listFolders(undefined, home);
    expect(top).toMatchObject({ path: realpathSync(home), parent: null, home: realpathSync(home) });
    const code = listFolders(join(home, 'code'), home);
    expect(code.folders.map((f) => [f.name, f.git, f.project])).toEqual([['app', true, false], ['done', false, true], ['link', true, false]]);
    expect(code.parent).toBe(join(realpathSync(home), 'code', '..'));
    expect(() => listFolders(dir, home)).toThrow('inside your home folder');
    expect(() => listFolders('relative', home)).toThrow('full path');
    expect(() => listFolders(join(home, 'missing'), home)).toThrow('no such folder');
    expect(() => chosen(join(home, 'code', 'file.txt'), home)).toThrow('not a folder');
  });

  it('makes a folder a project with the agent set up, keeps one that already is, and refuses the home folder', () => {
    mkdirSync(join(home, 'code', 'new'), { recursive: true });
    expect(makeProject({ path: join(home, 'code', 'new'), name: 'new', commitLibrary: false, home, agent: { name: 'claude-code', model: 'claude-sonnet-5-5' } })).toEqual({ root: join(realpathSync(home), 'code', 'new'), created: true });
    const yaml = readFileSync(join(home, 'code', 'new', 'aas.yaml'), 'utf8');
    expect(yaml).toContain('name: "new"');
    expect(yaml).toContain('claude-code');
    expect(makeProject({ path: join(home, 'code', 'new'), name: 'other', commitLibrary: false, home })).toMatchObject({ created: false });
    mkdirSync(join(home, 'code', 'plain'), { recursive: true });
    expect(makeProject({ path: join(home, 'code', 'plain'), name: 'plain', commitLibrary: true, home }).created).toBe(true);
    expect(readFileSync(join(home, 'code', 'plain', 'aas.yaml'), 'utf8')).not.toContain('agent');
    expect(() => makeProject({ path: home, name: 'all', commitLibrary: false, home })).toThrow('not your whole home folder');
    mkdirSync(join(home, 'code', 'bad'), { recursive: true });
    expect(() => makeProject({ path: join(home, 'code', 'bad'), name: 'Bad Name', commitLibrary: false, home })).toThrow('plain lowercase name');
  });

  it('checks an agent’s executable as the person sees it, and serves each step under its setup name', () => {
    expect(checkBinary(join(home, '.local', 'bin', 'claude'))).toEqual({ real: join(home, '.local', 'bin', 'claude'), runnable: true });
    expect(checkBinary(join(home, '.local', 'bin', 'notrun')).runnable).toBe(false);
    expect(checkBinary(join(home, 'code')).runnable).toBe(false);
    expect(() => checkBinary('claude')).toThrow('full path');
    expect(() => checkBinary(join(home, 'missing'))).toThrow('path that exists');
    const steps = setupSteps(home, { PATH: join(home, '.local', 'bin') }, () => '');
    expect(Object.keys(steps).sort()).toEqual(['setup.binary', 'setup.detect', 'setup.folders', 'setup.project']);
    expect((steps['setup.detect']?.({}) as { agents: { name: string; found: string | null }[] }).agents.find((a) => a.name === 'claude-code')?.found).toBe(join(home, '.local', 'bin', 'claude'));
    expect((steps['setup.binary']?.({ path: join(home, '.local', 'bin', 'claude') }) as { runnable: boolean }).runnable).toBe(true);
    expect(() => steps['setup.binary']?.({})).toThrow('full path');
    expect((steps['setup.folders']?.({}) as { path: string }).path).toBe(realpathSync(home));
    mkdirSync(join(home, 'code', 'stepped'), { recursive: true });
    expect(steps['setup.project']?.({ path: join(home, 'code', 'stepped'), name: 'stepped', commitLibrary: true, agent: { name: 'codex', model: 'gpt-5.6-sol' } })).toMatchObject({ created: true });
    expect(readFileSync(join(home, 'code', 'stepped', 'aas.yaml'), 'utf8')).toContain('codex');
    mkdirSync(join(home, 'code', 'bare'), { recursive: true });
    expect(steps['setup.project']?.({ path: join(home, 'code', 'bare'), name: 'bare', agent: 'not an object' })).toMatchObject({ created: true });
    expect(() => steps['setup.project']?.({})).toThrow('full path');
    expect((setupSteps(home, { SHELL: '/bin/sh' })['setup.detect']?.({}) as { agents: unknown[] }).agents).toHaveLength(2);
  });
});
