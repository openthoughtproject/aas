import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { lookup } from 'node:dns/promises';
import { request as httpsRequest } from 'node:https';
import { createServer as createHttpServer } from 'node:http';
import type { IncomingMessage, Server, ServerResponse } from 'node:http';
import { connect as netConnect, isIP } from 'node:net';
import type { Duplex } from 'node:stream';
import type { Json } from '@aas/core';
import { AasFailure, TLS_CLIENT, describeError, diagnosticLine, strictParse } from '@aas/core';
import type { HookBridge, ToolBridge } from './mcp.js';
import type { Usage } from './usage.js';
import { readFinishedUsage, readUsage, usageBound } from './usage.js';
import { mcpRespond } from './mcp.js';

/**
 * The model relay (plan Phase 4; decision log §48). An agent's model traffic reaches it on loopback, the
 * only connection its sandbox allows. The relay holds the provider key, which the agent never sees; it
 * forwards only chat completions, caps what goes out, records each request by its hash, and talks only to
 * a validated public HTTPS upstream, checked again on the address it actually resolves to.
 */

/** The model API an upstream speaks, and so which requests the relay forwards to it. */
export type ModelApi = 'openai-chat' | 'openai-responses' | 'anthropic-messages' | 'cursor';
export type Upstream = { readonly baseUrl: string; readonly key: string; readonly api?: ModelApi };

/** The paths an agent may post to for each API (after `<prefix>/v1`), each with its upstream path. */
const ROUTES: Readonly<Record<ModelApi, readonly string[]>> = {
  'openai-chat': ['/chat/completions'],
  'openai-responses': ['/responses'],
  'anthropic-messages': ['/messages', '/messages/count_tokens'],
  cursor: [],
};

/** Headers a Cursor client's own requests carry through the relay (Connect protocol over HTTP/1.1). */
const CURSOR_HEADERS = /^(content-type|connect-protocol-version|connect-timeout-ms|user-agent|x-cursor-[a-z0-9-]+|x-ghost-mode|x-request-id|x-session-id|x-client-key|x-amzn-trace-id)$/;

/** How many tunnels one relay holds open at once. */
export const MAX_TUNNELS = 16;

export type TunnelOptions = {
  /** The only host names a tunnel may reach, on port 443. */
  readonly hosts: readonly string[];
  /** Opens the connection; by default resolves the name, refuses a private address and connects to the checked address. */
  readonly connect?: (host: string) => Promise<Duplex>;
};

export type RelayRecord = {
  readonly at: string; readonly path: string; readonly bytes: number; readonly sha256: string; readonly status: number;
  /** For a model request: the model asked for, and the usage the provider reported (null if unreadable). */
  readonly model?: string;
  readonly usage?: Usage | null;
};

/** How much of a reply the relay keeps to read its usage. */
export const MAX_REPLY_BYTES = 16 * 1024 * 1024;

export type Transport = (url: URL, headers: Record<string, string>, body: Buffer, res: ServerResponse) => Promise<number>;

/** The most a single request may send upstream. */
export const MAX_REQUEST_BYTES = 4 * 1024 * 1024;

const PRIVATE_V4 = [/^0\./, /^10\./, /^127\./, /^169\.254\./, /^172\.(1[6-9]|2\d|3[01])\./, /^192\.168\./, /^100\.(6[4-9]|[7-9]\d|1[01]\d|12[0-7])\./, /^22[4-9]\./, /^2[3-5]\d\./, /^192\.0\.[02]\./, /^198\.1[89]\./, /^198\.51\.100\./, /^203\.0\.113\./];

