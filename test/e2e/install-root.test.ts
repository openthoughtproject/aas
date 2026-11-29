import { mkdirSync, mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { canonicalPath, generateKeyPair, seedCustody, timestamp } from '@aas/core';
import { currentPlatform } from '@aas/sandbox';
import { PROJECT_MIGRATIONS, addPasskey, createGroup, grantedTool, loadContract, migrate, moveGroup, open } from '@aas/store';
import { completeInstall, libraryJson, prepareInstall, signLibrary, writeYaml } from '@aas/library';
import { Leases, Sentinel } from '@aas/sentinel';
import { seedSigned } from '../support/contracts.js';

const dir = realpathSync(mkdtempSync(join(tmpdir(), 'aas-iroot-')));
afterAll(() => {
  rmSync(dir, { recursive: true, force: true });
});
const H = 60 * 60_000;
const at = (ms: number) => timestamp(new Date(Date.parse('2026-11-17T09:00:00.000Z') + ms).toISOString());
const custody = seedCustody(generateKeyPair().privateKey);
const maker = seedCustody(generateKeyPair().privateKey);
const helper = process.env.AAS_SANDBOX_HELPER ?? join(import.meta.dirname, '../../target/release/sandbox-helper');

describe('a library install under live work', () => {
  it('keeps running work alive under the new root grant, moves renewals to it, and refuses an installed tool changed afterwards', () => {
    const root = canonicalPath(join(dir, 'p'));
    mkdirSync(join(root, 'chapters'), { recursive: true });
    const db = open(':memory:');
    migrate(db, PROJECT_MIGRATIONS, { now: at(0) });
    seedSigned(db, custody, { project: root, now: at(0), attempts: ['a1'], expiresAt: at(24 * H) });
    createGroup(db, { id: 's', supervisionContract: 'sup', supervisor: 's1', completion: 'standing', leaseExpiresAt: at(24 * H) }, at(0));
    moveGroup(db, 's', 'active', at(0));
    addPasskey(db, { id: 'pk', publicKey: 'x', signCount: 0 }, at(0));
    const sentinel = new Sentinel({ stateDir: join(dir, 'state'), db, custody, helper, platform: currentPlatform(), now: () => at(H) });
    const before = sentinel.live('task-a1');
    // Install a library: one tool writing to chapters/.
    const lib = signLibrary({
      format: 'aas-library/1', name: 'novelist', revision: 1, licence: 'MIT', requiresAas: '0.1.0', credentials: [], dependencies: [],
      manifests: [{ kind: 'tool', name: 'fmt', version: 1, need: 'required', why: 'w', description: 'Formats', declared: { files: { read: ['.'], write: ['chapters'] }, network: { mode: 'off' }, commands: [], credentials: [] }, source: { language: 'node', entrypoint: 'main.js', files: { 'main.js': 'console.log(1);\n' } } }],
    }, maker);
    const o = { db, custody, projectRoot: root, now: () => at(H) };
    const p = prepareInstall(o, writeYaml(libraryJson(lib)), { kind: 'file', path: 'n.library.yaml' });
    const hash = (db.prepare('SELECT request_hash FROM approval_requests WHERE id = ?').get(p.requestId) as { request_hash: string }).request_hash;
    db.prepare("INSERT INTO approvals (request, request_hash, decision, decided_at, credential, sign_count, signature, assertion) VALUES (?, ?, 'approve', ?, 'pk', 1, '{}', '{}')").run(p.requestId, hash, at(H));
    const done = completeInstall(o, writeYaml(libraryJson(lib)), { kind: 'file', path: 'n.library.yaml' });
    // The task under the old root grant is still live, with the same authority.
    expect(sentinel.live('task-a1').authority).toEqual(before.authority);
    // The standing group's renewal moves to the root grant in force.
    const leases = new Leases({ db, custody, projectRoot: root, now: () => at(23 * H), leaseMs: 24 * H, scratch: [canonicalPath(join(root, 'src'))] });
    // Renewal is also the moment the group may start using the installed tool (§26).
    const installed = db.prepare("SELECT content_hash FROM manifest_versions WHERE lineage = 'lib:novelist:fmt'").get() as { content_hash: string };
    const renewed = leases.renew('s', 'human', [{ lineage: 'lib:novelist:fmt', version: 1, contentHash: installed.content_hash }]);
    expect(loadContract(db, renewed, custody.publicKey('contract.award')).contract.parent).toBe(done.root);
    // Revoking the root grant in force stops what runs under the one it replaced.
    db.prepare("INSERT INTO contract_status_changes (contract, status, at, cause) VALUES (?, 'suspended', ?, 'paused')").run(done.root, at(H));
    expect(() => sentinel.live('task-a1')).toThrow('root grant in force is suspended');
    db.prepare("INSERT INTO contract_status_changes (contract, status, at, cause) VALUES (?, 'reinstated', ?, 'resumed')").run(done.root, at(H));
    expect(sentinel.live('task-a1').authority).toEqual(before.authority);
    // An installed tool whose stored code no longer matches what was installed is refused when used.
    expect(grantedTool(db, renewed, 'lib:novelist:fmt', 1).spec.source.files['main.js']).toBe('console.log(1);\n');
    db.exec('DROP TRIGGER manifest_versions_immutable');
    db.prepare("UPDATE manifest_versions SET body = replace(body, 'console.log(1)', 'console.log(2)') WHERE lineage = 'lib:novelist:fmt'").run();
    expect(() => grantedTool(db, renewed, 'lib:novelist:fmt', 1)).toThrow('does not match its hash');
    db.prepare("INSERT INTO contract_status_changes (contract, status, at, cause) VALUES (?, 'revoked', ?, 'withdrawn')").run(done.root, at(23 * H));
    expect(() => new Sentinel({ stateDir: join(dir, 'state2'), db, custody, helper, platform: currentPlatform(), now: () => at(23 * H) }).live('task-a1')).toThrow('revoked');
  });
});
