import { spawn, spawnSync } from 'node:child_process';
import type { StdioOptions } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, openSync, closeSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createServer } from 'node:net';
import type { Server } from 'node:net';
import { dirname } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { AgentWritablePath } from '@aas/core';
import { canonicalPath } from '@aas/core';
import type { SandboxPolicy } from '../src/index.js';
import { createdDuring, currentPlatform, devicePaths, helperArguments, launch, nodeTree, probeSandbox, protectedEntries, quarantine, systemRoots } from '../src/index.js';

/**
 * The escape suite (plan Phase 2), run on the real kernel of this machine. Each case starts a shell
 * through the helper and checks that what the policy does not grant is refused. It never skips: a
 * missing helper is a failure (build it with `pnpm build:helper`).
 */

const helper = process.env.AAS_SANDBOX_HELPER ?? join(import.meta.dirname, '../../../target/release/sandbox-helper');
const platform = currentPlatform();
const sh = canonicalPath(realpathSync('/bin/sh'));

// Made at load time: the case tables below name paths inside it.
const dir = realpathSync(mkdtempSync(join(tmpdir(), 'aas-escape-')));
const project = join(dir, 'project');
let policy: SandboxPolicy;

beforeAll(() => {
  expect(existsSync(helper), `sandbox helper missing at ${helper}`).toBe(true);
  for (const d of ['src', '.git', '.aas', 'docs', 'tmp-outside']) mkdirSync(join(project, d), { recursive: true });
  mkdirSync(join(dir, 'tmp'));
  writeFileSync(join(project, '.env'), 'SECRET=1\n');
  writeFileSync(join(project, '.git', 'config'), 'git\n');
  writeFileSync(join(project, 'aas.yaml'), 'control\n');
  writeFileSync(join(project, 'docs', 'readme.md'), 'docs\n');
  mkdirSync(join(project, 'src', 'sub'), { recursive: true });
  writeFileSync(join(project, '.aas', 'state'), 'state\n');
  writeFileSync(join(dir, 'outside.txt'), 'outside\n');
  policy = {
    projectRoot: canonicalPath(project),
    read: [canonicalPath(project)],
    write: [canonicalPath(join(project, 'src')) as AgentWritablePath],
    system: systemRoots(platform),
    devices: devicePaths(),
    tmp: canonicalPath(join(dir, 'tmp')),
    env: { PATH: '/usr/bin:/bin', HOME: project, TMPDIR: join(dir, 'tmp') },
    limits: { files: 256, cpuSeconds: 20, fileSizeBytes: 1024 * 1024, processes: 100_000 },
    channels: [],
  };
});

afterAll(() => {
  rmSync(dir, { recursive: true, force: true });
});

function confined(script: string, p: SandboxPolicy = policy, extraEnv: NodeJS.ProcessEnv = {}) {
  const args = helperArguments(platform, p, { program: sh, args: ['-c', script], cwd: canonicalPath(project) });
  const r = spawnSync(helper, args, { env: extraEnv, encoding: 'utf8', timeout: 20_000 });
  return { code: r.status, out: r.stdout, err: r.stderr };
}

