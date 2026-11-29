import { mkdtempSync, realpathSync, rmSync } from 'node:fs';
import type { Server, Socket } from 'node:net';
import { connect, createServer } from 'node:net';
import { join } from 'node:path';
import { afterAll, describe, expect, it, vi } from 'vitest';
import type { Engine, EngineMessage, NoulAnswer } from '../src/index.js';
import { MAX_QUESTION, MAX_WAITING, RemoteEngine, engineMain, engineProgram, processDeps, serveEngine } from '../src/index.js';

const dir = realpathSync(mkdtempSync(join('/tmp', 'aas-remote-')));
afterAll(() => {
  rmSync(dir, { recursive: true, force: true });
});
let n = 0;
const sock = (): string => join(dir, `${String(n++)}.sock`);
const closeServer = (s: Server): Promise<void> => new Promise((resolve) => s.close(() => {
  resolve();
}));

/** An engine whose answer to each question is decided by the statement. */
function fake(build = 'b1'): Engine & { closed: number } {
  return {
    build, calibration: 'noul-T1', closed: 0,
    noul: (statement: string): Promise<NoulAnswer> => {
      if (statement === 'hang') return new Promise(() => undefined);
      if (statement === 'throw') return Promise.reject(new Error('native crash'));
      if (statement === 'long') return Promise.resolve({ ok: false, why: 'too_long', inputTokens: 900 });
      if (statement === 'none') return Promise.resolve({ ok: false, why: 'unavailable' });
      if (statement === 'slow') return new Promise((r) => setTimeout(() => {
        r({ ok: true, pTrue: 0.5, inputTokens: 1 });
      }, 60));
      return Promise.resolve({ ok: true, pTrue: 0.75, inputTokens: statement.length });
    },
    close() {
      this.closed += 1;
      return Promise.resolve();
    },
  };
}

/** A raw client: what the server sends back, line by line. */
function raw(path: string): Promise<{ socket: Socket; lines: string[]; closed: Promise<void> }> {
  return new Promise((resolve) => {
    const socket = connect(path);
    const lines: string[] = [];
    let buffer = '';
    const closed = new Promise<void>((r) => socket.on('close', () => {
      r();
    }));
    socket.setEncoding('utf8');
    socket.on('data', (c: string) => {
      buffer += c;
      const parts = buffer.split('\n');
      buffer = parts.pop() ?? '';
      lines.push(...parts);
    });
    socket.on('connect', () => {
      resolve({ socket, lines, closed });
    });
  });
}

