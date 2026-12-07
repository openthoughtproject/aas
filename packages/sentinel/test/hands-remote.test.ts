import type { ChildProcess } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { mkdtempSync, realpathSync, rmSync } from 'node:fs';
import type { Server, Socket } from 'node:net';
import { connect, createServer } from 'node:net';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import { afterAll, describe, expect, it } from 'vitest';
import type { CanonicalPath, ToolManifest } from '@aas/core';
import { processStart } from '../src/hands.js';
import { AasFailure, NO_AUTHORITY } from '@aas/core';
import type { SandboxPolicy } from '@aas/sandbox';
import type { Hands } from '../src/index.js';
import { MAX_FRAME, MAX_UNREAD_OUTPUT, RemoteHands, serveHands } from '../src/index.js';

const dir = realpathSync(mkdtempSync('/tmp/aas-hr-'));
afterAll(() => {
  rmSync(dir, { recursive: true, force: true });
});
let n = 0;
async function until(f: () => boolean): Promise<void> {
  for (let i = 0; i < 200 && !f(); i += 1) await new Promise((r) => setTimeout(r, 10));
  expect(f()).toBe(true);
}
/** A RemoteHands with a server, and a way to dial it. */
async function link(): Promise<{ remote: RemoteHands; server: Server; dial: () => Promise<Socket> }> {
  n += 1;
  const path = join(dir, `s${String(n)}.sock`);
  const remote = new RemoteHands();
  const server = createServer((s) => remote.attach(s));
  await new Promise<void>((r) => server.listen(path, r));
  return { remote, server, dial: () => new Promise<Socket>((r) => {
    const s = connect(path, () => {
      r(s);
    });
  }) };
}
const policy = {} as SandboxPolicy;
const tool: ToolManifest = { lineage: 'fmt', version: 1, spec: { description: 'd', declared: NO_AUTHORITY, source: { language: 'node', entrypoint: 'main.js', files: { 'main.js': '1' } } } };

/** A process stand-in with real streams, as LocalHands would return. */
function fakeChild(): ChildProcess & { finish: (code: number) => void } {
  const e = new EventEmitter() as ChildProcess & { finish: (code: number) => void };
  const stdin = new PassThrough();
  const stdout = new PassThrough();
  const gateway = new PassThrough();
  Object.assign(e, { pid: 4242, stdin, stdout, stderr: null, stdio: [stdin, stdout, null, gateway] });
  e.finish = (code) => {
    stdout.end();
    gateway.end();
    e.emit('close', code, null);
  };
  return e;
}

