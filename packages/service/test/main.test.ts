import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterAll, afterEach, describe, expect, it, vi } from 'vitest';
import { fileURLToPath } from 'node:url';
import type { MachineService, Proc } from '../src/index.js';
import { NODE_STOP_MS, announce, reportToService, runProgram, runService, runSentinel, startHost } from '../src/index.js';
import { serveEngine } from '@aas/decisions';
import { standardPaths } from '@aas/core';
import { ask } from '../../../test/support/e2e.js';
import { NO_MODE_FILE } from '../../../test/support/mode.js';

// /tmp, not the platform's deep temporary folder: socket paths have a small limit.
const dir = realpathSync(mkdtempSync('/tmp/aas-svc-main-'));
afterAll(() => {
  rmSync(dir, { recursive: true, force: true });
});
const helper = process.env.AAS_SANDBOX_HELPER ?? join(import.meta.dirname, '../../../target/release/sandbox-helper');
// The program itself (bin.ts) reads this machine's Standard-mode record, and is rightly refused where AAS is installed
// in Standard mode; those tests run where it is not (the Linux machine the checks use, a machine without AAS).
const installedInStandard = existsSync(standardPaths(process.platform).mode);

describe('aas-sentinel\'s arguments', () => {
  afterEach(() => {
    vi.restoreAllMocks();
    process.exitCode = undefined;
  });

  it('takes the state, keys, helper and Laya from its options, or from the environment', async () => {
    const host = await runSentinel(['--state-dir', join(dir, 's'), '--key-dir', join(dir, 'k'), '--helper', helper, '--laya-dir', join(dir, 'none')], {}, { execPath: '/x/node', platform: 'linux', modeFile: NO_MODE_FILE });
    expect(host.control).toBe(join(dir, 's', 'host.sock'));
    expect(host.engineProblem).toBeDefined();
    await host.close();
    const env = await runSentinel([], { AAS_STATE_DIR: join(dir, 's2'), AAS_SANDBOX_HELPER: helper, AAS_LAYA_DIR: join(dir, 'none') }, { execPath: '/x/node', platform: 'darwin', modeFile: NO_MODE_FILE });
    expect(env.control).toBe(join(dir, 's2', 'host.sock'));
    await env.close();
    mkdirSync(join(dir, 'data', 'aas', 'models', 'round1'), { recursive: true });
    writeFileSync(join(dir, 'data', 'aas', 'models', 'round1', 'laya.onnx'), 'not a model');
    const xdg = await runSentinel([], { XDG_STATE_HOME: join(dir, 'xdg'), XDG_DATA_HOME: join(dir, 'data') }, { execPath: helper.replace(/sandbox-helper$/, 'node'), platform: 'linux', modeFile: NO_MODE_FILE });
    expect(xdg.control).toBe(join(dir, 'xdg', 'aas', 'host.sock'));
    // The machine-wide bundle was found, and refused: it is not round 1.
    expect(xdg.engine).toBeUndefined();
    expect(xdg.engineProblem).toBeDefined();
    await xdg.close();
  });

  it.skipIf(installedInStandard)('serves until it is told to stop, saying when Laya is not available', async () => {
    const argv = process.argv;
    process.argv = ['node', 'aas-sentinel', '--state-dir', join(dir, 's4'), '--helper', helper, '--laya-dir', join(dir, 'none'), '--nodes', '1'];
    const handlers: Record<string, () => void> = {};
    vi.spyOn(process, 'on').mockImplementation(((event: string, f: () => void) => {
      handlers[event] = f;
      return process;
    }) as never);
    const stderr = vi.spyOn(process.stderr, 'write').mockReturnValue(true);
    try {
      // A second copy of the module (the query keeps it apart from the first import).
      const served = '../src/bin.js?serve';
      await import(/* @vite-ignore */ served);
    } finally {
      process.argv = argv;
    }
    expect(stderr).toHaveBeenCalledWith(expect.stringMatching(new RegExp(`^aas-sentinel: serving 0 project\\(s\\) on ${join(dir, 's4', 'host.sock')}, in Basic mode\\n.*\\naas-sentinel: Laya is not available \\(.+\\); every second opinion goes to you\\.\\n$`)));
    handlers.SIGTERM?.();
    for (let i = 0; i < 40 && process.exitCode !== 0; i += 1) await new Promise((r) => setTimeout(r, 25));
    expect(process.exitCode).toBe(0);
  });

  it('says what it serves, and when Laya is not available', () => {
    expect(announce({ control: '/s/host.sock', services: new Map(), engineProblem: undefined, isolation: 'standard' })).toBe('aas-sentinel: serving 0 project(s) on /s/host.sock, in Standard mode\n');
    expect(announce({ control: '/s/host.sock', services: new Map(), engineProblem: 'no such file', isolation: 'basic' })).toBe([
      'aas-sentinel: serving 0 project(s) on /s/host.sock, in Basic mode',
      'aas-sentinel: Basic mode: the Sentinel runs in your account, so the sandbox is the only wall, and autonomous work is refused.',
      'aas-sentinel: Laya is not available (no such file); every second opinion goes to you.',
      '',
    ].join('\n'));
  });

  it('runs the service with its nodes where the machine fits several, or one node when told it is one', { timeout: 60_000 }, async () => {
    const program = fileURLToPath(new URL('../../../test/support/sentinel-bin.mjs', import.meta.url)); // its nodes run it too
    const where = { execPath: process.execPath, platform: process.platform, program, cores: 8, modeFile: NO_MODE_FILE };
    const s = join(dir, 's5');
    const svc = await runService(['--state-dir', s, '--key-dir', join(dir, 'k5'), '--helper', helper, '--laya-dir', join(dir, 'none')], { AAS_NODES: '2' }, where);
    expect(svc).toMatchObject({ nodes: 2, isolation: 'basic', control: join(s, 'host.sock') });
    expect(svc.engineProblem).toBeDefined();
    expect(announce(svc as MachineService)).toMatch(/^aas-sentinel: 2 nodes serving every project on .*host\.sock, in Basic mode\n/);
    expect(await ask(join(s, 'host.sock'), { id: '1', op: 'projects' })).toMatchObject({ ok: true, data: { engine: null, projects: [] } });
    await svc.close();
    expect(announce({ control: '/r/host.sock', nodes: 3, engineProblem: undefined, isolation: 'standard' })).toBe('aas-sentinel: 3 nodes serving every project on /r/host.sock, in Standard mode\n');
    // One of the service's nodes: it asks the service's Laya process, or says why there is none.
    const laya = await serveEngine({ build: 'laya-y', calibration: 'c', noul: () => Promise.resolve({ ok: false, why: 'unavailable' }), close: () => Promise.resolve() }, join(dir, 'laya.sock'));
    const node = await runService(['--node', '--state-dir', join(dir, 's6'), '--helper', helper, '--engine-socket', join(dir, 'laya.sock')], {}, where);
    expect('node' in node && node.engine?.build).toBe('laya-y');
    await node.close();
    await laya.close();
    const told = await runService(['--node', '--state-dir', join(dir, 's6'), '--helper', helper, '--engine-problem', 'no bundle'], {}, where);
    expect(told.engineProblem).toBe('no bundle');
    await told.close();
  });

  it('as a program: a node reports to the service and stops when the service is gone; the service announces itself', { timeout: 60_000 }, async () => {
    const program = fileURLToPath(new URL('../../../test/support/sentinel-bin.mjs', import.meta.url)); // its nodes run it too
    const fake = () => {
      const handlers: Record<string, (e?: unknown) => void> = {};
      const sent: object[] = [];
      const written: string[] = [];
      let disconnected = 0;
      const exits: number[] = [];
      const proc: Proc & { readonly disconnects: () => number; readonly exits: number[] } = {
        exit: (code) => exits.push(code), exits,
        env: { AAS_SANDBOX_HELPER: helper }, execPath: process.execPath, platform: process.platform,
        send: (m) => sent.push(m) > 0, connected: true,
        disconnect: () => {
          disconnected += 1;
        },
        disconnects: () => disconnected,
        on: (event: string, f: (e?: unknown) => void) => (handlers[event] = f),
        stderr: { write: (text) => written.push(text) },
      };
      return { proc, handlers, sent, written };
    };
    const node = fake();
    await runProgram(['--node', '--state-dir', join(dir, 's7')], node.proc, program, { modeFile: NO_MODE_FILE });
    expect(node.sent[0]).toMatchObject({ type: 'ready', node: expect.stringMatching(/^host-[0-9a-f]{8}$/) as string });
    expect(node.written).toEqual([]);
    node.handlers.disconnect?.();
    node.handlers.SIGTERM?.();
    for (let i = 0; i < 100 && node.proc.exitCode !== 0; i += 1) await new Promise((r) => setTimeout(r, 20));
    expect(node.proc.exitCode).toBe(0);
    // Closed, a node lets go of the service's channel, once, so its process can end.
    expect(node.proc.disconnects()).toBe(1);
    // An error nothing caught: one redacted line, no stack, and the process ends.
    node.handlers.uncaughtException?.(new Error('broke near Bearer sk-live-0123456789abcdef0123456789'));
    const line = JSON.parse(node.written.at(-1) ?? '{}') as Record<string, unknown>;
    expect(line).toMatchObject({ level: 'error', event: 'uncaught', error: 'Error' });
    expect(JSON.stringify(line)).not.toContain('sk-live');
    expect(JSON.stringify(line)).not.toContain('at ');
    expect(node.proc.exits).toEqual([70]);
    // The service, with the cores this machine has and the count asked for.
    const service = fake();
    await runProgram(['--state-dir', join(dir, 's8'), '--nodes', '2'], service.proc, program, { modeFile: NO_MODE_FILE });
    expect(service.written.join('')).toMatch(/nodes serving every project|serving 0 project/);
    expect(service.handlers.disconnect).toBeUndefined();
    service.handlers.SIGINT?.();
    for (let i = 0; i < 400 && service.proc.exitCode !== 0; i += 1) await new Promise((r) => setTimeout(r, 20));
    expect(service.proc.exitCode).toBe(0);
    const broken = fake();
    await runProgram(['--state-dir', join('/tmp', 'x'.repeat(100))], broken.proc, program, { modeFile: NO_MODE_FILE });
    expect([broken.proc.exitCode, broken.written[0]]).toEqual([1, expect.stringContaining('too deep') as string]);
    expect(JSON.parse(broken.written[0] ?? '{}')).toMatchObject({ level: 'error', event: 'start_failed' });
  });

  it('in Standard mode, uses the system\'s places, and a record it cannot trust stops it', async () => {
    const record = join(dir, 'mode');
    writeFileSync(record, `aas-mode/1 standard uid=${String(process.getuid?.() ?? 0)} gid=${String(process.getgid?.() ?? 0)}\n`);
    const where = { execPath: process.execPath, platform: 'linux' as const, modeFile: record };
    await expect(runSentinel([], {}, where)).rejects.toThrow();
    await expect(runService([], {}, { ...where, program: '/x/bin.js', cores: 8 })).rejects.toThrow();
  });

  it('as a node, ends when stopped even if its closing never finishes', { timeout: 60_000 }, async () => {
    const program = fileURLToPath(new URL('../../../test/support/sentinel-bin.mjs', import.meta.url));
    const handlers: Record<string, (e?: unknown) => void> = {};
    const exits: number[] = [];
    const proc: Proc = {
      exit: (code) => exits.push(code), env: { AAS_SANDBOX_HELPER: helper }, execPath: process.execPath, platform: process.platform,
      send: () => true, connected: true, disconnect: () => undefined,
      on: (event: string, f: (e?: unknown) => void) => (handlers[event] = f), stderr: { write: () => true },
    };
    await runProgram(['--node', '--state-dir', join(dir, 's10')], proc, program, { modeFile: NO_MODE_FILE });
    vi.useFakeTimers({ toFake: ['setTimeout'] });
    try {
      handlers.disconnect?.();
      vi.advanceTimersByTime(NODE_STOP_MS);
      expect(exits).toEqual([0]);
    } finally {
      vi.useRealTimers();
    }
  });

  it('as a node, tells the service it is ready and then alive, until stopped', () => {
    vi.useFakeTimers();
    try {
      const sent: object[] = [];
      const stop = reportToService('host-00000001', (m) => sent.push(m), 100);
      vi.advanceTimersByTime(250);
      stop();
      vi.advanceTimersByTime(500);
      expect(sent).toEqual([{ type: 'ready', node: 'host-00000001' }, { type: 'alive' }, { type: 'alive' }]);
      // The default is once a second.
      reportToService('host-00000002', (m) => sent.push(m))();
    } finally {
      vi.useRealTimers();
    }
  });

  it.runIf(installedInStandard)('says why it cannot start where AAS runs in Standard mode in another account', async () => {
    const argv = process.argv;
    process.argv = ['node', 'aas-sentinel', '--state-dir', join(dir, 's9'), '--helper', helper, '--nodes', '2'];
    const stderr = vi.spyOn(process.stderr, 'write').mockReturnValue(true);
    vi.spyOn(process, 'on').mockImplementation((() => process) as never);
    try {
      const program = '../src/bin.js?standard';
      await import(/* @vite-ignore */ program);
    } finally {
      process.argv = argv;
    }
    const said = JSON.parse(String(stderr.mock.calls.at(-1)?.[0])) as Record<string, unknown>;
    expect(said).toMatchObject({ level: 'error', event: 'start_failed', error: 'AasFailure', message: expect.stringContaining('This machine runs AAS in Standard mode') as string });
    expect(process.exitCode).toBe(1);
  });

  it.skipIf(installedInStandard)('says why it cannot start, with exit code 1', async () => {
    const running = await startHost({ stateDir: join(dir, 's3'), keyDir: join(dir, 'k3'), helper, requiresAas: '0.1.0', modeFile: NO_MODE_FILE });
    const argv = process.argv;
    process.argv = ['node', 'aas-sentinel', '--state-dir', join(dir, 's3'), '--helper', helper];
    const stderr = vi.spyOn(process.stderr, 'write').mockReturnValue(true);
    // The program's handlers are not installed in the test runner itself.
    vi.spyOn(process, 'on').mockImplementation((() => process) as never);
    try {
      await import('../src/bin.js');
    } finally {
      process.argv = argv;
      await running.close();
    }
    const said = JSON.parse(String(stderr.mock.calls.at(-1)?.[0])) as Record<string, unknown>;
    expect(said).toMatchObject({ level: 'error', event: 'start_failed', error: 'AasFailure', message: 'Another aas-sentinel is already serving this machine.' });
    expect(process.exitCode).toBe(1);
  });
});

describe('the desktop notice', () => {
  it('passes the title and text to osascript as arguments, never inside the script, and ignores a failure to show it', async () => {
    const { EventEmitter } = await import('node:events');
    const { desktopNotice } = await import('../src/index.js');
    const runs: { cmd: string; args: readonly string[] }[] = [];
    const child = Object.assign(new EventEmitter(), { unref: () => undefined });
    desktopNotice('AAS: novel', 'goal-1 "failed"; do shell script "x"', ((cmd: string, args: readonly string[]) => { runs.push({ cmd, args }); return child; }) as never);
    expect(runs).toEqual([{ cmd: '/usr/bin/osascript', args: ['-e', 'on run argv', '-e', 'display notification (item 2 of argv) with title (item 1 of argv)', '-e', 'end run', 'AAS: novel', 'goal-1 "failed"; do shell script "x"'] }]);
    child.emit('error', new Error('no osascript'));
  });
});
