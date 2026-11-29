import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, truncateSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:https';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { canonicalPath, generateKeyPair, registerPasskey, seedCustody, timestamp } from '@aas/core';
import { PROJECT_MIGRATIONS, addPasskey, addRequest, enrolHumanKey, migrate, open, registerTool } from '@aas/store';
import { LivingLibrary, checkLibrary, endorsementText, libraryJson, signLibrary, writeYaml, fetchGit, gitPin, gitRecentEnough, fetchUrl, passkeyEndorsement, passkeyEndorsementHolds, prepareInstall, publishRelease, publishWithPasskey, readYaml, releaseChallenge, releasePrep, releaseText } from '../src/index.js';
import { softwareAuthenticator } from '../../../test/support/authenticator.js';
import { seedSigned } from '../../../test/support/contracts.js';
import { sshKey } from '../../../test/support/ssh.js';

const dir = realpathSync(mkdtempSync(join(tmpdir(), 'aas-fetch-')));
const T = timestamp('2026-11-17T09:00:00.000Z');
const custody = seedCustody(generateKeyPair().privateKey);
let server: ReturnType<typeof createServer>;
let port = 0;
let cert = '';
const served: Record<string, { status: number; body: string }> = {};
beforeAll(async () => {
  execFileSync('openssl', ['req', '-x509', '-newkey', 'ec', '-pkeyopt', 'ec_paramgen_curve:P-256', '-nodes', '-days', '1', '-subj', '/CN=libs.example.com', '-addext', 'subjectAltName=DNS:libs.example.com', '-keyout', join(dir, 'k.pem'), '-out', join(dir, 'c.pem')], { stdio: 'ignore' });
  cert = readFileSync(join(dir, 'c.pem'), 'utf8');
  server = createServer({ key: readFileSync(join(dir, 'k.pem')), cert }, (req, res) => {
    if (req.url === '/hang') return;
    if (req.url === '/drip') {
      res.writeHead(200);
      const t = setInterval(() => res.write('x'), 20);
      res.on('close', () => clearInterval(t));
      return;
    }
    const s = served[req.url ?? ''] ?? { status: 404, body: '' };
    res.writeHead(s.status).end(s.body);
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const a = server.address();
  port = typeof a === 'object' && a !== null ? a.port : 0;
});
afterAll(async () => {
  await new Promise<void>((resolve) => server.close(() => resolve()));
  rmSync(dir, { recursive: true, force: true });
});
const local = { resolve: () => Promise.resolve('127.0.0.1'), allowAddress: () => true, port: 0, ca: '' };

describe('fetching a library from a URL', () => {
  it('downloads over HTTPS from a public name, within the size limit', async () => {
    served['/n.library.yaml'] = { status: 200, body: 'name: x\n' };
    expect(await fetchUrl('https://libs.example.com/n.library.yaml', { ...local, port, ca: cert })).toBe('name: x\n');
    served['/big'] = { status: 200, body: 'x'.repeat(8 * 1024 * 1024 + 1) };
    await expect(fetchUrl('https://libs.example.com/big', { ...local, port, ca: cert })).rejects.toThrow('over');
    await expect(fetchUrl('https://libs.example.com/missing', { ...local, port, ca: cert })).rejects.toThrow('answered 404');
    await expect(fetchUrl('https://libs.example.com/n.library.yaml', { ...local, port })).rejects.toThrow('could not be reached');
    await expect(fetchUrl('https://libs.example.com/hang', { ...local, port, ca: cert, timeoutMs: 100 })).rejects.toThrow('could not be reached');
    // A trickle that never goes quiet still meets the overall deadline.
    await expect(fetchUrl('https://libs.example.com/drip', { ...local, port, ca: cert, timeoutMs: 60 })).rejects.toThrow();
    // The real resolver: a name that does not exist is not fetched.
    await expect(fetchUrl('https://no-such-host.invalid/n.library.yaml')).rejects.toThrow();
  });

  it.each([
    ['plain HTTP', 'http://libs.example.com/n', 'not HTTPS'],
    ['credentials', 'https://u:p@libs.example.com/n', 'credentials'],
    ['an IP address', 'https://10.0.0.1/n', 'IP address'],
    ['localhost', 'https://localhost/n', 'public name'],
    ['a .local name', 'https://printer.local/n', 'public name'],
    ['another port', 'https://libs.example.com:8443/n', 'port'],
    ['not a URL', 'not a url', 'not a URL'],
    // Read differently by other parsers: git would reach the host after the at sign, which this check never saw.
    ['a backslash before an at sign', 'https://libs.example.com\\@10.0.0.5:8443/n', 'not written plainly'],
    ['an encoded backslash', 'https://libs.example.com/a%5c@b/n', 'not written plainly'],
    ['a rewritten host', 'https://LIBS.example.com/n', 'not written plainly'],
  ])('refuses %s', async (_name, url, why) => {
    await expect(fetchUrl(url)).rejects.toThrow(why);
  });

  it('refuses a name that resolves to a private address', async () => {
    await expect(fetchUrl('https://libs.example.com/n', { resolve: () => Promise.resolve('10.1.2.3') })).rejects.toThrow('private address');
  });
});

describe('fetching a library from git', () => {
  it('clones shallowly, reads the library file and records the commit', async () => {
    const repo = join(dir, 'repo');
    mkdirSync(join(repo, 'libs'), { recursive: true });
    writeFileSync(join(repo, 'libs', 'novelist.library.yaml'), 'name: novelist\n');
    const git = (...a: string[]) => execFileSync('git', ['-C', repo, '-c', 'user.email=t@example.com', '-c', 'user.name=t', ...a], { stdio: 'ignore' });
    git('init', '-q', '-b', 'main');
    git('add', '.');
    git('commit', '-q', '-m', 'library');
    const head = execFileSync('git', ['-C', repo, 'rev-parse', 'HEAD'], { encoding: 'utf8' }).trim();
    expect(await fetchGit(`file://${repo}`, 'main', 'libs/novelist.library.yaml', { allowFileGit: true })).toEqual({ text: 'name: novelist\n', commit: head });
    // An https URL is checked first, before git ever runs.
    await expect(fetchGit('https://localhost/r.git', 'main', 'libs/novelist.library.yaml')).rejects.toThrow('public name');
    // git is held to the address that was checked, so a rebinding name cannot redirect the clone.
    expect(gitPin(new URL('https://git.example/r.git'), '203.0.113.7')).toEqual(['-c', 'http.curloptResolve=git.example:443:203.0.113.7']);
    expect(gitPin(new URL('https://git.example:8443/r.git'), '2001:db8::1')).toEqual(['-c', 'http.curloptResolve=git.example:8443:[2001:db8::1]']);
    await expect(fetchGit(`file://${repo}`, 'main', 'libs/missing.library.yaml', { allowFileGit: true })).rejects.toThrow('could not be cloned');
    // At the top of the repository; a folder that only looks like a library file; one over the limit.
    writeFileSync(join(repo, 'top.library.yaml'), 'name: top\n');
    mkdirSync(join(repo, 'odd.library.yaml'));
    writeFileSync(join(repo, 'odd.library.yaml', 'keep'), 'x');
    writeFileSync(join(repo, 'huge.library.yaml'), 'x'.repeat(8 * 1024 * 1024 + 1));
    git('add', '.');
    git('commit', '-q', '-m', 'more');
    expect((await fetchGit(`file://${repo}`, 'main', 'top.library.yaml', { allowFileGit: true })).text).toBe('name: top\n');
    await expect(fetchGit(`file://${repo}`, 'main', 'odd.library.yaml', { allowFileGit: true })).rejects.toThrow('not a plain file');
    await expect(fetchGit(`file://${repo}`, 'main', 'huge.library.yaml', { allowFileGit: true })).rejects.toThrow('over');
    await expect(fetchGit(`file://${repo}`, 'nope', 'libs/novelist.library.yaml', { allowFileGit: true })).rejects.toThrow('could not be cloned');
    // A git too old to honour the address pin, or none at all, is refused before anything is cloned.
    expect(['git version 2.37.0', 'git version 2.39.5 (Apple Git-154)', 'git version 3.0.1'].map(gitRecentEnough)).toEqual([true, true, true]);
    expect(['git version 2.36.6', 'git version 1.9.0', 'not git', ''].map(gitRecentEnough)).toEqual([false, false, false, false]);
    await expect(fetchGit(`file://${repo}`, 'main', 'top.library.yaml', { allowFileGit: true, gitVersion: () => 'git version 2.30.2' })).rejects.toThrow('needs git 2.37');
    await expect(fetchGit(`file://${repo}`, 'main', 'top.library.yaml', { allowFileGit: true, gitVersion: () => { throw new Error('no git'); } })).rejects.toThrow('needs git 2.37');
    await expect(fetchGit(`file://${repo}`, 'main', 'libs/notes.txt', { allowFileGit: true })).rejects.toThrow('not a .library.yaml');
    await expect(fetchGit(`file://${repo}`, '../x', 'libs/novelist.library.yaml', { allowFileGit: true })).rejects.toThrow('plain name');
    await expect(fetchGit(`file://${repo}`, 'main', 'libs/novelist.library.yaml')).rejects.toThrow('not HTTPS');
    await expect(fetchGit('https://libs.example.com/r.git', 'main', '../x.library.yaml')).rejects.toThrow('plain path');
    await expect(fetchGit('https://libs.example.com/r.git', 'main', 'n.library.yaml', { resolve: () => Promise.resolve('10.0.0.8') })).rejects.toThrow('private address');
  });
});

describe('publishing a release', () => {
  it('writes a release endorsed with your enrolled key beside the living file; a receiver sees who vouches for it', () => {
    const root = canonicalPath(join(dir, 'maker'));
    mkdirSync(root, { recursive: true });
    const db = open(':memory:');
    migrate(db, PROJECT_MIGRATIONS, { now: T });
    registerTool(db, { lineage: 'fmt', version: 1, spec: { description: 'Formats', declared: { files: { read: [root], write: [] }, network: { mode: 'off' }, commands: [], credentials: [], flows: [] }, source: { language: 'node', entrypoint: 'main.js', files: { 'main.js': 'console.log(1);\n' } } } }, T);
    const living = new LivingLibrary({ db, custody, projectRoot: root, name: 'novelist', requiresAas: '0.1.0', now: () => T, licence: 'MIT' });
    living.refresh();
    const ada = sshKey('ada');
    const o = { db, custody, now: () => T };
    expect(() => publishRelease(o, living.path, '1.0.0', ada.publicKey, ada.sign(releaseText(living.path, '1.0.0'), 'aas-library'))).toThrow('signing key you enrolled');
    addPasskey(db, { id: 'pk', publicKey: 'x', signCount: 0 }, T);
    const k = ada.publicKey.split(' ').slice(0, 2).join(' ');
    addRequest(db, { id: 'enrol', projectId: 'project', subject: { ask: 'enrol signing key', key: k }, view: 'Enrol?', requestedBy: { human: true }, requestedAt: T, preset: 'supervised' });
    const h = (db.prepare("SELECT request_hash FROM approval_requests WHERE id = 'enrol'").get() as { request_hash: string }).request_hash;
    db.prepare("INSERT INTO approvals (request, request_hash, decision, decided_at, credential, sign_count, signature, assertion) VALUES ('enrol', ?, 'approve', ?, 'pk', 1, '{}', '{}')").run(h, T);
    enrolHumanKey(db, ada.publicKey, 'enrol', T);
    expect(() => publishRelease(o, living.path, '1.0.0', ada.publicKey, ada.sign(releaseText(living.path, '1.0.1'), 'aas-library'))).toThrow('not a signature of this release');
    expect(() => publishRelease(o, living.path, '1.0.0', ada.publicKey, 'garbage')).toThrow('not a signature of this release');
    expect(() => releaseText(living.path, 'latest')).toThrow('version number');
    const { path, personal } = publishRelease(o, living.path, '1.0.0', ada.publicKey, ada.sign(releaseText(living.path, '1.0.0'), 'aas-library'));
    expect(personal).toEqual([]);
    expect(path).toBe(join(root, 'novelist-1.0.0.library.yaml'));
    expect(releasePrep(living.path)).toMatchObject({ releases: [{ version: '1.0.0', by: 'ssh' }], next: '1.1.0' });
    // One whose endorsement does not hold is listed as endorsed by nobody.
    const shown = checkLibrary(readYaml(readFileSync(path, 'utf8')));
    writeFileSync(join(root, 'novelist-0.9.0.library.yaml'), writeYaml(libraryJson({ ...shown, endorsement: { releaseVersion: '1.0.0', key: k, signature: 'not a signature' } })));
    expect(releasePrep(living.path).releases.map((r) => r.by).sort()).toEqual(['nobody', 'ssh']);
    rmSync(join(root, 'novelist-0.9.0.library.yaml'));
    // A file signed with keys of its own is never listed as this project's release, whatever its endorsement says.
    const stranger = seedCustody(generateKeyPair().privateKey);
    writeFileSync(join(root, 'novelist-0.8.0.library.yaml'), writeYaml(libraryJson(signLibrary({ format: shown.format, name: shown.name, revision: shown.revision, licence: shown.licence, requiresAas: shown.requiresAas, credentials: shown.credentials, manifests: shown.manifests, dependencies: [], releaseVersion: '0.8.0' }, stranger))));
    expect(releasePrep(living.path).releases.map((r) => r.version)).toEqual(['1.0.0', '0.8.0']);
    expect(releasePrep(living.path, custody).releases.map((r) => r.version)).toEqual(['1.0.0']);
    rmSync(join(root, 'novelist-0.8.0.library.yaml'));
    expect(checkLibrary(readYaml(readFileSync(path, 'utf8')))).toMatchObject({ releaseVersion: '1.0.0', endorsement: { key: k } });
    expect(() => publishRelease(o, living.path, '1.0.0', ada.publicKey, ada.sign(releaseText(living.path, '1.0.0'), 'aas-library'))).toThrow();
    // A receiver who has not trusted ada is asked to; the release installs from a URL.
    const receiver = open(':memory:');
    migrate(receiver, PROJECT_MIGRATIONS, { now: T });
    const rroot = canonicalPath(join(dir, 'receiver'));
    mkdirSync(rroot, { recursive: true });
    seedSigned(receiver, custody, { project: rroot, now: T, attempts: [] });
    const p = prepareInstall({ db: receiver, custody, projectRoot: rroot, now: () => T }, readFileSync(path, 'utf8'), { kind: 'url', url: 'https://libs.example.com/novelist-1.0.0.library.yaml' });
    expect(p).toMatchObject({ endorsedBy: k, trustMaker: k });
    // A living file changed by hand cannot be released.
    writeFileSync(living.path, readFileSync(living.path, 'utf8').replace('"MIT"', '"Apache-2.0"'));
    expect(() => releaseText(living.path, '2.0.0')).toThrow('changed outside AAS');
  });

  it('releases with a passkey from the console, which anyone receiving it can check; and shows what it holds first', () => {
    const root = canonicalPath(join(dir, 'pk-maker'));
    mkdirSync(root, { recursive: true });
    const db = open(':memory:');
    migrate(db, PROJECT_MIGRATIONS, { now: T });
    registerTool(db, { lineage: 'fmt', version: 1, spec: { description: 'Formats', declared: { files: { read: [root], write: [] }, network: { mode: 'off' }, commands: [], credentials: [], flows: [] }, source: { language: 'node', entrypoint: 'main.js', files: { 'main.js': '// by ada@example.com\nconsole.log(1);\n' } } } }, T);
    const living = new LivingLibrary({ db, custody, projectRoot: root, name: 'scribe', requiresAas: '0.1.0', now: () => T, licence: 'MIT' });
    living.refresh();
    const prep = releasePrep(living.path);
    expect(prep).toMatchObject({ name: 'scribe', revision: 1, releases: [], next: '0.1.0', manifests: [{ kind: 'tool', name: 'fmt', version: 1 }] });
    expect(prep.personal.map((f) => f.kind)).toContain('email address');
    const origin = 'http://localhost:47999';
    const auth = softwareAuthenticator(origin, 'localhost');
    const made = auth.create(Buffer.alloc(32, 1));
    const cred = registerPasskey(made.attestationObject, made.clientDataJSON, { origin, rpId: 'localhost', challenge: Buffer.alloc(32, 1), requireUserVerification: true });
    const o = { db, custody, now: () => T };
    const { challenge, text } = releaseChallenge(living.path, '0.1.0', custody);
    const answer = (c: string, opts = {}) => ({ ...auth.get(Buffer.from(c, 'base64url'), opts), credentialId: cred.id });
    // Only a passkey registered here; for this text; on the console's own page.
    expect(() => publishWithPasskey(o, living.path, '0.1.0', answer(challenge), origin)).toThrow('not registered here');
    addPasskey(db, cred, T);
    expect(() => publishWithPasskey(o, living.path, '0.1.0', answer(releaseChallenge(living.path, '0.2.0', custody).challenge), origin)).toThrow('different challenge');
    expect(() => publishWithPasskey(o, living.path, '0.1.0', answer(challenge), 'http://localhost:1')).toThrow('another origin');
    expect(() => publishWithPasskey(o, living.path, '0.1.0', answer(challenge, { origin: 'https://evil.example' }), 'https://evil.example')).toThrow('not made on a local page');
    const { path } = publishWithPasskey(o, living.path, '0.1.0', answer(challenge), origin);
    expect(path).toBe(join(root, 'scribe-0.1.0.library.yaml'));
    expect(db.prepare('SELECT sign_count FROM passkeys WHERE id = ?').get(cred.id)).toEqual({ sign_count: 5 });
    expect(() => publishWithPasskey(o, living.path, '0.1.0', answer(challenge), origin)).toThrow('already published');
    const release = checkLibrary(readYaml(readFileSync(path, 'utf8')));
    expect(release.endorsement?.key).toMatch(/^webauthn-es256 /);
    expect(endorsementText(release)).toBe(text);
    expect(releasePrep(living.path)).toMatchObject({ releases: [{ version: '0.1.0', revision: 1, by: 'passkey', path }], next: '0.2.0' });
    // Newest first, a pre-release before its release; one never endorsed is listed as such; the living file is not a release.
    for (const v of ['0.2.0-rc.1', '0.2.0', '0.2.0-rc.2', '0.1.1']) publishWithPasskey(o, living.path, v, answer(releaseChallenge(living.path, v, custody).challenge), origin);
    const body = checkLibrary(readYaml(readFileSync(living.path, 'utf8')));
    writeFileSync(join(root, 'scribe-0.0.9.library.yaml'), writeYaml(libraryJson(signLibrary({ format: body.format, name: body.name, revision: body.revision, licence: body.licence, requiresAas: body.requiresAas, credentials: body.credentials, manifests: body.manifests, dependencies: [], releaseVersion: '0.0.9' }, custody))));
    writeFileSync(join(root, 'scribe-0.0.1.library.yaml'), readFileSync(living.path, 'utf8'));
    writeFileSync(join(root, 'scribe-0.0.2.txt'), 'notes');
    expect(releasePrep(living.path).releases.map((r) => `${r.version} ${r.by}`)).toEqual(['0.2.0 passkey', '0.2.0-rc.2 passkey', '0.2.0-rc.1 passkey', '0.1.1 passkey', '0.1.0 passkey', '0.0.9 nobody']);
    expect(releasePrep(living.path).next).toBe('0.3.0');
    // A receiver checks the passkey's endorsement and is asked to trust its maker, as for an SSH key.
    const receiver = open(':memory:');
    migrate(receiver, PROJECT_MIGRATIONS, { now: T });
    const rroot = canonicalPath(join(dir, 'pk-receiver'));
    mkdirSync(rroot, { recursive: true });
    seedSigned(receiver, custody, { project: rroot, now: T, attempts: [] });
    const install = (t: string) => prepareInstall({ db: receiver, custody, projectRoot: rroot, now: () => T }, t, { kind: 'url', url: 'https://libs.example.com/scribe-0.1.0.library.yaml' });
    // The maker is the passkey together with the AAS that signed the file.
    const maker = `${release.endorsement?.key ?? ''} ${release.integrity.publicKey}`;
    expect(install(readFileSync(path, 'utf8'))).toMatchObject({ endorsedBy: maker, trustMaker: maker });
    const asked = receiver.prepare("SELECT body FROM approval_requests WHERE id LIKE 'install-scribe-%'").get() as { body: string };
    expect(asked.body).toContain('a local page, whose address cannot be checked');
    // An endorsement made for another text, or tampered with, does not hold.
    const other = passkeyEndorsement(cred.publicKey, auth.get(Buffer.from(releaseChallenge(living.path, '0.9.0', custody).challenge, 'base64url')));
    const swapped = readFileSync(path, 'utf8').replace(release.endorsement?.signature ?? '', other.signature);
    expect(() => install(swapped)).toThrow('endorsement does not hold');
    writeFileSync(join(root, 'scribe-0.0.8.library.yaml'), swapped);
    expect(releasePrep(living.path).releases.find((r) => r.path.endsWith('scribe-0.0.8.library.yaml'))?.by).toBe('nobody');
    expect(passkeyEndorsementHolds(other.key, 'not json at all', text, release.integrity.publicKey)).toBe(false);
    expect(passkeyEndorsementHolds(other.key, Buffer.from('{"authenticatorData":"!","clientDataJSON":"a","signature":"a"}').toString('base64url'), text, release.integrity.publicKey)).toBe(false);
    // An endorsement made for this text but under another AAS key does not hold on this file.
    expect(passkeyEndorsementHolds(release.endorsement?.key ?? '', release.endorsement?.signature ?? '', text, Buffer.alloc(32, 1).toString('base64'))).toBe(false);
  });

  it('says what stops a library being shared, and lists only its own releases', () => {
    const root = canonicalPath(join(dir, 'pk-blocked'));
    mkdirSync(root, { recursive: true });
    const db = open(':memory:');
    migrate(db, PROJECT_MIGRATIONS, { now: T });
    const living = new LivingLibrary({ db, custody, projectRoot: root, name: 'quiet', requiresAas: '0.1.0', now: () => T, licence: 'MIT' });
    living.refresh();
    writeFileSync(join(root, 'quiet-1.0.0.library.yaml'), 'not a library');
    writeFileSync(join(root, 'quiet-latest.library.yaml'), 'x');
    writeFileSync(join(root, 'quiet-1234567.0.0.library.yaml'), 'x');
    // Planted files never hang it or lead it elsewhere: a FIFO, a link, a file too large.
    execFileSync('mkfifo', [join(root, 'quiet-2.0.0.library.yaml')]);
    symlinkSync(living.path, join(root, 'quiet-3.0.0.library.yaml'));
    writeFileSync(join(root, 'quiet-4.0.0.library.yaml'), '');
    truncateSync(join(root, 'quiet-4.0.0.library.yaml'), 9 * 1024 * 1024);
    expect(releasePrep(living.path)).toMatchObject({ manifests: [], personal: [], releases: [], next: '0.1.0' });
    // The living file itself must be a plain file of the right size.
    const real = readFileSync(living.path);
    rmSync(living.path);
    expect(() => releasePrep(living.path)).toThrow('no library file yet');
    symlinkSync(join(root, 'quiet-1.0.0.library.yaml'), living.path);
    expect(() => releasePrep(living.path)).toThrow('not a plain file');
    rmSync(living.path);
    writeFileSync(living.path, '');
    truncateSync(living.path, 9 * 1024 * 1024);
    expect(() => releasePrep(living.path)).toThrow('too large');
    writeFileSync(living.path, real);
  });
});
