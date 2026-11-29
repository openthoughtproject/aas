import { chmodSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { standardPaths } from '@aas/core';
import { detectIsolation, modeGroup, runSentinel, startHost } from '../src/index.js';

// Under the home folder, not /tmp: the record's folders must not be writable by others, and /tmp is.
const dir = realpathSync(mkdtempSync(join(homedir(), '.aas-mode-test-')));
afterAll(() => {
  rmSync(dir, { recursive: true, force: true });
});
const me = process.getuid?.() ?? 0;
// In tests the record and its folders are this account's; in use they must be root's. Every folder above the home
// folder belongs to root already.
const owners = [0, me];
let made = 0;
const record = (text: string, mode = 0o644) => {
  made += 1;
  const folder = join(dir, String(made));
  mkdirSync(folder, { mode: 0o755 });
  chmodSync(folder, 0o755);
  writeFileSync(join(folder, 'mode'), text, { mode });
  chmodSync(join(folder, 'mode'), mode);
  return join(folder, 'mode');
};

describe('the Standard-mode record', () => {
  it('means Standard only when it holds up, and Basic when there is none', () => {
    expect(detectIsolation({ path: join(dir, 'none', 'mode'), uid: me })).toBe('basic');
    expect(detectIsolation({ path: record(`aas-mode/1 standard uid=${String(me)} gid=20\n`), uid: me, owners })).toBe('standard');
  });

  it('stops the Sentinel when it is there but does not hold up, so a faked or tampered mode fails closed', () => {
    const good = `aas-mode/1 standard uid=${String(me)} gid=20\n`;
    // Made in the human's account, as anything an agent could make would be: not root's, so refused.
    expect(() => detectIsolation({ path: record(good), uid: me })).toThrow('is not owned by root alone');
    expect(() => detectIsolation({ path: record(good, 0o664), uid: me, owners })).toThrow('is not owned by root alone');
    expect(() => detectIsolation({ path: record('aas-mode/1 standard uid=x gid=20\n'), uid: me, owners })).toThrow('is not a record AAS wrote');
    expect(() => detectIsolation({ path: record(`aas-mode/1 standard uid=${String(me + 1)} gid=20\n`), uid: me, owners })).toThrow(`runs in its own account (uid ${String(me + 1)}), not this one (uid ${String(me)})`);
    const loose = record(good);
    chmodSync(join(loose, '..'), 0o777);
    expect(() => detectIsolation({ path: loose, uid: me, owners })).toThrow('that others can change');
    const target = record(good);
    symlinkSync(target, join(dir, 'linked'));
    expect(() => detectIsolation({ path: join(dir, 'linked'), uid: me, owners })).toThrow('is not a plain file');
    writeFileSync(join(dir, 'file'), '');
    expect(() => detectIsolation({ path: join(dir, 'file', 'mode'), uid: me })).toThrow('ENOTDIR');
  });

  it('keeps the machine Sentinel from starting on a record that does not hold up', async () => {
    const state = realpathSync(mkdtempSync('/tmp/aas-mode-host-'));
    try {
      await expect(startHost({ stateDir: join(state, 's'), keyDir: join(state, 'k'), helper: '/none', requiresAas: '0.1.0', modeFile: record(`aas-mode/1 standard uid=${String(me)} gid=20\n`) })).rejects.toThrow('is not owned by root alone');
    } finally {
      rmSync(state, { recursive: true, force: true });
    }
  });

  it('reads the group a record names, and sends aas-sentinel to the system\'s places when there is one', async () => {
    expect(standardPaths('linux')).toEqual({ mode: '/etc/aas/mode', state: '/var/lib/aas', run: '/run/aas', models: '/var/lib/aas/models' });
    expect(standardPaths('darwin').run).toBe('/Library/Application Support/AAS/run');
    const path = record(`aas-mode/1 standard uid=${String(me)} gid=4321\n`);
    expect(modeGroup(path)).toBe(4321);
    expect(modeGroup(record('nonsense\n'))).toBeUndefined();
    expect(modeGroup(join(dir, 'none'))).toBeUndefined();
    // Made by this account, the record is refused before anything starts, even though it is well formed.
    await expect(runSentinel([], {}, { execPath: '/x/node', platform: 'linux', modeFile: path })).rejects.toThrow('is not owned by root alone');
  });
});
