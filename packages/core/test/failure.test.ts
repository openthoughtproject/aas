import { describe, expect, it } from 'vitest';
import { AasFailure, EXIT_CODES, REASONS, exitCodeFor, failureEnvelope, isReasonCode, successEnvelope, toFailure } from '../src/failure.js';
import { REDACTED } from '../src/redact.js';
import * as core from '../src/index.js';

describe('the error taxonomy', () => {
  it('maps every reason code to a category that has its own exit code', () => {
    for (const [code, category] of Object.entries(REASONS)) {
      expect(code.startsWith(`${category}.`)).toBe(true);
      expect(exitCodeFor(category)).toBe(EXIT_CODES[category]);
    }
  });

  it('gives every category a distinct, non-zero exit code', () => {
    const codes = Object.entries(EXIT_CODES).filter(([name]) => name !== 'ok').map(([, code]) => code);
    expect(new Set(codes).size).toBe(codes.length);
    expect(codes).not.toContain(0);
  });

  it('recognises reason codes and nothing else', () => {
    expect(isReasonCode('denied.revoked')).toBe(true);
    expect(isReasonCode('denied.anything_else')).toBe(false);
    expect(isReasonCode('toString')).toBe(false);
  });
});

describe('AasFailure', () => {
  it('carries its code, category and redacted details', () => {
    const failure = new AasFailure('denied.token_replayed', 'Replay of aas_tok_abc123', { token: 'aas_tok_abc123', attempt: 'a1' });
    expect(failure.code).toBe('denied.token_replayed');
    expect(failure.category).toBe('denied');
    expect(failure.message).not.toContain('aas_tok_abc123');
    expect(failure.details).toEqual({ token: REDACTED, attempt: 'a1' });
    expect(failure.name).toBe('AasFailure');
  });

  it('turns an unknown code from untyped callers into internal.unexpected, never exit code 0', () => {
    const failure = new AasFailure('not.a.code' as never, 'message with aas_tok_abc', { token: 'x' });
    expect(failure.code).toBe('internal.unexpected');
    expect(failure.category).toBe('internal');
    expect(failure.details).toEqual({});
    expect(exitCodeFor(failure.category)).toBe(1);
    expect(exitCodeFor('bogus' as never)).toBe(1);
    expect(exitCodeFor('ok' as never)).toBe(1);
    expect(isReasonCode(42)).toBe(false);
  });

  it('defaults details to an empty object', () => {
    expect(new AasFailure('usage.unknown_command', 'x').details).toEqual({});
  });
});

describe('toFailure', () => {
  it('passes AAS failures through', () => {
    const failure = new AasFailure('conflict.version_mismatch', 'stale');
    expect(toFailure(failure)).toBe(failure);
  });

  it.each([new Error('/Users/someone/secret/path failed'), 'a string', 42, null, undefined])('turns %s into internal.unexpected, revealing nothing', (thrown) => {
    const failure = toFailure(thrown);
    expect(failure.code).toBe('internal.unexpected');
    expect(failure.message).toBe('An unexpected internal error occurred.');
    expect(JSON.stringify(failureEnvelope(failure))).not.toContain('/Users/');
  });
});

describe('envelopes', () => {
  it('wraps success data exactly, without rewriting it', () => {
    expect(successEnvelope({ version: '1', signature: 'abc' })).toEqual({ ok: true, data: { version: '1', signature: 'abc' } });
  });

  it('redacts failure details', () => {
    expect(failureEnvelope(new AasFailure('usage.invalid_argument', 'x', { apiKey: 'k' })).error.details).toEqual({ apiKey: REDACTED });
  });

  it('wraps a failure with everything a script needs', () => {
    const envelope = failureEnvelope(new AasFailure('unavailable.sentinel', 'The Sentinel is not running.'));
    expect(envelope).toEqual({ ok: false, error: { code: 'unavailable.sentinel', category: 'unavailable', message: 'The Sentinel is not running.', details: {} } });
  });

  it('is exported from the package entry point', () => {
    expect(core.AasFailure).toBe(AasFailure);
    expect(core.redact({ a: 1 })).toEqual({ a: 1 });
  });
});
