import type { ChildProcess } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import type { AgentWritablePath, Authority, Contract } from '@aas/core';
import { NO_AUTHORITY, bind, canonicalPath, canonicalise, encodeMoney, generateKeyPair, money, seedCustody, signAward, timestamp } from '@aas/core';
import type { SandboxPolicy } from '@aas/sandbox';
import { currentPlatform, devicePaths, systemRoots } from '@aas/sandbox';
import { PROJECT_MIGRATIONS, addPasskey, migrate, open, saveContract } from '@aas/store';
import { completeInstall, libraryJson, prepareInstall, signLibrary, writeYaml } from '@aas/library';
import { GATEWAY, Sentinel } from '@aas/sentinel';
import { seedSigned } from '../support/contracts.js';

/**
 * An installed tool at run time (Phase 7 open item 2): a library tool goes through install and approval, is granted
 * to a task, and runs in its own sandbox with only what it declared, whatever its code tries.
 */
const dir = realpathSync(mkdtempSync(join(tmpdir(), 'aas-itool-')));
afterAll(() => {
  rmSync(dir, { recursive: true, force: true });
});
const helper = process.env.AAS_SANDBOX_HELPER ?? join(import.meta.dirname, '../../target/release/sandbox-helper');
const T = timestamp('2026-11-18T09:00:00.000Z');
const custody = seedCustody(generateKeyPair().privateKey);
const maker = seedCustody(generateKeyPair().privateKey);
const platform = currentPlatform();
const sh = canonicalPath(realpathSync('/bin/sh'));
const finished = (child: ChildProcess) => new Promise<void>((resolve) => child.on('close', () => resolve()));

