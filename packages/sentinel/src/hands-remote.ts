import type { ChildProcess } from 'node:child_process';
import { EventEmitter } from 'node:events';
import type { Socket } from 'node:net';
import type { Readable } from 'node:stream';
import { Duplex, PassThrough, Writable } from 'node:stream';
import type { CanonicalPath, Json, ToolManifest } from '@aas/core';
import { AasFailure, isReasonCode, strictParse } from '@aas/core';
import type { SandboxPolicy } from '@aas/sandbox';
import type { Finished, Hands } from './hands.js';
import type { FileChange } from './changes.js';
import { processStart } from './hands.js';

/**
 * The hands at a distance (docs/standard-mode-design.md): the Sentinel's side (`RemoteHands`) and the agent host's
 * (`serveHands`) of one connection, which the agent host dials. Calls, replies and every process's bytes travel on
 * it as newline-framed JSON, bytes in base64. The Sentinel parses what the agent host sends as untrusted: strict
 * JSON, bounded frames, and a connection that sends anything else is dropped.
 */

/** The most one frame may hold: a 64 KiB chunk in base64, with room to spare. */
export const MAX_FRAME = 256 * 1024;
const CHUNK = 64 * 1024;
/**
 * The most of a process's standard output or error the Sentinel holds unread. In Basic mode an unread pipe fills
 * and the writer waits; here the bytes cross a socket, so past this they are dropped rather than kept, and an agent
 * printing without end cannot fill the Sentinel's memory (security review, 2026-11-28).
 */
export const MAX_UNREAD_OUTPUT = 1024 * 1024;

type Obj = { readonly [k: string]: Json };

/** A number from a frame, or `missing` when the field is not one. */
const num = (v: Json | undefined, missing = -1): number => (typeof v === 'number' ? v : missing);

function frames(socket: Socket, onFrame: (f: Obj) => void): void {
  let buf = '';
  socket.setEncoding('utf8');
  socket.on('data', (chunk: string) => {
    buf += chunk;
    for (let nl = buf.indexOf('\n'); nl >= 0; nl = buf.indexOf('\n')) {
      const line = buf.slice(0, nl);
      buf = buf.slice(nl + 1);
      let f: Json;
      try {
        f = strictParse(line, { maxBytes: MAX_FRAME, maxDepth: 64, maxStringLength: MAX_FRAME, maxMembers: 4096 });
      } catch {
        socket.destroy();
        return;
      }
      if (f === null || typeof f !== 'object' || Array.isArray(f) || typeof f.t !== 'string') {
        socket.destroy();
        return;
      }
      onFrame(f);
    }
    if (buf.length > MAX_FRAME) socket.destroy();
  });
}

const send = (socket: Socket | undefined, f: Record<string, unknown>): void => {
  if (socket !== undefined && !socket.destroyed) socket.write(`${JSON.stringify(f)}\n`);
};

/** Sends `data` as `out` or `in` frames of at most one chunk each. */
function sendBytes(socket: Socket | undefined, t: 'in' | 'out', proc: number, fd: number, data: Buffer): void {
  for (let i = 0; i < data.length; i += CHUNK) send(socket, { t, proc, fd, data: data.subarray(i, i + CHUNK).toString('base64') });
}

/** A process the agent host runs, as the Sentinel sees it: the parts of a ChildProcess the Sentinel uses. */
class RemoteProcess extends EventEmitter {
  pid: number | undefined = undefined;
  exitCode: number | null = null;
  stopWanted = false;
  readonly stdio: (Writable | PassThrough | Duplex | null)[];
  private readonly readers = new Map<number, PassThrough | Duplex>();
  private exited = false;

  constructor(private readonly link: RemoteHands, private readonly proc: number, stdio: readonly string[], channels: number) {
    super();
    const fds = [...stdio, ...Array<string>(channels).fill('pipe')];
    this.stdio = fds.map((kind, fd) => {
      if (kind !== 'pipe') return null;
      const write = (chunk: Buffer, _encoding: BufferEncoding, done: (e?: Error | null) => void): void => {
        sendBytes(this.link.socket, 'in', this.proc, fd, chunk);
        done();
      };
      const final = (done: (e?: Error | null) => void): void => {
        send(this.link.socket, { t: 'eof', proc: this.proc, fd });
        done();
      };
      if (fd === 0) return new Writable({ write, final });
      const stream = fd <= 2 ? new PassThrough() : new Duplex({ write, final, read: () => undefined });
      this.readers.set(fd, stream);
      return stream;
    });
  }

  get stdin(): Writable | null {
    return this.stdio[0] as Writable | null;
  }

