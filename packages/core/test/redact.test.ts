import { describe, expect, it } from 'vitest';
import fc from 'fast-check';
import { MAX_DEPTH, MAX_ITEMS, MAX_NODES, MAX_STRING, REDACTED, TRUNCATED, UNSERIALISABLE, isSecretKey, redact, redactString } from '../src/redact.js';

const SECRETS = [
  'Bearer abc.DEF-123_xyz',
  'eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0In0.c2lnbmF0dXJl',
  'aas_tok_9f8e7d6c5b4a',
  'sk-proj-ABCDEFGHIJKLMNOPQRST',
  'ghp_ABCDEFGHIJKLMNOPQRSTUVWX',
  'AKIAABCDEFGHIJKLMNOP',
  'xoxb-1234567890-abcdef',
  '-----BEGIN OPENSSH PRIVATE KEY-----\nb3BlbnNzaC1rZXktdjE=\n-----END OPENSSH PRIVATE KEY-----',
];

describe('redactString', () => {
  it.each(SECRETS)('removes %s wherever it appears', (secret) => {
    const out = redactString(`before ${secret} after`);
    expect(out).not.toContain(secret);
    expect(out).toContain(REDACTED);
    expect(out.startsWith('before ')).toBe(true);
  });

  it('removes an unterminated private key to the end of the string', () => {
    expect(redactString('x -----BEGIN RSA PRIVATE KEY-----\nAAAA')).toBe(`x ${REDACTED}`);
  });

  it('catches secrets glued to surrounding text (found by the property test)', () => {
    expect(redactString('0Bearer abc.DEF')).toBe(`0${REDACTED}`);
    expect(redactString('xAKIAABCDEFGHIJKLMNOPQ')).toBe(`x${REDACTED}Q`);
  });

  it('leaves ordinary text and SHA-256 fingerprints alone', () => {
    const hash = 'a'.repeat(64);
    expect(redactString(`sha256 ${hash} for skeleton-key.md`)).toBe(`sha256 ${hash} for skeleton-key.md`);
  });

  it('truncates very long strings', () => {
    const out = redactString('x'.repeat(MAX_STRING + 10));
    expect(out).toBe(`${'x'.repeat(MAX_STRING)}${TRUNCATED}`);
  });

  it('handles a huge token-shaped string without throwing, and still catches a secret near the cut', () => {
    const huge = `Bearer ${'A'.repeat(6_000_000)}`;
    expect(() => redactString(huge)).not.toThrow();
    expect(redactString(huge)).toBe(`${REDACTED}${TRUNCATED}`);
    const nearCut = `${'x'.repeat(MAX_STRING - 5)}sk-proj-ABCDEFGHIJKLMNOPQRST${'y'.repeat(2 * MAX_STRING)}`;
    expect(redactString(nearCut)).not.toContain('sk-pr');
  });

  it.each([
    ['password=hunter2&next=1', 'hunter2'],
    ['pwd: "s3cr3t value"', 's3cr3t'],
    ["client_secret='abc123'", 'abc123'],
    ['https://alice:pa55word@example.com/path', 'pa55word'],
    ['Authorization: Basic dXNlcjpwYXNzd29yZA==', 'dXNlcjpwYXNzd29yZA'],
    ['Cookie: session=abcdef123456', 'abcdef123456'],
    ['x-api-key = 0123456789abcdef', '0123456789abcdef'],
  ])('removes the secret from %s', (input, secret) => {
    expect(redactString(input)).not.toContain(secret);
  });
});

describe('isSecretKey', () => {
  it.each(['token', 'apiKey', 'API_KEY', 'password', 'passwd', 'pwd', 'auth', 'auth_header', 'x-auth', 'jwt', 'Authorization', 'set-cookie', 'privateKey', 'signature', 'prompt', 'sessionId', 'clientSecret'])(
    'treats %s as secret',
    (key) => {
      expect(isSecretKey(key)).toBe(true);
    },
  );
  it.each(['name', 'path', 'sha256', 'version', 'command', 'author', 'promptSha256', 'tokenFingerprint', 'promptBytes', 'credentialNames'])('treats %s as ordinary', (key) => {
    expect(isSecretKey(key)).toBe(false);
  });
});

