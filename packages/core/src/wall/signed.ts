import type { Json } from '../json.js';
import { AasFailure } from '../failure.js';
import { fingerprint } from '../canonical/domain.js';
import type { Signature, VerifyKeys } from '../crypto/signatures.js';
import { verify } from '../crypto/signatures.js';
import type { KeyCustody } from '../crypto/custody.js';
import type { Limits } from './authority.js';
import type { Contract } from './contracts.js';
import type { Money } from './money.js';
import { MAX_MICRO_UNITS, money } from './money.js';

/**
 * Signed contracts (catalogue "Contract"; decision log §23, §24). `terms` are exactly what was shown and
 * approved, fixed by `termsHash`. The Sentinel's contract key signs the award over the whole contract and
 * the terms hash; then it acknowledges the contract (`binding.sentinelAck`), or, for a task contract,
 * binds it to its attempt and countersigns it, so tokens are redeemable only on that attempt's channel.
 */

export type Binding = { readonly sentinelAck: Signature } | { readonly attempt: string };

export type SignedContract = {
  readonly contract: Contract;
  readonly terms: Json;
  readonly termsHash: string;
  readonly signature: Signature;
  readonly binding?: Binding;
  readonly countersignature?: Signature;
};

const DIGITS = /^(0|[1-9][0-9]{0,18})$/;

/** Money as JSON: integer micro-units as a decimal string (canonical JSON has no 64-bit integers). */
export function encodeMoney(m: Money): Json {
  return { microUnits: m.microUnits.toString(), currency: m.currency };
}

export function decodeMoney(value: Json): Money {
  const bad = (): never => {
    throw new AasFailure('usage.invalid_argument', 'Not an encoded amount of money.', {});
  };
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return bad();
  const keys = Object.keys(value).sort();
  const { microUnits, currency } = value as { microUnits?: Json; currency?: Json };
  if (keys.join(',') !== 'currency,microUnits' || typeof microUnits !== 'string' || typeof currency !== 'string' || !DIGITS.test(microUnits)) return bad();
  const units = BigInt(microUnits);
  if (units > MAX_MICRO_UNITS) return bad();
  return money(units, currency);
}

function limitsJson(l: Limits): Json {
  const out: Record<string, Json> = {};
  if (l.files !== undefined) out.files = { ...(l.files.read === undefined ? {} : { read: [...l.files.read] }), ...(l.files.write === undefined ? {} : { write: [...l.files.write] }) };
  if (l.hosts !== undefined) out.hosts = [...l.hosts];
  if (l.commands !== undefined) out.commands = [...l.commands];
  if (l.credentials !== undefined) out.credentials = [...l.credentials];
  if (l.flows !== undefined) out.flows = l.flows as unknown as Json;
  if (l.budget !== undefined) out.budget = encodeMoney(l.budget);
  if (l.window !== undefined) out.window = { ...l.window };
  return out;
}

/** The whole contract as canonical-JSON-ready data: what the award signature covers. */
export function contractJson(c: Contract): Json {
  const { limits, supersedes, ...rest } = c;
  return { ...(rest as unknown as Record<string, Json>), limits: limitsJson(limits), ...(supersedes === undefined ? {} : { supersedes }) };
}

export function termsHashOf(terms: Json): string {
  return fingerprint('record/terms', terms);
}

const ackBody = (s: { contract: Contract; termsHash: string }): Json =>
  s.contract.kind === 'task'
    ? { contractId: s.contract.id, termsHash: s.termsHash, attempt: s.contract.awardee.attempt }
    : { contractId: s.contract.id, termsHash: s.termsHash };

/** Signs the award over the contract and its terms hash. */
export function signAward(contract: Contract, terms: Json, custody: KeyCustody): SignedContract {
  const termsHash = termsHashOf(terms);
  return { contract, terms, termsHash, signature: custody.sign('contract.award', { contract: contractJson(contract), termsHash }) };
}

/** The Sentinel's acknowledgement, or, for a task contract, its binding to the attempt and countersignature. */
export function bind(signed: SignedContract, custody: KeyCustody): SignedContract {
  const c = signed.contract;
  if (c.kind === 'task') return { ...signed, binding: { attempt: c.awardee.attempt }, countersignature: custody.sign('contract.countersign', ackBody(signed)) };
  return { ...signed, binding: { sentinelAck: custody.sign('contract.ack', ackBody(signed)) } };
}

/**
 * True only if the terms match their hash, the award is signed by this key over this exact contract, and
 * the contract is bound as its kind requires. Anything missing or altered is false.
 */
export function verifySigned(s: SignedContract, sentinelKey: VerifyKeys): boolean {
  if (termsHashOf(s.terms) !== s.termsHash) return false;
  if (!verify('contract.award', { contract: contractJson(s.contract), termsHash: s.termsHash }, s.signature, sentinelKey)) return false;
  const c = s.contract;
  const b = s.binding;
  if (b === undefined) return false;
  if (c.kind === 'task') {
    return 'attempt' in b && b.attempt === c.awardee.attempt && s.countersignature !== undefined && verify('contract.countersign', ackBody(s), s.countersignature, sentinelKey);
  }
  return 'sentinelAck' in b && s.countersignature === undefined && verify('contract.ack', ackBody(s), b.sentinelAck, sentinelKey);
}

/** A signed contract as stored: plain JSON, money as decimal strings. */
export function signedToJson(s: SignedContract): Json {
  return {
    contract: contractJson(s.contract), terms: s.terms, termsHash: s.termsHash, signature: s.signature as unknown as Json,
    ...(s.binding === undefined ? {} : { binding: s.binding as unknown as Json }),
    ...(s.countersignature === undefined ? {} : { countersignature: s.countersignature as unknown as Json }),
  };
}

/**
 * Reads a stored signed contract back. Only the shape and the money are decoded here; whether anything was
 * altered is for `verifySigned`, which recomputes exactly what the signatures cover.
 */
export function signedFromJson(j: Json): SignedContract {
  const bad = (): never => {
    throw new AasFailure('integrity.hash_mismatch', 'A stored contract is malformed.', {});
  };
  if (j === null || typeof j !== 'object' || Array.isArray(j)) return bad();
  const o = j as Record<string, Json>;
  const c = o.contract;
  if (c === null || typeof c !== 'object' || Array.isArray(c) || typeof o.termsHash !== 'string' || o.terms === undefined) return bad();
  const raw = c as Record<string, Json>;
  const rawLimits = raw.limits;
  if (rawLimits === null || typeof rawLimits !== 'object' || Array.isArray(rawLimits)) return bad();
  const limits = { ...(rawLimits as Record<string, Json>) } as Record<string, unknown>;
  if (limits.budget !== undefined) limits.budget = decodeMoney(limits.budget as Json);
  const contract = { ...raw, limits } as unknown as Contract;
  return {
    contract, terms: o.terms, termsHash: o.termsHash, signature: o.signature as unknown as Signature,
    ...(o.binding === undefined ? {} : { binding: o.binding as unknown as Binding }),
    ...(o.countersignature === undefined ? {} : { countersignature: o.countersignature as unknown as Signature }),
  };
}
