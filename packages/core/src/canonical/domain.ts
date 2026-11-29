import { createHash } from 'node:crypto';
import type { Json } from '../json.js';
import { AasFailure } from '../failure.js';
import { canonicalise } from './serialise.js';

/**
 * Domain separation (docs/specs/canonical-json.md). Every fingerprint and signature covers
 * `"aas/v1/" + domain + "\n"` followed by the canonical bytes, so nothing made for one domain can verify
 * in another. The domain is always chosen by the caller's code, never read from the object.
 */

export const MANIFEST_KINDS = [
  'sentinel', 'project', 'factory', 'supervisor', 'task_group_template',
  'agent', 'skill', 'tool', 'benchmark', 'guardrail', 'model_profile',
] as const;
export type ManifestKind = (typeof MANIFEST_KINDS)[number];

export const FIXED_DOMAINS = [
  'contract/award', 'contract/ack', 'contract/countersign', 'token',
  'approval/decision', 'approval/presence', 'audit/entry', 'audit/checkpoint',
  'library/integrity', 'library/endorsement', 'ui/listener-challenge',
  'release/keyset', 'release/manifest', 'key/announce',
] as const;

export type Domain = (typeof FIXED_DOMAINS)[number] | `manifest/${ManifestKind}` | `record/${string}`;

const RECORD_KIND = /^[a-z][a-z_]{1,40}$/;

export function isDomain(value: string): value is Domain {
  if ((FIXED_DOMAINS as readonly string[]).includes(value)) return true;
  if (value.startsWith('manifest/')) return (MANIFEST_KINDS as readonly string[]).includes(value.slice('manifest/'.length));
  if (value.startsWith('record/')) return RECORD_KIND.test(value.slice('record/'.length));
  return false;
}

export function message(domain: Domain, value: Json): Buffer {
  if (!isDomain(domain)) throw new AasFailure('usage.invalid_argument', 'Unknown signing domain.', { domain });
  return Buffer.concat([Buffer.from(`aas/v1/${domain}\n`, 'utf8'), Buffer.from(canonicalise(value), 'utf8')]);
}

export function sha256Hex(bytes: Uint8Array): string {
  return createHash('sha256').update(bytes).digest('hex');
}

/** The fingerprint of a value in a domain: lowercase hex SHA-256 of the domain message. */
export function fingerprint(domain: Domain, value: Json): string {
  return sha256Hex(message(domain, value));
}
