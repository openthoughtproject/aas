import { randomBytes } from 'node:crypto';
import { createServer } from 'node:http';
import type { IncomingMessage, Server, ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import type { DatabaseSync } from 'node:sqlite';
import type { Expectation, KeyCustody, Timestamp } from '@aas/core';
import { AasFailure, describeError, diagnosticLine, presenceChallenge, presenceChallengeFor, registerPasskey, signDecision, toFailure, verifyAssertion } from '@aas/core';
import { addPasskey, asLeader, attemptsEverStarted, passkey, passkeyCount, passkeys, approvedToAct, markHandled, recordDecisions, request, together } from '@aas/store';

/**
 * The local approval page (founder ruling, 2026-11-13; decision log §18). The CLI asks the Sentinel over the
 * control socket for a one-time link; the browser opens it, and the human confirms with a passkey (Touch ID,
 * a platform authenticator or a security key). It listens on loopback only and answers only to
 * `localhost:<its port>` (so a rebound DNS name gets nothing); a link works once and returns the page holding a
 * short session's id, which only its own script sends back (in a header, never a cookie, which every localhost port
 * would receive), and every POST must come from the page's own origin. The page loads
 * nothing from anywhere and runs only its own script.
 */

export const RP_ID = 'localhost';
/**
 * Lifetimes (ASVS V7.1, V7.3): a link works once within 5 minutes. A session for one approval or one registration
 * lasts 10 minutes. A console session lasts at most 30 minutes, and ends after 10 minutes without a request. Only one
 * session of each kind is open at a time: using a link ends the earlier session of its kind. Signing out, or the
 * Sentinel's `end-sessions`, ends sessions at once. Every decision still needs its own passkey proof.
 */
const LINK_TTL_MS = 5 * 60_000;
const SESSION_TTL_MS = 10 * 60_000;
export const CONSOLE_IDLE_MS = 10 * 60_000;
/** How long an approval to add a passkey may be used. */
export const ADD_PASSKEY_MS = 10 * 60_000;
const MAX_BODY = 16 * 1024;

type Kind = 'approve' | 'register' | 'console';
type Session = { readonly kind: Kind; readonly requestId?: string; readonly requestIds?: readonly string[]; readonly challenge: Buffer; readonly expires: number; seen: number };
type Link = { readonly kind: Kind; readonly requestId?: string; readonly requestIds?: readonly string[]; readonly expires: number };
/** The most requests one page shows to decide together: each is shown whole, so the page stays readable. */
export const MAX_TOGETHER = 8;
const CONSOLE_TTL_MS = 30 * 60_000;

/** What the console shows: read from the project, rendered as text only. */
export type ConsoleView = {
  readonly project: string;
  readonly pending: readonly { readonly id: string; readonly view: string; readonly requestedAt: string }[];
  readonly groups: readonly { readonly id: string; readonly completion: string; readonly state: string }[];
  readonly installs: readonly { readonly library: string; readonly revision: number; readonly at: string }[];
  readonly library: { readonly revision: number; readonly at: string | null };
};

const b64u = (b: Uint8Array) => Buffer.from(b).toString('base64url');
const fromB64u = (v: unknown, name: string): Buffer => {
  if (typeof v !== 'string' || !/^[A-Za-z0-9_-]{1,8192}$/.test(v)) throw new AasFailure('usage.invalid_argument', `The field ${name} is not base64url.`, { field: name });
  return Buffer.from(v, 'base64url');
};

export type PageOptions = {
  readonly db: DatabaseSync;
  readonly custody: KeyCustody;
  readonly now?: () => Timestamp;
  readonly requireUserVerification?: boolean;
  /** Told of each refusal (a used or expired link, another origin, a passkey that does not verify), to record it. */
  readonly onRefusal?: (code: string, path: string) => void;
  /** Told when a link opens a session, to record it (ASVS V16.3.1). */
  readonly onSession?: (kind: string) => void;
  /** The leader's term, so the page's writes are fenced (decision log §53); none on a single node. */
  readonly term?: () => number | undefined;
  /** What the console page shows (Phase 8); without it the console is not served. */
  readonly console?: () => ConsoleView;
  /**
   * How many passkeys the machine has that can still decide (decision log §84). A project with none of its own yet
   * may not enrol a first passkey while the machine has one: it would reach every project.
   */
  readonly machinePasskeys?: () => number;
};

/** The Sentinel's own pages share the console's look: system fonts, light and dark, nothing loaded from elsewhere. */
const PAGE_STYLE = String.raw`:root{--bg:#F5F5F7;--glow:rgba(94,86,240,.08);--panel:#fff;--sunk:#F0F0F3;--line:rgba(17,18,28,.1);--line-2:rgba(17,18,28,.16);--ink:#111219;--ink-2:#4A4D5B;--ink-3:#6B6E79;--accent:#5E56F0;--accent-2:#4B43DB;--accent-ink:#fff;--accent-soft:rgba(94,86,240,.1);--seal:#9B6A0E;color-scheme:light dark}@media (prefers-color-scheme:dark){:root{--bg:#08080B;--glow:rgba(124,117,255,.12);--panel:#111116;--sunk:#0C0C10;--line:rgba(255,255,255,.09);--line-2:rgba(255,255,255,.15);--ink:#EDEDF2;--ink-2:#A9AAB6;--ink-3:#7E7F8D;--accent:#8F89FF;--accent-2:#A6A1FF;--accent-ink:#0D0B22;--accent-soft:rgba(143,137,255,.14);--seal:#E7B956}}*{box-sizing:border-box}body{margin:0;min-height:100vh;background:radial-gradient(900px 420px at 50% -160px,var(--glow),transparent 70%) no-repeat,var(--bg);color:var(--ink);font:15px/1.55 -apple-system,BlinkMacSystemFont,"SF Pro Text","Segoe UI",system-ui,Roboto,sans-serif;-webkit-font-smoothing:antialiased}.brand{display:flex;align-items:center;gap:10px;max-width:46rem;margin:0 auto;padding:28px 20px 0;font-weight:700;font-size:15px;letter-spacing:-.01em}.brand svg{width:26px;height:26px;flex:none}.brand .m-o,.brand .m-c{fill:var(--accent)}.brand .m-i{fill:var(--panel)}.brand small{font-weight:500;color:var(--ink-3)}header,main{max-width:46rem;margin:0 auto;padding:0 20px}main{padding-bottom:48px}h1{font-size:28px;line-height:1.2;letter-spacing:-.025em;margin:20px 0 18px;text-wrap:balance}h2{font-size:15px;letter-spacing:-.01em;margin:30px 0 10px}h3{margin:0 0 8px;font:500 12.5px ui-monospace,"SF Mono",Menlo,monospace;color:var(--ink-3)}p{color:var(--ink-2);margin:6px 0}.label{display:flex;align-items:center;gap:8px;margin:0;padding:12px 16px 10px;font-size:11.5px;font-weight:650;letter-spacing:.04em;text-transform:uppercase;color:var(--ink-3);border-bottom:1px dashed var(--line-2)}.signed,article{position:relative;margin:0 0 16px;border-radius:16px;background:var(--panel);box-shadow:0 0 0 1px var(--line),0 8px 24px -10px rgba(0,0,0,.12);overflow:hidden}.signed::before,article::before{content:"";position:absolute;inset:0 0 auto 0;height:3px;background:linear-gradient(90deg,var(--accent),var(--seal))}article{padding:16px 18px 10px}pre{white-space:pre-wrap;word-break:break-word;margin:0;padding:16px 18px;font:15px/1.6 inherit;font-family:inherit;color:var(--ink)}article pre{padding:12px 14px;margin:0 0 12px;border-radius:12px;background:var(--sunk);box-shadow:inset 0 0 0 1px var(--line)}.hash{margin:0;padding:0 16px 14px;font:12px ui-monospace,"SF Mono",Menlo,monospace;color:var(--ink-3)}button{font:inherit;font-weight:600;height:42px;padding:0 20px;margin:0 8px 8px 0;border:0;border-radius:12px;cursor:pointer;background:var(--panel);color:var(--ink);box-shadow:0 0 0 1px var(--line-2),0 1px 2px rgba(0,0,0,.05);transition:transform .12s,box-shadow .15s}button:hover{box-shadow:0 0 0 1px var(--ink-3),0 2px 6px -2px rgba(0,0,0,.12)}button:active{transform:translateY(1px)}button.primary{background:linear-gradient(180deg,color-mix(in srgb,var(--accent) 88%,#fff),var(--accent));color:var(--accent-ink);box-shadow:inset 0 1px 0 rgba(255,255,255,.22),0 0 0 1px var(--accent-2),0 6px 18px -6px var(--accent)}#actions{margin-top:20px}:focus-visible{outline:2px solid var(--accent);outline-offset:3px}#status{margin-top:16px;font-weight:600;color:var(--ink)}#status:empty{display:none}table{border-collapse:collapse;width:100%;border-radius:14px;overflow:hidden;background:var(--panel);box-shadow:0 0 0 1px var(--line)}th,td{text-align:left;padding:10px 14px;border-bottom:1px solid var(--line);font-size:14px}th{font-size:12px;color:var(--ink-3);background:var(--sunk)}tr:last-child td{border-bottom:0}@media (prefers-reduced-motion:reduce){*{transition:none!important}}`;
const BRAND = '<div class="brand"><svg viewBox="0 0 28 28" aria-hidden="true" focusable="false"><rect class="m-o" width="28" height="28" rx="8.5"/><rect class="m-i" x="5.5" y="5.5" width="17" height="17" rx="5.5"/><rect class="m-c" x="10.25" y="10.25" width="7.5" height="7.5" rx="2.4"/></svg><span>AAS <small>Sentinel</small></span></div>';

export class ApprovalPage {
  private server: Server | undefined;
  private server6: Server | undefined;
  private port = 0;
  private readonly links = new Map<string, Link>();
  private readonly sessions = new Map<string, Session>();

  constructor(private readonly o: PageOptions) {}

  private asLeader(write: () => void): void {
    const term = this.o.term?.();
    if (term === undefined) write();
    else asLeader(this.o.db, term, write);
  }

  get origin(): string {
    return `http://${RP_ID}:${String(this.port)}`;
  }

  /**
   * Listens on the same port on both loopback addresses, since a browser may send `localhost` to either: a port
   * another process holds on `::1` could otherwise receive the link and the session. A port taken on `::1` is given
   * up for another; where `::1` cannot be listened on for any other reason (no IPv6 loopback), 127.0.0.1 alone is,
   * the only one a browser could reach. `first` is the port to try first (0: any), `tries` how many ports to try.
   */
  async start(first = 0, tries = 8): Promise<string> {
    const make = (): Server => createServer((req, res) => {
      this.handle(req, res).catch((e: unknown) => {
        const f = toFailure(e);
        // An error no one expected: one redacted line in the diagnostic log, never a stack (ASVS V16.3.4).
        if (f.code === 'internal.unexpected') process.stderr.write(diagnosticLine('error', 'unexpected', { channel: 'web', ...describeError(e) }));
        if (/^(denied|integrity)\./.test(f.code)) {
          try {
            this.o.onRefusal?.(f.code, new URL(String(req.url), 'http://x').pathname);
          } catch {
            // Recording a refusal never changes the reply.
          }
        }
        send(res, f.code.startsWith('usage') ? 400 : 403, 'application/json', JSON.stringify({ ok: false, error: { code: f.code, message: f.message } }));
      });
    });
    const bound = await listenLoopback(make, first, tries);
    this.port = bound.port;
    this.server = bound.server;
    this.server6 = bound.server6;
    return this.origin;
  }

  /**
   * A link that works once: for deciding one request, or several shown together with one passkey (decision log
   * §84), or for registering a passkey.
   */
  link(kind: Kind, requestId?: string | readonly string[]): string {
    if (kind === 'console' && this.o.console === undefined) throw new AasFailure('unavailable.sentinel', 'This Sentinel serves no console.', {});
    if (kind === 'approve') {
      const ids = requestId === undefined ? [] : typeof requestId === 'string' ? [requestId] : [...requestId];
      if (ids.length === 0 || ids.some((id) => request(this.o.db, id)?.decided !== false)) throw new AasFailure('usage.invalid_argument', 'There is no pending request with that id.', { requestId: ids.join(',') || null });
      if (ids.length > MAX_TOGETHER) throw new AasFailure('usage.invalid_argument', `At most ${String(MAX_TOGETHER)} requests are decided together.`, { count: ids.length });
      if (new Set(ids).size !== ids.length) throw new AasFailure('usage.invalid_argument', 'Each request is decided once.', {});
      this.prune();
      const token = b64u(randomBytes(32));
      this.links.set(token, { kind, requestIds: ids, expires: Date.now() + LINK_TTL_MS });
      return `${this.origin}/${kind}?t=${token}`;
    }
    if (typeof requestId !== 'string' && requestId !== undefined) throw new AasFailure('usage.invalid_argument', 'Name one request.', {});
    // Another passkey only with an approval from one already registered (`requestId`: an approved `passkey add`).
    if (kind === 'register' && requestId !== undefined) {
      if (!approvedToAct(this.o.db, 'passkey add', this.addSince()).some((r) => r.id === requestId)) throw new AasFailure('denied.presence_invalid', 'Adding a passkey needs an approved request: aas add-passkey, then approve it.', { requestId });
    } else {
      if (kind === 'register' && (passkeyCount(this.o.db) > 0 || (this.o.machinePasskeys?.() ?? 0) > 0)) throw new AasFailure('conflict.version_mismatch', 'A passkey is already registered; adding another needs an approval: aas add-passkey.', {});
      // Until a passkey exists, anything running as the human could enrol its own; so enrolment is part of
      // setup and closes once any attempt has run (Phase 3 gate review).
      if (kind === 'register' && attemptsEverStarted(this.o.db)) throw new AasFailure('denied.mode_not_permitted', 'The first passkey is registered during setup, before any agent runs.', {});
    }
    this.prune();
    const token = b64u(randomBytes(32));
    this.links.set(token, { kind, ...(requestId === undefined ? {} : { requestId }), expires: Date.now() + LINK_TTL_MS });
    return `${this.origin}/${kind}?t=${token}`;
  }

  /** Forgets links and sessions that have expired. */
  private prune(): void {
    const now = Date.now();
    for (const [k, v] of this.links) if (v.expires < now) this.links.delete(k);
    for (const [k, v] of this.sessions) if (this.over(v, now)) this.sessions.delete(k);
  }

  /** Past its lifetime, or (a console session) idle too long. */
  private over(s: Session, now: number): boolean {
    return s.expires < now || (s.kind === 'console' && now - s.seen > CONSOLE_IDLE_MS);
  }

  /** A one-time session has done its one thing: the browser forgets anything the page kept (ASVS V14.3.1). */
  private ended(): Record<string, string> {
    return { 'clear-site-data': '"storage"' };
  }

  /** An approval to add a passkey lasts ten minutes from its decision (Phase 10 review). */
  private addSince(): string {
    const now = (this.o.now ?? (() => new Date().toISOString() as Timestamp))();
    return new Date(Date.parse(now) - ADD_PASSKEY_MS).toISOString();
  }

  /** Ends every open session at once (the Sentinel's `end-sessions`); returns how many there were. */
  endSessions(): number {
    const n = this.sessions.size;
    this.sessions.clear();
    return n;
  }


  private expect(challenge: Buffer, origin = this.origin): Expectation {
    return { origin, rpId: RP_ID, challenge, requireUserVerification: this.o.requireUserVerification ?? true };
  }

  /**
   * For the machine's console (aas docs/console-plan.md): the challenge for one decision on these pending requests,
   * and the passkeys that may answer it. The console shows the requests; this project alone checks the answer.
   */
  challengeFor(requestIds: readonly string[], decision: 'approve' | 'deny', hashes?: readonly string[]): { readonly challenge: string; readonly allow: readonly string[]; readonly rpId: string } {
    if (requestIds.length === 0 || requestIds.length > MAX_TOGETHER) throw new AasFailure('usage.invalid_argument', `Decide 1 to ${String(MAX_TOGETHER)} requests at a time.`, {});
    const shown = requestIds.map((requestId, i) => {
      const pending = request(this.o.db, requestId);
      if (pending === undefined || pending.decided) throw new AasFailure('conflict.version_mismatch', 'That request is no longer pending.', { requestId });
      // When the console says what it showed, each request must still be exactly that.
      if (hashes !== undefined && hashes[i] !== pending.hash) throw new AasFailure('conflict.version_mismatch', 'That request is not what the console showed: look again.', { requestId });
      return { requestId, requestHash: pending.hash };
    });
    return { challenge: b64u(presenceChallengeFor(shown, decision)), allow: this.allow(), rpId: RP_ID };
  }

  /**
   * Records a decision the machine's console carried: checked here, exactly as on this page, against the console's
   * origin, which the host gives (never the browser).
   */
  decideFromConsole(requestIds: readonly string[], body: Record<string, unknown>, origin: string): 'approve' | 'deny' {
    if (!/^http:\/\/localhost:\d{1,5}$/.test(origin)) throw new AasFailure('usage.invalid_argument', 'The console is on this machine.', {});
    const now = (this.o.now ?? (() => new Date().toISOString() as Timestamp))();
    return this.decide(requestIds, body, now, origin);
  }

  /**
   * The session a request carries: its id in the `x-aas-session` header, which only this page's own script can send.
   * Never a cookie: browsers send localhost cookies to every port, so a server on another port would receive it
   * (security review of the console).
   */
  private session(req: IncomingMessage, kind: Kind): [string, Session] {
    const id = sessionHeader(req);
    const s = id === undefined ? undefined : this.sessions.get(id);
    const now = Date.now();
    if (id === undefined || s === undefined || s.kind !== kind || this.over(s, now)) throw new AasFailure('denied.presence_invalid', 'No valid session: open a new link from the CLI.', {});
    s.seen = now;
    return [id, s];
  }

  private async handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    if (req.headers.host !== `${RP_ID}:${String(this.port)}`) {
      // A request for another name (a rebound DNS name, say) is refused and recorded (ASVS V16.3.3).
      try {
        this.o.onRefusal?.('denied.wrong_host', new URL(String(req.url), 'http://x').pathname);
      } catch {
        // Recording it never changes the reply.
      }
      send(res, 421, 'text/plain', 'Wrong host.');
      return;
    }
    const url = new URL(String(req.url), this.origin);
    // Signing out: from the page's own origin, it ends the session it names.
    if (url.pathname === '/logout' && req.method === 'POST') {
      if (req.headers.origin !== this.origin) throw new AasFailure('denied.presence_invalid', 'The request did not come from the approval page.', {});
      const id = sessionHeader(req);
      if (id !== undefined) this.sessions.delete(id);
      // The browser forgets anything the page kept (ASVS V14.3.1).
      send(res, 200, 'application/json', JSON.stringify({ ok: true, data: { signedOut: true } }), this.ended());
      return;
    }
    // The listener challenge: the CLI checks it is the Sentinel answering on this port, not something
    // else that took it, by asking for a signature by the Sentinel's key over its own random challenge.
    if (url.pathname === '/listener' && req.method === 'GET') {
      const c = url.searchParams.get('c') ?? '';
      if (!/^[A-Za-z0-9_-]{43}$/.test(c)) throw new AasFailure('usage.invalid_argument', 'A listener challenge is 32 random bytes, base64url.', {});
      send(res, 200, 'application/json', JSON.stringify({ ok: true, data: { signature: this.o.custody.sign('ui.listener', { challenge: c, origin: this.origin }) } }));
      return;
    }
    const kind = url.pathname === '/approve' ? 'approve' : url.pathname === '/register' ? 'register' : url.pathname === '/console' ? 'console' : undefined;
    if (kind === undefined) {
      send(res, 404, 'text/plain', 'Not found.');
      return;
    }
    if (req.method === 'GET') {
      const token = url.searchParams.get('t');
      if (token !== null) {
        const link = this.links.get(token);
        this.links.delete(token);
        if (link?.kind !== kind || link.expires < Date.now()) throw new AasFailure('denied.presence_invalid', 'This link has expired or was already used.', {});
        try {
          this.o.onSession?.(kind);
        } catch {
          // Recording it never stops the sign-in.
        }
        // One session of each kind at a time: the earlier one ends.
        for (const [k, v] of this.sessions) if (v.kind === kind) this.sessions.delete(k);
        const sessionId = b64u(randomBytes(32));
        const now = Date.now();
        const session: Session = { kind, ...(link.requestId === undefined ? {} : { requestId: link.requestId }), ...(link.requestIds === undefined ? {} : { requestIds: link.requestIds }), challenge: randomBytes(32), expires: now + (kind === 'console' ? CONSOLE_TTL_MS : SESSION_TTL_MS), seen: now };
        this.sessions.set(sessionId, session);
        // The page comes back at once, holding its session id for its own script to send; the link is spent, so the
        // page lasts as long as the tab (a reload needs a new link).
        const nonce = b64u(randomBytes(16));
        // The policy is a header too: a meta tag cannot forbid framing.
        send(res, 200, 'text/html; charset=utf-8', this.page(session, nonce, sessionId), { 'content-security-policy': policy(nonce) });
        return;
      }
      // Without the link, only with the session's header (which a navigation cannot send; a reload needs a new link).
      const [sid, s] = this.session(req, kind);
      const nonce = b64u(randomBytes(16));
      send(res, 200, 'text/html; charset=utf-8', this.page(s, nonce, sid), { 'content-security-policy': policy(nonce) });
      return;
    }
    if (req.method !== 'POST') {
      send(res, 405, 'text/plain', 'Method not allowed.');
      return;
    }
    if (req.headers.origin !== this.origin) throw new AasFailure('denied.presence_invalid', 'The request did not come from the approval page.', {});
    const [sessionId, s] = this.session(req, kind);
    const body = await readJson(req);
    const now = (this.o.now ?? (() => new Date().toISOString() as Timestamp))();
    // The console stays open for more decisions: each one carries its own passkey proof.
    if (kind === 'console') {
      const decided = this.decide([typeof body.requestId === 'string' ? body.requestId : ''], body, now);
      send(res, 200, 'application/json', JSON.stringify({ ok: true, data: { decided } }));
      return;
    }
    this.sessions.delete(sessionId);
    if (kind === 'register') {
      const cred = registerPasskey(fromB64u(body.attestationObject, 'attestationObject'), fromB64u(body.clientDataJSON, 'clientDataJSON'), this.expect(s.challenge));
      const added = s.requestId;
      if (added === undefined && (passkeyCount(this.o.db) > 0 || (this.o.machinePasskeys?.() ?? 0) > 0)) throw new AasFailure('conflict.version_mismatch', 'A passkey is already registered.', {});
      if (added !== undefined && !approvedToAct(this.o.db, 'passkey add', this.addSince()).some((r) => r.id === added)) throw new AasFailure('denied.presence_invalid', 'That approval to add a passkey has been used.', { requestId: added });
      // One transaction: an approval to add a passkey is used once, by the passkey it added.
      this.asLeader(() => {
        together(this.o.db, () => {
          addPasskey(this.o.db, cred, now);
          if (added !== undefined) markHandled(this.o.db, added, now);
        });
      });
      send(res, 200, 'application/json', JSON.stringify({ ok: true, data: { registered: cred.id } }), this.ended());
      return;
    }
    send(res, 200, 'application/json', JSON.stringify({ ok: true, data: { decided: this.decide(s.requestIds ?? [], body, now) } }), this.ended());
  }

  /**
   * Records one decision on the pending requests shown, proven by one passkey assertion over exactly those requests
   * (each with its hash) and that decision. If any of them is no longer pending, none is decided.
   */
  private decide(requestIds: readonly string[], body: Record<string, unknown>, now: Timestamp, origin = this.origin): 'approve' | 'deny' {
    const decisionValue = body.decision;
    if (decisionValue !== 'approve' && decisionValue !== 'deny') throw new AasFailure('usage.invalid_argument', 'A decision is approve or deny.', {});
    if (requestIds.length === 0) throw new AasFailure('usage.invalid_argument', 'There is nothing to decide here.', {});
    const shown = requestIds.map((requestId) => {
      const pending = request(this.o.db, requestId);
      if (pending === undefined || pending.decided) throw new AasFailure('conflict.version_mismatch', 'That request is no longer pending.', { requestId });
      return { requestId, requestHash: pending.hash };
    });
    const credentialId = typeof body.credentialId === 'string' ? body.credentialId : '';
    const cred = passkey(this.o.db, credentialId);
    if (cred === undefined) throw new AasFailure('denied.presence_invalid', 'That passkey is not registered here.', {});
    const authenticatorData = fromB64u(body.authenticatorData, 'authenticatorData');
    const clientDataJSON = fromB64u(body.clientDataJSON, 'clientDataJSON');
    const signature = fromB64u(body.signature, 'signature');
    const signCount = verifyAssertion(cred, { credentialId, authenticatorData, clientDataJSON, signature }, this.expect(presenceChallengeFor(shown, decisionValue), origin));
    const records = shown.map((r) => signDecision({ ...r, decision: decisionValue, decidedAt: now, credentialId, signCount }, this.o.custody));
    // The passkey's own proof is kept beside each Sentinel signature, with the set it covered, so presence can be
    // checked independently.
    const proof = { credentialId, authenticatorData: b64u(authenticatorData), clientDataJSON: b64u(clientDataJSON), signature: b64u(signature), origin, rpId: RP_ID, ...(shown.length > 1 ? { requests: shown } : {}) };
    this.asLeader(() => {
      recordDecisions(this.o.db, records, proof);
    });
    return decisionValue;
  }

  /** What the page shows: each request whole, in order, and the challenge for one decision on all of them. */
  private approveData(requestIds: readonly string[]): Record<string, unknown> {
    const shown = requestIds.map((requestId) => {
      const pending = request(this.o.db, requestId);
      if (pending === undefined) throw new AasFailure('conflict.version_mismatch', 'That request no longer exists.', { requestId });
      return { requestId, requestHash: pending.hash, view: pending.request.view };
    });
    const challenge = (d: 'approve' | 'deny') => b64u(presenceChallengeFor(shown, d));
    return { kind: 'approve', rpId: RP_ID, allow: this.allow(), requests: shown.map((r) => ({ view: r.view, requestHash: r.requestHash })), challenges: { approve: challenge('approve'), deny: challenge('deny') } };
  }

  /** The registered passkeys' ids, so the browser offers them whether or not they are discoverable. */
  private allow(): string[] {
    return passkeys(this.o.db).filter((p) => p.revokedAt === null).map((p) => p.id);
  }

  /** The page: the data as JSON inside the page, rendered with textContent only, and one inline script. */
  private page(s: Session, nonce: string, session: string): string {
    if (s.kind === 'console') return this.consolePage(nonce, session);
    const data = { ...(s.kind === 'register' ? { kind: 'register', challenge: b64u(s.challenge), rpId: RP_ID } : this.approveData(s.requestIds ?? [])), session };
    const json = JSON.stringify(data).replace(/</g, '\\u003c');
    return `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<meta http-equiv="Content-Security-Policy" content="${policy(nonce).replace(" frame-ancestors 'none';", "")}">
<title>AAS approval</title>
<style nonce="${nonce}">${PAGE_STYLE}</style>
</head><body>${BRAND}<main>
<h1 id="title"></h1><div id="views"></div>
<div id="actions"></div><p id="status" role="status" aria-live="polite"></p>
</main>
<script type="application/json" id="data">${json}</script>
<script nonce="${nonce}">
const d = JSON.parse(document.getElementById('data').textContent);
const bytes = (s) => Uint8Array.from(atob(s.replace(/-/g, '+').replace(/_/g, '/')), (c) => c.charCodeAt(0));
const text = (b) => btoa(String.fromCharCode(...new Uint8Array(b))).replace(/\\+/g, '-').replace(/\\//g, '_').replace(/=+$/, '');
const status = (m) => { document.getElementById('status').textContent = m; };
history.replaceState(null, '', location.pathname);
const post = (body) => fetch(location.pathname, { method: 'POST', headers: { 'content-type': 'application/json', 'x-aas-session': d.session }, body: JSON.stringify(body) }).then((r) => r.json());
const button = (label, run, primary) => { const b = document.createElement('button'); b.type = 'button'; b.textContent = label; if (primary) b.className = 'primary'; b.addEventListener('click', run); document.getElementById('actions').append(b); };
if (d.kind === 'register') {
  document.getElementById('title').textContent = 'Register a passkey for AAS';
  button('Register passkey', async () => {
    const c = await navigator.credentials.create({ publicKey: { challenge: bytes(d.challenge), rp: { id: d.rpId, name: 'AAS' }, user: { id: bytes(d.challenge).slice(0, 16), name: 'aas', displayName: 'AAS' }, pubKeyCredParams: [{ type: 'public-key', alg: -7 }], attestation: 'none', authenticatorSelection: { userVerification: 'required', residentKey: 'preferred' } } });
    const r = await post({ attestationObject: text(c.response.attestationObject), clientDataJSON: text(c.response.clientDataJSON) });
    status(r.ok ? 'Registered. You can close this page.' : r.error.message);
  }, true);
} else {
  const many = d.requests.length > 1;
  document.getElementById('title').textContent = many ? 'Approve these ' + d.requests.length + ' actions?' : 'Approve this action?';
  d.requests.forEach((r, i) => {
    if (many) { const h = document.createElement('h2'); h.textContent = (i + 1) + ' of ' + d.requests.length; document.getElementById('views').append(h); }
    const box = document.createElement('section'); box.className = 'signed';
    const label = document.createElement('p'); label.className = 'label'; label.textContent = 'Exactly what your passkey signs';
    const pre = document.createElement('pre'); pre.textContent = r.view;
    const p = document.createElement('p'); p.className = 'hash'; p.textContent = 'Request ' + r.requestHash.slice(0, 16);
    box.append(label, pre, p); document.getElementById('views').append(box);
  });
  for (const decision of ['approve', 'deny']) button(decision === 'approve' ? (many ? 'Approve all' : 'Approve') : (many ? 'Deny all' : 'Deny'), async () => {
    const a = await navigator.credentials.get({ publicKey: { challenge: bytes(d.challenges[decision]), rpId: d.rpId, userVerification: 'required', allowCredentials: d.allow.map((id) => ({ type: 'public-key', id: bytes(id) })) } });
    const r = await post({ decision, credentialId: a.id, authenticatorData: text(a.response.authenticatorData), clientDataJSON: text(a.response.clientDataJSON), signature: text(a.response.signature) });
    status(r.ok ? (decision === 'approve' ? 'Approved.' : 'Denied.') + ' You can close this page.' : r.error.message);
  }, decision === 'approve');
}
</script></body></html>`;
  }

  /**
   * The console (Phase 8): what is waiting for you, the groups, the libraries installed and the living
   * library, rendered as text only from data inside the page. Every decision asks for your passkey over
   * exactly that request and decision.
   */
  private consolePage(nonce: string, session: string): string {
    const v = (this.o.console as () => ConsoleView)();
    const challenge = (id: string, d: 'approve' | 'deny') => b64u(presenceChallenge(id, request(this.o.db, id)?.hash ?? '', d));
    const data = { ...v, session, rpId: RP_ID, allow: this.allow(), pending: v.pending.map((p) => ({ ...p, challenges: { approve: challenge(p.id, 'approve'), deny: challenge(p.id, 'deny') } })) };
    const json = JSON.stringify(data).replace(/</g, '\\u003c');
    return `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<meta http-equiv="Content-Security-Policy" content="${policy(nonce).replace(" frame-ancestors 'none';", "")}">
<title>AAS console</title>
<style nonce="${nonce}">${PAGE_STYLE}</style>
</head><body>${BRAND}
<header><h1 id="title">AAS console</h1></header>
<main>
<section aria-labelledby="h-pending"><h2 id="h-pending">Waiting for you</h2><div id="pending"></div></section>
<section aria-labelledby="h-groups"><h2 id="h-groups">Groups</h2><div id="groups"></div></section>
<section aria-labelledby="h-installs"><h2 id="h-installs">Libraries installed</h2><div id="installs"></div></section>
<section aria-labelledby="h-library"><h2 id="h-library">Living library</h2><p id="library"></p></section>
<p id="status" role="status" aria-live="polite"></p>
<p><button type="button" id="signout">Sign out</button></p>
</main>
<script type="application/json" id="data">${json}</script>
<script nonce="${nonce}">
const d = JSON.parse(document.getElementById('data').textContent);
history.replaceState(null, '', location.pathname);
const el = (tag, text) => { const e = document.createElement(tag); if (text !== undefined) e.textContent = text; return e; };
document.getElementById('signout').addEventListener('click', async () => {
  await fetch('/logout', { method: 'POST', headers: { 'x-aas-session': d.session } });
  document.querySelector('main').replaceChildren(el('p', 'Signed out. Open a new link from the command line to come back.'));
});
const bytes = (s) => Uint8Array.from(atob(s.replace(/-/g, '+').replace(/_/g, '/')), (c) => c.charCodeAt(0));
const b64 = (b) => btoa(String.fromCharCode(...new Uint8Array(b))).replace(/\\+/g, '-').replace(/\\//g, '_').replace(/=+$/, '');
const status = (m) => { document.getElementById('status').textContent = m; };
const table = (where, heads, rows) => { if (rows.length === 0) { where.append(el('p', 'None.')); return; } const t = el('table'); const h = el('tr'); for (const x of heads) { const th = el('th', x); th.scope = 'col'; h.append(th); } t.append(h); for (const r of rows) { const tr = el('tr'); for (const x of r) tr.append(el('td', String(x))); t.append(tr); } where.append(t); };
document.getElementById('title').textContent = 'AAS console: ' + d.project;
const pending = document.getElementById('pending');
if (d.pending.length === 0) pending.append(el('p', 'Nothing is waiting for you.'));
for (const p of d.pending) {
  const box = el('article'); box.append(el('h3', p.id), el('pre', p.view));
  for (const decision of ['approve', 'deny']) {
    const b = el('button', decision === 'approve' ? 'Approve' : 'Deny'); b.type = 'button'; if (decision === 'approve') b.className = 'primary';
    b.setAttribute('aria-label', (decision === 'approve' ? 'Approve ' : 'Deny ') + p.id);
    b.addEventListener('click', async () => {
      try {
        const a = await navigator.credentials.get({ publicKey: { challenge: bytes(p.challenges[decision]), rpId: d.rpId, userVerification: 'required', allowCredentials: d.allow.map((id) => ({ type: 'public-key', id: bytes(id) })) } });
        const r = await fetch('/console', { method: 'POST', headers: { 'content-type': 'application/json', 'x-aas-session': d.session }, body: JSON.stringify({ requestId: p.id, decision, credentialId: a.id, authenticatorData: b64(a.response.authenticatorData), clientDataJSON: b64(a.response.clientDataJSON), signature: b64(a.response.signature) }) }).then((x) => x.json());
        status(r.ok ? (decision === 'approve' ? 'Approved ' : 'Denied ') + p.id + '.' : r.error.message);
        if (r.ok) box.remove();
      } catch { status('The passkey was not used, so nothing was decided.'); }
    });
    box.append(b);
  }
  pending.append(box);
}
table(document.getElementById('groups'), ['Group', 'Kind', 'State'], d.groups.map((g) => [g.id, g.completion, g.state]));
table(document.getElementById('installs'), ['Library', 'Revision', 'Installed'], d.installs.map((i) => [i.library, i.revision, i.at]));
document.getElementById('library').textContent = d.library.revision === 0 ? 'Not written yet.' : 'Revision ' + d.library.revision + ', written ' + d.library.at + '.';
</script></body></html>`;
  }

  async close(): Promise<void> {
    const servers = [this.server, this.server6];
    this.server = undefined;
    this.server6 = undefined;
    for (const server of servers) if (server !== undefined) await closeServer(server);
  }
}

