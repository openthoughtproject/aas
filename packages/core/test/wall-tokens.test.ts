import { describe, expect, it } from 'vitest';
import { AasFailure } from '../src/failure.js';
import { generateKeyPair } from '../src/crypto/ed25519.js';
import { seedCustody } from '../src/crypto/custody.js';
import { timestamp } from '../src/wall/window.js';
import type { CapabilityToken } from '../src/wall/tokens.js';
import { DEFAULT_TTL_MS, MAX_SKEW_MS, checkToken, mintToken, scopeHashOf } from '../src/wall/tokens.js';

const custody = seedCustody(generateKeyPair().privateKey);
const at = (ms: number) => timestamp(new Date(Date.parse('2026-11-12T09:00:00.000Z') + ms).toISOString());
const scope = { tool: 'fetch', args: { url: 'https://a.org/x' } };
const token = mintToken({ project: 'project', contract: 'tc', attempt: 'a1', tool: 'tool-l@1', scope, now: at(0) }, custody, 'n1');
const ctx = { project: 'project', attempt: 'a1', tool: 'tool-l@1', scope, now: at(1000), sentinelKey: custody.publicKey('token') };

function reason(fn: () => unknown): string {
  try {
    fn();
  } catch (e) {
    return `${(e as AasFailure).code}: ${(e as AasFailure).message}`;
  }
  return 'accepted';
}

describe('capability tokens', () => {
  it('mints a token for one call, expiring after the default lifetime', () => {
    expect(token).toMatchObject({ nonce: 'n1', contract: 'tc', attempt: 'a1', tool: 'tool-l@1', scopeHash: scopeHashOf(scope), issuedAt: at(0), expiresAt: at(DEFAULT_TTL_MS) });
    expect(reason(() => checkToken(token, ctx))).toBe('accepted');
    expect(mintToken({ project: 'project', contract: 'tc', attempt: 'a1', tool: 't', scope, now: at(0) }, custody).nonce).toMatch(/^[0-9a-f]{32}$/);
  });

  it('refuses another project, another attempt, another tool, another call, and a forged or altered token', () => {
    expect(reason(() => checkToken(token, { ...ctx, project: 'other' }))).toBe('denied.token_invalid: The token is not valid here: it was issued for another project.');
    // The project is signed: a token relabelled for another project does not verify.
    expect(reason(() => checkToken({ ...token, project: 'other' }, { ...ctx, project: 'other' }))).toContain('signature does not verify');
    expect(reason(() => checkToken(token, { ...ctx, attempt: 'a2' }))).toBe('denied.token_invalid: The token is not valid here: it belongs to another attempt.');
    expect(reason(() => checkToken(token, { ...ctx, tool: 'tool-l@2' }))).toBe('denied.token_invalid: The token is not valid here: it is for another tool.');
    expect(reason(() => checkToken(token, { ...ctx, scope: { ...scope, args: { url: 'https://evil.example/' } } }))).toBe('denied.token_invalid: The token is not valid here: it is for a different call.');
    const altered: CapabilityToken = { ...token, attempt: 'a2' };
    expect(reason(() => checkToken(altered, { ...ctx, attempt: 'a2' }))).toBe('denied.token_invalid: The token is not valid here: its signature does not verify.');
    expect(reason(() => checkToken(token, { ...ctx, sentinelKey: generateKeyPair().publicKey }))).toContain('signature does not verify');
  });

  it('expires at its expiry, allowing the clock skew and no more', () => {
    expect(reason(() => checkToken(token, { ...ctx, now: at(DEFAULT_TTL_MS + MAX_SKEW_MS - 1) }))).toBe('accepted');
    expect(reason(() => checkToken(token, { ...ctx, now: at(DEFAULT_TTL_MS + MAX_SKEW_MS) }))).toBe('denied.token_expired: The token has expired.');
    expect(reason(() => checkToken(token, { ...ctx, now: at(-MAX_SKEW_MS) }))).toBe('accepted');
    expect(reason(() => checkToken(token, { ...ctx, now: at(-MAX_SKEW_MS - 1) }))).toContain('issued in the future');
  });

  it('refuses a lifetime outside 1 ms to 10 minutes', () => {
    for (const ttlMs of [0, 600_001, 1.5]) expect(reason(() => mintToken({ project: 'project', contract: 'tc', attempt: 'a1', tool: 't', scope, now: at(0), ttlMs }, custody))).toContain('between 1 ms and 10 minutes');
    expect(mintToken({ project: 'project', contract: 'tc', attempt: 'a1', tool: 't', scope, now: at(0), ttlMs: 600_000 }, custody).expiresAt).toBe(at(600_000));
  });
});