/** True for loopback, private, link-local, carrier-grade NAT, multicast and reserved addresses. */
export function isPrivateAddress(ip: string): boolean {
  if (isIP(ip) === 4) return PRIVATE_V4.some((r) => r.test(ip));
  const v6 = ip.toLowerCase();
  if (v6.startsWith('::ffff:')) return isPrivateAddress(v6.slice(7));
  // IPv6 by allowlist: only global unicast (2000::/3), less 6to4 (2002::/16), Teredo (2001::/32) and the
  // documentation range (2001:db8::/32), which can all lead to addresses this check cannot see.
  const [first = '', second = ''] = v6.split(':');
  if (!/^[23][0-9a-f]{3}$/.test(first)) return true;
  return first === '2002' || (first === '2001' && (second === '' || /^0+$/.test(second) || second === 'db8'));
}

/** Refuses an upstream that is not plain HTTPS to a public DNS name (no IP literal, credentials or odd port). */
export function checkUpstream(baseUrl: string): URL {
  let url: URL;
  try {
    url = new URL(baseUrl);
  } catch {
    throw new AasFailure('usage.invalid_argument', 'The model base URL is not a URL.', {});
  }
  const bad = (why: string): never => {
    throw new AasFailure('denied.flow_not_allowed', `The model base URL is refused: ${why}.`, { host: url.hostname });
  };
  if (url.protocol !== 'https:') bad('it is not HTTPS');
  if (url.username !== '' || url.password !== '') bad('it carries credentials');
  if (isIP(url.hostname.replace(/^\[|\]$/g, '')) !== 0) bad('it is an IP address, not a name');
  if (!url.hostname.includes('.') || url.hostname.endsWith('.local') || url.hostname === 'localhost') bad('it is not a public name');
  if (url.port !== '' && url.port !== '443') bad('it uses a port other than 443');
  if (url.search !== '' || url.hash !== '') bad('it carries a query or fragment');
  return url;
}

export type TransportOptions = {
  readonly resolve?: (host: string) => Promise<string>;
  readonly allowAddress?: (ip: string) => boolean;
  readonly port?: number;
  /** Extra trust roots, for tests with a local certificate. */
  readonly ca?: string;
};

/**
 * The real transport: resolves the name, refuses a private address, and connects to exactly the address
 * it checked (so a second DNS answer cannot point the request inward), verifying the certificate for the
 * name.
 */
export function makeHttpsTransport(options: TransportOptions = {}): Transport {
  const o = { resolve: async (host: string) => (await lookup(host)).address, allowAddress: (ip: string) => !isPrivateAddress(ip), port: 443, ...options };
  return async (url, headers, body, res) => {
    const address = await o.resolve(url.hostname);
    if (!o.allowAddress(address)) throw new AasFailure('denied.flow_not_allowed', 'The model host resolves to a private address.', { host: url.hostname });
    return new Promise<number>((done, reject) => {
      const req = httpsRequest(
        { ...TLS_CLIENT, host: address, servername: url.hostname, port: o.port, path: url.pathname, method: 'POST', headers: { ...headers, host: url.hostname }, ca: o.ca },
        (up) => {
          // A client response always carries its status; the content type is passed on as given, if given.
          const status = Number(up.statusCode);
          const type = up.headers['content-type'];
          res.writeHead(status, type === undefined ? {} : { 'content-type': type });
          let finished = false;
          up.pipe(res);
          up.on('end', () => {
            finished = true;
            done(status);
          });
          up.on('error', reject);
          // The agent hung up mid-reply: stop the upstream too, and say so, so the request is still charged.
          res.on('close', () => {
            if (finished) return;
            up.destroy();
            reject(new Error('The reply was cut short.'));
          });
        },
      );
      // An upstream that goes quiet must not hold the agent's request, and a relay slot, for ever.
      req.setTimeout(UPSTREAM_IDLE_MS, () => {
        req.destroy(new Error('The model went quiet.'));
      });
      req.on('error', reject);
      req.end(body);
    });
  };
}

export const httpsTransport: Transport = makeHttpsTransport();

/** How long the upstream may send nothing before the relay gives up on it. */
export const UPSTREAM_IDLE_MS = 120_000;

