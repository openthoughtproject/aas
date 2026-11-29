import { chmodSync, rmSync } from 'node:fs';
import type { Socket } from 'node:net';
import { connect, createServer } from 'node:net';
import { fileURLToPath } from 'node:url';
import type { Engine, NoulAnswer } from './laya.js';
import { Laya, MAX_WAITING } from './laya.js';

/**
 * Laya in a process of its own (Phase 9 plan, ruling 3). One process per machine holds the engine and answers
 * every node over an owner-only Unix socket, so a native crash or a hang costs one question, not a node. The
 * protocol is newline-framed strict JSON: the server first says which build it runs, then answers each
 * `{id, statement, state}` with `{id, answer}`. A question that takes longer than its timeout makes the process
 * exit, and the service starts another; anything unexpected on either side gives no answer, never a guess.
 */

/** The largest frame either side accepts: a question this long could never fit the model anyway. */
export const MAX_QUESTION = 1 << 20;
export const STUCK_MS = 30_000;

export type EngineMessage =
  | { readonly type: 'ready'; readonly build: string; readonly calibration: string }
  | { readonly type: 'alive' }
  | { readonly type: 'failed'; readonly message: string };

type Hello = { readonly build: string; readonly calibration: string };
const UNAVAILABLE: NoulAnswer = { ok: false, why: 'unavailable' };

/** Calls `line` with each complete line received; a peer sending more than a frame without a newline is cut off. */
function lines(socket: Socket, line: (text: string) => void): void {
  let buffer = '';
  socket.setEncoding('utf8');
  socket.on('data', (chunk: string) => {
    buffer += chunk;
    for (let at = buffer.indexOf('\n'); at >= 0; at = buffer.indexOf('\n')) {
      const text = buffer.slice(0, at);
      buffer = buffer.slice(at + 1);
      line(text);
    }
    if (buffer.length > MAX_QUESTION) socket.destroy();
  });
}

/** The line as a JSON object, or none. */
function record(text: string): Record<string, unknown> | undefined {
  try {
    const v = JSON.parse(text) as unknown;
    return typeof v === 'object' && v !== null && !Array.isArray(v) ? v as Record<string, unknown> : undefined;
  } catch {
    return undefined;
  }
}

const isInt = (n: unknown): n is number => Number.isSafeInteger(n) && (n as number) >= 0;

/** A well-formed answer, or none. */
function answerOf(a: unknown): NoulAnswer | undefined {
  if (typeof a !== 'object' || a === null) return undefined;
  const r = a as Record<string, unknown>;
  if (r.ok === true && Object.keys(r).length === 3 && typeof r.pTrue === 'number' && r.pTrue >= 0 && r.pTrue <= 1 && isInt(r.inputTokens)) return { ok: true, pTrue: r.pTrue, inputTokens: r.inputTokens };
  if (r.ok === false && (r.why === 'too_long' || r.why === 'unavailable') && (r.inputTokens === undefined || isInt(r.inputTokens)) && Object.keys(r).length === (r.inputTokens === undefined ? 2 : 3)) {
    return r.inputTokens === undefined ? { ok: false, why: r.why } : { ok: false, why: r.why, inputTokens: r.inputTokens };
  }
  return undefined;
}

/**
 * Answers questions for whoever opens the socket (owner-only), one at a time across every connection, at most
 * MAX_WAITING waiting (more get no answer at once). A question still unanswered `stuckMs` after the engine began it
 * gets no answer and calls `onStuck`, which in the engine's own process ends it; time spent waiting behind other
 * questions never counts, so a burst from several nodes cannot end the process (security review, Phase 9).
 */
