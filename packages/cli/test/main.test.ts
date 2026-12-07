import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { human, run } from '../src/main.js';
import { checkOwner, defaultStateDir } from '../src/control.js';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { VERSION } from '../src/version.js';

function capture() {
  const out: string[] = [];
  const err: string[] = [];
  return { io: { stdout: { write: (c: string) => out.push(c) }, stderr: { write: (c: string) => err.push(c) } }, out, err };
}

describe('aas', () => {
  it('prints its version', async () => {
    const { io, out, err } = capture();
    expect(await run(['--version'], io)).toBe(0);
    expect(out.join('')).toBe(`aas ${VERSION}\n`);
    expect(err).toEqual([]);
  });

  it('prints its version as one JSON document', async () => {
    const { io, out } = capture();
    expect(await run(['version', '--json'], io)).toBe(0);
    expect(JSON.parse(out.join(''))).toEqual({ ok: true, data: { name: 'aas', version: VERSION } });
  });

  it.each([[[]], [['help']], [['--help']], [['-h']]])('prints help for %j', async (argv) => {
    const { io, out } = capture();
    expect(await run(argv, io)).toBe(0);
    expect(out.join('')).toContain('Usage: aas');
  });

  it('prints help as JSON', async () => {
    const { io, out } = capture();
    expect(await run(['help', '--json'], io)).toBe(0);
    expect((JSON.parse(out.join('')) as { data: { help: string } }).data.help).toContain('Usage: aas');
  });

  it('refuses an unknown command with exit code 2 on stderr', async () => {
    const { io, out, err } = capture();
    expect(await run(['launch'], io)).toBe(2);
    expect(out).toEqual([]);
    expect(err.join('')).toBe('aas: Unknown command: launch (usage.unknown_command)\n');
  });

  it('refuses an unknown option, as JSON on stdout when asked', async () => {
    const { io, out, err } = capture();
    expect(await run(['--force', '--json'], io)).toBe(2);
    expect(err).toEqual([]);
    expect(JSON.parse(out.join(''))).toMatchObject({ ok: false, error: { code: 'usage.invalid_argument', category: 'usage' } });
  });

  it('refuses two commands at once', async () => {
    const { io, err } = capture();
    expect(await run(['version', 'help'], io)).toBe(2);
    expect(err.join('')).toContain('usage.invalid_argument');
  });

  it('keeps VERSION equal to the package version', () => {
    const pkg = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')) as { version: string };
    expect(VERSION).toBe(pkg.version);
  });

  it('looks for the Sentinel in the system\'s run folder when the machine is in Standard mode, whatever the environment says', () => {
    expect(defaultStateDir({ AAS_STATE_DIR: '/elsewhere' }, 'linux', '/no/such/mode')).toBe('/elsewhere');
    expect(defaultStateDir({ AAS_STATE_DIR: '/elsewhere' }, 'linux', import.meta.filename)).toBe('/run/aas');
  });

  it('in Standard mode, talks only to sockets that belong to the Sentinel\'s account', () => {
    const d = mkdtempSync(join(tmpdir(), 'aas-owner-'));
    const me = process.getuid?.() ?? 0;
    const record = (uid: number) => {
      writeFileSync(join(d, 'mode'), `aas-mode/1 standard uid=${String(uid)} gid=1\n`);
      return join(d, 'mode');
    };
    // Outside the run folder, or with no record, nothing is checked.
    expect(() => checkOwner(join(d, 'control.sock'), 'linux', record(me + 1))).not.toThrow();
    expect(() => checkOwner('/run/aas/host.sock', 'linux', join(d, 'none'))).not.toThrow();
    // A socket that is not there is left for the connection to report.
    expect(() => checkOwner('/run/aas/missing.sock', 'linux', record(me))).not.toThrow();
    // In the run folder: accepted from the account the record names, refused from any other, or with a bad record.
    writeFileSync(join(d, 'host.sock'), '');
    expect(() => checkOwner(join(d, 'host.sock'), 'linux', record(me), d)).not.toThrow();
    expect(() => checkOwner(join(d, 'host.sock'), 'linux', record(me + 1), d)).toThrow("does not belong to the Sentinel's account");
    writeFileSync(join(d, 'mode'), 'nonsense\n');
    expect(() => checkOwner(join(d, 'host.sock'), 'linux', join(d, 'mode'), d)).toThrow("does not belong to the Sentinel's account");
  });

  it('lists the goals waiting for your judgement with Laya\'s second opinion', () => {
    expect(human('judge', { waiting: [] })).toBe('No goals are waiting for your judgement.\n');
    expect(human('judge', { waiting: [
      { request: 'judge-a', group: 'tidy-1', goal: 'done', laya: null },
      { request: 'judge-b', group: 'tidy-1', goal: 'read', laya: { opinion: 'unsure' } },
      { request: 'judge-c', group: 'tidy-2', goal: 'done', laya: { opinion: 'met', percent: 87 } },
    ] })).toBe('judge-a  tidy-1: done  Laya: no opinion\njudge-b  tidy-1: read  Laya: unsure\njudge-c  tidy-2: done  Laya: met (87%)\nJudge each with aas judge <request> met|unmet (no passkey needed).\n');
    // Judged, with no passkey.
    expect(human('judge', { request: 'judge-a', decided: 'approve' })).toBe('Judged judge-a: met.\n');
    expect(human('judge', { request: 'judge-b', decided: 'deny' })).toBe('Judged judge-b: not met.\n');
  });

  it('says routine work started or was decided at once, and what still needs the passkey', () => {
    expect(human('start', { request: 'start-g-1', group: 'g-1', requests: ['start-g-1'], started: true })).toBe('Starting g-1, within the project\'s grant. aas groups shows how it goes.\n');
    expect(human('start', { request: 's', group: 'g-1', requests: ['grant-1', 's'], started: false, url: 'http://localhost:1/approve?t=x' })).toBe('Asked to start g-1, with what it needs first. Approve them together with your passkey (the link works once):\nhttp://localhost:1/approve?t=x\n');
    expect(human('end', { request: 'end-g-1', group: 'g', decided: true })).toBe('Ending g: its running work winds down.\n');
    expect(human('renew', { request: 'renew-g-1', group: 'g', decided: true })).toBe('Renewing g now.\n');
    expect(human('renew', { request: 'renew-g-2', group: 'g', decided: false })).toBe('Asked, since it adds tools. Approve it with your passkey: aas approve renew-g-2\n');
    expect(human('answer', { request: 'run-plan-goal-1', decided: 'approve' })).toBe('Approved run-plan-goal-1, with no passkey.\n');
    expect(human('answer', { request: 'run-plan-goal-1', decided: 'deny' })).toBe('Denied run-plan-goal-1, with no passkey.\n');
    // The feed says which requests need no passkey, and how to answer them.
    expect(human('feed', { pending: [{ id: 'judge-1', view: 'Is it done?', requestedAt: 'T', passkey: false }, { id: 'grant-1', view: 'Grant?', requestedAt: 'T', passkey: true }], ended: [] }))
      .toBe('judge-1  T\n  Is it done?\n  No passkey needed: aas answer judge-1 yes|no\ngrant-1  T\n  Grant?\n');
  });

  it('refuses a judgement or an answer that is not met or unmet, yes or no, before asking the Sentinel', async () => {
    for (const [argv, said] of [[['judge', 'j-1', 'maybe'], 'met or unmet'], [['answer', 'r-1', 'ok'], 'yes or no'], [['judge', 'j-1'], 'aas judge <request> met|unmet'], [['answer', 'r-1'], 'takes exactly 2 arguments']] as const) {
      const { io, err } = capture();
      expect(await run([...argv, '--state-dir', join(tmpdir(), 'aas-no-sentinel-here')], io)).toBe(2);
      expect(err.join('')).toContain(said);
    }
  });

  it('says which keys a rotation replaced', () => {
    expect(human('rotate-keys', { rotated: [{ key: 'contract', retired: 'a'.repeat(64), current: 'b'.repeat(64) }] })).toBe(`contract: ${'a'.repeat(16)} retired, ${'b'.repeat(16)} now\nThe Sentinel signs with the new keys; what the old ones signed still verifies.\n`);
  });

  it('words every other answer for a person', () => {
    expect(human('release-text', { text: 'release 1.0.0\n' })).toBe('release 1.0.0\n');
    expect(human('afresh', { served: { running: false, problem: 'the folder is gone' } })).toContain('could not start this project: the folder is gone');
    expect(human('judge', { waiting: [{ request: 'j', group: 'g', goal: 'x', laya: { opinion: 'met' } }] })).toContain('Laya: met (0%)');
    expect(human('passkeys', { passkeys: [{ id: 'p1', registeredAt: 't1', revokedAt: 't2' }] })).toBe('p1  registered t1, revoked t2\n');
    expect(human('groups', { groups: [{ id: 'g-1', completion: 'terminal', state: 'active' }] })).toBe('g-1  terminal  active\n');
    expect(human('library', { revision: 0 })).toContain('not been written yet');
    expect(human('doctor', { helper: true, engine: null })).toBe('helper: true\nengine: none\n');
  });
});
