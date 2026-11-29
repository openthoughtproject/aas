import { createServer, request as httpRequest } from 'node:http';
import type { Server } from 'node:http';
import { describe, expect, it, vi } from 'vitest';
import type { ApprovalRequest } from '@aas/core';
import { cleanView, generateKeyPair, presenceChallenge, presenceChallengeFor, seedCustody, timestamp, verifyDecision } from '@aas/core';
import { PROJECT_MIGRATIONS, addRequest, decision, migrate, open, passkey, raiseFence, request } from '@aas/store';
import { ApprovalPage } from '../src/index.js';
import { CONSOLE_IDLE_MS, MAX_TOGETHER } from '../src/page.js';
import { softwareAuthenticator } from '../../../test/support/authenticator.js';

const T = '2026-11-13T09:00:00.000Z';
const custody = seedCustody(generateKeyPair().privateKey);

async function setUp() {
  const db = open(':memory:');
  migrate(db, PROJECT_MIGRATIONS, { now: T });
  const page = new ApprovalPage({ db, custody, now: () => timestamp(T), requireUserVerification: true });
  const origin = await page.start();
  return { db, page, origin, auth: softwareAuthenticator(origin, 'localhost') };
}

/** Opens a one-time link the way a browser would and returns the session id the page holds, and the page's data. */
async function openLink(link: string): Promise<{ session: string; data: Record<string, unknown>; html: string }> {
  const page = await fetch(link, { redirect: 'manual' });
  expect(page.status).toBe(200);
  // No cookie: browsers send localhost cookies to every port.
  expect(page.headers.get('set-cookie')).toBeNull();
  expect(page.headers.get('content-security-policy')).toMatch(/^default-src 'none'; script-src 'nonce-[A-Za-z0-9_-]+'.*frame-ancestors 'none'/);
  // Every safety header (ASVS V3.2.1, V3.4).
  for (const [h, v] of [['cache-control', 'no-store'], ['x-content-type-options', 'nosniff'], ['referrer-policy', 'no-referrer'], ['x-frame-options', 'DENY'], ['cross-origin-opener-policy', 'same-origin'], ['cross-origin-resource-policy', 'same-origin']]) expect(page.headers.get(h ?? '')).toBe(v);
  expect(page.headers.get('content-security-policy')).toContain("base-uri 'none'");
  const html = await page.text();
  expect(html).toContain("default-src 'none'");
  const json = /<script type="application\/json" id="data">(.*?)<\/script>/s.exec(html)?.[1] ?? '{}';
  const data = JSON.parse(json) as Record<string, unknown>;
  return { session: String(data.session), data, html };
}

const b64u = (b: Uint8Array) => Buffer.from(b).toString('base64url');
function post(url: string, session: string, body: object, origin: string | undefined) {
  return fetch(url, { method: 'POST', headers: { 'content-type': 'application/json', 'x-aas-session': session, ...(origin === undefined ? {} : { origin }) }, body: JSON.stringify(body) })
    .then(async (r) => ({ status: r.status, body: (await r.json()) as { ok: boolean; error?: { code: string; message: string }; data?: unknown } }));
}

async function register(s: Awaited<ReturnType<typeof setUp>>) {
  const { session, data } = await openLink(s.page.link('register'));
  const made = s.auth.create(Buffer.from(String(data.challenge), 'base64url'));
  return post(`${s.origin}/register`, session, { attestationObject: b64u(made.attestationObject), clientDataJSON: b64u(made.clientDataJSON) }, s.origin);
}

const pendingRequest = (id: string, view: string): ApprovalRequest => ({
  id, projectId: 'pr', subject: { manifest: 'tool:1' }, view: cleanView(view), requestedBy: { sentinel: true }, requestedAt: timestamp(T), preset: 'supervised',
});