/** Connects to `host`:443 at the address it resolves to, only if that address is public. */
async function connectChecked(host: string): Promise<Duplex> {
  const { address } = await lookup(host);
  if (isPrivateAddress(address)) throw new AasFailure('denied.flow_not_allowed', 'The host resolves to a private address.', { host });
  return connectTo(443, address);
}

function connectTo(port: number, address: string): Promise<Duplex> {
  return new Promise((resolve, reject) => {
    const s = netConnect(port, address, () => {
      resolve(s);
    });
    s.once('error', reject);
  });
}

/** How many MCP requests one relay handles at once. */
export const MAX_TOOL_CALLS = 4;

async function readBody(req: IncomingMessage): Promise<Buffer> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    size += (chunk as Buffer).length;
    if (size > MAX_REQUEST_BYTES) throw new AasFailure('denied.flow_not_allowed', 'The request is larger than the relay sends.', { limit: MAX_REQUEST_BYTES });
    chunks.push(chunk as Buffer);
  }
  return Buffer.concat(chunks);
}

export type RelayOptions = {
  readonly upstream: Upstream;
  readonly record?: (r: RelayRecord) => void;
  /** Asked before each model request is sent on; throws to refuse it (the attempt stopped, its budget spent). */
  readonly admit?: () => void;
  readonly transport?: Transport;
  readonly now?: () => string;
  /** The attempt's governed tools, offered over MCP at `<prefix>/mcp`; none without it. */
  readonly tools?: ToolBridge;
  /** Where the agent's own hooks ask before each built-in action, at `<prefix>/hook`; none without it. */
  readonly hooks?: HookBridge;
  /**
   * For an agent that must reach its vendor directly (Cursor's chat is HTTP/2 to its own hosts): the relay
   * also answers CONNECT, but only to these names on port 443, at a checked public address. The traffic
   * inside is the agent's own TLS, so the relay records only where it went and how much.
   */
  readonly tunnel?: TunnelOptions;
  /**
   * Whether every model, tool and hook request must carry the attempt's own key (`agentKey`), as a bearer token or
   * Anthropic's `x-api-key`. The key reaches the agent only through its environment or a 0600 file, never its
   * command line, which any local process can read (ASVS V13.2.1, V14.2.1).
   */
  readonly keyed?: boolean;
};

export class ModelRelay {
  private server: Server | undefined;
  private port = 0;
  /** The attempt's own key, which a keyed relay requires on every request; the agent never holds the real one. */
  readonly agentKey = randomBytes(32).toString('hex');
  /** A secret path prefix: only the attempt's own configuration knows it. */
  readonly prefix = `/${randomBytes(16).toString('hex')}`;
  private readonly base: URL;
  private readonly o: Required<Omit<RelayOptions, 'tools' | 'hooks' | 'tunnel' | 'keyed'>> & Pick<RelayOptions, 'tools' | 'hooks' | 'tunnel' | 'keyed'>;
  private tunnels = 0;
  private readonly open = new Set<() => void>();
  private toolCalls = 0;

  constructor(options: RelayOptions) {
    this.o = { transport: httpsTransport, record: () => undefined, admit: () => undefined, now: () => new Date().toISOString(), ...options };
    this.base = checkUpstream(options.upstream.baseUrl);
  }

  /** Where the agent's configuration points: loopback, this port, the secret prefix. */
  get baseUrl(): string {
    return `http://127.0.0.1:${String(this.port)}${this.prefix}/v1`;
  }

  /** The relay's root for agents that add `/v1/...` themselves (Anthropic's clients). */
  get rootUrl(): string {
    return `http://127.0.0.1:${String(this.port)}${this.prefix}`;
  }

  /** Where a boxed agent's MCP configuration points. */
  get mcpUrl(): string {
    return `http://127.0.0.1:${String(this.port)}${this.prefix}/mcp`;
  }

