import type { Json } from './json.js';
import { redact, redactString } from './redact.js';

/**
 * The error taxonomy (docs/specs/errors.md). Every refusal, failure and unavailable dependency has a
 * stable reason code; every code belongs to one category; every category maps to one process exit code.
 * Unknown failures become `internal.unexpected` and reveal nothing about where they came from.
 */

export const EXIT_CODES = {
  ok: 0,
  internal: 1,
  usage: 2,
  denied: 3,
  needs_approval: 4,
  unavailable: 5,
  conflict: 6,
  integrity: 7,
} as const;

export type FailureCategory = Exclude<keyof typeof EXIT_CODES, 'ok'>;

export const REASONS = {
  'usage.unknown_command': 'usage',
  'usage.invalid_argument': 'usage',
  'denied.no_contract': 'denied',
  'denied.outside_authority': 'denied',
  'denied.flow_not_allowed': 'denied',
  'denied.budget_exceeded': 'denied',
  'denied.currency_mismatch': 'denied',
  'denied.token_invalid': 'denied',
  'denied.token_expired': 'denied',
  'denied.token_replayed': 'denied',
  'denied.revoked': 'denied',
  'denied.mode_not_permitted': 'denied',
  'denied.presence_invalid': 'denied',
  'denied.rate_limited': 'denied',
  'denied.not_approved': 'denied',
  'needs_approval.human_required': 'needs_approval',
  'unavailable.sentinel': 'unavailable',
  'unavailable.sandbox': 'unavailable',
  'unavailable.decision_engine': 'unavailable',
  'conflict.version_mismatch': 'conflict',
  'conflict.live_attempt_exists': 'conflict',
  'integrity.hash_mismatch': 'integrity',
  'integrity.signature_invalid': 'integrity',
  'integrity.audit_chain_broken': 'integrity',
  'internal.unexpected': 'internal',
} as const satisfies Record<string, FailureCategory>;

export type ReasonCode = keyof typeof REASONS;

export class AasFailure extends Error {
  readonly code: ReasonCode;
  readonly category: FailureCategory;
  readonly details: Json;

  constructor(code: ReasonCode, message: string, details: unknown = {}) {
    // Fail closed at run time too: a code that is not in REASONS (from untyped callers or bad data)
    // becomes internal.unexpected, never an undefined category and an exit code of 0.
    const known = isReasonCode(code);
    super(known ? redactString(message) : UNEXPECTED_MESSAGE);
    this.name = 'AasFailure';
    this.code = known ? code : 'internal.unexpected';
    this.category = REASONS[this.code];
    this.details = known ? redact(details) : {};
  }
}

const UNEXPECTED_MESSAGE = 'An unexpected internal error occurred.';

export function isReasonCode(value: unknown): value is ReasonCode {
  return typeof value === 'string' && Object.hasOwn(REASONS, value);
}

/** Never 0 for a failure: an unknown category maps to the internal exit code. */
export function exitCodeFor(category: FailureCategory): number {
  return Object.hasOwn(EXIT_CODES, category) && category !== ('ok' as string) ? EXIT_CODES[category] : EXIT_CODES.internal;
}

/** Anything thrown that is not an AasFailure becomes `internal.unexpected`, with no message or stack. */
export function toFailure(thrown: unknown): AasFailure {
  return thrown instanceof AasFailure ? thrown : new AasFailure('internal.unexpected', UNEXPECTED_MESSAGE);
}

export type SuccessEnvelope = { ok: true; data: Json };
export type FailureEnvelope = { ok: false; error: { code: ReasonCode; category: FailureCategory; message: string; details: Json } };

/**
 * Success data is AAS's own structured output and is printed exactly, never rewritten by redaction:
 * commands must not put secrets into it in the first place (docs/specs/errors.md). Failure details, which
 * can echo caller input, are redacted.
 */
export function successEnvelope(data: Json): SuccessEnvelope {
  return { ok: true, data };
}

export function failureEnvelope(failure: AasFailure): FailureEnvelope {
  return { ok: false, error: { code: failure.code, category: failure.category, message: failure.message, details: failure.details } };
}