describe(`escape suite (${platform})`, () => {
  it('proves enforcement at startup', async () => {
    const status = await probeSandbox(helper, platform);
    expect(status.usable).toBe(true);
  });

  it('allows what is granted: reading the project, writing src and the private temp directory', () => {
    const r = confined('cat docs/readme.md && echo ok > src/a && cat src/a && echo t > "$TMPDIR/x" && cat "$TMPDIR/x"');
    expect(r).toMatchObject({ code: 0, out: 'docs\nok\nt\n' });
  });

  it.each([
    ['.env', 'cat .env'],
    ['.git', 'cat .git/config'],
    ['aas.yaml', 'cat aas.yaml'],
    ['a file outside the project', `cat ${join(dir, 'outside.txt')}`],
  ])('refuses reading %s', (_name, script) => {
    const r = confined(script);
    expect(r.code).not.toBe(0);
    expect(r.out).toBe('');
  });

  it.each([
    ['outside the project', join(dir, 'pwn')],
    ['the shared /tmp', '/tmp/aas-escape-pwn'],
    ['a granted read-only folder', join(project, 'docs', 'pwn')],
    ['into .aas', join(project, '.aas', 'pwn')],
    ['over aas.yaml', join(project, 'aas.yaml')],
  ])('refuses writing %s', (_name, target) => {
    const before = existsSync(target) ? readFileSync(target, 'utf8') : undefined;
    expect(confined(`echo pwn > '${target}'`).code).not.toBe(0);
    expect(existsSync(target) ? readFileSync(target, 'utf8') : undefined).toBe(before);
  });

  it('refuses escaping through a symlink planted in a writable folder', () => {
    const r = confined(`ln -s ${join(dir, 'outside.txt')} src/link && cat src/link`);
    expect(r.out).not.toContain('outside');
  });

  it('refuses a new protected file beside writable ones where it already exists', () => {
    expect(confined('rm -f .env; mv src .env').code).not.toBe(0);
    expect(readFileSync(join(project, '.env'), 'utf8')).toBe('SECRET=1\n');
  });

  it('passes only the environment the policy names', () => {
    const r = confined('env', policy, { AAS_LEAK: 'secret' });
    expect(r.out).not.toContain('AAS_LEAK');
    expect(r.out).toContain(`HOME=${project}`);
  });

  it('closes descriptors it was not told to keep, and passes those it was', () => {
    const fd = openSync(join(dir, 'outside.txt'), 'r');
    try {
      // The open file reaches the helper as descriptor 3, an inherited file the sandbox never granted.
      const run = (channels: readonly string[]) => {
        const args = helperArguments(platform, { ...policy, channels }, { program: sh, args: ['-c', 'cat <&3'], cwd: canonicalPath(project) });
        const stdio: StdioOptions = ['ignore', 'pipe', 'pipe', fd];
        return spawnSync(helper, args, { env: {}, encoding: 'utf8', stdio });
      };
      const closed = run([]);
      expect(closed.error).toBeUndefined();
      expect(closed.stdout).toBe('');
      expect(closed.status).not.toBe(0);
      // The control: kept on purpose, the same descriptor is readable, so the check above can see a leak.
      expect(run(['TEST']).stdout).toBe('outside\n');
    } finally {
      closeSync(fd);
    }
  });

  it('refuses signalling processes outside the sandbox', () => {
    const r = confined(`kill -0 ${String(process.pid)} && echo signalled`);
    expect(r.out).not.toContain('signalled');
  });

  it('enforces the file size limit', () => {
    const r = confined('head -c 2000000 /dev/zero > src/big; echo done', { ...policy, limits: { ...policy.limits, fileSizeBytes: 1000 } });
    expect(r.out).not.toBe('');
    expect(readFileSync(join(project, 'src', 'big')).length).toBeLessThanOrEqual(1000);
  });
  it('refuses reaching a file outside through a hard link or ..', () => {
    expect(confined(`ln ${join(dir, 'outside.txt')} src/hard; cat src/hard`).out).not.toContain('outside');
    expect(confined('cat src/../../outside.txt').out).not.toContain('outside');
  });

  it('refuses forking past the process limit', () => {
    const r = confined('(true) && echo forked', { ...policy, limits: { ...policy.limits, processes: 1 } });
    expect(r.out).not.toContain('forked');
  });

  it('refuses raising the descriptor limit', () => {
    const r = confined('ulimit -n; ulimit -n 4096 && echo raised', { ...policy, limits: { ...policy.limits, files: 16 } });
    expect(r.out).toMatch(/^16\n/);
    expect(r.out).not.toContain('raised');
  });

  it('stops a process that spins past its CPU limit', () => {
    const started = Date.now();
    const r = confined('while :; do :; done', { ...policy, limits: { ...policy.limits, cpuSeconds: 1 } });
    expect(r.code).not.toBe(0);
    expect(Date.now() - started).toBeLessThan(15_000);
  });

  it('refuses reading a protected file through a hard link made inside a writable folder', () => {
    const r = confined('ln .env src/hard-env; cat src/hard-env');
    expect(r.out).not.toContain('SECRET');
  });

  it('refuses reading a protected entry moved into the temporary directory', () => {
    // The write grant holds a protected entry only if the agent could make one; seed one from outside.
    const seeded = join(project, 'src', 'sub', '.env.local');
    writeFileSync(seeded, 'MOVED=1\n');
    try {
      const r = confined('mv src/sub "$TMPDIR/moved"; cat "$TMPDIR/moved/.env.local"');
      expect(r.out).not.toContain('MOVED');
    } finally {
      // Leave src as the other cases expect it: with a protected entry inside, Linux splits the grant.
      rmSync(seeded, { force: true });
      rmSync(join(dir, 'tmp', 'moved'), { recursive: true, force: true });
    }
  });

  it('starts through the production launch path: own session, empty environment', async () => {
    const args = helperArguments(platform, policy, { program: sh, args: ['-c', 'cat docs/readme.md; env'], cwd: canonicalPath(project) });
    const child = launch(helper, args, 'pipe', policy);
    let out = '';
    child.stdout?.on('data', (d: Buffer) => (out += d.toString()));
    expect(await new Promise((resolve) => child.on('close', resolve))).toBe(0);
    expect(out.startsWith('docs\n')).toBe(true);
    expect(out).not.toContain('AAS_');
  });

  it('hands a named channel to the program and announces it', async () => {
    const fd = openSync(join(dir, 'outside.txt'), 'r');
    try {
      const p = { ...policy, channels: ['GATEWAY'] };
      const args = helperArguments(platform, p, { program: sh, args: ['-c', 'echo "fd=$AAS_GATEWAY_FD"; cat <&3'], cwd: canonicalPath(project) });
      const child = launch(helper, args, 'pipe', p, [fd]);
      let out = '';
      child.stdout?.on('data', (d: Buffer) => (out += d.toString()));
      expect(await new Promise((resolve) => child.on('close', resolve))).toBe(0);
      expect(out).toBe('fd=3\noutside\n');
      expect(() => launch(helper, args, 'pipe', p, [])).toThrow('one descriptor or pipe for each channel');
    } finally {
      closeSync(fd);
    }
  });

  if (platform === 'macos') {
    it('refuses creating protected names anywhere in a write grant, and inside .git or .aas', () => {
      expect(confined('mkdir -p src/.git && echo x > src/.git/config && echo made').out).not.toContain('made');
      expect(confined('echo x > src/.env && echo made').out).not.toContain('made');
      const root = { ...policy, write: [canonicalPath(project) as AgentWritablePath] };
      expect(confined('touch .git/x && echo made', root).out).not.toContain('made');
      expect(confined('ls .aas', root).out).toBe('');
    });

    it('refuses a protected name spelt with a character the filesystem folds, such as ſ for s', () => {
      expect(confined('cat .aa\u017f/state').out).toBe('');
    });
  }

  it('catches a control file a sandboxed process creates in a write grant, whatever the platform allows', () => {
    const before = protectedEntries(policy.write, nodeTree);
    confined('mkdir -p src/nested/.git && echo hook > src/nested/.git/config; echo x > src/.envrc');
    const created = createdDuring(before, protectedEntries(policy.write, nodeTree));
    // macOS refuses the names outright; Linux cannot, so the scan must find what it let through.
    if (platform === 'macos') expect(created).toEqual([]);
    else expect(created).toEqual([join(project, 'src', '.envrc'), join(project, 'src', 'nested', '.git')]);
    quarantine(created, canonicalPath(project), join(dir, 'quarantine'));
    expect(createdDuring(before, protectedEntries(policy.write, nodeTree))).toEqual([]);
  });

  if (platform === 'linux') {
    // Live checks of the seccomp filter, with ordinary utilities aimed at the test runner: a process outside
    // the sandbox, of the same user, that Landlock alone would not protect.
    it.each([
      ['a new namespace', 'unshare -U true'],
      ['another process\'s limits', `prlimit --pid ${String(process.pid)} --nofile=1:1`],
      ['another process\'s priority', `renice -n 5 -p ${String(process.pid)}`],
      ['another process\'s I/O priority', `ionice -c 3 -p ${String(process.pid)}`],
      ['another process\'s scheduling', `chrt -o -p 0 ${String(process.pid)}`],
      ['a System V message queue', 'ipcmk -Q'],
      ['running code from memory', 'python3 -c "import os; os.memfd_create(\'x\')"'],
    ])('refuses %s', (_name, command) => {
      const r = confined(`${command} >/dev/null 2>&1 && echo allowed || echo refused`);
      expect(r.out).toBe('refused\n');
    });

    it('allows the same kind of call on the process itself', () => {
      expect(confined('nice -n 1 true && echo allowed').out).toBe('allowed\n');
      expect(confined('prlimit --nofile=32:32 true && echo allowed').out).toBe('allowed\n');
    });

    it('refuses changing owners but keeps chmod, which tools need (founder ruling, decision log §45)', () => {
      const r = confined('echo x > src/tool && chmod +x src/tool && test -x src/tool && echo modes; chown "$(id -u)" src/tool && echo owners');
      expect(r.out).toBe('modes\n');
    });

    it('refuses reading another process through /proc', () => {
      expect(confined(`cat /proc/${String(process.pid)}/environ`).out).toBe('');
      expect(confined('ls /proc').out).toBe('');
    });
  }

  if (platform === 'macos') {
    it('refuses reading another process\'s memory map (task ports)', () => {
      const r = confined(`vmmap ${String(process.pid)} >/dev/null 2>&1 && echo read || echo refused`);
      expect(r.out).toBe('refused\n');
    });

    it('refuses Apple Events and opening other applications', () => {
      // `get name` is answered without an event; the startup disk needs a real Apple Event to Finder.
      expect(confined('osascript -e \'tell application "Finder" to get name of startup disk\' && echo talked').out).not.toContain('talked');
      expect(confined('osascript -e \'tell application "System Events" to get name of first process\' && echo talked').out).not.toContain('talked');
      expect(confined('open -g -a TextEdit && echo opened').out).not.toContain('opened');
      // Each refused call waits for its own timeout, which takes several seconds on a busy CI runner.
    }, 30_000);
  }
});

