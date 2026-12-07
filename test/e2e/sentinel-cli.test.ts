import { mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { cleanView, generateKeyPair, seedCustody, timestamp } from '@aas/core';
import { currentPlatform } from '@aas/sandbox';
import { Sentinel } from '@aas/sentinel';
import { PROJECT_MIGRATIONS, addRequest, migrate, open } from '@aas/store';
import { run } from '../../packages/cli/src/main.js';
import { defaultStateDir } from '../../packages/cli/src/control.js';
import { NO_MODE_FILE } from '../support/mode.ts';

/** The `aas` commands against a real Sentinel over its real control socket. */

const T = '2026-11-13T09:00:00.000Z';
const dir = realpathSync(mkdtempSync(join(tmpdir(), 'aas-cli-')));
const stateDir = join(dir, 'state');
const db = open(':memory:');
migrate(db, PROJECT_MIGRATIONS, { now: T });
const H = 'a'.repeat(64);
db.prepare("INSERT INTO contracts (id, kind, parent, issued_at, expires_at, terms_hash, body) VALUES ('root', 'root', NULL, ?, NULL, ?, '{}')").run(T, H);
db.prepare("INSERT INTO contracts (id, kind, parent, issued_at, expires_at, terms_hash, body) VALUES ('sup', 'supervision', 'root', ?, '2026-11-13T12:00:00.000Z', ?, '{}')").run(T, H);
const sentinel = new Sentinel({ stateDir, db, custody: seedCustody(generateKeyPair().privateKey), helper: '/nonexistent', platform: currentPlatform(), now: () => timestamp(T) });

beforeAll(async () => {
  await sentinel.listen();
});
afterAll(async () => {
  await sentinel.close();
  rmSync(dir, { recursive: true, force: true });
});

async function aas(...argv: string[]): Promise<{ code: number; out: string; err: string }> {
  const out: string[] = [];
  const err: string[] = [];
  const code = await run([...argv, '--state-dir', stateDir], { stdout: { write: (c: string) => out.push(c) }, stderr: { write: (c: string) => err.push(c) } });
  return { code, out: out.join(''), err: err.join('') };
}

describe('aas against a running Sentinel', () => {
  it('reports status and an empty feed', async () => {
    expect(await aas('status')).toMatchObject({ code: 0, out: `The Sentinel is running (pid ${String(process.pid)}). No attempts are running.\n` });
    expect(await aas('feed')).toMatchObject({ code: 0, out: 'Nothing is waiting for you.\n' });
  });

  it('prints one-time links to register a passkey and to decide a waiting request', async () => {
    const register = await aas('register');
    expect(register.code).toBe(0);
    expect(register.out).toMatch(/^Open this link in your browser \(it works once\):\nhttp:\/\/localhost:\d+\/register\?t=[A-Za-z0-9_-]{43}\n$/);
    addRequest(db, { id: 'req-1', projectId: 'pr', subject: { manifest: 'tool:1' }, view: cleanView('Allow fetch from a.org\nfor the docs task'), requestedBy: { sentinel: true }, requestedAt: timestamp(T), preset: 'supervised' });
    expect((await aas('feed')).out).toBe(`req-1  ${T}\n  Allow fetch from a.org\n  for the docs task\n`);
    const json = JSON.parse((await aas('feed', '--json')).out) as { ok: boolean; data: { pending: { id: string }[] } };
    expect(json).toMatchObject({ ok: true, data: { pending: [{ id: 'req-1' }] } });
    expect((await aas('approve', 'req-1')).out).toMatch(/\/approve\?t=/);
    expect(await aas('approve', 'nothing')).toMatchObject({ code: 2, err: 'aas: Nothing waiting starts with nothing. (usage.invalid_argument)\n' });
  });

  it('revokes a contract and everything under it, and needs a reason', async () => {
    expect(await aas('revoke', 'sup')).toMatchObject({ code: 2, err: 'aas: Say why with --reason. (usage.invalid_argument)\n' });
    expect(await aas('revoke', 'sup', '--reason', 'finished')).toMatchObject({ code: 0, out: 'Revoked: sup. Stopped 0 running attempt(s).\n' });
    expect(await aas('revoke', 'sup', '--reason', 'again')).toMatchObject({ code: 0, out: 'Revoked: nothing new. Stopped 0 running attempt(s).\n' });
    expect((await aas('revoke', 'nothing', '--reason', 'x')).code).toBe(3);
  });

  it('stops everything', async () => {
    expect(await aas('stop')).toMatchObject({ code: 0, out: 'Stopped 0 running attempt(s) on 1 node(s).\n' });
  });

  it('says plainly when no Sentinel is running, and refuses bad usage', async () => {
    const out: string[] = [];
    const code = await run(['status', '--json', '--state-dir', join(dir, 'none')], { stdout: { write: (c: string) => out.push(c) }, stderr: { write: () => undefined } });
    expect(code).toBe(5);
    expect(JSON.parse(out.join('')) as unknown).toMatchObject({ ok: false, error: { code: 'unavailable.sentinel' } });
    expect((await aas('grant', 'extra')).code).toBe(2);
    expect((await aas('revoke', 'sup', '--reason')).code).toBe(2);
    expect((await aas('launch-rockets')).code).toBe(2);
  });
});

describe('the default state directory', () => {
  it('follows AAS_STATE_DIR, then the platform', () => {
    expect(defaultStateDir({ AAS_STATE_DIR: '/x' }, 'linux', NO_MODE_FILE)).toBe('/x');
    expect(defaultStateDir({ AAS_STATE_DIR: '' }, 'darwin', NO_MODE_FILE)).toMatch(/Library\/Application Support\/AAS$/);
    expect(defaultStateDir({ XDG_STATE_HOME: '/s' }, 'linux', NO_MODE_FILE)).toBe('/s/aas');
    expect(defaultStateDir({}, 'linux', NO_MODE_FILE)).toMatch(/\.local\/state\/aas$/);
  });
});

describe('the control client', () => {
  it('times out on a socket that never answers, and maps unknown reason codes to internal', async () => {
    const { createServer } = await import('node:net');
    const { mkdirSync } = await import('node:fs');
    const { ask } = await import('../../packages/cli/src/control.js');
    const quietDir = join(dir, 'quiet');
    mkdirSync(quietDir);
    const replies: string[] = [];
    const sockets = new Set<import('node:net').Socket>();
    const server = createServer((s) => {
      sockets.add(s);
      const reply = replies.shift();
      if (reply !== undefined) s.end(reply);
    });
    await new Promise<void>((resolve) => server.listen(join(quietDir, 'control.sock'), resolve));
    try {
      await expect(ask(quietDir, 'status', {}, 50)).rejects.toThrow('did not answer in time');
      replies.push('{"id":"1","ok":false,"error":{"code":"made.up","message":"no"}}\n');
      await expect(ask(quietDir, 'status')).rejects.toMatchObject({ code: 'internal.unexpected' });
      replies.push('{"id":"1","ok":false}\n');
      await expect(ask(quietDir, 'status')).rejects.toThrow('The Sentinel refused.');
      replies.push('{"id":"1","ok":true}\n');
      await expect(ask(quietDir, 'status')).resolves.toBeNull();
    } finally {
      for (const s of sockets) s.destroy();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });
});
