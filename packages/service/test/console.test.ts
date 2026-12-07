import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { request } from 'node:http';
import { connect } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { generateKeyPair, seedCustody, verify } from '@aas/core';
import { CONSOLE_IDLE_MS, CONSOLE_SESSION_MS, MachineConsole } from '../src/console.js';

const custody = seedCustody(generateKeyPair().privateKey);

// A built console, as packages/console's build lays it out: the page, its files, and things that must never be served.
const work = realpathSync(mkdtempSync(join(tmpdir(), 'aas-console-app-')));
afterAll(() => {
  rmSync(work, { recursive: true, force: true });
});
const app = join(work, 'dist');
mkdirSync(join(app, 'assets'), { recursive: true });
writeFileSync(join(app, 'index.html'), '<!doctype html>\n<html>\n  <head>\n    <title>AAS</title>\n    <script type="module" src="/console/assets/app.js"></script>\n  </head>\n  <body></body>\n</html>\n');
writeFileSync(join(app, 'assets', 'app.js'), 'console.log(1);\n');
writeFileSync(join(app, 'assets', 'font.woff2'), Buffer.from([0x77, 0x4f, 0x46, 0x32, 0x00, 0xff]));
writeFileSync(join(work, 'secret.js'), 'secret');
symlinkSync(join(work, 'secret.js'), join(app, 'assets', 'out.js'));
mkdirSync(join(app, 'assets', 'dir.js'));

/** A GET with full control of its headers (fetch will not send a different Host). */
function get(origin: string, path: string, headers: Record<string, string> = {}, method = 'GET', payload?: string): Promise<{ status: number; headers: Record<string, string | string[] | undefined>; body: string }> {
  const u = new URL(path, origin);
  return new Promise((resolve, reject) => {
    const r = request({ host: '127.0.0.1', port: u.port, path: `${u.pathname}${u.search}`, method, headers: { host: u.host, ...headers } }, (res) => {
      let body = '';
      res.on('data', (c: Buffer) => { body += c.toString(); });
      res.on('end', () => resolve({ status: res.statusCode ?? 0, headers: res.headers, body }));
    });
    r.on('error', reject);
    r.end(payload);
  });
}

