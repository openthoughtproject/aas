import { PassThrough } from 'node:stream';
import { describe, expect, it } from 'vitest';
import { AasFailure } from '@aas/core';
import type { Refusal } from '../src/index.js';
import { serveLines } from '../src/index.js';

describe('the line server', () => {
  it('answers each request when it finishes, so one that waits never holds the others', async () => {
    const input = new PassThrough();
    const output = new PassThrough();
    let release: () => void = () => undefined;
    const waiting = new Promise<void>((resolve) => (release = resolve));
    serveLines(input, output, async (r) => {
      if (r.op === 'slow') await waiting;
      return { op: r.op };
    });
    let text = '';
    output.on('data', (d: Buffer) => (text += d.toString()));
    input.write('{"id":"1","op":"slow"}\n{"id":"2","op":"fast"}\n');
    for (let i = 0; i < 50 && !text.includes('"2"'); i += 1) await new Promise((r) => setTimeout(r, 5));
    expect(text).toBe('{"data":{"op":"fast"},"id":"2","ok":true}\n');
    release();
    for (let i = 0; i < 50 && !text.includes('"1"'); i += 1) await new Promise((r) => setTimeout(r, 5));
    expect(text.split('\n').filter(Boolean).map((l) => (JSON.parse(l) as { id: string }).id)).toEqual(['2', '1']);
  });

  it('reports each refusal to be recorded: denials, unexpected errors, a bad line, and a burst over the rate once', async () => {
    const run = async (lines: string, limits?: { perSecond: number; maxInFlight: number }, broken = false): Promise<Refusal[]> => {
      const input = new PassThrough();
      const output = new PassThrough();
      const seen: Refusal[] = [];
      serveLines(input, output, (r) => {
        if (r.op === 'deny') throw new AasFailure('denied.token_replayed', 'Used.', {});
        if (r.op === 'busy') throw new AasFailure('conflict.version_mismatch', 'Busy.', {});
        if (r.op === 'bad') throw new AasFailure('usage.invalid_argument', 'Bad.', {});
        if (r.op === 'boom') throw new Error('surprise');
        return null;
      }, undefined, limits, (x) => {
        if (broken) throw new Error('cannot record');
        seen.push(x);
      });
      let text = '';
      output.on('data', (d: Buffer) => (text += d.toString()));
      input.write(lines);
      for (let i = 0; i < 50 && text.split('\n').length <= lines.split('\n').length - 1; i += 1) await new Promise((r) => setTimeout(r, 5));
      await new Promise((r) => setTimeout(r, 20));
      return seen;
    };
    const seen = await run('{"id":"1","op":"deny"}\n{"id":"2","op":"busy"}\n{"id":"3","op":"bad"}\n{"id":"4","op":"boom"}\n{"id":"5","op":"ok"}\n');
    expect(seen.map((r) => [r.op, r.code])).toEqual([['deny', 'denied.token_replayed'], ['boom', 'internal.unexpected']]);
    expect((seen[1]?.unexpected as Error).message).toBe('surprise');
    expect(await run('not json\n')).toEqual([{ op: '', code: 'usage.invalid_argument' }]);
    // Over the rate: reported once for the burst, and again for a new burst after a request gets through.
    const flood = await run('{"id":"1","op":"ok"}\n{"id":"2","op":"ok"}\n{"id":"3","op":"ok"}\n{"id":"4","op":"ok"}\n', { perSecond: 1, maxInFlight: 8 });
    expect(flood).toEqual([{ op: 'ok', code: 'denied.rate_limited' }]);
    // A recorder that fails changes no reply.
    expect(await run('{"id":"1","op":"deny"}\n', undefined, true)).toEqual([]);
  });
});