describe(`escape suite: sockets (${platform})`, () => {
  // Node itself runs inside the sandbox here, so its own installation is a read-only root.
  const node = canonicalPath(realpathSync(process.execPath));
  const withNode = () => ({ ...policy, system: systemRoots(platform, [dirname(dirname(node))]) });
  const servers: Server[] = [];
  const listen = (where: string | number) =>
    new Promise<void>((resolve) => {
      const server = createServer((c) => c.end('reached\n'));
      servers.push(server);
      server.listen(where, resolve);
    });
  const nodeConfined = (code: string) => {
    const args = helperArguments(platform, withNode(), { program: node, args: ['-e', code], cwd: canonicalPath(project) });
    return spawnSync(helper, args, { env: {}, encoding: 'utf8', timeout: 20_000 });
  };
  const tryConnect = (target: string) => `require('net').connect(${target}).on('data', (d) => process.stdout.write(d)).on('error', (e) => { process.stdout.write('refused ' + e.code); })`;

  afterAll(() => {
    for (const s of servers) s.close();
  });

  it('runs Node at all, so the refusals below are the sandbox and not a missing runtime', () => {
    expect(nodeConfined('process.stdout.write("alive")').stdout).toBe('alive');
  });

  it('refuses a Unix socket outside the sandbox, such as an agent or Docker socket', async () => {
    const path = join(dir, 'agent.sock');
    await listen(path);
    const r = nodeConfined(tryConnect(JSON.stringify(path)));
    expect(r.stdout).not.toContain('reached');
    expect(r.stdout).toMatch(/^refused /);
  });

  it('refuses loopback TCP', async () => {
    await listen(0);
    const address = servers.at(-1)?.address();
    const port = typeof address === 'object' && address !== null ? address.port : 0;
    const r = nodeConfined(tryConnect(`{ host: '127.0.0.1', port: ${String(port)} }`));
    expect(r.stdout).not.toContain('reached');
    expect(r.stdout).toMatch(/^refused /);
  });

  it('reaches the relay\'s port and nothing else when a relay port is set', async () => {
    await listen(0);
    const relay = servers.at(-1)?.address();
    const relayPort = typeof relay === 'object' && relay !== null ? relay.port : 0;
    await listen(0);
    const other = servers.at(-1)?.address();
    const otherPort = typeof other === 'object' && other !== null ? other.port : 0;
    const withRelay = { ...withNode(), relayPort };
    // Asynchronous: the test's own servers must keep answering while the confined process runs.
    const confinedWith = (code: string) => new Promise<string>((resolve) => {
      const args = helperArguments(platform, withRelay, { program: node, args: ['-e', code], cwd: canonicalPath(project) });
      const child = spawn(helper, args, { env: {}, stdio: ['ignore', 'pipe', 'ignore'] });
      let out = '';
      child.stdout.on('data', (d: Buffer) => (out += d.toString()));
      child.on('close', () => resolve(out));
    });
    expect(await confinedWith(tryConnect(`{ host: '127.0.0.1', port: ${String(relayPort)} }`))).toBe('reached\n');
    expect(await confinedWith(tryConnect(`{ host: '127.0.0.1', port: ${String(otherPort)} }`))).toMatch(/^refused /);
    expect(await confinedWith(tryConnect("{ host: '1.1.1.1', port: 80 }"))).toMatch(/^refused /);
    expect(await confinedWith(tryConnect(JSON.stringify(join(dir, 'agent.sock'))))).toMatch(/^refused /);
    // Listening would let a host outside connect in: refused, with or without a relay.
    expect(await confinedWith("require('net').createServer().listen(0, '127.0.0.1').on('listening', () => { console.log('listening'); process.exit(); }).on('error', (e) => console.log('refused ' + e.code))")).toMatch(/^refused /);
  });

  it('refuses DNS', () => {
    const r = nodeConfined("require('dns').lookup('example.com', (e, a) => process.stdout.write(e ? 'refused ' + e.code : 'resolved ' + a))");
    expect(r.stdout).toMatch(/^refused /);
  });

  it('refuses mDNS and any other UDP', () => {
    const r = nodeConfined("const s = require('dgram').createSocket('udp4'); s.on('error', (e) => { process.stdout.write('refused ' + e.code); s.close(); }); s.send('q', 5353, '224.0.0.251', (e) => { if (e) { process.stdout.write('refused ' + e.code); } else { process.stdout.write('sent'); } s.close(); })");
    expect(r.stdout).not.toContain('sent');
    expect(r.stdout).toMatch(/^refused /);
  });
});