describe('the console for the machine', () => {
  it('opens once from a link into a session, serves its page under a nonce and its data, and nothing without the session', async () => {
    let now = 1_000_000;
    const c = new MachineConsole({ custody, data: () => Promise.resolve({ projects: [{ name: 'novel' }] }), app, nowMs: () => now });
    const origin = await c.start();
    try {
      expect(origin).toMatch(/^http:\/\/localhost:\d+$/);
      // The page itself holds nothing; its data needs the session.
      expect((await get(origin, '/console')).status).toBe(200);
      expect((await get(origin, '/data')).status).toBe(403);
      // A refusal for want of a session says so; the page shows that the session ended only then.
      expect(JSON.parse((await get(origin, '/data')).body)).toMatchObject({ ok: false, signedOut: true });
      const link = c.link();
      const opened = await get(origin, new URL(link).pathname + new URL(link).search);
      expect(opened.status).toBe(303);
      const session = String(opened.headers.location).split('#s=')[1] ?? '';
      // Handed to the page in the fragment, never a cookie (browsers send localhost cookies to every port).
      expect(session).toMatch(/^[A-Za-z0-9_-]{43}$/);
      expect(opened.headers['set-cookie']).toBeUndefined();
      // The link worked once.
      expect((await get(origin, new URL(link).pathname + new URL(link).search)).status).toBe(403);
      const page = await get(origin, '/console', { 'x-aas-session': session });
      expect(page.status).toBe(200);
      // The built page, its nonce handed to the one style element a library adds; scripts and styles from itself.
      const nonce = /<meta name="aas-nonce" content="([^"]+)" \/>/.exec(page.body)?.[1] ?? '';
      expect(nonce).toMatch(/^[A-Za-z0-9_-]{16,}$/);
      expect(page.body).toContain('<script type="module" src="/console/assets/app.js">');
      expect(page.headers['content-security-policy']).toBe(`default-src 'none'; script-src 'self'; style-src 'self' 'nonce-${nonce}'; font-src 'self'; img-src 'self'; connect-src 'self'; form-action 'none'; frame-ancestors 'none'; base-uri 'none'`);
      // Its files, by kind; nothing above the build, through a link out of it, of another kind, or that is a folder.
      const js = await get(origin, '/console/assets/app.js');
      expect([js.status, js.headers['content-type'], js.body]).toEqual([200, 'text/javascript; charset=utf-8', 'console.log(1);\n']);
      const font = await get(origin, '/console/assets/font.woff2');
      expect([font.status, font.headers['content-type']]).toEqual([200, 'font/woff2']);
      for (const bad of ['/console/assets/%2e%2e/secret.js', '/console/assets//app.js', '/console/assets/out.js', '/console/index.html', '/console/assets/missing.js', '/console/assets/dir.js', `/console/${'a'.repeat(201)}.js`]) {
        expect((await get(origin, bad)).status, bad).toBe(404);
      }
      expect(page.headers['cache-control']).toBe('no-store');
      expect(JSON.parse((await get(origin, '/data', { 'x-aas-session': session })).body)).toEqual({ ok: true, data: { projects: [{ name: 'novel' }] } });
      expect((await get(origin, '/nothing', { 'x-aas-session': session })).status).toBe(404);
      // Another name pointed at this address is refused, and so is any other method for now.
      expect((await get(origin, '/data', { 'x-aas-session': session, host: 'evil.example:80' })).status).toBe(403);
      expect((JSON.parse((await get(origin, '/data', { 'x-aas-session': session, host: 'evil.example:80' })).body) as { signedOut?: unknown }).signedOut).toBeUndefined();
      expect((await get(origin, '/data', { 'x-aas-session': session }, 'POST')).status).toBe(403);
      // Idle too long, or past its lifetime: signed out.
      now += CONSOLE_IDLE_MS + 1;
      expect((await get(origin, '/data', { 'x-aas-session': session })).status).toBe(403);
      const again = c.link();
      const reopened = String((await get(origin, new URL(again).pathname + new URL(again).search)).headers.location).split('#s=')[1] ?? '';
      for (let i = 0; i < 4; i += 1) { now += CONSOLE_IDLE_MS - 1; await get(origin, '/data', { 'x-aas-session': reopened }); }
      now += CONSOLE_SESSION_MS;
      expect((await get(origin, '/data', { 'x-aas-session': reopened })).status).toBe(403);
      // A link left too long has expired; and the session can be ended.
      const late = c.link();
      now += 5 * 60_000 + 1;
      c.link();
      expect((await get(origin, new URL(late).pathname + new URL(late).search)).status).toBe(403);
      const fresh = c.link();
      const s3 = String((await get(origin, new URL(fresh).pathname + new URL(fresh).search)).headers.location).split('#s=')[1] ?? '';
      expect(c.endSession()).toBe(1);
      expect(c.endSession()).toBe(0);
      expect((await get(origin, '/data', { 'x-aas-session': s3 })).status).toBe(403);
      expect((await get(origin, '/data', { 'x-aas-session': 'x'.repeat(43) })).status).toBe(403);
    } finally {
      await c.close();
    }
  });

  it('answers a failure to gather its data without a stack, and refuses a request with no session at all', async () => {
    const c = new MachineConsole({ custody, data: () => Promise.reject(new Error('a project is busy')), app });
    const origin = await c.start();
    const errors: string[] = [];
    const write = process.stderr.write.bind(process.stderr);
    process.stderr.write = (t: string): boolean => { errors.push(t); return true; };
    try {
      const link = new URL(c.link());
      const session = String((await get(origin, link.pathname + link.search)).headers.location).split('#s=')[1] ?? '';
      expect((await get(origin, '/data')).status).toBe(403);
      const failed = await get(origin, '/data', { 'x-aas-session': session });
      expect(failed.status).toBe(403);
      expect(JSON.parse(failed.body)).toMatchObject({ ok: false, error: { code: 'internal.unexpected' } });
      expect(errors.join('')).toContain('"channel":"console"');
      expect(errors.join('')).not.toContain('at ');
    } finally {
      process.stderr.write = write;
      await c.close();
    }
  });

  it('passes a decision to the project it is for, only from its own page in its session', async () => {
    const calls: unknown[] = [];
    const c = new MachineConsole({ custody, data: () => Promise.resolve(null), app,
      challenge: (project, ids, decision, shown) => { calls.push(['challenge', project, ids, decision, shown]); return { challenge: 'c' }; },
      decide: (project, ids, body, origin) => { calls.push(['decide', project, ids, body.decision, origin]); return { decided: body.decision as string }; },
      act: (project, op, args) => { calls.push([op, project, args]); return { ok: op }; },
      library: (project, op, args, from) => { calls.push(['library', project, op, args, from]); return { ok: op }; },
      diff: (project, attempt, path) => { calls.push(['diff', project, attempt, path]); return { before: 'a', after: 'b' }; } });
    const origin = await c.start();
    try {
      const link = new URL(c.link());
      const session = String((await get(origin, link.pathname + link.search)).headers.location).split('#s=')[1] ?? '';
      const json = { 'content-type': 'application/json' };
      const body = JSON.stringify({ project: 'p1', requestIds: ['grant-1', 'start-1'], decision: 'approve' });
      expect(JSON.parse((await get(origin, '/challenge', { 'x-aas-session': session, origin, ...json }, 'POST', body)).body)).toEqual({ ok: true, data: { challenge: 'c' } });
      expect(JSON.parse((await get(origin, '/decide', { 'x-aas-session': session, origin, ...json }, 'POST', body)).body)).toEqual({ ok: true, data: { decided: 'approve' } });
      // The project is told the console's own origin to check the passkey against.
      expect(calls).toEqual([['challenge', 'p1', ['grant-1', 'start-1'], 'approve', undefined], ['decide', 'p1', ['grant-1', 'start-1'], 'approve', origin]]);
      // With the hashes of what it showed, they go to the project to check.
      calls.length = 0;
      await get(origin, '/challenge', { 'x-aas-session': session, origin, ...json }, 'POST', JSON.stringify({ project: 'p1', requestIds: ['grant-1'], requestHashes: ['h1'], decision: 'approve' }));
      expect(calls).toEqual([['challenge', 'p1', ['grant-1'], 'approve', ['h1']]]);
      // From another page, outside the session, or malformed: refused.
      expect((await get(origin, '/decide', { 'x-aas-session': session, origin: 'http://localhost:1', ...json }, 'POST', body)).status).toBe(403);
      expect((await get(origin, '/decide', { origin, ...json }, 'POST', body)).status).toBe(403);
      expect((await get(origin, '/decide', { 'x-aas-session': session, origin, ...json }, 'POST', JSON.stringify({ project: 'p1', requestIds: [1], decision: 'approve' }))).status).toBe(400);
      expect((await get(origin, '/decide', { 'x-aas-session': session, origin, ...json }, 'POST', JSON.stringify({ project: 'p1', requestIds: ['x'], decision: 'maybe' }))).status).toBe(400);
      // Starting and stopping go to the project too.
      calls.length = 0;
      await get(origin, '/start', { 'x-aas-session': session, origin, ...json }, 'POST', JSON.stringify({ project: 'p1', group: 'Write the docs', hours: 2, budget: '1.00 USD' }));
      await get(origin, '/start', { 'x-aas-session': session, origin, ...json }, 'POST', JSON.stringify({ project: 'p1', group: 'tests' }));
      await get(origin, '/stop', { 'x-aas-session': session, origin, ...json }, 'POST', JSON.stringify({ project: 'p1', group: 'tests-1' }));
      expect(calls).toEqual([['start', 'p1', { group: 'Write the docs', hours: 2, budget: '1.00 USD' }], ['start', 'p1', { group: 'tests' }], ['stop-group', 'p1', { group: 'tests-1' }]]);
      expect((await get(origin, '/stop', { 'x-aas-session': session, origin, ...json }, 'POST', JSON.stringify({ group: 'x' }))).status).toBe(400);
      // A routine request answered with no passkey goes to the project as well, with only the fields it takes; the
      // project decides whether it may be answered so.
      calls.length = 0;
      expect(JSON.parse((await get(origin, '/answer', { 'x-aas-session': session, origin, ...json }, 'POST', JSON.stringify({ project: 'p1', request: 'judge-1', decision: 'approve', channel: 'cli' }))).body)).toEqual({ ok: true, data: { ok: 'answer' } });
      expect(calls).toEqual([['answer', 'p1', { request: 'judge-1', decision: 'approve' }]]);
      for (const bad of [{ request: 'judge-1', decision: 'approve' }, { project: 'p1', decision: 'deny' }, { project: 'p1', request: 'judge-1', decision: 'maybe' }]) {
        expect((await get(origin, '/answer', { 'x-aas-session': session, origin, ...json }, 'POST', JSON.stringify(bad))).status).toBe(400);
      }
      expect((await get(origin, '/answer', { origin, ...json }, 'POST', JSON.stringify({ project: 'p1', request: 'judge-1', decision: 'deny' }))).status).toBe(403);
      expect((await get(origin, '/answer', { 'x-aas-session': session, origin: 'http://localhost:1', ...json }, 'POST', JSON.stringify({ project: 'p1', request: 'judge-1', decision: 'deny' }))).status).toBe(403);
      expect(calls).toHaveLength(1);
      expect(JSON.parse((await get(origin, '/stop', { 'x-aas-session': session, origin, ...json }, 'POST', JSON.stringify({ project: 'p1', group: 5 }))).body)).toEqual({ ok: true, data: { ok: 'stop-group' } });
      // Sharing a library goes to the project, with only the fields it takes, and the console's own origin.
      calls.length = 0;
      await get(origin, '/library', { 'x-aas-session': session, origin, ...json }, 'POST', JSON.stringify({ project: 'p1', op: 'prep' }));
      await get(origin, '/library', { 'x-aas-session': session, origin, ...json }, 'POST', JSON.stringify({ project: 'p1', op: 'publish', version: '1.0.0', credentialId: 'c', authenticatorData: 'a', clientDataJSON: 'j', signature: 's', other: 'dropped', origin: 'http://evil.example' }));
      expect(calls).toEqual([['library', 'p1', 'prep', {}, origin], ['library', 'p1', 'publish', { version: '1.0.0', credentialId: 'c', authenticatorData: 'a', clientDataJSON: 'j', signature: 's' }, origin]]);
      expect((await get(origin, '/library', { 'x-aas-session': session, origin, ...json }, 'POST', JSON.stringify({ project: 'p1', op: 'delete' }))).status).toBe(400);
      expect((await get(origin, '/library', { 'x-aas-session': session, origin, ...json }, 'POST', JSON.stringify({ op: 'prep' }))).status).toBe(400);
      // A file's diff, when it is opened.
      calls.length = 0;
      expect(JSON.parse((await get(origin, '/diff', { 'x-aas-session': session, origin, ...json }, 'POST', JSON.stringify({ project: 'p1', attempt: 'a1', path: 'src/x' }))).body)).toEqual({ ok: true, data: { before: 'a', after: 'b' } });
      expect(calls).toEqual([['diff', 'p1', 'a1', 'src/x']]);
      expect((await get(origin, '/diff', { 'x-aas-session': session, origin, ...json }, 'POST', JSON.stringify({ project: 'p1', attempt: 5, path: 'src/x' }))).status).toBe(400);
      expect((await get(origin, '/elsewhere', { 'x-aas-session': session, origin, ...json }, 'POST', body)).status).toBe(404);
      expect((await get(origin, '/data', { 'x-aas-session': session }, 'PUT')).status).toBe(400);
    } finally {
      await c.close();
    }
  });

  it('proves to the command line that it is the one listening, and refuses a malformed challenge', async () => {
    const c = new MachineConsole({ custody, data: () => Promise.resolve(null), app: join(work, 'not-built') });
    const origin = await c.start();
    try {
      const challenge = 'a'.repeat(43);
      const r = JSON.parse((await get(origin, `/listener?c=${challenge}`)).body) as { data: { signature: never } };
      expect(verify('ui.listener', { challenge, origin }, r.data.signature, custody.publicKey('ui.listener'))).toBe(true);
      expect((await get(origin, '/listener?c=short')).status).toBe(400);
      // A console that was never built says so, rather than serving a blank page.
      expect(JSON.parse((await get(origin, '/console')).body)).toMatchObject({ ok: false, error: { message: 'The console is not built: run pnpm build.' } });
    } finally {
      await c.close();
    }
  });

  it('closes while a page still holds a request open, as a tab left polling would', { timeout: 10_000 }, async () => {
    const c = new MachineConsole({ custody, data: () => Promise.resolve(null), app });
    const origin = await c.start();
    const u = new URL(origin);
    // A request whose headers are still arriving: its connection is in use, so closing must end it, not wait for it.
    const held = connect(Number(u.port), '127.0.0.1');
    const ended = new Promise((r) => { held.on('close', r); });
    held.on('error', () => undefined);
    await new Promise((r) => { held.on('connect', r); });
    held.write(`GET /data HTTP/1.1\r\nHost: ${u.host}\r\n`);
    await new Promise((r) => setTimeout(r, 100));
    await c.close();
    await ended;
  });

  it('sets the machine up through its session alone, handing each step its arguments', async () => {
    const steps: [string, unknown][] = [];
    const c = new MachineConsole({ custody, data: () => Promise.resolve(null), app, setup: (op, args) => { steps.push([op, args]); return Promise.resolve({ did: op }); } });
    const origin = await c.start();
    try {
      const link = c.link();
      const session = String((await get(origin, new URL(link).pathname + new URL(link).search)).headers.location).split('#s=')[1] ?? '';
      const json = { 'content-type': 'application/json' };
      const post = (body: unknown, headers: Record<string, string> = { 'x-aas-session': session, origin }) => get(origin, '/setup', { ...json, ...headers }, 'POST', JSON.stringify(body));
      expect(JSON.parse((await post({ op: 'connect', name: 'claude-code', key: 'sk-ant-k' })).body)).toEqual({ ok: true, data: { did: 'connect' } });
      expect(JSON.parse((await post({ name: 'x' })).body)).toEqual({ ok: true, data: { did: '' } });
      expect(steps).toEqual([['connect', { name: 'claude-code', key: 'sk-ant-k' }], ['', { name: 'x' }]]);
      // Never without the session, or from another page.
      expect((await post({ op: 'detect' }, { origin })).status).toBe(403);
      expect((await post({ op: 'detect' }, { 'x-aas-session': session, origin: 'http://localhost:1' })).status).toBe(403);
      expect(steps).toHaveLength(2);
    } finally {
      await c.close();
    }
  });
});
