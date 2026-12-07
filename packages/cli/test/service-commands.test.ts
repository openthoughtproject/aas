import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { NO_AUTHORITY, canonicalPath, generateKeyPair, seedCustody, timestamp } from '@aas/core';
import { PROJECT_MIGRATIONS, ensureKeyDirectory, migrate, open, writeKey, addPasskey, revokePasskey, checkpoint } from '@aas/store';
import { seedSigned } from '../../../test/support/contracts.js';
import { sshKey } from '../../../test/support/ssh.js';

const T = timestamp('2026-11-18T09:00:00.000Z');
import { initProject, libraryJson, signLibrary, writeYaml } from '@aas/library';
import type { Service } from '@aas/service';
import { custodyFor, startService } from '@aas/service';
import { librarySource, run } from '../src/main.js';

const dir = realpathSync(mkdtempSync(join(tmpdir(), 'aas-cli-svc-')));
const helper = process.env.AAS_SANDBOX_HELPER ?? join(import.meta.dirname, '../../../target/release/sandbox-helper');
const maker = seedCustody(generateKeyPair().privateKey);
let svc: Service;
const state = join(dir, 'state');
beforeAll(async () => {
  const project = join(dir, 'novel');
  mkdirSync(project);
  initProject(project, { name: 'novelist', commitLibrary: true });
  svc = await startService({ projectDir: project, stateDir: state, keyDir: join(dir, 'keys'), helper, requiresAas: '0.1.0' });
});
afterAll(async () => {
  await svc.close();
  rmSync(dir, { recursive: true, force: true });
});
function capture() {
  const out: string[] = [];
  const err: string[] = [];
  return { io: { stdout: { write: (c: string) => out.push(c) }, stderr: { write: (c: string) => err.push(c) } }, out, err };
}
const aas = async (...args: string[]) => {
  const c = capture();
  const code = await run([...args, '--state-dir', state], c.io);
  return { code, out: c.out.join(''), err: c.err.join('') };
};
const libText = writeYaml(libraryJson(signLibrary({ format: 'aas-library/1', name: 'tools', revision: 1, licence: 'MIT', requiresAas: '0.1.0', credentials: [], dependencies: [], manifests: [] }, maker)));

