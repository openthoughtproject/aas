import { describe, expect, it } from 'vitest';
import { screen, screenLibrary } from '../src/index.js';
import { sampleBody } from './fixtures.js';

// Fake credentials in real formats, assembled at run time so none sits in the repository as written.
const join = (...parts: string[]) => parts.join('');
const FAKES = {
  aws: join('AK', 'IA', 'Q7ZXWV3NB5MPLKJH'),
  github: join('gh', 'p_', 'R8sT2vX9qL4mN7bK1cF6hJ3dW5zY0aPeUiOo'),
  model: join('sk', '-ant-', 'Zq8Xv2Lm9Np4Rt7Wk1Bc6Hj3Df5Gs0Ya'),
  slack: join('xo', 'xb-', '284719365012-Kf8sQ2vLm9Xp'),
  google: join('AI', 'za', 'Sy9Xq2Lm4Np7Rt1Wk6Bc3Hj8Df5Gs0YaQeZ'),
  npm: join('np', 'm_', 'Q8w2E4r6T8y0U1i3O5p7A9s1D3f5G7h9J1k3'),
  key: join('-----BEGIN ', 'OPENSSH PRIVATE', ' KEY-----'),
  jwt: join('ey', 'JhbGciOiJIUzI1NiJ9', '.ey', 'JzdWIiOiIxMjM0NTY3ODkwIn0', '.SflKxwRJSMeKKF2QT4fwpMeJf36POk6yJV_adQssw5c'),
  url: join('https://deploy:', 'hunter2-very-secret', '@example.com/repo'),
};

const caught = (text: string) => screen({ text }).secrets.map((f) => f.kind);

describe('screening for credentials', () => {
  it.each(Object.entries(FAKES))('catches a %s written plainly', (_kind, value) => {
    expect(caught(`const x = "${value}";`)).not.toEqual([]);
  });

  it('catches a credential written into the code as a random-looking literal', () => {
    expect(caught("const apiKey = 'Zq8Xv2Lm9Np4Rt7Wk1Bc6Hj3';")).toContain('credential in the code');
    expect(caught('password: "Tr0ub4dor&3xQ9!kLm"')).toContain('credential in the code');
  });

  it.each([
    ['base64', (s: string) => Buffer.from(s).toString('base64')],
    ['base64url', (s: string) => Buffer.from(s).toString('base64url')],
    ['hex', (s: string) => Buffer.from(s).toString('hex')],
    ['URL encoding', (s: string) => Array.from(s).map((c) => `%${c.charCodeAt(0).toString(16).padStart(2, '0')}`).join('')],
    ['\\u escapes', (s: string) => Array.from(s).map((c) => `\\u${c.charCodeAt(0).toString(16).padStart(4, '0')}`).join('')],
    ['\\x escapes', (s: string) => Array.from(s).map((c) => `\\x${c.charCodeAt(0).toString(16).padStart(2, '0')}`).join('')],
    ['reversed', (s: string) => Array.from(s).reverse().join('')],
    ['split and joined with +', (s: string) => `"${s.slice(0, 6)}" + "${s.slice(6, 14)}" + "${s.slice(14)}"`],
    ['split into a list', (s: string) => `['${s.slice(0, 6)}', '${s.slice(6)}'].join('')`],
    ['zero-width characters inside', (s: string) => Array.from(s).join('​')],
    ['fullwidth look-alikes', (s: string) => Array.from(s).map((c) => (/[A-Za-z0-9]/.test(c) ? String.fromCharCode(c.charCodeAt(0) + 0xfee0) : c)).join('')],
    ['base64 of hex', (s: string) => Buffer.from(Buffer.from(s).toString('hex')).toString('base64')],
    ['hex of base64 of reversed', (s: string) => Buffer.from(Buffer.from(Array.from(s).reverse().join('')).toString('base64')).toString('hex')],
  ])('catches a credential hidden by %s', (_how, encode) => {
    for (const value of [FAKES.aws, FAKES.github, FAKES.model]) expect(caught(`const blob = "${encode(value)}";`), value).not.toEqual([]);
  });

  it('leaves ordinary code alone: variable names, environment lookups and placeholders', () => {
    const code = [
      "const token = process.env.NPM_TOKEN;",
      "const apiKey = '${API_KEY}';",
      "headers.authorization = `Bearer ${token}`;",
      "const password = '<your password>';",
      "if (!secret) throw new Error('missing secret');",
      "const id = 'a1b2c3d4e5f6';",
      "export function hash(data) { return createHash('sha256').update(data).digest('hex'); }",
    ].join('\n');
    expect(screen({ code }).secrets).toEqual([]);
  });

  it('reports personal details for review without refusing them', () => {
    const s = screen({ notes: 'Ask ada@example.com or call +44 20 7946 0958; files in /Users/ada/novel' });
    expect(s.secrets).toEqual([]);
    expect(s.personal.map((f) => f.kind).sort()).toEqual(['email address', 'home folder path', 'phone number']);
  });

  it('refuses a string with more encoded text than it can read every way, rather than passing it unread', () => {
    const padding = Array.from({ length: 300 }, (_, i) => Buffer.from(`harmless padding number ${String(i)} here`).toString('base64')).join(' ');
    expect(caught(`${padding} ${Buffer.from(FAKES.aws).toString('base64')}`)).toContain('too much encoded text to screen');
  });

  it('screens names as well as values', () => {
    expect(screen({ [FAKES.aws]: 'x' }).secrets.map((f) => f.where)).toEqual([`.${FAKES.aws} (name)`]);
  });
});

describe('screening a library', () => {
  it('passes a clean library and refuses one that carries a credential anywhere, showing where but not what', () => {
    expect(screenLibrary(sampleBody()).secrets).toEqual([]);
    const body = sampleBody();
    const tool = body.manifests[1] as Extract<(typeof body.manifests)[number], { kind: 'tool' }>;
    const dirty = { ...body, manifests: [body.manifests[0] as never, { ...tool, source: { ...tool.source, files: { ...tool.source.files, 'config.js': `module.exports = { key: "${Buffer.from(FAKES.github).toString('base64')}" };\n` } } }] };
    expect(() => screenLibrary(dirty)).toThrow(/GitHub token, encoded at manifests\[1\]\.source\.files\.config\.js/);
    try {
      screenLibrary(dirty);
    } catch (e) {
      expect((e as Error).message).not.toContain(FAKES.github);
    }
  });
});
