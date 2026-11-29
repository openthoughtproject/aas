import { randomBytes, timingSafeEqual } from 'node:crypto';
import type { IncomingMessage, Server, ServerResponse } from 'node:http';
import { createServer } from 'node:http';
import type { Json, KeyCustody } from '@aas/core';
import { AasFailure, describeError, diagnosticLine, toFailure } from '@aas/core';
import { RP_ID, closeServer, listenLoopback, policy, readJson, send, sessionHeader } from '@aas/sentinel';

/**
 * The console for the whole machine (aas docs/console-plan.md): one local page, served by the leading node of the
 * host, showing every project the Sentinel serves. It decides nothing itself: what it shows comes from each project's
 * Sentinel, and each project checks and records its own decisions. It follows the rules of every local page AAS
 * serves: loopback only, a one-time link into a session, one inline script and style under a nonce, requests to
 * itself only, no outside code, fonts or images. The session is never a cookie (browsers send localhost cookies to
 * every port): the link hands its id to the page in the URL's fragment, which no server sees; the page keeps it for
 * the tab and sends it in a header.
 */
export type ConsoleOptions = {
  /** Everything the page shows, gathered from the projects and the machine when asked. */
  readonly data: () => Promise<Json>;
  /** The page itself, given its nonce. */
  readonly page: (nonce: string) => string;
  /** A project's challenge for one decision on its pending requests (its Sentinel makes it). */
  readonly challenge?: (project: string, requestIds: readonly string[], decision: 'approve' | 'deny', shown?: readonly string[]) => Json;
  /** Passes a passkey's answer to the project, which checks it against `origin` and records the decision. */
  readonly decide?: (project: string, requestIds: readonly string[], body: Record<string, unknown>, origin: string) => Json;
  /** Starts work in a project (its requests come back to be approved), or stops a group there. */
  readonly act?: (project: string, op: 'start' | 'stop-group', args: Record<string, Json>) => Json;
  /** One file's text before and after an attempt, when the person opens its diff. */
  readonly diff?: (project: string, attempt: string, path: string) => Json;
  /** Shares a project's library: what it holds, the challenge for a release, and the release endorsed with a passkey. */
  readonly library?: (project: string, op: 'prep' | 'challenge' | 'publish', args: Record<string, Json>, origin: string) => Json;
  /** The Sentinel's keys: the console signs only the proof that it is the one listening (`ui.listener`). */
  readonly custody: KeyCustody;
  readonly nowMs?: () => number;
};

const LINK_TTL_MS = 5 * 60_000;
export const CONSOLE_SESSION_MS = 30 * 60_000;
export const CONSOLE_IDLE_MS = 10 * 60_000;

export class MachineConsole {
  private servers: (Server | undefined)[] = [];
  private port = 0;
  private readonly links = new Map<string, number>();
  private session: { readonly id: string; readonly expires: number; seen: number } | undefined;

  constructor(private readonly o: ConsoleOptions) {}

  private now(): number {
    return (this.o.nowMs ?? Date.now)();
  }

  get origin(): string {
    return `http://${RP_ID}:${String(this.port)}`;
  }

  /** Listens on one port on both loopback addresses; returns the origin. */
  async start(first = 0): Promise<string> {
    const bound = await listenLoopback(() => createServer((req, res) => {
      this.handle(req, res).catch((e: unknown) => {
        const f = toFailure(e);
        if (f.code === 'internal.unexpected') process.stderr.write(diagnosticLine('error', 'unexpected', { channel: 'console', ...describeError(e) }));
        // A refusal for want of a session says so, so the page can tell it apart from any other refusal.
        const signedOut = typeof f.details === 'object' && f.details !== null && !Array.isArray(f.details) && f.details.signedOut === true;
        send(res, f.code.startsWith('usage') ? 400 : 403, 'application/json', JSON.stringify({ ok: false, error: { code: f.code, message: f.message }, ...(signedOut ? { signedOut: true } : {}) }));
      });
    }), first);
    this.port = bound.port;
    this.servers = [bound.server, bound.server6];
    return this.origin;
  }

  async close(): Promise<void> {
    for (const s of this.servers) if (s !== undefined) await closeServer(s);
    this.servers = [];
  }

  /** A link that opens the console once, within five minutes. */
  link(): string {
    const now = this.now();
    for (const [k, v] of this.links) if (v < now) this.links.delete(k);
    const token = randomBytes(32).toString('base64url');
    this.links.set(token, now + LINK_TTL_MS);
    return `${this.origin}/console?t=${token}`;
  }

  /** Ends the console's session, as `aas sign-out` does for project pages. */
  endSession(): number {
    const had = this.session === undefined ? 0 : 1;
    this.session = undefined;
    return had;
  }

  private signedIn(req: IncomingMessage): boolean {
    const s = this.session;
    if (s === undefined) return false;
    const now = this.now();
    if (s.expires < now || now - s.seen > CONSOLE_IDLE_MS) {
      this.session = undefined;
      return false;
    }
    const sent = sessionHeader(req);
    if (sent === undefined || !timingSafeEqual(Buffer.from(sent), Buffer.from(s.id))) return false;
    s.seen = now;
    return true;
  }