describe('the local approval page', () => {
  it('uses the real clock and requires user verification unless told otherwise', async () => {
    const db = open(':memory:');
    migrate(db, PROJECT_MIGRATIONS, { now: T });
    const page = new ApprovalPage({ db, custody });
    const origin = await page.start();
    const auth = softwareAuthenticator(origin, 'localhost');
    const { session, data } = await openLink(page.link('register'));
    const made = auth.create(Buffer.from(String(data.challenge), 'base64url'), { flags: 0x41 });
    const r = await post(`${origin}/register`, session, { attestationObject: b64u(made.attestationObject), clientDataJSON: b64u(made.clientDataJSON) }, origin);
    expect(r.body.error?.message).toContain('not verified');
    await page.close();
    await page.close();
  });

  it('refuses a first passkey in a new project while the machine has one, even before it has been shared in', async () => {
    const db = open(':memory:');
    migrate(db, PROJECT_MIGRATIONS, { now: T });
    let machine = 1;
    const page = new ApprovalPage({ db, custody, now: () => timestamp(T), machinePasskeys: () => machine });
    const origin = await page.start();
    expect(() => page.link('register')).toThrow('already registered');
    // A link opened while the machine had none is refused at the end too, if one appeared meanwhile.
    machine = 0;
    const { session, data } = await openLink(page.link('register'));
    machine = 1;
    const made = softwareAuthenticator(origin, 'localhost').create(Buffer.from(String(data.challenge), 'base64url'));
    expect((await post(`${origin}/register`, session, { attestationObject: b64u(made.attestationObject), clientDataJSON: b64u(made.clientDataJSON) }, origin)).body.error?.message).toContain('already registered');
    await page.close();
  });

  it('registers the first passkey once, then refuses another registration link', async () => {
    const s = await setUp();
    expect(await register(s)).toEqual({ status: 200, body: { ok: true, data: { registered: s.auth.credentialId.toString('base64url') } } });
    expect(passkey(s.db, s.auth.credentialId.toString('base64url'))).toBeDefined();
    expect(() => s.page.link('register')).toThrow('already registered');
    await s.page.close();
  });

  it('writes as the leader of its term when it serves a cluster, and is fenced once a newer leader has written', async () => {
    const db = open(':memory:');
    migrate(db, PROJECT_MIGRATIONS, { now: T });
    const page = new ApprovalPage({ db, custody, now: () => timestamp(T), requireUserVerification: true, term: () => 2 });
    const origin = await page.start();
    const s = { db, page, origin, auth: softwareAuthenticator(origin, 'localhost') };
    raiseFence(db, 2, timestamp(T));
    expect(await register(s)).toMatchObject({ status: 200 });
    const last = db.prepare('SELECT body FROM audit_entries ORDER BY seq DESC LIMIT 1').get() as { body: string };
    expect(JSON.parse(last.body)).toMatchObject({ event: 'passkey.registered', term: 2 });
    raiseFence(db, 3, timestamp(T));
    const id = addRequest(db, pendingRequest('req-f', 'Allow x'));
    const { session, data } = await openLink(page.link('approve', id));
    const proof = s.auth.get(Buffer.from(String((data.challenges as Record<string, string>).approve), 'base64url'));
    const r = await post(`${origin}/approve`, session, { decision: 'approve', credentialId: proof.credentialId, authenticatorData: b64u(proof.authenticatorData), clientDataJSON: b64u(proof.clientDataJSON), signature: b64u(proof.signature) }, origin);
    expect(r.status).not.toBe(200);
    expect(decision(db, id)).toBeUndefined();
    await page.close();
  });

  it('approves one request with a passkey proof, records a signed decision, and raises the counter', async () => {
    const s = await setUp();
    await register(s);
    const id = addRequest(s.db, pendingRequest('req-1', 'Allow fetch from <b>a.org</b>\u001b[31m'));
    const { session, data, html } = await openLink(s.page.link('approve', id));
    expect(html).not.toContain('<b>a.org</b>');
    expect(data.requests).toEqual([{ view: 'Allow fetch from <b>a.org</b>', requestHash: expect.any(String) as unknown }]);
    const proof = s.auth.get(Buffer.from(String((data.challenges as Record<string, string>).approve), 'base64url'));
    const r = await post(`${s.origin}/approve`, session, { decision: 'approve', credentialId: proof.credentialId, authenticatorData: b64u(proof.authenticatorData), clientDataJSON: b64u(proof.clientDataJSON), signature: b64u(proof.signature) }, s.origin);
    expect(r).toEqual({ status: 200, body: { ok: true, data: { decided: 'approve' } } });
    const recorded = decision(s.db, id);
    expect(recorded?.decision).toBe('approve');
    expect(recorded !== undefined && verifyDecision(recorded, custody.publicKey('approval.decision'))).toBe(true);
    expect(passkey(s.db, proof.credentialId)?.signCount).toBe(1);
    expect(() => s.page.link('approve', id)).toThrow('no pending request');
    await s.page.close();
  });

  it('decides several requests shown together with one passkey proof over exactly that set', async () => {
    const s = await setUp();
    await register(s);
    const ids = ['grant-1', 'price-1', 'start-1'].map((id) => addRequest(s.db, pendingRequest(id, `Approve ${id}?`)));
    const { session, data, html } = await openLink(s.page.link('approve', ids));
    expect(html).toContain('Approve all');
    expect((data.requests as { view: string }[]).map((r) => r.view)).toEqual(['Approve grant-1?', 'Approve price-1?', 'Approve start-1?']);
    const challenge = Buffer.from(String((data.challenges as Record<string, string>).approve), 'base64url');
    // The challenge is over the set: not any one request's alone.
    expect(challenge.equals(presenceChallenge('grant-1', request(s.db, 'grant-1')?.hash ?? '', 'approve'))).toBe(false);
    expect(challenge.equals(presenceChallengeFor(ids.map((id) => ({ requestId: id, requestHash: request(s.db, id)?.hash ?? '' })), 'approve'))).toBe(true);
    const proof = s.auth.get(challenge);
    const body = { decision: 'approve', credentialId: proof.credentialId, authenticatorData: b64u(proof.authenticatorData), clientDataJSON: b64u(proof.clientDataJSON), signature: b64u(proof.signature) };
    expect((await post(`${s.origin}/approve`, session, body, s.origin)).body).toEqual({ ok: true, data: { decided: 'approve' } });
    for (const id of ids) {
      const recorded = decision(s.db, id);
      expect(recorded?.decision).toBe('approve');
      expect(recorded !== undefined && verifyDecision(recorded, custody.publicKey('approval.decision'))).toBe(true);
    }
    // One proof, one rise of the counter, and the kept proof names the whole set.
    expect(passkey(s.db, proof.credentialId)?.signCount).toBe(1);
    const kept = JSON.parse((s.db.prepare("SELECT assertion FROM approvals WHERE request = 'price-1'").get() as { assertion: string }).assertion) as { requests: { requestId: string }[] };
    expect(kept.requests.map((r) => r.requestId)).toEqual(ids);
    // A set with one request already decided is refused whole: none of the rest is decided.
    const more = ['a-1', 'b-1'].map((id) => addRequest(s.db, pendingRequest(id, `Do ${id}?`)));
    const both = await openLink(s.page.link('approve', more));
    const p2 = s.auth.get(Buffer.from(String((both.data.challenges as Record<string, string>).deny), 'base64url'));
    const one = await openLink(s.page.link('approve', 'b-1'));
    const p3 = s.auth.get(Buffer.from(String((one.data.challenges as Record<string, string>).deny), 'base64url'));
    expect((await post(`${s.origin}/approve`, one.session, { decision: 'deny', credentialId: p3.credentialId, authenticatorData: b64u(p3.authenticatorData), clientDataJSON: b64u(p3.clientDataJSON), signature: b64u(p3.signature) }, s.origin)).body.ok).toBe(true);
    expect((await post(`${s.origin}/approve`, both.session, { decision: 'deny', credentialId: p2.credentialId, authenticatorData: b64u(p2.authenticatorData), clientDataJSON: b64u(p2.clientDataJSON), signature: b64u(p2.signature) }, s.origin)).body.ok).toBe(false);
    expect(decision(s.db, 'a-1')).toBeUndefined();
    // Limits: not too many, none twice, nothing empty.
    expect(() => s.page.link('approve', Array.from({ length: MAX_TOGETHER + 1 }, (_, i) => addRequest(s.db, pendingRequest(`n-${String(i)}`, 'x'))))).toThrow('At most');
    expect(() => s.page.link('approve', ['a-1', 'a-1'])).toThrow('decided once');
    expect(() => s.page.link('approve', [])).toThrow('no pending request');
    expect(() => presenceChallengeFor([], 'approve')).toThrow('at least one');
    expect(() => presenceChallengeFor([{ requestId: 'x', requestHash: 'h' }, { requestId: 'x', requestHash: 'h' }], 'approve')).toThrow('decided once');
    await s.page.close();
  });

  it('checks a decision the machine console carried against the console\'s origin, not its own', async () => {
    const s = await setUp();
    await register(s);
    const ids = ['grant-c', 'start-c'].map((id) => addRequest(s.db, pendingRequest(id, `Approve ${id}?`)));
    const c = s.page.challengeFor(ids, 'approve');
    expect(c.allow).toEqual([s.auth.credentialId.toString('base64url')]);
    // Given what the console showed, the challenge is the same; for anything else it is refused.
    const hashes = ids.map((id) => (s.db.prepare('SELECT request_hash FROM approval_requests WHERE id = ?').get(id) as { request_hash: string }).request_hash);
    expect(s.page.challengeFor(ids, 'approve', hashes).challenge).toBe(c.challenge);
    expect(() => s.page.challengeFor(ids, 'approve', [hashes[0] ?? '', 'ab'.repeat(32)])).toThrow('not what the console showed');
    // The console's page signs: its origin differs from this project's page.
    const consoleOrigin = 'http://localhost:4321';
    const proof = s.auth.get(Buffer.from(c.challenge, 'base64url'), { origin: consoleOrigin });
    const body = { decision: 'approve', credentialId: proof.credentialId, authenticatorData: b64u(proof.authenticatorData), clientDataJSON: b64u(proof.clientDataJSON), signature: b64u(proof.signature) };
    expect(() => s.page.decideFromConsole(ids, body, s.origin)).toThrow();
    expect(s.page.decideFromConsole(ids, body, consoleOrigin)).toBe('approve');
    expect(decision(s.db, 'start-c')?.decision).toBe('approve');
    expect(() => s.page.decideFromConsole(ids, body, 'https://evil.example')).toThrow('on this machine');
    expect(() => s.page.challengeFor(ids, 'approve')).toThrow('no longer pending');
    expect(() => s.page.challengeFor([], 'approve')).toThrow('Decide 1 to');
    await s.page.close();
  });

  it('lets an approval to add a passkey be used for ten minutes only', async () => {
    const s = await setUp();
    await register(s);
    const id = addRequest(s.db, { ...pendingRequest('passkey-add-1', 'Add another passkey?'), subject: { ask: 'passkey add' } });
    const { session, data } = await openLink(s.page.link('approve', id));
    const proof = s.auth.get(Buffer.from(String((data.challenges as Record<string, string>).approve), 'base64url'));
    expect((await post(`${s.origin}/approve`, session, { decision: 'approve', credentialId: proof.credentialId, authenticatorData: b64u(proof.authenticatorData), clientDataJSON: b64u(proof.clientDataJSON), signature: b64u(proof.signature) }, s.origin)).body.ok).toBe(true);
    const at = (minutes: number) => new ApprovalPage({ db: s.db, custody, now: () => timestamp(new Date(Date.parse(T) + minutes * 60_000).toISOString()) });
    expect(at(9).link('register', id)).toContain('/register?t=');
    expect(() => at(11).link('register', id)).toThrow('Adding a passkey needs an approved request');
    await s.page.close();
  });

  it('refuses deciding a request twice through two links, and ends the earlier session when the second opens', async () => {
    const s = await setUp();
    await register(s);
    const id = addRequest(s.db, pendingRequest('req-9', 'Run the migration'));
    const proof = (o: { data: Record<string, unknown> }) => s.auth.get(Buffer.from(String((o.data.challenges as Record<string, string>).deny), 'base64url'));
    const body = (p: ReturnType<typeof proof>) => ({ decision: 'deny', credentialId: p.credentialId, authenticatorData: b64u(p.authenticatorData), clientDataJSON: b64u(p.clientDataJSON), signature: b64u(p.signature) });
    // Two links opened before any decision: the second ends the first's session.
    const stale = await openLink(s.page.link('approve', id));
    const first = await openLink(s.page.link('approve', id));
    expect((await post(`${s.origin}/approve`, stale.session, body(proof(stale)), s.origin)).body.error?.code).toBe('denied.presence_invalid');
    expect((await post(`${s.origin}/approve`, first.session, body(proof(first)), s.origin)).body.ok).toBe(true);
    // Decided, it can be opened again by no link.
    expect(() => s.page.link('approve', id)).toThrow('There is no pending request with that id.');
    const third = addRequest(s.db, pendingRequest('req-10', 'Another'));
    const o = await openLink(s.page.link('approve', third));
    expect((await post(`${s.origin}/approve`, o.session, { decision: 'deny', credentialId: 7 }, s.origin)).body.error?.message).toContain('not registered');
    await s.page.close();
  });

  it('refuses a proof made for the other decision, a reused link, a missing origin, and a used session', async () => {
    const s = await setUp();
    await register(s);
    const id = addRequest(s.db, pendingRequest('req-2', 'Delete the build folder'));
    const link = s.page.link('approve', id);
    const { session, data } = await openLink(link);
    expect((await fetch(link, { redirect: 'manual' })).status).toBe(403);
    const denyProof = s.auth.get(Buffer.from(String((data.challenges as Record<string, string>).deny), 'base64url'));
    const asApprove = { decision: 'approve', credentialId: denyProof.credentialId, authenticatorData: b64u(denyProof.authenticatorData), clientDataJSON: b64u(denyProof.clientDataJSON), signature: b64u(denyProof.signature) };
    expect((await post(`${s.origin}/approve`, session, asApprove, undefined)).body.error?.message).toContain('did not come from the approval page');
    expect((await post(`${s.origin}/approve`, session, asApprove, 'http://localhost:1')).body.error?.message).toContain('did not come from the approval page');
    const wrong = await post(`${s.origin}/approve`, session, asApprove, s.origin);
    expect(wrong.body.error?.code).toBe('denied.presence_invalid');
    expect((await post(`${s.origin}/approve`, session, asApprove, s.origin)).body.error?.message).toContain('No valid session');
    expect(decision(s.db, id)).toBeUndefined();
    await s.page.close();
  });

  it('answers only to localhost on its own port, and only on its own paths and methods', async () => {
    const s = await setUp();
    const port = new URL(s.origin).port;
    const status = (host: string, path = '/approve', method = 'GET') => new Promise<number>((resolve) => {
      const req = httpRequest({ host: '127.0.0.1', port, path, method, headers: { host } }, (res) => {
        res.resume();
        resolve(res.statusCode ?? 0);
      });
      req.end();
    });
    expect(await status('evil.example')).toBe(421);
    expect(await status(`127.0.0.1:${port}`)).toBe(421);
    expect(await status(`localhost:${port}`, '/other')).toBe(404);
    expect(await status(`localhost:${port}`, '/approve', 'PUT')).toBe(405);
    expect(await status(`localhost:${port}`, '/approve')).toBe(403);
    expect(() => s.page.link('approve', 'nothing')).toThrow('no pending request');
    await s.page.close();
  });

  it('refuses a body that is not JSON, a decision that is neither, and an unknown passkey', async () => {
    const s = await setUp();
    await register(s);
    const id = addRequest(s.db, pendingRequest('req-3', 'x'));
    const open1 = await openLink(s.page.link('approve', id));
    const notJson = await fetch(`${s.origin}/approve`, { method: 'POST', headers: { 'content-type': 'text/plain', 'x-aas-session': open1.session, origin: s.origin }, body: 'x' });
    expect(notJson.status).toBe(400);
    const open2 = await openLink(s.page.link('approve', id));
    expect((await post(`${s.origin}/approve`, open2.session, { decision: 'maybe' }, s.origin)).body.error?.code).toBe('usage.invalid_argument');
    const open3 = await openLink(s.page.link('approve', id));
    expect((await post(`${s.origin}/approve`, open3.session, { decision: 'deny', credentialId: 'unknown' }, s.origin)).body.error?.message).toContain('not registered');
    const raw = async (body: string) => {
      const o = await openLink(s.page.link('approve', id));
      const r = await fetch(`${s.origin}/approve`, { method: 'POST', headers: { 'content-type': 'application/json', 'x-aas-session': o.session, origin: s.origin }, body });
      return ((await r.json()) as { error: { message: string } }).error.message;
    };
    expect(await raw('{not json')).toBe('The body is not JSON.');
    expect(await raw('[1,2]')).toBe('The body must be a JSON object.');
    expect(await raw(JSON.stringify({ decision: 'deny', pad: 'x'.repeat(20_000) }))).toBe('The body is too large.');
    const o4 = await openLink(s.page.link('approve', id));
    expect((await post(`${s.origin}/approve`, o4.session, { decision: 'deny', credentialId: s.auth.credentialId.toString('base64url'), authenticatorData: '!!', clientDataJSON: 'a', signature: 'a' }, s.origin)).body.error?.message).toContain('not base64url');
    await s.page.close();
  });
});

