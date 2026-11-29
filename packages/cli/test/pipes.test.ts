import { describe, expect, it } from 'vitest';
import { EventEmitter } from 'node:events';
import { guardPipes } from '../src/pipes.js';

class Exited extends Error {
  constructor(readonly code: number | undefined) {
    super('exited');
  }
}

function fakeProcess(exitCode?: number) {
  const stdout = new EventEmitter();
  const stderr = Object.assign(new EventEmitter(), { written: [] as string[], write(c: string) { this.written.push(c); return true; } });
  const proc = {
    stdout,
    stderr,
    exitCode,
    exit(code?: number): never {
      throw new Exited(code);
    },
  };
  guardPipes(proc);
  return { stdout, stderr };
}

function epipe(code: string): NodeJS.ErrnoException {
  return Object.assign(new Error(code), { code });
}

describe('guardPipes', () => {
  it('ends quietly on EPIPE, keeping the decided exit code', () => {
    const { stdout, stderr } = fakeProcess(2);
    expect(() => stdout.emit('error', epipe('EPIPE'))).toThrow(new Exited(2));
    expect(stderr.written).toEqual([]);
  });

  it('exits 0 on EPIPE before any exit code is decided', () => {
    const { stdout } = fakeProcess();
    try {
      stdout.emit('error', epipe('EPIPE'));
    } catch (e) {
      expect((e as Exited).code).toBe(0);
    }
  });

  it('reports any other stdout error once, without a stack, and exits 1', () => {
    const { stdout, stderr } = fakeProcess(0);
    try {
      stdout.emit('error', epipe('EIO'));
    } catch (e) {
      expect((e as Exited).code).toBe(1);
    }
    expect(stderr.written).toEqual(['aas: output stream failed (internal.unexpected)\n']);
  });

  it('exits on a stderr error with the decided code, or 1', () => {
    const decided = fakeProcess(3);
    try {
      decided.stderr.emit('error', epipe('EPIPE'));
    } catch (e) {
      expect((e as Exited).code).toBe(3);
    }
    const undecided = fakeProcess();
    try {
      undecided.stderr.emit('error', epipe('EPIPE'));
    } catch (e) {
      expect((e as Exited).code).toBe(1);
    }
  });
});