describe('Laya in its own process: the socket', () => {
  it('answers every node\'s questions, and gives no answer when the engine fails or hangs', async () => {
    const path = sock();
    let stuck = 0;
    const server = await serveEngine(fake(), path, { stuckMs: 100, onStuck: () => {
      stuck += 1;
    } });
    const engine = await RemoteEngine.connect(path);
    expect([engine.build, engine.calibration]).toEqual(['b1', 'noul-T1']);
    expect(await engine.noul('holds', 'state')).toEqual({ ok: true, pTrue: 0.75, inputTokens: 5 });
    expect(await engine.noul('long', 'state')).toEqual({ ok: false, why: 'too_long', inputTokens: 900 });
    expect(await engine.noul('none', 'state')).toEqual({ ok: false, why: 'unavailable' });
    expect(await engine.noul('throw', 'state')).toEqual({ ok: false, why: 'unavailable' });
    // A question past its timeout: no answer, and the process is told to end.
    expect(await engine.noul('hang', 'state')).toEqual({ ok: false, why: 'unavailable' });
    expect(stuck).toBe(1);
    // A question too large to send is too long, without asking.
    expect(await engine.noul('x', 'y'.repeat(MAX_QUESTION))).toEqual({ ok: false, why: 'too_long' });
    await engine.close();
    await engine.close();
    await server.close();
  });

  it('answers one question at a time, never counting the wait as the engine\'s time, and refuses more than can wait', async () => {
    const path = sock();
    let stuck = 0;
    const server = await serveEngine(fake(), path, { stuckMs: 150, onStuck: () => {
      stuck += 1;
    } });
    const engine = await RemoteEngine.connect(path);
    // Five slow questions at once take longer together than the stuck time, but none is stuck.
    const answers = await Promise.all(Array.from({ length: 5 }, () => engine.noul('slow', 's')));
    expect(answers.every((a) => a.ok)).toBe(true);
    expect(stuck).toBe(0);
    // MAX_WAITING may wait; one more gets no answer at once.
    const many = await Promise.all(Array.from({ length: MAX_WAITING + 1 }, () => engine.noul('slow', 's')));
    expect(many.filter((a) => !a.ok)).toEqual([{ ok: false, why: 'unavailable' }]);
    // A question whose escaped form is too large is too long, though its text alone is not.
    expect(await engine.noul('\u0001'.repeat(200_000), 's')).toEqual({ ok: false, why: 'too_long' });
    await engine.close();
    await server.close();
  });

  it('connects only when first asked, to the build it was told of', async () => {
    const path = sock();
    const lazy = RemoteEngine.toward(path, { build: 'b1', calibration: 'noul-T1' }, { timeoutMs: 500 });
    expect([lazy.build, lazy.calibration]).toEqual(['b1', 'noul-T1']);
    // Nothing there yet: no answer.
    expect(await lazy.noul('a', 'b')).toEqual({ ok: false, why: 'unavailable' });
    const server = await serveEngine(fake('b1'), path);
    expect((await lazy.noul('a', 'b')).ok).toBe(true);
    await lazy.close();
    await server.close();
    const other = await serveEngine(fake('b9'), path);
    expect(await RemoteEngine.toward(path, { build: 'b1', calibration: 'noul-T1' }).noul('a', 'b')).toEqual({ ok: false, why: 'unavailable' });
    await other.close();
  });

  it('cuts off a client that sends anything but a question', async () => {
    const path = sock();
    const server = await serveEngine(fake(), path);
    for (const bad of ['not json', '{"id":1,"statement":"s"}', '{"id":-1,"statement":"s","state":"t"}', '{"id":1,"statement":"s","state":2}', 'null']) {
      const c = await raw(path);
      c.socket.write(`${bad}\n`);
      await c.closed;
      expect(c.lines).toHaveLength(1);
    }
    const big = await raw(path);
    big.socket.write('x'.repeat(MAX_QUESTION + 10));
    await big.closed;
    // A client that leaves before its answer is not written to.
    const leaver = await raw(path);
    leaver.socket.write('{"id":1,"statement":"hang","state":"t"}\n');
    leaver.socket.destroy();
    await server.close();
  });

  it('connects again after a restart, but only to the same build', async () => {
    const path = sock();
    let server = await serveEngine(fake('b1'), path);
    const engine = await RemoteEngine.connect(path, { timeoutMs: 500 });
    expect((await engine.noul('a', 'b')).ok).toBe(true);
    await server.close();
    await new Promise((r) => setTimeout(r, 20));
    // Down: no answer.
    expect(await engine.noul('a', 'b')).toEqual({ ok: false, why: 'unavailable' });
    server = await serveEngine(fake('b1'), path);
    expect((await engine.noul('a', 'b')).ok).toBe(true);
    await server.close();
    await new Promise((r) => setTimeout(r, 20));
    server = await serveEngine({ ...fake('b2') }, path);
    expect(await engine.noul('a', 'b')).toEqual({ ok: false, why: 'unavailable' });
    await engine.close();
    await server.close();
  });

  it('refuses a server that does not speak the protocol, and gives no answer to a bad or late one', async () => {
    const serve = async (onLine: (s: Socket, line: string) => void, hello: string | null): Promise<{ server: Server; path: string }> => {
      const path = sock();
      const server = createServer((s) => {
        s.on('error', () => undefined);
        if (hello !== null) s.write(hello);
        let buffer = '';
        s.setEncoding('utf8');
        s.on('data', (c: string) => {
          buffer += c;
          const at = buffer.indexOf('\n');
          if (at >= 0) onLine(s, buffer.slice(0, at));
          buffer = buffer.slice(at + 1);
        });
      });
      await new Promise<void>((r) => server.listen(path, () => {
        r();
      }));
      return { server, path };
    };
    const quiet = await serve(() => undefined, null);
    await expect(RemoteEngine.connect(quiet.path, { timeoutMs: 100 })).rejects.toThrow('does not answer');
    await closeServer(quiet.server);
    const garbled = await serve(() => undefined, '{"build":1}\n');
    await expect(RemoteEngine.connect(garbled.path, { timeoutMs: 1000 })).rejects.toThrow('does not answer');
    await closeServer(garbled.server);
    await expect(RemoteEngine.connect(join(dir, 'nobody.sock'))).rejects.toThrow('does not answer');
    const hello = '{"build":"b","calibration":"c"}\n';
    const answers = [
      '{"id":0,"answer":{"ok":true,"pTrue":1.5,"inputTokens":1}}',
      '{"id":0,"answer":{"ok":true,"pTrue":0.5,"inputTokens":1,"extra":1}}',
      '{"id":0,"answer":{"ok":false,"why":"other"}}',
      '{"id":0,"answer":{"ok":false,"why":"unavailable","inputTokens":-1}}',
      '{"id":0,"answer":null}',
      '{"id":7,"answer":{"ok":false,"why":"unavailable"}}',
      'not json',
    ];
    for (const a of answers) {
      const bad = await serve((s) => s.write(`${a}\n`), hello);
      const engine = await RemoteEngine.connect(bad.path, { timeoutMs: 1000 });
      expect(await engine.noul('q', 's')).toEqual({ ok: false, why: 'unavailable' });
      await engine.close();
      await closeServer(bad.server);
    }
    const good = await serve((s) => s.write('{"id":0,"answer":{"ok":false,"why":"too_long"}}\n'), hello);
    const engine = await RemoteEngine.connect(good.path, { timeoutMs: 100 });
    expect(await engine.noul('q', 's')).toEqual({ ok: false, why: 'too_long' });
    await engine.close();
    await closeServer(good.server);
    const silent = await serve(() => undefined, hello);
    const late = await RemoteEngine.connect(silent.path, { timeoutMs: 100 });
    expect(await late.noul('q', 's')).toEqual({ ok: false, why: 'unavailable' });
    await late.close();
    await closeServer(silent.server);
  });
});

