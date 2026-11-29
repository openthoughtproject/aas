import { spawn } from 'node:child_process';
import { chmodSync, mkdirSync, mkdtempSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import type { CanonicalPath, ToolManifest } from '@aas/core';
import { NO_AUTHORITY, canonicalPath } from '@aas/core';
import { nodeMeta, nodeTree } from '@aas/sandbox';
import { LocalHands, killGroup, stopGroup } from '../src/index.js';
import { groupDirectory, ownerOnlyDirectory, processStart, reapSandbox } from '../src/hands.js';

const dir = realpathSync(mkdtempSync(join(tmpdir(), 'aas-hands-')));
afterAll(() => {
  rmSync(dir, { recursive: true, force: true });
});
const hands = new LocalHands({ helper: '/none', dir: join(dir, 'own') });

describe('the hands in the Sentinel\'s own process', () => {
  it('says a scan failed when there is no baseline, or the trees went away, and keeps the quarantine apart from the review', async () => {
    expect(await hands.finish('never', true, canonicalPath(dir), join(dir, 'q'))).toEqual({ quarantined: [], unmoved: [], created: false, scanFailed: true, review: undefined });
    // A tree that cannot be read after the attempt (too large, say) fails the scan, and the review on its own.
    const tree = join(dir, 'tree');
    mkdirSync(tree);
    let breakTree = false;
    let breakMeta = false;
    const tricky = new LocalHands({
      helper: '/none', dir: join(dir, 'own2'),
      tree: { kind: (p) => nodeTree.kind(p), list: (p) => {
        if (breakTree) throw new Error('too large');
        return nodeTree.list(p);
      } },
      meta: { list: (p) => nodeMeta.list(p), meta: (p) => {
        if (breakMeta) throw new Error('unreadable');
        return nodeMeta.meta(p);
      } },
    });
    tricky.baseline('broken', [canonicalPath(tree)]);
    breakTree = true;
    expect(await tricky.finish('broken', true, canonicalPath(dir), join(dir, 'q'))).toMatchObject({ scanFailed: true });
    breakTree = false;
    tricky.baseline('unreviewed', [canonicalPath(tree)]);
    breakMeta = true;
    expect(await tricky.finish('unreviewed', true, canonicalPath(dir), join(dir, 'q'))).toMatchObject({ scanFailed: false, review: undefined });
    // A protected entry created while the processes may still be running is reported, not moved.
    const project = join(dir, 'project');
    mkdirSync(join(project, 'src'), { recursive: true });
    const roots: CanonicalPath[] = [canonicalPath(join(project, 'src'))];
    hands.baseline('live', roots);
    mkdirSync(join(project, 'src', '.git'));
    const live = await hands.finish('live', false, canonicalPath(project), join(project, '.aas', 'quarantine', 'live'));
    expect(live).toMatchObject({ quarantined: [], unmoved: [join(project, 'src', '.git')], created: true, scanFailed: false });
  });

  it('stages a tool byte for byte, refuses one changed on disk, and gives each call its own temporary folder', async () => {
    const m: ToolManifest = { lineage: 'fmt', version: 1, spec: { description: 'd', declared: NO_AUTHORITY, source: { language: 'node', entrypoint: 'main.js', files: { 'main.js': '1', 'lib/a.js': '2' } } } };
    const staged = await hands.stageTool(m);
    expect(await hands.stageTool(m)).toBe(staged);
    writeFileSync(join(staged, 'lib', 'a.js'), 'changed');
    await expect(hands.stageTool(m)).rejects.toThrow('differs from what was approved');
    const [a, b] = [await hands.toolTmp(), await hands.toolTmp()];
    expect(a).not.toBe(b);
    expect(await hands.diskBytes([staged])).toBeGreaterThan(0);
    // Files in the human's folders: read whole, or null when absent; written whole.
    await hands.writeFile(join(dir, 'whole.txt'), 'one');
    expect(await hands.readFile(join(dir, 'whole.txt'))).toBe('one');
    expect(await hands.readFile(join(dir, 'absent.txt'))).toBeNull();
    expect(await hands.realpath(dir)).toBe(dir);
    const { dir: agentDir, home } = await hands.agentFolders('p/../../a1', join(dir, 'agent-tmp'));
    expect(agentDir).toBe(join(dir, 'own', 'agents', 'p', 'a1'));
    expect(home).toBe(join(dir, 'agent-tmp', 'home'));
    await hands.writeFiles({ [join(agentDir, 'nested', 'mcp.json')]: '{}' });
    expect(statSync(join(agentDir, 'nested', 'mcp.json')).mode & 0o777).toBe(0o600);
    expect(await hands.realpath(join(dir, 'absent'))).toBeNull();
    await expect(hands.writeFile(join(dir, 'no', 'such', 'folder.txt'), 'x')).rejects.toThrow();
  });

  it('stops a process group, says when one is gone, and knows when a process started', async () => {
    expect(killGroup(undefined)).toBe(false);
    expect(stopGroup(2 ** 22 + 12345)).toBe(false);
    expect(hands.stop(2 ** 22 + 12345)).toBe(false);
    const child = spawn('/bin/sh', ['-c', 'sleep 30'], { detached: true, stdio: 'ignore' });
    const pid = child.pid ?? 0;
    expect(processStart(pid)).not.toBe('');
    expect(hands.stop(pid)).toBe(true);
    expect(await hands.gone(pid)).toBe(true);
    expect(processStart(2 ** 22 + 12345)).toBe('');
    // Each platform's way, whichever machine runs the test: on Linux the helper's keeper is told first, then the group.
    const other = process.platform === 'linux' ? 'darwin' : 'linux';
    const second = spawn('/bin/sh', ['-c', 'sleep 30'], { detached: true, stdio: 'ignore' });
    const pid2 = second.pid ?? 0;
    expect(typeof processStart(pid2, other)).toBe('string');
    expect(killGroup(pid2, other)).toBe(true);
    if (other === 'darwin') expect(await hands.gone(pid2)).toBe(true);
    else killGroup(pid2, 'darwin');
    expect(killGroup(2 ** 22 + 12345, 'linux')).toBe(false);
  });

  it('refuses a symlink where its own folder should be', () => {
    mkdirSync(join(dir, 'real'));
    symlinkSync(join(dir, 'real'), join(dir, 'link'));
    expect(() => ownerOnlyDirectory(join(dir, 'link'))).toThrow('is a symlink');
    expect(() => groupDirectory(join(dir, 'link'), process.getgid?.() ?? 0)).toThrow('is a symlink');
    groupDirectory(join(dir, 'run'), process.getgid?.() ?? 0);
    expect(statSync(join(dir, 'run')).mode & 0o777).toBe(0o750);
  });
});

describe('stopping everything in a macOS sandbox', () => {
  it('asks the helper to reap the sandbox on stop, and calls it gone only once nothing in it is left', async () => {
    // A stand-in helper: as a launcher it waits; asked to reap, it answers what the test wrote.
    const bin = join(dir, 'reaper');
    mkdirSync(bin);
    const helper = join(bin, 'helper');
    writeFileSync(helper, `#!/bin/sh\nif [ "$1" = reap ]; then cat "${join(bin, 'answer')}"; exit "$(cat "${join(bin, 'code')}")"; fi\nexec sleep 30\n`);
    chmodSync(helper, 0o755);
    const answer = (text: string, code = 0) => {
      writeFileSync(join(bin, 'answer'), text);
      writeFileSync(join(bin, 'code'), String(code));
    };
    answer('killed=0\nleft=0\n');
    expect(reapSandbox(helper, '/t')).toBe(0);
    expect(reapSandbox(helper, '/t', true)).toBe(0);
    answer('nothing useful\n');
    expect(reapSandbox(helper, '/t')).toBe(-1);
    answer('left=1\n', 5);
    expect(reapSandbox(helper, '/t')).toBe(-1);
    const tmp = join(dir, 'reaper-tmp');
    mkdirSync(tmp);
    const policy = { projectRoot: canonicalPath(join(dir, 'p')), read: [], write: [], system: [], devices: [], tmp: canonicalPath(tmp), env: {}, limits: { files: 64, cpuSeconds: 5, fileSizeBytes: 1024, processes: 100 }, channels: [] };
    const mac = new LocalHands({ helper: realpathSync(helper), dir: join(dir, 'mac-own'), platform: 'darwin' });
    // Something is left in the sandbox: never called gone.
    answer('left=1\n');
    const one = mac.spawn([], ['ignore', 'ignore', 'ignore'], policy);
    expect(mac.stop(one)).toBe(true);
    expect(await mac.gone(one.pid ?? 0)).toBe(false);
    // Nothing is left: gone.
    answer('killed=1\nleft=0\n');
    expect(await mac.gone(one.pid ?? 0)).toBe(true);
    // Elsewhere, the group alone decides.
    const linux = new LocalHands({ helper: realpathSync(helper), dir: join(dir, 'linux-own'), platform: 'linux' });
    const two = linux.spawn([], ['ignore', 'ignore', 'ignore'], policy);
    expect(linux.stop(two.pid)).toBe(true);
    expect(linux.stop(undefined)).toBe(false);
    expect(await linux.gone(two.pid ?? 0)).toBe(true);
  }, 20_000);
});
