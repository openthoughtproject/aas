import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import type { AgentWritablePath, Authority, ToolManifest } from '@aas/core';
import { NO_AUTHORITY, canonicalPath, generateKeyPair, money, seedCustody, timestamp } from '@aas/core';
import { PROJECT_MIGRATIONS, attachGuardrail, migrate, open, registerTool, retireManifest } from '@aas/store';
import { LivingLibrary, checkLibrary, integrityHolds, readYaml } from '../src/index.js';

const dir = realpathSync(mkdtempSync(join(tmpdir(), 'aas-living-')));
afterAll(() => {
  rmSync(dir, { recursive: true, force: true });
});
const T = timestamp('2026-11-17T09:00:00.000Z');
const custody = seedCustody(generateKeyPair().privateKey);

function project(name: string) {
  const root = canonicalPath(join(dir, name));
  mkdirSync(join(root, 'chapters'), { recursive: true });
  const db = open(':memory:');
  migrate(db, PROJECT_MIGRATIONS, { now: T });
  const living = new LivingLibrary({ db, custody, projectRoot: root, name: 'novelist', requiresAas: '0.1.0', now: () => T });
  const declared = (over: Partial<Authority> = {}): Authority => ({ ...NO_AUTHORITY, files: { read: [root], write: [canonicalPath(join(root, 'chapters')) as AgentWritablePath] }, ...over });
  const tool = (lineage: string, version: number, code = 'console.log(1);\n', over: Partial<Authority> = {}): ToolManifest => ({ lineage, version, spec: { description: `The ${lineage} tool`, declared: declared(over), source: { language: 'node', entrypoint: 'main.js', files: { 'main.js': code } } } });
  return { root, db, living, tool, read: () => checkLibrary(readYaml(readFileSync(living.path, 'utf8'))) };
}

describe('the living library file', () => {
  it('writes a signed view of the project\'s manifests in use, and rewrites it only when they change', () => {
    const { db, living, tool, read } = project('p1');
    registerTool(db, tool('fmt', 1), T);
    attachGuardrail(db, { guardrail: { id: 'spend', version: 1, protection: 'enforced', limits: { budget: money(5_000_000n, 'USD') } }, target: 'fmt' }, undefined, T);
    expect(living.refresh()).toMatchObject({ revision: 1, written: true, skipped: [] });
    const first = read();
    expect(integrityHolds(first)).toBe(true);
    expect(first).toMatchObject({ name: 'novelist', revision: 1, licence: 'UNLICENSED', manifests: [{ kind: 'guardrail', name: 'spend', budget: { microUnits: '5000000', currency: 'USD' } }, { kind: 'tool', name: 'fmt', version: 1, declared: { files: { read: ['.'], write: ['chapters'] } } }] });
    expect(living.refresh()).toMatchObject({ revision: 1, written: false });
    // A new version: revision 2, and only that entry changes.
    const before = readFileSync(living.path, 'utf8');
    registerTool(db, tool('fmt', 2, 'console.log(2);\n'), T);
    expect(living.refresh()).toMatchObject({ revision: 2, written: true });
    const after = readFileSync(living.path, 'utf8');
    const changed = after.split('\n').filter((l, i) => l !== before.split('\n')[i]);
    expect(changed.length).toBeLessThan(8);
    expect(read().manifests.find((m) => m.kind === 'tool')).toMatchObject({ version: 2 });
    // Retired: dropped, back to version 1.
    retireManifest(db, 'fmt', 2, 'human', T);
    expect(living.refresh()).toMatchObject({ revision: 3, written: true });
    expect(read().manifests.find((m) => m.kind === 'tool')).toMatchObject({ version: 1 });
    expect(db.prepare('SELECT revision FROM library_revisions ORDER BY revision').all()).toEqual([{ revision: 1 }, { revision: 2 }, { revision: 3 }]);
  });

  it('keeps itself up to date from the leader\'s tick', () => {
    const { db, living, tool, read } = project('p6');
    let tick: () => void = () => undefined;
    const stop = living.attach({ onLeaderTick: (listen) => ((tick = listen), () => undefined) });
    registerTool(db, tool('fmt', 1), T);
    tick();
    expect(read().manifests).toHaveLength(1);
    expect(stop()).toBeUndefined();
  });

  it('restores a file changed or removed by hand, keeping its revision', () => {
    const { db, living, tool, read } = project('p2');
    registerTool(db, tool('fmt', 1), T);
    living.refresh();
    writeFileSync(living.path, 'tampered: true\n');
    expect(living.refresh()).toMatchObject({ revision: 1, written: true });
    expect(integrityHolds(read())).toBe(true);
    unlinkSync(living.path);
    expect(living.refresh()).toMatchObject({ revision: 1, written: true });
    expect(db.prepare('SELECT COUNT(*) AS n FROM library_revisions').get()).toEqual({ n: 1 });
  });

  it('leaves out what a library cannot carry, and says why', () => {
    const { db, living, tool, read } = project('p3');
    registerTool(db, tool('outside', 1, 'x;\n', { files: { read: [canonicalPath('/etc')], write: [] } }), T);
    registerTool(db, tool('Caps', 1), T);
    registerTool(db, tool('flows', 1, 'x;\n', { flows: [{ from: { projectContent: true }, to: { path: canonicalPath('/tmp/x') } }] }), T);
    attachGuardrail(db, { guardrail: { id: 'paths', version: 1, protection: 'advisory', limits: { commands: [canonicalPath('/bin/sh')] } }, target: 'x' }, undefined, T);
    const r = living.refresh();
    expect(r.skipped.map((s) => s.item).sort()).toEqual(['guardrail paths', 'tool Caps', 'tool flows', 'tool outside']);
    expect(read().manifests).toEqual([]);
  });

  it('withholds an update that would carry a credential, and leaves the last good file in place', () => {
    const { db, living, tool } = project('p4');
    registerTool(db, tool('fmt', 1), T);
    living.refresh();
    const good = readFileSync(living.path, 'utf8');
    registerTool(db, tool('leaky', 1, `const token = "${['gh', 'p_', 'R8sT2vX9qL4mN7bK1cF6hJ3dW5zY0aPeUiOo'].join('')}";\n`), T);
    const r = living.refresh();
    expect(r).toMatchObject({ written: false, revision: 1 });
    expect(r.withheld).toContain('GitHub token');
    expect(readFileSync(living.path, 'utf8')).toBe(good);
  });

  it('takes the licence and credential requests the project sets, and refuses a name that is not plain', () => {
    const { db, root } = project('p5');
    const living = new LivingLibrary({ db, custody, projectRoot: root, name: 'novelist', requiresAas: '0.1.0', now: () => T, licence: 'MIT', credentials: [{ name: 'npm', purpose: 'Publish', need: 'optional' }] });
    living.refresh();
    expect(checkLibrary(readYaml(readFileSync(living.path, 'utf8')))).toMatchObject({ licence: 'MIT', credentials: [{ name: 'npm' }] });
    expect(() => new LivingLibrary({ db, custody, projectRoot: root, name: '../x', requiresAas: '0.1.0', now: () => T })).toThrow('plain lowercase');
  });
});