export function closeServer(server: Server): Promise<void> {
  return new Promise<void>((resolve) => {
    server.close(() => {
      resolve();
    });
    // A page left open keeps asking over the same connection, which would otherwise hold the close (and the
    // Sentinel's stopping) for as long as the tab is open: every connection ends now.
    server.closeAllConnections();
  });
}

/**
 * Listens on one port on both loopback addresses, since a browser may send `localhost` to either: a port another
 * process holds on `::1` could otherwise receive a link and its session. A port taken on `::1` is given up for another;
 * where `::1` cannot be listened on for any other reason (no IPv6 loopback), 127.0.0.1 alone is. Shared by every local
 * page AAS serves.
 */
export async function listenLoopback(make: () => Server, first = 0, tries = 8): Promise<{ readonly port: number; readonly server: Server; readonly server6: Server | undefined }> {
  const listen = (server: Server, port: number, host: string): Promise<string | undefined> => new Promise((resolve) => {
    server.once('error', (e: NodeJS.ErrnoException) => {
      resolve(String(e.code));
    });
    server.listen(port, host, () => {
      resolve(undefined);
    });
  });
  for (let n = 0; n < tries; n += 1) {
    const v4 = make();
    const failed = await listen(v4, n === 0 ? first : 0, '127.0.0.1');
    if (failed !== undefined) throw new AasFailure('unavailable.sentinel', `The console could not listen on 127.0.0.1 (${failed}).`, {});
    const port = (v4.address() as AddressInfo).port;
    const v6 = make();
    const six = await listen(v6, port, '::1');
    if (six === 'EADDRINUSE') {
      await closeServer(v4);
      continue;
    }
    return { port, server: v4, server6: six === undefined ? v6 : undefined };
  }
  throw new AasFailure('unavailable.sentinel', 'The console could not find a port free on both loopback addresses.', {});
}