describe('the command line with a running service', () => {
  it('verifies the audit log end to end, and exports its checkpoints for the human to keep', async () => {
    const verified = await aas('audit', 'verify');
    expect(verified.out).toMatch(/^The audit log holds: \d+ entries, \d+ signed checkpoints; the chain is whole\.\n$/);
    expect((await aas('audit', 'export')).err).toContain('--out');
    expect((await aas('audit', 'other')).err).toContain('aas audit verify');
    checkpoint(svc.db, custodyFor(join(dir, 'keys')), T);
    const kept = join(dir, 'anchors.json');
    expect((await aas('audit', 'export', '--out', kept)).out).toBe(`Wrote 1 signed checkpoint(s) to ${kept}. Keep it somewhere this machine cannot change.\n`);
    expect(statSync(kept).mode & 0o777).toBe(0o600);
    expect((await aas('audit', 'export', '--out', kept)).err).toContain('That file exists');
    expect(JSON.parse(readFileSync(kept, 'utf8'))).toMatchObject({ checkpoints: [{ sequence: 1 }], auditKey: expect.any(String) as string });
    expect((await aas('audit', 'verify', '--anchors', kept)).code).toBe(0);
    // An anchor the log does not hold is a broken chain.
    writeFileSync(kept.replace('.json', '-bad.json'), JSON.stringify({ checkpoints: [{ sequence: 1, headSeq: 1, headHash: 'f'.repeat(64) }] }));
    const broken = await aas('audit', 'verify', '--anchors', kept.replace('.json', '-bad.json'));
    expect([broken.code === 0, broken.err]).toEqual([false, expect.stringContaining('integrity.audit_chain_broken')]);
    writeFileSync(kept.replace('.json', '-odd.json'), JSON.stringify({ checkpoints: [{ sequence: 'x' }] }));
    expect((await aas('audit', 'verify', '--anchors', kept.replace('.json', '-odd.json'))).err).toContain('An anchor is a checkpoint');
    writeFileSync(kept.replace('.json', '-none.json'), JSON.stringify({}));
    expect((await aas('audit', 'verify', '--anchors', kept.replace('.json', '-none.json'))).code).toBe(0);
  });

  it('lists passkeys, and asks to add or revoke one, each decided with a passkey', async () => {
    expect((await aas('passkeys')).out).toBe('No passkey is registered yet: aas register.\n');
    expect((await aas('sign-out')).out).toBe('Ended 0 web session(s).\n');
    expect((await aas('add-passkey')).out).toMatch(/^Asked\. Approve it with: aas approve passkey-add-[0-9a-f]{16}\n$/);
    const unknown = await aas('revoke-passkey', 'nobody');
    expect([unknown.code === 0, unknown.err]).toEqual([false, expect.stringContaining('Name a passkey that can still decide')]);
    addPasskey(svc.db, { id: 'pk-1', publicKey: 'AAAA', signCount: 0 }, T);
    addPasskey(svc.db, { id: 'pk-2', publicKey: 'AAAA', signCount: 0 }, T);
    expect((await aas('passkeys')).out).toBe(`pk-1  registered ${T}\npk-2  registered ${T}\n`);
    expect((await aas('revoke-passkey', 'pk-1')).out).toMatch(/^Asked\. Approve it with: aas approve passkey-revoke-[0-9a-f]{16}\n$/);
    revokePasskey(svc.db, 'pk-1', T);
    expect((await aas('passkeys')).out).toBe(`pk-1  registered ${T}, revoked ${T}\npk-2  registered ${T}\n`);
  });

  it('asks for the root grant, shows the library, resumes, and installs a library file once a root grant exists', async () => {
    expect((await aas('library')).out).toBe('The living library file has not been written yet.\n');
    const grant = await aas('grant');
    expect(grant.out).toMatch(/^Asked\. Approve it with: aas approve grant-/);
    expect((await aas('price', 'claude-sonnet-5-5', '--input', '3.00 USD', '--output', '15.00 USD')).out).toMatch(/^Asked to approve the price of claude-sonnet-5-5: aas approve price-[0-9a-f]{16}\n$/);
    const unpriced = await aas('price', 'claude-sonnet-5-5');
    expect([unpriced.code === 0, unpriced.err]).toEqual([false, expect.stringContaining('--input')]);
    expect((await aas('price')).code).not.toBe(0);
    expect((await aas('price', 'claude-haiku-5-5', '--input', '0.10 USD', '--output', '0.50 USD', '--cache-write', '0.125 USD', '--cache-read', '0.01 USD')).out).toMatch(/^Asked to approve the price of claude-haiku-5-5/);
    expect((await aas('resume')).out).toBe('Work may start again.\n');
    expect((await aas('groups')).out).toBe('No groups.\n');
    // No root grant yet: the install is refused with a reason.
    const file = join(dir, 'tools.library.yaml');
    writeFileSync(file, libText);
    const refused = await aas('install', file);
    expect(refused.code).not.toBe(0);
    expect(refused.err).toContain('root grant');
    for (let i = 0; i < 60 && (await aas('library')).out.startsWith('The living'); i += 1) await new Promise((r) => setTimeout(r, 50));
    expect((await aas('library')).out).toContain('novelist.library.yaml (revision 1)');
  });

  it('shows what installing a library would do, and says nothing is installed until you approve it', async () => {
    const project = join(dir, 'granted');
    mkdirSync(join(project, 'chapters'), { recursive: true });
    initProject(project, { name: 'granted', commitLibrary: true });
    const seed = Buffer.alloc(32, 9);
    ensureKeyDirectory(join(dir, 'k2'));
    writeKey(join(dir, 'k2'), 'sentinel', seed);
    mkdirSync(join(project, '.aas'), { mode: 0o700 });
    const pre = open(join(project, '.aas', 'state.db'));
    migrate(pre, PROJECT_MIGRATIONS, { now: T });
    // One tool of the project's own, for a group to be given at renewal.
    const tool = { lineage: 'wordcount', version: 1, spec: { description: 'counts words', declared: { ...NO_AUTHORITY, files: { read: [canonicalPath(realpathSync(project))], write: [] } }, source: { language: 'node' as const, entrypoint: 'main.js', files: { 'main.js': '1' } } } };
    seedSigned(pre, seedCustody(seed), { project: realpathSync(project), now: T, attempts: [], tools: [tool] });
    pre.close();
    const granted = await startService({ projectDir: project, stateDir: join(dir, 's2'), keyDir: join(dir, 'k2'), helper, requiresAas: '0.1.0' });
    const file = join(dir, 'one.library.yaml');
    writeFileSync(file, writeYaml(libraryJson(signLibrary({ format: 'aas-library/1', name: 'one', revision: 1, licence: 'MIT', requiresAas: '0.1.0', credentials: [], dependencies: [], manifests: [{ kind: 'tool', name: 'fmt', version: 1, need: 'required', why: 'w', description: 'd', declared: { files: { read: ['.'], write: ['chapters'] }, network: { mode: 'off' }, commands: [], credentials: [] }, source: { language: 'node', entrypoint: 'main.js', files: { 'main.js': 'console.log(1);\n' } } }] }, maker))));
    const c = capture();
    expect(await run(['install', file, '--state-dir', join(dir, 's2')], c.io)).toBe(0);
    expect(c.out.join('')).toMatch(/^tool fmt@1: alongside\nNothing is installed until you approve it: aas approve install-one-[0-9a-f]{16}\n$/);
    const s2 = join(dir, 's2');
    const cmd = async (...a: string[]) => {
      const x = capture();
      const code = await run([...a, '--state-dir', s2], x.io);
      return { code, out: x.out.join(''), err: x.err.join('') };
    };
    expect((await cmd('groups')).out).toBe('g  terminal  active\n');
    // Renewing with no new tools is routine work, decided at once with no passkey (the runtime finds g is not standing,
    // and says so in the record).
    expect((await cmd('renew', 'g')).out).toBe('Renewing g now.\n');
    expect((await cmd('renew', 'nope')).err).toContain('no such group');
    // A renewal may add tools, each named as lineage@version and pinned by its code when you are asked: that needs
    // your passkey.
    const tools = await cmd('renew', 'g', '--tools', 'wordcount@1');
    expect(tools.out).toMatch(/^Asked, since it adds tools\. Approve it with your passkey: aas approve renew-g-[0-9a-f]{12}\n$/);
    expect((await cmd('feed')).out).toMatch(/Renew the group g, and let it use wordcount@1 \(code [0-9a-f]{12}\)\?\n$/);
    const asked = /renew-g-[0-9a-f]{12}/.exec(tools.out)?.[0] ?? '';
    expect((await cmd('answer', asked, 'yes')).err).toContain(`This needs your passkey: aas approve ${asked}`);
    expect((await cmd('renew', 'g', '--tools', 'lib:one:fmt@1')).err).toContain('There is no tool lib:one:fmt@1 in this project');
    expect((await cmd('renew', 'g', '--tools', 'Bad Name')).err).toContain('name it as lineage@version');
    expect((await cmd('end', 'g', '--tools', 'wordcount@1')).err).toContain('Tools are added to a group when it renews.');
    expect((await cmd('judge')).out).toBe('No goals are waiting for your judgement.\n');
    // A request is named by its id, or enough of it to mean one the person has seen; never by a word like its kind.
    expect((await cmd('judge', 'nothing', 'met')).err).toContain('at least its first 12 characters');
    expect((await cmd('judge', 'nothing-like-this', 'met')).err).toContain('Nothing waiting starts with nothing-like-this.');
    // Ending is routine too: decided at once, through the command line, and the group ends.
    expect((await cmd('end', 'g')).out).toBe('Ending g: its running work winds down.\n');
    for (let i = 0; i < 60 && (await cmd('groups')).out !== 'g  terminal  ended\n'; i += 1) await new Promise((r) => setTimeout(r, 50));
    expect((await cmd('groups')).out).toBe('g  terminal  ended\n');
    expect(granted.db.prepare("SELECT decision, channel FROM person_decisions WHERE request LIKE 'end-g-%'").all()).toEqual([{ decision: 'approve', channel: 'cli' }]);
    // Replies come back in canonical (sorted) order.
    expect((await cmd('doctor')).out).toMatch(/^autonomy: supervised\nengine: none\nhelper: (true|false)\nisolation: basic\nlibraryFile: (true|false)\nproject: granted\nrootGrant: true\n$/);
    for (let i = 0; i < 60 && !(await cmd('library')).out.includes('revision'); i += 1) await new Promise((r) => setTimeout(r, 50));
    const text = await cmd('release-text', '1.0.0');
    expect(text.out).toContain('"releaseVersion":"1.0.0"');
    expect((await cmd('publish', '1.0.0')).err).toContain('--key <file> --signature <file>');
    const ada = sshKey('ada');
    writeFileSync(join(dir, 'ada.pub'), ada.publicKey);
    writeFileSync(join(dir, 'release.sig'), ada.sign(text.out, 'aas-library'));
    expect((await cmd('publish', '1.0.0', '--key', join(dir, 'ada.pub'), '--signature', join(dir, 'release.sig'))).err).toContain('signing key you enrolled');
    expect((await run(['groups', '--state-dir', join(dir, 'none'), '--json'], capture().io))).not.toBe(0);
    await granted.close();
  });

  it('fetches from an https URL and from git, and refuses a git source it cannot read', async () => {
    const repo = join(dir, 'repo');
    mkdirSync(repo);
    writeFileSync(join(repo, 'tools.library.yaml'), libText);
    const g = (...a: string[]) => execFileSync('git', ['-C', repo, '-c', 'user.email=t@example.com', '-c', 'user.name=t', ...a], { stdio: 'ignore' });
    g('init', '-q', '-b', 'main');
    g('add', '.');
    g('commit', '-q', '-m', 'l');
    // A git URL must be https to a public name: refused before git runs.
    expect((await aas('install', 'git+https://localhost/r.git#main:tools.library.yaml')).err).toContain('public name');
    expect((await aas('install', 'https://localhost/tools.library.yaml')).err).toContain('public name');
    expect(readFileSync(join(repo, 'tools.library.yaml'), 'utf8')).toBe(libText);
    // How each source becomes text and a recorded source (the fetching itself is tested in the library package).
    const lib = { fetchUrl: () => Promise.resolve('url text'), fetchGit: () => Promise.resolve({ text: 'git text', commit: 'c'.repeat(40) }) };
    expect(await librarySource('https://example.com/t.library.yaml', lib)).toEqual({ text: 'url text', source: { kind: 'url', url: 'https://example.com/t.library.yaml' } });
    await expect(librarySource('https://example.com/t.yaml', lib)).rejects.toThrow('.library.yaml file');
    await expect(librarySource(join(dir, 'notes.txt'), lib)).rejects.toThrow('.library.yaml file');
    expect(await librarySource('git+https://example.com/r.git#main:t.library.yaml', lib)).toEqual({ text: 'git text', source: { kind: 'git', url: 'https://example.com/r.git', commit: 'c'.repeat(40), path: 't.library.yaml' } });
  });
});
