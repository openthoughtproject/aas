import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { generateKeyPair, registerPasskey, seedCustody } from '@aas/core';
import { softwareAuthenticator } from '../../../test/support/authenticator.js';
import { checkLibrary, initProject, libraryJson, readYaml, signLibrary, writeYaml } from '@aas/library';
import { PROJECT_MIGRATIONS, addPasskey, addRequest, approvePrice, currentRoot, ensureKeyDirectory, fileCustody, loadContract, migrate, open, pendingRequests, writeKey } from '@aas/store';
import { money, timestamp } from '@aas/core';
import { writeProject } from '@aas/library';
import { MachineConsole } from '../src/console.js';
import { seedSigned } from '../../../test/support/contracts.js';

const T = timestamp('2026-11-18T09:00:00.000Z');
import { custodyFor, startService } from '../src/index.js';
import { ask } from '../../../test/support/e2e.js';

const dir = realpathSync(mkdtempSync(join(tmpdir(), 'aas-svc-')));
afterAll(() => {
  rmSync(dir, { recursive: true, force: true });
});
const helper = process.env.AAS_SANDBOX_HELPER ?? join(import.meta.dirname, '../../../target/release/sandbox-helper');
const maker = seedCustody(generateKeyPair().privateKey);

describe('the service', () => {
  it('refuses a folder that is not a project', async () => {
    await expect(startService({ projectDir: dir, stateDir: join(dir, 's0'), keyDir: join(dir, 'k0'), helper, requiresAas: '0.1.0' })).rejects.toThrow('aas init');
  });

  it('opens a project, keeps its state owner-only, writes its living library file, and installs a library once you approve it', { timeout: 30_000 }, async () => {
    const project = join(dir, 'novel');
    mkdirSync(join(project, 'chapters'), { recursive: true });
    initProject(project, { name: 'novelist', commitLibrary: true, licence: 'MIT' });
    const svc = await startService({ projectDir: project, stateDir: join(dir, 'state'), keyDir: join(dir, 'keys'), helper, requiresAas: '0.1.0', layaDir: join(dir, 'no-bundle'), now: () => T });
    expect((await ask(svc.control, { id: 'l0', op: 'library' })).data).toMatchObject({ revision: 0, at: null });
    expect(svc.sentinel.engine).toBeUndefined();
    expect(statSync(join(project, '.aas')).mode & 0o077).toBe(0);
    expect(statSync(join(dir, 'keys')).mode & 0o077).toBe(0);
    // The living library file appears on the leader's tick.
    const libFile = join(project, 'novelist.library.yaml');
    for (let i = 0; i < 60 && !existsSync(libFile); i += 1) await new Promise((r) => setTimeout(r, 50));
    expect(checkLibrary(readYaml(readFileSync(libFile, 'utf8')))).toMatchObject({ name: 'novelist', licence: 'MIT', revision: 1 });
    expect((await ask(svc.control, { id: 'l', op: 'library' })).data).toMatchObject({ path: libFile, revision: 1 });
    // Without a root grant there is nothing to install under.
    const text = writeYaml(libraryJson(signLibrary({ format: 'aas-library/1', name: 'tools', revision: 1, licence: 'MIT', requiresAas: '0.1.0', credentials: [], dependencies: [], manifests: [] }, maker)));
    expect((await ask(svc.control, { id: 'i0', op: 'install', text })).ok).toBe(false);
    expect((await ask(svc.control, { id: 'u', op: 'nope' })).ok).toBe(false);
    // Shared from the console: what it holds, the challenge for the release, and the release endorsed with a passkey
    // registered here, checked against the console's origin.
    expect(svc.consoleLibrary('prep', {}, 'http://localhost:4000')).toMatchObject({ name: 'novelist', revision: 1, next: '0.1.0' });
    const origin = 'http://localhost:4000';
    const auth = softwareAuthenticator(origin, 'localhost');
    const made = auth.create(Buffer.alloc(32, 1));
    const cred = registerPasskey(made.attestationObject, made.clientDataJSON, { origin, rpId: 'localhost', challenge: Buffer.alloc(32, 1), requireUserVerification: true });
    addPasskey(svc.db, cred, T);
    const asked = svc.consoleLibrary('challenge', { version: '0.1.0' }, origin) as { challenge: string; allow: string[]; rpId: string };
    expect(asked).toMatchObject({ allow: [cred.id], rpId: 'localhost' });
    const a = auth.get(Buffer.from(asked.challenge, 'base64url'));
    const answer = { version: '0.1.0', credentialId: cred.id, authenticatorData: a.authenticatorData.toString('base64url'), clientDataJSON: a.clientDataJSON.toString('base64url'), signature: a.signature.toString('base64url') };
    expect(() => svc.consoleLibrary('publish', answer, 'http://evil.example')).toThrow('on this machine');
    expect(() => svc.consoleLibrary('publish', { ...answer, signature: 'not base64!' }, origin)).toThrow('signature is missing or malformed');
    expect(svc.consoleLibrary('publish', answer, origin)).toEqual({ path: join(project, 'novelist-0.1.0.library.yaml'), personal: [] });
    await svc.close();
    // A second start reuses the key and the database.
    const again = await startService({ projectDir: project, stateDir: join(dir, 'state'), keyDir: join(dir, 'keys'), helper, requiresAas: '0.1.0' });
    expect(again.db.prepare('SELECT COUNT(*) AS n FROM library_revisions').get()).toEqual({ n: 1 });
    addPasskey(again.db, { id: 'pk', publicKey: 'x', signCount: 0 }, '2026-11-18T09:00:00.000Z' as never);
    await again.close();
  });

  it('installs a library you approved on the leader\'s tick, and leaves one whose project changed since', { timeout: 30_000 }, async () => {
    const project = join(dir, 'p2');
    mkdirSync(join(project, 'chapters'), { recursive: true });
    initProject(project, { name: 'p2', commitLibrary: true });
    // A Sentinel key and a root grant, as a registered project has.
    const seed = Buffer.alloc(32, 7);
    ensureKeyDirectory(join(dir, 'k2'));
    writeKey(join(dir, 'k2'), 'sentinel', seed);
    mkdirSync(join(project, '.aas'), { mode: 0o700 });
    const pre = open(join(project, '.aas', 'state.db'));
    migrate(pre, PROJECT_MIGRATIONS, { now: T });
    seedSigned(pre, seedCustody(seed), { project: realpathSync(project), now: T, attempts: [] });
    addPasskey(pre, { id: 'pk', publicKey: 'x', signCount: 0 }, T);
    pre.close();
    const svc = await startService({ projectDir: project, stateDir: join(dir, 's2'), keyDir: join(dir, 'k2'), helper, requiresAas: '0.1.0' });
    const tool = (name: string, code: string) => ({ kind: 'tool' as const, name, version: 1, need: 'required' as const, why: 'w', description: 'd', declared: { files: { read: ['.'], write: ['chapters'] }, network: { mode: 'off' as const }, commands: [], credentials: [] }, source: { language: 'node' as const, entrypoint: 'main.js', files: { 'main.js': code } } });
    const lib = (name: string, code: string) => writeYaml(libraryJson(signLibrary({ format: 'aas-library/1', name, revision: 1, licence: 'MIT', requiresAas: '0.1.0', credentials: [], dependencies: [], manifests: [tool('fmt', code)] }, maker)));
    const approve = (id: string) => {
      const h = (svc.db.prepare('SELECT request_hash FROM approval_requests WHERE id = ?').get(id) as { request_hash: string }).request_hash;
      svc.db.prepare("INSERT INTO approvals (request, request_hash, decision, decided_at, credential, sign_count, signature, assertion) VALUES (?, ?, 'approve', ?, 'pk', 1, '{}', '{}')").run(id, h, T);
    };
    expect((await ask(svc.control, { id: 'bad', op: 'install', text: 5 })).ok).toBe(false);
    const a = (await ask(svc.control, { id: 'a', op: 'install', text: lib('first', 'console.log(1);\n'), source: { kind: 'file', path: 'first.library.yaml' } })).data as { request: string };
    const b = (await ask(svc.control, { id: 'b', op: 'install', text: lib('second', 'console.log(2);\n') })).data as { request: string };
    approve(a.request);
    approve(b.request);
    // Both approved against the same root grant: the first installs; the second's project has changed, so it is left.
    for (let i = 0; i < 80 && svc.db.prepare("SELECT 1 FROM handled_requests WHERE request = ?").get(b.request) === undefined; i += 1) await new Promise((r) => setTimeout(r, 50));
    expect(svc.db.prepare('SELECT library FROM library_installs').all()).toEqual([{ library: 'first' }]);
    const events = (svc.db.prepare('SELECT body FROM audit_entries ORDER BY seq').all() as { body: string }[]).map((r) => JSON.parse(r.body) as { event: string });
    expect(events.map((e) => e.event)).toContain('library.install_stale');
    await svc.close();
  });

  it('grants the project the permissions aas.yaml proposes, once you approve exactly those', { timeout: 30_000 }, async () => {
    const project = join(dir, 'p3');
    mkdirSync(project);
    initProject(project, { name: 'p3', commitLibrary: true, autonomy: 'observe' });
    const svc = await startService({ projectDir: project, stateDir: join(dir, 's3'), keyDir: join(dir, 'k3'), helper, requiresAas: '0.1.0' });
    addPasskey(svc.db, { id: 'pk', publicKey: 'x', signCount: 0 }, T);
    const approve = (id: string) => {
      const h = (svc.db.prepare('SELECT request_hash FROM approval_requests WHERE id = ?').get(id) as { request_hash: string }).request_hash;
      svc.db.prepare("INSERT INTO approvals (request, request_hash, decision, decided_at, credential, sign_count, signature, assertion) VALUES (?, ?, 'approve', ?, 'pk', 1, '{}', '{}')").run(id, h, T);
    };
    const waitFor = async (f: () => boolean) => {
      for (let i = 0; i < 80 && !f(); i += 1) await new Promise((r) => setTimeout(r, 50));
    };
    const first = ((await ask(svc.control, { id: 'g', op: 'grant' })).data as { request: string }).request;
    expect(pendingRequests(svc.db).find((r) => r.id === first)?.view).toContain(`Write: ${realpathSync(project)}/src`);
    approve(first);
    await waitFor(() => svc.db.prepare("SELECT 1 FROM contracts WHERE kind = 'root'").get() !== undefined);
    const root = loadContract(svc.db, currentRoot(svc.db), fileCustody(join(dir, 'k3'), 'sentinel-contract').publicKey('contract.award')).contract;
    expect(root).toMatchObject({ kind: 'root', approval: first, preset: 'observe' });
    // Edited after the request: what was approved is not what aas.yaml says now, so nothing is issued.
    const yaml = readFileSync(join(project, 'aas.yaml'), 'utf8');
    const second = ((await ask(svc.control, { id: 'g2', op: 'grant' })).data as { request: string }).request;
    writeFileSync(join(project, 'aas.yaml'), yaml.replace('write:\n    - "src"', 'write:\n    - "src"\n    - "docs"'));
    approve(second);
    await waitFor(() => svc.db.prepare('SELECT 1 FROM handled_requests WHERE request = ?').get(second) !== undefined);
    expect(currentRoot(svc.db)).toBe(root.id);
    // Asked again with the edit: the new grant replaces the old one.
    const third = ((await ask(svc.control, { id: 'g3', op: 'grant' })).data as { request: string }).request;
    approve(third);
    await waitFor(() => currentRoot(svc.db) !== root.id);
    expect(svc.db.prepare('SELECT status FROM contract_status_changes WHERE contract = ?').get(root.id)).toEqual({ status: 'superseded' });
    await svc.close();
  });

  it('records a model\'s price only once you approve exactly it, and refuses one it cannot read', { timeout: 30_000 }, async () => {
    const project = join(dir, 'p4');
    mkdirSync(project);
    initProject(project, { name: 'p4', commitLibrary: true });
    const svc = await startService({ projectDir: project, stateDir: join(dir, 's4'), keyDir: join(dir, 'k4'), helper, requiresAas: '0.1.0' });
    addPasskey(svc.db, { id: 'pk', publicKey: 'x', signCount: 0 }, T);
    const priceOf = (m: string) => svc.db.prepare('SELECT currency, input_per_mtok AS i, output_per_mtok AS o, approved_by AS by FROM model_prices WHERE model = ?').get(m);
    const asked = (await ask(svc.control, { id: 'p', op: 'price', model: 'claude-sonnet-5-5', input: '3.00 USD', output: '15.00 USD' })).data as { request: string; model: string };
    expect(asked.model).toBe('claude-sonnet-5-5');
    expect(pendingRequests(svc.db).find((r) => r.id === asked.request)?.view).toContain('Input: 3.00 USD per million tokens. Output: 15.00 USD per million tokens.\nPrompt cache: writes at twice the input price, reads at the input price');
    // Asking again for the same price is the same request.
    expect(((await ask(svc.control, { id: 'p2', op: 'price', model: 'claude-sonnet-5-5', input: '3.00 USD', output: '15.00 USD' })).data as { request: string }).request).toBe(asked.request);
    // Not approved yet: nothing is recorded.
    await new Promise((r) => setTimeout(r, 300));
    expect(priceOf('claude-sonnet-5-5')).toBeUndefined();
    const h = (svc.db.prepare('SELECT request_hash FROM approval_requests WHERE id = ?').get(asked.request) as { request_hash: string }).request_hash;
    svc.db.prepare("INSERT INTO approvals (request, request_hash, decision, decided_at, credential, sign_count, signature, assertion) VALUES (?, ?, 'approve', ?, 'pk', 1, '{}', '{}')").run(asked.request, h, T);
    for (let i = 0; i < 80 && priceOf('claude-sonnet-5-5') === undefined; i += 1) await new Promise((r) => setTimeout(r, 50));
    expect(priceOf('claude-sonnet-5-5')).toEqual({ currency: 'USD', i: 3_000_000, o: 15_000_000, by: 'passkey:pk' });
    expect(svc.db.prepare("SELECT COUNT(*) AS n FROM audit_entries WHERE json_extract(body, '$.event') = 'price.recorded'").get()).toEqual({ n: 1 });
    // Asked again once decided, it is a new request.
    const again = ((await ask(svc.control, { id: 'p3', op: 'price', model: 'claude-sonnet-5-5', input: '3.00 USD', output: '15.00 USD' })).data as { request: string }).request;
    expect(again).toMatch(new RegExp(`^${asked.request}-[0-9a-f]{6}$`));
    // Recorded once, however many rounds pass.
    await new Promise((r) => setTimeout(r, 300));
    expect(svc.db.prepare('SELECT COUNT(*) AS n FROM model_prices').get()).toEqual({ n: 1 });
    const refused = async (r: Record<string, string | number>) => (await ask(svc.control, { id: 'x', op: 'price', ...r })).error;
    expect(await refused({ model: 'claude', input: '3.00 USD', output: '15.00 EUR' })).toMatchObject({ code: 'denied.currency_mismatch' });
    expect(await refused({ model: 'claude', input: '3 dollars', output: '15.00 USD' })).toMatchObject({ code: 'usage.invalid_argument' });
    expect(await refused({ model: 'claude', output: '15.00 USD' })).toMatchObject({ code: 'usage.invalid_argument' });
    expect(await refused({ model: 'claude', input: '3.00 USD' })).toMatchObject({ code: 'usage.invalid_argument' });
    expect(await refused({ model: 'claude', input: '3.00 USD', output: '15.00 USD', cacheRead: '0.30 EUR' })).toMatchObject({ code: 'denied.currency_mismatch' });
    expect(await refused({ model: 'claude', input: '3.00 USD', output: '15.00 USD', cacheWrite: 1 })).toMatchObject({ code: 'usage.invalid_argument' });
    // With prompt-cache rates: shown, and recorded with the price.
    const cached = (await ask(svc.control, { id: 'c', op: 'price', model: 'claude-haiku-5-5', input: '0.10 USD', output: '0.50 USD', cacheWrite: '0.125 USD', cacheRead: '0.01 USD' })).data as { request: string };
    expect(pendingRequests(svc.db).find((r) => r.id === cached.request)?.view).toContain('Prompt cache: writes 0.125 USD, reads 0.01 USD, per million tokens.');
    const ch = (svc.db.prepare('SELECT request_hash FROM approval_requests WHERE id = ?').get(cached.request) as { request_hash: string }).request_hash;
    svc.db.prepare("INSERT INTO approvals (request, request_hash, decision, decided_at, credential, sign_count, signature, assertion) VALUES (?, ?, 'approve', ?, 'pk', 1, '{}', '{}')").run(cached.request, ch, T);
    const cacheOf = () => svc.db.prepare("SELECT cache_write_per_mtok AS w, cache_read_per_mtok AS r FROM model_prices WHERE model = 'claude-haiku-5-5'").get();
    for (let i = 0; i < 80 && cacheOf() === undefined; i += 1) await new Promise((r) => setTimeout(r, 50));
    expect(cacheOf()).toEqual({ w: 125_000, r: 10_000 });
    expect(pendingRequests(svc.db).find((r) => r.id === asked.request)).toBeUndefined();
    expect(await refused({ model: '../x', input: '3.00 USD', output: '15.00 USD' })).toMatchObject({ code: 'usage.invalid_argument' });
    expect(await refused({ model: 5, input: '3.00 USD', output: '15.00 USD' })).toMatchObject({ code: 'usage.invalid_argument' });
    await svc.close();
  });

  it('decides routine work from the console with no passkey, records it as the console\'s, and refuses what needs one', { timeout: 30_000 }, async () => {
    const project = join(dir, 'p5');
    mkdirSync(join(project, 'src'), { recursive: true });
    const p = initProject(project, { name: 'p5', commitLibrary: true });
    writeFileSync(join(project, 'aas.yaml'), writeProject({ ...p, agent: { name: 'opencode', model: 'scripted' } }));
    const quiet = { name: 'stand-in', api: 'openai-chat' as const, installRoots: () => [], configure: () => ({ args: ['-c', 'exit 0'], env: {} }) };
    const svc = await startService({ projectDir: project, stateDir: join(dir, 's5'), keyDir: join(dir, 'k5'), helper, requiresAas: '0.1.0',
      adapters: { opencode: quiet }, agent: () => ({ binary: '/bin/sh', upstream: { baseUrl: 'https://api.example.com/v1', key: 'sk-never-seen', api: 'openai-chat' } }) });
    const board = new MachineConsole({ custody: custodyFor(join(dir, 'k5')), data: () => Promise.resolve(null), act: (_project, op, args) => svc.consoleAct(op, args) });
    const origin = await board.start();
    try {
      addPasskey(svc.db, { id: 'pk', publicKey: 'x', signCount: 0 }, T);
      approvePrice(svc.db, { model: 'scripted', inputPerMTok: money(0n, 'USD'), outputPerMTok: money(0n, 'USD') }, 'test', T);
      const link = new URL(board.link());
      const session = String((await fetch(link, { redirect: 'manual' })).headers.get('location')).split('#s=')[1] ?? '';
      const post = async (path: string, body: object, headers: Record<string, string> = { 'x-aas-session': session, origin }) => {
        const r = await fetch(`${origin}${path}`, { method: 'POST', headers: { 'content-type': 'application/json', ...headers }, body: JSON.stringify(body) });
        return { status: r.status, body: await r.json() as { ok: boolean; data?: Record<string, unknown>; error?: { code: string; message: string } } };
      };
      // The project's grant needs your passkey: the console cannot answer it.
      const grant = ((await ask(svc.control, { id: 'g', op: 'grant' })).data as { request: string }).request;
      expect(await post('/answer', { project: 'p5', request: grant, decision: 'approve' })).toEqual({ status: 403, body: { ok: false, error: { code: 'needs_approval.human_required', message: `This needs your passkey: aas approve ${grant}` } } });
      // Without the session, or from another page, nothing reaches the project; a malformed answer is refused.
      expect((await post('/answer', { project: 'p5', request: grant, decision: 'approve' }, { origin })).status).toBe(403);
      expect((await post('/answer', { project: 'p5', request: grant, decision: 'approve' }, { 'x-aas-session': session, origin: 'http://localhost:1' })).status).toBe(403);
      expect((await post('/answer', { project: 'p5', decision: 'approve' })).status).toBe(400);
      expect(svc.db.prepare('SELECT COUNT(*) AS n FROM person_decisions').get()).toEqual({ n: 0 });
      // A first start brings the grant onto the same page, for one passkey.
      const first = await post('/start', { project: 'p5', group: 'Write the notes down' });
      expect(first.body.data).toMatchObject({ requests: [grant, first.body.data?.request], started: false });
      const h = (svc.db.prepare('SELECT request_hash FROM approval_requests WHERE id = ?').get(grant) as { request_hash: string }).request_hash;
      svc.db.prepare("INSERT INTO approvals (request, request_hash, decision, decided_at, credential, sign_count, signature, assertion) VALUES (?, ?, 'approve', ?, 'pk', 1, '{}', '{}')").run(grant, h, T);
      for (let i = 0; i < 80 && svc.db.prepare("SELECT 1 FROM contracts WHERE kind = 'root'").get() === undefined; i += 1) await new Promise((r) => setTimeout(r, 50));
      // With the grant in place it starts at once, as decided through the console.
      const started = await post('/start', { project: 'p5', group: 'Write the notes down' });
      expect(started.body.data).toMatchObject({ request: first.body.data?.request, group: 'goal-1', started: true });
      expect(svc.db.prepare('SELECT decision, channel FROM person_decisions WHERE request = ?').get(String(started.body.data?.request))).toEqual({ decision: 'approve', channel: 'console' });
      // A goal's judgement, answered from the console with no passkey: the record says so, and through which channel.
      addRequest(svc.db, { id: 'judge-c', projectId: p.id, subject: { ask: 'judge', group: 'goal-1', goal: 'goal', work: 'w' }, view: 'Is the goal met?', requestedBy: { supervisor: 's' }, requestedAt: T, preset: 'supervised' });
      expect(await post('/answer', { project: 'p5', request: 'judge-c', decision: 'deny' })).toEqual({ status: 200, body: { ok: true, data: { request: 'judge-c', decided: 'deny' } } });
      const decided = (svc.db.prepare("SELECT body FROM audit_entries WHERE json_extract(body, '$.event') = 'approval.decided' AND json_extract(body, '$.request') = 'judge-c'").get() as { body: string }).body;
      expect(JSON.parse(decided)).toMatchObject({ decision: 'deny', passkey: false, channel: 'console' });
      // Decided by the person, it cannot then be decided with a passkey: the page refuses it, and so does the database.
      expect(() => svc.sentinel.consoleChallenge(['judge-c'], 'approve')).toThrow('That request is no longer pending.');
      expect(() => svc.db.prepare("INSERT INTO approvals (request, request_hash, decision, decided_at, credential, sign_count, signature, assertion) VALUES ('judge-c', ?, 'approve', ?, 'pk', 2, '{}', '{}')").run((svc.db.prepare("SELECT request_hash FROM approval_requests WHERE id = 'judge-c'").get() as { request_hash: string }).request_hash, T)).toThrow('a request is decided once');
      // Stopping a group from the console still needs no passkey.
      for (let i = 0; i < 80 && svc.db.prepare("SELECT 1 FROM task_groups WHERE id = 'goal-1'").get() === undefined; i += 1) await new Promise((r) => setTimeout(r, 50));
      expect(svc.consoleAct('stop-group', { group: 'goal-1' })).toEqual({ stopped: 'goal-1' });
    } finally {
      await board.close();
      await svc.close();
    }
  });
});