describe('Laya in its own process: the program', () => {
  it('reports wrong usage and a bundle that does not load', async () => {
    const said: EngineMessage[] = [];
    const exits: number[] = [];
    const deps = { send: (m: EngineMessage) => said.push(m), exit: (c: number) => exits.push(c) };
    expect(await engineMain([], { ...deps, load: () => Promise.resolve(fake()) })).toBeUndefined();
    expect(await engineMain(['--dir', join(dir, 'bundle'), '--socket', sock()], { ...deps, load: () => Promise.reject(new Error('does not match its pinned hash')) })).toBeUndefined();
    expect(said).toMatchObject([{ type: 'failed', message: expect.stringContaining('Usage') as string }, { type: 'failed', message: 'does not match its pinned hash' }]);
    expect(exits).toEqual([64, 78]);
  });

  it('serves the bundle, says it is ready and alive, and ends itself on a question past its timeout', async () => {
    const said: EngineMessage[] = [];
    const exits: number[] = [];
    const engine = fake();
    const path = sock();
    let gone: (() => void) | undefined;
    const running = await engineMain(['--dir', join(dir, 'bundle'), '--socket', path], {
      load: () => Promise.resolve(engine), send: (m) => said.push(m), exit: (c) => exits.push(c), aliveMs: 10, stuckMs: 50,
      gone: (f) => {
        gone = f;
      },
    });
    expect(said[0]).toEqual({ type: 'ready', build: 'b1', calibration: 'noul-T1' });
    await new Promise((r) => setTimeout(r, 40));
    expect(said.some((m) => m.type === 'alive')).toBe(true);
    const remote = await RemoteEngine.connect(path);
    expect(await remote.noul('hang', 's')).toEqual({ ok: false, why: 'unavailable' });
    expect(exits).toEqual([70]);
    // Its service gone, it ends.
    gone?.();
    expect(exits).toEqual([70, 0]);
    await remote.close();
    await running?.close();
    expect(engine.closed).toBe(1);
    // Without its own stuck time it keeps the default, and starts no differently.
    const plain = await engineMain(['--dir', join(dir, 'bundle'), '--socket', sock()], { load: () => Promise.resolve(fake()), send: () => undefined, exit: () => undefined });
    await plain?.close();
  });

  it('in production loads the pinned bundle, speaks to the service only once it is sent, and lives beside its built code', async () => {
    expect(engineProgram()).toMatch(/packages\/decisions\/dist\/engine-bin\.js$/);
    const d = processDeps();
    await expect(d.load(join(import.meta.dirname, 'fixtures', 'tiny'))).rejects.toThrow('pinned hash');
    const proc = process as unknown as { send: unknown };
    const original = proc.send;
    const sent: unknown[] = [];
    const exit = vi.spyOn(process, 'exit').mockImplementation((() => undefined) as never);
    try {
      proc.send = (m: unknown, _h: unknown, _o: unknown, cb: () => void): boolean => {
        sent.push(m);
        cb();
        return true;
      };
      d.send({ type: 'alive' });
      d.exit(5);
      await new Promise((r) => setTimeout(r, 10));
      expect(sent).toEqual([{ type: 'alive' }]);
      expect(exit).toHaveBeenCalledWith(5);
      const on = vi.spyOn(process, 'on').mockImplementation((() => process) as never);
      const f = (): void => undefined;
      d.gone?.(f);
      expect(on).toHaveBeenCalledWith('disconnect', f);
      on.mockRestore();
      proc.send = undefined;
      d.send({ type: 'alive' });
      await new Promise((r) => setTimeout(r, 10));
      expect(sent).toHaveLength(1);
    } finally {
      proc.send = original;
      exit.mockRestore();
    }
  });

  it('runs as a program', async () => {
    const main = vi.fn(() => Promise.resolve(undefined));
    vi.doMock('../src/remote.js', () => ({ engineMain: main, processDeps: () => ({}) }));
    try {
      await import('../src/engine-bin.js');
      expect(main).toHaveBeenCalledOnce();
    } finally {
      vi.doUnmock('../src/remote.js');
    }
  });
});
