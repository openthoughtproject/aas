import type { Json } from './json.js';

/**
 * Logging redaction (docs/specs/logging.md). Defence in depth only: the primary rule is that tokens,
 * secrets, credential values and prompts are never handed to a logger at all. This function turns any
 * value into JSON that is safe to log, failing closed: anything it cannot classify is replaced by a fixed
 * placeholder, never printed raw, and it never throws.
 */

export const REDACTED = '[redacted]';
export const TRUNCATED = '[truncated]';
export const UNSERIALISABLE = '[unserialisable]';
export const MAX_DEPTH = 8;
export const MAX_STRING = 4096;
export const MAX_ITEMS = 256;
/** Total values visited per call, so a wide or heavily shared graph cannot exhaust time or memory. */
export const MAX_NODES = 10_000;
/** Patterns run on a slice this much longer than MAX_STRING, so a secret cut by truncation is still caught. */
const SCAN_MARGIN = 1024;

/** Keys whose values are never logged, whatever they hold. */
const SECRET_KEY = /(secret|token|passw(or)?d|pwd|passphrase|api[-_]?key|authori[sz]ation|^auth$|^auth[-_]|[-_]auth$|cookie|credential|private[-_]?key|signature|prompt|session|jwt|bearer)/i;
/** ...unless the key names a fingerprint, a size, or the names of such values, which the logs are meant to carry. */
const FINGERPRINT_KEY = /(sha256|hash|fingerprint|bytes|length|count|names)$/i;

/**
 * Values that look like secrets wherever they appear inside a string. No word boundaries: a secret
 * glued to other text ("0Bearer x", "keyAKIA...") must still be caught. The cost is occasional
 * over-redaction of ordinary words, which is accepted (docs/specs/logging.md).
 */
const SECRET_PATTERNS: readonly [RegExp, string][] = [
  [/-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?(-----END [A-Z ]*PRIVATE KEY-----|$)/g, REDACTED],
  [/(authorization|proxy-authorization|cookie|set-cookie|x-api-key)(\s*[:=]\s*)[^\r\n]+/gi, `$1$2${REDACTED}`],
  [/(Bearer|Basic)\s+[A-Za-z0-9._~+/=-]+/gi, REDACTED],
  [/([a-z][a-z0-9+.-]*:\/\/)[^\s/@]+@/gi, `$1${REDACTED}@`], // URL userinfo
  [/(pass(word|wd)?|pwd|secret|token|api[-_]?key|access[-_]?key|client[-_]?secret|auth)(\s*[=:]\s*)("[^"]*"|'[^']*'|[^\s&;,]+)/gi, `$1$3${REDACTED}`],
  [/eyJ[A-Za-z0-9_-]{4,}\.[A-Za-z0-9_-]{4,}\.[A-Za-z0-9_-]+/g, REDACTED], // JWT
  [/aas_(tok|key|sk)_[A-Za-z0-9_-]+/g, REDACTED], // AAS capability tokens and keys
  [/(sk|rk|pk)-[A-Za-z0-9_-]{16,}/g, REDACTED], // model-provider API keys
  [/(ghp|gho|ghs|ghu|ghr|github_pat)_[A-Za-z0-9_]{20,}/g, REDACTED], // GitHub tokens
  [/AKIA[0-9A-Z]{16}/g, REDACTED], // AWS access key ids
  [/xox[abprs]-[A-Za-z0-9-]{10,}/g, REDACTED], // Slack tokens
];

export function redactString(value: string): string {
  let out = value.length > MAX_STRING + SCAN_MARGIN ? value.slice(0, MAX_STRING + SCAN_MARGIN) : value;
  for (const [pattern, replacement] of SECRET_PATTERNS) out = out.replace(pattern, replacement);
  return out.length > MAX_STRING || value.length > MAX_STRING + SCAN_MARGIN ? `${out.slice(0, MAX_STRING)}${TRUNCATED}` : out;
}

export function isSecretKey(key: string): boolean {
  return SECRET_KEY.test(key) && !FINGERPRINT_KEY.test(key);
}

export function redact(value: unknown): Json {
  return visit(value, 0, { seen: new WeakSet<object>(), nodes: 0 });
}

type State = { seen: WeakSet<object>; nodes: number };

function visit(value: unknown, depth: number, state: State): Json {
  state.nodes += 1;
  if (state.nodes > MAX_NODES) return TRUNCATED;
  if (value === null || value === undefined) return null;
  switch (typeof value) {
    case 'boolean':
      return value;
    case 'number':
      return Number.isFinite(value) ? value : String(value);
    case 'bigint':
      return value.toString();
    case 'string':
      return redactString(value);
    case 'object':
      try {
        return visitObject(value, depth, state);
      } catch {
        return UNSERIALISABLE; // a throwing proxy trap or exotic object: never let logging fail
      }
    default:
      return UNSERIALISABLE; // functions and symbols
  }
}

function visitObject(value: object, depth: number, state: State): Json {
  // Each object is expanded once per call: a second reference, shared or cyclic, is not re-expanded.
  if (depth >= MAX_DEPTH || state.seen.has(value)) return TRUNCATED;
  state.seen.add(value);
  if (ArrayBuffer.isView(value) || value instanceof ArrayBuffer || value instanceof SharedArrayBuffer) {
    return `[binary ${String(value.byteLength)} bytes]`; // never the bytes: they may be a key
  }
  if (value instanceof Error) {
    // Never a stack: it can carry paths, arguments and secrets from the throwing frame.
    // String(): name and message are typed as strings but are writable with anything at run time.
    // eslint-disable-next-line @typescript-eslint/no-unnecessary-type-conversion
    return { name: redactString(String(value.name)), message: redactString(String(value.message)) };
  }
  if (value instanceof Date) return Number.isNaN(value.getTime()) ? UNSERIALISABLE : value.toISOString();
  if (Array.isArray(value)) return visitArray(value as unknown[], depth, state);
  const proto: unknown = Object.getPrototypeOf(value);
  if (proto !== Object.prototype && proto !== null) return UNSERIALISABLE; // Maps, class instances, promises...
  return visitPlain(value, depth, state);
}

function visitArray(value: unknown[], depth: number, state: State): Json {
  const items: Json[] = [];
  const length = Math.min(value.length, MAX_ITEMS);
  for (let i = 0; i < length; i += 1) {
    const descriptor = Object.getOwnPropertyDescriptor(value, i);
    items.push(descriptor && 'value' in descriptor ? visit(descriptor.value, depth + 1, state) : UNSERIALISABLE);
  }
  if (value.length > MAX_ITEMS) items.push(TRUNCATED);
  return items;
}

function visitPlain(value: object, depth: number, state: State): Json {
  const out: Record<string, Json> = Object.create(null) as Record<string, Json>;
  let count = 0;
  for (const [key, descriptor] of Object.entries(Object.getOwnPropertyDescriptors(value))) {
    if (count === MAX_ITEMS) {
      out[TRUNCATED] = true;
      break;
    }
    count += 1;
    const safeKey = redactString(key);
    if (isSecretKey(key)) out[safeKey] = REDACTED;
    // Getters are never invoked: they can throw, have side effects, or compute a secret.
    else out[safeKey] = 'value' in descriptor ? visit(descriptor.value, depth + 1, state) : UNSERIALISABLE;
  }
  return out;
}