describe('the port the page holds', () => {
  const hold = (host: string, port = 0) => new Promise<Server | string>((resolve) => {
    const s = createServer();
    s.once('error', (e: NodeJS.ErrnoException) => {
      resolve(e.code ?? 'error');
    });
    s.listen(port, host, () => {
      resolve(s);
    });
  });
  const portOf = (s: Server) => (s.address() as { port: number }).port;
  const closed = (s: Server) => new Promise<void>((resolve) => s.close(() => {
    resolve();
  }));

  it('is held on both loopback addresses, gives up a port another process holds on ::1, and says when 127.0.0.1 is taken', async () => {
    const db = open(':memory:');
    migrate(db, PROJECT_MIGRATIONS, { now: T });
    const probe = await hold('::1');
    const six = typeof probe !== 'string';
    if (six) await closed(probe);
    // A port another process already holds on ::1 is not used.
    const squatter = six ? await hold('::1') : undefined;
    const page = new ApprovalPage({ db, custody, now: () => timestamp(T) });
    const taken = squatter !== undefined && typeof squatter !== 'string' ? portOf(squatter) : 0;
    const origin = await page.start(taken);
    const port = Number(new URL(origin).port);
    if (six) {
      expect(port).not.toBe(taken);
      // The page answers on ::1 too, so nothing else can take that address for it.
      expect(typeof (await hold('::1', port))).toBe('string');
      // With no other port to try, it says so rather than leave ::1 to the other process.
      await expect(new ApprovalPage({ db, custody, now: () => timestamp(T) }).start(taken, 1)).rejects.toThrow('could not find a port free on both loopback addresses');
      await closed(squatter as Server);
    }
    await page.close();
    // A port held on 127.0.0.1 is refused plainly.
    const v4 = await hold('127.0.0.1') as Server;
    await expect(new ApprovalPage({ db, custody, now: () => timestamp(T) }).start(portOf(v4))).rejects.toThrow('could not listen on 127.0.0.1 (EADDRINUSE)');
    await closed(v4);
  });
});