  private async handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const url = new URL(String(req.url), this.origin);
    // Only this machine, by its own name: a page elsewhere that points a name at 127.0.0.1 is refused (DNS rebinding).
    if (req.headers.host !== `${RP_ID}:${String(this.port)}`) throw new AasFailure('denied.presence_invalid', 'The console answers only to its own address.', {});
    if (req.method === 'POST') {
      // A decision comes only from the console's own page, in its session.
      if (req.headers.origin !== this.origin) throw new AasFailure('denied.presence_invalid', 'The request did not come from the console.', {});
      if (!this.signedIn(req)) throw new AasFailure('denied.presence_invalid', 'Open the console with aas open.', { signedOut: true });
      const body = await readJson(req);
      const project = typeof body.project === 'string' ? body.project : '';
      if ((url.pathname === '/start' || url.pathname === '/stop') && this.o.act !== undefined) {
        if (project === '') throw new AasFailure('usage.invalid_argument', 'Name the project.', {});
        const args = url.pathname === '/stop' ? { group: typeof body.group === 'string' ? body.group : '' }
          : { group: typeof body.group === 'string' ? body.group : '', ...(typeof body.hours === 'number' ? { hours: body.hours } : {}), ...(typeof body.budget === 'string' ? { budget: body.budget } : {}) };
        send(res, 200, 'application/json', JSON.stringify({ ok: true, data: this.o.act(project, url.pathname === '/stop' ? 'stop-group' : 'start', args) }));
        return;
      }
      if (url.pathname === '/diff' && this.o.diff !== undefined) {
        if (project === '' || typeof body.attempt !== 'string' || typeof body.path !== 'string') throw new AasFailure('usage.invalid_argument', 'Name the project, the attempt and the file.', {});
        send(res, 200, 'application/json', JSON.stringify({ ok: true, data: this.o.diff(project, body.attempt, body.path) }));
        return;
      }
      if (url.pathname === '/library' && this.o.library !== undefined) {
        const op = body.op === 'prep' || body.op === 'challenge' || body.op === 'publish' ? body.op : undefined;
        if (project === '' || op === undefined) throw new AasFailure('usage.invalid_argument', 'Name the project and what to do with its library.', {});
        const args: Record<string, Json> = {};
        for (const k of ['version', 'credentialId', 'authenticatorData', 'clientDataJSON', 'signature']) if (typeof body[k] === 'string') args[k] = body[k];
        send(res, 200, 'application/json', JSON.stringify({ ok: true, data: this.o.library(project, op, args, this.origin) }));
        return;
      }
      const ids = Array.isArray(body.requestIds) && body.requestIds.every((x) => typeof x === 'string') ? body.requestIds : [];
      const decision = body.decision === 'approve' || body.decision === 'deny' ? body.decision : undefined;
      if (project === '' || ids.length === 0 || decision === undefined) throw new AasFailure('usage.invalid_argument', 'Name the project, the requests and the decision.', {});
      if (url.pathname === '/challenge' && this.o.challenge !== undefined) {
        const shown = Array.isArray(body.requestHashes) && body.requestHashes.every((x) => typeof x === 'string') ? body.requestHashes : undefined;
        send(res, 200, 'application/json', JSON.stringify({ ok: true, data: this.o.challenge(project, ids, decision, shown) }));
        return;
      }
      if (url.pathname === '/decide' && this.o.decide !== undefined) {
        send(res, 200, 'application/json', JSON.stringify({ ok: true, data: this.o.decide(project, ids, body, this.origin) }));
        return;
      }
      send(res, 404, 'text/plain', 'Not found.');
      return;
    }
    if (req.method !== 'GET') throw new AasFailure('usage.invalid_argument', 'The console takes GET and POST.', {});
    if (url.pathname === '/listener') {
      // The command line checks it is the Sentinel answering on this port, by asking it to sign its own challenge.
      const c = url.searchParams.get('c') ?? '';
      if (!/^[A-Za-z0-9_-]{43}$/.test(c)) throw new AasFailure('usage.invalid_argument', 'A listener challenge is 32 random bytes, base64url.', {});
      send(res, 200, 'application/json', JSON.stringify({ ok: true, data: { signature: this.o.custody.sign('ui.listener', { challenge: c, origin: this.origin }) } }));
      return;
    }
    if (url.pathname === '/console' && url.searchParams.has('t')) {
      const token = url.searchParams.get('t') ?? '';
      const expires = this.links.get(token);
      this.links.delete(token);
      if (expires === undefined || expires < this.now()) throw new AasFailure('denied.presence_invalid', 'This link has expired or was already used: run aas open again.', {});
      const id = randomBytes(32).toString('base64url');
      const now = this.now();
      this.session = { id, expires: now + CONSOLE_SESSION_MS, seen: now };
      // The fragment never reaches a server, nor a Referer; the page takes the id from it and drops it from the URL.
      send(res, 303, 'text/plain', '', { location: `/console#s=${id}` });
      return;
    }
    if (url.pathname === '/console') {
      // The page holds no data of its own: everything it shows comes from /data, which needs the session.
      const nonce = randomBytes(16).toString('base64url');
      send(res, 200, 'text/html; charset=utf-8', this.o.page(nonce), { 'content-security-policy': policy(nonce) });
      return;
    }
    if (!this.signedIn(req)) throw new AasFailure('denied.presence_invalid', 'Open the console with aas open.', { signedOut: true });
    if (url.pathname === '/data') {
      send(res, 200, 'application/json', JSON.stringify({ ok: true, data: await this.o.data() }));
      return;
    }
    send(res, 404, 'text/plain', 'Not found.');
  }
}