/** The policy of a local page: its one script and style by nonce, requests to itself only. */
export function policy(nonce: string): string {
  return `default-src 'none'; script-src 'nonce-${nonce}'; style-src 'nonce-${nonce}'; connect-src 'self'; form-action 'none'; frame-ancestors 'none'; base-uri 'none'`;
}

/**
 * The headers every response carries (ASVS V3.2.1, V3.4): never cached, never sniffed, never framed, no referrer, and
 * a policy that allows nothing; a page replaces the policy with its own, which allows its one script.
 */
export const SAFE: Readonly<Record<string, string>> = {
  'cache-control': 'no-store', 'x-content-type-options': 'nosniff', 'referrer-policy': 'no-referrer', 'x-frame-options': 'DENY',
  'cross-origin-opener-policy': 'same-origin', 'cross-origin-resource-policy': 'same-origin',
  'content-security-policy': "default-src 'none'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'",
};

export function send(res: ServerResponse, status: number, type: string, body: string | Buffer, extra: Record<string, string> = {}): void {
  // Text is always UTF-8, said so.
  res.writeHead(status, { ...SAFE, 'content-type': type.startsWith('text/plain') ? 'text/plain; charset=utf-8' : type, ...extra });
  res.end(body);
}

export async function readJson(req: IncomingMessage): Promise<Record<string, unknown>> {
  if (!/^application\/json\b/.test(req.headers['content-type'] ?? '')) throw new AasFailure('usage.invalid_argument', 'The body must be JSON.', {});
  let size = 0;
  const chunks: Buffer[] = [];
  for await (const chunk of req) {
    size += (chunk as Buffer).length;
    if (size > MAX_BODY) throw new AasFailure('usage.invalid_argument', 'The body is too large.', {});
    chunks.push(chunk as Buffer);
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(Buffer.concat(chunks).toString('utf8'));
  } catch {
    throw new AasFailure('usage.invalid_argument', 'The body is not JSON.', {});
  }
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) throw new AasFailure('usage.invalid_argument', 'The body must be a JSON object.', {});
  return parsed as Record<string, unknown>;
}

/** The session id a request names in its `x-aas-session` header, if it is well formed. */
export function sessionHeader(req: IncomingMessage): string | undefined {
  const v = req.headers['x-aas-session'];
  return typeof v === 'string' && /^[A-Za-z0-9_-]{43}$/.test(v) ? v : undefined;
}