export async function serveEngine(engine: Engine, path: string, o: { readonly stuckMs?: number; readonly onStuck?: () => void } = {}): Promise<EngineServer> {
  const open = new Set<Socket>();
  let turn: Promise<void> = Promise.resolve();
  let waiting = 0;
  const server = createServer((socket) => {
    open.add(socket);
    socket.on('close', () => open.delete(socket));
    socket.on('error', () => undefined);
    socket.write(`${JSON.stringify({ build: engine.build, calibration: engine.calibration })}\n`);
    lines(socket, (text) => {
      const q = record(text);
      if (q === undefined || Object.keys(q).length !== 3 || !isInt(q.id) || typeof q.statement !== 'string' || typeof q.state !== 'string') {
        socket.destroy();
        return;
      }
      const [statement, state] = [q.statement, q.state];
      const reply = (a: NoulAnswer): void => {
        if (!socket.destroyed) socket.write(`${JSON.stringify({ id: q.id, answer: a })}\n`);
      };
      if (waiting >= MAX_WAITING) {
        reply(UNAVAILABLE);
        return;
      }
      waiting += 1;
      turn = turn.then(async () => {
        let timer: NodeJS.Timeout | undefined;
        const stuck = new Promise<'stuck'>((resolve) => {
          timer = setTimeout(() => {
            resolve('stuck');
          }, o.stuckMs ?? STUCK_MS);
        });
        const a = await Promise.race([engine.noul(statement, state).catch(() => UNAVAILABLE), stuck]);
        clearTimeout(timer);
        waiting -= 1;
        reply(a === 'stuck' ? UNAVAILABLE : a);
        if (a === 'stuck') o.onStuck?.();
      });
    });
  });
  rmSync(path, { force: true });
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(path, () => {
      server.off('error', reject);
      resolve();
    });
  });
  chmodSync(path, 0o600);
  return {
    close: () => new Promise<void>((resolve) => {
      server.close(() => {
        resolve();
      });
      for (const socket of open) socket.destroy();
    }),
  };
}

/** The engine's server: closing it drops every connection, so waiting questions get no answer. */
export type EngineServer = { close(): Promise<void> };

/** One connection to the engine's process: its build, and the questions waiting on it. */
class Connection {
  private readonly waiting = new Map<number, (a: NoulAnswer) => void>();
  private next = 0;
  dead = false;

  private constructor(private readonly socket: Socket, readonly hello: Hello) {}

  static open(path: string, timeoutMs: number): Promise<Connection> {
    return new Promise<Connection>((resolve, reject) => {
      const socket = connect(path);
      let conn: Connection | undefined;
      const timer = setTimeout(() => {
        socket.destroy();
      }, timeoutMs);
      const fail = (): void => {
        clearTimeout(timer);
        if (conn === undefined) reject(new Error(`The Laya process does not answer on ${path}.`));
        else conn.end();
      };
      socket.on('error', fail);
      socket.on('close', fail);
      lines(socket, (text) => {
        const m = record(text);
        if (conn === undefined) {
          if (m === undefined || typeof m.build !== 'string' || typeof m.calibration !== 'string') {
            socket.destroy();
            return;
          }
          clearTimeout(timer);
          conn = new Connection(socket, { build: m.build, calibration: m.calibration });
          resolve(conn);
          return;
        }
        const answer = m !== undefined && isInt(m.id) ? answerOf(m.answer) : undefined;
        const settle = answer === undefined ? undefined : conn.waiting.get(m?.id as number);
        if (settle === undefined) {
          socket.destroy();
          return;
        }
        conn.waiting.delete(m?.id as number);
        settle(answer as NoulAnswer);
      });
    });
  }

  ask(statement: string, state: string, timeoutMs: number): Promise<NoulAnswer> {
    const id = this.next++;
    return new Promise<NoulAnswer>((resolve) => {
      const timer = setTimeout(() => {
        this.waiting.delete(id);
        resolve(UNAVAILABLE);
      }, timeoutMs);
      this.waiting.set(id, (a) => {
        clearTimeout(timer);
        resolve(a);
      });
      this.socket.write(`${JSON.stringify({ id, statement, state })}\n`);
    });
  }

  /** Every waiting question gets no answer. */
  end(): void {
    this.dead = true;
    this.socket.destroy();
    for (const settle of this.waiting.values()) settle(UNAVAILABLE);
    this.waiting.clear();
  }
}

/**
 * The engine as a node sees it: questions go to the machine's Laya process. When that process is restarted
 * the next question connects again, and is answered only if the new process runs the same build.
 */
export class RemoteEngine implements Engine {
  readonly build: string;
  readonly calibration: string;
  private conn: Connection | undefined;

  private constructor(private readonly path: string, hello: Hello, private readonly timeoutMs: number, first?: Connection) {
    this.conn = first;
    this.build = hello.build;
    this.calibration = hello.calibration;
  }

