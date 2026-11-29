import type { ServerResponse } from 'node:http';
import { connect as netConnect } from 'node:net';
import { Duplex } from 'node:stream';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import type { RelayRecord, Transport } from '../src/index.js';
import { AasFailure } from '@aas/core';
import { MAX_REQUEST_BYTES, MAX_TUNNELS, ModelRelay, checkUpstream, isPrivateAddress } from '../src/index.js';

/** A stand-in for the provider: records what reached it and streams a fixed answer. */
function fakeProvider() {
  const seen: { url: string; headers: Record<string, string>; body: string }[] = [];
  const transport: Transport = (url, headers, body, res: ServerResponse) => {
    seen.push({ url: url.href, headers, body: body.toString() });
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    res.end('data: {"choices":[{"delta":{"content":"hi"}}]}\n\ndata: [DONE]\n\n');
    return Promise.resolve(200);
  };
  return { seen, transport };
}

async function relayWith(transport: Transport, records: RelayRecord[] = []) {
  const relay = new ModelRelay({ upstream: { baseUrl: 'https://api.example.com/v1', key: 'sk-secret' }, transport, record: (r) => records.push(r), now: () => 'T' });
  await relay.start();
  return relay;
}

describe('the model relay', () => {
  it('forwards a chat completion with the provider key, never the agent\'s headers, and records its hash', async () => {
    const p = fakeProvider();
    const records: RelayRecord[] = [];
    const relay = await relayWith(p.transport, records);
    expect(relay.baseUrl).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/[0-9a-f]{32}\/v1$/);
    const r = await fetch(`${relay.baseUrl}/chat/completions`, { method: 'POST', headers: { 'content-type': 'application/json', authorization: 'Bearer agent-made-up', 'x-exfil': 'data' }, body: '{"model":"m","messages":[]}' });
    expect(r.status).toBe(200);
    expect(await r.text()).toContain('"hi"');
    expect(p.seen).toEqual([{ url: 'https://api.example.com/v1/chat/completions', headers: { 'content-type': 'application/json', authorization: 'Bearer sk-secret', 'content-length': '27' }, body: '{"model":"m","messages":[]}' }]);
    const { createHash } = await import('node:crypto');
    // The fake provider reports no usage, so it is recorded as unreadable (null), which stops the work.
    expect(records).toEqual([{ at: 'T', path: '/v1/chat/completions', bytes: 27, sha256: createHash('sha256').update('{"model":"m","messages":[]}').digest('hex'), status: 200, model: 'm', usage: null }]);
    await relay.close();
  });

  it('answers nothing without the secret prefix, on other paths, or to other methods', async () => {
    const p = fakeProvider();
    const relay = await relayWith(p.transport);
    const root = `http://127.0.0.1:${String(relay.listening)}`;
    expect((await fetch(`${root}/v1/chat/completions`, { method: 'POST', body: '{}' })).status).toBe(404);
    expect((await fetch(`${relay.baseUrl}/models`)).status).toBe(404);
    expect((await fetch(`${relay.baseUrl}/files`, { method: 'POST', body: '{}' })).status).toBe(404);
    expect((await fetch(`${relay.baseUrl}/chat/completions`)).status).toBe(404);
    expect(p.seen).toEqual([]);
    await relay.close();
  });

  it('refuses a request larger than it sends, and reports an unreachable provider without detail', async () => {
    const p = fakeProvider();
    const relay = await relayWith(p.transport);
    const big = await fetch(`${relay.baseUrl}/chat/completions`, { method: 'POST', body: 'x'.repeat(MAX_REQUEST_BYTES + 1) }).catch(() => undefined);
    expect(big === undefined || big.status === 403).toBe(true);
    expect(p.seen).toEqual([]);
    await relay.close();
    const records: RelayRecord[] = [];
    const down = await relayWith(() => Promise.reject(new Error('ECONNREFUSED 10.0.0.1 secret detail')), records);
    const r = await fetch(`${down.baseUrl}/chat/completions`, { method: 'POST', body: '{}' });
    expect(r.status).toBe(502);
    expect(await r.text()).toBe('{"error":{"message":"The model could not be reached."}}');
    // It may have been billed: it is charged at the most it could have cost.
    expect(records.map((x) => x.usage)).toEqual([{ input: 2, output: 32_000, estimated: true }]);
    await down.close();
  });

  it('asks before sending each request, and sends nothing it refuses', async () => {
    const p = fakeProvider();
    const records: RelayRecord[] = [];
    const relay = new ModelRelay({ upstream: { baseUrl: 'https://api.example.com/v1', key: 'k' }, transport: p.transport, record: (r) => records.push(r), admit: () => {
      throw new AasFailure('denied.budget_exceeded', 'The task budget is spent.', {});
    } });
    await relay.start();
    const r = await fetch(`${relay.baseUrl}/chat/completions`, { method: 'POST', body: '{"model":"m"}' });
    expect(r.status).toBe(403);
    expect(await r.text()).toContain('budget is spent');
    expect(p.seen).toEqual([]);
    expect(records).toEqual([]);
    await relay.close();
  });
});