describe('the Sentinel\'s keys', () => {
  it('makes one key for each purpose on first use, reads them back, and keeps a state made before them on its one key', () => {
    const keys = join(dir, 'role-keys');
    const made = custodyFor(keys);
    for (const k of ['contract', 'token', 'audit', 'decision', 'interface', 'library']) expect(statSync(join(keys, `sentinel-${k}.key`)).mode & 0o777).toBe(0o600);
    expect(existsSync(join(keys, 'sentinel.key'))).toBe(false);
    expect(Buffer.from(made.publicKey('token')).equals(Buffer.from(made.publicKey('contract.award')))).toBe(false);
    expect(Buffer.from(custodyFor(keys).publicKey('audit.checkpoint')).equals(Buffer.from(made.publicKey('audit.checkpoint')))).toBe(true);
    const old = join(dir, 'old-keys');
    ensureKeyDirectory(old);
    writeKey(old, 'sentinel', Buffer.alloc(32, 9));
    // A folder that lost one of its keys is refused, never silently given a new one.
    rmSync(join(keys, 'sentinel-audit.key'));
    expect(() => custodyFor(keys)).toThrow('keys in');
    const legacy = custodyFor(old);
    expect(Buffer.from(legacy.publicKey('token')).equals(Buffer.from(legacy.publicKey('contract.award')))).toBe(true);
  });
});