  /** Connects now, and runs whichever build the process says it runs. */
  static async connect(path: string, o: { readonly timeoutMs?: number } = {}): Promise<RemoteEngine> {
    const timeoutMs = o.timeoutMs ?? STUCK_MS + 15_000;
    const first = await Connection.open(path, timeoutMs);
    return new RemoteEngine(path, first.hello, timeoutMs, first);
  }

  /**
   * The build the service saw the process start with, connected only when the first question is asked: a node that
   * starts while the process is being started again still has its engine (architecture review, Phase 9).
   */
  static toward(path: string, hello: Hello, o: { readonly timeoutMs?: number } = {}): RemoteEngine {
    return new RemoteEngine(path, hello, o.timeoutMs ?? STUCK_MS + 15_000);
  }

  async noul(statement: string, state: string): Promise<NoulAnswer> {
    // Measured as the server measures it: the line as sent, escapes and all, with room for the largest id.
    if (JSON.stringify({ id: Number.MAX_SAFE_INTEGER, statement, state }).length >= MAX_QUESTION) return { ok: false, why: 'too_long' };
    let conn = this.conn;
    if (conn === undefined || conn.dead) {
      conn = await Connection.open(this.path, this.timeoutMs).catch(() => undefined);
      if (conn === undefined) return UNAVAILABLE;
      if (conn.hello.build !== this.build || conn.hello.calibration !== this.calibration) {
        conn.end();
        return UNAVAILABLE;
      }
      this.conn = conn;
    }
    return conn.ask(statement, state, this.timeoutMs);
  }

  close(): Promise<void> {
    this.conn?.end();
    this.conn = undefined;
    return Promise.resolve();
  }
}

/** The engine process's program, beside this module's built code. */
export function engineProgram(): string {
  return fileURLToPath(new URL('../dist/engine-bin.js', import.meta.url));
}

export type EngineDeps = {
  readonly load: (dir: string) => Promise<Engine>;
  readonly send: (m: EngineMessage) => void;
  readonly exit: (code: number) => void;
  /** Calls `f` once the service that started the process is gone. */
  readonly gone?: (f: () => void) => void;
  readonly aliveMs?: number;
  readonly stuckMs?: number;
};

/** What the engine's process uses in production: it ends only once what it said has reached the service. */
export function processDeps(): EngineDeps {
  let said: Promise<void> = Promise.resolve();
  return {
    load: (dir) => Laya.load(dir),
    send: (m) => {
      said = said.then(() => new Promise<void>((resolve) => {
        if (process.send === undefined) resolve();
        else process.send(m, undefined, {}, () => {
          resolve();
        });
      }));
    },
    exit: (code) => {
      void said.then(() => process.exit(code));
    },
    gone: (f) => {
      process.on('disconnect', f);
    },
  };
}

/**
 * The engine process: `--dir <bundle> --socket <path>`. It loads and checks the bundle, serves it, says it is
 * ready and then that it is alive every second; a bundle that does not load is reported and the process ends.
 */
export async function engineMain(argv: readonly string[], d: EngineDeps): Promise<{ close(): Promise<void> } | undefined> {
  const flag = (name: string): string | undefined => {
    const at = argv.indexOf(name);
    return at >= 0 ? argv[at + 1] : undefined;
  };
  const [dir, socket] = [flag('--dir'), flag('--socket')];
  if (dir === undefined || socket === undefined) {
    d.send({ type: 'failed', message: 'Usage: engine --dir <bundle> --socket <path>' });
    d.exit(64);
    return undefined;
  }
  let engine: Engine;
  let server: EngineServer;
  try {
    engine = await d.load(dir);
    server = await serveEngine(engine, socket, {
      ...(d.stuckMs === undefined ? {} : { stuckMs: d.stuckMs }),
      onStuck: () => {
        d.exit(70);
      },
    });
  } catch (e) {
    d.send({ type: 'failed', message: (e as Error).message });
    d.exit(78);
    return undefined;
  }
  const alive = setInterval(() => {
    d.send({ type: 'alive' });
  }, d.aliveMs ?? 1000);
  d.send({ type: 'ready', build: engine.build, calibration: engine.calibration });
  // With its service gone nobody watches it, and the next service's Laya would take its socket (architecture review).
  d.gone?.(() => {
    d.exit(0);
  });
  return {
    close: async () => {
      clearInterval(alive);
      await server.close();
      await engine.close();
    },
  };
}