describe('the hands at a distance', () => {
  it('refuses calls with no agent host, and stops nothing it cannot reach', async () => {
    const remote = new RemoteHands();
    expect(remote.connected).toBe(false);
    await expect(remote.diskBytes(['/x'])).rejects.toThrow('No agent host is connected');
    expect(remote.stop(123)).toBe(false);
    expect(remote.stop(undefined)).toBe(false);
    expect(await remote.gone(123)).toBe(false);
    remote.baseline('p/a', []);
    const child = remote.spawn([], ['ignore', 'pipe', 'pipe'], policy);
    const exited = new Promise<unknown[]>((r) => child.on('exit', (...a) => r(a)));
    expect(await exited).toEqual([null, null]);
  });

  it('carries calls, their failures and a process\'s bytes and end between the Sentinel and the agent host', async () => {
    const { remote, server, dial } = await link();
    const child = fakeChild();
    let stopped = 0;
    let spawnArgs: unknown[] = [];
    const written: [string, string][] = [];
    const hands: Hands = {
      baseline: () => undefined,
      spawn: (...a) => {
        spawnArgs = a;
        return child;
      },
      stop: () => {
        stopped += 1;
        return true;
      },
      gone: () => Promise.reject(new Error('cannot tell')),
      diskBytes: () => Promise.resolve(7),
      finish: () => Promise.resolve({ quarantined: ['/p/src/.git'], unmoved: [], created: true, scanFailed: false, review: [] }),
      stageTool: () => Promise.reject(new AasFailure('integrity.hash_mismatch', 'The tool differs.', {})),
      toolTmp: () => {
        throw new Error('no room');
      },
      agentFolders: (key, tmp) => Promise.resolve({ dir: `/own/agents/${key}`, home: `${tmp}/home` }),
      writeFiles: (files) => {
        written.push(...Object.entries(files));
        return Promise.resolve();
      },
      realpath: (path) => Promise.resolve(path === '/p' ? '/real/p' : null),
      readFile: (path) => Promise.resolve(path === '/p/aas.yaml' ? 'name: p' : null),
      writeFile: (path, text) => {
        written.push([path, text]);
        return Promise.resolve();
      },
    };
    const agent = await dial();
    // Setup steps the agent host offers in the person's account; a name outside setup.* is never added or replaced.
    serveHands(agent, hands, new Set<number>(), { 'setup.detect': () => ({ agents: ['claude-code'] }), readFile: () => 'replaced', 'setup.Bad': () => 'no' });
    await until(() => remote.connected);
    expect(await remote.setup('detect')).toEqual({ agents: ['claude-code'] });
    await expect(remote.setup('folders', { path: '/p' })).rejects.toThrow('does not do that');
    remote.baseline('p/a1', ['/p/src' as CanonicalPath]);
    expect(await remote.diskBytes(['/p'], 10)).toBe(7);
    expect(await remote.finish('p/a1', true, '/p' as CanonicalPath, '/p/.aas/q')).toEqual({ quarantined: ['/p/src/.git'], unmoved: [], created: true, scanFailed: false, review: [] });
    expect(await remote.gone(4242)).toBe(false);
    await expect(remote.stageTool(tool)).rejects.toMatchObject({ code: 'integrity.hash_mismatch', message: 'The tool differs.' });
    await expect(remote.toolTmp()).rejects.toMatchObject({ code: 'unavailable.sentinel', message: 'no room' });
    expect(await remote.agentFolders('p/a1', '/t')).toEqual({ dir: '/own/agents/p/a1', home: '/t/home' });
    await remote.writeFiles({ '/own/agents/p/a1/mcp.json': '{}' });
    expect(await remote.realpath('/p')).toBe('/real/p');
    expect(await remote.realpath('/q')).toBeNull();
    expect(await remote.readFile('/p/aas.yaml')).toBe('name: p');
    expect(await remote.readFile('/p/none')).toBeNull();
    await remote.writeFile('/p/p.library.yaml', 'text');
    expect(written).toEqual([['/own/agents/p/a1/mcp.json', '{}'], ['/p/p.library.yaml', 'text']]);

    // A stop asked before the process exists is held until it does.
    const p = remote.spawn(['--x'], ['pipe', 'pipe', 'ignore'], policy, ['pipe']);
    expect(remote.stop(p)).toBe(true);
    await new Promise<void>((r) => p.once('spawn', () => r()));
    expect(p.pid).toBe(4242);
    expect(spawnArgs[0]).toEqual(['--x']);
    await until(() => stopped === 1);
    // A group the agent host did not launch is not stopped, whatever the Sentinel names.
    remote.stop(999_999);
    expect(await remote.realpath('/p')).toBe('/real/p');
    expect(stopped).toBe(1);
    // One it did not launch this run (it was started again since): only with the start time a dead node recorded.
    remote.stop(process.pid, 'some other start');
    expect(await remote.realpath('/p')).toBe('/real/p');
    expect(stopped).toBe(1);
    remote.stop(process.pid, processStart(process.pid));
    expect(await remote.realpath('/p')).toBe('/real/p');
    expect(stopped).toBe(2);
    let out = '';
    p.stdout?.on('data', (d: Buffer) => (out += d.toString()));
    let fromGateway = '';
    (p.stdio[3] as PassThrough).on('data', (d: Buffer) => (fromGateway += d.toString()));
    let fromSentinel = '';
    child.stdin?.on('data', (d: Buffer) => (fromSentinel += d.toString()));
    p.stdin?.end('input');
    (p.stdio[3] as PassThrough).write('reply\n');
    (child.stdout as PassThrough).write('x'.repeat(70 * 1024));
    (child.stdio[3] as PassThrough).write('request\n');
    // (The stand-in's gateway is one stream both ways, so the Sentinel's reply comes back too.)
    await until(() => out.length === 70 * 1024 && fromGateway.includes('request\n') && fromSentinel === 'input');
    const closed = new Promise<unknown[]>((r) => p.on('close', (...a) => r(a)));
    child.finish(3);
    expect(await closed).toEqual([3, null]);
    expect(remote.stop(p)).toBe(true);
    agent.destroy();
    await until(() => !remote.connected);
    server.close();
  });

  it('ends, once, a process whose launch the agent host never answered before it went away', async () => {
    const { remote, server, dial } = await link();
    const agent = await dial();
    await until(() => remote.connected);
    const p = remote.spawn([], ['ignore', 'pipe', 'pipe'], policy);
    const exits: unknown[][] = [];
    p.on('exit', (...a) => exits.push(a));
    agent.destroy();
    await until(() => exits.length > 0);
    await new Promise((r) => setTimeout(r, 30));
    expect(exits).toEqual([[null, 'SIGKILL']]);
    server.close();
  });

  it('holds at most a megabyte of a process\'s unread output, however much the agent host sends', async () => {
    const { remote, server, dial } = await link();
    const agent = await dial();
    await until(() => remote.connected);
    agent.setEncoding('utf8');
    const chunk = Buffer.alloc(64 * 1024, 120).toString('base64');
    agent.on('data', (text: string) => {
      for (const line of text.split('\n').filter((l) => l !== '')) {
        const f = JSON.parse(line) as { t: string; id: number; op: string; args: { proc: number } };
        if (f.t !== 'call' || f.op !== 'spawn') continue;
        agent.write(`${JSON.stringify({ t: 'reply', id: f.id, ok: true, data: { pid: 4321 } })}\n`);
        // An agent printing without end: 8 MB on standard output, which nothing on the Sentinel reads.
        for (let i = 0; i < 128; i += 1) agent.write(`${JSON.stringify({ t: 'out', proc: f.args.proc, fd: 1, data: chunk })}\n`);
        agent.write(`${JSON.stringify({ t: 'out', proc: f.args.proc, fd: 2, data: 'eA==' })}\n`);
      }
    });
    const p = remote.spawn([], ['ignore', 'pipe', 'pipe'], policy);
    await until(() => (p.stderr?.readableLength ?? 0) > 0);
    expect(p.stdout?.readableLength).toBeLessThanOrEqual(MAX_UNREAD_OUTPUT);
    expect(p.stdout?.readableLength).toBeGreaterThan(0);
    agent.destroy();
    server.close();
  });

  it('treats what a misbehaving agent host sends as untrusted', async () => {
    const { remote, server, dial } = await link();
    const agent = await dial();
    await until(() => remote.connected);
    // Answers that are not what was asked for are refused.
    agent.setEncoding('utf8');
    const answers: Record<string, unknown> = { diskBytes: 'many', stageTool: 5, toolTmp: null, spawn: {}, finish: { quarantined: [1, '/a'] }, readFile: 7, realpath: 8, agentFolders: { dir: 1 } };
    agent.on('data', (chunk: string) => {
      for (const line of chunk.split('\n').filter((l) => l !== '')) {
        const f = JSON.parse(line) as { t: string; id: number; op: string };
        if (f.t !== 'call') continue;
        if (f.op === 'gone') agent.write(`${JSON.stringify({ t: 'reply', id: f.id, ok: false, code: 'not.a.code' })}\n`);
        else agent.write(`${JSON.stringify({ t: 'reply', id: f.id, ok: true, data: answers[f.op] ?? null })}\n`);
        // Frames for calls and processes it never had, or without numbers where numbers go, are ignored.
        agent.write(`${JSON.stringify({ t: 'reply', id: 9999, ok: true })}\n${JSON.stringify({ t: 'out', proc: 9999, fd: 1, data: 'eA==' })}\n${JSON.stringify({ t: 'reply', id: 'x', ok: true })}\n`);
      }
    });
    await expect(remote.diskBytes(['/x'])).rejects.toThrow('did not measure');
    await expect(remote.stageTool(tool)).rejects.toThrow('did not stage');
    await expect(remote.toolTmp()).rejects.toThrow('no temporary folder');
    await expect(remote.readFile('/x')).rejects.toThrow('did not read the file');
    await expect(remote.realpath('/x')).rejects.toThrow('did not resolve the folder');
    await expect(remote.agentFolders('k', '/t')).rejects.toThrow("did not make the agent's folders");
    expect(await remote.finish('p/a', true, '/p' as CanonicalPath, '/q')).toEqual({ quarantined: ['/a'], unmoved: [], created: false, scanFailed: true, review: undefined });
    expect(await remote.gone(1)).toBe(false);
    const p = remote.spawn([], ['ignore', 'pipe', 'pipe'], policy);
    expect(await new Promise<unknown[]>((r) => p.on('exit', (...a) => r(a)))).toEqual([null, null]);
    // Anything that is not a strict frame ends the connection.
    agent.write('not json\n');
    await until(() => !remote.connected);
    const second = await dial();
    await until(() => remote.connected);
    second.write(`${JSON.stringify([1, 2])}\n`);
    await until(() => !remote.connected);
    const third = await dial();
    await until(() => remote.connected);
    third.write('x'.repeat(MAX_FRAME + 10));
    await until(() => !remote.connected);
    server.close();
  });

  it('answers only what it does, and stops what it started when the Sentinel goes away', async () => {
    const { remote, server, dial } = await link();
    const child = fakeChild();
    let stopped = 0;
    let launches = 0;
    const hands = {
      baseline: () => undefined,
      // The first launch cannot be made (no process id); the second can.
      spawn: () => (++launches === 1 ? Object.assign(new EventEmitter(), { pid: undefined, stdio: [null, null, null] }) : child),
      stop: () => ++stopped > 0,
      // eslint-disable-next-line @typescript-eslint/only-throw-error -- a failure that is not an Error, as a broken hands might give
      toolTmp: () => { throw 'no room'; },
    } as unknown as Hands;
    const agent = await dial();
    serveHands(agent, hands);
    await until(() => remote.connected);
    const sentinel = remote.socket as Socket;
    sentinel.setEncoding('utf8');
    const replies: string[] = [];
    sentinel.on('data', (c: string) => replies.push(c));
    sentinel.write(`${JSON.stringify({ t: 'call', id: 1, op: 'format-disk', args: {} })}\n`);
    sentinel.write(`${JSON.stringify({ t: 'in', proc: 77, fd: 0, data: 'eA==' })}\n${JSON.stringify({ t: 'eof', proc: 77, fd: 0 })}\n`);
    await until(() => replies.join('').includes('does not do that'));
    await expect(remote.toolTmp()).rejects.toThrow('It failed.');
    const unmade = remote.spawn([], ['ignore', 'pipe', 'pipe'], policy);
    expect(await new Promise<unknown[]>((r) => unmade.on('exit', (...a) => r(a)))).toEqual([null, null]);
    remote.spawn([], ['pipe', 'pipe', 'ignore'], policy, ['pipe']);
    await new Promise((r) => setTimeout(r, 50));
    sentinel.destroy();
    await until(() => stopped === 1);
    server.close();
  });
});
