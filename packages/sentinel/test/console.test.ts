import { request as httpRequest } from 'node:http';
import { mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { generateKeyPair, seedCustody, timestamp, verify } from '@aas/core';
import { currentPlatform } from '@aas/sandbox';
import { PROJECT_MIGRATIONS, addRequest, decision, migrate, open } from '@aas/store';
import { ApprovalPage, Sentinel } from '../src/index.js';
import { openConsole, run } from '../../cli/src/main.js';
import { softwareAuthenticator } from '../../../test/support/authenticator.js';
import { ask, b64u, openLink, post } from '../../../test/support/e2e.js';
import { seedSigned } from '../../../test/support/contracts.js';

const dir = realpathSync(mkdtempSync(join(tmpdir(), 'aas-console-')));
afterAll(() => {
  rmSync(dir, { recursive: true, force: true });
});
const T = timestamp('2026-11-18T09:00:00.000Z');
const custody = seedCustody(generateKeyPair().privateKey);
const helper = process.env.AAS_SANDBOX_HELPER ?? join(import.meta.dirname, '../../../target/release/sandbox-helper');

function rawGet(url: string, host: string): Promise<number> {
  return new Promise((resolve, reject) => {
    const u = new URL(url);
    const r = httpRequest({ host: '127.0.0.1', port: u.port, path: u.pathname + u.search, headers: { host } }, (res) => {
      res.resume();
      resolve(res.statusCode ?? 0);
    });
    r.on('error', reject);
    r.end();
  });
}

describe('the console', () => {
  it('shows what is waiting, the groups, installs and library, and takes each decision only with a passkey over exactly it', async () => {
    const db = open(':memory:');
    migrate(db, PROJECT_MIGRATIONS, { now: T });
    seedSigned(db, custody, { project: dir, now: T, attempts: [] });
    const s = new Sentinel({ stateDir: join(dir, 'state'), db, custody, helper, platform: currentPlatform(), projectName: 'novelist' });
    const control = await s.listen();
    const regLink = ((await ask(control, { id: 'r', op: 'register-link' })).data as { url: string }).url;
    const origin = new URL(regLink).origin;
    const auth = softwareAuthenticator(origin, 'localhost');
    const r = await openLink(regLink);
    const made = auth.create(Buffer.from(String(r.data.challenge), 'base64url'));
    expect(await post(`${origin}/register`, r.session, origin, { attestationObject: b64u(made.attestationObject), clientDataJSON: b64u(made.clientDataJSON) })).toMatchObject({ ok: true });
    for (const id of ['first', 'second']) addRequest(db, { id, projectId: 'project', subject: { ask: 'something' }, view: `Allow ${id}?`, requestedBy: { sentinel: true }, requestedAt: T, preset: 'supervised' });
    const link = ((await ask(control, { id: 'c', op: 'console-link' })).data as { url: string; publicKey: string }).url;
    const page = await openLink(link);
    expect(page.data).toMatchObject({ project: 'novelist', groups: [{ id: 'g', state: 'active' }], installs: [], library: { revision: 0, at: null } });
    const pending = page.data.pending as { id: string; challenges: { approve: string; deny: string } }[];
    expect(pending.map((p) => p.id)).toEqual(['first', 'second']);
    // Decide one; the console stays open for the next.
    const proof = (c: string) => {
      const a = auth.get(Buffer.from(c, 'base64url'));
      return { credentialId: a.credentialId, authenticatorData: b64u(a.authenticatorData), clientDataJSON: b64u(a.clientDataJSON), signature: b64u(a.signature) };
    };
    expect(await post(`${origin}/console`, page.session, origin, { requestId: 'first', decision: 'approve', ...proof(pending[0]?.challenges.approve ?? '') })).toMatchObject({ ok: true });
    expect(decision(db, 'first')?.decision).toBe('approve');
    // A proof for one request or decision never decides another.
    expect(await post(`${origin}/console`, page.session, origin, { requestId: 'second', decision: 'approve', ...proof(pending[1]?.challenges.deny ?? '') })).toMatchObject({ ok: false });
    expect(await post(`${origin}/console`, page.session, origin, { requestId: 'second', decision: 'deny', ...proof(pending[1]?.challenges.deny ?? '') })).toMatchObject({ ok: true });
    expect(await post(`${origin}/console`, page.session, origin, { requestId: 'first', decision: 'deny', ...proof(pending[0]?.challenges.deny ?? '') })).toMatchObject({ ok: false });
    // Only from the page itself, with its session, on its own host name.
    expect(await post(`${origin}/console`, page.session, 'http://evil.example', { requestId: 'x', decision: 'approve' })).toMatchObject({ ok: false });
    expect(await post(`${origin}/console`, '', origin, { requestId: 'x', decision: 'approve' })).toMatchObject({ ok: false });
    expect(await rawGet(`${origin}/console`, 'rebound.example:1234')).toBe(421);
    // The human can end every web session over the control socket; the page's session is then refused.
    expect(await ask(control, { id: 'e', op: 'end-sessions' })).toMatchObject({ ok: true, data: { ended: 1 } });
    expect(await post(`${origin}/console`, page.session, origin, { requestId: 'x', decision: 'approve' })).toMatchObject({ ok: false, error: { code: 'denied.presence_invalid' } });
    // A link works once.
    expect(await openLink(link)).toEqual({ session: '', data: {} });
    // The listener proves it is this Sentinel.
    const c = b64u(Buffer.alloc(32, 3));
    const signed = (await (await fetch(`${origin}/listener?c=${c}`)).json()) as { data: { signature: never } };
    expect(verify('ui.listener', { challenge: c, origin }, signed.data.signature, custody.publicKey('ui.listener'))).toBe(true);
    expect((await fetch(`${origin}/listener?c=short`)).status).toBe(400);
    // aas open checks it before giving a link, and refuses if something else answers.
    expect(await openConsole(join(dir, 'state'))).toMatchObject({ url: expect.stringContaining('/console?t=') as string });
    const out: string[] = [];
    expect(await run(['open', '--state-dir', join(dir, 'state')], { stdout: { write: (x: string) => out.push(x) }, stderr: { write: () => undefined } })).toBe(0);
    expect(out.join('')).toMatch(/^Open this link in your browser \(it works once\):\nhttp:\/\/localhost:\d+\/console\?t=/);
    await expect(openConsole(join(dir, 'state'), () => Promise.resolve({ data: { signature: { alg: 'ed25519', role: 'ui.listener', keyId: 'x', value: 'y' } } }))).rejects.toThrow('Something other than the Sentinel');
    await expect(openConsole(join(dir, 'state'), () => Promise.resolve({}))).rejects.toThrow('Something other than the Sentinel');
    await s.close();
  });

  it('is not served without a view', () => {
    const page = new ApprovalPage({ db: open(':memory:'), custody });
    expect(() => page.link('console')).toThrow('serves no console');
  });

  it('adds a passkey only with an approval from one already registered, and revokes one with another, never the last', { timeout: 30_000 }, async () => {
    const db = open(':memory:');
    migrate(db, PROJECT_MIGRATIONS, { now: T });
    seedSigned(db, custody, { project: dir, now: T, attempts: [] });
    const s = new Sentinel({ stateDir: join(dir, 'pk'), db, custody, helper, platform: currentPlatform(), projectName: 'novelist' });
    const control = await s.listen();
    const call = async (op: string, extra: object = {}) => ask(control, { id: op, op, ...extra });
    const register = async (url: string, auth: ReturnType<typeof softwareAuthenticator>) => {
      const r = await openLink(url);
      const made = auth.create(Buffer.from(String(r.data.challenge), 'base64url'));
      return post(`${new URL(url).origin}/register`, r.session, new URL(url).origin, { attestationObject: b64u(made.attestationObject), clientDataJSON: b64u(made.clientDataJSON) });
    };
    const first = ((await call('register-link')).data as { url: string }).url;
    // A second first-time link, made before any passkey: once one is registered, it registers nothing.
    const spare = ((await call('register-link')).data as { url: string }).url;
    const origin = new URL(first).origin;
    const [one, two] = [softwareAuthenticator(origin, 'localhost', 1), softwareAuthenticator(origin, 'localhost', 2)];
    expect(await register(first, one)).toMatchObject({ ok: true });
    // A second registration needs an approval.
    expect(await call('register-link')).toMatchObject({ ok: false, error: { code: 'conflict.version_mismatch' } });
    expect(await register(spare, softwareAuthenticator(origin, 'localhost', 9))).toMatchObject({ ok: false, error: { code: 'conflict.version_mismatch' } });
    const decide = async (auth: ReturnType<typeof softwareAuthenticator>, id: string) => {
      const page = await openLink(((await call('approval-link', { requestId: id })).data as { url: string }).url);
      const a = auth.get(Buffer.from((page.data.challenges as { approve: string }).approve, 'base64url'));
      return post(`${origin}/approve`, page.session, origin, { decision: 'approve', credentialId: a.credentialId, authenticatorData: b64u(a.authenticatorData), clientDataJSON: b64u(a.clientDataJSON), signature: b64u(a.signature) });
    };
    const add = ((await call('passkey-add')).data as { request: string }).request;
    expect(await decide(one, add)).toMatchObject({ ok: true });
    const second = ((await call('register-link')).data as { url: string }).url;
    const twice = ((await call('register-link')).data as { url: string }).url;
    expect(await register(second, two)).toMatchObject({ ok: true });
    // The approval to add one is used once: a second link made under it registers nothing.
    expect(await register(twice, softwareAuthenticator(origin, 'localhost', 8))).toMatchObject({ ok: false, error: { code: 'denied.presence_invalid' } });
    // The approval is used once.
    expect(await call('register-link')).toMatchObject({ ok: false });
    const listed = ((await call('passkeys')).data as { passkeys: { id: string; revokedAt: string | null }[] }).passkeys;
    expect(listed).toHaveLength(2);
    const [idOne, idTwo] = [listed[0]?.id ?? '', listed[1]?.id ?? ''];
    expect(await call('passkey-revoke', { credential: 'nobody' })).toMatchObject({ ok: false, error: { code: 'usage.invalid_argument' } });
    // The second revokes the first: the leader acts on it, and the first decides nothing more.
    const revoke = ((await call('passkey-revoke', { credential: idOne })).data as { request: string }).request;
    expect(await decide(two, revoke)).toMatchObject({ ok: true });
    for (let i = 0; i < 100 && ((await call('passkeys')).data as { passkeys: { revokedAt: string | null }[] }).passkeys[0]?.revokedAt === null; i += 1) await new Promise((r) => setTimeout(r, 30));
    expect(((await call('passkeys')).data as { passkeys: { id: string; revokedAt: string | null }[] }).passkeys).toMatchObject([{ id: idOne, revokedAt: expect.any(String) as string }, { id: idTwo, revokedAt: null }]);
    // Each link opened a session, and each is in the audit log.
    expect((db.prepare("SELECT COUNT(*) AS n FROM audit_entries WHERE body LIKE '%session.opened%'").get() as { n: number }).n).toBeGreaterThanOrEqual(4);
    const late = ((await call('passkey-add')).data as { request: string }).request;
    expect(await decide(one, late)).toMatchObject({ ok: false, error: { code: 'denied.presence_invalid' } });
    // The last passkey is not revoked, even when approved: the refusal is recorded once.
    const last = ((await call('passkey-revoke', { credential: idTwo })).data as { request: string }).request;
    expect(await decide(two, last)).toMatchObject({ ok: true });
    for (let i = 0; i < 100 && db.prepare("SELECT 1 FROM audit_entries WHERE body LIKE '%passkey.not_revoked%'").get() === undefined; i += 1) await new Promise((r) => setTimeout(r, 30));
    expect(db.prepare("SELECT COUNT(*) AS n FROM audit_entries WHERE body LIKE '%passkey.not_revoked%'").get()).toEqual({ n: 1 });
    expect(((await call('passkeys')).data as { passkeys: { revokedAt: string | null }[] }).passkeys[1]?.revokedAt).toBeNull();
    await s.close();
  });

  it('records refusals up to a bound, then counts the rest in one entry, so a flood cannot grow the record', { timeout: 20_000 }, async () => {
    const db = open(':memory:');
    migrate(db, PROJECT_MIGRATIONS, { now: T });
    seedSigned(db, custody, { project: dir, now: T, attempts: [] });
    const s = new Sentinel({ stateDir: join(dir, 'flood'), db, custody, helper, platform: currentPlatform(), projectName: 'novelist' });
    const control = await s.listen();
    const origin = new URL(((await ask(control, { id: 'r', op: 'register-link' })).data as { url: string }).url).origin;
    const count = (event: string) => (db.prepare(`SELECT COUNT(*) AS n FROM audit_entries WHERE json_extract(body, '$.event') = ?`).get(event) as { n: number }).n;
    for (let i = 0; i < 30; i += 1) expect(await rawGet(`${origin}/console`, `rebound${String(i)}.example`)).toBe(421);
    expect(count('refused')).toBe(20);
    await new Promise((r) => setTimeout(r, 1200));
    expect(await rawGet(`${origin}/${'x'.repeat(200)}`, 'rebound.example')).toBe(421);
    expect(count('refused.suppressed')).toBe(1);
    const last = JSON.parse((db.prepare("SELECT body FROM audit_entries WHERE json_extract(body, '$.event') = 'refused' ORDER BY seq DESC LIMIT 1").get() as { body: string }).body) as { op: string };
    expect(last.op.length).toBe(64);
    await s.close();
  });
});