describe('upstream checks (SSRF)', () => {
  it.each([
    ['plain HTTP', 'http://api.example.com/v1', 'not HTTPS'],
    ['credentials', 'https://u:p@api.example.com/v1', 'credentials'],
    ['an IPv4 literal', 'https://10.0.0.1/v1', 'IP address'],
    ['an IPv6 literal', 'https://[::1]/v1', 'IP address'],
    ['localhost', 'https://localhost/v1', 'public name'],
    ['a .local name', 'https://printer.local/v1', 'public name'],
    ['a bare name', 'https://intranet/v1', 'public name'],
    ['another port', 'https://api.example.com:8443/v1', 'port other than 443'],
    ['a query', 'https://api.example.com/v1?x=1', 'query or fragment'],
  ])('refuses %s', (_name, url, why) => {
    expect(() => checkUpstream(url)).toThrow(why);
  });

  it('accepts a public HTTPS name, and refuses an unparsable URL', () => {
    expect(checkUpstream('https://api.example.com/v1').hostname).toBe('api.example.com');
    expect(checkUpstream('https://api.example.com:443/v1').port).toBe('');
    expect(() => checkUpstream('not a url')).toThrow('not a URL');
  });

  it('knows private, loopback, link-local and reserved addresses', () => {
    for (const ip of ['127.0.0.1', '10.1.2.3', '172.16.0.1', '172.31.255.255', '192.168.1.1', '169.254.169.254', '100.64.0.1', '0.0.0.0', '224.0.0.1', '240.0.0.1', '::1', '::', 'fd00::1', 'fe80::1', 'ff02::1', '::ffff:10.0.0.1', '198.18.0.1', '192.0.0.8', '203.0.113.5', 'fec0::1', '64:ff9b::a00:1', '2002:a00:1::1', '2001::1', '2001:0:1::1', '2001:db8::1', '::10.0.0.1']) expect(isPrivateAddress(ip), ip).toBe(true);
    for (const ip of ['8.8.8.8', '172.32.0.1', '100.128.0.1', '2606:4700::1111', '::ffff:1.1.1.1', '2001:4860::8888', '3fff::1']) expect(isPrivateAddress(ip), ip).toBe(false);
  });
});