  get stdout(): PassThrough | null {
    return this.stdio[1] as PassThrough | null;
  }

  get stderr(): PassThrough | null {
    return this.stdio[2] as PassThrough | null;
  }

  output(fd: number, data: Buffer): void {
    const r = this.readers.get(fd);
    if (r === undefined) return;
    if (fd <= 2 && r.readableLength + data.length > MAX_UNREAD_OUTPUT) return;
    r.push(data);
  }

  ended(fd: number): void {
    this.readers.get(fd)?.push(null);
  }

  started(pid: number): void {
    this.pid = pid;
    this.emit('spawn');
  }

  exit(code: number | null, signal: string | null): void {
    if (this.exited) return;
    this.exited = true;
    this.exitCode = code;
    for (const r of this.readers.values()) r.push(null);
    this.emit('exit', code, signal);
    setImmediate(() => this.emit('close', code, signal));
  }
}

/** The Sentinel's side: hands that are the agent host's, reached over the connection it dialled. */
export class RemoteHands implements Hands {
  socket: Socket | undefined;
  private nextCall = 1;
  private nextProc = 1;
  private readonly calls = new Map<number, { resolve: (v: Json) => void; reject: (e: Error) => void }>();
  private readonly procs = new Map<number, RemoteProcess>();

  /** Whether an agent host is connected now. */
  get connected(): boolean {
    return this.socket !== undefined && !this.socket.destroyed;
  }

  /** Takes an agent host's connection. One at a time: a second is refused while the first is open. */
  attach(socket: Socket): boolean {
    if (this.connected) {
      socket.destroy();
      return false;
    }
    this.socket = socket;
    frames(socket, (f) => {
      this.frame(f);
    });
    socket.on('close', () => {
      this.socket = undefined;
      // Without its hands nothing it started can be watched or stopped from here: each is ended, and every call fails.
      for (const c of this.calls.values()) c.reject(new AasFailure('unavailable.sentinel', 'The agent host went away.', {}));
      this.calls.clear();
      for (const p of this.procs.values()) p.exit(null, 'SIGKILL');
      this.procs.clear();
    });
    socket.on('error', () => undefined);
    return true;
  }

  private frame(f: Obj): void {
    const n = (k: string): number => num(f[k]);
    if (f.t === 'reply') {
      const c = this.calls.get(n('id'));
      if (c === undefined) return;
      this.calls.delete(n('id'));
      if (f.ok === true) c.resolve(f.data ?? null);
      else {
        const code = typeof f.code === 'string' && isReasonCode(f.code) ? f.code : 'unavailable.sentinel';
        c.reject(new AasFailure(code, typeof f.error === 'string' ? f.error : 'The agent host could not do it.', {}));
      }
      return;
    }
    const p = this.procs.get(n('proc'));
    if (p === undefined) return;
    if (f.t === 'out' && typeof f.data === 'string') p.output(n('fd'), Buffer.from(f.data, 'base64'));
    else if (f.t === 'end') p.ended(n('fd'));
    else if (f.t === 'exit') {
      this.procs.delete(n('proc'));
      p.exit(typeof f.code === 'number' ? f.code : null, typeof f.signal === 'string' ? f.signal : null);
    }
  }

  /**
   * A setup step done in the person's account (the service's setup.ts, POST /setup): finding agents, checking an
   * agent's executable, listing folders, making a project. Only `setup.` operations the agent host offers.
   */
  setup(step: 'detect' | 'binary' | 'folders' | 'project', args: Record<string, Json> = {}): Promise<Json> {
    return this.call(`setup.${step}`, args);
  }

  private call(op: string, args: Record<string, unknown>): Promise<Json> {
    if (!this.connected) return Promise.reject(new AasFailure('unavailable.sentinel', 'No agent host is connected, so nothing can run in your account.', {}));
    const id = this.nextCall++;
    return new Promise<Json>((resolve, reject) => {
      this.calls.set(id, { resolve, reject });
      send(this.socket, { t: 'call', id, op, args });
    });
  }

  baseline(attempt: string, roots: readonly CanonicalPath[]): void {
    // Frames are handled in order, so the agent host has the baseline before it starts the attempt.
    this.call('baseline', { attempt, roots }).catch(() => undefined);
  }