describe('the web interface\'s sessions (ASVS V7)', () => {
  const view = () => ({ project: 'p', pending: [], groups: [], installs: [], library: { revision: 0, at: null } });
  const consolePage = async () => {
    const db = open(':memory:');
    migrate(db, PROJECT_MIGRATIONS, { now: T });
    const page = new ApprovalPage({ db, custody, now: () => timestamp(T), console: view });
    return { page, origin: await page.start() };
  };
  const get = (url: string, session: string) => fetch(url, { headers: { 'x-aas-session': session } }).then((r) => r.status);

  it('gives each session a fresh 256-bit id, and keeps one session of each kind: a new link ends the earlier', async () => {
    const { page, origin } = await consolePage();
    const first = await openLink(page.link('console'));
    const second = await openLink(page.link('console'));
    for (const c of [first.session, second.session]) expect(c).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(first.session).not.toBe(second.session);
    expect(await get(`${origin}/console`, first.session)).not.toBe(200);
    expect(await get(`${origin}/console`, second.session)).toBe(200);
    // A session of another kind is untouched by a console link.
    expect(page.endSessions()).toBe(1);
    expect(await get(`${origin}/console`, second.session)).not.toBe(200);
    expect(page.endSessions()).toBe(0);
    await page.close();
  });

  it('tells the Sentinel of each refusal, to record it', async () => {
    const db = open(':memory:');
    migrate(db, PROJECT_MIGRATIONS, { now: T });
    const refused: [string, string][] = [];
    const page = new ApprovalPage({ db, custody, now: () => timestamp(T), console: view, onRefusal: (code, path) => refused.push([code, path]) });
    const origin = await page.start();
    const link = page.link('console');
    await openLink(link);
    // The same link again, and a page asked for with no session.
    expect((await fetch(link, { redirect: 'manual' })).status).toBe(403);
    expect(await get(`${origin}/console`, '')).toBe(403);
    expect(refused).toEqual([['denied.presence_invalid', '/console'], ['denied.presence_invalid', '/console']]);
    // A request under another host name is refused (421) and recorded.
    const port = new URL(origin).port;
    await new Promise<void>((resolve) => {
      httpRequest({ host: '127.0.0.1', port, path: '/console', headers: { host: 'rebound.example' } }, (res) => {
        res.resume();
        expect(res.statusCode).toBe(421);
        resolve();
      }).end();
    });
    expect(refused.at(-1)).toEqual(['denied.wrong_host', '/console']);
    // A recorder that fails changes no reply.
    const failing = new ApprovalPage({ db, custody, now: () => timestamp(T), console: view, onRefusal: () => {
      throw new Error('cannot record');
    }, onSession: () => {
      throw new Error('cannot record');
    } });
    const o2 = await failing.start();
    expect(await get(`${o2}/console`, '')).toBe(403);
    // A session still opens, and a wrong host is still refused, when nothing can be recorded.
    expect((await fetch(failing.link('console'), { redirect: 'manual' })).status).toBe(200);
    await new Promise<void>((resolve) => {
      httpRequest({ host: '127.0.0.1', port: new URL(o2).port, path: '/console', headers: { host: 'rebound.example' } }, (res) => {
        res.resume();
        expect(res.statusCode).toBe(421);
        resolve();
      }).end();
    });
    await page.close();
    await failing.close();
  });

  it('refuses a request that frames its body two ways, the start of request smuggling (ASVS V4.2.1)', async () => {
    const { page, origin } = await consolePage();
    const { connect } = await import('node:net');
    const reply = await new Promise<string>((resolve) => {
      const s = connect(Number(new URL(origin).port), '127.0.0.1', () => {
        s.write(`POST /console HTTP/1.1\r\nHost: localhost:${new URL(origin).port}\r\nContent-Length: 4\r\nTransfer-Encoding: chunked\r\n\r\n0\r\n\r\nGET /console HTTP/1.1\r\n\r\n`);
      });
      let text = '';
      s.on('data', (d: Buffer) => (text += d.toString()));
      s.on('close', () => {
        resolve(text);
      });
    });
    expect(reply).toMatch(/^HTTP\/1\.1 400/);
    expect(reply.match(/HTTP\/1\.1/g)).toHaveLength(1);
    await page.close();
  });

  it('tells the browser to forget a one-time session once it has done its one thing (ASVS V14.3.1)', async () => {
    const s = await setUp();
    const { session, data } = await openLink(s.page.link('register'));
    const made = s.auth.create(Buffer.from(String(data.challenge), 'base64url'));
    const r = await fetch(`${s.origin}/register`, { method: 'POST', headers: { 'content-type': 'application/json', 'x-aas-session': session, origin: s.origin }, body: JSON.stringify({ attestationObject: b64u(made.attestationObject), clientDataJSON: b64u(made.clientDataJSON) }) });
    expect(r.status).toBe(200);
    expect(r.headers.get('clear-site-data')).toBe('"storage"');
    await s.page.close();
  });

  it('says what each reply is: text as UTF-8 (ASVS V4.1.1)', async () => {
    const { page, origin } = await consolePage();
    const r = await fetch(`${origin}/nothing`);
    expect([r.status, r.headers.get('content-type')]).toEqual([404, 'text/plain; charset=utf-8']);
    await page.close();
  });

  it('signs out from the page itself only, clearing the session and ending the session', async () => {
    const { page, origin } = await consolePage();
    const { session, html } = await openLink(page.link('console'));
    expect(html).toContain('id="signout"');
    const logout = (o: string | undefined, c: string) => fetch(`${origin}/logout`, { method: 'POST', headers: { 'x-aas-session': c, ...(o === undefined ? {} : { origin: o }) } });
    expect((await logout('http://evil.example', session)).status).not.toBe(200);
    expect(await get(`${origin}/console`, session)).toBe(200);
    const out = await logout(origin, session);
    expect(out.status).toBe(200);
    expect(out.headers.get('clear-site-data')).toBe('"storage"');
    expect(await get(`${origin}/console`, session)).not.toBe(200);
    // Signing out with no session is harmless.
    expect((await logout(origin, '')).status).toBe(200);
    await page.close();
  });

  it('ends a console session after ten idle minutes, and any session at the end of its life', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      const { page, origin } = await consolePage();
      const { session } = await openLink(page.link('console'));
      // Used every nine minutes it lasts, up to its thirty.
      for (let i = 0; i < 3; i += 1) {
        vi.setSystemTime(Date.now() + 9 * 60_000);
        expect(await get(`${origin}/console`, session)).toBe(200);
      }
      vi.setSystemTime(Date.now() + 4 * 60_000);
      expect(await get(`${origin}/console`, session)).not.toBe(200);
      const idle = await openLink(page.link('console'));
      vi.setSystemTime(Date.now() + CONSOLE_IDLE_MS + 1);
      expect(await get(`${origin}/console`, idle.session)).not.toBe(200);
      // A link not used within five minutes works no more (ASVS V6.4.1, V6.5.5).
      const stale = page.link('console');
      vi.setSystemTime(Date.now() + 5 * 60_000 + 1);
      expect((await fetch(stale, { redirect: 'manual' })).status).toBe(403);
      const fresh = page.link('console');
      vi.setSystemTime(Date.now() + 5 * 60_000 - 1000);
      expect((await fetch(fresh, { redirect: 'manual' })).status).toBe(200);
      await page.close();
    } finally {
      vi.useRealTimers();
    }
  });
});
