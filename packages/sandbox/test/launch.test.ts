import { spawnSync } from 'node:child_process';
import { chmodSync, copyFileSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { canonicalPath } from '@aas/core';
import type { ProbeReport, SandboxPolicy, TreeReader } from '../src/index.js';
import { checkHelper, currentPlatform, devicePaths, homeFolders, launch, linuxRules, nodeTree, probeSandbox, realPaths, systemRoots } from '../src/index.js';

const helper = process.env.AAS_SANDBOX_HELPER ?? join(import.meta.dirname, '../../../target/release/sandbox-helper');
const dir = realpathSync(mkdtempSync(join(tmpdir(), 'aas-launch-')));
afterAll(() => {
  rmSync(dir, { recursive: true, force: true });
});

describe('the real filesystem', () => {
  it('reports kinds without following symlinks', () => {
    mkdirSync(join(dir, 'd'));
    writeFileSync(join(dir, 'f'), '');
    symlinkSync(join(dir, 'f'), join(dir, 'l'));
    spawnSync('/usr/bin/mkfifo', [join(dir, 'fifo')]);
    const p = (n: string) => canonicalPath(join(dir, n));
    expect([nodeTree.kind(p('d')), nodeTree.kind(p('f')), nodeTree.kind(p('l')), nodeTree.kind(p('fifo')), nodeTree.kind(p('none'))]).toEqual(['dir', 'file', 'symlink', 'other', 'missing']);
    expect(nodeTree.list(canonicalPath(dir)).map((e) => `${e.name}:${e.kind}`).sort()).toEqual(['d:dir', 'f:file', 'fifo:other', 'l:symlink']);
  });

  it('resolves real paths, drops missing ones and duplicates', () => {
    expect(realPaths([join(dir, 'l'), join(dir, 'f'), join(dir, 'none')])).toEqual([join(dir, 'f')]);
    expect(systemRoots('linux', [join(dir, 'd')])).toContain(join(dir, 'd'));
    expect(devicePaths()).toContain('/dev/null');
  });

  it('lists every account\'s home folder, not only this process\'s (which a service account lacks)', () => {
    mkdirSync(join(dir, 'Users', 'ada'), { recursive: true });
    mkdirSync(join(dir, 'Users', 'Shared'));
    mkdirSync(join(dir, 'Users', '.hidden'));
    expect(homeFolders([join(dir, 'Users'), join(dir, 'no-such')], '/nonexistent')).toEqual([join(dir, 'Users', 'ada')]);
    expect(homeFolders()).toContain(realpathSync(homedir()));
  });

  it('refuses a project root of / (the temporary directory would be inside it)', () => {
    const fs: TreeReader = { kind: (path) => (path === '/' ? 'dir' : 'other'), list: () => [{ name: 'x', kind: 'other' }, { name: '.env', kind: 'file' }] };
    const policy = { projectRoot: canonicalPath('/'), read: [canonicalPath('/')], write: [], system: [], devices: [], tmp: canonicalPath('/t'), env: {}, limits: { files: 1, cpuSeconds: 1, fileSizeBytes: 1, processes: 1 }, channels: [] } as SandboxPolicy;
    // The policy check refuses a temporary directory inside the project, so read the rules directly.
    expect(() => linuxRules(policy, fs)).toThrow('outside the project');
  });
});

describe('platform and launch', () => {
  it('names this platform and refuses others', () => {
    expect(['linux', 'macos']).toContain(currentPlatform());
    const real = process.platform;
    try {
      Object.defineProperty(process, 'platform', { value: 'win32' });
      expect(() => currentPlatform()).toThrow('Linux and macOS only');
      Object.defineProperty(process, 'platform', { value: 'linux' });
      expect(currentPlatform()).toBe('linux');
      Object.defineProperty(process, 'platform', { value: 'darwin' });
      expect(currentPlatform()).toBe('macos');
    } finally {
      Object.defineProperty(process, 'platform', { value: real });
    }
  });

  it('starts the helper in its own session with an empty environment', async () => {
    const child = launch(helper, ['--version']);
    let out = '';
    child.stdout?.on('data', (d: Buffer) => (out += d.toString()));
    const code = await new Promise((resolve) => child.on('close', resolve));
    expect(code).toBe(0);
    expect(out).toMatch(/^sandbox-helper /);
  });
});

describe('the helper itself', () => {
  it('is trusted only as its own real path, owned here, writable by no one else, outside the grants', () => {
    expect(() => checkHelper(helper)).not.toThrow();
    // A root-owned system binary is trusted as well (here as a stand-in; it is never the helper).
    expect(() => checkHelper(realpathSync('/bin/sh'))).not.toThrow();
    symlinkSync(helper, join(dir, 'helper-link'));
    expect(() => checkHelper(join(dir, 'helper-link'))).toThrow('its own real, absolute path');
    expect(() => checkHelper(join(dir, 'none'))).toThrow('does not exist');
    expect(() => checkHelper(dir)).toThrow('not a file');
    const copy = join(dir, 'helper-copy');
    copyFileSync(helper, copy);
    chmodSync(copy, 0o775);
    expect(() => checkHelper(copy)).toThrow('others can write to it');
    chmodSync(copy, 0o755);
    const policy = { projectRoot: canonicalPath(dir), read: [], write: [], system: [], devices: [], tmp: canonicalPath('/nonexistent-tmp'), env: {}, limits: { files: 1, cpuSeconds: 1, fileSizeBytes: 1, processes: 1 }, channels: [] } as SandboxPolicy;
    expect(() => checkHelper(copy, policy)).toThrow('inside what the sandbox can reach');
    expect(() => launch(copy, ['--version'], 'pipe', policy)).toThrow('inside what the sandbox can reach');
  });

  it('makes the probe report a helper it cannot trust as unavailable', async () => {
    const status = await probeSandbox(join(dir, 'helper-link'), currentPlatform());
    expect(status.usable).toBe(false);
  });
});

describe('probe refusals', () => {
  const report = (r: Partial<ProbeReport>) =>
    `platform=${r.platform ?? 'linux'}\nlandlock_abi=${String(r.landlockAbi ?? 'none')}\nlandlock_min_abi=6\nseccomp=${String(r.seccomp ?? true)}\nseatbelt=${String(r.seatbelt ?? false)}\nusable=${String(r.usable ?? false)}\n`;
  const fake = (...answers: { code: number; stdout: string }[]) => () => Promise.resolve(answers.shift() ?? { code: 0, stdout: '' });

  it.each([
    ['no report', fake({ code: 0, stdout: 'nonsense' }), 'linux', 'did not report'],
    ['the wrong platform', fake({ code: 0, stdout: report({ platform: 'macos', usable: true }) }), 'linux', 'built for macos, not linux'],
    ['an old kernel', fake({ code: 5, stdout: report({ landlockAbi: 4 }) }), 'linux', 'ABI 6 or later and seccomp filters; this kernel offers ABI 4.'],
    ['no Landlock and no seccomp', fake({ code: 5, stdout: report({ seccomp: false }) }), 'linux', 'offers ABI none and no seccomp filters.'],
    ['a usable report with a failing exit', fake({ code: 5, stdout: report({ landlockAbi: 10, usable: true }) }), 'linux', 'this kernel offers ABI 10.'],
    ['no sandbox-exec', fake({ code: 5, stdout: report({ platform: 'macos' }) }), 'macos', 'needs /usr/bin/sandbox-exec'],
    ['a granted read refused', fake({ code: 0, stdout: report({ landlockAbi: 10, usable: true }) }, { code: 1, stdout: '' }), 'linux', 'could not read a file it was granted'],
    ['an ungranted read allowed', fake({ code: 0, stdout: report({ landlockAbi: 10, usable: true }) }, { code: 0, stdout: 'granted\n' }, { code: 0, stdout: 'outside\n' }), 'linux', 'not enforcing'],
  ] as const)('reports unavailable on %s', async (_name, exec, platform, reason) => {
    const status = await probeSandbox(helper, platform, exec);
    expect(status.usable).toBe(false);
    if (!status.usable) expect(status.reason).toContain(reason);
  });

  it('reports a helper that cannot run as unavailable', async () => {
    expect((await probeSandbox(join(dir, 'no-helper'), 'linux')).usable).toBe(false);
  });
});

describe('measuring disk use', () => {
  it('counts bytes beneath paths without following symlinks, and ignores missing ones', async () => {
    const { diskBytes } = await import('../src/index.js');
    const root = join(dir, 'disk');
    mkdirSync(join(root, 'sub'), { recursive: true });
    writeFileSync(join(root, 'a'), 'x'.repeat(1000));
    writeFileSync(join(root, 'sub', 'b'), 'y'.repeat(500));
    symlinkSync('/usr', join(root, 'link'));
    const total = diskBytes([root, join(dir, 'missing')]);
    expect(total).toBeGreaterThanOrEqual(1500);
    expect(total).toBeLessThan(1500 + 64 * 1024);
    expect(() => diskBytes([root], 2)).toThrow('too large to measure');
    mkdirSync(join(root, 'locked'));
    chmodSync(join(root, 'locked'), 0o000);
    expect(diskBytes([root])).toBeGreaterThanOrEqual(1500);
    chmodSync(join(root, 'locked'), 0o700);
  });
});