  spawn(args: readonly string[], stdio: readonly ('ignore' | 'pipe')[], policy: SandboxPolicy, channels: readonly 'pipe'[] = []): ChildProcess {
    const proc = this.nextProc++;
    const kinds = [...stdio];
    const p = new RemoteProcess(this, proc, kinds, channels.length);
    this.procs.set(proc, p);
    this.call('spawn', { proc, args, stdio: kinds, policy, channels: channels.length }).then((d) => {
      const pid = (d as { pid?: Json }).pid;
      if (typeof pid !== 'number') throw new AasFailure('unavailable.sandbox', 'The agent host could not start it.', {});
      p.started(pid);
      if (p.stopWanted) this.stop(p as unknown as ChildProcess);
    }).catch(() => {
      // A launch that could not be made ends like any failed start.
      this.procs.delete(proc);
      p.exit(null, null);
    });
    return p as unknown as ChildProcess;
  }

  stop(target: ChildProcess | number | undefined, started?: string): boolean {
    if (target instanceof RemoteProcess && target.pid === undefined) {
      target.stopWanted = true;
      return true;
    }
    const pid = typeof target === 'object' ? target.pid : target;
    if (pid === undefined || !this.connected) return false;
    this.call('stop', { pid, ...(started === undefined ? {} : { started }) }).catch(() => undefined);
    return true;
  }

  async gone(pid: number): Promise<boolean> {
    try {
      return (await this.call('gone', { pid })) === true;
    } catch {
      return false;
    }
  }

  async diskBytes(trees: readonly string[], maxEntries?: number): Promise<number> {
    const n = await this.call('diskBytes', { trees, ...(maxEntries === undefined ? {} : { maxEntries }) });
    if (typeof n !== 'number') throw new AasFailure('unavailable.sandbox', 'The agent host did not measure the trees.', {});
    return n;
  }