describe('redact', () => {
  it('passes plain JSON through', () => {
    expect(redact({ a: 1, b: [true, null, 'x'], c: { d: 'e' } })).toEqual({ a: 1, b: [true, null, 'x'], c: { d: 'e' } });
  });

  it('replaces the values of secret keys, whatever their type', () => {
    expect(redact({ token: { nested: 'x' }, password: 42, name: 'ok' })).toEqual({ token: REDACTED, password: REDACTED, name: 'ok' });
  });

  it('redacts secrets inside keys as well as values', () => {
    const out = JSON.stringify(redact({ ['aas_tok_123456']: 'v' }));
    expect(out).not.toContain('aas_tok_123456');
  });

  it('converts values JSON cannot hold', () => {
    expect(redact(undefined)).toBeNull();
    expect(redact(10n)).toBe('10');
    expect(redact(Number.NaN)).toBe('NaN');
    expect(redact(Number.POSITIVE_INFINITY)).toBe('Infinity');
    expect(redact(() => 1)).toBe(UNSERIALISABLE);
    expect(redact(Symbol('s'))).toBe(UNSERIALISABLE);
    expect(redact(new Date('2026-10-13T00:00:00Z'))).toBe('2026-10-13T00:00:00.000Z');
    expect(redact(new Date('nope'))).toBe(UNSERIALISABLE);
  });

  it('keeps an error\'s name and redacted message but never its stack', () => {
    const error = new Error('failed with Bearer abcdef');
    const out = redact(error) as Record<string, unknown>;
    expect(out).toEqual({ name: 'Error', message: `failed with ${REDACTED}` });
    expect(JSON.stringify(out)).not.toContain('at ');
  });

  it('never logs binary data, only its size', () => {
    expect(redact(Buffer.from('private key bytes'))).toBe('[binary 17 bytes]');
    expect(redact(new Uint8Array(4))).toBe('[binary 4 bytes]');
    expect(redact(new ArrayBuffer(8))).toBe('[binary 8 bytes]');
    expect(redact(new SharedArrayBuffer(2))).toBe('[binary 2 bytes]');
    expect(redact(new DataView(new ArrayBuffer(3)))).toBe('[binary 3 bytes]');
  });

  it('never invokes getters and survives throwing proxies', () => {
    let called = false;
    const withGetter = {
      plain: 1,
      get computed() {
        called = true;
        return 'secret';
      },
    };
    expect(redact(withGetter)).toEqual({ plain: 1, computed: UNSERIALISABLE });
    expect(called).toBe(false);
    const hostile = new Proxy({}, { ownKeys() { throw new Error('trap'); } });
    expect(redact(hostile)).toBe(UNSERIALISABLE);
    const sparse: unknown[] = [1, 2, 3];
    Object.defineProperty(sparse, 1, { get: () => 'secret' });
    expect(redact(sparse)).toEqual([1, UNSERIALISABLE, 3]);
  });

  it('does not walk class instances, maps or promises', () => {
    class Holder {
      secret = 'x';
    }
    expect(redact(new Holder())).toBe(UNSERIALISABLE);
    expect(redact(new Map([['a', 1]]))).toBe(UNSERIALISABLE);
    expect(redact(Object.create(null))).toEqual({});
  });

  it('stops at the depth limit and on cycles', () => {
    let deep: Record<string, unknown> = { leaf: 1 };
    for (let i = 0; i < MAX_DEPTH + 2; i += 1) deep = { next: deep };
    expect(JSON.stringify(redact(deep))).toContain(TRUNCATED);
    const cyclic: Record<string, unknown> = { a: 1 };
    cyclic.self = cyclic;
    expect(redact(cyclic)).toEqual({ a: 1, self: TRUNCATED });
  });

  it('expands a shared object once, so sharing cannot multiply the output', () => {
    const shared = { x: 1 };
    expect(redact({ a: shared, b: shared })).toEqual({ a: { x: 1 }, b: TRUNCATED });
    let layer: Record<string, unknown> = { leaf: 'x'.repeat(1000) };
    for (let i = 0; i < 100; i += 1) layer = { a: layer, b: layer };
    expect(JSON.stringify(redact(layer)).length).toBeLessThan(200_000);
  });

  it('stops after a fixed number of values', () => {
    const wide = Array.from({ length: 60 }, () => Array.from({ length: 250 }, (_, i) => i));
    const out = JSON.stringify(redact(wide));
    expect(out).toContain(TRUNCATED);
    expect((out.match(/,/g) ?? []).length).toBeLessThanOrEqual(MAX_NODES + 100);
  });

  it('caps arrays and objects', () => {
    const list = Array.from({ length: MAX_ITEMS + 5 }, (_, i) => i);
    const out = redact(list) as unknown[];
    expect(out).toHaveLength(MAX_ITEMS + 1);
    expect(out.at(-1)).toBe(TRUNCATED);
    const wide = Object.fromEntries(Array.from({ length: MAX_ITEMS + 5 }, (_, i) => [`k${String(i)}`, i]));
    const wideOut = redact(wide) as Record<string, unknown>;
    expect(Object.keys(wideOut)).toHaveLength(MAX_ITEMS + 1);
    expect(wideOut[TRUNCATED]).toBe(true);
  });

  it('never lets a planted secret through, wherever it is placed (property)', () => {
    const secret = fc.constantFrom(...SECRETS);
    const leaf = fc.oneof(fc.string(), fc.integer(), fc.boolean(), fc.constant(null));
    fc.assert(
      fc.property(secret, fc.string(), fc.string(), fc.jsonValue(), (planted, before, after, noise) => {
        const host = { noise, list: [noise, `${before}${planted}${after}`], nested: { inner: [planted] } };
        const out = JSON.stringify(redact(host));
        return !out.includes(planted);
      }),
    );
    fc.assert(fc.property(fc.dictionary(fc.string(), leaf), (value) => typeof JSON.stringify(redact(value)) === 'string'));
  });
});

describe('the diagnostic log', () => {
  it('writes one redacted JSON line per event, which a message cannot break, and an error without its stack', async () => {
    const { describeError, diagnosticLine } = await import('../src/diagnostic.js');
    const at = () => new Date('2026-11-19T16:00:00.000Z');
    const line = diagnosticLine('warn', 'service', { message: 'a\nforged {"level":"info"} line', token: 'Bearer abcdef0123456789abcdef' }, at);
    expect(line.endsWith('\n')).toBe(true);
    expect(line.slice(0, -1)).not.toContain('\n');
    expect(JSON.parse(line)).toEqual({ at: '2026-11-19T16:00:00.000Z', level: 'warn', event: 'service', pid: process.pid, message: 'a\nforged {"level":"info"} line', token: REDACTED });
    expect(JSON.parse(diagnosticLine('info', 'started'))).toMatchObject({ level: 'info', event: 'started' });
    // A caller's field cannot stand in for the line's own.
    expect(JSON.parse(diagnosticLine('info', 'real', { event: 'forged', level: 'error' }))).toMatchObject({ level: 'info', event: 'real' });
    expect(describeError(new TypeError('no'))).toEqual({ error: 'TypeError', message: 'no' });
    expect(describeError('thrown text')).toEqual({ error: 'string' });
  });
});
