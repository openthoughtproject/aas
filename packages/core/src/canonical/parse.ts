import type { Json } from '../json.js';
import { AasFailure } from '../failure.js';

/**
 * The strict JSON parser (docs/specs/canonical-json.md, ADR 0005). `JSON.parse` silently keeps the last of
 * duplicate keys and accepts numbers a signed object must never hold, so every document AAS signs or
 * verifies is read through this instead. It refuses rather than repairs.
 */

export const LIMITS = {
  maxBytes: 1024 * 1024,
  maxDepth: 64,
  maxStringLength: 64 * 1024,
  maxMembers: 4096,
} as const;

export type Limits = { maxBytes: number; maxDepth: number; maxStringLength: number; maxMembers: number };

const SAFE_INTEGER = /^-?(0|[1-9][0-9]*)$/;

function fail(reason: string, at: number): never {
  throw new AasFailure('usage.invalid_argument', `Invalid JSON: ${reason} at offset ${String(at)}.`, { reason, at });
}

export function strictParse(text: string, limits: Limits = LIMITS): Json {
  if (text.length > limits.maxBytes || Buffer.byteLength(text, 'utf8') > limits.maxBytes) fail('document too large', 0);
  if (text.charCodeAt(0) === 0xfeff) fail('byte-order mark', 0);
  const parser = new Parser(text, limits);
  parser.skipSpace();
  const value = parser.value(0);
  parser.skipSpace();
  if (parser.pos !== text.length) fail('trailing content', parser.pos);
  return value;
}

class Parser {
  pos = 0;
  constructor(
    private readonly text: string,
    private readonly limits: Limits,
  ) {}

  skipSpace(): void {
    for (;;) {
      const c = this.text.charCodeAt(this.pos);
      if (c === 0x20 || c === 0x0a || c === 0x0d || c === 0x09) this.pos += 1;
      else return;
    }
  }

  value(depth: number): Json {
    if (depth > this.limits.maxDepth) fail('nesting too deep', this.pos);
    const c = this.text[this.pos];
    switch (c) {
      case '{':
        return this.object(depth);
      case '[':
        return this.array(depth);
      case '"':
        return this.string();
      case 't':
        return this.literal('true', true);
      case 'f':
        return this.literal('false', false);
      case 'n':
        return this.literal('null', null);
      default:
        return this.number();
    }
  }

  private literal<T extends Json>(word: string, value: T): T {
    if (this.text.startsWith(word, this.pos)) {
      this.pos += word.length;
      return value;
    }
    return fail('unexpected token', this.pos);
  }

  private number(): number {
    const start = this.pos;
    while (this.pos < this.text.length && /[-+0-9.eE]/.test(this.text[this.pos] ?? '')) this.pos += 1;
    const raw = this.text.slice(start, this.pos);
    if (raw === '') fail('unexpected token', start);
    if (!SAFE_INTEGER.test(raw)) fail('only plain integers are allowed (no fraction, exponent or leading zero)', start);
    if (raw === '-0') fail('negative zero', start);
    const n = Number(raw);
    if (!Number.isSafeInteger(n)) fail('integer outside the safe range', start);
    return n;
  }

  private string(): string {
    const start = this.pos;
    this.pos += 1; // opening quote
    let out = '';
    for (;;) {
      if (this.pos >= this.text.length) fail('unterminated string', start);
      const c = this.text.charCodeAt(this.pos);
      if (c === 0x22) {
        this.pos += 1;
        break;
      }
      if (c < 0x20) fail('control character in string', this.pos);
      if (c === 0x5c) {
        out += this.escape();
        continue;
      }
      out += String.fromCharCode(c);
      this.pos += 1;
    }
    if (out.length > this.limits.maxStringLength) fail('string too long', start);
    if (!out.isWellFormed()) fail('lone surrogate in string', start);
    return out;
  }

  private escape(): string {
    const at = this.pos;
    const kind = this.text[this.pos + 1];
    this.pos += 2;
    switch (kind) {
      case '"':
        return '"';
      case '\\':
        return '\\';
      case '/':
        return '/';
      case 'b':
        return '\b';
      case 'f':
        return '\f';
      case 'n':
        return '\n';
      case 'r':
        return '\r';
      case 't':
        return '\t';
      case 'u': {
        const hex = this.text.slice(this.pos, this.pos + 4);
        if (!/^[0-9a-fA-F]{4}$/.test(hex)) fail('bad unicode escape', at);
        this.pos += 4;
        return String.fromCharCode(Number.parseInt(hex, 16));
      }
      default:
        return fail('bad escape', at);
    }
  }

  private array(depth: number): Json[] {
    this.pos += 1;
    const items: Json[] = [];
    this.skipSpace();
    if (this.text[this.pos] === ']') {
      this.pos += 1;
      return items;
    }
    for (;;) {
      this.skipSpace();
      items.push(this.value(depth + 1));
      if (items.length > this.limits.maxMembers) fail('too many items', this.pos);
      this.skipSpace();
      const c = this.text[this.pos];
      this.pos += 1;
      if (c === ']') return items;
      if (c !== ',') fail('expected , or ]', this.pos - 1);
    }
  }

  private object(depth: number): { [key: string]: Json } {
    this.pos += 1;
    const out: { [key: string]: Json } = Object.create(null) as { [key: string]: Json };
    const seen = new Set<string>();
    this.skipSpace();
    if (this.text[this.pos] === '}') {
      this.pos += 1;
      return out;
    }
    for (;;) {
      this.skipSpace();
      if (this.text[this.pos] !== '"') fail('expected a member name', this.pos);
      const keyAt = this.pos;
      const key = this.string();
      if (seen.has(key)) fail(`duplicate key ${JSON.stringify(key)}`, keyAt);
      seen.add(key);
      if (seen.size > this.limits.maxMembers) fail('too many members', keyAt);
      this.skipSpace();
      if (this.text[this.pos] !== ':') fail('expected :', this.pos);
      this.pos += 1;
      this.skipSpace();
      out[key] = this.value(depth + 1);
      this.skipSpace();
      const c = this.text[this.pos];
      this.pos += 1;
      if (c === '}') return out;
      if (c !== ',') fail('expected , or }', this.pos - 1);
    }
  }
}
