import type { Json } from '@aas/core';
import { AasFailure } from '@aas/core';
import { isAlias, isCollection, isPair, isScalar, parseDocument, visit } from 'yaml';

const FORBIDDEN_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

/**
 * Strict YAML for library files (decision log §29, §59 ruling 1): alsonote's rules, read with the `yaml`
 * package. One YAML 1.2 document, unique keys, no anchors, aliases or tags, nothing the parser warns
 * about, within a size limit. Values are strings, whole numbers within the safe range, booleans, null,
 * lists and maps with string keys; anything else is refused. Writing is AAS's own: deterministic, keys
 * in the order given, and checked by reading it back, so a file read and written again is the same bytes.
 */

export const MAX_LIBRARY_BYTES = 8 * 1024 * 1024;

const refuse = (why: string): never => {
  throw new AasFailure('usage.invalid_argument', `The library file is not strict YAML: ${why}.`, {});
};

export function readYaml(text: string, maxBytes: number = MAX_LIBRARY_BYTES): Json {
  if (Buffer.byteLength(text) > maxBytes) refuse(`it is over ${String(maxBytes)} bytes`);
  const doc = parseDocument(text, { uniqueKeys: true, prettyErrors: false, strict: true, version: '1.2', schema: 'core' });
  if (doc.errors.length > 0 || doc.warnings.length > 0) refuse('it has errors, duplicate keys or more than one document');
  if (doc.directives.yaml.version !== '1.2') refuse('only YAML 1.2 is read');
  visit(doc, (_, node) => {
    // Keys that would reach an object's prototype instead of becoming its own field.
    if (isPair(node) && isScalar(node.key) && typeof node.key.value === 'string' && FORBIDDEN_KEYS.has(node.key.value)) refuse(`the key ${node.key.value} is not allowed`);
    if (isAlias(node)) refuse('anchors and aliases are not allowed');
    if ((isScalar(node) || isCollection(node)) && node.anchor !== undefined) refuse('anchors and aliases are not allowed');
    if ((isScalar(node) || isCollection(node)) && node.tag !== undefined) refuse('tags are not allowed');
  });
  return toJson(doc.toJS({ maxAliasCount: 0 }) as unknown);
}

function toJson(v: unknown): Json {
  if (v === null || typeof v === 'string' || typeof v === 'boolean') return v;
  if (typeof v === 'number') {
    if (!Number.isSafeInteger(v)) refuse('only whole numbers in the safe range are allowed');
    return v;
  }
  if (Array.isArray(v)) return v.map(toJson);
  if (v instanceof Map || v instanceof Set || v instanceof Date || typeof v !== 'object') return refuse('only strings, whole numbers, booleans, null, lists and maps are allowed');
  const out: Record<string, Json> = {};
  for (const [k, x] of Object.entries(v as Record<string, unknown>)) {
    if (FORBIDDEN_KEYS.has(k)) refuse(`the key ${k} is not allowed`);
    Object.defineProperty(out, k, { value: toJson(x), enumerable: true, writable: true, configurable: true });
  }
  return out;
}

const PLAIN_KEY = /^[A-Za-z_][A-Za-z0-9_-]*$/;
const RESERVED = new Set(['true', 'false', 'null', 'True', 'False', 'Null', 'TRUE', 'FALSE', 'NULL', 'y', 'n', 'yes', 'no', 'on', 'off']);
const key = (k: string): string => (PLAIN_KEY.test(k) && !RESERVED.has(k) ? k : JSON.stringify(k));

/** A multi-line string as a literal block, when it reads back exactly; otherwise null. */
function block(s: string, indent: number): string | null {
  // Only printable text with ordinary line breaks: anything else is written quoted.
  // eslint-disable-next-line no-control-regex -- control characters are exactly what this looks for
  if (!s.includes('\n') || /[\r\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f\u0085\u2028\u2029\ufeff]/.test(s)) return null;
  const trailing = /\n*$/.exec(s)?.[0].length ?? 0;
  const chomp = trailing === 0 ? '-' : trailing === 1 ? '' : '+';
  const body = trailing === 0 ? s : s.slice(0, s.length - (trailing === 1 ? 1 : 0));
  const pad = ' '.repeat(indent + 2);
  const lines = body.split('\n').map((l) => (l === '' ? '' : pad + l));
  const out = `|2${chomp}\n${lines.join('\n')}`;
  return out;
}

function scalar(v: Exclude<Json, Json[] | { readonly [k: string]: Json }>): string {
  if (v === null) return 'null';
  if (typeof v === 'boolean') return v ? 'true' : 'false';
  if (typeof v === 'number') {
    if (!Number.isSafeInteger(v)) throw new AasFailure('usage.invalid_argument', 'Only whole numbers in the safe range can be written.', {});
    return String(v);
  }
  return JSON.stringify(v);
}

function emit(v: Json, indent: number, lines: string[], prefix: string): void {
  const pad = ' '.repeat(indent);
  if (Array.isArray(v)) {
    if (v.length === 0) {
      lines.push(`${prefix}[]`);
      return;
    }
    if (prefix !== '') lines.push(prefix.trimEnd());
    for (const item of v) {
      if (item !== null && typeof item === 'object' && !Array.isArray(item) && Object.keys(item).length > 0) {
        const entries = Object.entries(item);
        entries.forEach(([k, x], i) => {
          emit(x, indent + 4, lines, `${pad}${i === 0 ? '- ' : '  '}${key(k)}: `);
        });
      } else emit(item, indent + 2, lines, `${pad}- `);
    }
    return;
  }
  if (v !== null && typeof v === 'object') {
    const entries = Object.entries(v);
    if (entries.length === 0) {
      lines.push(`${prefix}{}`);
      return;
    }
    if (prefix !== '') lines.push(prefix.trimEnd());
    for (const [k, x] of entries) emit(x, indent + 2, lines, `${pad}${key(k)}: `);
    return;
  }
  // A literal block is used only when it reads back as exactly the same string.
  let b = typeof v === 'string' ? block(v, indent - 2) : null;
  if (b !== null && JSON.stringify(readYaml(`x: ${block(v as string, 0) ?? ''}\n`, Number.MAX_SAFE_INTEGER)) !== JSON.stringify({ x: v })) b = null;
  lines.push(`${prefix}${b ?? scalar(v)}`);
}

/** Writes `value` (a map) as strict YAML, keys in the order given, checked by reading it back. */
export function writeYaml(value: { readonly [k: string]: Json }): string {
  const lines: string[] = [];
  for (const [k, x] of Object.entries(value)) emit(x, 2, lines, `${key(k)}: `);
  const text = `${lines.join('\n')}\n`;
  if (JSON.stringify(readYaml(text, Number.MAX_SAFE_INTEGER)) !== JSON.stringify(value)) throw new AasFailure('internal.unexpected', 'The library file did not read back as written.', {});
  return text;
}