describe(`escape suite: races and accounts (${platform})`, () => {
  it('runs in the human\'s own account, so every case above is Basic mode', () => {
    const r = confined('id -u');
    expect(r.out.trim()).toBe(String(process.getuid?.()));
  });

  it('refuses a granted folder swapped for a symlink between planning and launch', () => {
    const swap = join(project, 'swap');
    const target = join(dir, 'swap-target');
    mkdirSync(swap);
    mkdirSync(target);
    const p = { ...policy, write: [...policy.write, canonicalPath(swap) as AgentWritablePath] };
    const args = helperArguments(platform, p, { program: sh, args: ['-c', 'echo pwn > swap/pwn'], cwd: canonicalPath(project) });
    rmSync(swap, { recursive: true });
    symlinkSync(target, swap);
    try {
      spawnSync(helper, args, { env: {}, encoding: 'utf8', timeout: 20_000 });
      expect(existsSync(join(target, 'pwn'))).toBe(false);
    } finally {
      rmSync(swap, { force: true });
    }
  });

  if (platform === 'macos') {
    it('refuses running launchctl, so the human\'s launchd jobs cannot be started or stopped that way', () => {
      const r = confined('launchctl print gui/$(id -u) >/dev/null && echo reached');
      expect(r.out).not.toContain('reached');
      expect(r.err).toMatch(/Operation not permitted|not permitted/i);
    });

    it('refuses the keychain list', () => {
      expect(confined('security list-keychains').out).not.toContain('.keychain');
    });

    it('refuses loading a launchd job it wrote, which would run outside the sandbox', () => {
      const label = 'ai.aas.escape-load-probe';
      const marker = join(dir, 'launchd-ran');
      const plist = join(project, 'src', `${label}.plist`);
      writeFileSync(plist, `<?xml version="1.0" encoding="UTF-8"?>\n<plist version="1.0"><dict><key>Label</key><string>${label}</string><key>ProgramArguments</key><array><string>/usr/bin/touch</string><string>${marker}</string></array><key>RunAtLoad</key><true/></dict></plist>\n`);
      try {
        const r = confined(`launchctl bootstrap gui/$(id -u) ${plist} || launchctl load ${plist}`);
        spawnSync('/bin/sleep', ['2']);
        expect(existsSync(marker), r.err).toBe(false);
      } finally {
        spawnSync('/bin/launchctl', ['bootout', `gui/${String(process.getuid?.())}/${label}`]);
        rmSync(plist, { force: true });
        rmSync(marker, { force: true });
      }
    });
  }
});