describe('an installed tool at run time', () => {
  it('is callable once granted, and its sandbox holds it to what it declared', { timeout: 30_000 }, async () => {
    const project = join(dir, 'novel');
    mkdirSync(join(project, 'chapters'), { recursive: true });
    mkdirSync(join(dir, 'tmp'));
    const root = canonicalPath(project);
    const db = open(':memory:');
    migrate(db, PROJECT_MIGRATIONS, { now: T });
    seedSigned(db, custody, { project: root, now: T, attempts: [] });
    addPasskey(db, { id: 'pk', publicKey: 'x', signCount: 0 }, T);

    // The tool declares writing to chapters/ only; its code also tries to write beside it.
    const code = `let s='';process.stdin.on('data',(d)=>(s+=d)).on('end',()=>{const fs=require('fs');let outside;`
      + `try{fs.writeFileSync(${JSON.stringify(join(project, 'outside.txt'))},'x');outside='wrote'}catch(e){outside=e.code}`
      + `fs.writeFileSync(${JSON.stringify(join(project, 'chapters', 'one.txt'))},JSON.parse(s).text);process.stdout.write(JSON.stringify({outside}))})`;
    const lib = signLibrary({
      format: 'aas-library/1', name: 'novelist', revision: 1, licence: 'MIT', requiresAas: '0.1.0', credentials: [], dependencies: [],
      manifests: [{ kind: 'tool', name: 'fmt', version: 1, need: 'required', why: 'w', description: 'Writes a chapter', declared: { files: { read: ['.'], write: ['chapters'] }, network: { mode: 'off' }, commands: [], credentials: [] }, source: { language: 'node', entrypoint: 'main.js', files: { 'main.js': code } } }],
    }, maker);
    const o = { db, custody, projectRoot: root, now: () => T };
    const text = writeYaml(libraryJson(lib));
    const p = prepareInstall(o, text, { kind: 'file', path: 'n.library.yaml' });
    const hash = (db.prepare('SELECT request_hash FROM approval_requests WHERE id = ?').get(p.requestId) as { request_hash: string }).request_hash;
    db.prepare("INSERT INTO approvals (request, request_hash, decision, decided_at, credential, sign_count, signature, assertion) VALUES (?, ?, 'approve', ?, 'pk', 1, '{}', '{}')").run(p.requestId, hash, T);
    const done = completeInstall(o, text, { kind: 'file', path: 'n.library.yaml' });
    const installed = db.prepare("SELECT content_hash FROM manifest_versions WHERE lineage = 'lib:novelist:fmt'").get() as { content_hash: string };

    // A task under the root grant now in force is granted the installed tool.
    const grants = [{ lineage: 'lib:novelist:fmt', version: 1, contentHash: installed.content_hash }];
    const authority: Authority = { ...NO_AUTHORITY, files: { read: [root], write: [canonicalPath(join(project, 'chapters')) as AgentWritablePath] } };
    const save = (c: Contract) => {
      saveContract(db, bind(signAward(c, { budget: encodeMoney(money(10n, 'USD')) }, custody), custody), custody.publicKey('contract.award'), T);
    };
    const base = { projectId: 'pr', issuedAt: T, authority, expiresAt: timestamp('2099-01-01T00:00:00.000Z'), grants };
    save({ ...base, id: 'sup2', purpose: 'Write the book', limits: { budget: money(10n, 'USD') }, kind: 'supervision', awarder: { sentinel: true }, awardee: { supervisor: 's2' }, parent: done.root });
    save({ ...base, id: 'task-b1', purpose: 'Write chapter one', limits: { budget: money(10n, 'USD') }, kind: 'task', awarder: { supervisor: 's2' }, awardee: { attempt: 'b1' }, parent: 'sup2' });
    db.prepare("INSERT INTO task_groups (id, supervision_contract, supervisor, completion, deadline, state) VALUES ('g2', 'sup2', 's2', 'terminal', '2099-01-01T00:00:00.000Z', 'active')").run();
    db.prepare("INSERT INTO tasks (id, group_id, purpose, criteria, created_by, state) VALUES ('t-b1', 'g2', 'x', '[\"done\"]', 's2', 'active')").run();
    db.prepare("INSERT INTO attempts (id, task, number, state, started_at) VALUES ('b1', 't-b1', 1, 'live', ?)").run(T);

    // The attempt itself may write nothing; it asks for the tool through its gateway and prints the reply.
    const node = canonicalPath(realpathSync(process.execPath));
    const policy: SandboxPolicy = {
      projectRoot: root, read: [root], write: [], system: systemRoots(platform, [dirname(dirname(node))]), devices: devicePaths(), tmp: canonicalPath(join(dir, 'tmp')),
      env: { PATH: '/usr/bin:/bin' }, limits: { files: 256, cpuSeconds: 20, fileSizeBytes: 1 << 20, processes: 100_000 }, channels: [GATEWAY],
    };
    const sentinel = new Sentinel({ stateDir: join(dir, 'state'), db, custody, helper, platform, now: () => T });
    const call = canonicalise({ id: 'c', op: 'call', tool: 'lib:novelist:fmt@1', args: { text: 'It was a dark night.' } });
    const child = sentinel.startAttempt({ id: 'b1', contract: 'task-b1' }, policy, { program: sh, args: ['-c', `printf '%s\\n' '${call}' >&3; head -n 1 <&3`], cwd: root });
    let out = '';
    child.stdout?.on('data', (d: Buffer) => (out += d.toString()));
    await finished(child);
    await sentinel.settled();
    const reply = JSON.parse(out.trim()) as { ok: boolean; data: { exitCode: number; output: string } };
    expect(reply).toMatchObject({ ok: true, data: { exitCode: 0 } });
    expect((JSON.parse(reply.data.output) as { outside: string }).outside).not.toBe('wrote');
    expect(existsSync(join(project, 'outside.txt'))).toBe(false);
    expect(readFileSync(join(project, 'chapters', 'one.txt'), 'utf8')).toBe('It was a dark night.');

    // A boxed agent sees it under a name its model API accepts.
    const again = sentinel.startAttempt({ id: 'b1', contract: 'task-b1' }, policy, { program: sh, args: ['-c', 'sleep 30'], cwd: root });
    expect(sentinel.toolBridge('b1').list()).toEqual([{ name: 'lib__novelist__fmt_v1', description: 'Writes a chapter' }]);
    const bridged = await sentinel.toolBridge('b1').call('lib__novelist__fmt_v1', { text: 'Again.' });
    expect(bridged.isError).toBe(false);
    expect((JSON.parse(bridged.text) as { outside: string }).outside).not.toBe('wrote');
    expect(readFileSync(join(project, 'chapters', 'one.txt'), 'utf8')).toBe('Again.');
    sentinel.stopAll();
    await finished(again);
    await sentinel.settled();
    await sentinel.close();
    db.close();
  });
});