describe('the HTTPS transport', () => {
  it('connects to the address it checked, verifies the name, forwards the body, and refuses private answers', async () => {
    const { execFileSync } = await import('node:child_process');
    const { mkdtempSync, readFileSync, rmSync } = await import('node:fs');
    const { tmpdir } = await import('node:os');
    const { createServer } = await import('node:https');
    const { makeHttpsTransport } = await import('../src/index.js');
    const dir = mkdtempSync(join(tmpdir(), 'aas-tls-'));
    execFileSync('openssl', ['req', '-x509', '-newkey', 'ec', '-pkeyopt', 'ec_paramgen_curve:P-256', '-nodes', '-days', '1', '-subj', '/CN=api.example.com', '-addext', 'subjectAltName=DNS:api.example.com', '-keyout', join(dir, 'k.pem'), '-out', join(dir, 'c.pem')], { stdio: 'ignore' });
    const cert = readFileSync(join(dir, 'c.pem'), 'utf8');
    let got = '';
    const server = createServer({ key: readFileSync(join(dir, 'k.pem')), cert }, (req, res) => {
      req.on('data', (d: Buffer) => (got += d.toString()));
      req.on('end', () => {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(`{"host":"${String(req.headers.host)}","auth":"${String(req.headers.authorization)}"}`);
      });
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const address = server.address();
    const port = typeof address === 'object' && address !== null ? address.port : 0;
    const transport = makeHttpsTransport({ resolve: () => Promise.resolve('127.0.0.1'), allowAddress: () => true, port, ca: cert });
    const relay = new ModelRelay({ upstream: { baseUrl: 'https://api.example.com/v1', key: 'sk-x' }, transport });
    await relay.start();
    const r = await fetch(`${relay.baseUrl}/chat/completions`, { method: 'POST', body: '{"q":1}' });
    expect(await r.json()).toEqual({ host: 'api.example.com', auth: 'Bearer sk-x' });
    expect(got).toBe('{"q":1}');
    await relay.close();
    // A provider offering only CBC suites (TLS 1.2 at most) is refused: no answer comes back (ASVS V12.1.1, V12.1.2).
    const cbc = createServer({ key: readFileSync(join(dir, 'k.pem')), cert, maxVersion: 'TLSv1.2', ciphers: 'ECDHE-ECDSA-AES128-SHA256:ECDHE-ECDSA-AES128-SHA' }, (_req, res) => {
      res.writeHead(200).end('{}');
    });
    await new Promise<void>((resolve) => cbc.listen(0, '127.0.0.1', resolve));
    const cbcAddress = cbc.address();
    const weak = new ModelRelay({ upstream: { baseUrl: 'https://api.example.com/v1', key: 'sk-x' }, transport: makeHttpsTransport({ resolve: () => Promise.resolve('127.0.0.1'), allowAddress: () => true, port: typeof cbcAddress === 'object' && cbcAddress !== null ? cbcAddress.port : 0, ca: cert }) });
    await weak.start();
    const written: string[] = [];
    const spy = vi.spyOn(process.stderr, 'write').mockImplementation((t) => written.push(String(t)) > 0);
    expect((await fetch(`${weak.baseUrl}/chat/completions`, { method: 'POST', body: '{}' })).status).toBe(502);
    spy.mockRestore();
    // Why, in the diagnostic log, without the secret path (ASVS V16.3.4).
    const why = JSON.parse(written.find((l) => l.includes('"event":"relay"')) ?? '{}') as Record<string, unknown>;
    expect(why).toMatchObject({ level: 'warn', event: 'relay', path: '<prefix>/v1/chat/completions' });
    expect(JSON.stringify(why)).not.toContain(weak.prefix);
    await weak.close();
    cbc.close();
    const inward = new ModelRelay({ upstream: { baseUrl: 'https://api.example.com/v1', key: 'sk-x' }, transport: makeHttpsTransport({ resolve: () => Promise.resolve('10.0.0.5'), port, ca: cert }) });
    await inward.start();
    const refused = await fetch(`${inward.baseUrl}/chat/completions`, { method: 'POST', body: '{}' });
    expect(refused.status).toBe(403);
    expect(await refused.text()).toContain('private address');
    await inward.close();
    // The default resolver and address check: localhost resolves to loopback, which is refused.
    const defaults = new ModelRelay({ upstream: { baseUrl: 'https://api.example.com/v1', key: 'k' }, transport: (url, h, b, res) => makeHttpsTransport()(new URL('https://localhost/v1/chat/completions'), h, b, res) });
    await defaults.start();
    expect((await fetch(`${defaults.baseUrl}/chat/completions`, { method: 'POST', body: '{}' })).status).toBe(403);
    await defaults.close();
    // Without the test's trust root, the local certificate is refused.
    const untrusted = new ModelRelay({ upstream: { baseUrl: 'https://api.example.com/v1', key: 'k' }, transport: makeHttpsTransport({ resolve: () => Promise.resolve('127.0.0.1'), allowAddress: () => true, port }) });
    await untrusted.start();
    expect((await fetch(`${untrusted.baseUrl}/chat/completions`, { method: 'POST', body: '{}' })).status).toBe(502);
    await untrusted.close();
    // The agent hangs up mid-reply: the upstream is stopped and the request still charged, at its most.
    const cutRecords: RelayRecord[] = [];
    const slow = createServer({ key: readFileSync(join(dir, 'k.pem')), cert }, (req, res) => {
      req.resume();
      req.on('end', () => {
        res.writeHead(200, { 'content-type': 'text/event-stream' });
        res.write('data: {"choices":[{"delta":{"content":"a"}}]}\n\n');
      });
    });
    await new Promise<void>((resolve) => slow.listen(0, '127.0.0.1', resolve));
    const slowAddress = slow.address();
    const slowPort = typeof slowAddress === 'object' && slowAddress !== null ? slowAddress.port : 0;
    const cut = new ModelRelay({ upstream: { baseUrl: 'https://api.example.com/v1', key: 'k' }, transport: makeHttpsTransport({ resolve: () => Promise.resolve('127.0.0.1'), allowAddress: () => true, port: slowPort, ca: cert }), record: (x) => cutRecords.push(x) });
    await cut.start();
    const abort = new AbortController();
    const reply = await fetch(`${cut.baseUrl}/chat/completions`, { method: 'POST', body: '{"model":"m","max_tokens":500}', signal: abort.signal });
    const reader = reply.body?.getReader();
    await reader?.read();
    abort.abort();
    for (let i = 0; i < 100 && cutRecords.length === 0; i += 1) await new Promise((res) => setTimeout(res, 20));
    expect(cutRecords.map((x) => x.usage)).toEqual([{ input: 30, output: 500, estimated: true }]);
    await cut.close();
    slow.closeAllConnections();
    await new Promise<void>((resolve) => slow.close(() => resolve()));
    // The whole reply arrived, and the agent hung up before the stream formally closed (as Codex does after
    // response.completed): charged as the provider reported it.
    const doneRecords: RelayRecord[] = [];
    const lingering = createServer({ key: readFileSync(join(dir, 'k.pem')), cert }, (req, res) => {
      req.resume();
      req.on('end', () => {
        res.writeHead(200, { 'content-type': 'text/event-stream' });
        res.write('event: response.completed\ndata: {"type":"response.completed","response":{"usage":{"input_tokens":9207,"output_tokens":127}}}\n\n');
      });
    });
    await new Promise<void>((resolve) => lingering.listen(0, '127.0.0.1', resolve));
    const lingeringAddress = lingering.address();
    const lingeringPort = typeof lingeringAddress === 'object' && lingeringAddress !== null ? lingeringAddress.port : 0;
    const done = new ModelRelay({ upstream: { baseUrl: 'https://api.example.com/v1', key: 'k', api: 'openai-responses' }, transport: makeHttpsTransport({ resolve: () => Promise.resolve('127.0.0.1'), allowAddress: () => true, port: lingeringPort, ca: cert }), record: (x) => doneRecords.push(x) });
    await done.start();
    const stop = new AbortController();
    const completed = await fetch(`${done.baseUrl}/responses`, { method: 'POST', body: '{"model":"m"}', signal: stop.signal });
    await completed.body?.getReader().read();
    stop.abort();
    for (let i = 0; i < 100 && doneRecords.length === 0; i += 1) await new Promise((res) => setTimeout(res, 20));
    expect(doneRecords.map((x) => [x.status, x.usage])).toEqual([[200, { input: 9207, output: 127 }]]);
    await done.close();
    lingering.closeAllConnections();
    await new Promise<void>((resolve) => lingering.close(() => resolve()));
    await new Promise<void>((resolve) => server.close(() => resolve()));
    rmSync(dir, { recursive: true, force: true });
  });
});

describe('other model APIs', () => {
  it('forwards Anthropic messages with the relay\'s key and only checked version headers', async () => {
    const p = fakeProvider();
    const relay = new ModelRelay({ upstream: { baseUrl: 'https://api.anthropic.example/v1', key: 'sk-ant', api: 'anthropic-messages' }, transport: p.transport });
    await relay.start();
    expect(relay.rootUrl).toBe(relay.baseUrl.slice(0, -3));
    const post = (path: string, headers: Record<string, string> = {}) => fetch(`${relay.rootUrl}${path}`, { method: 'POST', headers: { 'content-type': 'application/json', ...headers }, body: '{}' });
    expect((await post('/v1/messages?beta=true', { 'anthropic-version': '2023-06-01', 'anthropic-beta': 'tools-2024-05-16', 'x-api-key': 'agent-made-up', authorization: 'Bearer x' })).status).toBe(200);
    expect((await post('/v1/messages/count_tokens', { 'anthropic-version': 'evil', 'anthropic-beta': 'bad header!' })).status).toBe(200);
    expect(p.seen.map((s) => [s.url, s.headers])).toEqual([
      ['https://api.anthropic.example/v1/messages?beta=true', { 'content-type': 'application/json', 'content-length': '2', 'x-api-key': 'sk-ant', 'anthropic-version': '2023-06-01', 'anthropic-beta': 'tools-2024-05-16' }],
      ['https://api.anthropic.example/v1/messages/count_tokens', { 'content-type': 'application/json', 'content-length': '2', 'x-api-key': 'sk-ant', 'anthropic-version': '2023-06-01' }],
    ]);
    expect((await post('/v1/messages?other=1')).status).toBe(404);
    expect((await post('/v1/chat/completions')).status).toBe(404);
    await relay.close();
  });

  it('forwards OpenAI responses, and nothing else, for a Responses upstream', async () => {
    const p = fakeProvider();
    const relay = new ModelRelay({ upstream: { baseUrl: 'https://api.example.com/v1', key: 'sk-o', api: 'openai-responses' }, transport: p.transport });
    await relay.start();
    expect((await fetch(`${relay.baseUrl}/responses`, { method: 'POST', body: '{}' })).status).toBe(200);
    expect((await fetch(`${relay.baseUrl}/responses?beta=true`, { method: 'POST', body: '{}' })).status).toBe(404);
    expect((await fetch(`${relay.baseUrl}/chat/completions`, { method: 'POST', body: '{}' })).status).toBe(404);
    expect(p.seen).toMatchObject([{ url: 'https://api.example.com/v1/responses', headers: { authorization: 'Bearer sk-o' } }]);
    await relay.close();
  });
});

describe('the relay\'s HTTP', () => {
  it('refuses a request that frames its body two ways, the start of request smuggling (ASVS V4.2.1)', async () => {
    const relay = new ModelRelay({ upstream: { baseUrl: 'https://api.example.com/v1', key: 'k' } });
    await relay.start();
    const reply = await new Promise<string>((resolve) => {
      const s = netConnect(relay.listening, '127.0.0.1', () => {
        s.write(`POST ${relay.prefix}/v1/chat/completions HTTP/1.1\r\nHost: x\r\nContent-Length: 4\r\nTransfer-Encoding: chunked\r\n\r\n0\r\n\r\n`);
      });
      let text = '';
      s.on('data', (d: Buffer) => (text += d.toString()));
      s.on('close', () => {
        resolve(text);
      });
    });
    expect(reply).toMatch(/^HTTP\/1\.1 400/);
    await relay.close();
  });
});

describe('vendor tunnels and Cursor\'s API', () => {
  const auth = (relay: ModelRelay) => `Proxy-Authorization: Basic ${Buffer.from(new URL(relay.proxyUrl).username + ':' + new URL(relay.proxyUrl).password).toString('base64')}\r\n`;
  const connectThrough = (port: number, target: string, credentials = '') => new Promise<string>((resolve) => {
    const s = netConnect(port, '127.0.0.1', () => s.write(`CONNECT ${target} HTTP/1.1\r\nHost: ${target}\r\n${credentials}\r\n`));
    let text = '';
    s.on('data', (d: Buffer) => {
      text += d.toString();
      if (text.includes('\r\n\r\n')) {
        if (text.startsWith('HTTP/1.1 200')) s.write('ping');
        if (!text.startsWith('HTTP/1.1 200') || text.includes('pong')) {
          s.destroy();
          resolve(`${text.split('\r\n')[0] ?? ''}${text.includes('pong') ? ' pong' : ''}`);
        }
      }
    });
    s.on('close', () => resolve(text.split('\r\n')[0] ?? ''));
  });

  it('tunnels only to the allowed hosts on 443, and records each', async () => {
    const records: RelayRecord[] = [];
    const echo = () => Promise.resolve(new Duplex({
      read() {
        // Data is pushed as it is written.
      },
      write(_chunk, _encoding, done) {
        this.push('pong');
        done();
      },
    }));
    const relay = new ModelRelay({ upstream: { baseUrl: 'https://api.example.com/v1', key: 'k' }, record: (r) => records.push(r), tunnel: { hosts: ['api2.cursor.sh', 'localhost'], connect: (h) => (h === 'localhost' ? Promise.reject(new Error('no')) : echo()) } });
    await relay.start();
    const a = auth(relay);
    // Without the attempt's proxy credentials, or with wrong ones, no tunnel opens.
    expect(await connectThrough(relay.listening, 'api2.cursor.sh:443')).toBe('HTTP/1.1 407 Proxy Authentication Required');
    expect(await connectThrough(relay.listening, 'api2.cursor.sh:443', 'Proxy-Authorization: Basic YWFzOndyb25n\r\n')).toBe('HTTP/1.1 407 Proxy Authentication Required');
    expect(await connectThrough(relay.listening, 'api2.cursor.sh:443', a)).toBe('HTTP/1.1 200 Connection Established pong');
    expect(await connectThrough(relay.listening, 'evil.example:443', a)).toBe('HTTP/1.1 403 Forbidden');
    expect(await connectThrough(relay.listening, 'api2.cursor.sh:80', a)).toBe('HTTP/1.1 403 Forbidden');
    expect(await connectThrough(relay.listening, 'localhost:443', a)).toBe('HTTP/1.1 502 Bad Gateway');
    for (let i = 0; i < 50 && records.length === 0; i += 1) await new Promise((r) => setTimeout(r, 20));
    expect(records.filter((r) => r.path === 'CONNECT api2.cursor.sh')).toMatchObject([{ status: 200 }]);
    await relay.close();
    const none = new ModelRelay({ upstream: { baseUrl: 'https://api.example.com/v1', key: 'k' } });
    await none.start();
    expect(await connectThrough(none.listening, 'api2.cursor.sh:443', auth(none))).toBe('HTTP/1.1 403 Forbidden');
    await none.close();
  });

  it('holds only so many tunnels open at once', async () => {
    const hold = () => Promise.resolve(new Duplex({ read() {
      // Never sends.
    }, write(_c, _e, done) {
      done();
    } }));
    const relay = new ModelRelay({ upstream: { baseUrl: 'https://api.example.com/v1', key: 'k' }, tunnel: { hosts: ['a.example'], connect: hold } });
    await relay.start();
    const opened = await Promise.all(Array.from({ length: MAX_TUNNELS }, () => new Promise<ReturnType<typeof netConnect>>((resolve) => {
      const s = netConnect(relay.listening, '127.0.0.1', () => s.write(`CONNECT a.example:443 HTTP/1.1\r\n${auth(relay)}\r\n`));
      s.once('data', () => resolve(s));
    })));
    expect(await connectThrough(relay.listening, 'a.example:443', auth(relay))).toBe('HTTP/1.1 429 Too Many Requests');
    for (const s of opened) s.destroy();
    await relay.close();
  });

  it('refuses a tunnel whose host resolves to a private address, and loops a tunnel to itself back in', async () => {
    const relay = new ModelRelay({ upstream: { baseUrl: 'https://api.example.com/v1', key: 'k' }, tunnel: { hosts: ['localhost'] } });
    await relay.start();
    expect(await connectThrough(relay.listening, 'localhost:443', auth(relay))).toBe('HTTP/1.1 502 Bad Gateway');
    const self = await new Promise<string>((resolve) => {
      const s = netConnect(relay.listening, '127.0.0.1', () => s.write(`CONNECT 127.0.0.1:${String(relay.listening)} HTTP/1.1\r\n${auth(relay)}\r\n`));
      let text = '';
      s.on('data', (d: Buffer) => {
        text += d.toString();
        if (text.endsWith('\r\n\r\n') && text.startsWith('HTTP/1.1 200')) s.write(`GET ${relay.prefix}/nothing HTTP/1.1\r\nHost: x\r\n\r\n`);
        if (text.includes('404')) {
          s.destroy();
          resolve('looped');
        }
      });
    });
    expect(self).toBe('looped');
    await relay.close();
  });

  it('holds the Cursor API key back from the agent, adding it only to the key exchange', async () => {
    const p = fakeProvider();
    const relay = new ModelRelay({ upstream: { baseUrl: 'https://api2.cursor.sh', key: 'key_real', api: 'cursor' }, transport: p.transport });
    await relay.start();
    const post = (path: string, headers: Record<string, string>) => fetch(`${relay.rootUrl}${path}`, { method: 'POST', headers, body: 'x' });
    expect((await post('/auth/exchange_user_api_key', { authorization: 'Bearer relay-holds-the-key', 'content-type': 'application/json' })).status).toBe(200);
    expect((await post('/aiserver.v1.DashboardService/GetMe', { authorization: 'Bearer session', 'content-type': 'application/proto', 'connect-protocol-version': '1', 'x-cursor-client-version': '1', cookie: 'no', 'accept-encoding': 'gzip' })).status).toBe(200);
    expect(p.seen.map((x) => [x.url, x.headers])).toEqual([
      ['https://api2.cursor.sh/auth/exchange_user_api_key', { 'content-length': '1', 'content-type': 'application/json', 'user-agent': 'node', authorization: 'Bearer key_real' }],
      ['https://api2.cursor.sh/aiserver.v1.DashboardService/GetMe', { 'content-length': '1', 'content-type': 'application/proto', 'connect-protocol-version': '1', 'user-agent': 'node', 'x-cursor-client-version': '1', authorization: 'Bearer session' }],
    ]);
    expect((await post('/aiserver.v1.DashboardService/GetMe?x=1', {})).status).toBe(404);
    expect((await fetch(`${relay.rootUrl}/aiserver.v1.DashboardService/GetMe`)).status).toBe(404);
    expect((await post('/other/thing', {})).status).toBe(404);
    await relay.close();
  });
});