  /**
   * Where the agent's HTTPS proxy points: credentials made from the secret prefix, so only the attempt's own
   * configuration can open a tunnel (ASVS V6.1.3: no local process may use the relay as a way out).
   */
  get proxyUrl(): string {
    return `http://aas:${this.proxySecret}@127.0.0.1:${String(this.port)}`;
  }

  /** The proxy password: its own random value, never the path that an agent's command line may show (Phase 10 review). */
  private readonly proxySecret = randomBytes(32).toString('hex');

  /** Whether a CONNECT carries the proxy credentials, compared in constant time. */
  private authorised(req: IncomingMessage): boolean {
    const want = Buffer.from(`Basic ${Buffer.from(`aas:${this.proxySecret}`).toString('base64')}`);
    const got = Buffer.from(String(req.headers['proxy-authorization']));
    return got.length === want.length && timingSafeEqual(got, want);
  }

  /** Where a boxed agent's hook bridge posts each action before it runs. */
  get hookUrl(): string {
    return `http://127.0.0.1:${String(this.port)}${this.prefix}/hook`;
  }

  get listening(): number {
    return this.port;
  }

  async start(): Promise<number> {
    const server = createHttpServer((req, res) => {
      this.handle(req, res).catch((e: unknown) => {
        // Why the provider could not be reached (a TLS failure, say), redacted, in the diagnostic log (ASVS V16.3.4).
        if (!(e instanceof AasFailure)) process.stderr.write(diagnosticLine('warn', 'relay', { path: String(req.url).replace(this.prefix, '<prefix>'), ...describeError(e) }));
        if (!res.headersSent) res.writeHead(e instanceof AasFailure && e.code.startsWith('denied') ? 403 : 502, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ error: { message: e instanceof AasFailure ? e.message : 'The model could not be reached.' } }));
      });
    });
    server.on('connect', (req: IncomingMessage, socket: Duplex, head: Buffer) => {
      void this.openTunnel(req, socket, head);
    });
    await new Promise<void>((resolve, reject) => {
      server.once('error', reject);
      server.listen(0, '127.0.0.1', resolve);
    });
    const address = server.address();
    this.port = typeof address === 'object' && address !== null ? address.port : 0;
    this.server = server;
    return this.port;
  }

  /** Whether a request carries the attempt's key, compared in constant time. */
  private hasKey(req: IncomingMessage): boolean {
    const given = typeof req.headers['x-api-key'] === 'string' ? req.headers['x-api-key'] : String(req.headers.authorization).replace(/^Bearer /, '');
    const [got, want] = [Buffer.from(given), Buffer.from(this.agentKey)];
    return got.length === want.length && timingSafeEqual(got, want);
  }

  private async handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const path = req.url ?? '';
    if (this.o.keyed === true && !this.hasKey(req)) {
      res.writeHead(401, { 'content-type': 'application/json' }).end(JSON.stringify({ error: { message: 'This relay answers only its own attempt.' } }));
      return;
    }
    if (path === `${this.prefix}/mcp` && this.o.tools !== undefined) {
      await this.mcp(req, res, this.o.tools);
      return;
    }
    if (path === `${this.prefix}/hook` && req.method === 'POST' && this.o.hooks !== undefined) {
      await this.hook(req, res, this.o.hooks);
      return;
    }
    if ((path === `${this.prefix}/hook/claude` || path === `${this.prefix}/hook/codex`) && req.method === 'POST' && this.o.hooks !== undefined) {
      await this.preToolUseHook(req, res, this.o.hooks, path.endsWith('/codex') ? 'codex' : 'claude');
      return;
    }
    const api = this.o.upstream.api ?? 'openai-chat';
    if (api === 'cursor') {
      await this.cursor(req, res, path);
      return;
    }
    const at = path.indexOf('?');
    const route = at < 0 ? path : path.slice(0, at);
    const query = at < 0 ? undefined : path.slice(at + 1);
    const sub = route.startsWith(`${this.prefix}/v1/`) ? route.slice(`${this.prefix}/v1`.length) : '';
    // Anthropic's clients mark beta requests with `?beta=true`; nothing else may ride on the query.
    const queryOk = query === undefined || (api === 'anthropic-messages' && query === 'beta=true');
    if (req.method !== 'POST' || !ROUTES[api].includes(sub) || !queryOk) {
      res.writeHead(404).end();
      return;
    }
    const body = await readBody(req);
    const target = new URL(`${this.base.pathname.replace(/\/$/, '')}${sub}${query === undefined ? '' : `?${query}`}`, this.base);
    // The agent's own headers are dropped: only the content type, the API's version headers (checked) and
    // the relay's own key go on.
    const headers: Record<string, string> = { 'content-type': 'application/json', 'content-length': String(body.length) };
    if (api === 'anthropic-messages') {
      headers['x-api-key'] = this.o.upstream.key;
      const version = req.headers['anthropic-version'];
      headers['anthropic-version'] = typeof version === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(version) ? version : '2023-06-01';
      const beta = req.headers['anthropic-beta'];
      if (typeof beta === 'string' && /^[a-z0-9,.-]{1,512}$/.test(beta)) headers['anthropic-beta'] = beta;
    } else {
      headers.authorization = `Bearer ${this.o.upstream.key}`;
    }
    // Keep a copy of the reply as it passes, to read the usage the provider reports.
    const kept: Buffer[] = [];
    let keptBytes = 0;
    const write = res.write.bind(res) as (chunk: unknown, ...rest: unknown[]) => boolean;
    const end = res.end.bind(res) as (...args: unknown[]) => ServerResponse;
    const keep = (chunk: unknown): void => {
      if (keptBytes > MAX_REPLY_BYTES || !(typeof chunk === 'string' || chunk instanceof Uint8Array)) return;
      const b = typeof chunk === 'string' ? Buffer.from(chunk) : Buffer.from(chunk);
      keptBytes += b.length;
      kept.push(b);
    };
    res.write = ((chunk: unknown, ...rest: unknown[]) => {
      keep(chunk);
      return write(chunk, ...rest);
    }) as typeof res.write;
    res.end = ((...args: unknown[]) => {
      keep(args[0]);
      return end(...args);
    }) as typeof res.end;
    let model: string | undefined;
    try {
      const m = (JSON.parse(body.toString('utf8')) as { model?: unknown }).model;
      if (typeof m === 'string') model = m;
    } catch {
      // A body that is not JSON names no model; its usage is still read.
    }
    const record = (status: number, usage: Usage | null): void => {
      this.o.record({ at: this.o.now(), path: target.pathname, bytes: body.length, sha256: createHash('sha256').update(body).digest('hex'), status, usage, ...(model === undefined ? {} : { model }) });
    };
    this.o.admit();
    let status: number;
    try {
      status = await this.o.transport(target, headers, body, res);
    } catch (e) {
      if (e instanceof AasFailure) throw e;
      // The whole reply arrived and the agent hung up only before the stream formally closed: charged as reported.
      const finished = keptBytes > MAX_REPLY_BYTES ? undefined : readFinishedUsage(api, Buffer.concat(kept).toString('utf8'));
      if (finished !== undefined) {
        record(200, finished);
        return;
      }
      // Refused before it was sent: it cost nothing. Otherwise the provider may have billed it, so it is
      // charged at the most it could have cost.
      record(502, usageBound(body));
      throw e;
    }
    // A refused or failed request costs nothing; counting tokens costs nothing.
    const usage = status >= 400 || sub.endsWith('/count_tokens') ? { input: 0, output: 0 } : keptBytes > MAX_REPLY_BYTES ? null : readUsage(api, Buffer.concat(kept).toString('utf8')) ?? null;
    record(status, usage);
  }

  /**
   * A PreToolUse hook in the shape Claude Code and Codex share, posted as the agent sends it and answered as
   * it reads it. Codex accepts only a refusal as a decision, so an allowed action gets an empty answer there.
   * AAS's own MCP tools pass without asking: the Sentinel governs them already.
   */
  private async preToolUseHook(req: IncomingMessage, res: ServerResponse, hooks: HookBridge, format: 'claude' | 'codex'): Promise<void> {
    const body = await readBody(req);
    let event: Record<string, Json> = {};
    try {
      const parsed = strictParse(body.toString('utf8'), { maxBytes: MAX_REQUEST_BYTES, maxDepth: 32, maxStringLength: MAX_REQUEST_BYTES, maxMembers: 1024 });
      if (parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed)) event = parsed;
    } catch {
      // Answered as a refusal below.
    }
    const tool = event.tool_name;
    const answer = (allow: boolean, reason: string): void => {
      const body = allow && format === 'codex' ? {} : { hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: allow ? 'allow' : 'deny', permissionDecisionReason: reason } };
      res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify(body));
    };
    if (typeof tool === 'string' && tool.startsWith('mcp__aas__')) {
      res.writeHead(200, { 'content-type': 'application/json' }).end('{}');
      return;
    }
    if (typeof tool !== 'string') {
      answer(false, 'AAS could not read this action.');
      return;
    }
    if (this.toolCalls >= MAX_TOOL_CALLS) {
      answer(false, 'Too many requests at once.');
      return;
    }
    this.toolCalls += 1;
    try {
      const v = await hooks.check({ tool, input: event.tool_input ?? null });
      answer(v.allow, v.reason);
    } finally {
      this.toolCalls -= 1;
    }
  }

  /**
   * Cursor's own API, which its CLI reaches at a configurable endpoint over HTTP/1.1: account, settings and
   * model listings, and the exchange of an API key for a session. The relay holds the API key and adds it
   * only to that exchange, so the agent never has it; the session it gets back is all it holds.
   */
  private async cursor(req: IncomingMessage, res: ServerResponse, path: string): Promise<void> {
    const route = path.startsWith(`${this.prefix}/`) ? path.slice(this.prefix.length) : '';
    if (req.method !== 'POST' || !/^\/(aiserver\.v1\.[A-Za-z]+\/[A-Za-z]+|auth\/[a-z_]+)$/.test(route)) {
      res.writeHead(404).end();
      return;
    }
    const body = await readBody(req);
    const headers: Record<string, string> = { 'content-length': String(body.length) };
    for (const [k, v] of Object.entries(req.headers)) if (typeof v === 'string' && CURSOR_HEADERS.test(k)) headers[k] = v;
    if (route === '/auth/exchange_user_api_key') headers.authorization = `Bearer ${this.o.upstream.key}`;
    else if (typeof req.headers.authorization === 'string') headers.authorization = req.headers.authorization;
    const target = new URL(`${this.base.pathname.replace(/\/$/, '')}${route}`, this.base);
    this.o.admit();
    const status = await this.o.transport(target, headers, body, res);
    this.o.record({ at: this.o.now(), path: target.pathname, bytes: body.length, sha256: createHash('sha256').update(body).digest('hex'), status });
  }

  /** One CONNECT tunnel to an allowed vendor host, or a refusal. */
  private async openTunnel(req: IncomingMessage, socket: Duplex, head: Buffer): Promise<void> {
    socket.on('error', () => undefined);
    const refuse = (status: string): void => {
      socket.end(`HTTP/1.1 ${status}\r\n\r\n`);
    };
    if (!this.authorised(req)) {
      refuse('407 Proxy Authentication Required');
      return;
    }
    const t = this.o.tunnel;
    // A client that sends everything through its proxy also tunnels to the relay itself: loop that back.
    const self = t !== undefined && req.url === `127.0.0.1:${String(this.port)}`;
    const m = /^([a-z0-9.-]+):443$/.exec(req.url ?? '');
    const host = self ? '127.0.0.1' : m?.[1];
    if (t === undefined || host === undefined || (!self && !t.hosts.includes(host))) {
      refuse('403 Forbidden');
      return;
    }
    if (this.tunnels >= MAX_TUNNELS) {
      refuse('429 Too Many Requests');
      return;
    }
    this.tunnels += 1;
    let up: Duplex;
    try {
      up = self ? await connectTo(this.port, '127.0.0.1') : await (t.connect ?? connectChecked)(host);
    } catch {
      this.tunnels -= 1;
      refuse('502 Bad Gateway');
      return;
    }
    let bytes = head.length;
    socket.write('HTTP/1.1 200 Connection Established\r\n\r\n');
    if (head.length > 0) up.write(head);
    socket.on('data', (d: Buffer) => (bytes += d.length));
    up.on('data', (d: Buffer) => (bytes += d.length));
    up.on('error', () => socket.destroy());
    socket.pipe(up);
    up.pipe(socket);
    let closed = false;
    const done = (): void => {
      if (closed) return;
      closed = true;
      this.tunnels -= 1;
      this.open.delete(done);
      up.destroy();
      socket.destroy();
      this.o.record({ at: this.o.now(), path: `CONNECT ${host}`, bytes, sha256: '', status: 200 });
    };
    // Either side ending ends the tunnel: these sockets are half-open by default, so 'end' must count too.
    for (const side of [socket, up]) {
      side.on('end', done);
      side.on('close', done);
    }
    this.open.add(done);
  }

  private async hook(req: IncomingMessage, res: ServerResponse, hooks: HookBridge): Promise<void> {
    const body = await readBody(req);
    let action;
    try {
      action = strictParse(body.toString('utf8'), { maxBytes: MAX_REQUEST_BYTES, maxDepth: 32, maxStringLength: MAX_REQUEST_BYTES, maxMembers: 1024 });
    } catch {
      res.writeHead(400, { 'content-type': 'application/json' }).end(JSON.stringify({ allow: false, reason: 'Not valid JSON.' }));
      return;
    }
    if (this.toolCalls >= MAX_TOOL_CALLS) {
      res.writeHead(429, { 'content-type': 'application/json' }).end(JSON.stringify({ allow: false, reason: 'Too many requests at once.' }));
      return;
    }
    this.toolCalls += 1;
    try {
      res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify(await hooks.check(action)));
    } finally {
      this.toolCalls -= 1;
    }
  }

  private async mcp(req: IncomingMessage, res: ServerResponse, tools: ToolBridge): Promise<void> {
    if (req.method !== 'POST') {
      // No server-sent stream and no sessions to end: only POST.
      res.writeHead(405, { allow: 'POST' }).end();
      return;
    }
    const body = await readBody(req);
    let message;
    try {
      message = strictParse(body.toString('utf8'), { maxBytes: MAX_REQUEST_BYTES, maxDepth: 32, maxStringLength: MAX_REQUEST_BYTES, maxMembers: 1024 });
    } catch {
      res.writeHead(400, { 'content-type': 'application/json' }).end(JSON.stringify({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Not valid JSON.' } }));
      return;
    }
    if (this.toolCalls >= MAX_TOOL_CALLS) {
      res.writeHead(429, { 'content-type': 'application/json' }).end(JSON.stringify({ jsonrpc: '2.0', id: null, error: { code: -32000, message: 'Too many tool calls at once.' } }));
      return;
    }
    this.toolCalls += 1;
    try {
      const reply = await mcpRespond(message, tools);
      if (reply === undefined) res.writeHead(202).end();
      else res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify(reply));
    } finally {
      this.toolCalls -= 1;
    }
  }

  async close(): Promise<void> {
    const server = this.server;
    this.server = undefined;
    for (const end of [...this.open]) end();
    if (server !== undefined) {
      server.closeAllConnections();
      await new Promise<void>((resolve) => {
        server.close(() => {
          resolve();
        });
      });
    }
  }
}

