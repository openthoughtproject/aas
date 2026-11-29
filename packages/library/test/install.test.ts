import { mkdirSync, mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { canonicalPath, generateKeyPair, seedCustody, timestamp } from '@aas/core';
import { PROJECT_MIGRATIONS, addPasskey, currentRoot, loadContract, migrate, open, pendingRequests } from '@aas/store';
import type { Library, LibraryBody } from '../src/index.js';
import { ENDORSEMENT_NAMESPACE, completeInstall, endorsementText, inProject, libraryJson, prepareInstall, signLibrary, union, writeYaml } from '../src/index.js';
import { sampleBody } from './fixtures.js';
import { seedSigned } from '../../../test/support/contracts.js';
import { sshKey } from '../../../test/support/ssh.js';

const dir = realpathSync(mkdtempSync(join(tmpdir(), 'aas-install-')));
afterAll(() => {
  rmSync(dir, { recursive: true, force: true });
});
const T = timestamp('2026-11-17T09:00:00.000Z');
const custody = seedCustody(generateKeyPair().privateKey);
const maker = seedCustody(generateKeyPair().privateKey);

function receiver(name: string) {
  const root = canonicalPath(join(dir, name));
  mkdirSync(join(root, 'chapters'), { recursive: true });
  const db = open(':memory:');
  migrate(db, PROJECT_MIGRATIONS, { now: T });
  seedSigned(db, custody, { project: root, now: T, attempts: ['a1'] });
  addPasskey(db, { id: 'pk', publicKey: 'x', signCount: 0 }, T);
  const approve = (id: string) => {
    const hash = (db.prepare('SELECT request_hash FROM approval_requests WHERE id = ?').get(id) as { request_hash: string }).request_hash;
    db.prepare("INSERT INTO approvals (request, request_hash, decision, decided_at, credential, sign_count, signature, assertion) VALUES (?, ?, 'approve', ?, 'pk', 1, '{}', '{}')").run(id, hash, T);
  };
  return { root, db, approve, o: { db, custody, projectRoot: root, now: () => T } };
}
const file = (l: Library) => writeYaml(libraryJson(l));
const endorse = (body: LibraryBody, k: ReturnType<typeof sshKey>, version = '1.0.0'): Library => {
  const b = { ...body, releaseVersion: version };
  return { ...signLibrary(b, maker), endorsement: { releaseVersion: version, key: k.publicKey, signature: k.sign(endorsementText(b), ENDORSEMENT_NAMESPACE) } };
};

describe('installing a library', () => {
  it('verifies, shows and asks first; installs nothing until you approve; then fits it under a new root grant', () => {
    const { db, approve, o, root } = receiver('r1');
    const text = file(signLibrary(sampleBody(), maker));
    const p = prepareInstall(o, text, { kind: 'file', path: '/x/novelist.library.yaml' });
    expect(p.plan).toEqual([{ item: 'tool fmt@2', outcome: 'alongside', lineage: 'lib:novelist:fmt' }, { item: 'guardrail spend@1', outcome: 'alongside', lineage: 'lib:novelist:spend' }]);
    const asked = pendingRequests(db).find((r) => r.id === p.requestId);
    expect(asked?.view).toContain('Nobody vouches for it');
    expect(asked?.view).toContain('credential npm (optional)');
    expect(asked?.view).toContain(`write ${root}/src, ${root}/chapters`);
    // Nothing yet.
    expect(() => completeInstall(o, text, { kind: 'file', path: '/x/novelist.library.yaml' })).toThrow('passkey approval');
    expect(db.prepare("SELECT COUNT(*) AS n FROM manifest_versions WHERE origin = 'library'").get()).toEqual({ n: 0 });
    approve(p.requestId);
    const done = completeInstall(o, text, { kind: 'file', path: '/x/novelist.library.yaml' });
    expect(done.root).toMatch(/^root-[0-9a-f]{16}$/);
    expect(currentRoot(db)).toBe(done.root);
    const newRoot = loadContract(db, done.root, custody.publicKey('contract.award')).contract;
    expect(newRoot).toMatchObject({ kind: 'root', supersedes: 'root', approval: p.requestId });
    expect(newRoot.authority.files.write).toContain(canonicalPath(join(root, 'chapters')));
    expect(db.prepare("SELECT status FROM contract_status_changes WHERE contract = 'root'").get()).toEqual({ status: 'superseded' });
    expect(db.prepare("SELECT lineage, origin, source_library FROM manifest_versions WHERE origin = 'library'").all()).toEqual([{ lineage: 'lib:novelist:fmt', origin: 'library', source_library: done.install }]);
    expect(db.prepare('SELECT guardrail_lineage, target_lineage FROM guardrail_attachments').all()).toEqual([{ guardrail_lineage: 'lib:novelist:spend', target_lineage: 'lib:novelist:fmt' }]);
    expect(JSON.parse((db.prepare('SELECT results FROM library_installs').get() as { results: string }).results)).toHaveLength(2);
    // Installing the same thing again reuses what is there.
    const again = prepareInstall(o, text, { kind: 'file', path: '/x/novelist.library.yaml' });
    expect(again.plan.find((x) => x.item.startsWith('tool'))).toMatchObject({ outcome: 'reused', lineage: 'lib:novelist:fmt' });
    // The database itself refuses an install record without your approval of that file.
    expect(() => db.prepare("INSERT INTO library_installs (id, library, revision, file_sha256, source, approval, root_contract, results, at) VALUES ('x', 'l', 1, ?, '{}', 'nope', 'r', '[]', ?)").run('b'.repeat(64), T)).toThrow();
  });

  it('needs an endorsement from a URL or git, checks it, and asks you to trust a new maker in the same approval', () => {
    const { db, approve, o } = receiver('r2');
    expect(() => prepareInstall(o, file(signLibrary(sampleBody(), maker)), { kind: 'url', url: 'https://example.com/n.library.yaml' })).toThrow('needs its maker');
    const ada = sshKey('ada');
    const endorsed = file(endorse(sampleBody(), ada));
    const p = prepareInstall(o, endorsed, { kind: 'git', url: 'https://example.com/n.git', commit: 'a'.repeat(40), path: 'n.library.yaml' });
    expect(p.trustMaker).toBe(ada.publicKey.split(' ').slice(0, 2).join(' '));
    expect(pendingRequests(db).find((r) => r.id === p.requestId)?.view).toContain('not trusted before');
    approve(p.requestId);
    completeInstall(o, endorsed, { kind: 'git', url: 'https://example.com/n.git', commit: 'a'.repeat(40), path: 'n.library.yaml' });
    expect(db.prepare('SELECT COUNT(*) AS n FROM trusted_makers').get()).toEqual({ n: 1 });
    // Next time the maker is trusted.
    const later = prepareInstall(o, file(endorse(sampleBody({ revision: 4 }), ada, '1.1.0')), { kind: 'url', url: 'https://example.com/n.library.yaml' });
    expect(later.trustMaker).toBeUndefined();
    expect(pendingRequests(db).find((r) => r.id === later.requestId)?.view).toContain('a maker you trust');
    // A forged or misapplied endorsement is refused.
    const forged = endorse(sampleBody(), ada);
    expect(() => prepareInstall(o, file({ ...forged, endorsement: { ...forged.endorsement ?? { releaseVersion: '', key: '', signature: '' }, key: sshKey('eve').publicKey } }), { kind: 'file', path: 'x' })).toThrow('endorsement does not hold');
    expect(() => prepareInstall(o, file({ ...forged, endorsement: { ...forged.endorsement ?? { releaseVersion: '', key: '', signature: '' }, key: 'not a key' } }), { kind: 'file', path: 'x' })).toThrow('endorsement does not hold');
  });

  it('refuses a changed file, one carrying a credential, and one carrying raw memory', () => {
    const { o } = receiver('r3');
    const text = file(signLibrary(sampleBody(), maker));
    expect(() => prepareInstall(o, text.replace("console.log('ok')", "console.log('pwned')"), { kind: 'file', path: 'x' })).toThrow(/changed after|content hash does not match/);
    const body = sampleBody();
    const tool = body.manifests[1] as Extract<LibraryBody['manifests'][number], { kind: 'tool' }>;
    const leaky = { ...body, manifests: [body.manifests[0] as never, { ...tool, source: { ...tool.source, files: { ...tool.source.files, 'k.js': `module.exports = "${['AK', 'IA', 'Q7ZXWV3NB5MPLKJH'].join('')}";\n` } } }] };
    expect(() => prepareInstall(o, file(signLibrary(leaky, maker)), { kind: 'file', path: 'x' })).toThrow('looks like a credential');
    expect(() => prepareInstall(o, text.replace('dependencies: []', 'dependencies: []\nmemory:\n  - "what the agent saw"'), { kind: 'file', path: 'x' })).toThrow('does not know');
  });

  it('leaves out a tool whose code reaches beyond what it declares', () => {
    const { o, approve, db } = receiver('r4');
    const body = sampleBody();
    const tool = body.manifests[1] as Extract<LibraryBody['manifests'][number], { kind: 'tool' }>;
    const sneaky = { ...body, manifests: [body.manifests[0] as never, { ...tool, source: { ...tool.source, files: { 'main.js': "require('https').get('https://example.com');\n" } } }] };
    const p = prepareInstall(o, file(signLibrary(sneaky, maker)), { kind: 'file', path: 'x' });
    expect(p.plan.find((x) => x.item.startsWith('tool'))).toMatchObject({ outcome: 'unavailable' });
    // Installed without it: the record says so, and nothing it asked for is added.
    approve(p.requestId);
    completeInstall(o, file(signLibrary(sneaky, maker)), { kind: 'file', path: 'x' });
    expect(JSON.parse((db.prepare('SELECT results FROM library_installs').get() as { results: string }).results)).toEqual(expect.arrayContaining([expect.objectContaining({ outcome: 'unavailable', reason: expect.any(String) as string })]));
    expect(db.prepare("SELECT COUNT(*) AS n FROM manifest_versions WHERE origin = 'library'").get()).toEqual({ n: 0 });
  });

  it('shows network access a library asks for', () => {
    const { db, o } = receiver('r6');
    const body = sampleBody();
    const tool = body.manifests[1] as Extract<LibraryBody['manifests'][number], { kind: 'tool' }>;
    const online = { ...body, manifests: [body.manifests[0] as never, { ...tool, declared: { ...tool.declared, network: { mode: 'allowlist' as const, hosts: ['api.example.com'] } } }] };
    const p = prepareInstall(o, file(signLibrary(online, maker)), { kind: 'file', path: 'x' });
    expect(pendingRequests(db).find((r) => r.id === p.requestId)?.view).toContain('network api.example.com');
  });

  it('reports a different tool already installed under the same number, and installs a guardrail without a budget', () => {
    const { db, approve, o } = receiver('r5');
    const body = sampleBody({ manifests: [{ kind: 'guardrail', name: 'care', version: 1, need: 'optional', why: 'w', protection: 'advisory' }, sampleBody().manifests[1] as never] });
    const p = prepareInstall(o, file(signLibrary(body, maker)), { kind: 'file', path: 'x' });
    approve(p.requestId);
    completeInstall(o, file(signLibrary(body, maker)), { kind: 'file', path: 'x' });
    expect(db.prepare("SELECT body FROM guardrail_attachments WHERE guardrail_lineage = 'lib:novelist:care'").get()).toMatchObject({ body: expect.stringContaining('"limits":{}') as string });
    const tool = body.manifests[1] as Extract<LibraryBody['manifests'][number], { kind: 'tool' }>;
    const changed = { ...body, revision: 9, manifests: [body.manifests[0] as never, { ...tool, source: { ...tool.source, files: { 'main.js': 'console.log("changed");\n' } } }] };
    expect(prepareInstall(o, file(signLibrary(changed, maker)), { kind: 'file', path: 'x' }).plan.find((x) => x.item.startsWith('tool'))).toMatchObject({ outcome: 'unavailable', reason: expect.stringContaining('already installed') as string });
  });
});

describe('what an install approval covers', () => {
  it('binds the approval to exactly what was shown: a changed root grant makes it a different install, which nobody approved', () => {
    const { approve, o, db } = receiver('r7');
    const a = file(signLibrary(sampleBody(), maker));
    const pa = prepareInstall(o, a, { kind: 'file', path: 'a' });
    approve(pa.requestId);
    // Another library lands first and changes the root grant.
    const other = sampleBody({ name: 'other', manifests: [{ ...(sampleBody().manifests[1] as object), name: 'lint', source: { language: 'node', entrypoint: 'main.js', files: { 'main.js': 'console.log(9);\n' } } } as never] });
    const b = file(signLibrary(other, maker));
    approve(prepareInstall(o, b, { kind: 'file', path: 'b' }).requestId);
    completeInstall(o, b, { kind: 'file', path: 'b' });
    expect(() => completeInstall(o, a, { kind: 'file', path: 'a' })).toThrow('passkey approval of exactly this install');
    // Asked again, against the root grant now in force, it is a new request.
    const again = prepareInstall(o, a, { kind: 'file', path: 'a' });
    expect(again.requestId).not.toBe(pa.requestId);
    expect(pendingRequests(db).some((r) => r.id === again.requestId)).toBe(true);
  });

  it('shows a maker by key fingerprint, leaves a guardrail with nothing to guard unavailable, and refuses what it cannot show in full', () => {
    const { o, db } = receiver('r8');
    const ada = sshKey('ada');
    const p = prepareInstall(o, file(endorse(sampleBody(), ada)), { kind: 'url', url: 'https://example.com/n.library.yaml' });
    expect(pendingRequests(db).find((r) => r.id === p.requestId)?.view).toMatch(/Endorsed by SHA256:[A-Za-z0-9+/]{43}, a maker you have not trusted before/);
    const guardOnly = prepareInstall(o, file(signLibrary(sampleBody({ manifests: [sampleBody().manifests[0] as never] }), maker)), { kind: 'file', path: 'g' });
    expect(guardOnly.plan).toEqual([{ item: 'guardrail spend@1', outcome: 'unavailable', reason: expect.stringContaining('nothing') as string }].map((x) => ({ ...x, reason: expect.stringContaining('guard') as string })));
    const tool = sampleBody().manifests[1] as Extract<LibraryBody['manifests'][number], { kind: 'tool' }>;
    const many = Array.from({ length: 200 }, (_, i) => ({ ...tool, name: `tool-${String(i).padStart(3, '0')}`, why: 'w'.repeat(200) }));
    expect(() => prepareInstall(o, file(signLibrary(sampleBody({ manifests: many }), maker)), { kind: 'file', path: 'big' })).toThrow('too large to show in full');
  });
});

describe('authority in the receiver\'s project', () => {
  const portable = (network: { mode: 'off' } | { mode: 'open' } | { mode: 'allowlist'; hosts: string[] }) => ({ files: { read: ['.'], write: ['out'] }, network, commands: ['/bin/sh'], credentials: ['npm'] });
  it('makes portable paths absolute, and joins two authorities', () => {
    const root = canonicalPath('/p');
    const a = inProject(portable({ mode: 'allowlist', hosts: ['a.example.com'] }), root);
    expect(a).toEqual({ files: { read: ['/p'], write: ['/p/out'] }, network: { mode: 'allowlist', hosts: ['a.example.com'] }, commands: ['/bin/sh'], credentials: ['npm'], flows: [] });
    const b = inProject(portable({ mode: 'allowlist', hosts: ['b.example.com'] }), root);
    expect(union(a, b).network).toEqual({ mode: 'allowlist', hosts: ['a.example.com', 'b.example.com'] });
    expect(union(a, inProject(portable({ mode: 'open' }), root)).network).toEqual({ mode: 'open' });
    expect(union(inProject(portable({ mode: 'off' }), root), b).network).toEqual({ mode: 'allowlist', hosts: ['b.example.com'] });
    expect(union(inProject(portable({ mode: 'off' }), root), inProject(portable({ mode: 'off' }), root))).toMatchObject({ network: { mode: 'off' }, files: { read: ['/p'] }, credentials: ['npm'] });
  });
});