  async finish(attempt: string, gone: boolean, projectRoot: CanonicalPath, quarantineDir: string): Promise<Finished> {
    const f = (await this.call('finish', { attempt, gone, projectRoot, quarantineDir })) as Partial<Record<keyof Finished, Json>>;
    const strings = (v: Json | undefined): string[] => (Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string') : []);
    return {
      quarantined: strings(f.quarantined), unmoved: strings(f.unmoved), created: f.created === true, scanFailed: f.scanFailed !== false,
      review: Array.isArray(f.review) ? (f.review as unknown as Finished['review']) : undefined,
      ...(Array.isArray(f.changes) ? { changes: f.changes as unknown as readonly FileChange[] } : {}),
    };
  }

  async stageTool(m: ToolManifest): Promise<string> {
    const dir = await this.call('stageTool', { manifest: m });
    if (typeof dir !== 'string') throw new AasFailure('unavailable.sandbox', 'The agent host did not stage the tool.', {});
    return dir;
  }

  async agentFolders(key: string, tmp: string): Promise<{ dir: string; home: string }> {
    const f = (await this.call('agentFolders', { key, tmp })) as { dir?: Json; home?: Json } | null;
    if (typeof f?.dir !== 'string' || typeof f.home !== 'string') throw new AasFailure('unavailable.sandbox', 'The agent host did not make the agent\'s folders.', {});
    return { dir: f.dir, home: f.home };
  }

  async writeFiles(files: Readonly<Record<string, string>>): Promise<void> {
    await this.call('writeFiles', { files });
  }

  async realpath(path: string): Promise<string | null> {
    const real = await this.call('realpath', { path });
    if (real !== null && typeof real !== 'string') throw new AasFailure('unavailable.sandbox', 'The agent host did not resolve the folder.', {});
    return real;
  }

  async readFile(path: string): Promise<string | null> {
    const text = await this.call('readFile', { path });
    if (text !== null && typeof text !== 'string') throw new AasFailure('unavailable.sandbox', 'The agent host did not read the file.', {});
    return text;
  }

  async writeFile(path: string, text: string): Promise<void> {
    await this.call('writeFile', { path, text });
  }

  async toolTmp(): Promise<string> {
    const dir = await this.call('toolTmp', {});
    if (typeof dir !== 'string') throw new AasFailure('unavailable.sandbox', 'The agent host gave no temporary folder.', {});
    return dir;
  }
}

const text = (v: Json | undefined): string => (typeof v === 'string' ? v : '');

/** The agent host's side: does what the Sentinel asks with `hands` (its LocalHands), until the connection closes. */
/**
 * `started` holds the process groups this side launched, shared by every node's connection: a node may stop only
 * those, never an arbitrary group in the human's account (Phase 10 hardening; Phase 9 review, open 4).
 */
export function serveHands(socket: Socket, hands: Hands, started: Set<number> = new Set<number>(), setup: Readonly<Record<string, (a: Obj) => Promise<Json> | Json>> = {}): void {
  const procs = new Map<number, ChildProcess>();
  const reply = (id: Json | undefined, result: Promise<Json>): void => {
    result.then((data) => {
      send(socket, { t: 'reply', id, ok: true, data });
    }, (e: unknown) => {
      const f = e instanceof AasFailure ? e : undefined;
      send(socket, { t: 'reply', id, ok: false, error: e instanceof Error ? e.message : 'It failed.', ...(f === undefined ? {} : { code: f.code }) });
    });
  };
  const ops: Readonly<Record<string, (a: Obj) => Promise<Json> | Json>> = {
    baseline: (a) => {
      hands.baseline(text(a.attempt), a.roots as unknown as CanonicalPath[]);
      return null;
    },
    spawn: (a) => {
      const child = hands.spawn(a.args as unknown as string[], a.stdio as unknown as ('ignore' | 'pipe')[], a.policy as unknown as SandboxPolicy, Array<'pipe'>(Number(a.channels)).fill('pipe'));
      // A launch that could not be made has no process to keep or relay.
      if (child.pid === undefined) return { pid: null };
      const proc = Number(a.proc);
      const pid = child.pid;
      procs.set(proc, child);
      started.add(pid);
      child.stdio.forEach((s, fd) => {
        if (fd === 0 || s === null || s === undefined) return;
        s.on('data', (d: Buffer) => {
          sendBytes(socket, 'out', proc, fd, d);
          // The Sentinel's socket sets the pace: a process that writes faster than it is carried waits.
          if (socket.writableNeedDrain) {
            const r = s as Readable;
            r.pause();
            socket.once('drain', () => r.resume());
          }
        });
        s.on('end', () => {
          send(socket, { t: 'end', proc, fd });
        });
        s.on('error', () => undefined);
      });
      child.stdin?.on('error', () => undefined);
      child.on('error', () => undefined);
      child.on('close', (code, signal) => {
        procs.delete(proc);
        // Forgotten once the whole group has gone, so a reused id is never stopped.
        hands.gone(pid).then((g) => {
          if (g) started.delete(pid);
        }, () => undefined);
        send(socket, { t: 'exit', proc, code, signal });
      });
      return { pid: child.pid };
    },
    // One it launched; or, after it was itself started again, one whose start time matches the record a dead node
    // left, which no other process can have (Phase 10 review).
    stop: (a) => (started.has(Number(a.pid)) || (typeof a.started === 'string' && a.started !== '' && processStart(Number(a.pid)) === a.started)) && hands.stop(Number(a.pid)),
    gone: (a) => hands.gone(Number(a.pid)),
    diskBytes: (a) => hands.diskBytes(a.trees as unknown as string[], num(a.maxEntries, Number.MAX_SAFE_INTEGER)),
    finish: async (a) => (await hands.finish(text(a.attempt), a.gone === true, text(a.projectRoot) as CanonicalPath, text(a.quarantineDir))) as unknown as Json,
    stageTool: (a) => hands.stageTool(a.manifest as unknown as ToolManifest),
    toolTmp: () => hands.toolTmp(),
    agentFolders: (a) => hands.agentFolders(text(a.key), text(a.tmp)),
    writeFiles: async (a) => {
      await hands.writeFiles(a.files as unknown as Record<string, string>);
      return null;
    },
    realpath: (a) => hands.realpath(text(a.path)),
    readFile: (a) => hands.readFile(text(a.path)),
    writeFile: async (a) => {
      await hands.writeFile(text(a.path), text(a.text));
      return null;
    },
    // The setup steps the agent host does in the person's account, each named setup.<step>: never one of the above.
    ...Object.fromEntries(Object.entries(setup).filter(([k]) => /^setup\.[a-z]+$/.test(k))),
  };
  frames(socket, (f) => {
    if (f.t === 'call') {
      const op = typeof f.op === 'string' && Object.hasOwn(ops, f.op) ? ops[f.op] : undefined;
      if (op === undefined) {
        send(socket, { t: 'reply', id: f.id, ok: false, error: 'The agent host does not do that.' });
        return;
      }
      try {
        // Arguments that are not what the op reads fail in it, and the failure is the reply.
        reply(f.id, Promise.resolve(op(f.args as Obj)));
      } catch (e) {
        reply(f.id, Promise.reject(e instanceof Error ? e : new Error('It failed.')));
      }
      return;
    }
    const child = procs.get(num(f.proc));
    const stream = child?.stdio[num(f.fd)];
    if (stream === null || stream === undefined || !('write' in stream)) return;
    if (f.t === 'in' && typeof f.data === 'string') stream.write(Buffer.from(f.data, 'base64'));
    else if (f.t === 'eof') stream.end();
  });
  socket.on('close', () => {
    // The Sentinel went away: nothing it started may run on unwatched.
    for (const child of procs.values()) hands.stop(child);
  });
  socket.on('error', () => undefined);
}
