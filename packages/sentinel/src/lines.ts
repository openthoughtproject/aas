import type { Readable, Writable } from 'node:stream';
import type { Json } from '@aas/core';
import { AasFailure, canonicalise, strictParse, toFailure } from '@aas/core';

/**
 * The wire format of the control socket and the gateway: one strict, canonical JSON document per line,
 * at most `MAX_LINE` bytes. A request is `{"id","op",...}`; a reply is `{"id","ok":true,"data"}` or
 * `{"id","ok":false,"error":{code,message}}`. A line that is too long or not strict JSON ends the stream.
 */

export const MAX_LINE = 64 * 1024;

export type Request = { readonly id: string; readonly op: string; readonly [key: string]: Json };
export type Handler = (request: Request) => Promise<Json> | Json;

function reply(out: Writable, id: string, result: { ok: true; data: Json } | { ok: false; error: Json }): void {
  out.write(`${canonicalise({ id, ...result })}\n`);
}

export type Limits = {
  /** Requests waiting or running at once; past this, reading pauses until they finish. */
  readonly maxInFlight: number;
  /** Requests per second, refilled continuously; past this, requests are refused unrun. */
  readonly perSecond: number;
};

export const DEFAULT_LIMITS: Limits = { maxInFlight: 16, perSecond: 50 };

/**
 * Serves requests from one stream until it ends. Each request is answered when it finishes, matched by its
 * id, so one that waits (a tool call waiting for a human) never holds the others. A slow reader or a flood
 * cannot grow the Sentinel's memory: reading pauses while too many requests are in flight or the reply
 * buffer is full, and requests over the rate are refused without running.
 */
/**
 * What a server is told of each refusal, to record it (ASVS V16.3): the op, the reason code, and for an error no
 * one expected, the error itself. A burst over the rate is reported once, when it starts.
 */
export type Refusal = { readonly op: string; readonly code: string; readonly unexpected?: unknown };

export function serveLines(input: Readable, output: Writable, handle: Handler, onClose: () => void = () => undefined, limits: Limits = DEFAULT_LIMITS, onRefusal: (r: Refusal) => void = () => undefined): void {
  let buffer = '';
  let limited = false;
  const refused = (r: Refusal): void => {
    try {
      onRefusal(r);
    } catch {
      // Recording a refusal never changes the reply.
    }
  };
  let inFlight = 0;
  let allowance = limits.perSecond;
  let last = Date.now();
  const stop = (): void => {
    input.destroy();
    onClose();
  };
  const settle = (): void => {
    if (inFlight < limits.maxInFlight && !output.writableNeedDrain) input.resume();
  };
  output.on('drain', settle);
  input.setEncoding('utf8');
  input.on('data', (chunk: string) => {
    buffer += chunk;
    for (let nl = buffer.indexOf('\n'); nl >= 0; nl = buffer.indexOf('\n')) {
      const line = buffer.slice(0, nl);
      buffer = buffer.slice(nl + 1);
      let request: Request;
      try {
        const parsed = strictParse(line, { maxBytes: MAX_LINE, maxDepth: 32, maxStringLength: MAX_LINE, maxMembers: 256 });
        if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed) || typeof parsed.id !== 'string' || typeof parsed.op !== 'string') {
          throw new AasFailure('usage.invalid_argument', 'A request is an object with a string id and op.', {});
        }
        request = parsed as Request;
      } catch {
        refused({ op: '', code: 'usage.invalid_argument' });
        reply(output, '', { ok: false, error: { code: 'usage.invalid_argument', message: 'Not a valid request line.' } });
        stop();
        return;
      }
      const now = Date.now();
      allowance = Math.min(limits.perSecond, allowance + ((now - last) / 1000) * limits.perSecond);
      last = now;
      if (allowance < 1) {
        if (!limited) refused({ op: request.op, code: 'denied.rate_limited' });
        limited = true;
        reply(output, request.id, { ok: false, error: { code: 'denied.rate_limited', message: 'Too many requests; slow down.' } });
        continue;
      }
      limited = false;
      allowance -= 1;
      inFlight += 1;
      if (inFlight >= limits.maxInFlight) input.pause();
      void (async () => {
        try {
          reply(output, request.id, { ok: true, data: await handle(request) });
        } catch (e) {
          const f = toFailure(e);
          if (/^(denied|integrity)\./.test(f.code) || f.code === 'internal.unexpected') refused({ op: request.op, code: f.code, ...(f.code === 'internal.unexpected' ? { unexpected: e } : {}) });
          reply(output, request.id, { ok: false, error: { code: f.code, message: f.message } });
        }
        inFlight -= 1;
        if (output.writableNeedDrain) input.pause();
        else settle();
      })();
    }
    if (buffer.length > MAX_LINE) {
      reply(output, '', { ok: false, error: { code: 'usage.invalid_argument', message: 'A request line is too long.' } });
      stop();
    }
  });
  input.on('end', onClose);
  input.on('error', onClose);
}
