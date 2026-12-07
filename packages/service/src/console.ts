import { randomBytes, timingSafeEqual } from 'node:crypto';
import { existsSync, readFileSync, realpathSync, statSync } from 'node:fs';
import type { IncomingMessage, Server, ServerResponse } from 'node:http';
import { createServer } from 'node:http';
import { extname, join, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { Json, KeyCustody } from '@aas/core';
import { AasFailure, describeError, diagnosticLine, toFailure } from '@aas/core';
import { RP_ID, closeServer, listenLoopback, readJson, send, sessionHeader } from '@aas/sentinel';

/**
 * The console for the whole machine (aas docs/console-plan.md): one local page, served by the leading node of the
 * host, showing every project the Sentinel serves. It decides nothing itself: what it shows comes from each project's
 * Sentinel, and each project checks and records its own decisions, routine ones without a passkey and the rest with one.
 * The page is the web app in packages/console, built to plain files (`app`). It follows the rules of every local page
 * AAS serves: loopback only, a one-time link into a session, scripts, styles and fonts from itself alone (the one
 * style element a library adds at run time carries this page's nonce), requests to itself only, nothing from outside.
 * The session is never a cookie (browsers send localhost cookies to every port): the link hands its id to the page in
 * the URL's fragment, which no server sees; the page keeps it for the tab and sends it in a header.
 */
export type ConsoleOptions = {
  /** Everything the page shows, gathered from the projects and the machine when asked. */
  readonly data: () => Promise<Json>;
  /** The built console (packages/console's dist): the one beside this package unless told otherwise. */
  readonly app?: string;
  /** Setting the machine up (setup.ts): find agents, connect one, list folders, make a project, register a passkey. */
  readonly setup?: (op: string, args: { readonly [k: string]: Json }) => Promise<Json>;
  /** A project's challenge for one decision on its pending requests (its Sentinel makes it). */
  readonly challenge?: (project: string, requestIds: readonly string[], decision: 'approve' | 'deny', shown?: readonly string[]) => Json;
  /** Passes a passkey's answer to the project, which checks it against `origin` and records the decision. */
  readonly decide?: (project: string, requestIds: readonly string[], body: Record<string, unknown>, origin: string) => Json;
  /**
   * Starts work in a project, answers a routine request there (no passkey: the project refuses any other), or stops a
   * group there. The project records what it decides as through the console.
   */
  readonly act?: (project: string, op: 'start' | 'answer' | 'stop-group', args: Record<string, Json>) => Json;
  /** One file's text before and after an attempt, when the person opens its diff. */
  readonly diff?: (project: string, attempt: string, path: string) => Json;
  /** Shares a project's library: what it holds, the challenge for a release, and the release endorsed with a passkey. */
  readonly library?: (project: string, op: 'prep' | 'challenge' | 'publish', args: Record<string, Json>, origin: string) => Json;
  /** The Sentinel's keys: the console signs only the proof that it is the one listening (`ui.listener`). */
  readonly custody: KeyCustody;
  readonly nowMs?: () => number;
};

const LINK_TTL_MS = 5 * 60_000;
// A working day while the tab is open (the page asks for its data at least once a minute, even in the background);
// ten minutes after it is closed. Setup can take a while (installing an agent, finding a key), so it outlives that.
export const CONSOLE_SESSION_MS = 12 * 60 * 60_000;
export const CONSOLE_IDLE_MS = 10 * 60_000;

/** Where the built console is: beside this package, in the repository and in a release alike. */
export const CONSOLE_APP = fileURLToPath(new URL('../../console/dist/', import.meta.url));

/** The page's policy: its own scripts, styles, fonts and images, and the one run-time style element under its nonce. */
export function appPolicy(nonce: string): string {
  return `default-src 'none'; script-src 'self'; style-src 'self' 'nonce-${nonce}'; font-src 'self'; img-src 'self'; connect-src 'self'; form-action 'none'; frame-ancestors 'none'; base-uri 'none'`;
}

const TYPES: Readonly<Record<string, string>> = {
  '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.woff2': 'font/woff2', '.svg': 'image/svg+xml', '.png': 'image/png', '.ico': 'image/x-icon',
};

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

  /** The built page, its nonce given to the one run-time style element (packages/console src/main.tsx). */
  private page(nonce: string): string {
    const index = join(this.o.app ?? CONSOLE_APP, 'index.html');
    if (!existsSync(index)) throw new AasFailure('unavailable.sentinel', 'The console is not built: run pnpm build.', {});
    return readFileSync(index, 'utf8').replace('<head>', `<head>\n    <meta name="aas-nonce" content="${nonce}" />`);
  }

  /** A file of the built page, by its path under /console/: only a known kind, only inside the build, never above it. */
  private asset(rel: string): string | undefined {
    if (!/^[A-Za-z0-9._/-]{1,200}$/.test(rel) || rel.split('/').some((p) => p === '' || p === '.' || p === '..') || !Object.hasOwn(TYPES, extname(rel))) return undefined;
    const root = this.o.app ?? CONSOLE_APP;
    if (!existsSync(join(root, rel))) return undefined;
    const real = realpathSync(join(root, rel));
    const base = realpathSync(root);
    return real.startsWith(base.endsWith(sep) ? base : `${base}${sep}`) && statSync(real).isFile() ? real : undefined;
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
      // Setting the machine up: its steps take no project, and a key sent here goes only to the Sentinel's agent setup.
      if (url.pathname === '/setup' && this.o.setup !== undefined) {
        const op = typeof body.op === 'string' ? body.op : '';
        const args = Object.fromEntries(Object.entries(body).filter(([k]) => k !== 'op')) as { readonly [k: string]: Json };
        send(res, 200, 'application/json', JSON.stringify({ ok: true, data: await this.o.setup(op, args) }));
        return;
      }
      if ((url.pathname === '/start' || url.pathname === '/stop') && this.o.act !== undefined) {
        if (project === '') throw new AasFailure('usage.invalid_argument', 'Name the project.', {});
        const args = url.pathname === '/stop' ? { group: typeof body.group === 'string' ? body.group : '' }
          : { group: typeof body.group === 'string' ? body.group : '', ...(typeof body.hours === 'number' ? { hours: body.hours } : {}), ...(typeof body.budget === 'string' ? { budget: body.budget } : {}) };
        send(res, 200, 'application/json', JSON.stringify({ ok: true, data: this.o.act(project, url.pathname === '/stop' ? 'stop-group' : 'start', args) }));
        return;
      }
      // A routine request answered without a passkey, under the same session and origin checks as a start.
      if (url.pathname === '/answer' && this.o.act !== undefined) {
        const decision = body.decision === 'approve' || body.decision === 'deny' ? body.decision : undefined;
        if (project === '' || typeof body.request !== 'string' || decision === undefined) throw new AasFailure('usage.invalid_argument', 'Name the project, the request and the decision.', {});
        send(res, 200, 'application/json', JSON.stringify({ ok: true, data: this.o.act(project, 'answer', { request: body.request, decision }) }));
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
      send(res, 200, 'text/html; charset=utf-8', this.page(nonce), { 'content-security-policy': appPolicy(nonce) });
      return;
    }
    if (url.pathname.startsWith('/console/')) {
      // The page's own files (scripts, styles, fonts, its icon): no data, so no session, like the page.
      const file = this.asset(url.pathname.slice('/console/'.length));
      if (file === undefined) {
        send(res, 404, 'text/plain', 'Not found.');
        return;
      }
      send(res, 200, TYPES[extname(file)] ?? 'application/octet-stream', readFileSync(file));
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
